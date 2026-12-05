import type {
  AutoStoryboardImageProviderKey,
  ComfyUiAvailability,
  ComfyUiWorkflowOption,
  CompleteUploadSessionResponse,
  CreateUploadSessionRequest,
  CreateUploadSessionResponse,
  RealMediaCapability,
  RealMediaQuote,
  SpeechMixPreflight,
  UploadSessionView,
} from "@ai-drama/contracts";
import { ASSET_UPLOAD_MAX_BYTES, ASSET_UPLOAD_MIME_TYPES } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "./studio-client";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const AMOUNT = /^(0|[1-9]\d{0,7})(\.\d{1,8})?$/;
const CAPS = new Set(["image.generate", "video.generate", "audio.tts", "audio.music"]);
const SHA256_HEX = /^[a-f0-9]{64}$/;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function invalid(): never { throw new ApiError(502, "INVALID_RESPONSE", "服务回执无法核对，请保留原请求并继续确认。"); }

/** Browser SHA-256 hex for UploadSession Content-Type / X-Content-SHA256. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function checkedUploadSession(value: unknown): UploadSessionView {
  const session = object(value);
  if (!UUID.test(String(session.id)) || !UUID.test(String(session.projectId))
    || typeof session.storageProvider !== "string" || typeof session.temporaryStorageKey !== "string"
    || typeof session.expectedMimeType !== "string"
    || !(ASSET_UPLOAD_MIME_TYPES as readonly string[]).includes(session.expectedMimeType)
    || !Number.isSafeInteger(session.expectedByteSize) || Number(session.expectedByteSize) < 1
    || Number(session.expectedByteSize) > ASSET_UPLOAD_MAX_BYTES
    || (session.expectedContentHash !== null && (typeof session.expectedContentHash !== "string" || !SHA256_HEX.test(session.expectedContentHash)))
    || typeof session.status !== "string" || typeof session.expiresAt !== "string"
    || typeof session.createdBy !== "string" || typeof session.createdAt !== "string"
    || (session.completedAt !== null && typeof session.completedAt !== "string")
    || (session.completedAssetId !== null && (typeof session.completedAssetId !== "string" || !UUID.test(session.completedAssetId)))
    || (session.sourceShotRevisionId !== null && (typeof session.sourceShotRevisionId !== "string" || !UUID.test(session.sourceShotRevisionId)))) {
    return invalid();
  }
  return value as UploadSessionView;
}
export function checkedRealMediaQuote(value: unknown): RealMediaQuote {
  const q = object(value);
  if (typeof q.quoteId !== "string" || !UUID.test(q.quoteId) || typeof q.inputHash !== "string" || !/^[a-f0-9]{64}$/.test(q.inputHash)
    || typeof q.capability !== "string" || !CAPS.has(q.capability)
    || !["CNY", "USD"].includes(String(q.currency)) || typeof q.estimatedAmount !== "string" || !AMOUNT.test(q.estimatedAmount)
    || typeof q.maximumAmount !== "string" || !AMOUNT.test(q.maximumAmount) || typeof q.providerConfigurationId !== "string" || !UUID.test(q.providerConfigurationId)
    || typeof q.providerConfigurationVersion !== "string" || !q.providerConfigurationVersion || typeof q.priceVersion !== "string" || !q.priceVersion
    || typeof q.expiresAt !== "string" || !Number.isFinite(Date.parse(q.expiresAt))
    || (q.imageModel !== undefined && (q.capability !== "image.generate" || typeof q.imageModel !== "string" || !q.imageModel.trim()))
    || q.actualCost !== "unknown" || q.singleOperation !== true
    || (q.estimateBasis !== undefined && q.estimateBasis !== "self-hosted-resource-estimate")
    || (q.uncertainJobIds !== undefined && (!Array.isArray(q.uncertainJobIds) || q.uncertainJobIds.length > 20
      || !q.uncertainJobIds.every(id => typeof id === "string" && UUID.test(id))))) return invalid();
  return value as RealMediaQuote;
}
export interface RealMediaAccepted { jobId: string; workflowRunId: string }
export interface RealMediaAsset {
  id: string; kind: "IMAGE" | "VIDEO" | "AUDIO" | "MUSIC"; status: string; sourceShotRevisionId: string;
  checksumSha256: string; durationMs: number | null; storageProvider: "s3"; sourceGenerationJobId?: string | null;
  /** Present for list payloads; used to offer PNG uploads as video first frames. */
  mimeType?: string;
}
export type ComfyUiStatus = ComfyUiAvailability["status"];
export type ComfyUiWorkflow = ComfyUiWorkflowOption;
export type ComfyUiDimensions = ComfyUiWorkflow["dimensions"][number];
export interface ComfyUiQuoteInput extends ComfyUiDimensions { workflowId: string; prompt: string; referenceAssetId?: string }
export interface ComfyUiReference { id: string; label: string; mimeType: string }
export interface ComfyUiJob { jobId: string; state: string; phase?: string; errorCode?: string | null; canCancel?: boolean }
export interface ComfyUiShot { references: ComfyUiReference[]; jobs: ComfyUiJob[]; selectedAssetId: string | null; selectionAvailable?: boolean }
export interface RealMediaCapabilities {
  available: boolean; readAvailable?: boolean; reasonCode: string | null; capabilities: RealMediaCapability[]; comfyui?: ComfyUiAvailability;
}
export const COMFYUI_PROMPT_LIMIT = 2000;
const COMFY_STATUSES = new Set<string>(["available", "disabled", "unconfigured", "unreachable", "missing_dependencies", "unavailable"]);
const JOB_STATES = new Set<string>(["PENDING", "QUEUED", "RUNNING", "WAITING_EXTERNAL", "SUCCEEDED", "FAILED", "CANCELED", "UNKNOWN"]);
function validComfySize(value: unknown): boolean {
  const { width, height } = object(value);
  return typeof width === "number" && Number.isSafeInteger(width) && width > 0 && width <= 8192
    && typeof height === "number" && Number.isSafeInteger(height) && height > 0 && height <= 8192;
}
function comfyCapability(value: unknown): ComfyUiAvailability {
  const result = object(value);
  if (typeof result.status !== "string" || !COMFY_STATUSES.has(result.status) || !Array.isArray(result.workflows)
    || !result.workflows.every(item => {
      const workflow = object(item);
      return typeof workflow.id === "string" && workflow.id.length > 0 && typeof workflow.label === "string"
        && typeof workflow.requiresReference === "boolean" && Array.isArray(workflow.dimensions)
        && workflow.dimensions.length > 0 && workflow.dimensions.every(validComfySize);
    })) return invalid();
  return value as ComfyUiAvailability;
}
function comfyShot(value: unknown): ComfyUiShot {
  const result = object(value);
  if (!Array.isArray(result.references) || !result.references.every(item => {
    const reference = object(item);
    return typeof reference.id === "string" && UUID.test(reference.id) && typeof reference.label === "string" && typeof reference.mimeType === "string";
  }) || !Array.isArray(result.jobs) || !result.jobs.every(item => {
    const job = object(item);
    return typeof job.jobId === "string" && UUID.test(job.jobId) && typeof job.state === "string" && JOB_STATES.has(job.state)
      && (job.phase === undefined || typeof job.phase === "string") && (job.errorCode == null || typeof job.errorCode === "string")
      && (job.canCancel === undefined || typeof job.canCancel === "boolean");
  }) || (result.selectedAssetId !== null && (typeof result.selectedAssetId !== "string" || !UUID.test(result.selectedAssetId)))
    || (result.selectionAvailable !== undefined && typeof result.selectionAvailable !== "boolean")) return invalid();
  return value as ComfyUiShot;
}
function comfyShotPath(projectId: string, shotRevisionId: string): string {
  return "/projects/" + projectId + "/shot-revisions/" + shotRevisionId + "/real-media/comfyui";
}
function accepted(value: unknown): RealMediaAccepted {
  const result = object(value);
  if (!UUID.test(String(result.jobId)) || !UUID.test(String(result.workflowRunId))) return invalid();
  return { jobId: String(result.jobId), workflowRunId: String(result.workflowRunId) };
}
export function createRealMediaClient(studio = new StudioClient()) {
  return {
    async capabilities(projectId: string, signal?: AbortSignal): Promise<RealMediaCapabilities> {
      const value = object(await studio.get("/projects/" + projectId + "/real-media/capabilities", { signal }));
      if (typeof value.available !== "boolean" || !Array.isArray(value.capabilities)
        || !value.capabilities.every(v => typeof v === "string" && CAPS.has(v))) return invalid();
      if (value.readAvailable !== undefined && typeof value.readAvailable !== "boolean") return invalid();
      return { available: value.available, ...(value.readAvailable !== undefined ? { readAvailable: value.readAvailable as boolean } : {}), reasonCode: typeof value.reasonCode === "string" ? value.reasonCode : null,
        capabilities: value.capabilities as RealMediaCapability[], ...(value.comfyui === undefined ? {} : { comfyui: comfyCapability(value.comfyui) }) };
    },
    async assets(shotRevisionId: string, cursor?: string, signal?: AbortSignal): Promise<{ items: RealMediaAsset[]; nextCursor: string | null }> {
      const value = object(await studio.get("/shot-revisions/" + shotRevisionId + "/assets?limit=100"
        + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), { signal }));
      if (!Array.isArray(value.items) || (value.nextCursor != null && typeof value.nextCursor !== "string")) return invalid();
      const items = value.items.filter(a => object(a).storageProvider === "s3").map(a => {
        const v = object(a);
        if (!UUID.test(String(v.id)) || v.sourceShotRevisionId !== shotRevisionId
          || !["IMAGE", "VIDEO", "AUDIO", "MUSIC"].includes(String(v.kind)) || typeof v.status !== "string"
          || (v.sourceGenerationJobId != null && (typeof v.sourceGenerationJobId !== "string" || !UUID.test(v.sourceGenerationJobId)))
          || !/^[a-f0-9]{64}$/.test(String(v.checksumSha256))
          || (v.durationMs !== null && (!Number.isSafeInteger(v.durationMs) || Number(v.durationMs) <= 0))
          || (v.mimeType !== undefined && typeof v.mimeType !== "string")) return invalid();
        return {
          id: String(v.id), kind: v.kind as RealMediaAsset["kind"], status: String(v.status),
          sourceShotRevisionId: String(v.sourceShotRevisionId), checksumSha256: String(v.checksumSha256),
          durationMs: v.durationMs == null ? null : Number(v.durationMs), storageProvider: "s3" as const,
          ...(v.sourceGenerationJobId == null ? {} : { sourceGenerationJobId: String(v.sourceGenerationJobId) }),
          ...(typeof v.mimeType === "string" ? { mimeType: v.mimeType } : {}),
        };
      });
      return { items, nextCursor: typeof value.nextCursor === "string" ? value.nextCursor : null };
    },
    async characters(projectId: string, signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
      const result: Array<{ id: string; name: string }> = [], seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const value = object(await studio.get("/projects/" + projectId + "/characters?limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), { signal }));
        if (!Array.isArray(value.items) || (value.nextCursor !== undefined && value.nextCursor !== null && typeof value.nextCursor !== "string")) return invalid();
        for (const item of value.items) {
          const c = object(item);
          if (typeof c.entityId !== "string" || !UUID.test(c.entityId)) return invalid();
          if (!result.some(character => character.id === c.entityId)) result.push({ id: c.entityId,
            name: typeof c.name === "string" && c.name ? c.name : "角色 " + c.entityId.slice(0, 8) });
        }
        cursor = typeof value.nextCursor === "string" ? value.nextCursor : null;
        if (cursor) { if (seen.has(cursor) || seen.size >= 100) return invalid(); seen.add(cursor); }
      } while (cursor);
      return result;
    },
    async quote(
      projectId: string,
      shotRevisionId: string,
      capability: RealMediaCapability,
      sourceImageAssetId?: string,
      comfyui?: ComfyUiQuoteInput,
      autoStoryboardRunId?: string,
      imageProvider?: AutoStoryboardImageProviderKey,
    ) {
      if (autoStoryboardRunId && (capability !== "image.generate" || sourceImageAssetId || comfyui || !UUID.test(autoStoryboardRunId))) return invalid();
      const quote = checkedRealMediaQuote(await studio.postJson("/projects/" + projectId + "/shot-revisions/" + shotRevisionId + "/real-media/quote",
        { capability, ...(sourceImageAssetId ? { sourceImageAssetId } : {}), ...(comfyui ? { comfyui } : {}),
          ...(autoStoryboardRunId ? { autoStoryboardRunId, ...(imageProvider ? { imageProvider } : {}) } : {}) }));
      if (quote.capability !== capability) return invalid();
      return quote;
    },
    async createUploadSession(body: CreateUploadSessionRequest): Promise<CreateUploadSessionResponse> {
      const result = object(await studio.postJson("/assets/uploads", body));
      const session = checkedUploadSession(result.uploadSession);
      if (typeof result.uploadUrl !== "string" || !result.uploadUrl.startsWith("/api/v1/asset-upload-sessions/")) return invalid();
      return { uploadSession: session, uploadUrl: result.uploadUrl };
    },
    async putUploadObject(uploadUrl: string, bytes: ArrayBuffer | Uint8Array, contentType: string, contentSha256: string) {
      if (!SHA256_HEX.test(contentSha256) || !(ASSET_UPLOAD_MIME_TYPES as readonly string[]).includes(contentType)) {
        throw new ApiError(400, "VALIDATION_ERROR", "上传文件类型或校验信息不正确。");
      }
      const path = uploadUrl.startsWith("/api/v1/") ? uploadUrl.slice("/api/v1".length) : uploadUrl;
      const result = object(await studio.putBytes<unknown>(path, bytes, { contentType, contentSha256 }));
      if (result.uploadSession) checkedUploadSession(result.uploadSession);
      return result as { uploadSession: UploadSessionView };
    },
    async completeUploadSession(uploadSessionId: string): Promise<CompleteUploadSessionResponse> {
      if (!UUID.test(uploadSessionId)) return invalid();
      const result = object(await studio.postJson(`/asset-upload-sessions/${uploadSessionId}/complete`, {}));
      if (!UUID.test(String(result.assetId))) return invalid();
      return { assetId: String(result.assetId) };
    },
    async comfyuiShot(projectId: string, shotRevisionId: string, signal?: AbortSignal) {
      return comfyShot(await studio.get(comfyShotPath(projectId, shotRevisionId), { signal }));
    },
    async adoptComfyUiImage(projectId: string, shotRevisionId: string, assetId: string, expectedSelectedAssetId: string | null, key: string): Promise<void> {
      const { body } = await studio.write<unknown>({ path: comfyShotPath(projectId, shotRevisionId), method: "PUT", idempotencyKey: key,
        body: { assetId, expectedSelectedAssetId } });
      if (object(body).selectedAssetId !== assetId) return invalid();
    },
    async cancelComfyUiJob(jobId: string, key: string) {
      await studio.write<unknown>({ path: "/generation-jobs/" + jobId + "/cancel", idempotencyKey: key, body: {} });
    },
    async authorize(projectId: string, quote: RealMediaQuote, maximumAmount: string, key: string) {
      const result = await studio.write<unknown>({ path: "/projects/" + projectId + "/real-media/authorize", idempotencyKey: key,
        body: { quoteId: quote.quoteId, maximumAmount, confirmSinglePaidOperation: true, confirmedUncertainJobIds: quote.uncertainJobIds ?? [] } });
      const value = object(result.body);
      if (value.quoteId !== quote.quoteId || !UUID.test(String(value.budgetAuthorizationId))) return invalid();
      return String(value.budgetAuthorizationId);
    },
    async generate(projectId: string, shotRevisionId: string, quoteId: string, budgetAuthorizationId: string, key: string) {
      return accepted((await studio.write({ path: "/projects/" + projectId + "/shot-revisions/" + shotRevisionId + "/real-media/generate",
        body: { quoteId, budgetAuthorizationId }, idempotencyKey: key })).body);
    },
    async job(jobId: string, signal?: AbortSignal) {
      const value = object(await studio.get("/generation-jobs/" + jobId, { signal }));
      if (value.id !== jobId || !["PENDING", "QUEUED", "RUNNING", "WAITING_EXTERNAL", "SUCCEEDED", "FAILED", "CANCELED"].includes(String(value.state))) return invalid();
      return { id: jobId, state: String(value.state), errorCode: typeof value.errorCode === "string" ? value.errorCode : null };
    },
    async compose(shotRevisionId: string, preflight: SpeechMixPreflight, key: string) {
      const m = preflight.manifest;
      return accepted((await studio.write({ path: "/shot-revisions/" + shotRevisionId + "/voice-compose", idempotencyKey: key,
        body: { planRevisionId: m.planRevisionId, videoAssetId: m.videoAssetId, musicAssetId: m.mix.musicAssetId,
          originalAudio: m.mix.originalAudio, musicGain: m.mix.musicGain, ducking: m.mix.ducking, expectedInputHash: preflight.inputHash } })).body);
    },
  };
}
export type RealMediaClient = ReturnType<typeof createRealMediaClient>;
export interface RealMediaPending {
  schema: "ads.real-media.pending.v1"; projectId: string; shotRevisionId: string; key: string;
  quote: RealMediaQuote; maximumAmount: string; authorizationId: string | null;
  autoStoryboard?: { runId: string; generationRejectedBeforeDispatch?: true };
}
export function realMediaPendingKey(projectId: string, shotRevisionId: string): string { return "ads.real-media.pending.v1:" + projectId + ":" + shotRevisionId; }
export function readRealMediaPending(projectId: string, shotRevisionId: string): RealMediaPending | null {
  const raw = sessionStorage.getItem(realMediaPendingKey(projectId, shotRevisionId));
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as RealMediaPending;
    if (p.schema !== "ads.real-media.pending.v1" || p.projectId !== projectId || p.shotRevisionId !== shotRevisionId
      || !UUID.test(p.key) || !AMOUNT.test(p.maximumAmount) || (p.authorizationId !== null && !UUID.test(p.authorizationId))
      || (p.autoStoryboard !== undefined && (!p.autoStoryboard || !UUID.test(p.autoStoryboard.runId)
        || (p.autoStoryboard.generationRejectedBeforeDispatch !== undefined
          && (p.autoStoryboard.generationRejectedBeforeDispatch !== true || p.authorizationId === null))))) throw new Error();
    checkedRealMediaQuote(p.quote);
    return p;
  } catch { throw new Error("原媒体请求记录无法核对，请先核查任务，尚未发送新请求。"); }
}
export function rememberRealMediaPending(p: RealMediaPending): void {
  const key = realMediaPendingKey(p.projectId, p.shotRevisionId), before = readRealMediaPending(p.projectId, p.shotRevisionId);
  if (before && (before.key !== p.key || JSON.stringify(before.quote) !== JSON.stringify(p.quote) || before.maximumAmount !== p.maximumAmount
    || before.autoStoryboard?.runId !== p.autoStoryboard?.runId
    || (before.authorizationId !== null && before.authorizationId !== p.authorizationId))) throw new Error("原媒体请求尚未确认，不能替换。");
  const text = JSON.stringify(p);
  sessionStorage.setItem(key, text);
  if (sessionStorage.getItem(key) !== text) throw new Error("无法保留原媒体请求，尚未发送。");
}
export function clearRealMediaPending(p: RealMediaPending): boolean {
  const current = readRealMediaPending(p.projectId, p.shotRevisionId);
  if (!current || JSON.stringify(current) !== JSON.stringify(p)) return false;
  sessionStorage.removeItem(realMediaPendingKey(p.projectId, p.shotRevisionId));
  return sessionStorage.getItem(realMediaPendingKey(p.projectId, p.shotRevisionId)) === null;
}
export interface RealMediaComposePending {
  schema: "ads.voice-compose.pending.v1"; projectId: string; shotRevisionId: string; key: string; value: SpeechMixPreflight;
}
export function readRealMediaComposePending(projectId: string, shotRevisionId: string): RealMediaComposePending | null {
  const raw = sessionStorage.getItem(realMediaPendingKey(projectId, shotRevisionId) + ":compose");
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as RealMediaComposePending, m = p.value?.manifest;
    if (p.schema !== "ads.voice-compose.pending.v1" || p.projectId !== projectId || p.shotRevisionId !== shotRevisionId
      || typeof p.key !== "string" || !UUID.test(p.key) || !/^[a-f0-9]{64}$/.test(p.value.inputHash)
      || m?.schema !== "voice.shot.mix.v1" || m.projectId !== projectId || m.shotRevisionId !== shotRevisionId
      || !UUID.test(m.planRevisionId) || !UUID.test(m.videoAssetId) || !m.mix
      || (m.mix.musicAssetId !== null && !UUID.test(m.mix.musicAssetId))) throw new Error();
    return p;
  } catch { throw new Error("原合成请求记录无法核对，请先核查任务。"); }
}
export function rememberRealMediaComposePending(p: RealMediaComposePending): void {
  const key = realMediaPendingKey(p.projectId, p.shotRevisionId) + ":compose", before = readRealMediaComposePending(p.projectId, p.shotRevisionId);
  if (before && JSON.stringify(before) !== JSON.stringify(p)) throw new Error("原合成请求尚未确认，请先继续确认原请求。");
  const raw = JSON.stringify(p);
  sessionStorage.setItem(key, raw);
  if (sessionStorage.getItem(key) !== raw) throw new Error("无法保留原合成请求，尚未发送。");
}
export function clearRealMediaComposePending(p: RealMediaComposePending): boolean {
  if (JSON.stringify(readRealMediaComposePending(p.projectId, p.shotRevisionId)) !== JSON.stringify(p)) return false;
  const key = realMediaPendingKey(p.projectId, p.shotRevisionId) + ":compose";
  sessionStorage.removeItem(key);
  return sessionStorage.getItem(key) === null;
}
