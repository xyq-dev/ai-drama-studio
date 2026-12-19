import { filmEditPreviewSchema, type FilmEditPreview, type FilmProductionRun } from "@ai-drama/contracts";
import type { EditPlan } from "./film-edit-plan";
import type { EditAudio } from "./film-edit-audio";
import type { EpisodeDelivery } from "./film-auto-workbench";
import { filmRunPath } from "./film-production-client";
import { sha256Hex } from "./real-media-client";
import { withSession } from "./site-session";

export function previewRequest(run: FilmProductionRun, delivery: EpisodeDelivery, plan: EditPlan, files: EditAudio) {
  const audio: NonNullable<FilmEditPreview["audio"]> = { rightsConfirmed: true };
  for (const key of ["music", "sfx"] as const) {
    if (!plan.shots.some(s => s[key] === "import")) continue;
    if (!files[key]) throw new Error(`请重新导入${key === "music" ? "音乐" : "音效"}，或切换到内置素材。`);
    audio[key] = files[key].pcm;
  }
  const request = filmEditPreviewSchema.safeParse({
    ...plan, runVersion: run.rowVersion, episodeNo: delivery.episodeNo, deliveryId: delivery.artifactId,
    ...((audio.music || audio.sfx) && { audio }),
  });
  if (!request.success) throw new Error("剪辑参数或音频不完整，请检查本集素材。");
  return request.data;
}

const errors: Record<string, string> = {
  FILM_EDIT_BUSY: "合成服务正忙，请稍后重试。",
  FILM_EDIT_TIMEOUT: "剪辑合成超时，请稍后重试。",
  FILM_EDIT_TIMING_INVALID: "调整后的片段超出镜头，请检查混音台的起止时间。",
  FILM_DIALOGUE_TOO_LONG: "对白超出镜头时长，请减少延迟或重新配音。",
  FILM_EDIT_AUDIO_INVALID: "导入的音频未通过检查，请重新导入。",
  FILM_DISABLED: "当前未启用影片合成，请联系管理员。",
  FILM_SOURCE_CHANGED: "原片或素材版本已变更，请刷新工作台。",
  FILM_EDIT_INVALID: "请核对镜头顺序、字幕和混音参数。",
};

async function submit(run: FilmProductionRun, data: FilmEditPreview, signal: AbortSignal, validate: boolean) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(`/api/v1${filmRunPath(run.projectId, run.id)}/edit-preview${validate ? "?validate=1" : ""}`, {
    signal, method: "POST", cache: "no-store", credentials: "same-origin",
    headers: { "Content-Type": data.audio ? "application/octet-stream" : "application/json" }, body: JSON.stringify(data),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const code = result?.error?.code;
    throw new Error(errors[code] ?? (response.status === 403 ? "请检查项目访问权限和演员肖像授权。" :
      response.status === 409 ? errors.FILM_SOURCE_CHANGED : "剪辑未通过合成检查，请核对原片、配音与素材授权后重试。"));
  }
  return response;
}

export async function validateEdit(run: FilmProductionRun, data: FilmEditPreview, signal: AbortSignal) {
  const response = await submit(run, data, signal, true);
  if (response.status !== 204) throw new Error("授权复核未完成，请刷新工作台。");
}

export async function requestEdit(run: FilmProductionRun, data: FilmEditPreview, signal: AbortSignal) {
  const response = await submit(run, data, signal, false);
  const expected = response.headers.get("X-Edit-Sha256");
  const size = response.headers.get("Content-Length");
  if (response.headers.get("Content-Type")?.split(";")[0] !== "video/mp4" || !expected || !/^[a-f0-9]{64}$/.test(expected))
    throw new Error("剪辑文件缺少校验信息，未采用。");
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength < 12 || (size && bytes.byteLength !== Number(size)) ||
    new TextDecoder().decode(bytes.slice(4, 8)) !== "ftyp" || await sha256Hex(bytes) !== expected)
    throw new Error("剪辑文件校验失败，请重新生成。");
  return new Blob([bytes], { type: "video/mp4" });
}
