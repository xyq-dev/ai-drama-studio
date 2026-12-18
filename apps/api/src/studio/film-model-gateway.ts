import { PersistenceError } from "@ai-drama/database";
import {
  FILM_IMAGE_MAX_BYTES, FilmNotSentError, ffApiKeySchema, ffApiModelIdSchema, filmMediaObjectSchema,
  isActiveModelChannel, type FilmExecutionRequest, type FilmProductionRun,
} from "@ai-drama/contracts";
import { assertFilmDependencies, filmAmountUnits, filmCallInputHash, filmHash } from "@ai-drama/domain";
import {
  filmFindArtifact, filmSha256, sendAiSdkWriting, sendFfApiWriting,
  type FilmModelPort, type WritingExchange, type WritingRequest,
} from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";

interface FrozenModel { vendor: string; model: string; configVersion: string; credentialRef: string }
type ModelKind = "text" | "vision";
type Prices = Record<ModelKind, string>;
interface FrozenModels { text: FrozenModel; vision: FrozenModel; prices?: Prices }
export interface FilmModelGatewayDependencies {
  workspaceId: string;
  config: FeatureConfigService | null;
  enabled: () => boolean;
  /** Administrator-verified image-input capabilities, e.g. vendor:model. Never inferred from a model name. */
  visionModels: readonly string[];
  /** Server-approved CNY upper bounds per call, not a report of actual token charges. */
  prices?: Prices;
  authorizeOperation: (run: FilmProductionRun, kind: "text" | "vision", operationKey: string) => Promise<void>;
  fetchImpl?: typeof fetch;
}
function fail(code: string, message: string): never { throw new FilmNotSentError(code, message); }
const missingPrice = { code: "FILM_PRICE_UNAVAILABLE", message: "请先配置编剧和看图模型每次调用的人民币费用上限。" };
function price(input: string | undefined): string {
  let units: bigint;
  try { units = typeof input === "string" ? filmAmountUnits(input) : 0n; }
  catch { fail(missingPrice.code, missingPrice.message); }
  if (units <= 0n) fail(missingPrice.code, missingPrice.message);
  return String(units / 100000000n) + "." + String(units % 100000000n).padStart(8, "0");
}
function validModel(model: string, secret: string) {
  return ffApiKeySchema.safeParse(secret).success && ffApiModelIdSchema.safeParse(model).success && !model.includes(secret);
}
function verifyFrames(context: FilmExecutionRequest, images: WritingRequest["images"]) {
  const { run, operation } = context;
  const refs = operation.dependencies ?? [];
  const frames = refs.map(ref => run.artifacts.find(a => a.id === ref.artifactId)).filter(a => a?.kind === "frame");
  const shotId = operation.metadata?.shotId;
  if (!images?.length || images.length > 2 || images.length !== frames.length
    || frames[0]?.key !== "frame:" + shotId || operation.operationKey !== "vision:" + shotId)
    fail("FILM_VISION_UNVERIFIED", "看图请求缺少当前镜头的首帧来源。");
  for (const [i, image] of images.entries()) {
    const source = filmMediaObjectSchema.parse(frames[i]!.content.object);
    if (source.mimeType !== image.mimeType || source.byteSize > FILM_IMAGE_MAX_BYTES
      || image.base64.length !== 4 * Math.ceil(source.byteSize / 3))
      fail("FILM_VISION_UNVERIFIED", "看图请求的图片格式或大小与来源不一致。");
    const bytes = Buffer.from(image.base64, "base64");
    if (bytes.length !== source.byteSize || bytes.toString("base64") !== image.base64 || filmSha256(bytes) !== source.checksumSha256)
      fail("FILM_VISION_UNVERIFIED", "看图请求的图片与已采用的首帧不一致。");
  }
}
const taskId = (run: FilmProductionRun, kind: "text" | "vision") => `${run.id}:${kind}`;
/** Uses encrypted administrator credentials. A run stores model references and per-call ceilings only. */
export class FilmModelGateway implements FilmModelPort {
  constructor(private readonly deps: FilmModelGatewayDependencies) {}

