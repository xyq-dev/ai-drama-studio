import {
  SCRIPT_BREAKDOWN_LIMITS,
  SCRIPT_BREAKDOWN_OUTPUT_SCHEMA,
  SCRIPT_BREAKDOWN_PROMPT_VERSION,
  SCRIPT_WORKBENCH_SCHEMA,
  scriptWorkbenchPlanSchema,
  scriptWorkbenchScriptSchema,
  scriptBreakdownOutputSchema,
  type ScriptBreakdownFrozenInput,
  type ScriptBreakdownOutput,
  type ScriptBreakdownRejection,
  type ScriptBreakdownScene,
  type ScriptBreakdownShot,
} from "@ai-drama/contracts";
import { workbenchScriptText, workbenchStoryboardText } from "./script-workbench";

/**
 * Prompt, output checks and stored text of a script breakdown. Provider-neutral, like title writing: adapters only
 * carry the system and user text plus the schema. The answer is accepted only as it is; nothing is repaired,
 * continued or replaced by the one-scene, one-shot template.
 */
export const SCRIPT_BREAKDOWN_SYSTEM_PROMPT = [
  "你是中文竖屏短剧的分镜师。",
  "只输出一个 json 对象，不要 Markdown 代码围栏，不要解释，不要工具调用。",
  "只拆解给出的剧本，不要增加剧本里没有的情节、人物或对白。",
  "不要包含 HTML、网址、projectId、reviewStatus、APPROVED 或 CURRENT。",
  "输出是待创作者修改和审核的草稿，不是审核结论；预计时长是计划，不是成片时长。",
].join("");

export interface ScriptBreakdownPrompt {
  system: string;
  user: string;
}

/** Read the legacy text editor or the validated v1 workbench envelope; unknown structures remain unsupported. */
export function scriptTextOf(content: unknown, sourceStoryContent?: unknown, format: "screenplay" | "storyboard" = "screenplay"): string | null {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const record = content as Record<string, unknown>;
  if (!Object.hasOwn(record, "text") || typeof record.text !== "string") return null;
  const keys = Object.keys(record);
  if (keys.length === 1) return record.text;
  if (keys.length !== 2 || !Object.hasOwn(record, "workbench")) return null;
  const envelope = record.workbench;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  const workbench = envelope as Record<string, unknown>;
  if (Object.keys(workbench).length !== 2 || !Object.hasOwn(workbench, "schema") || !Object.hasOwn(workbench, "script")
    || workbench.schema !== SCRIPT_WORKBENCH_SCHEMA) return null;
  const script = scriptWorkbenchScriptSchema.safeParse(workbench.script);
  if (!script.success || !sourceStoryContent || typeof sourceStoryContent !== "object" || Array.isArray(sourceStoryContent)) return null;
  const sourceEnvelope = (sourceStoryContent as Record<string, unknown>).workbench;
  if (!sourceEnvelope || typeof sourceEnvelope !== "object" || Array.isArray(sourceEnvelope)) return null;
  const source = sourceEnvelope as Record<string, unknown>;
  const plan = scriptWorkbenchPlanSchema.safeParse(source.plan);
  if (source.schema !== SCRIPT_WORKBENCH_SCHEMA || !plan.success) return null;
  const characters = plan.data.bible.characters;
  const ids = new Set(characters.map(character => character.id));
  if (ids.size !== characters.length || script.data.scenes.some(scene => scene.characterIds.some(id => !ids.has(id))
    || scene.beats.some(beat => beat.kind === "dialogue" && (!beat.characterId || !ids.has(beat.characterId) || !scene.characterIds.includes(beat.characterId))))) return null;
  const namedText = workbenchScriptText(script.data, characters);
  // Approval checks the structured script. Accept the original v1 ID projection only when byte-exact, then resolve
  // both old and new revisions with their immutable source story. Never trust unrelated stored text or a current plan.
  if (record.text !== namedText && record.text !== workbenchScriptText(script.data)) return null;
  return format === "storyboard" ? workbenchStoryboardText(script.data, characters) : namedText;
}

