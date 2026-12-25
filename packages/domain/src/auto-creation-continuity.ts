import type { AutoBible, AutoCheckFinding, AutoEpisode, AutoOutline } from "@ai-drama/contracts";
import { continuityFields } from "./auto-creation-patch";

type Finding = Omit<AutoCheckFinding, "id">;
const digits = "零一二三四五六七八九";
function seconds(value: string): number {
  if (/^\d+$/u.test(value)) return Number(value);
  if (value === "两") return 2;
  if (!value.includes("十")) return digits.indexOf(value);
  const [tens, units] = value.split("十");
  return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
}

// Deliberately restrict estimates to explicit blocking instructions, not arbitrary time in the story.
const hold = /(?:静候|静默|沉默|定格|停留|停顿|静止|黑场|空镜)(?:持续|保持|约)?(\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])秒/gu;
const lastShotLength = /(?:最后一镜|末镜)(?:时长|持续|共|长|用时)?(?:为|约)?(\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])秒/gu;

// Scope a negation to the instruction it precedes. A later, positive instruction still applies.
const negated = /(?:不|不要|不能|不必|不用|不得|不可|不应|不许|不需要|无需|无须|别|勿|禁止|严禁|避免|取消)(?:再|继续|额外)?(?:在|让|安排|保留|采用)?(?:画面|镜头)?$/u;
function* requiredTimings(text: string, pattern: RegExp) {
  for (const match of text.matchAll(pattern)) {
    if (!negated.test(text.slice(0, match.index))) yield match;
  }
}

function crowdedSecond(value: string): boolean {
  // Stop at the sentence boundary. A final one-second hold following earlier action is legitimate.
  for (const [, clause] of requiredTimings(value, /(?:最后(?:一|1)秒|末秒)(?!之前|以前|前|后|钟?结束后)([^。！？；\n]{1,110})/gu)) {
    if (/^(?:不再|不应|不要|不得|禁止|无需|不能)/u.test(clause!)) continue;
    const actions = clause!.split(/[,，、]|然后|接着|随后|再(?=[^次])/u)
      .filter(part => !/不要|不得|禁止|不再|已经|无需|之前|此前|不动|完成后/u.test(part)
        && /核对|对纹|比对|对齐|翻[正转开过动卡面]|按[下住稳定字]|抬[起手脚头]|伸[手出]|移[开走动]|转[身头动]|[打推拉揭]开|关[上门]|[取拿放]出|递[出给过]|[拿放举]起|放下|接过|收回|抽出|起身|走[近出进]|冲[出进]|读出/u.test(part));
    if (actions.length >= 2) return true;
  }
  return false;
}

function timingProblem(value: string, available: number, finalShot: boolean): string | undefined {
  const text = value.replace(/\s+/gu, "");
  if (finalShot) {
    for (const duration of requiredTimings(text, lastShotLength)) {
      if (seconds(duration[1]!) !== available) return `写明「${duration[0]}」，分镜末镜为 ${available} 秒，请统一时长。`;
    }
  }
  if (crowdedSecond(text)) return "末秒安排了多个连续动作，请把动作提前到末镜，最后一秒只保留清晰落点。";
  return undefined;
}

/** Recompute from the latest merged texts at every review. No additional provider call or automatic rewrite. */
export function continuityFindings(episode: AutoEpisode, single?: { bible: AutoBible; outline: AutoOutline }): Finding[] {
  const result: Finding[] = [];
  const target = `episode:${episode.episodeNo}`;
  const lastShot = episode.scenes.at(-1)?.shots.at(-1);
  if (!lastShot) return result;
  const inspect = (scope: string, field: string, value: string) => {
    const detail = timingProblem(value, lastShot.seconds, true);
    if (detail) result.push({ check: "ending_continuity", target: scope, severity: "high", detail: `${field}：${detail}` });
  };
  if (single) {
    const { bible, outline } = single;
    for (const field of continuityFields(bible)) inspect("bible", field.target, field.value);
    inspect("bible", "bible.logline", bible.logline);
    inspect("bible", "bible.synopsis", bible.synopsis);
    bible.story.keyChoices.forEach((choice, i) => {
      inspect("bible", `bible.keyChoices.${i + 1}.choice`, choice.choice);
      inspect("bible", `bible.keyChoices.${i + 1}.consequence`, choice.consequence);
    });
    bible.story.causalChain.forEach((value, i) => inspect("bible", `bible.causalChain.${i + 1}`, value));
    const entry = outline.episodes[0]!;
    for (const key of ["action", "turn", "result", "handoff", "newInformation"] as const) {
      inspect("outline", `outline.${key}`, entry[key]);
    }
    inspect("outline", "outline.resolution", outline.resolution);
    outline.storyProse?.forEach((value, i) => inspect("outline", `story.${i + 1}`, value));
  }
  episode.handoffFacts.forEach((value, i) => inspect(target, `handoff.${i + 1}`, value));
  for (const scene of episode.scenes) {
    const prefix = `第 ${scene.sceneNo} 场`;
    const duration = scene.shots.reduce((total, shot) => total + shot.seconds, 0);
    // Generous upper bound, with a one-second tolerance. Do not charge punctuation as speech.
    const speech = scene.dialogue.reduce((total, line) =>
      total + (line.line.match(/\p{Script=Han}|[A-Za-z0-9]+/gu)?.length ?? 0), 0);
    if (speech > (duration + 1) * 8) {
      result.push({ check: "scene_speech", target, severity: "high",
        detail: `${prefix}仅 ${duration} 秒，约有 ${speech} 个口播字词，按每秒 8 字估算仍过密。请精简对白或调配镜头时长。` });
    }
    if (scene === episode.scenes.at(-1)) inspect(target, `${prefix}动作`, scene.action);
    for (const shot of scene.shots) {
      const timed = Array.from(requiredTimings(shot.description.replace(/\s+/gu, ""), hold))
        .find(match => seconds(match[1]!) > shot.seconds);
      const issue = timed
        ? `写明「${timed[0]}」，超过本镜 ${shot.seconds} 秒，请缩短动作或调整镜头时长。`
        : timingProblem(shot.description, lastShot.seconds, shot === lastShot);
      if (issue) result.push({ check: "shot_timing", target, severity: "high",
        detail: `${prefix}第 ${shot.shotNo} 镜：${issue}` });
    }
  }
  return result;
}