  private prices(): Prices {
    return { text: price(this.deps.prices?.text), vision: price(this.deps.prices?.vision) };
  }

  private defaultVisionModel(model: string, secret: string, auto: boolean) {
    const prefix = "ff-api:";
    if (this.deps.visionModels.includes(prefix + model)) return model;
    return this.deps.visionModels.find(v => v.startsWith(prefix) && (!auto || validModel(v.slice(prefix.length), secret)))?.slice(prefix.length);
  }

  async ready(autoVideo = false) {
    const blockers: { code: string; message: string }[] = [];
    if (autoVideo) {
      try { this.prices(); } catch { blockers.push(missingPrice); }
    }
    if (!this.deps.enabled()) blockers.push({ code: "FILM_DISABLED", message: "创作流程尚未启用。" });
    const binding = await this.deps.config?.readBinding("writing");
    if (!binding || binding.source !== "enabled" || binding.modelUnavailable || !isActiveModelChannel(binding.vendor)) {
      blockers.push({ code: "FILM_TEXT_MODEL_UNAVAILABLE", message: "请先在管理端启用可用的编剧模型。" });
    }
    if (!binding || binding.vendor !== "ff-api" || !this.defaultVisionModel(binding.model, binding.secret, autoVideo)) {
      blockers.push({ code: "FILM_VISION_UNVERIFIED", message: "尚未配置并验证可读取真实图片的模型。" });
    } else if (autoVideo && !validModel(binding.model, binding.secret)) {
      blockers.push({ code: "FILM_MODEL_CONFIG_REQUIRED", message: "编剧或看图模型配置无效。" });
    }
    if (this.deps.config && !await this.deps.config.skillEnabled("short-drama-write")) blockers.push({ code: "FILM_SKILL_DISABLED", message: "专业编剧能力已由管理员关闭。" });
    return { ready: blockers.length === 0, blockers };
  }

  async freeze(run: FilmProductionRun): Promise<Record<string, unknown>> {
    const config = this.deps.config ?? fail("FILM_MODEL_CONFIG_REQUIRED", "模型管理配置尚未就绪。");
    const auto = run.input.policy.autoVideo === true;
    if (auto && (run.workspaceId !== this.deps.workspaceId || run.input.policy.currency !== "CNY"))
      fail("FILM_MODEL_CONFIG_REQUIRED", "自动成片的工作区或计价币种不匹配。");
    const ready = await this.ready(auto);
    if (!ready.ready) fail(ready.blockers[0]!.code, ready.blockers[0]!.message);
    const binding = (await config.readBinding("writing"))!;
    if (!binding || binding.vendor !== "ff-api" || binding.source !== "enabled" || binding.modelUnavailable)
      fail("FILM_MODEL_SELECTION_CHANGED", "编剧渠道已变更，请刷新设置。");
    if (run.input.settings.textModel && run.input.settings.textModel !== binding.model) fail("FILM_MODEL_SELECTION_CHANGED", "所选编剧模型与管理端启用版本不一致，请刷新设置。");
    const visionModel = run.input.settings.visionModel ?? this.defaultVisionModel(binding.model, binding.secret, auto);
    if (!visionModel || !this.deps.visionModels.includes(`${binding.vendor}:${visionModel}`))
      fail("FILM_VISION_UNVERIFIED", "所选视觉模型尚未通过真实图片输入能力确认。");
    const frozen = {} as FrozenModels;
    if (auto) {
      if (!validModel(binding.model, binding.secret) || !validModel(visionModel, binding.secret))
        fail("FILM_MODEL_CONFIG_REQUIRED", "编剧或看图模型配置无效。");
      frozen.prices = this.prices();
    }
    for (const kind of ["text", "vision"] as const) {
      const id = taskId(run, kind), model = kind === "text" ? binding.model : visionModel;
      await config.rememberLock({ workspaceId: this.deps.workspaceId, taskId: id, feature: "writing", versionId: binding.configVersion,
        credentialRef: binding.credentialRef, vendor: binding.vendor, model, projectId: run.projectId, episodeId: null });
      const locked = await config.credentialForTask("writing", this.deps.workspaceId, id);
      if (!locked || (auto && (locked.vendor !== binding.vendor || locked.model !== model || locked.versionId !== binding.configVersion
        || locked.credentialRef !== binding.credentialRef || locked.apiKey !== binding.secret)))
        fail("FILM_MODEL_LOCK_MISSING", "模型版本未能锁定。");
      frozen[kind] = { vendor: locked.vendor, model: locked.model, configVersion: locked.versionId, credentialRef: locked.credentialRef };
    }
    return { ...frozen };
  }