const L = SCRIPT_BREAKDOWN_LIMITS;

export function buildScriptBreakdownPrompt(input: ScriptBreakdownFrozenInput): ScriptBreakdownPrompt {
  const withFrames = input.promptVersion === SCRIPT_BREAKDOWN_PROMPT_VERSION;
  const characters = input.characters.length === 0
    ? ["（作品还没有角色设定：characterKeys 一律输出空数组 []）"]
    : input.characters.map((item) => `${item.key}：${item.name}`);
  const target = input.targetEpisodeSeconds === null
    ? "作品没有记录每集目标时长：各镜预计秒数之和控制在 60–90 秒左右。"
    : `每集目标约 ${String(input.targetEpisodeSeconds)} 秒：各镜预计秒数之和尽量接近这个目标。`;
  return {
    system: SCRIPT_BREAKDOWN_SYSTEM_PROMPT,
    user: [
      `任务：把第 ${String(input.episodeNo)} 集剧本拆成场景和镜头，输出 json。`,
      target,
      "",
      "范围（超出即视为无效，不会被修补）：",
      `- 场景 ${String(L.minScenes)}–${String(L.maxScenes)} 场，按剧本顺序，键依次为 S1、S2……。`,
      `- 镜头共 ${String(L.minShots)}–${String(L.maxShots)} 镜，每场 1–${String(L.maxShotsPerScene)} 镜；按场景顺序排列，同一场的镜头连续给出。`,
      "- 镜头键写成“场景键-序号”，例如 S1-1、S1-2、S2-1，不能重复；sceneKey 必须是上面已有的场景键。",
      `- plannedSeconds 为 ${String(L.minShotSeconds)}–${String(L.maxShotSeconds)} 的整数秒；全集合计 ${String(L.minTotalSeconds)}–${String(L.maxTotalSeconds)} 秒。`,
      `- heading ≤${String(L.headingMaxChars)} 字（如“内景 咖啡馆”），timeOfDay ≤${String(L.timeOfDayMaxChars)} 字（不知道时给空字符串），description ≤${String(L.descriptionMaxChars)} 字。`,
      `- shotType ≤${String(L.shotTypeMaxChars)} 字（如远景、全景、中景、近景、特写），camera 写机位、构图和运镜 ≤${String(L.cameraMaxChars)} 字，action ≤${String(L.actionMaxChars)} 字。`,
      ...(withFrames ? [`- firstFrame 写镜头开始时能画成一张图的构图（≤${String(L.firstFrameMaxChars)} 字）：谁在画面什么位置、视线朝向、手里持什么；接前一镜的动作结果。只写剧本支持的可见细节，运镜和动作发展分别写入 camera 和 action。`] : []),
      `- dialogue 每镜最多 ${String(L.maxLinesPerShot)} 句：line 必须逐字摘自剧本正文，speaker 必须是剧本里出现的说话人名字；没有对白时给 []。`,
      "- speaker 和 line 必须来自同一处明确的“说话人（可选表演提示）：对白”标注；旁白也须明确标注。不得换说话人或把动作说明当对白。",
      "- characterKeys 只能使用下面角色表里的键；表里没有的人物不要引用。对白的 speaker 是角色表里的角色时，该镜 characterKeys 必须包含这个角色的键（同名角色时写明其中一个）。",
      "",
      "角色表：",
      ...characters,
      "",
      "剧本正文（开始）",
      input.scriptText,
      "剧本正文（结束）",
      "",
      `episodeNo 必须是 ${String(input.episodeNo)}，schema 必须是 "${SCRIPT_BREAKDOWN_OUTPUT_SCHEMA}"。`,
      `示例结构：{"schema":"${SCRIPT_BREAKDOWN_OUTPUT_SCHEMA}","episodeNo":${String(input.episodeNo)},"scenes":[{"key":"S1","heading":"…","timeOfDay":"夜","description":"…"}],"shots":[{"key":"S1-1","sceneKey":"S1","shotType":"中景","camera":"…","action":"…",${withFrames ? '"firstFrame":"…",' : ""}"dialogue":[{"speaker":"…","line":"…"}],"characterKeys":["C1"],"plannedSeconds":4}]}`,
    ].join("\n"),
  };
}

