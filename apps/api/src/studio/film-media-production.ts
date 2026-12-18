import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { FilmArtifact, FilmArtifactDraft, FilmExecutionRequest, FilmExecutionResult, FilmMediaObject, FilmProductionRun, FilmScope, FilmShot, RealMediaConfiguration } from "@ai-drama/contracts";
import { FILM_SUPPORTED_ASPECT_RATIOS, FilmNotSentError, filmMediaObjectSchema, filmPauseBefore, filmScopeSchema, isAutoStoryboardDashScopeImageConfiguration } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { filmHash, filmScopeWithin } from "@ai-drama/domain";
import {
  MediaSubmissionUnknownError, ServerRealMediaRuntime, filmAllShots, filmCurrentArtifacts, filmDownloadOutput, filmFindArtifact,
  filmFrameMatchesAspectRatio, filmHashFile, filmMaterialize, filmObjectKey, filmReadImage, filmReadObjectFile, filmSha256, filmWriteStream,
  type FilmMediaPort, type FilmMediaTools, type FilmObjectStore, type MediaProviderAdapter, type MediaProviderOutput,
  type RealMediaEnvironment,
} from "@ai-drama/providers";
import type { FilmAutoVideo } from "./film-auto-video";
import type { FilmAutoSpeech } from "./film-auto-speech";
import type { FeatureConfigService } from "../admin/feature-config.service";

type Runtime = Pick<ServerRealMediaRuntime, "enabled" | "receiptCipher" | "mediaEnvironment" | "configurationForImageProvider" | "configurationFor" | "minimaxTtsConfiguration" | "minimaxSpeechCatalog" | "speechCatalog" | "adapterFor">;
type FeatureConfig = Pick<FeatureConfigService, "readBinding" | "rememberLock" | "credentialForTask" | "recordExecution">;
interface FrozenSelection {
  configuration: RealMediaConfiguration;
  binding: { vendor: string; model: string; configVersion: string; credentialRef: string };
  voiceIds?: string[]; catalogVersion?: string;
}
interface FrozenMedia { image: FrozenSelection; tts?: FrozenSelection }
export interface FilmMediaProductionDependencies extends FilmMediaTools {
  workspaceId: string; objects: FilmObjectStore; mediaRuntime: Runtime; featureConfig: FeatureConfig | null;
  autoSpeech?: FilmAutoSpeech;
  autoVideo?: FilmAutoVideo;
  mediaWorkerRoot?: string; pythonBin?: string;
  authorizeOperation: (run: FilmProductionRun, kind: "image" | "tts", operationKey: string) => Promise<void>;
  /** Trusted test seams only; HTTP input cannot replace the runtime or output download policy. */
  runtimeFactory?: (environment: RealMediaEnvironment) => Runtime;
  downloadOutput?: (output: MediaProviderOutput, adapter: MediaProviderAdapter) => Promise<Buffer>;
}
const execute = promisify(execFile);
function fail(code: string, message: string): never { throw new PersistenceError(code, message); }
const ref = (a: FilmArtifact) => ({ artifactId: a.id, contentHash: a.contentHash });
const taskId = (r: FilmProductionRun, kind: "image" | "tts") => `${r.id}:media:${kind}`;
const featureOf = (kind: "image" | "tts") => kind === "image" ? "storyboard" as const : "voice" as const;
const reject = (code: string, message: string): Extract<FilmExecutionResult, { outcome: "rejected" }> => ({ outcome: "rejected", code, message, retryable: false });
const objectOf = (a: FilmArtifact) => filmMediaObjectSchema.parse(a.content.object);
const scope = (run: FilmProductionRun) => ({ workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id });
const RECEIPT_CHUNK_BYTES = 4 * 1024 * 1024;
const RECEIPT_PLAIN_MAX_BYTES = 32 * 1024 * 1024;
const RECEIPT_OBJECT_MAX_BYTES = 64 * 1024 * 1024;
interface ReceiptObject { objectKey: string; checksumSha256: string; byteSize: number; mimeType: "application/octet-stream" }
function units(value: string): bigint {
  if (!/^\d+(?:\.\d{1,8})?$/.test(value)) return fail("FILM_PRICE_INVALID", "媒体价格无效。");
  const [whole, fraction = ""] = value.split("."); return BigInt(whole!) * 100000000n + BigInt(fraction.padEnd(8, "0"));
}
function amount(value: bigint): string { return `${value / 100000000n}.${String(value % 100000000n).padStart(8, "0")}`; }

