import {
  autoBibleSchema, autoEpisodeSchema, autoStageEpisodeNo,
  type AutoBible, type AutoCreationRunView, type AutoEpisode, type ScriptWorkbenchEpisode,
  type ScriptWorkbenchPlan, type ScriptWorkbenchSnapshot,
} from "@ai-drama/contracts";
import { workbenchScriptText } from "@ai-drama/domain/script-workbench";
import { AutoCreationClient, stageOf } from "./auto-creation-client";
import type { BoardShot } from "./creator-board";
import type { Aggregate } from "./project-base";
import { revisionLabel, workbenchPlan, workbenchScript } from "./script-workbench-model";
import { StudioClient } from "./studio-client";

const client = new StudioClient();
const auto = new AutoCreationClient();

interface Scene {
  title: string;
  text: string;
  notes?: string;
}

interface Reading {
  title: string;
  scenes: Scene[];
  text?: string;
  legacy?: boolean;
  end?: string;
}

export interface LibraryEpisode extends Reading {
  id: string;
  episodeNo: number;
  status: string;
  draftUrl?: string;
  reviewStory?: boolean;
}

interface Profile {
  id: string;
  name: string;
  source: "story" | "auto" | "project" | "shot";
  fields: Record<string, string>;
  revisionId?: string | null;
}

export interface LibraryData {
  episodes: LibraryEpisode[];
  profiles: Profile[];
  characters: Aggregate[];
  runUrl?: string;
  warnings: string[];
}

const number = (n: number) => String(n).padStart(2, "0");
const sceneTitle = (place: string, interior: string | undefined, time: string) =>
  [place, interior && (interior === "EXT" ? "外景" : "内景"), time].filter(Boolean).join(" · ");

/** Plain scripts are authoritative. Only split explicit scene headings written by the existing editors. */
function plainReading(value: string, title: string, no: number): Reading {
  const lines = value.split(/\r?\n/u);
  const prefix = `第 ${no} 集\u3000`;
  if (lines[0]?.startsWith(prefix)) title = lines.shift()!.slice(prefix.length) || title;
  const reading: Reading = { title, scenes: [], text: "", legacy: true };
  for (const line of lines) {
    const match = /^场 \d+\u3000(内景|外景)\u3000(.+)\u3000(.+)$/u.exec(line);
    const heading = match ? `${match[2]} · ${match[1]} · ${match[3]}` : /^【场景】(.+)$/u.exec(line)?.[1];
    const last = reading.scenes.at(-1);
    if (heading) reading.scenes.push({ title: heading, text: "" });
    else if (!last) reading.text += line + "\n";
    else if (/^(镜头设计|素材需求)：/u.test(line)) last.notes = (last.notes ?? "") + line + "\n";
    else if (line.startsWith("交接事实：")) reading.end = line;
    else last.text += line + "\n";
  }
  return reading;
}

function savedReading(item: ScriptWorkbenchEpisode, plan: ScriptWorkbenchPlan | null): Reading {
  const revision = item.script;
  const value = revision?.content?.text;
  const text = typeof value === "string" ? value : "";
  const script = revision?.content && workbenchScript(revision);
  const cast = revision?.freshnessStatus === "STALE" ? undefined : plan?.bible.characters;
  // A plain-text edit can leave an older structured payload behind. Never replace the editor's new text with it.
  if (!script || (text && text !== workbenchScriptText(script, cast) && text !== workbenchScriptText(script))) {
    return plainReading(text, item.title, item.episodeNo);
  }
  const names = new Map(cast?.map(person => [person.id, person.name]));
  const name = (id: string) => names.get(id) ?? id;
  const labels = { action: "△ ", sound: "【声音】", pause: "【停顿】" };
  return {
    title: script.title || item.title,
    text: [script.openingHook && `开场：${script.openingHook}`, script.change && `当集改变：${script.change}`].filter(Boolean).join("\n"),
    scenes: script.scenes.map(scene => ({
      title: sceneTitle(scene.heading, scene.interiorExterior, scene.timeOfDay === "DAY" ? "日" : "夜"),
      text: [
        scene.characterIds.length && `出场：${scene.characterIds.map(name).join("、")}`,
        ...scene.beats.map(beat => beat.kind === "dialogue"
          ? `${name(beat.characterId || "未绑定角色")}：${beat.text}`
          : `${labels[beat.kind]}${beat.text}${beat.seconds ? `（${beat.seconds} 秒）` : ""}`),
      ].filter(Boolean).join("\n"),
    })),
    end: script.endingHandoff && `集尾交接：${script.endingHandoff}`,
  };
}

