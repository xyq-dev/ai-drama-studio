import type { FilmArtifact, FilmProductionRun } from "@ai-drama/contracts";

export interface FilmScreenplayLine { lineId: string; characterId: string; text: string }
export interface FilmScreenplayScene {
  sceneId: string; heading: string; action: string; ending: string; dialogue: FilmScreenplayLine[];
  sound: string; sourceExcerpt: string; estimatedDurationMs: number;
}
export interface FilmScreenplayContent extends Record<string, unknown> {
  episodeNo: number; title: string; body: string; scenes: FilmScreenplayScene[];
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value);
export const isFilmScreenplay = (artifact: FilmArtifact) => ["screenplay", "screenplay_candidate"].includes(artifact.kind);

/** Read only the supported scene representation; free prose cannot safely replace production facts. */
export function readFilmScreenplay(content: Record<string, unknown>): FilmScreenplayContent | null {
  if (!Number.isInteger(content.episodeNo) || Number(content.episodeNo) < 1 || Number(content.episodeNo) > 60
    || typeof content.title !== "string" || typeof content.body !== "string" || !Array.isArray(content.scenes)
    || !content.scenes.length || content.scenes.length > 200) return null;
  for (const scene of content.scenes) {
    if (!record(scene) || !identifier(scene.sceneId) || ![scene.heading, scene.action, scene.ending, scene.sound, scene.sourceExcerpt].every(value => typeof value === "string")
      || !Number.isInteger(scene.estimatedDurationMs) || !Array.isArray(scene.dialogue) || scene.dialogue.length > 100
      || !scene.dialogue.every(line => record(line) && identifier(line.lineId) && identifier(line.characterId) && typeof line.text === "string")) return null;
  }
  return content as FilmScreenplayContent;
}

/** Draft recovery may change only the fields exposed by the editor, never the locked identities. */
export function restoreFilmScreenplayDraft(original: FilmScreenplayContent, scenes: unknown): FilmScreenplayContent | null {
  const saved = readFilmScreenplay({ ...original, scenes });
  if (!saved || saved.scenes.length !== original.scenes.length || saved.scenes.some((scene, index) => {
    const prior = original.scenes[index]!;
    return scene.sceneId !== prior.sceneId || scene.heading !== prior.heading || scene.ending !== prior.ending
      || scene.sourceExcerpt !== prior.sourceExcerpt || scene.dialogue.length !== prior.dialogue.length
      || scene.dialogue.some((line, lineIndex) => line.lineId !== prior.dialogue[lineIndex]?.lineId || line.characterId !== prior.dialogue[lineIndex]?.characterId);
  })) return null;
  return { ...original, scenes: original.scenes.map((scene, index) => ({ ...scene, action: saved.scenes[index]!.action,
    sound: saved.scenes[index]!.sound, estimatedDurationMs: saved.scenes[index]!.estimatedDurationMs,
    dialogue: scene.dialogue.map((line, lineIndex) => ({ ...line, text: saved.scenes[index]!.dialogue[lineIndex]!.text })),
  })) };
}

export function filmCharacterNames(run: FilmProductionRun): Record<string, string> {
  const characters = run.artifacts.find(artifact => artifact.kind === "characters" && artifact.current && !artifact.stale)?.content.characters;
  return Object.fromEntries(Array.isArray(characters) ? characters.filter(value => record(value) && typeof value.id === "string" && typeof value.name === "string").map(value => [value.id, value.name]) : []);
}

export function buildFilmScreenplayRevision(draft: FilmScreenplayContent, names: Record<string, string> = {}): FilmScreenplayContent {
  const body = [`第${draft.episodeNo}集 · ${draft.title}`, ...draft.scenes.map(scene => [scene.heading, scene.action,
    ...scene.dialogue.map(line => `${names[line.characterId] ?? line.characterId}：${line.text}`),
    ...(scene.sound.trim() ? [`声音：${scene.sound}`] : []), `场尾：${scene.ending}`,
  ].join("\n\n"))].join("\n\n");
  return { ...draft, scenes: draft.scenes.map(scene => ({ ...scene, dialogue: scene.dialogue.map(line => ({ ...line })) })), body };
}

export function filmScreenplayEditError(draft: FilmScreenplayContent, names: Record<string, string>): string | null {
  for (const [index, scene] of draft.scenes.entries()) {
    if (!scene.action.trim() || scene.action.length > 12000) return `第 ${index + 1} 场的可拍动作须为 1–12000 字。`;
    if (scene.dialogue.some(line => !line.text.trim() || line.text.length > 2000)) return `第 ${index + 1} 场的每句对白须为 1–2000 字。`;
    if (scene.sound.length > 2000) return `第 ${index + 1} 场的声音说明不能超过 2000 字。`;
    if (!Number.isInteger(scene.estimatedDurationMs) || scene.estimatedDurationMs < 1000 || scene.estimatedDurationMs > 600000) return `第 ${index + 1} 场的预估时长须为 1–600 秒。`;
  }
  return buildFilmScreenplayRevision(draft, names).body.length > 120000 ? "完整剧本超过 120000 字，请精简场次内容。" : null;
}
