import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  FilmNotSentError, filmMediaObjectSchema, filmVideoPromptSchema,
  type FilmArtifact, type FilmBlocker, type FilmExecutionRequest, type FilmExecutionResult,
  type FilmProductionRun, type RealMediaConfiguration,
} from "@ai-drama/contracts";
import { assertFilmDependencies, filmAmountUnits, filmCallInputHash, filmHash } from "@ai-drama/domain";
import {
  MediaSubmissionUnknownError, ServerRealMediaRuntime, filmAllShots, filmDownloadVideo, filmFindArtifact,
  filmFrameMatchesAspectRatio, filmObjectKey, filmReadImage, filmReadObjectFile, filmSha256, filmValidateVideo,
  type FilmMediaTools, type FilmObjectStore, type MediaGenerationRequest, type MediaProviderAdapter,
  type RealMediaEnvironment,
} from "@ai-drama/providers";
import { filmMediaLock } from "./film-media-grants";

type Runtime = Pick<ServerRealMediaRuntime, "enabled" | "mediaEnvironment" | "configurationFor" | "adapterFor">;
export interface FilmAutoVideoDependencies extends FilmMediaTools {
  workspaceId: string;
  objects: FilmObjectStore;
  mediaRuntime: Runtime;
  authorizeOperation(run: FilmProductionRun, kind: "video", operationKey: string): Promise<void>;
  /** Server-only test seams. A creator can never select a transport or pass a URL. */
  runtimeFactory?: (environment: RealMediaEnvironment) => Runtime;
  downloadVideo?: typeof filmDownloadVideo;
}

const profile = "ads.film-i2v.v1";
const configMessage = "图生视频模型、凭据或每秒价格未就绪，请检查视频渠道。";
const sourceMessage = "镜头、首帧或视频提示词版本不一致，请重新核对该镜头。";
const scope = (run: FilmProductionRun) => ({ workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id });
function fail(code: string, message: string): never { throw new FilmNotSentError(code, message); }
type Selection = { configuration: RealMediaConfiguration; identity: string };

function price(configuration: RealMediaConfiguration, seconds: number) {
  const ceiling = configuration.maximumOperationAmount;
  const cost = filmAmountUnits(configuration.unitPrice) * BigInt(seconds);
  if (!ceiling || cost <= 0n || cost > filmAmountUnits(ceiling))
    fail("FILM_VIDEO_BUDGET_EXCEEDED", "视频价格无效或超过单次费用上限，请检查镜头时长和价格配置。");
  return { maximumAmount: String(cost / 100000000n) + "." + String(cost % 100000000n).padStart(8, "0"), currency: configuration.currency };
}