function draftReading(episode: AutoEpisode, bible?: Pick<AutoBible, "characters" | "locations">): Reading {
  const names = new Map(bible?.characters.map(person => [person.id, person.name]));
  const name = (id: string) => names.get(id) ?? id;
  return {
    title: episode.title,
    scenes: episode.scenes.map(scene => {
      const location = bible?.locations.find(place => place.id === scene.locationId);
      return {
        title: sceneTitle(location?.name ?? scene.locationId, location?.intExt, scene.timeOfDay),
        text: [
          `出场：${scene.characterIds.map(name).join("、")}`, `△ ${scene.action}`,
          ...scene.dialogue.map(line => `${name(line.characterId)}${line.delivery ? `（${line.delivery}）` : ""}：${line.line}`),
          scene.sound && `【声音】${scene.sound}`,
        ].filter(Boolean).join("\n"),
        notes: [
          ...scene.shots.map(shot => `${number(shot.shotNo)}  ${shot.framing} · ${shot.description}（${shot.seconds} 秒）`),
          scene.assetNeeds.length && `素材需求：${scene.assetNeeds.join("、")}`,
        ].filter(Boolean).join("\n"),
      };
    }),
    end: `集尾交接：${episode.handoffFacts.join("；")}`,
  };
}

function episodeReading(item: ScriptWorkbenchEpisode, plan: ScriptWorkbenchPlan | null, run: AutoCreationRunView | null, bible?: Pick<AutoBible, "characters" | "locations">): LibraryEpisode {
  const { id, episodeNo, title } = item;
  const base = { id, episodeNo, title, scenes: [] };
  if (item.currentScriptRevisionId || item.script) {
    if (!item.script?.content || item.currentScriptRevisionId !== item.script.id) return { ...base, status: "当前版本无法读取" };
    return { ...base, ...savedReading(item, plan), status: revisionLabel(item.script) };
  }
  if (run) {
    const key = `episode:${episodeNo}`;
    const original = stageOf(run, key);
    const current = stageOf(run, run.currentEpisodes[key] ?? "");
    // Placement belongs to the original stage. Even after deletion a saved/conflicted draft must not reappear.
    if (original?.scriptSave === "pending" && current?.state === "completed" && autoStageEpisodeNo(current.stageKey) === episodeNo
      && !current.supersededBy && !current.upstreamChanged) {
      const result = autoEpisodeSchema(run.episodeCount).strip().safeParse(current.output);
      if (result.success && result.data.episodeNo === episodeNo) {
        return { ...base, ...draftReading(result.data, bible), status: "自动创作稿 · 未写入剧本", draftUrl: autoUrl(run) };
      }
      return { ...base, status: "创作稿内容不完整" };
    }
  }
  return { ...base, status: "尚未编写" };
}

function autoUrl(run: AutoCreationRunView) {
  return `/projects/${encodeURIComponent(run.projectId)}/auto?run=${encodeURIComponent(run.runId)}`;
}