  async quote(run: FilmProductionRun, kind: ModelKind): Promise<{ maximumAmount?: string; currency?: "CNY" | "USD" }> {
    if (!run.input.policy.autoVideo) return {};
    const config = filmFindArtifact(run, "configuration");
    const frozen = config?.content.models as FrozenModels | undefined;
    if (run.workspaceId !== this.deps.workspaceId || run.input.policy.currency !== "CNY" || config?.kind !== "configuration"
      || filmHash(config.content) !== config.contentHash || frozen?.[kind]?.vendor !== "ff-api" || !frozen.prices)
      fail("FILM_MODEL_LOCK_MISSING", "编剧或看图模型的原始费用配置不可用。");
    const current = this.prices();
    if (frozen.prices.text !== current.text || frozen.prices.vision !== current.vision)
      fail("FILM_MODEL_PRICE_CHANGED", "编剧或看图模型费用上限已变化，已停止新调用。");
    return { maximumAmount: current[kind], currency: "CNY" };
  }

  private async verifyReservation(context: FilmExecutionRequest, kind: ModelKind) {
    const { run, operation, call, stage } = context;
    const quote = await this.quote(run, kind);
    const configurationId = filmFindArtifact(run, "configuration")?.id;
    assertFilmDependencies(run, operation.dependencies ?? []);
    if (call.runId !== run.id || call.stage !== stage || call.generation !== run.generation || call.state !== "submitted"
      || call.providerRequestId || call.checkpoint || call.kind !== kind || operation.kind !== kind || call.operationKey !== operation.operationKey
      || filmHash(call.operation) !== filmHash(operation) || call.inputHash !== filmCallInputHash(run, stage, operation)
      || !operation.dependencies?.some(r => r.artifactId === configurationId))
      fail("FILM_OPERATION_INVALID", "编剧或看图请求与已锁定的来源版本不一致。");
    if (!call.maximumAmount || !operation.maximumAmount || call.currency !== quote.currency || operation.currency !== quote.currency
      || price(call.maximumAmount) !== quote.maximumAmount || price(operation.maximumAmount) !== quote.maximumAmount)
      fail("FILM_MODEL_QUOTE_MISMATCH", "编剧或看图请求未按原费用上限预留预算。");
  }

