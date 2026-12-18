import {
  FILM_PRODUCTION_SCHEMA,
  FILM_MEDIA_SCHEMA,
  ASSET_UPLOAD_MAX_BYTES,
  ASSET_UPLOAD_MIME_TYPES,
  type AssetUploadMimeType,
  type FilmMediaView,
  type FilmVideoUpload,
  type FilmVideoUploadStart,
  FILM_RUN_STATES,
  filmSettingsSchema, filmPolicySchema,
  type FilmArtifact,
  type FilmProductionOptions,
  type FilmProductionRun,
  type FilmProductionStart,
  type FilmReworkRequest,
} from "@ai-drama/contracts";
import { ApiError, StudioClient } from "./studio-client";
import type { JsonStorage } from "./studio-model";
import { withSession } from "./site-session";
import { createRealMediaClient, sha256Hex } from "./real-media-client";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const segment = (value: string) => encodeURIComponent(value);
export const filmRunPath = (projectId: string, runId?: string) => `/projects/${segment(projectId)}/film-runs${runId ? `/${segment(runId)}` : ""}`;

export function checkedFilmRun(value: unknown, projectId: string, runId?: string): FilmProductionRun {
  if (!object(value) || value.schema !== FILM_PRODUCTION_SCHEMA || typeof value.id !== "string" || value.projectId !== projectId
    || (runId && value.id !== runId) || !Number.isSafeInteger(value.rowVersion) || Number(value.rowVersion) < 1
    || !FILM_RUN_STATES.includes(value.state as FilmProductionRun["state"]) || !object(value.input)
    || !object(value.input.settings) || !object(value.input.policy)
    || !Array.isArray(value.stages) || !Array.isArray(value.artifacts) || !Array.isArray(value.calls) || !Array.isArray(value.blockers)) {
    throw new ApiError(502, "FILM_RESPONSE_UNCONFIRMED", "任务回执不完整，请核实原请求，勿重新创建任务。");
  }
  return value as unknown as FilmProductionRun;
}

function validAutoConfig(config: unknown): boolean {
  return object(config) && (config.pauseBefore === undefined || config.pauseBefore === "tts" || config.pauseBefore === "video")
    && config.currency === "CNY" && typeof config.configVersion === "string" && !!config.configVersion.trim()
    && typeof config.maximumAmount === "string" && Number(config.maximumAmount) > 0
    && filmPolicySchema.shape.maximumAmount.safeParse(config.maximumAmount).success
    && typeof config.maxCalls === "number" && filmPolicySchema.shape.maxCalls.safeParse(config.maxCalls).success;
}

export function checkedFilmOptions(value: unknown): FilmProductionOptions {
  if (!object(value) || value.schema !== FILM_PRODUCTION_SCHEMA || typeof value.enabled !== "boolean"
    || typeof value.storageReady !== "boolean" || typeof value.executorReady !== "boolean"
    || (value.videoGenerationEnabled !== false && (value.videoGenerationEnabled !== true || !validAutoConfig(value.autoVideo)))
    || !Array.isArray(value.blockers) || !Array.isArray(value.stages)
    || !Array.isArray(value.entryModes) || !Array.isArray(value.supportedAspectRatios)
    || value.supportedAspectRatios.length > 3 || new Set(value.supportedAspectRatios).size !== value.supportedAspectRatios.length
    || value.supportedAspectRatios.some(ratio => typeof ratio !== "string" || !filmSettingsSchema.shape.aspectRatio.safeParse(ratio).success)) {
    throw new ApiError(502, "FILM_OPTIONS_UNAVAILABLE", "暂时无法读取自动制作配置，请稍后重试。");
  }
  return value as unknown as FilmProductionOptions;
}

export interface FilmPendingRequest {
  schema: 1;
  projectId: string;
  runId: string | null;
  kind: "start" | "pause" | "resume" | "cancel" | "rework" | "accept" | "edit" | "regenerate" | "prompt" | "frame" | "budget";
  method?: "POST" | "PUT";
  path: string;
  key: string;
  body: unknown;
}
const pendingKey = (projectId: string) => `ads-workbench-draft:film:pending:${projectId}`;
export function readFilmPending(storage: JsonStorage, projectId: string): FilmPendingRequest | null {
  try {
    const raw = storage.getItem(pendingKey(projectId));
    if (!raw) return null;
    const p: unknown = JSON.parse(raw);
    if (!object(p) || p.schema !== 1 || p.projectId !== projectId || (p.runId !== null && typeof p.runId !== "string")
      || typeof p.path !== "string" || !(p.path === filmRunPath(projectId) || p.path.startsWith(filmRunPath(projectId) + "/")) || typeof p.key !== "string" || !p.key
      || !["start", "pause", "resume", "cancel", "rework", "accept", "edit", "regenerate", "prompt", "frame", "budget"].includes(String(p.kind))) return null;
    return p as unknown as FilmPendingRequest;
  } catch { return null; }
}
export function rememberFilmPending(storage: JsonStorage, pending: FilmPendingRequest): void {
  storage.setItem(pendingKey(pending.projectId), JSON.stringify(pending));
}
export function clearFilmPending(storage: JsonStorage, pending: FilmPendingRequest): void {
  if (readFilmPending(storage, pending.projectId)?.key === pending.key) storage.removeItem(pendingKey(pending.projectId));
}