async function loadCharacters(projectId: string, signal: AbortSignal): Promise<Aggregate[]> {
  const result: Aggregate[] = [];
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { items: Aggregate[]; nextCursor: string | null } = await client.get(
      `/projects/${projectId}/characters${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal },
    );
    result.push(...page.items);
    cursor = page.nextCursor;
    if (cursor && visited.has(cursor)) throw new Error("角色列表未更新");
    if (cursor) visited.add(cursor);
  } while (cursor);
  return result;
}

export async function loadLibrary(projectId: string, cast: boolean, signal: AbortSignal): Promise<LibraryData> {
  const warnings: string[] = [];
  const pathId = encodeURIComponent(projectId);
  const [snapshot, characters] = await Promise.all([
    client.get<ScriptWorkbenchSnapshot>(`/projects/${pathId}/script-workbench`, { signal }),
    cast ? loadCharacters(pathId, signal).catch(() => { warnings.push("角色列表读取失败"); return []; }) : [],
  ]);
  if (snapshot.project.id !== projectId) throw new Error("作品信息已变化");
  const plan = snapshot.story?.content ? workbenchPlan(snapshot.story) : null;
  let run: AutoCreationRunView | null = null;
  if (snapshot.project.writingMode !== "series" && (cast ? !plan : snapshot.episodes.some(item => !item.currentScriptRevisionId))) {
    try {
      const latest = await auto.latest(pathId, signal);
      if (latest && (latest.projectId !== projectId || !latest.currentEpisodes || !Array.isArray(latest.stages))) throw new Error();
      run = latest;
    } catch {
      warnings.push("自动创作稿读取失败");
    }
  }
  const stage = run && stageOf(run, "bible");
  const bible = stage?.state === "completed" && !stage.upstreamChanged
    ? autoBibleSchema.pick({ characters: true, locations: true }).strip().safeParse(stage.output).data : undefined;
  const story = snapshot.story;
  const reviewStory = Boolean(story && story.id === run?.storyRevisionId && story.reviewStatus !== "APPROVED");
  const episodes = snapshot.episodes.map(item => {
    const reading = episodeReading(item, plan, run, bible);
    return reading.draftUrl && reviewStory ? { ...reading, reviewStory } : reading;
  }).sort((a, b) => a.episodeNo - b.episodeNo);
  const profiles: Profile[] = [];
  if (plan) {
    for (const person of plan.bible.characters) profiles.push({
      id: person.id, name: person.name, source: "story",
      fields: { 外貌: person.appearance, 别名: person.aliases, 已知信息: person.knownInformation, 说话方式: person.voice },
    });
  } else if (bible && run && (snapshot.story ? snapshot.story.id === run.storyRevisionId
    : !snapshot.episodes.some(item => item.currentScriptRevisionId))) {
    for (const person of bible.characters) profiles.push({
      id: person.id, name: person.name, source: "auto",
      fields: { 身份: person.identity, 目标: person.goal, 动机: person.motivation, 弱点: person.weakness, 说话方式: person.voice },
    });
  }
  return { episodes, profiles, characters, runUrl: run ? autoUrl(run) : undefined, warnings };
}

export async function loadProfile(projectId: string, id: string, revisionId: string, signal: AbortSignal) {
  const page = await client.get<{ aggregate: Aggregate; items: Array<{ id: string; content: Record<string, unknown> }> }>(
    `/projects/${encodeURIComponent(projectId)}/characters/${encodeURIComponent(id)}/revisions`, { signal },
  );
  const content = page.items.find(item => item.id === revisionId)?.content;
  if (!content || page.aggregate.entityId !== id || page.aggregate.currentRevisionId !== revisionId) throw new Error();
  const labels: Record<string, string> = {
    text: "人物设定", description: "人物简介", identity: "身份", appearance: "外貌", aliases: "别名",
    goal: "目标", motivation: "动机", weakness: "弱点", personality: "性格", voice: "说话方式", knownInformation: "已知信息", note: "备注",
  };
  const fields: Record<string, string> = {};
  for (const [key, label] of Object.entries(labels)) {
    const value = content[key];
    if (typeof value === "string" && value.trim()) fields[label] = value;
  }
  return fields;
}

/** Production IDs are authoritative. A unique name can associate a story-only profile with a shot, never two speakers. */
export function castList(data: LibraryData, shots: BoardShot[]) {
  const people = new Map<string, Profile>();
  for (const item of data.characters) people.set(item.entityId, {
    id: item.entityId, name: item.name || "未命名角色", source: "project", fields: {}, revisionId: item.currentRevisionId,
  });
  const addSpeaker = (id: string, name: string) => {
    if (id && id !== "narrator" && !people.has(id)) people.set(id, { id, name, source: "shot", fields: {} });
  };
  for (const shot of shots) {
    for (const person of shot.characterOptions ?? []) addSpeaker(person.id, person.name);
    for (const line of shot.lines) addSpeaker(line.speakerId, line.speakerName);
  }
  const cast = [...people.values()];
  const profiles = data.profiles.flatMap(profile => {
    const matches = cast.filter(item => item.name === profile.name);
    const match = matches.length === 1 && data.profiles.filter(item => item.name === profile.name).length === 1 ? matches[0] : null;
    if (!match) return [profile];
    if (match.source === "project") return [];
    people.delete(match.id);
    return [{ ...profile, id: match.id }];
  });
  return [...profiles, ...people.values()].map(person => {
    const related = shots.filter(shot => shot.characterOptions?.some(item => item.id === person.id)
      || shot.lines.some(line => line.speakerId === person.id));
    const lines = related.flatMap(shot => shot.lines.filter(line => line.speakerId === person.id));
    return { ...person, shots: related, lines };
  });
}