  private async prepare(context: FilmExecutionRequest, request: Omit<WritingRequest, "model">, kind: "text" | "vision") {
    const { run } = context, config = this.deps.config ?? fail("FILM_MODEL_CONFIG_REQUIRED", "模型管理配置尚未就绪。");
    if (!this.deps.enabled() || !await config.skillEnabled("short-drama-write")) fail("FILM_DISABLED", "创作能力已关闭，未发起新调用。");
    const current = await config.readBinding("writing");
    if (!current || current.source !== "enabled" || !isActiveModelChannel(current.vendor) || current.modelUnavailable) fail("FILM_MODEL_DISABLED", "编剧模型已关闭，未发起新调用。");
    const frozen = filmFindArtifact(run, "configuration")?.content.models as unknown as FrozenModels | undefined;
    const expected = frozen?.[kind], locked = await config.credentialForTask("writing", this.deps.workspaceId, taskId(run, kind));
    if (!expected || !locked || expected.model !== locked.model || expected.vendor !== locked.vendor
      || expected.configVersion !== locked.versionId || expected.credentialRef !== locked.credentialRef) fail("FILM_MODEL_LOCK_MISSING", "本次运行的模型或凭据版本不可用，未切换到其他配置。");
    if (kind === "vision" && (locked.vendor !== "ff-api" || !this.deps.visionModels.includes(`${locked.vendor}:${locked.model}`) || !request.images?.length)) {
      fail("FILM_VISION_UNVERIFIED", "视觉调用缺少真实图片或已验证的图片输入能力。");
    }
    if (kind === "text" && request.images?.length) fail("FILM_OPERATION_INVALID", "图片仅允许发送到已验证的视觉步骤。");
    if (!isActiveModelChannel(locked.vendor)) fail("FILM_MODEL_UNSUPPORTED", "该渠道已停用，未发起调用。");
    if (run.input.policy.autoVideo) {
      if (locked.vendor !== "ff-api" || current.vendor !== "ff-api" || !validModel(locked.model, locked.apiKey))
        fail("FILM_MODEL_UNSUPPORTED", "编剧或看图模型已不可用。");
      await this.verifyReservation(context, kind);
      if (kind === "vision") verifyFrames(context, request.images);
      if (context.signal?.aborted) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送模型请求。");
    }
    await this.deps.authorizeOperation(run, kind, context.call.clientRequestKey);
    if (run.input.policy.autoVideo && context.signal?.aborted) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送模型请求。");
    return { config, locked };
  }
  async send(context: FilmExecutionRequest, request: Omit<WritingRequest, "model">, kind: "text" | "vision"): Promise<WritingExchange> {
    const { run } = context;
    let prepared: Awaited<ReturnType<FilmModelGateway["prepare"]>>;
    try { prepared = await this.prepare(context, request, kind); }
    catch (error) {
      if (error instanceof FilmNotSentError) throw error;
      if (error instanceof PersistenceError) throw new FilmNotSentError(error.code, error.message);
      throw new FilmNotSentError("FILM_MODEL_PREFLIGHT_FAILED", "模型或授权状态暂不可读，未发起调用。");
    }
    const { config, locked } = prepared;
    const input = { ...request, model: locked.model }, fetchImpl = this.deps.fetchImpl ?? globalThis.fetch;
    let result: WritingExchange;
    if (locked.vendor === "ff-api") result = await sendFfApiWriting({ apiKey: locked.apiKey, request: input, fetchImpl });
    else if (locked.vendor === "deepseek") result = await sendAiSdkWriting({ kind: locked.vendor, apiKey: locked.apiKey, request: input, fetchImpl });
    else return fail("FILM_MODEL_UNSUPPORTED", "该模型没有已接通的请求适配器。");
    // The aggregate keeps the authoritative receipt even if the auxiliary admin journal is unavailable.
    await config.recordExecution({ feature: "writing", workspaceId: this.deps.workspaceId, projectId: run.projectId, projectLabel: run.projectId,
      episodeId: null, episodeLabel: "专业制作", taskId: taskId(run, kind), actorId: run.actorId,
      vendor: locked.vendor, model: locked.model, configVersion: locked.versionId, credentialRef: locked.credentialRef,
      vendorRequestId: result.providerRequestId ?? context.call.clientRequestKey,
      result: result.outcome === "answered" ? "succeeded" : result.outcome === "unknown" ? "unknown" : "failed",
      usage: result.usage.status === "present" && result.usage.totalTokens !== null ? { status: "present", amount: result.usage.totalTokens, unit: "token" } : { status: "unknown" },
      cost: { status: "unknown" },
    }).catch(() => undefined);
    return result;
  }
}
