import { filmEditShotSchema, type FilmEditPreview, type FilmEditShot } from "@ai-drama/contracts";

export type EditPatch = Partial<FilmEditShot> | ((shot: FilmEditShot) => Partial<FilmEditShot>);
export type EditTrack = "video" | "subtitle" | "voice" | "music" | "sfx";
export type EditLocks = Record<EditTrack, boolean>;
export type EditPlan = Pick<FilmEditPreview, "aspectRatio" | "shots">;

export function defaults(shotId: string): FilmEditShot {
  return {
    shotId, voiceGain: 100, musicGain: 100, sfxGain: 100, music: "auto", sfx: "auto",
    ducking: true, transition: "cut", pushIn: false, subtitle: "white",
    voiceDelayMs: 0, musicDelayMs: 0, sfxDelayMs: 0, sfxEndMs: 0, subtitleOffsetMs: 0,
  };
}
export const musicLabel = (value: FilmEditShot["music"]) =>
  ({ auto: "按画面匹配", day: "晨光序曲", night: "雨夜回声", import: "导入音乐" })[value];
export const sfxLabel = (value: FilmEditShot["sfx"]) =>
  ({ auto: "按画面匹配", rain: "雨声", traffic: "车流声", wind: "风声", water: "流水声",
    room: "室内环境", steps: "脚步声", brake: "刹车声", knock: "敲门声", import: "导入音效" })[value];

const tracks: Record<Exclude<keyof FilmEditShot, "shotId">, EditTrack[]> = {
  transition: ["video"], pushIn: ["video"], subtitle: ["subtitle"], subtitleOffsetMs: ["subtitle"],
  voiceGain: ["voice"], voiceDelayMs: ["voice", "subtitle"], music: ["music"], musicDelayMs: ["music"],
  musicGain: ["music"], sfx: ["sfx"], sfxGain: ["sfx"], sfxDelayMs: ["sfx"], sfxEndMs: ["sfx"],
  ducking: ["music", "sfx"],
};

export function updatePlan(plan: EditPlan, ids: string[], patch: EditPatch, locks: EditLocks): EditPlan {
  const selected = new Set(ids);
  let changed = false;
  const shots = plan.shots.map(shot => {
    if (!selected.has(shot.shotId)) return shot;
    const delta = typeof patch === "function" ? patch({ ...shot }) : patch;
    const next = { ...shot };
    for (const key of Object.keys(tracks) as (keyof typeof tracks)[]) {
      if (Object.hasOwn(delta, key) && delta[key] !== shot[key] && !tracks[key].some(t => locks[t])) {
        Object.assign(next, { [key]: delta[key] });
        changed = true;
      }
    }
    const result = filmEditShotSchema.safeParse(next);
    if (!result.success) throw new Error("请检查音量、时间范围和锁定轨道，音效结束须晚于开始。");
    return result.data;
  });
  return changed ? { ...plan, shots } : plan;
}

export function readEditPlan(raw: string | null, initial: EditPlan): EditPlan {
  if (!raw) return initial;
  try {
    const draft = JSON.parse(raw);
    if (!["16:9", "9:16", "1:1"].includes(draft.aspectRatio) || !Array.isArray(draft.shots)
      || draft.shots.length !== initial.shots.length) return initial;
    const shots = filmEditShotSchema.array().parse(draft.shots);
    if (shots.some((s, i) => s.shotId !== initial.shots[i]?.shotId)) return initial;
    return { shots, aspectRatio: draft.aspectRatio };
  } catch { return initial; }
}