/** Separate film artifacts, using the established submit/inspect adapters and the same server credential vault. */
export class FilmMediaProduction implements FilmMediaPort {
  private toolsReadyUntil = 0;
  constructor(private readonly deps: FilmMediaProductionDependencies) {}
  private async toolsReady(): Promise<void> {
    if (this.toolsReadyUntil > Date.now()) return;
    await mkdir(this.deps.workDir, { recursive: true });
    await execute(this.deps.ffprobeBin ?? "ffprobe", ["-v", "error", "-show_versions", "-of", "json"], { timeout: 10000, maxBuffer: 1024 * 1024 });
    const codecs = await execute(this.deps.ffmpegBin ?? "ffmpeg", ["-hide_banner", "-encoders"], { timeout: 10000, maxBuffer: 1024 * 1024 });
    for (const name of ["libx264", "aac", "pcm_s16le", "png"]) if (!new RegExp(`\\s${name}\\s`).test(codecs.stdout + codecs.stderr)) fail("FILM_LOCAL_MEDIA_UNAVAILABLE", "本地编码能力尚未就绪。");
    await execute(this.deps.pythonBin ?? "python3", ["-c", "import media_worker.film_compose"], {
      env: { PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", PYTHONPATH: this.deps.mediaWorkerRoot ?? resolve(__dirname, "../../../../services/media-worker/src") },
      timeout: 10000, maxBuffer: 65536 });
    this.toolsReadyUntil = Date.now() + 60000;
  }
  private async autoImage(): Promise<FrozenSelection> {
    const runtime = this.deps.mediaRuntime, configuration = await runtime.configurationForImageProvider("dashscope-media");
    if (!isAutoStoryboardDashScopeImageConfiguration(configuration) || !configuration.queryAllowed || !configuration.maximumOperationAmount
      || units(configuration.unitPrice) > units(configuration.maximumOperationAmount)
      || Object.keys(configuration.parameters).some(key => key !== "targetIdentity"))
      fail("FILM_IMAGE_CONFIG_REQUIRED", "请配置可用的百炼竖屏生图渠道及单图价格上限。");
    const key = runtime.mediaEnvironment().DASHSCOPE_MEDIA_API_KEY;
    if (!key) fail("FILM_IMAGE_CONFIG_REQUIRED", "生图凭据不可用。");
    const identity = createHmac("sha256", key).update(this.deps.workspaceId + ":film-image:" + configuration.version).digest("hex");
    return { configuration, binding: { vendor: "bailian", model: configuration.model, configVersion: configuration.version, credentialRef: identity } };
  }
  async ready(): ReturnType<FilmMediaPort["ready"]> {
    const blockers: Array<{ code: string; message: string }> = [];
    if (!this.deps.mediaRuntime.enabled || !this.deps.mediaRuntime.receiptCipher || (!this.deps.featureConfig && !this.deps.autoVideo)) blockers.push({ code: "FILM_MEDIA_UNAVAILABLE", message: "真实媒体能力或回执加密尚未配置。" });
    if (this.deps.autoVideo) {
      try { await this.autoImage(); } catch { blockers.push({ code: "FILM_IMAGE_CONFIG_REQUIRED", message: "请检查百炼生图渠道及价格。" }); }
    } else {
      const binding = await this.deps.featureConfig?.readBinding("storyboard");
      if (!binding || binding.source !== "enabled" || binding.modelUnavailable || !["openai", "bailian"].includes(binding.vendor)) blockers.push({ code: "FILM_IMAGE_CONFIG_REQUIRED", message: "请在管理端启用可用的分镜生图模型。" });
      else if (binding.vendor !== "bailian" || binding.model !== "qwen-image-3.0") blockers.push({ code: "FILM_IMAGE_PROFILE_UNSUPPORTED", message: "当前分镜配置无法生成已验证的 9:16 首帧，请在管理端选择兼容配置。" });
    }
    try { await this.toolsReady(); } catch { blockers.push({ code: "FILM_LOCAL_MEDIA_UNAVAILABLE", message: "本地媒体校验工具尚未就绪。" }); }
    const speech = await this.deps.autoSpeech?.ready(), video = await this.deps.autoVideo?.ready();
    // Missing infrastructure, image pricing or encryption must never be disguised as a deferred stage.
    const pauseBefore = !blockers.length && speech && video
      ? !speech.ready ? "tts" : !video.ready ? "video" : undefined : undefined;
    if (video && !speech) blockers.push({ code: "FILM_TTS_DISABLED", message: "当前渠道没有启用自动配音。" });
    blockers.push(...speech?.blockers ?? [], ...video?.blockers ?? []);
    return { ready: blockers.length === 0, blockers, ...(pauseBefore ? { pauseBefore } : {}) };
  }
  private imageProfile(run: FilmProductionRun, configuration?: RealMediaConfiguration): void {
    if (!(FILM_SUPPORTED_ASPECT_RATIOS as readonly string[]).includes(run.input.settings.aspectRatio))
      fail("FILM_ASPECT_RATIO_UNSUPPORTED", "当前创作流程仅支持生成 9:16 竖屏首帧；已有成果仍可查看。");
    // These are the existing adapter's exact immutable defaults, not a claim about the vendor's other capabilities.
    if (configuration && (!isAutoStoryboardDashScopeImageConfiguration(configuration) || Object.keys(configuration.parameters).some(key => !run.input.policy.autoVideo || key !== "targetIdentity")))
      fail("FILM_IMAGE_PROFILE_UNSUPPORTED", "锁定的分镜配置与已验证的 9:16 首帧不兼容，未调用生图供应商。");
  }
  private async locked(run: FilmProductionRun, kind: "image" | "tts", freeze = false, query = false): Promise<{ runtime: Runtime; selection: FrozenSelection }> {
    if (kind === "image" && run.input.policy.autoVideo) {
      if (!this.deps.autoVideo) fail("FILM_IMAGE_CONFIG_REQUIRED", "当前渠道没有启用自动分镜。");
      const expected = (filmFindArtifact(run, "configuration")?.content.media as unknown as FrozenMedia | undefined)?.image;
      if (query) {
        if (!expected || !expected.configuration.queryAllowed) fail("FILM_MEDIA_LOCK_MISSING", "无法找到原生图请求的锁定配置。");
        this.imageProfile(run, expected.configuration);
        const runtime = this.deps.mediaRuntime, env = runtime.mediaEnvironment(), version = expected.configuration.credentialVersion;
        const key = version === (env.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1") ? env.DASHSCOPE_MEDIA_API_KEY
          : version === env.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION ? env.DASHSCOPE_MEDIA_PREVIOUS_API_KEY : undefined;
        if (!key || createHmac("sha256", key).update(this.deps.workspaceId + ":film-image:" + expected.configuration.version).digest("hex") !== expected.binding.credentialRef)
          fail("FILM_MEDIA_LOCK_MISSING", "原生图凭据不可用，未发送查询。");
        return { runtime, selection: expected };
      }
      const selection = await this.autoImage();
      if (!freeze && (!expected || filmHash(expected) !== filmHash(selection))) fail("FILM_MEDIA_CONFIGURATION_CHANGED", "分镜凭据或价格已变化，已停止发送。");
      return { runtime: this.deps.mediaRuntime, selection };
    }
    const config = this.deps.featureConfig ?? fail("FILM_MEDIA_CONFIG_REQUIRED", "媒体管理配置未就绪。"), feature = featureOf(kind);
    const binding = await config.readBinding(feature);
    if (!query && (!binding || binding.source !== "enabled" || binding.modelUnavailable)) fail(kind === "tts" ? "FILM_VOICE_CONFIG_REQUIRED" : "FILM_MEDIA_DISABLED", kind === "tts" ? "替换对白模式需要先在管理端启用配音模型和音色。" : "所需媒体模型已关闭。");
    if (freeze && binding) await config.rememberLock({ workspaceId: this.deps.workspaceId, taskId: taskId(run, kind), feature,
      versionId: binding.configVersion, credentialRef: binding.credentialRef, vendor: binding.vendor, model: binding.model, projectId: run.projectId, episodeId: null });
    const locked = await config.credentialForTask(feature, this.deps.workspaceId, taskId(run, kind));
    if (!locked) fail("FILM_MEDIA_LOCK_MISSING", "任务锁定的媒体配置不可用。");
    const environment = this.deps.mediaRuntime.mediaEnvironment(), version = `film-${filmSha256(locked.versionId).slice(0, 24)}`;
    if (kind === "image" && locked.vendor === "openai") { environment.OPENAI_MEDIA_API_KEY = locked.apiKey; environment.OPENAI_MEDIA_CREDENTIAL_VERSION = version; delete environment.OPENAI_MEDIA_PREVIOUS_API_KEY; delete environment.OPENAI_MEDIA_PREVIOUS_CREDENTIAL_VERSION; }
    else if (locked.vendor === "bailian") { environment.DASHSCOPE_MEDIA_API_KEY = locked.apiKey; environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION = version; delete environment.DASHSCOPE_MEDIA_PREVIOUS_API_KEY; delete environment.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION; }
    else if (kind === "tts" && locked.vendor === "minimax") { environment.MINIMAX_API_KEY = locked.apiKey; environment.MINIMAX_TTS_CREDENTIAL_VERSION = version; delete environment.MINIMAX_PREVIOUS_API_KEY; delete environment.MINIMAX_TTS_PREVIOUS_CREDENTIAL_VERSION; }
    else fail("FILM_MEDIA_PROVIDER_UNSUPPORTED", "当前模型没有可用媒体适配器。");
    const runtime = this.deps.runtimeFactory?.(environment) ?? new ServerRealMediaRuntime(this.deps.workspaceId, environment, this.deps.mediaRuntime.enabled);
    if (query) {
      const expected = (filmFindArtifact(run, "configuration")?.content.media as unknown as FrozenMedia | undefined)?.[kind];
      if (!expected || expected.binding.vendor !== locked.vendor || expected.binding.model !== locked.model || expected.binding.configVersion !== locked.versionId
        || expected.binding.credentialRef !== locked.credentialRef) fail("FILM_MEDIA_LOCK_MISSING", "原请求锁定的媒体配置无法恢复。");
      return { runtime, selection: expected };
    }
    const configuration = kind === "image" ? await runtime.configurationForImageProvider(locked.vendor === "openai" ? "openai-media" : "dashscope-media")
      : locked.vendor === "minimax" ? await runtime.minimaxTtsConfiguration() : await runtime.configurationFor("audio.tts");
    if (!configuration || configuration.model !== locked.model) fail("FILM_MEDIA_PRICE_OR_MODEL_UNAVAILABLE", "锁定媒体模型或价格不可用，不会切换供应商。");
    const selection: FrozenSelection = { configuration, binding: { vendor: locked.vendor, model: locked.model, configVersion: locked.versionId, credentialRef: locked.credentialRef } };
    if (kind === "tts") {
      const catalog = locked.vendor === "minimax" ? await runtime.minimaxSpeechCatalog() : await runtime.speechCatalog();
      if (!catalog.available || !catalog.voices.length) fail("FILM_VOICE_UNAVAILABLE", "当前配音模型没有可用音色。");
      selection.voiceIds = catalog.voices.map(v => v.voiceId); selection.catalogVersion = catalog.catalogVersion;
    }
    if (!freeze) {
      const expected = (filmFindArtifact(run, "configuration")?.content.media as unknown as FrozenMedia | undefined)?.[kind];
      if (!expected || filmHash(expected) !== filmHash(selection)) fail("FILM_MEDIA_CONFIGURATION_CHANGED", "媒体价格、模型、音色或锁定配置已变化，已停止发送。");
    }
    return { runtime, selection };
  }
  async freeze(run: FilmProductionRun): Promise<Record<string, unknown>> {
    this.imageProfile(run);
    const ready = await this.ready(), pause = filmPauseBefore(run);
    if (!ready.ready && (!run.input.policy.autoVideo || !pause || !ready.pauseBefore || (pause === "video" && ready.pauseBefore === "tts")))
      fail(ready.blockers[0]!.code, ready.blockers[0]!.message);
    const image = (await this.locked(run, "image", true)).selection;
    this.imageProfile(run, image.configuration);
    if (run.input.settings.imageProvider && ![image.configuration.providerKey, image.binding.vendor].includes(run.input.settings.imageProvider)) fail("FILM_MEDIA_SELECTION_CHANGED", "当前分镜模型与管理端启用模型不一致。");
    if (run.input.policy.autoVideo) {
      if (!this.deps.autoSpeech) fail("FILM_TTS_DISABLED", "当前渠道没有启用自动配音。");
      if (!this.deps.autoVideo) fail("FILM_VIDEO_DISABLED", "当前渠道没有启用自动视频。");
      return { image, ...(pause === "tts" ? {} : { tts: await this.deps.autoSpeech.freeze(run) }),
        ...(pause ? {} : { video: await this.deps.autoVideo.freeze(run) }) };
    }
    const tts = run.input.policy.audioPolicy === "replace-dialogue" ? (await this.locked(run, "tts", true)).selection : undefined;
    return { image, ...(tts ? { tts } : {}) };
  }
  async freezeDeferred(run: FilmProductionRun, pauseBefore?: "video"): ReturnType<NonNullable<FilmMediaPort["freezeDeferred"]>> {
    const stage = filmPauseBefore(run);
    if (!stage || !this.deps.autoSpeech || !this.deps.autoVideo || !run.input.policy.autoVideo)
      fail("FILM_PROFILE_CHANGED", "当前任务没有可补充的媒体配置。");
    await this.locked(run, "image");
    return { ...(stage === "tts" ? { tts: await this.deps.autoSpeech.freeze(run) } : {}),
      ...(pauseBefore ? {} : { video: await this.deps.autoVideo.freeze(run) }) };
  }
  async video(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    if (!this.deps.autoVideo || !request.run.input.policy.autoVideo) throw new FilmNotSentError("FILM_VIDEO_DISABLED", "自动视频暂不可用。");
    return this.deps.autoVideo.submit(request);
  }
  async quote(run: FilmProductionRun, kind: "image" | "tts" | "video", metadata: Record<string, unknown>) {
    if (kind === "video") {
      if (!this.deps.autoVideo || !run.input.policy.autoVideo) fail("FILM_VIDEO_DISABLED", "自动视频暂不可用。");
      return this.deps.autoVideo.quote(run, metadata);
    }
    if (kind === "tts" && run.input.policy.autoVideo) {
      if (!this.deps.autoSpeech) fail("FILM_TTS_DISABLED", "当前渠道没有启用自动配音。");
      return this.deps.autoSpeech.quote(run, metadata);
    }
    const frozen = (filmFindArtifact(run, "configuration")?.content.media as unknown as FrozenMedia | undefined)?.[kind];
    if (!frozen) fail("FILM_MEDIA_CONFIGURATION_REQUIRED", "媒体配置未锁定。");
    if (kind === "image") this.imageProfile(run, frozen.configuration);
    const count = kind === "image" ? 1 : [...String(metadata.text ?? "")].length;
    if (!count) fail("FILM_SPEECH_EMPTY", "配音文本为空。");
    const price = units(frozen.configuration.unitPrice) * BigInt(count);
    if (!frozen.configuration.maximumOperationAmount || price <= 0n || price > units(frozen.configuration.maximumOperationAmount)) fail("FILM_MEDIA_BUDGET_EXCEEDED", "本次媒体调用超过单次价格上限。");
    return { maximumAmount: amount(price), currency: frozen.configuration.currency };
  }
  readImage(run: FilmProductionRun, object: FilmMediaObject) { return filmReadImage(this.deps.objects, scope(run), object); }
  private assetImageScope(request: FilmExecutionRequest, assetId: string, historical = false): FilmScope {
    const source = request.run.artifacts.find(a => a.kind === "asset_definition" && a.key === `asset_definition:${assetId}` && a.content.assetId === assetId
      && request.operation.dependencies?.some(ref => ref.artifactId === a.id && ref.contentHash === a.contentHash));
    if (!source || filmHash(source.content) !== source.contentHash || (!historical && !filmCurrentArtifacts(request.run).some(a => a.id === source.id)))
      fail("FILM_ASSET_SOURCE_INVALID", "资产图片必须绑定确切且有效的资产定义版本。");
    const applicable = filmScopeSchema.parse(source.scope);
    // An unscoped definition is shared by the frozen work; it is never relabeled as just the selected episode.
    if (!applicable.episodeNos.length && !applicable.sceneIds.length && !applicable.shotIds.length)
      applicable.episodeNos = Array.from({ length: request.run.input.settings.episodeCount }, (_, index) => index + 1);
    return applicable;
  }
  async image(request: FilmExecutionRequest, input: { key: string; prompt: string; shot?: FilmShot; assetId?: string }): Promise<FilmExecutionResult> {
    let artifactScope: FilmScope | undefined;
    if (!input.shot) {
      try {
        if (!input.assetId || input.key !== `asset_image:${input.assetId}`) fail("FILM_ASSET_SOURCE_INVALID", "资产图片缺少匹配的资产身份。");
        artifactScope = this.assetImageScope(request, input.assetId);
        if ((!request.run.rework || request.stage === request.run.rework.stage)
          && !filmScopeWithin(artifactScope, request.run.rework?.scope ?? request.run.input.scope))
          fail("FILM_SCOPE_EXCEEDED", "该资产还被修改范围外的集或场次使用；请授权完整适用范围后重做，未调用生图供应商。");
      } catch (error) {
        throw new FilmNotSentError(error instanceof PersistenceError ? error.code : "FILM_ASSET_SOURCE_INVALID",
          error instanceof PersistenceError ? error.message : "资产定义范围无法核实，未调用生图供应商。");
      }
    }
    return this.submit(request, "image", input.prompt, { key: input.key, shotId: input.shot?.shotId, assetId: input.assetId,
      episodeNo: input.shot?.episodeNo, sceneId: input.shot?.sceneId, ...(artifactScope ? { artifactScope } : {}) });
  }
  async speech(request: FilmExecutionRequest, shot: FilmShot, line: FilmShot["dialogue"][number]): Promise<FilmExecutionResult> {
    if (request.run.input.policy.autoVideo) {
      if (!this.deps.autoSpeech) throw new FilmNotSentError("FILM_TTS_DISABLED", "自动配音暂不可用。");
      return this.deps.autoSpeech.speech(request, shot, line);
    }
    if (request.run.input.policy.audioPolicy !== "replace-dialogue") return reject("FILM_DOUBLE_DIALOGUE_REFUSED", "保留原声模式不生成配音。");
    return this.submit(request, "tts", line.text, { key: `speech:${line.lineId}`, shotId: shot.shotId, episodeNo: shot.episodeNo, sceneId: shot.sceneId,
      lineId: line.lineId, characterId: line.characterId, text: line.text });
  }
  private async submit(request: FilmExecutionRequest, kind: "image" | "tts", text: string, metadata: Record<string, unknown>): Promise<FilmExecutionResult> {
    let prepared: { runtime: Runtime; selection: FrozenSelection }, adapter: MediaProviderAdapter;
    try {
      if (request.signal?.aborted) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送媒体请求。");
      if (kind === "image") this.imageProfile(request.run);
      prepared = await this.locked(request.run, kind);
      if (kind === "image") this.imageProfile(request.run, prepared.selection.configuration);
      await this.toolsReady();
      adapter = await prepared.runtime.adapterFor(prepared.selection.configuration, "submit");
      const maximum = kind === "image" ? 2000 : prepared.selection.configuration.providerKey === "dashscope-media" ? 600 : 2000;
      // Image adapters and the accepted shot schema both count UTF-16 units; TTS retains its character quota.
      const length = kind === "image" ? text.length : [...text].length;
      if (!text.trim() || length > maximum) fail("FILM_MEDIA_INPUT_LIMIT", kind === "image"
        ? !text.trim() ? "图片提示词不能为空，本次未发起生成。"
          : `图片提示词合计长度为 ${length}，上限为 ${maximum}。请缩短修改意见后重试；若原提示词和来源约束已过长，可上传替换图。本次未发起生成。`
        : "当前媒体模型的单次文本长度超出限制。");
    } catch (error) {
      throw new FilmNotSentError(error instanceof PersistenceError ? error.code : "FILM_MEDIA_PREFLIGHT_FAILED",
        error instanceof PersistenceError ? error.message : "媒体发送前检查未通过，未调用供应商。");
    }
    const { selection } = prepared, configuration = selection.configuration;
    const voiceIndex = Number.parseInt(filmSha256(String(metadata.characterId ?? "default")).slice(0, 6), 16) % (selection.voiceIds?.length ?? 1);
    const voiceId = selection.voiceIds?.[voiceIndex];
    const snapshot = { schema: "real-media.v1", capability: configuration.capability, configuration, sourceText: text, sourceHash: filmSha256(text),
      filmProduction: { schema: "ads.film-production.v1", runId: request.run.id, callId: request.call.id, generation: request.run.generation },
      ...(kind === "tts" && configuration.providerKey === "minimax-tts" ? { minimaxSpeech: { schema: "minimax-tts.speech.v1", text, voiceId } } : {}) };
    if (kind === "tts" && configuration.providerKey === "dashscope-media") {
      // Existing adapter's default voice is frozen in configuration; override only through its supported speech contract.
      Object.assign(snapshot, { speech: { spokenText: text, voice: { voiceId }, emotion: "neutral", speed: 1 } });
    }
    try {
      await this.deps.authorizeOperation(request.run, kind, request.call.clientRequestKey);
      if (request.signal?.aborted) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送媒体请求。");
    } catch (error) {
      throw new FilmNotSentError(error instanceof PersistenceError ? error.code : "FILM_MEDIA_AUTHORIZATION_FAILED",
        error instanceof PersistenceError ? error.message : "媒体调用授权未通过，未调用供应商。");
    }
    let providerRequestId: string | undefined;
    try {
      const result = await adapter.submit({ workspaceId: this.deps.workspaceId, projectId: request.run.projectId, generationJobId: request.run.id,
        jobAttemptId: request.call.id, providerConfigurationId: configuration.id, clientRequestKey: request.call.clientRequestKey,
        inputHash: request.call.inputHash, inputSnapshot: snapshot, traceId: request.call.id, capability: configuration.capability });
      providerRequestId = result.providerRequestId;
      if (result.kind === "failed" || result.kind === "canceled") {
        if (providerRequestId) await this.record(request, kind, selection, providerRequestId, "failed");
        return { outcome: "rejected", code: result.kind === "failed" ? result.errorCode : "FILM_MEDIA_CANCELED",
          message: result.kind === "failed" ? result.errorMessage : "媒体供应商已取消请求。", retryable: false,
          ...(providerRequestId ? { providerRequestId } : {}), checkpoint: { schema: "ads.film-provider-receipt.v1", kind,
            ...(result.accounting ? { accounting: result.accounting } : {}) } };
      }
      const checkpoint: Record<string, unknown> = { schema: "ads.film-provider-receipt.v1", kind, metadata, configuration };
      if (result.kind === "succeeded") checkpoint.receiptObject = await this.saveReceipt(request, kind, result.providerRequestId, result.outputs, result.accounting);
      await this.record(request, kind, selection, result.providerRequestId, result.kind === "succeeded" ? "succeeded" : "unknown");
      return { outcome: "pending", providerRequestId: result.providerRequestId, checkpoint };
    } catch (error) {
      if (error instanceof MediaSubmissionUnknownError) return { outcome: "unknown", code: error.code, message: error.message, ...(error.providerRequestId ? { providerRequestId: error.providerRequestId } : {}) };
      // A throw after entering submit is not evidence of a rejected/unsent paid operation.
      return { outcome: "unknown", code: "FILM_MEDIA_REQUEST_UNKNOWN", message: "媒体调用回执未知，请核实原请求，不能自动重新发送。", ...(providerRequestId ? { providerRequestId } : {}) };
    }
  }
  private async record(request: FilmExecutionRequest, kind: "image" | "tts", selected: FrozenSelection, providerRequestId: string, result: "succeeded" | "failed" | "unknown") {
    if (request.run.input.policy.autoVideo && kind === "image") return; // Env-backed channel, tracked by the film call ledger.
    await this.deps.featureConfig?.recordExecution({ feature: featureOf(kind), workspaceId: this.deps.workspaceId, projectId: request.run.projectId,
      projectLabel: request.run.projectId, episodeId: null, episodeLabel: "专业制作", taskId: taskId(request.run, kind), actorId: request.run.actorId,
      vendor: selected.binding.vendor, model: selected.binding.model, configVersion: selected.binding.configVersion, credentialRef: selected.binding.credentialRef,
      vendorRequestId: providerRequestId, result, usage: { status: "unknown" }, cost: { status: "unknown" } }).catch(() => undefined);
  }
  /** The aggregate keeps only this bounded descriptor, never inline provider base64 or encrypted output. */
  private async saveReceipt(request: FilmExecutionRequest, kind: "image" | "tts", providerRequestId: string, outputs: MediaProviderOutput[], accounting?: unknown): Promise<ReceiptObject> {
    const cipher = this.deps.mediaRuntime.receiptCipher ?? fail("FILM_RECEIPT_UNAVAILABLE", "回执加密不可用。");
    const plain = Buffer.from(JSON.stringify({ outputs, ...(accounting ? { accounting } : {}) }));
    if (plain.byteLength > RECEIPT_PLAIN_MAX_BYTES) fail("FILM_RECEIPT_SIZE_INVALID", "媒体回执超过保存上限，已保留原请求编号待核实。");
    const count = Math.ceil(plain.byteLength / RECEIPT_CHUNK_BYTES), payloadSha256 = filmSha256(plain);
    await mkdir(this.deps.workDir, { recursive: true });
    const dir = await mkdtemp(join(this.deps.workDir, "film-seal-")), path = join(dir, "receipt.bin");
    try {
      const file = await open(path, "wx", 0o600);
      try {
        // Keep the established cipher's 12 MiB plaintext limit. Upload the encrypted chunks using the bounded file path.
        for (let index = 0; index < count; index++) {
          const sealed = cipher.seal({ schema: "ads.film-receipt-chunk.v1", ...scope(request.run),
            callId: request.call.id, providerRequestId, kind, index, count, payloadSha256,
            base64: plain.subarray(index * RECEIPT_CHUNK_BYTES, (index + 1) * RECEIPT_CHUNK_BYTES).toString("base64") });
          await file.writeFile(`${index ? "\n" : ""}${sealed}`);
        }
      } finally { await file.close(); }
      const hash = await filmHashFile(path, RECEIPT_OBJECT_MAX_BYTES);
      const object: ReceiptObject = { objectKey: filmObjectKey(scope(request.run), request.call.id, hash.checksumSha256, "bin"),
        ...hash, mimeType: "application/octet-stream" };
      await this.deps.objects.putFile({ key: object.objectKey, path, byteSize: object.byteSize, contentType: object.mimeType,
        checksumSha256: object.checksumSha256, ifNoneMatch: "*" });
      return object;
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  private async readReceipt(request: FilmExecutionRequest, kind: "image" | "tts", descriptor: unknown): Promise<MediaProviderOutput[]> {
    const invalid = () => fail("FILM_MEDIA_RECEIPT_INVALID", "媒体回执的来源或校验信息无效。");
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return invalid();
    const object = descriptor as ReceiptObject;
    if (Object.keys(object).sort().join(",") !== "byteSize,checksumSha256,mimeType,objectKey" || object.mimeType !== "application/octet-stream"
      || !Number.isSafeInteger(object.byteSize) || object.byteSize < 1 || object.byteSize > RECEIPT_OBJECT_MAX_BYTES
      || typeof object.checksumSha256 !== "string" || !/^[a-f0-9]{64}$/.test(object.checksumSha256)
      || object.objectKey !== filmObjectKey(scope(request.run), request.call.id, object.checksumSha256, "bin")) return invalid();
    const cipher = this.deps.mediaRuntime.receiptCipher ?? fail("FILM_RECEIPT_UNAVAILABLE", "回执解密不可用。");
    await mkdir(this.deps.workDir, { recursive: true });
    const dir = await mkdtemp(join(this.deps.workDir, "film-receipt-")), path = join(dir, "receipt.bin");
    try {
      await filmWriteStream(await this.deps.objects.get(object.objectKey), path, object.byteSize, object.checksumSha256);
      const lines = (await readFile(path, "utf8")).split("\n"), chunks: Buffer[] = [];
      if (!lines.length || lines.length > Math.ceil(RECEIPT_PLAIN_MAX_BYTES / RECEIPT_CHUNK_BYTES)) return invalid();
      let total = 0, payloadSha256: string | undefined;
      for (let index = 0; index < lines.length; index++) {
        const part = cipher.open(lines[index]!) as Record<string, unknown>;
        if (!part || part.schema !== "ads.film-receipt-chunk.v1" || part.workspaceId !== request.run.workspaceId || part.projectId !== request.run.projectId
          || part.runId !== request.run.id || part.callId !== request.call.id || part.providerRequestId !== request.call.providerRequestId || part.kind !== kind
          || part.index !== index || part.count !== lines.length || typeof part.payloadSha256 !== "string" || !/^[a-f0-9]{64}$/.test(part.payloadSha256)
          || typeof part.base64 !== "string" || part.base64.length > Math.ceil(RECEIPT_CHUNK_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(part.base64)) return invalid();
        if (payloadSha256 && part.payloadSha256 !== payloadSha256) return invalid(); payloadSha256 = part.payloadSha256;
        const chunk = Buffer.from(part.base64, "base64"); total += chunk.byteLength;
        if (chunk.toString("base64") !== part.base64 || chunk.byteLength > RECEIPT_CHUNK_BYTES || total > RECEIPT_PLAIN_MAX_BYTES
          || (index < lines.length - 1 && chunk.byteLength !== RECEIPT_CHUNK_BYTES)) return invalid(); chunks.push(chunk);
      }
      const plain = Buffer.concat(chunks); if (filmSha256(plain) !== payloadSha256) return invalid();
      const receipt = JSON.parse(plain.toString("utf8")) as { outputs?: MediaProviderOutput[] };
      if (!receipt || !Array.isArray(receipt.outputs)) return invalid(); return receipt.outputs;
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  async poll(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    if (request.run.input.policy.autoVideo && request.operation.kind === "video") {
      if (!this.deps.autoVideo) return { outcome: "unknown", code: "FILM_VIDEO_DISABLED", message: "原视频查询暂不可用。" };
      return this.deps.autoVideo.poll(request);
    }
    if (request.run.input.policy.autoVideo && request.operation.kind === "tts") {
      if (!this.deps.autoSpeech) return { outcome: "unknown", code: "FILM_TTS_DISABLED", message: "原配音查询暂不可用。" };
      return this.deps.autoSpeech.poll(request);
    }
    const checkpoint = request.call.checkpoint;
    if (!checkpoint || checkpoint.schema !== "ads.film-provider-receipt.v1" || !["image", "tts"].includes(String(checkpoint.kind)) || !request.call.providerRequestId) return reject("FILM_MEDIA_RECEIPT_INVALID", "媒体回执缺少可恢复的原请求。");
    const kind = checkpoint.kind as "image" | "tts", { runtime, selection } = await this.locked(request.run, kind, false, true);
    const adapter = await runtime.adapterFor(selection.configuration, "query");
    let outputs: MediaProviderOutput[];
    if (checkpoint.receiptObject) {
      outputs = await this.readReceipt(request, kind, checkpoint.receiptObject);
    } else {
      const result = await adapter.inspect(request.call.providerRequestId);
      if (result.state === "ACTIVE") return { outcome: "pending", providerRequestId: request.call.providerRequestId, checkpoint };
      if (result.state === "UNKNOWN") return { outcome: "unknown", code: "FILM_MEDIA_REQUEST_UNKNOWN", message: "供应商尚未确认原请求结果。", providerRequestId: request.call.providerRequestId };
      if (result.state === "FAILED" || result.state === "CANCELED") {
        await this.record(request, kind, selection, request.call.providerRequestId, "failed");
        return { outcome: "rejected", code: result.state === "FAILED" ? result.errorCode : "FILM_MEDIA_CANCELED",
          message: result.state === "FAILED" ? result.errorMessage : "原请求已取消。", providerRequestId: request.call.providerRequestId,
          checkpoint: { schema: "ads.film-provider-receipt.v1", kind, ...(result.accounting ? { accounting: result.accounting } : {}) } };
      }
      if (result.state !== "SUCCEEDED") return reject("FILM_MEDIA_RECEIPT_INVALID", "媒体回执状态无效。");
      const receiptObject = await this.saveReceipt(request, kind, request.call.providerRequestId, result.outputs, result.accounting);
      await this.record(request, kind, selection, request.call.providerRequestId, "succeeded");
      return { outcome: "pending", providerRequestId: request.call.providerRequestId, checkpoint: { ...checkpoint, receiptObject } };
    }
    const output = outputs[0];
    if (outputs.length !== 1 || !output || output.kind !== (kind === "image" ? "IMAGE" : "AUDIO")) return reject("FILM_MEDIA_OUTPUT_INVALID", "媒体结果格式不符合当前步骤。");
    const metadata = checkpoint.metadata as Record<string, unknown>;
    let artifactScope: FilmScope = { episodeNos: metadata.episodeNo ? [Number(metadata.episodeNo)] : [], sceneIds: metadata.sceneId ? [String(metadata.sceneId)] : [], shotIds: metadata.shotId ? [String(metadata.shotId)] : [] };
    if (kind === "image" && !metadata.shotId) {
      if (typeof metadata.assetId !== "string") fail("FILM_MEDIA_RECEIPT_INVALID", "资产图片回执缺少原资产身份。");
      artifactScope = this.assetImageScope(request, metadata.assetId, true);
      if (metadata.artifactScope && filmHash(filmScopeSchema.parse(metadata.artifactScope)) !== filmHash(artifactScope))
        fail("FILM_MEDIA_RECEIPT_INVALID", "资产图片回执范围与原资产定义不一致。");
    }
    const bytes = await (this.deps.downloadOutput ?? filmDownloadOutput)(output, adapter), measured = await filmMaterialize(bytes, output.kind as "IMAGE" | "AUDIO", this.deps);
    if (kind === "image" && metadata.shotId && !filmFrameMatchesAspectRatio(measured, request.run.input.settings.aspectRatio))
      return { ...reject("FILM_FRAME_ASPECT_RATIO_INVALID", "实际首帧画幅与创作设置不一致，未采用该图片；请上传符合画幅的原图。"),
        providerRequestId: request.call.providerRequestId, checkpoint };
    const checksumSha256 = filmSha256(measured.bytes), object: FilmMediaObject = { objectKey: filmObjectKey(scope(request.run), request.call.id, checksumSha256, kind === "image" ? "png" : "wav"),
      checksumSha256, byteSize: measured.bytes.byteLength, mimeType: measured.mimeType, ...(measured.width ? { width: measured.width, height: measured.height } : {}),
      ...(measured.durationMs ? { durationMs: measured.durationMs } : {}) };
    await this.deps.objects.put({ key: object.objectKey, bytes: measured.bytes, contentType: object.mimeType, checksumSha256, ifNoneMatch: "*" });
    const content = kind === "image" ? { ...(metadata.shotId ? { shotId: metadata.shotId } : { assetId: metadata.assetId }), object }
      : { lineId: metadata.lineId, shotId: metadata.shotId, characterId: metadata.characterId, text: metadata.text, object, durationMs: measured.durationMs };
    const artifact: FilmArtifactDraft = { key: String(metadata.key), kind: kind === "tts" ? "speech" : metadata.shotId ? "frame" : "asset_image", content,
      dependencies: request.operation.dependencies ?? [], scope: artifactScope,
      validation: { status: "passed", checks: [{ code: "REAL_BYTES_DECODE_HASH_STORAGE", passed: true, message: "已实际解码媒体、测量并按 SHA-256 保存原调用结果。" }] } };
    return { outcome: "answered", artifacts: [artifact], completeStage: false, providerRequestId: request.call.providerRequestId,
      checkpoint: { schema: "ads.film-provider-receipt.v1", kind, object, providerRequestId: request.call.providerRequestId } };
  }
  async compose(request: FilmExecutionRequest, episodeNo: number): Promise<FilmExecutionResult> {
    const artifacts = filmCurrentArtifacts(request.run), shots = filmAllShots(request.run).filter(s => s.shot.episodeNo === episodeNo).sort((a, b) => a.shot.shotNo - b.shot.shotNo);
    if (!shots.length) return reject("FILM_COMPOSE_SHOTS_REQUIRED", "当前集没有已采用的镜头。");
    await this.toolsReady(); await mkdir(this.deps.workDir, { recursive: true });
    const dir = await mkdtemp(join(this.deps.workDir, "film-compose-"));
    try {
      const files = new Map<string, string>(), dependencies = new Map<string, FilmArtifact>();
      const download = async (artifact: FilmArtifact): Promise<string> => {
        dependencies.set(artifact.id, artifact); const object = objectOf(artifact), existing = files.get(object.objectKey); if (existing) return existing;
        const ext = object.mimeType === "audio/wav" ? "wav" : object.mimeType === "video/webm" ? "webm" : "mp4", file = `input-${files.size}.${ext}`;
        await filmReadObjectFile(this.deps.objects, scope(request.run), object, join(dir, file)); files.set(object.objectKey, file); return file;
      };
      const auto = request.run.input.policy.autoVideo === true;
      const planShots: Record<string, unknown>[] = [];
      for (const { shot, artifact: planning } of shots) {
        dependencies.set(planning.id, planning);
        const video = artifacts.find(a => a.kind === (auto ? "generated_video" : "external_video") && Array.isArray(a.content.shots)
          && a.content.shots.some((s: { shotId?: string; shotRevisionId?: string }) => s.shotId === shot.shotId && s.shotRevisionId === planning.id));
        if (!video) return reject("FILM_COMPOSE_VIDEO_MISSING", "镜头视频缺失或版本已变化。");
        const segment = (video.content.shots as Array<{ shotId: string; startMs: number; endMs: number }>).find(s => s.shotId === shot.shotId)!;
        const speech: Record<string, unknown>[] = [];
        if (request.run.input.policy.audioPolicy === "replace-dialogue") for (const line of shot.dialogue) {
          const a = filmFindArtifact(request.run, `speech:${line.lineId}`);
          if (!a || a.content.text !== line.text || a.content.shotId !== shot.shotId) return reject("FILM_COMPOSE_SPEECH_MISSING", "配音缺失或台词版本已变化。");
          speech.push({ file: await download(a), lineId: line.lineId, text: line.text, durationMs: a.content.durationMs });
        }
        planShots.push({ shotId: shot.shotId, videoFile: await download(video), startMs: segment.startMs, endMs: segment.endMs, speech,
          ...(auto ? { soundHint: shot.environment + " " + shot.action, expectedLineIds: shot.dialogue.map(line => line.lineId) } : {}) });
      }
      await writeFile(join(dir, "plan.json"), JSON.stringify({ aspectRatio: request.run.input.settings.aspectRatio, audioPolicy: request.run.input.policy.audioPolicy, shots: planShots, ...(auto ? { autoSoundtrack: true } : {}) }), { flag: "wx", mode: 0o600 });
      const path = join(dir, "delivery.mp4"), root = this.deps.mediaWorkerRoot ?? resolve(__dirname, "../../../../services/media-worker/src");
      let result: { stdout: string };
      try { result = await execute(this.deps.pythonBin ?? "python3", ["-m", "media_worker.film_compose", "--input-dir", dir, "--output", path],
        { env: { PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", PYTHONPATH: root }, signal: request.signal,
          timeout: 15 * 60000, maxBuffer: 2 * 1024 * 1024 }); }
      catch (error) {
        const stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout) : "";
        let code = "FILM_COMPOSE_FAILED"; try { const parsed = JSON.parse(stdout); if (typeof parsed.code === "string" && /^FILM_[A-Z_]+$/.test(parsed.code)) code = parsed.code; } catch { /* Fixed public error; no paths or process output. */ }
        return reject(code, code === "FILM_DIALOGUE_TOO_LONG" ? "实际配音超过镜头时长，请调整台词或回传更长视频；未截断对白。" : "本地合成或媒体质检未完成。");
      }
      const measurement = JSON.parse(result.stdout) as Record<string, unknown>;
      if (measurement.ok !== true || measurement.decoded !== true) return reject("FILM_COMPOSE_UNVERIFIED", "合成结果尚未通过完整解码。");
      if (auto && ((measurement.quality as { status?: string } | undefined)?.status !== "PASS"
        || Math.abs(Number(measurement.durationMs) - request.run.input.settings.episodeSeconds * 1000) > 200))
        return reject("FILM_COMPOSE_QUALITY_FAILED", "成片质检或时长校验未通过，已保留各镜头和对白。");
      const hash = await filmHashFile(path);
      if (hash.checksumSha256 !== measurement.checksumSha256 || hash.byteSize !== measurement.byteSize) return reject("FILM_COMPOSE_CHECKSUM_INVALID", "合成文件校验不一致。");
      const object = filmMediaObjectSchema.parse({ ...hash, objectKey: filmObjectKey(scope(request.run), request.call.id, hash.checksumSha256, "mp4"), mimeType: "video/mp4",
        width: measurement.width, height: measurement.height, durationMs: measurement.durationMs });
      await this.deps.objects.putFile({ key: object.objectKey, path, byteSize: object.byteSize, checksumSha256: object.checksumSha256, contentType: object.mimeType, ifNoneMatch: "*" });
      const subtitleBytes = await readFile(join(dir, "subtitles.vtt")), subtitleHash = filmSha256(subtitleBytes), subtitles: FilmMediaObject = {
        objectKey: filmObjectKey(scope(request.run), request.call.id, subtitleHash, "vtt"), checksumSha256: subtitleHash, byteSize: subtitleBytes.length, mimeType: "text/vtt" };
      await this.deps.objects.put({ key: subtitles.objectKey, bytes: subtitleBytes, checksumSha256: subtitleHash, contentType: "text/vtt", ifNoneMatch: "*" });
      return { outcome: "answered", completeStage: false, artifacts: [{ key: `delivery:${episodeNo}`, kind: "delivery", content: { episodeNo, object, subtitles,
        quality: measurement.quality, audioPolicy: request.run.input.policy.audioPolicy,
        subtitlePolicy: request.run.input.policy.audioPolicy === "replace-dialogue" ? "measured-speech" : "external-only", subtitleCues: measurement.subtitles }, dependencies: [...dependencies.values()].map(ref),
        scope: { episodeNos: [episodeNo], sceneIds: [], shotIds: shots.map(s => s.shot.shotId) }, validation: { status: "passed", checks: [
          { code: "REAL_COMPOSE_DECODED", passed: true, message: "已基于真实视频和配音合成，并完整解码核对时长、画幅与摘要。" },
          { code: "NO_TRUNCATION_OR_DOUBLE_DIALOGUE", passed: true, message: "配音按实测时长排布；原声策略防止双重对白，超长对白拒绝合成。" }] } }] };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
}
export function createFilmMediaProduction(deps: FilmMediaProductionDependencies): FilmMediaPort { return new FilmMediaProduction(deps); }
