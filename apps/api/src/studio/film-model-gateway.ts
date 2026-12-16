import { PersistenceError } from "@ai-drama/database";
import { FilmNotSentError, isBailianWritingKey, isBailianWritingModel, type FilmExecutionRequest, type FilmProductionRun } from "@ai-drama/contracts";
import {
  WRITING_ADAPTERS, createFetchTransport, filmFindArtifact, sendAiSdkWriting, sendFfApiWriting, sendWriting,
  type FilmModelPort, type WritingExchange, type WritingRequest,
} from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";

interface FrozenModel { vendor: string; model: string; configVersion: string; credentialRef: string }
interface FrozenModels { text: FrozenModel; vision: FrozenModel }
export interface FilmModelGatewayDependencies {
  workspaceId: string;
  config: FeatureConfigService | null;
  enabled: () => boolean;
  /** Administrator-verified image-input capabilities, e.g. vendor:model. Never inferred from a model name. */
  visionModels: readonly string[];
  authorizeOperation: (run: FilmProductionRun, kind: "text" | "vision", operationKey: string) => Promise<void>;
  fetchImpl?: typeof fetch;
}
function fail(code: string, message: string): never { throw new FilmNotSentError(code, message); }
const taskId = (run: FilmProductionRun, kind: "text" | "vision") => `${run.id}:${kind}`;
const supportedText = new Set(["openai", "ff-api", "bailian", "deepseek", "anthropic"]);
const supportedVision = new Set(["openai", "ff-api"]);

/** Uses the existing encrypted administrator configuration. A run stores only version identifiers. */
export class FilmModelGateway implements FilmModelPort {
  constructor(private readonly deps: FilmModelGatewayDependencies) {}

  async ready() {
    const blockers: { code: string; message: string }[] = [];
    if (!this.deps.enabled()) blockers.push({ code: "FILM_DISABLED", message: "创作流程尚未启用。" });
    const binding = await this.deps.config?.readBinding("writing");
    if (!binding || binding.source !== "enabled" || binding.modelUnavailable || !supportedText.has(binding.vendor)
      || (binding.vendor === "bailian" && (!isBailianWritingModel(binding.model) || !isBailianWritingKey(binding.secret)))) {
      blockers.push({ code: "FILM_TEXT_MODEL_UNAVAILABLE", message: "请先在管理端启用可用的编剧模型。" });
    }
    if (!binding || !supportedVision.has(binding.vendor) || !this.deps.visionModels.some(v => v.startsWith(`${binding.vendor}:`))) {
      blockers.push({ code: "FILM_VISION_UNVERIFIED", message: "尚未配置并验证可读取真实图片的模型。" });
    }
    if (this.deps.config && !await this.deps.config.skillEnabled("short-drama-write")) blockers.push({ code: "FILM_SKILL_DISABLED", message: "专业编剧能力已由管理员关闭。" });
    return { ready: blockers.length === 0, blockers };
  }

  async freeze(run: FilmProductionRun): Promise<Record<string, unknown>> {
    const config = this.deps.config ?? fail("FILM_MODEL_CONFIG_REQUIRED", "模型管理配置尚未就绪。");
    const ready = await this.ready();
    if (!ready.ready) fail(ready.blockers[0]!.code, ready.blockers[0]!.message);
    const binding = (await config.readBinding("writing"))!;
    if (run.input.settings.textModel && run.input.settings.textModel !== binding.model) fail("FILM_MODEL_SELECTION_CHANGED", "所选编剧模型与管理端启用版本不一致，请刷新设置。");
    const visionModel = run.input.settings.visionModel ?? (this.deps.visionModels.includes(`${binding.vendor}:${binding.model}`)
      ? binding.model : this.deps.visionModels.find(v => v.startsWith(`${binding.vendor}:`))!.slice(binding.vendor.length + 1));
    if (!this.deps.visionModels.includes(`${binding.vendor}:${visionModel}`)) fail("FILM_VISION_UNVERIFIED", "所选视觉模型尚未通过真实图片输入能力确认。");
    const frozen = {} as FrozenModels;
    for (const kind of ["text", "vision"] as const) {
      const id = taskId(run, kind), model = kind === "text" ? binding.model : visionModel;
      await config.rememberLock({ workspaceId: this.deps.workspaceId, taskId: id, feature: "writing", versionId: binding.configVersion,
        credentialRef: binding.credentialRef, vendor: binding.vendor, model, projectId: run.projectId, episodeId: null });
      const locked = await config.credentialForTask("writing", this.deps.workspaceId, id);
      if (!locked) fail("FILM_MODEL_LOCK_MISSING", "模型版本未能锁定。");
      frozen[kind] = { vendor: locked.vendor, model: locked.model, configVersion: locked.versionId, credentialRef: locked.credentialRef };
    }
    return { ...frozen };
  }

  private async prepare(context: FilmExecutionRequest, request: Omit<WritingRequest, "model">, kind: "text" | "vision") {
    const { run } = context, config = this.deps.config ?? fail("FILM_MODEL_CONFIG_REQUIRED", "模型管理配置尚未就绪。");
    if (!this.deps.enabled() || !await config.skillEnabled("short-drama-write")) fail("FILM_DISABLED", "创作能力已关闭，未发起新调用。");
    const current = await config.readBinding("writing");
    if (!current || current.source !== "enabled") fail("FILM_MODEL_DISABLED", "编剧模型已关闭，未发起新调用。");
    const frozen = filmFindArtifact(run, "configuration")?.content.models as unknown as FrozenModels | undefined;
    const expected = frozen?.[kind], locked = await config.credentialForTask("writing", this.deps.workspaceId, taskId(run, kind));
    if (!expected || !locked || expected.model !== locked.model || expected.vendor !== locked.vendor
      || expected.configVersion !== locked.versionId || expected.credentialRef !== locked.credentialRef) fail("FILM_MODEL_LOCK_MISSING", "本次运行的模型或凭据版本不可用，未切换到其他配置。");
    if (kind === "vision" && (!supportedVision.has(locked.vendor) || !this.deps.visionModels.includes(`${locked.vendor}:${locked.model}`) || !request.images?.length)) {
      fail("FILM_VISION_UNVERIFIED", "视觉调用缺少真实图片或已验证的图片输入能力。");
    }
    if (kind === "text" && request.images?.length) fail("FILM_OPERATION_INVALID", "图片仅允许发送到已验证的视觉步骤。");
    if (kind === "text" && locked.vendor === "bailian" && (!isBailianWritingModel(locked.model) || !isBailianWritingKey(locked.apiKey))) {
      fail("FILM_TEXT_MODEL_UNAVAILABLE", "本次运行的百炼编剧模型或密钥不可用，未发起调用。");
    }
    await this.deps.authorizeOperation(run, kind, context.call.clientRequestKey);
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
    else if (locked.vendor === "bailian" || locked.vendor === "deepseek") result = await sendAiSdkWriting({ kind: locked.vendor, apiKey: locked.apiKey, request: input, fetchImpl });
    else if (locked.vendor === "openai" || locked.vendor === "anthropic") {
      const adapter = WRITING_ADAPTERS[locked.vendor];
      result = await sendWriting({ adapter, url: adapter.url, apiKey: locked.apiKey, request: input, transport: createFetchTransport(fetchImpl) });
    } else return fail("FILM_MODEL_UNSUPPORTED", "该模型没有已接通的请求适配器。");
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
