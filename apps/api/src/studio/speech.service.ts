import { z } from "zod";
import { SPEECH_MAX_REQUEST_BYTES, SPEECH_BATCH_MAX_CONFIRM_BYTES, speechBindingPutSchema, speechGenerateSchema, speechMixRequestSchema, speechPlanPutSchema,
  speechSelectionPutSchema, speechVoiceSchema, type SpeechCapabilities, type SpeechGenerationPort } from "@ai-drama/contracts";
import { DomainError, SpeechAudioOverflowError } from "@ai-drama/domain";
import { PersistenceError, type SpeechPersistence, type SpeechBatchPersistence } from "@ai-drama/database";
import type { StudioContext } from "./studio.service";
import { SpeechBatchService } from "./speech-batch.service";
import { actorIdForAccess, ownerAccountFilter } from "../auth/creator-access";
import { BailianSpeech } from "./bailian-speech";
import type { DubbingDirectorService } from "./dubbing-director.service";

export interface SpeechServiceDependencies { bailian?: BailianSpeech; director?: DubbingDirectorService; workspaceId: string; store: SpeechPersistence; generation: SpeechGenerationPort | null; batchStore?: SpeechBatchPersistence }
export interface SpeechResult { status: number; body: unknown; headers?: Record<string, string> }
const ERRORS: Record<string, { status: number; message: string }> = {
  SPEECH_DISABLED: { status: 409, message: "配音服务暂未启用，请联系管理员。这是服务尚未配置，不是这次任务失败，配置完成前请不要反复点击生成配音。" },
  SPEECH_PROVIDER_NOT_CONFIGURED: { status: 409, message: "配音服务暂未启用，请联系管理员。这是服务尚未配置，不是这次任务失败，配置完成前请不要反复点击生成配音。" },
  SPEECH_BATCH_STORAGE_UNAVAILABLE: { status: 503, message: "单集批量配音存储尚未启用，未创建任务。" },
  SPEECH_BATCH_STORAGE_CORRUPT: { status: 503, message: "批次记录未通过完整性检查，请先核查原任务。" },
  SPEECH_BATCH_SOURCE_CHANGED: { status: 409, message: "本集台词计划或选声已变化，请核对原批次与当前清单，未自动重做。" },
  SPEECH_BATCH_QUOTE_EXPIRED: { status: 409, message: "本批报价已过期，原任务和请求保留；未自动生成新报价或再次调用。" },
  SPEECH_BATCH_LIMIT: { status: 422, message: "本次最多补齐 100 句；单集读取最多 300 镜头、3000 句，冻结内容最多 2 MB。请减少本次范围，系统没有省略台词。" },
  SPEECH_BATCH_INVALID: { status: 422, message: "批量配音内容与逐句报价不一致，请重新核对。" },
  SPEECH_BATCH_LINE_AVAILABLE: { status: 409, message: "有台词已有可试听音频或进行中的任务，请先试听选用或查询原任务。" },
  SPEECH_BATCH_CONFIRMATION_CHANGED: { status: 409, message: "请确认此批次固定的台词、任务数量和可能收费。" },
  SPEECH_BATCH_BUDGET_CHANGED: { status: 409, message: "本次总费用上限须与各句冻结费用上限按币种精确相加一致。" },
  SPEECH_BATCH_ACTIVE: { status: 409, message: "本集已有待处理批次，请先恢复或停止该批次的后续提交。" },
  SPEECH_BATCH_ACTIVE_EXISTS: { status: 409, message: "本集已有待处理批次，请先恢复或停止该批次的后续提交。" },
  SPEECH_BATCH_CANCELED: { status: 409, message: "已停止该批次的后续提交；已创建的任务仍可单独查看和取消。" },
  SPEECH_BATCH_LEASE_LOST: { status: 409, message: "本次提交已由另一请求处理，请读取原批次状态。" },
  SPEECH_BATCH_REQUEST_UNKNOWN: { status: 409, message: "上次请求的回执尚不确定，请查看原批次并仅恢复原请求。" },
  SPEECH_BATCH_REQUEST_TOO_LARGE: { status: 413, message: "批次费用确认超过 128 KB，请核对请求内容。" },
  SPEECH_STORAGE_UNAVAILABLE: { status: 503, message: "配音存储尚未启用，未创建生成任务。" },
  SPEECH_STORAGE_CORRUPT: { status: 503, message: "配音记录未通过完整性检查，请先处理存储问题。" },
  SPEECH_SOURCE_CHANGED: { status: 409, message: "对白来源已更新，请重新读取并确认台词。" },
  SPEECH_SOURCE_MISMATCH: { status: 422, message: "台词必须逐字对应已批准的对白，不能遗漏、重叠或更换说话人。" },
  SPEECH_PLAN_INVALID: { status: 422, message: "台词计划含重复或无效的逐句内容。" },
  SPEECH_PLAN_STALE: { status: 409, message: "台词计划已更新，请重新读取当前版本。" },
  SPEECH_VOICE_STALE: { status: 409, message: "角色声音已更新，请重新确认台词与声音。" },
  SPEECH_PARAMETER_UNSUPPORTED: { status: 422, message: "所选声音不支持这个情绪或语速，请使用服务实际支持的参数。" },
  SPEECH_LINE_TOO_LONG: { status: 422, message: "本句超过所选声音的字数限制，请按原文拆成更短的句子。" },
  SPEECH_PROVIDER_DISABLED: { status: 409, message: "所选声音暂不可用，请核对服务配置。" },
  SPEECH_CATALOG_CHANGED: { status: 409, message: "声音目录已更新，请重新读取后选择。" },
  SPEECH_IMPACT_CHANGED: { status: 409, message: "换声影响范围已变化，请重新查看并确认。" },
  SPEECH_TAKE_INVALID: { status: 409, message: "此音频不属于当前台词与声音，或尚未可用。" },
  SPEECH_SELECTION_MISSING: { status: 409, message: "请先试听并明确选用每句音频。" },
  SPEECH_SELECTION_STALE: { status: 409, message: "选中音频已变化，请重新确认当前版本。" },
  SPEECH_AUDIO_OVERFLOW: { status: 422, message: "配音与停顿超过实测画面时长，请修改台词或调整画面。人声不会被截断。" },
  SPEECH_VIDEO_INVALID: { status: 409, message: "请先选择本镜头可用的真实时长视频。" },
  SPEECH_MUSIC_INVALID: { status: 409, message: "所选音乐不可用，请关闭音乐或重新选择。" },
  SPEECH_SUBTITLE_INVALID: { status: 422, message: "字幕时间未通过校验，请重新确认所选音频。" },
  SERIES_MEDIA_NOT_ENABLED: { status: 409, message: "系列作品当前只开放文本创作。" },
  REVIEW_REQUIRED: { status: 409, message: "请先批准当前镜头、场景、剧本与相关角色。" },
  STALE_RECALCULATION_PENDING: { status: 409, message: "来源更新正在处理，请稍后重新读取。" },
  REVISION_CONFLICT: { status: 409, message: "内容已被更新，请重新读取后再保存。" },
  IDEMPOTENCY_KEY_REUSED: { status: 409, message: "该请求标识已用于不同内容，请核对原操作。" },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, message: "原操作仍在处理，请保留请求标识并稍后查询。" },
  NOT_FOUND: { status: 404, message: "没有找到这部作品、镜头或配音记录。" },
  VALIDATION_ERROR: { status: 400, message: "配音请求无效。" },
  SPEECH_REQUEST_TOO_LARGE: { status: 413, message: "配音请求超过 64 KB。" },
  REAL_MEDIA_NOT_READY: { status: 503, message: "配音服务尚未准备好，未发出新调用。" },
  REAL_MEDIA_PROVIDER_DISABLED: { status: 409, message: "配音服务暂不可用，未发出新调用。" },
  REAL_MEDIA_INPUT_CHANGED: { status: 409, message: "本句来源或报价已变化，请重新核对。" },
  REAL_MEDIA_CONFIGURATION_CHANGED: { status: 409, message: "配音服务配置已更新，请重新查看费用。" },
  REAL_MEDIA_QUOTE_EXPIRED: { status: 409, message: "本句报价已过期，请重新查看费用。" },
  REAL_MEDIA_BUDGET_MISMATCH: { status: 409, message: "本句费用上限或历史任务确认已变化，请重新核对。" },
  REAL_MEDIA_UNCERTAIN_CHANGED: { status: 409, message: "历史任务结果已变化，请重新查看费用并确认重复收费风险；旧预算仍保留。" },
  REAL_MEDIA_AUTHORIZATION_USED: { status: 409, message: "本句调用授权已被使用，请查询原任务。" },
  SPEECH_VOICE_UNSUPPORTED: { status: 422, message: "此声音当前只支持自然语气和正常语速。" },
};
function failure(code: string, details?: Record<string, unknown>): SpeechResult {
  const e = ERRORS[code]!;
  return { status: e.status, body: { error: { code, message: e.message, ...(details ? { details } : {}) } } };
}
const keyValid = (key: string | undefined): key is string => typeof key === "string" && /^[\x21-\x7e]{1,200}$/.test(key);
function version(value: string | undefined): number {
  const match = /^(?:"(0|[1-9][0-9]*)"|(0|[1-9][0-9]*))$/.exec(value ?? "");
  const parsed = Number(match?.[1] ?? match?.[2]);
  if (!match || !Number.isSafeInteger(parsed)) throw new PersistenceError("VALIDATION_ERROR", "If-Match must contain the aggregate version");
  return parsed;
}
function body<T>(schema: z.ZodType<T>, value: unknown, maximumBytes = SPEECH_MAX_REQUEST_BYTES): T {
  let text: string;
  try { text = JSON.stringify(value) ?? ""; } catch { throw new PersistenceError("VALIDATION_ERROR", "Invalid JSON body"); }
  if (Buffer.byteLength(text, "utf8") > maximumBytes) throw new PersistenceError(maximumBytes === SPEECH_MAX_REQUEST_BYTES ? "SPEECH_REQUEST_TOO_LARGE" : "SPEECH_BATCH_REQUEST_TOO_LARGE", "Speech request is too large");
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PersistenceError("VALIDATION_ERROR", "Speech request shape is invalid");
  return parsed.data;
}
/** Keep creator dubbing independent from the legacy media jobs and bindings. */
export class SpeechService {
  constructor(private readonly deps: SpeechServiceDependencies) {}
  get director(): DubbingDirectorService | null { return this.deps.director ?? null; }
  // The director uses the project owner scope even if legacy media tables are absent.
  private bailianRequest(projectId: string, work: (engine: BailianSpeech, accountId: string) => Promise<SpeechResult>) {
    return this.access(async () => {
      const accountId = ownerAccountFilter();
      if (!accountId) return failure("NOT_FOUND");
      await this.deps.store.requireProject(this.deps.workspaceId, projectId, true);
      return work(this.deps.bailian ?? new BailianSpeech(), accountId);
    }, false);
  }
  bailianCatalog(projectId: string) {
    return this.bailianRequest(projectId, (engine, accountId) => engine.catalog(accountId));
  }
  bailianGenerate(projectId: string, raw: unknown, key?: string, signal?: AbortSignal) {
    return this.bailianRequest(projectId, (engine) => engine.generate(raw, { projectId, actorId: actorIdForAccess(), key }, signal));
  }
  dubbingStudio(projectId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.studio(accountId)));
  }
  dubbingAnalyze(projectId: string, raw: unknown, signal?: AbortSignal) {
    return this.bailianRequest(projectId, () => this.directorCall(api => api.analyze(raw, signal)));
  }
  kokoroGenerate(projectId: string, raw: unknown, signal?: AbortSignal) {
    return this.bailianRequest(projectId, () => this.directorCall(api => api.synthesize(raw, signal)));
  }
  dubbingSpeak(projectId: string, raw: unknown, key: string | undefined, signal?: AbortSignal) {
    const payload = raw && typeof raw === "object" ? { ...raw, idempotencyKey: key } : raw;
    return this.bailianRequest(projectId, (engine, accountId) => this.directorCall(api => api.routeSpeech(payload, signal, (body, next) => engine.generate(body, {
      projectId, actorId: actorIdForAccess(), key,
    }, next), undefined, { accountId, projectId })));
  }
  dubbingVoices(projectId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.listVoices(accountId, projectId)));
  }
  saveDubbingVoice(projectId: string, raw: unknown) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.saveVoice(accountId, projectId, raw)));
  }
  dubbingTakes(projectId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.listTakes(accountId, projectId)));
  }
  dubbingJobs(projectId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.listJobs(accountId, projectId)));
  }
  dubbingExport(projectId: string, episodeId?: string) {
    return this.bailianRequest(projectId, () => this.directorCall(api => api.exportArchive(projectId, episodeId)));
  }
  adoptDubbingTake(projectId: string, raw: unknown, wav?: Buffer) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.adoptTake(accountId, projectId, raw, wav)));
  }
  dubbingTake(projectId: string, takeId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.readTake(accountId, projectId, takeId)));
  }
  dubbingJob(projectId: string, raw: unknown, signal?: AbortSignal) {
    return this.bailianRequest(projectId, (engine, accountId) => this.directorCall(api => api.createJob(accountId, projectId, raw, signal, (body, next, key) => engine.generate(body, {
      projectId, actorId: actorIdForAccess(), key,
    }, next))));
  }
  readDubbingJob(projectId: string, jobId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.readJob(accountId, projectId, jobId)));
  }
  cancelDubbingJob(projectId: string, jobId: string) {
    return this.bailianRequest(projectId, (_engine, accountId) => this.directorCall(api => api.cancelJob(accountId, projectId, jobId)));
  }
  resumeDubbingJob(projectId: string, jobId: string, signal?: AbortSignal, confirmed = false) {
    return this.bailianRequest(projectId, (engine, accountId) => this.directorCall(api => api.resumeJob(accountId, projectId, jobId, signal, (body, next, key) => engine.generate(body, {
      projectId, actorId: actorIdForAccess(), key,
    }, next), confirmed)));
  }
  private directorCall(work: (api: DubbingDirectorService) => Promise<SpeechResult>) {
    const api = this.deps.director;
    if (!api) return Promise.resolve({ status: 503, body: { error: { code: "DUBBING_DIRECTOR_UNAVAILABLE", message: "配音导演尚未配置。" } } });
    return work(api);
  }
  private batch(): SpeechBatchService {
    if (!this.deps.batchStore) throw new PersistenceError("SPEECH_BATCH_STORAGE_UNAVAILABLE", "Batch store is not configured");
    return new SpeechBatchService({ workspaceId: this.deps.workspaceId, store: this.deps.batchStore, speech: this.deps.store, generation: this.deps.generation });
  }
  async batchInventory(projectId: string, episodeId: string): Promise<SpeechResult> { return this.access(async () => ({ status: 200, body: await this.batch().inventory(projectId, episodeId) })); }
  async batchList(projectId: string, episodeId: string): Promise<SpeechResult> { return this.access(async () => ({ status: 200, body: await this.batch().list(projectId, episodeId) })); }
  async batchRead(id: string): Promise<SpeechResult> { return this.access(async () => ({ status: 200, body: await this.batch().read(id) })); }
  async batchPreflight(projectId: string, episodeId: string, raw: unknown, ctx: StudioContext): Promise<SpeechResult> {
    return this.access(async () => { body(z.unknown(), raw); return { status: 201, body: await this.batch().preflight(projectId, episodeId, raw, ctx) }; });
  }
  async batchConfirm(id: string, raw: unknown, ctx: StudioContext): Promise<SpeechResult> {
    return this.access(async () => { body(z.unknown(), raw, SPEECH_BATCH_MAX_CONFIRM_BYTES); return { status: 202, body: await this.batch().confirm(id, raw, ctx) }; });
  }
  async batchResume(id: string, raw: unknown, ctx: StudioContext): Promise<SpeechResult> { return this.access(async () => ({ status: 202, body: await this.batch().resume(id, raw, ctx) })); }
  async batchCancel(id: string, raw: unknown, ctx: StudioContext): Promise<SpeechResult> { return this.access(async () => ({ status: 200, body: await this.batch().cancel(id, raw, ctx) })); }
  private async access(work: () => Promise<SpeechResult>, storage = true): Promise<SpeechResult> {
    try {
      if (storage && !await this.deps.store.storageReady()) return failure("SPEECH_STORAGE_UNAVAILABLE");
      return await work();
    } catch (error) {
      if ((error instanceof PersistenceError || error instanceof DomainError) && ERRORS[error.code]) {
        const details = error instanceof SpeechAudioOverflowError ? { overflowMs: error.overflowMs } : undefined;
        return failure(error.code, details);
      }
      throw error;
    }
  }
  private context(context: StudioContext): { actorId: string; traceId: string; idempotencyKey: string } {
    if (!keyValid(context.idempotencyKey)) throw new PersistenceError("VALIDATION_ERROR", "Idempotency-Key is required");
    return { ...context, idempotencyKey: context.idempotencyKey };
  }
  private async configured(projectId: string): Promise<SpeechCapabilities> {
    if (!this.deps.generation) return { available: false, reasonCode: "SPEECH_DISABLED", catalogVersion: "unconfigured", voices: [] };
    const capabilities = await this.deps.generation.capabilities(this.deps.workspaceId, projectId);
    return { ...capabilities, voices: capabilities.voices.map((voice) => speechVoiceSchema.parse(voice)) };
  }
  async capabilities(projectId: string): Promise<SpeechResult> {
    return this.access(async () => {
      await this.deps.store.requireProject(this.deps.workspaceId, projectId);
      const capabilities = await this.configured(projectId);
      const ready = await this.deps.store.storageReady();
      return { status: 200, body: ready ? capabilities : { ...capabilities, available: false, reasonCode: "SPEECH_STORAGE_UNAVAILABLE" } };
    }, false);
  }
  async bindings(projectId: string): Promise<SpeechResult> {
    return this.access(async () => ({ status: 200, body: await this.deps.store.bindings(this.deps.workspaceId, projectId) }));
  }
  async bindingImpact(projectId: string, speakerId: string): Promise<SpeechResult> {
    return this.access(async () => ({ status: 200, body: await this.deps.store.bindingImpact(this.deps.workspaceId, projectId, speakerId) }));
  }
  async putBinding(projectId: string, speakerId: string, input: unknown, ifMatch: string | undefined, context: StudioContext): Promise<SpeechResult> {
    return this.access(async () => {
      const request = body(speechBindingPutSchema, input), expectedVersion = version(ifMatch), ctx = this.context(context);
      const catalog = await this.configured(projectId);
      if (request.catalogVersion !== catalog.catalogVersion) return failure("SPEECH_CATALOG_CHANGED");
      const voice = catalog.voices.find((item) => item.catalogVoiceId === request.catalogVoiceId);
      if (!voice) return failure("SPEECH_PROVIDER_DISABLED");
      return { status: 200, body: await this.deps.store.putBinding(this.deps.workspaceId, projectId, speakerId, voice, request, expectedVersion, ctx) };
    });
  }
  async plan(shotRevisionId: string): Promise<SpeechResult> {
    return this.access(async () => ({ status: 200, body: await this.deps.store.plan(this.deps.workspaceId, shotRevisionId) }));
  }
  async putPlan(shotRevisionId: string, input: unknown, ifMatch: string | undefined, context: StudioContext): Promise<SpeechResult> {
    return this.access(async () => {
      const request = body(speechPlanPutSchema, input), expectedVersion = version(ifMatch), ctx = this.context(context);
      return { status: 200, body: await this.deps.store.putPlan(this.deps.workspaceId, shotRevisionId, request, expectedVersion, ctx) };
    });
  }
  async takes(planRevisionId: string, query: unknown = {}): Promise<SpeechResult> {
    return this.access(async () => {
      // `view=ops` is consumed by site-auth middleware (operator open list); ignore it here.
      const parsed = body(z.object({
        cursor: z.string().uuid().optional(),
        view: z.literal("ops").optional(),
      }).strict(), query);
      return { status: 200, body: await this.deps.store.takes(this.deps.workspaceId, planRevisionId, parsed.cursor) };
    });
  }
  async quote(planRevisionId: string, lineId: string, input: unknown): Promise<SpeechResult> {
    return this.access(async () => {
      body(z.object({}).strict(), input);
      const frozen = await this.deps.store.generationInput(this.deps.workspaceId, planRevisionId, lineId);
      if (!this.deps.generation || !(await this.configured(frozen.projectId)).available) return failure("SPEECH_DISABLED");
      return { status: 200, body: await this.deps.generation.quote(frozen) };
    });
  }
  async generate(planRevisionId: string, lineId: string, input: unknown, context: StudioContext): Promise<SpeechResult> {
    return this.access(async () => {
      const request = body(speechGenerateSchema, input), ctx = this.context(context);
      const frozen = await this.deps.store.generationInput(this.deps.workspaceId, planRevisionId, lineId, true);
      if (!this.deps.generation) return failure("SPEECH_DISABLED");
      return { status: 202, body: await this.deps.generation.generate({ ...frozen, ...request, ...ctx }) };
    });
  }
  async select(planRevisionId: string, lineId: string, input: unknown, ifMatch: string | undefined, context: StudioContext): Promise<SpeechResult> {
    return this.access(async () => {
      const request = body(speechSelectionPutSchema, input), expectedVersion = version(ifMatch), ctx = this.context(context);
      return { status: 200, body: await this.deps.store.select(this.deps.workspaceId, planRevisionId, lineId, request, expectedVersion, ctx) };
    });
  }
  async mixPreflight(planRevisionId: string, input: unknown): Promise<SpeechResult> {
    return this.access(async () => ({ status: 200,
      body: await this.deps.store.mixPreflight(this.deps.workspaceId, planRevisionId, body(speechMixRequestSchema, input)) }));
  }
}