export type ScriptBreakdownValidation =
  | { ok: true; output: ScriptBreakdownOutput }
  | { ok: false; code: ScriptBreakdownRejection };

export function unsafeBreakdownText(value: string): boolean {
  return /<\/?[a-zA-Z]/.test(value)
    || /javascript\s*:/i.test(value)
    || /https?:\/\//i.test(value)
    || /data:\s*text\/html/i.test(value);
}

function containsUnsafe(value: unknown): boolean {
  if (typeof value === "string") return unsafeBreakdownText(value);
  if (Array.isArray(value)) return value.some((item) => containsUnsafe(item));
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some((item) => containsUnsafe(item));
  return false;
}

/** Whitespace never decides a match: spaces, tabs, line breaks and full-width spaces are removed on both sides. */
export function normalizeForMatch(value: string): string {
  // NFKC turns the full-width space into a plain one, and \s covers both anyway.
  return value.normalize("NFKC").replace(/\s+/gu, "");
}

const QUOTES = /^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu;

/** True when the line, without surrounding quotes and whitespace, occurs in the script exactly. */
export function lineInScript(line: string, normalizedScript: string): boolean {
  const normalized = normalizeForMatch(line).replace(QUOTES, "");
  return normalized.length > 0 && normalizedScript.includes(normalized);
}

/**
 * Read explicit speaker labels, not names and sentences found anywhere in the script. Supports colon variants,
 * optional parenthesized performance notes after the speaker and quoted dialogue. A label on its own may introduce
 * one following quoted line; an unmarked action or prose line never inherits the previous speaker.
 */