function identity(environment: RealMediaEnvironment, version: string, workspaceId: string): string {
  const key = version === (environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1")
    ? environment.DASHSCOPE_MEDIA_API_KEY
    : version === environment.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION ? environment.DASHSCOPE_MEDIA_PREVIOUS_API_KEY : null;
  if (!key) return fail("FILM_VIDEO_KEY_UNAVAILABLE", configMessage);
  // A changed key under the same version label must not receive old task IDs.
  return createHmac("sha256", key).update(profile + ":" + workspaceId + ":" + version).digest("hex");
}

function verifyProfile(config: RealMediaConfiguration | null): asserts config is RealMediaConfiguration {
  if (!config?.enabled || !config.queryAllowed || config.providerKey !== "dashscope-media" || config.model !== "wan2.6-i2v-flash"
    || config.capability !== "video.generate" || config.unitType !== "second" || config.currency !== "CNY" || config.region !== "beijing"
    || !config.priceVersion || config.credentialRef !== "env:dashscope-media")
    fail("FILM_VIDEO_CONFIG_REQUIRED", configMessage);
  price(config, 2);
}

function source(run: FilmProductionRun, shotId: unknown) {
  const item = filmAllShots(run).find(row => row.shot.shotId === shotId);
  const frame = filmFindArtifact(run, "frame:" + shotId);
  const words = filmFindArtifact(run, "video_prompt:" + shotId);
  if (!item || !frame || !words || frame.kind !== "frame" || words.kind !== "video_prompt" || frame.content.shotId !== shotId)
    return fail("FILM_VIDEO_SOURCE_MISSING", sourceMessage);
  const { shot, artifact } = item;
  const image = filmMediaObjectSchema.parse(frame.content.object);
  const prompt = filmVideoPromptSchema.parse(words.content);
  if (prompt.shotId !== shot.shotId || prompt.frameArtifactId !== frame.id || prompt.frameSha256 !== image.checksumSha256
    || prompt.planningArtifactId !== artifact.id || prompt.aspectRatio !== run.input.settings.aspectRatio
    || prompt.durationMs !== shot.durationMs || prompt.audioPolicy !== run.input.policy.audioPolicy
    || !filmFrameMatchesAspectRatio(image, prompt.aspectRatio) || prompt.conflicts.length)
    fail("FILM_VIDEO_SOURCE_INVALID", sourceMessage);
  if (!prompt.text.trim() || prompt.text.length > 800)
    fail("FILM_VIDEO_PROMPT_LIMIT", "视频提示词不能为空或超过 800 个字符单位，请调整后再生成。");
  if (image.byteSize > 10 * 1024 * 1024 || !["image/png", "image/jpeg"].includes(image.mimeType))
    fail("FILM_VIDEO_FRAME_LIMIT", "首帧须为不超过 10 MiB 的 PNG 或 JPEG 图片。");
  const seconds = Math.max(2, Math.ceil(shot.durationMs / 1000));
  if (seconds > 15) fail("FILM_VIDEO_DURATION_LIMIT", "单镜头不能超过 15 秒，请先拆分镜头。");
  let spokenMs = 0;
  for (const line of shot.dialogue) {
    const voice = filmFindArtifact(run, "speech:" + line.lineId);
    if (voice?.kind !== "speech" || voice.content.shotId !== shotId || voice.content.text !== line.text
      || voice.content.characterId !== line.characterId || voice.content.lineId !== line.lineId)
      return fail("FILM_VIDEO_SPEECH_MISSING", "请先完成当前镜头的对白配音。");
    const audio = filmMediaObjectSchema.parse(voice.content.object);
    if (audio.mimeType !== "audio/wav" || !audio.durationMs || voice.content.durationMs !== audio.durationMs)
      return fail("FILM_VIDEO_SPEECH_MISSING", "对白时长尚未验证。");
    spokenMs += audio.durationMs;
  }
  if (spokenMs > shot.durationMs) fail("FILM_DIALOGUE_TOO_LONG", "录音超过当前镜头时长，请先调整配音。");
  return { shot, artifact, frame, words, image, prompt, seconds };
}

/** One frozen task per shot. Only submit() can issue a billable request. */
export class FilmAutoVideo {
  constructor(private readonly deps: FilmAutoVideoDependencies) {}

  private async active(): Promise<Selection> {
    const runtime = this.deps.mediaRuntime;
    if (!runtime.enabled) return fail("FILM_VIDEO_DISABLED", "图生视频渠道已关闭。");
    const configuration = await runtime.configurationFor("video.generate");
    verifyProfile(configuration);
    return { configuration, identity: identity(runtime.mediaEnvironment(), configuration.credentialVersion, this.deps.workspaceId) };
  }

  async ready(): Promise<{ ready: boolean; blockers: FilmBlocker[] }> {
    try { await this.active(); return { ready: true, blockers: [] }; }
    catch { return { ready: false, blockers: [{ code: "FILM_VIDEO_CONFIG_REQUIRED", message: configMessage }] }; }
  }

  private policy(run: FilmProductionRun) {
    if (run.workspaceId !== this.deps.workspaceId || run.input.policy.autoVideo !== true || run.input.settings.aspectRatio !== "9:16"
      || run.input.policy.audioPolicy !== "replace-dialogue" || run.input.policy.currency !== "CNY")
      fail("FILM_VIDEO_MODE_INVALID", "本次任务没有启用竖屏自动视频和独立配音。");
  }

  async freeze(run: FilmProductionRun) {
    this.policy(run);
    return this.active();
  }

  private locked(run: FilmProductionRun) {
    this.policy(run);
    const config = filmFindArtifact(run, "configuration");
    const selection = filmMediaLock<Selection>(run, config, "video");
    if (!config || config.kind !== "configuration" || !selection || filmHash(config.content) !== config.contentHash)
      return fail("FILM_VIDEO_LOCK_REQUIRED", "图生视频的原始配置不可用。");
    verifyProfile(selection.configuration);
    return { config, selection };
  }

  async quote(run: FilmProductionRun, metadata: Record<string, unknown>) {
    const { selection } = this.locked(run);
    const { seconds } = source(run, metadata.shotId);
    return price(selection.configuration, seconds);
  }

  private bound(request: FilmExecutionRequest) {
    const { run, operation, call } = request;
    const { config, selection } = this.locked(run);
    const inputs = source(run, operation.metadata?.shotId);
    const refs = operation.dependencies ?? [];
    assertFilmDependencies(run, refs);
    const required: FilmArtifact[] = [config, inputs.frame, inputs.words, inputs.artifact];
    if (operation.metadata?.mediaGrantHash !== run.mediaGrants?.find(g => g.media.video)?.hash
      || call.runId !== run.id || request.stage !== "postprocess" || call.stage !== request.stage || operation.kind !== "video" || call.kind !== "video"
      || operation.operationKey !== "video:" + inputs.shot.shotId || call.operationKey !== operation.operationKey
      || filmHash(call.operation) !== filmHash(operation) || required.some(a => !refs.some(r => r.artifactId === a.id)))
      fail("FILM_VIDEO_SOURCE_INVALID", sourceMessage);
    const quote = price(selection.configuration, inputs.seconds);
    if (!call.maximumAmount || !operation.maximumAmount || filmAmountUnits(call.maximumAmount) !== filmAmountUnits(quote.maximumAmount)
      || call.currency !== quote.currency || filmAmountUnits(operation.maximumAmount) !== filmAmountUnits(quote.maximumAmount)
      || operation.currency !== quote.currency) fail("FILM_VIDEO_QUOTE_MISMATCH", "锁定的镜头费用与本次请求不一致。");
    return { selection, ...inputs };
  }

  private async prepare(request: FilmExecutionRequest): Promise<{ adapter: MediaProviderAdapter; input: MediaGenerationRequest }> {
    const { run, call } = request;
    const { selection, seconds, frame, image, shot, artifact, prompt } = this.bound(request);
    if (call.state !== "submitted" || call.providerRequestId || call.checkpoint || call.generation !== run.generation
      || call.inputHash !== filmCallInputHash(run, request.stage, request.operation) || request.signal?.aborted)
      fail("FILM_VIDEO_SUBMISSION_INVALID", "任务已停止或当前请求不允许再次提交。");
    const loaded = await filmReadImage(this.deps.objects, scope(run), image);
    if (loaded.mimeType === "image/webp") return fail("FILM_VIDEO_FRAME_LIMIT", "请使用 PNG 或 JPEG 首帧。");
    if (filmHash(await this.active()) !== filmHash(selection))
      fail("FILM_VIDEO_CONFIGURATION_CHANGED", "视频配置或价格已变化，已停止发送。");
    // The generic runtime locks the duration inside its version. Create a shot-local
    // runtime rather than mutating the shared profile or editing an already quoted one.
    const env = { ...this.deps.mediaRuntime.mediaEnvironment(), DASHSCOPE_MEDIA_VIDEO_SECONDS: String(seconds) };
    const runtime = this.deps.runtimeFactory?.(env) ?? new ServerRealMediaRuntime(this.deps.workspaceId, env, this.deps.mediaRuntime.enabled);
    const configuration = await runtime.configurationFor("video.generate");
    verifyProfile(configuration);
    const original = selection.configuration;
    if (configuration.parameters.duration !== seconds || filmHash({ ...configuration, parameters: original.parameters, version: original.version }) !== filmHash(original)
      || identity(env, configuration.credentialVersion, run.workspaceId) !== selection.identity)
      fail("FILM_VIDEO_CONFIGURATION_CHANGED", "视频配置与原始锁定版本不符。");
    const adapter = await runtime.adapterFor(configuration, "submit");
    const input: MediaGenerationRequest = {
      workspaceId: run.workspaceId, projectId: run.projectId, generationJobId: run.id, jobAttemptId: call.id,
      providerConfigurationId: configuration.id, clientRequestKey: call.clientRequestKey, inputHash: call.inputHash,
      traceId: call.id, capability: "video.generate", shotRevisionId: artifact.id,
      resolvedSourceImage: { bytes: Buffer.from(loaded.base64, "base64"), mimeType: loaded.mimeType, checksumSha256: image.checksumSha256 },
      inputSnapshot: { schema: "real-media.v1", capability: "video.generate", configuration, shotRevisionId: artifact.id,
        sourceImage: { assetId: frame.id, checksumSha256: image.checksumSha256 }, sourceText: prompt.text, sourceHash: filmSha256(prompt.text),
        filmProduction: { runId: run.id, callId: call.id, generation: call.generation, shotId: shot.shotId } },
    };
    await this.deps.authorizeOperation(run, "video", call.clientRequestKey);
    if (request.signal?.aborted) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送视频请求。");
    return { adapter, input };
  }

  async submit(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    let prepared: Awaited<ReturnType<FilmAutoVideo["prepare"]>>;
    try { prepared = await this.prepare(request); }
    catch (error) {
      if (error instanceof FilmNotSentError) throw error;
      throw new FilmNotSentError("FILM_VIDEO_PREFLIGHT_FAILED", "视频首帧、来源或授权校验失败，未发出请求。");
    }
    try {
      const result = await prepared.adapter.submit(prepared.input);
      if (result.kind === "failed" || result.kind === "canceled") return { outcome: "rejected", code: "FILM_VIDEO_REJECTED",
        message: "视频渠道未受理当前镜头。", retryable: false, providerRequestId: result.providerRequestId };
      return this.pending(request, result.providerRequestId);
    } catch (error) {
      if (error instanceof MediaSubmissionUnknownError && error.providerRequestId) return this.pending(request, error.providerRequestId);
      return { outcome: "unknown", code: "FILM_VIDEO_RECEIPT_UNKNOWN", message: "无法确认视频任务是否受理，请核实原请求，不能自动重发。" };
    }
  }

  private pending(request: FilmExecutionRequest, providerRequestId: string) {
    return { outcome: "pending" as const, providerRequestId, checkpoint: { schema: profile, kind: "video",
      providerRequestId, callId: request.call.id, inputHash: request.call.inputHash, generation: request.call.generation } };
  }

  async poll(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { call, run } = request;
    const providerRequestId = call.providerRequestId;
    const unknown: FilmExecutionResult = { outcome: "unknown", code: "FILM_VIDEO_UNCONFIRMED",
      message: "视频回执或文件暂时无法核验，请恢复原任务查询，不要重复生成。", ...(providerRequestId ? { providerRequestId } : {}) };
    if (!providerRequestId || call.state !== "pending" || filmHash(call.checkpoint) !== filmHash(this.pending(request, providerRequestId).checkpoint)) return unknown;
    try {
      const { selection, seconds, shot, artifact, frame, words } = this.bound(request);
      const { configuration } = selection;
      const runtime = this.deps.mediaRuntime;
      if (identity(runtime.mediaEnvironment(), configuration.credentialVersion, run.workspaceId) !== selection.identity) return unknown;
      const adapter = await runtime.adapterFor(configuration, "query");
      const result = await adapter.inspect(providerRequestId);
      if (result.state === "ACTIVE") return this.pending(request, providerRequestId);
      if (result.state === "FAILED" || result.state === "CANCELED") return { outcome: "rejected", providerRequestId,
        code: "FILM_VIDEO_REMOTE_FAILED", message: "原视频任务失败或已取消。", retryable: false };
      if (result.state !== "SUCCEEDED" || result.outputs.length !== 1 || result.outputs[0].kind !== "VIDEO") return unknown;
      // Keep only the original task ID. Signed URLs expire and must never be saved in public run data.
      await mkdir(this.deps.workDir, { recursive: true });
      const dir = await mkdtemp(join(this.deps.workDir, "film-video-"));
      try {
        const path = join(dir, "clip.mp4");
        await (this.deps.downloadVideo ?? filmDownloadVideo)(result.outputs[0], adapter, path, request.signal);
        const file = await open(path, "r");
        try {
          const header = Buffer.alloc(12);
          if ((await file.read(header)).bytesRead !== header.length || header.toString("ascii", 4, 8) !== "ftyp") return unknown;
        } finally { await file.close(); }
        const probe = await filmValidateVideo(path, this.deps, { contentType: "video/mp4", aspectRatio: "9:16", durationMs: seconds * 1000 });
        if (probe.hasAudio || probe.width !== 720 || probe.height !== 1280 || probe.videoCodec !== "h264") return unknown;
        const object = filmMediaObjectSchema.parse({ objectKey: filmObjectKey(scope(run), call.id, probe.checksumSha256, "mp4"),
          checksumSha256: probe.checksumSha256, byteSize: probe.byteSize, mimeType: "video/mp4",
          width: probe.width, height: probe.height, durationMs: probe.durationMs });
        const stored = await this.deps.objects.putFile({ key: object.objectKey, path, checksumSha256: object.checksumSha256,
          byteSize: object.byteSize, contentType: object.mimeType, ifNoneMatch: "*" });
        if (stored === "exists") await filmReadObjectFile(this.deps.objects, scope(run), object, join(dir, "existing.mp4"));
        const shots = [{ shotId: shot.shotId, shotRevisionId: artifact.id, startMs: 0, endMs: shot.durationMs }];
        return { outcome: "answered", providerRequestId, completeStage: false,
          checkpoint: { schema: profile, kind: "video", providerRequestId, object, billableSeconds: seconds, responseHash: result.responseHash },
          artifacts: [{ kind: "generated_video", key: "generated_video:" + shot.shotId, dependencies: request.operation.dependencies,
            content: { shotId: shot.shotId, shots, object, frameArtifactId: frame.id, promptArtifactId: words.id, probe },
            scope: { episodeNos: [shot.episodeNo], sceneIds: [shot.sceneId], shotIds: [shot.shotId] },
            validation: { status: "passed", checks: [{ code: "FILM_VIDEO_VERIFIED", passed: true,
              message: "已核对首帧、提示词、原请求、逐帧覆盖和文件摘要。" }] } }] };
      } finally { await rm(dir, { recursive: true, force: true }); }
    } catch { return unknown; }
  }
}