/** A transport/5xx/malformed receipt remains unconfirmed; retry its saved identity only. */
export function filmRequestDefinitivelyRejected(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

export class FilmProductionClient {
  constructor(readonly studio = new StudioClient(), private readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>) {}
  async options(signal?: AbortSignal): Promise<FilmProductionOptions> {
    return checkedFilmOptions(await this.studio.get("/film-runs/options", { signal }));
  }
  async latest(projectId: string, signal?: AbortSignal): Promise<FilmProductionRun | null> {
    const response = await this.studio.get<unknown>(`${filmRunPath(projectId)}/latest`, { signal });
    if (!object(response) || !("run" in response)) throw new ApiError(502, "FILM_READ_FAILED", "暂时无法读取制作任务。");
    return response.run === null ? null : checkedFilmRun(response.run, projectId);
  }
  async get(projectId: string, runId: string, signal?: AbortSignal): Promise<FilmProductionRun> {
    const response = await this.studio.get<{ run: unknown }>(filmRunPath(projectId, runId), { signal });
    return checkedFilmRun(response?.run, projectId, runId);
  }
  async project(projectId: string, signal?: AbortSignal): Promise<{ id: string; title: string; version?: number }> {
    const value = await this.studio.get<{ id: string; title: string; version?: number }>(`/projects/${segment(projectId)}`, { signal });
    if (value?.id !== projectId || typeof value.title !== "string") throw new ApiError(502, "FILM_PROJECT_UNAVAILABLE", "作品信息没有读完整。");
    return value;
  }
  async preflight(body: FilmProductionStart): Promise<void> {
    const response = await this.studio.write<{ ready: boolean }>({ path: "/film-runs/preflight", body, idempotencyKey: crypto.randomUUID() });
    if (response.body?.ready !== true) throw new ApiError(502, "FILM_PREFLIGHT_UNCONFIRMED", "未确认制作条件，尚未创建作品，请重新检查。");
  }
  budgetRequest(run: FilmProductionRun, limits: { maximumAmount: string; maxCalls: number }): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "budget", path: `${filmRunPath(run.projectId, run.id)}/budget`,
      key: crypto.randomUUID(), body: { ...limits, expectedVersion: run.rowVersion } };
  }
  startRequest(projectId: string, body: FilmProductionStart): FilmPendingRequest {
    return { schema: 1, projectId, runId: null, kind: "start", path: filmRunPath(projectId), key: crypto.randomUUID(), body };
  }
  continueMediaRequest(run: FilmProductionRun, autoConfigVersion: string): FilmPendingRequest {
    return { ...this.actionRequest(run, "resume"), body: { expectedVersion: run.rowVersion, autoConfigVersion } };
  }
  actionRequest(run: FilmProductionRun, kind: "pause" | "resume" | "cancel"): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind, path: `${filmRunPath(run.projectId, run.id)}/${kind}`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion } };
  }
  reworkRequest(run: FilmProductionRun, body: Omit<FilmReworkRequest, "expectedVersion">): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "rework", path: `${filmRunPath(run.projectId, run.id)}/rework`, key: crypto.randomUUID(), body: { ...body, expectedVersion: run.rowVersion } };
  }
  acceptRequest(run: FilmProductionRun, artifact: FilmArtifact): FilmPendingRequest {
    const current = run.artifacts.find((item) => item.stage === artifact.stage && item.key === artifact.key && item.current);
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "accept", path: `${filmRunPath(run.projectId, run.id)}/artifacts/${segment(artifact.id)}/accept`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion, expectedCurrentArtifactId: current?.id ?? null, contentHash: artifact.contentHash } };
  }
  editRequest(run: FilmProductionRun, artifact: FilmArtifact, content: Record<string, unknown>): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "edit", path: `${filmRunPath(run.projectId, run.id)}/artifacts/${segment(artifact.id)}/revisions`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion, content } };
  }
  regenerateRequest(run: FilmProductionRun, shotId: string, kind: "image" | "prompt", instruction = ""): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "regenerate", path: `${filmRunPath(run.projectId, run.id)}/shots/${segment(shotId)}/regenerate`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion, kind, instruction } };
  }
  promptRequest(run: FilmProductionRun, shotId: string, frameArtifactId: string, frameSha256: string, text: string): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "prompt", method: "PUT", path: `${filmRunPath(run.projectId, run.id)}/shots/${segment(shotId)}/prompt`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion, frameArtifactId, frameSha256, text } };
  }
  async uploadFrameFile(projectId: string, file: File): Promise<string> {
    if (!(ASSET_UPLOAD_MIME_TYPES as readonly string[]).includes(file.type) || file.size < 1 || file.size > ASSET_UPLOAD_MAX_BYTES) {
      throw new ApiError(400, "FILM_IMAGE_UPLOAD_LIMIT", "请上传不超过 8 MiB 的 PNG、JPEG 或 WebP 图片。");
    }
    const media = createRealMediaClient(this.studio), bytes = await file.arrayBuffer(), hash = await sha256Hex(bytes);
    const session = await media.createUploadSession({ projectId, assetType: "IMAGE", mimeType: file.type as AssetUploadMimeType, byteSize: file.size, contentHash: hash });
    await media.putUploadObject(session.uploadUrl, bytes, file.type, hash);
    return (await media.completeUploadSession(session.uploadSession.id)).assetId;
  }
  frameRequest(run: FilmProductionRun, shotId: string, assetId: string): FilmPendingRequest {
    return { schema: 1, projectId: run.projectId, runId: run.id, kind: "frame", path: `${filmRunPath(run.projectId, run.id)}/shots/${segment(shotId)}/frame`, key: crypto.randomUUID(), body: { expectedVersion: run.rowVersion, assetId } };
  }
  async media(projectId: string, runId: string, signal?: AbortSignal): Promise<FilmMediaView> {
    const value = await this.studio.get<unknown>(`${filmRunPath(projectId, runId)}/media`, { signal });
    if (!object(value) || value.schema !== FILM_MEDIA_SCHEMA || !Number.isSafeInteger(value.runVersion)
      || !Array.isArray(value.shots) || !Array.isArray(value.packages) || !Array.isArray(value.uploads) || !Array.isArray(value.deliveries)) {
      throw new ApiError(502, "FILM_MEDIA_UNAVAILABLE", "媒体状态没有读完整，请刷新核实。");
    }
    return value as unknown as FilmMediaView;
  }
  downloadPackage(projectId: string, runId: string, artifactId: string) {
    return this.studio.readAttachment(`${filmRunPath(projectId, runId)}/packages/${segment(artifactId)}/download`, "application/zip");
  }
  async createVideoUpload(projectId: string, runId: string, body: FilmVideoUploadStart, key: string): Promise<FilmVideoUpload> {
    const response = await this.studio.write<{ upload: FilmVideoUpload }>({ path: `${filmRunPath(projectId, runId)}/video-uploads`, body, idempotencyKey: key });
    const upload = response.body?.upload;
    if (!upload?.id || upload.runId !== runId || upload.packageArtifactId !== body.packageArtifactId || upload.unitId !== body.unitId) {
      throw new ApiError(502, "FILM_UPLOAD_UNCONFIRMED", "上传会话回执待核实，请重试原请求。");
    }
    return upload;
  }
  async putVideoObject(projectId: string, runId: string, uploadId: string, file: File, signal?: AbortSignal): Promise<void> {
    const response = await withSession(this.fetchImpl ?? globalThis.fetch.bind(globalThis))(`/api/v1${filmRunPath(projectId, runId)}/video-uploads/${segment(uploadId)}/object`, {
      method: "PUT", headers: { "Content-Type": file.type, Accept: "application/json" }, body: file, signal,
    });
    if (!response.ok) {
      let code = "FILM_UPLOAD_FAILED";
      let message = "视频传输失败，请重新选择同一文件后重试。";
      try {
        const value = await response.json() as { error?: { code?: unknown; message?: unknown } };
        if (typeof value.error?.code === "string") code = value.error.code;
        if (typeof value.error?.message === "string") message = value.error.message;
      } catch { /* keep the safe fallback */ }
      throw new ApiError(response.status, code, message);
    }
  }
  async completeVideoUpload(projectId: string, runId: string, uploadId: string, key: string): Promise<FilmVideoUpload> {
    const response = await this.studio.write<{ upload: FilmVideoUpload }>({ path: `${filmRunPath(projectId, runId)}/video-uploads/${segment(uploadId)}/complete`, body: {}, idempotencyKey: key });
    const upload = response.body?.upload;
    if (upload?.id !== uploadId || upload.runId !== runId) throw new ApiError(502, "FILM_UPLOAD_UNCONFIRMED", "视频校验回执待核实，请查询原上传记录。");
    return upload;
  }
  async submit(pending: FilmPendingRequest): Promise<FilmProductionRun> {
    const response = await this.studio.write<{ run: unknown }>({ path: pending.path, body: pending.body, idempotencyKey: pending.key, method: pending.method });
    return checkedFilmRun(response.body?.run, pending.projectId, pending.runId ?? undefined);
  }
}