function attributedDialogue(script: string): Array<{ speaker: string; line: string }> {
  const result: Array<{ speaker: string; line: string }> = [];
  let pendingSpeaker: string | null = null;
  for (const rawLine of script.split(/\r?\n/u)) {
    const line = normalizeForMatch(rawLine);
    const labelled = /^([^:]{1,160}):(.*)$/u.exec(line);
    if (labelled) {
      pendingSpeaker = null;
      const label = labelled[1]!.replace(QUOTES, "");
      const speaker = /^([^():]{1,20})(?:\([^()]{0,120}\))?$/u.exec(label)?.[1];
      if (!speaker) continue;
      const dialogue = labelled[2]!.replace(QUOTES, "");
      if (dialogue.length > 0) result.push({ speaker, line: dialogue });
      else pendingSpeaker = speaker;
    } else {
      if (pendingSpeaker && /^["'“‘「『].+["'”’」』]$/u.test(line)) {
        result.push({ speaker: pendingSpeaker, line: line.replace(QUOTES, "") });
      }
      pendingSpeaker = null;
    }
  }
  return result;
}

/** A speaker or character name as dialogue attribution compares it: whitespace and outer quotes ignored. */
function speakerName(name: string): string {
  return normalizeForMatch(name).replace(QUOTES, "");
}

export function plannedTotalSeconds(output: ScriptBreakdownOutput): number {
  return output.shots.reduce((sum, shot) => sum + shot.plannedSeconds, 0);
}

function duplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/**
 * Accepts a model answer only when it is one JSON object of the output schema for exactly the frozen episode, with
 * unique keys, every scene and character reference present, at least one shot per scene, shots grouped in scene
 * order, keys matching their scene and position (S1, S2, …; S1-1, S1-2, …), every dialogue line attributed to its
 * speaker in the frozen script, the key of every speaking frozen character referenced by its shot, and a total planned
 * duration inside the range.
 */
export function validateScriptBreakdownOutput(content: string, input: Pick<ScriptBreakdownFrozenInput, "episodeNo" | "scriptText" | "characters"> & Partial<Pick<ScriptBreakdownFrozenInput, "promptVersion">>): ScriptBreakdownValidation {
  if (content.trim().length === 0) return { ok: false, code: "invalid_json" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return { ok: false, code: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, code: "invalid_json" };
  const claimed = (parsed as { episodeNo?: unknown }).episodeNo;
  if (typeof claimed === "number" && claimed !== input.episodeNo) return { ok: false, code: "episode_mismatch" };
  const result = scriptBreakdownOutputSchema.safeParse(parsed);
  if (!result.success) return { ok: false, code: "invalid_output" };
  const output = result.data;
  if (output.episodeNo !== input.episodeNo) return { ok: false, code: "episode_mismatch" };
  if (output.shots.some(shot => (shot.firstFrame !== undefined) !== (input.promptVersion === SCRIPT_BREAKDOWN_PROMPT_VERSION))) return { ok: false, code: "invalid_output" };
  if (containsUnsafe(output)) return { ok: false, code: "unsafe_content" };
  if (duplicates(output.scenes.map((scene) => scene.key)) || duplicates(output.shots.map((shot) => shot.key))) {
    return { ok: false, code: "duplicate_key" };
  }
  const sceneIndex = new Map(output.scenes.map((scene, index) => [scene.key, index] as const));
  const characterKeys = new Set(input.characters.map((item) => item.key));
  for (const shot of output.shots) {
    if (!sceneIndex.has(shot.sceneKey)) return { ok: false, code: "missing_reference" };
    if (shot.characterKeys.some((key) => !characterKeys.has(key)) || duplicates(shot.characterKeys)) {
      return { ok: false, code: "missing_reference" };
    }
  }
  if (output.scenes.some((scene) => !output.shots.some((shot) => shot.sceneKey === scene.key))) {
    return { ok: false, code: "missing_reference" };
  }
  // Shots come scene by scene in scene order, so the shot order inside a scene is the order given.
  let previous = 0;
  for (const shot of output.shots) {
    const index = sceneIndex.get(shot.sceneKey)!;
    if (index < previous) return { ok: false, code: "invalid_output" };
    previous = index;
  }
  if (output.scenes.some((scene) => output.shots.filter((shot) => shot.sceneKey === scene.key).length > L.maxShotsPerScene)) {
    return { ok: false, code: "invalid_output" };
  }
  // Keys follow the prompt's contract: scenes S1, S2, … in order, and each shot "<its scene key>-<its position in that
  // scene>". A key naming another scene or another position is refused; nothing is renamed or renumbered.
  if (output.scenes.some((scene, index) => scene.key !== `S${String(index + 1)}`)) return { ok: false, code: "invalid_output" };
  const positions = new Map<string, number>();
  for (const shot of output.shots) {
    const position = (positions.get(shot.sceneKey) ?? 0) + 1;
    positions.set(shot.sceneKey, position);
    if (shot.key !== `${shot.sceneKey}-${String(position)}`) return { ok: false, code: "invalid_output" };
  }
  const dialogue = attributedDialogue(input.scriptText);
  // Frozen characters by their name, normalized as speakers are. A name can belong to several characters.
  const byName = new Map<string, string[]>();
  for (const character of input.characters) {
    const name = speakerName(character.name);
    byName.set(name, [...byName.get(name) ?? [], character.key]);
  }
  for (const shot of output.shots) {
    for (const item of shot.dialogue) {
      const speaker = speakerName(item.speaker);
      if (!dialogue.some((source) => source.speaker === speaker && lineInScript(item.line, source.line))) {
        return { ok: false, code: "dialogue_not_in_script" };
      }
      // A line spoken by a frozen character makes the shot depend on that character: its key must be referenced, so the
      // shot's character reference (and staleness on a new character revision) follows. Another character's key does not
      // count; with several characters of that name the answer must name one of them (none is chosen here). A speaker who
      // is no frozen character (narration, an extra) needs no key and none is invented.
      const candidates = byName.get(speaker);
      if (candidates && !candidates.some((key) => shot.characterKeys.includes(key))) return { ok: false, code: "missing_reference" };
    }
  }
  const total = plannedTotalSeconds(output);
  if (total < L.minTotalSeconds || total > L.maxTotalSeconds) return { ok: false, code: "duration_out_of_range" };
  return { ok: true, output };
}

/** Shots of one scene in their order. */
export function shotsOfScene(output: ScriptBreakdownOutput, sceneKey: string): ScriptBreakdownShot[] {
  return output.shots.filter((shot) => shot.sceneKey === sceneKey);
}

/** The dialogue column of a shot revision: one "speaker：line" per line, null without dialogue. */
export function breakdownDialogueText(shot: ScriptBreakdownShot): string | null {
  return shot.dialogue.length === 0 ? null : shot.dialogue.map((item) => `${item.speaker.trim()}：${item.line.trim()}`).join("\n");
}

/** The visual prompt column of a shot revision, composed from the separate fields; nothing is invented. */
export function breakdownShotPromptText(scene: ScriptBreakdownScene, shot: ScriptBreakdownShot, firstFrame: string | null | undefined = shot.firstFrame, style?: string): string {
  const time = scene.timeOfDay.trim();
  const setting = `${scene.heading.trim()}${time ? `（${time}）` : ""}`;
  if (firstFrame) {
    const prompt = [setting, shot.shotType.trim(), style?.trim(), firstFrame.trim()].filter(Boolean).join("；");
    // Long imported frame descriptions remain intact in the frozen candidate. The editable shot prompt is
    // also used by the 800 UTF-16-unit first-frame video profile; keep the ellipsis and surrogate pairs intact.
    if (prompt.length > 800) return prompt.slice(0, 799).replace(/[\uD800-\uDBFF]$/u, "") + "…";
    return prompt;
  }
  return [setting, shot.shotType.trim(), shot.camera.trim(), shot.action.trim()].join("；");
}

/** Motion prompt for an external image-to-video tool. Empty when the shot has no camera, action or dialogue. */
export function composeShotVideoPrompt(input: {
  heading: string;
  shotType: string;
  camera: string;
  action: string;
  dialogue: string | null;
  plannedSeconds: number | null;
}): string {
  const camera = input.camera.trim();
  const action = input.action.trim();
  const dialogue = input.dialogue?.trim() ?? "";
  if (!camera && !action && !dialogue) return "";
  const seconds = input.plannedSeconds && input.plannedSeconds > 0 ? `${String(input.plannedSeconds)} 秒` : "";
  return [
    "以本镜剧情图为第一帧。",
    input.heading.trim() ? `场景：${input.heading.trim()}。` : "",
    input.shotType.trim() ? `景别：${input.shotType.trim()}。` : "",
    camera ? `镜头运动：${camera}。动作按这个运镜连续发生，视角跟着变化。` : "",
    action ? `连续动作：${action}。表情随着动作变化，结束时停在动作完成的画面。` : "",
    dialogue ? `对白与口型：${dialogue}。说话时口型跟上这句对白。` : "",
    seconds ? `视频时长：${seconds}。` : "",
    "环境声保留现场本来的声音。起始画面是剧情图，结束画面接到下一镜。人物的脸、服装和场景陈设保持与剧情图一致，不要中途更换。",
  ].filter(Boolean).join("");
}

/** Video prompt composed from the shot plan. It does not reuse the still-image prompt. */
export function breakdownShotVideoPrompt(scene: ScriptBreakdownScene, shot: ScriptBreakdownShot): string {
  const dialogue = shot.dialogue.map((item) => `${item.speaker.trim()}：${item.line.trim()}`).filter((line) => line !== "：").join("\n");
  return composeShotVideoPrompt({
    heading: scene.heading,
    shotType: shot.shotType,
    camera: shot.camera,
    action: shot.action,
    dialogue: dialogue || null,
    plannedSeconds: shot.plannedSeconds,
  });
}
