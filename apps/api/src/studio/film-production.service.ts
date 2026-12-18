import { randomUUID } from "node:crypto";
import {
  FILM_PRODUCTION_SCHEMA, FILM_SKILL_VERSION, FILM_STAGES, FILM_STAGE_LABELS, FILM_ENTRY_MODES, FILM_SUPPORTED_ASPECT_RATIOS, FilmNotSentError,
  filmProductionStartSchema, filmBudgetSchema, filmRunActionSchema, filmReworkSchema, filmAcceptArtifactSchema, filmReviseArtifactSchema, filmVideoPromptSchema,
  filmMediaObjectSchema, filmPauseBefore, filmResumeSchema,
  type FilmArtifact, type FilmArtifactDraft, type FilmArtifactRef, type FilmExecutionContext, type FilmExecutionRequest, type FilmExecutionResult,
  type FilmProductionExecutor, type FilmProductionOptions, type FilmProductionRun, type FilmProductionStart,
} from "@ai-drama/contracts";
import {
  DomainError, filmAmountUnits, assertFilmDependencies, filmAdoptArtifact, filmCallInputHash, filmClone, filmCompleteStage, filmCurrentArtifacts,
  filmHash, filmInheritArtifacts, filmInputHash, filmIsPaid, filmLockConfiguration, filmMakeArtifact, filmNewCall, filmRecoverExpired, filmScopeWithin, newFilmRun,
} from "@ai-drama/domain";
import { PersistenceError, storeActorId, storeOwnerAccountFilter, type FilmProductionLimits, type FilmProductionStore, type FilmRunScope } from "@ai-drama/database";
import { assertFilmMediaStage, assertFilmObject, filmAllShots } from "@ai-drama/providers";
import { assertFilmRunProfile, filmGrantHash, filmStageProfile, type DeferredVersions } from "./film-media-grants";
import type { StudioContext } from "./studio.service";

export interface FilmProductionDependencies {
  workspaceId: string; store: FilmProductionStore; executor: FilmProductionExecutor;
  enabled: boolean | (() => boolean);
  autoVideo?: FilmProductionOptions["autoVideo"];
  deferredVersions?: DeferredVersions;
  preflightMembership?: () => Promise<void>;
  settleOperation?: (key: string, outcome: "sent" | "unknown" | "unsent") => Promise<void>;
  /** Membership/operation authorization is checked before creating a new run; replay does not spend again. */
  authorizeStart?: (projectId: string, input: FilmProductionStart, context: StudioContext) => Promise<void>;
  clock?: () => Date; schedule?: (work: () => Promise<void>) => void; leaseMs?: number; heartbeatMs?: number;
  limits?: FilmProductionLimits;
}
const ACTIVE = new Set(["READY", "RUNNING", "POSTPROCESSING"]);
const DERIVED_KINDS = new Set(["video_package", "external_video", "generated_video", "treatment_scene", "screenplay_scene", "continuity_state", "asset_definition", "acting_scene", "shot", "speech", "delivery"]);
const AUTOMATIC_MEDIA = new Set(["generated_video", "external_video", "speech", "delivery"]);
const sameRefs = (actual: readonly FilmArtifactRef[], expected: readonly FilmArtifactRef[]) => actual.length === expected.length
  && expected.every(ref => actual.some(other => other.artifactId === ref.artifactId && other.contentHash === ref.contentHash));
/** Only a previously accepted prompt's continuity image may change outside the explicit shot scope. */
function continuityPromptProof(run: FilmProductionRun, operation: FilmExecutionRequest["operation"]) {
  const change = run.rework, shotId = operation.metadata?.shotId;
  if (change?.stage !== "cinedance" || change.targetKind === "video_prompt" || operation.kind !== "vision"
    || typeof shotId !== "string" || operation.operationKey !== `vision:${shotId}`) return null;
  const current = filmCurrentArtifacts(run), sources = (operation.dependencies ?? []).map(ref => {
    const source = current.find(a => a.id === ref.artifactId);
    return source && source.contentHash === ref.contentHash && filmHash(source.content) === ref.contentHash ? source : null;
  });
  if (sources.some(a => !a)) return null;
  const creativeSources = (sources as FilmArtifact[]).filter(a => a.kind !== "configuration");
  const prior = run.artifacts.filter(a => a.kind === "video_prompt" && a.key === `video_prompt:${shotId}`
    && a.stage === "cinedance" && a.adoption && a.stale && !a.current).at(-1);
  const parsed = filmVideoPromptSchema.safeParse(prior?.content);
  if (!prior || !parsed.success || filmHash(prior.content) !== prior.contentHash || prior.dependencies.length !== 5 || creativeSources.length !== 5) return null;
  const value = parsed.data;
  const roles = [
    [value.frameArtifactId, ["frame"]], [value.scriptArtifactId, ["screenplay", "screenplay_scene"]],
    [value.planningArtifactId, ["shot_plan", "shot"]], [value.actingArtifactId, ["acting", "acting_scene"]],
  ] as const;
  const own = roles.map(([id, kinds]) => creativeSources.find(a => a.id === id && (kinds as readonly string[]).includes(a.kind)));
  if (own.some(a => !a) || new Set(own.map(a => a!.id)).size !== 4) return null;
  const frame = own[0]!, scope = frame.scope;
  if (value.shotId !== shotId || frame.key !== `frame:${shotId}` || frame.content.shotId !== shotId
    || scope.episodeNos.length !== 1 || scope.sceneIds.length !== 1 || scope.shotIds.length !== 1 || scope.shotIds[0] !== shotId
    || filmHash(scope) !== filmHash(prior.scope) || filmScopeWithin(scope, change.scope)
    || (frame.content.object as Record<string, unknown> | undefined)?.checksumSha256 !== value.frameSha256) return null;
  const ownRefs = own.map(a => ({ artifactId: a!.id, contentHash: a!.contentHash }));
  if (!sameRefs(prior.dependencies.filter(ref => own.some(a => a!.id === ref.artifactId)), ownRefs)) return null;
  const oldReference = prior.dependencies.find(ref => !own.some(a => a!.id === ref.artifactId))!;
  const oldFrame = run.artifacts.find(a => a.id === oldReference.artifactId && a.contentHash === oldReference.contentHash
    && filmHash(a.content) === oldReference.contentHash);
  const replacement = creativeSources.find(a => !own.some(other => other!.id === a.id));
  if (!oldFrame || !replacement || oldFrame.kind !== "frame" || replacement.kind !== "frame" || oldFrame.current
    || !oldFrame.adoption || replacement.key !== oldFrame.key || replacement.id === oldFrame.id || replacement.generation !== run.generation
    || replacement.content.shotId !== oldFrame.content.shotId || replacement.content.shotId === shotId
    || replacement.key !== `frame:${String(replacement.content.shotId)}` || replacement.scope.shotIds.length !== 1
    || replacement.scope.shotIds[0] !== replacement.content.shotId
    || filmHash(replacement.scope) !== filmHash(oldFrame.scope) || replacement.scope.episodeNos.length !== 1
    || replacement.scope.episodeNos[0] !== scope.episodeNos[0] || replacement.scope.sceneIds.length !== 1
    || replacement.scope.sceneIds[0] !== scope.sceneIds[0] || !filmScopeWithin(replacement.scope, change.scope)) return null;
  return { prior: value, sourcePrompt: { artifactId: prior.id, contentHash: prior.contentHash }, scope,
    dependencies: creativeSources.map(a => ({ artifactId: a.id, contentHash: a.contentHash })) };
}
function isDerivedArtifact(run: FilmProductionRun, stage: FilmExecutionContext["stage"], draft: FilmArtifactDraft, request: FilmExecutionRequest): boolean {
  if (!run.rework) return false;
  if (stage !== run.rework.stage || DERIVED_KINDS.has(draft.kind)) return true;
  if (stage !== "cinedance" || draft.kind !== "video_prompt" || draft.source && draft.source !== "generated") return false;
  const proof = continuityPromptProof(run, request.operation), parsed = filmVideoPromptSchema.safeParse(draft.content);
  if (!proof || !parsed.success || draft.key !== `video_prompt:${parsed.data.shotId}` || filmHash(draft.scope) !== filmHash(proof.scope)
    || !sameRefs(draft.dependencies ?? [], proof.dependencies)) return false;
  const provenance = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value)
    .filter(([key]) => !["observedImage", "continuityEvidence", "conflicts", "text"].includes(key)));
  return filmHash(provenance(parsed.data)) === filmHash(provenance(proof.prior));
}
function retireCompletedRework(run: FilmProductionRun): void {
  if (run.rework && run.currentStage === null && ["WAITING_EXTERNAL_VIDEO", "PREVIEW_READY"].includes(run.state)
    && !run.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state))) run.rework = null;
}
function externalVideoReplacementLocked(run: FilmProductionRun, artifact: Pick<FilmArtifactDraft, "kind" | "key">): boolean {
  return artifact.kind === "generated_video" || (run.input.policy.autoVideo && artifact.kind === "external_video")
    || artifact.kind === "external_video" && (run.currentStage === "postprocess" || ["POSTPROCESSING", "PREVIEW_READY"].includes(run.state))
    && filmCurrentArtifacts(run).some(a => a.kind === "external_video" && a.key === artifact.key);
}
function canRecompose(run: FilmProductionRun, episodeNo: number) {
  const keys = new Set(filmCurrentArtifacts(run).map(a => a.key));
  const shots = filmAllShots(run);
  return shots.some(s => s.shot.episodeNo === episodeNo)
    && shots.every(({ shot }) => keys.has("generated_video:" + shot.shotId) && shot.dialogue.every(l => keys.has("speech:" + l.lineId)))
    && Array.from({ length: run.input.settings.episodeCount }, (_, i) => i + 1).every(i => i === episodeNo || keys.has("delivery:" + i));
}
/** Restore by reference, preserving the old approval and recording. The transaction must never enqueue new supplier work. */
function restoreSpeech(run: FilmProductionRun, history: FilmArtifact, expected: string | null, hash: string, enabled: boolean, now: string) {
  if (run.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state)))
    fail("FILM_REQUEST_UNSETTLED", "请先核实尚未完成的请求，再切换配音。");
  if (run.state !== "PREVIEW_READY" && !(run.currentStage === "postprocess" && ["PAUSED", "NEEDS_ATTENTION"].includes(run.state)))
    fail("FILM_SPEECH_SWITCH_LOCKED", "请等待当前制作结束，或在后期暂停后切换配音。");
  const current = filmCurrentArtifacts(run);
  const prior = current.find(a => a.kind === "speech" && a.stage === "postprocess" && a.key === history.key);
  const shots = filmAllShots(run);
  const target = shots.find(s => s.shot.shotId === history.content.shotId);
  const line = target?.shot.dialogue.find(l => l.lineId === history.content.lineId);
  const audio = filmMediaObjectSchema.safeParse(history.content.object);
  const recorded = history.adoption
    ? history.adoption.contentHash === hash && history.adoption.dependenciesHash === filmHash(history.dependencies)
    : run.calls.some(c => c.kind === "tts" && c.state === "answered" && c.artifactIds.includes(history.id));
  if (!prior || history.stale || history.stage !== "postprocess" || history.runId !== run.id || history.source !== "generated"
    || !recorded || history.contentHash !== hash || filmHash(history.content) !== hash || !target || !line || history.key !== "speech:" + line.lineId
    || line.characterId !== history.content.characterId || line.text !== history.content.text
    || !history.dependencies.some(ref => ref.artifactId === target.artifact.id)
    || !sameRefs(history.dependencies, prior.dependencies) || filmHash(history.scope) !== filmHash(prior.scope)
    || !audio.success || audio.data.mimeType !== "audio/wav" || !audio.data.durationMs || audio.data.durationMs !== history.content.durationMs)
    fail("FILM_ARTIFACT_CHANGED", "录音或对白来源已变化，不能切换到此版本。");
  try { assertFilmObject({ workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id }, audio.data); }
  catch { fail("FILM_ARTIFACT_CHANGED", "录音的作品归属或文件摘要无效。"); }
  const spokenMs = target.shot.dialogue.reduce((sum, l) => sum + (l.lineId === line.lineId ? audio.data.durationMs!
    : Number(current.find(a => a.key === "speech:" + l.lineId)?.content.durationMs ?? 0)), 0);
  if (spokenMs > target.shot.durationMs) fail("FILM_DIALOGUE_TOO_LONG", "该版本与其他台词的总时长超过镜头，已保留当前配音。");
  run.generation++; run.rework = null;
  let candidate = history;
  if (history.adoption) {
    candidate = filmMakeArtifact(run, "postprocess", { key: history.key, kind: "speech", content: history.content,
      dependencies: history.dependencies, scope: history.scope, source: "generated", validation: history.validation }, now);
    run.artifacts.push(candidate);
  }
  filmAdoptArtifact(run, candidate.id, expected, "human_approved", hash, storeActorId(), now);
  const deliveryKey = "delivery:" + target.shot.episodeNo;
  if (current.some(a => a.id !== prior.id && (a.key === deliveryKey ? a.current : !a.current)))
    fail("FILM_SOURCE_CHANGED", "无法仅更新目标集的成片，请先核对依赖版本。");
  const localOnly = canRecompose(run, target.shot.episodeNo);
  const automatic = enabled && localOnly && run.state !== "PAUSED" && run.input.policy.autoPostprocess;
  run.currentStage = "postprocess"; run.state = automatic ? "POSTPROCESSING" : "PAUSED";
  run.blockers = automatic ? [] : [{ code: "FILM_POSTPROCESS_PAUSED", message: localOnly
    ? "配音已切换，点击继续重新合成。" : "配音已切换，仍有缺失素材。请核对剩余费用后再继续制作。" }];
  return automatic;
}
/** Run inside the adoption transaction; incomplete candidates must not undo a valid manual adoption. */
function advanceUploadedVideos(run: FilmProductionRun, enabled: boolean, requireComplete = false): boolean {
  const incomplete = (code: string, message: string): false => { if (requireComplete) fail(code, message); return false; };
  if (run.input.policy.autoVideo) return incomplete("FILM_VIDEO_REPLACEMENT_LOCKED", "自动成片使用已生成的镜头视频。");
  const artifacts = filmCurrentArtifacts(run), packages = artifacts.filter(a => a.kind === "video_package");
  if (!packages.length) return incomplete("FILM_PACKAGE_REQUIRED", "尚未生成当前制作包。");
  for (const pack of packages) {
    const units = pack.content.units;
    if (!Array.isArray(units) || !units.length) return incomplete("FILM_PACKAGE_INVALID", "制作包没有有效生成单元。");
    for (const unit of units) {
      const unitId = unit && typeof unit === "object" ? (unit as Record<string, unknown>).unitId : null;
      if (typeof unitId !== "string" || !artifacts.some(a => a.kind === "external_video" && a.content.unitId === unitId
        && a.dependencies.some(ref => ref.artifactId === pack.id && ref.contentHash === pack.contentHash))) {
        return incomplete("FILM_VIDEOS_INCOMPLETE", "尚有镜头视频未就绪。");
      }
    }
  }
  run.currentStage = "postprocess";
  if (run.state === "PAUSED") return false;
  const automatic = enabled && run.input.policy.autoPostprocess;
  run.state = automatic ? "POSTPROCESSING" : "PAUSED";
  run.blockers = automatic ? [] : [enabled
    ? { code: "FILM_POSTPROCESS_PAUSED", message: "视频已齐，点击继续开始后期。" }
    : { code: "FILM_DISABLED", message: "视频已齐；创作能力恢复后点击继续开始后期。" }];
  return automatic;
}
function fail(code: string, message: string): never { throw new PersistenceError(code, message); }
function safeError(error: unknown): { code: string; message: string } {
  return error instanceof DomainError || error instanceof PersistenceError || error instanceof FilmNotSentError
    ? { code: error.code, message: error.message }
    : { code: "FILM_EXECUTION_FAILED", message: "当前步骤未能完成，已保存已有成果。" };
}

/** Durable orchestration only. The executor owns specialist calls and each execute sends at most once. */
export class FilmProductionService {
  private readonly running = new Set<string>();
  private readonly executorId = `film-executor:${randomUUID()}`;
  constructor(private readonly deps: FilmProductionDependencies) {}
  private now(): string { return (this.deps.clock?.() ?? new Date()).toISOString(); }
  private enabled(): boolean { return typeof this.deps.enabled === "function" ? this.deps.enabled() : this.deps.enabled; }
  private scope(projectId: string, runId: string): FilmRunScope { return { workspaceId: this.deps.workspaceId, projectId, runId, limits: this.deps.limits }; }
  private lease(now: string): string { return new Date(Date.parse(now) + (this.deps.leaseMs ?? 120000)).toISOString(); }
  private schedule(projectId: string, runId: string): void {
    const task = () => this.drive(projectId, runId);
    if (this.deps.schedule) this.deps.schedule(task);
    else setImmediate(() => { void task().catch(() => undefined); });
  }
  private async ready(): Promise<void> {
    if (!await this.deps.store.storageReady()) fail("FILM_STORAGE_UNAVAILABLE", "新创作流程的数据结构尚未安装。");
  }
  async options(): Promise<FilmProductionOptions> {
    const storageReady = await this.deps.store.storageReady().catch(() => false);
    const executor: Awaited<ReturnType<FilmProductionExecutor["ready"]>> = await this.deps.executor.ready().catch(() => ({ ready: false, blockers: [{ code: "FILM_EXECUTOR_UNAVAILABLE", message: "创作能力尚未就绪。" }] }));
    const enabled = this.enabled();
    const profile = filmStageProfile(this.deps.autoVideo, this.deps.deferredVersions, executor.pauseBefore);
    const stageBlocked = !!executor.pauseBefore && (!profile || !enabled || !storageReady || !this.deps.authorizeStart || !this.deps.executor.freezeDeferred);
    return { schema: FILM_PRODUCTION_SCHEMA, enabled, storageReady, executorReady: executor.ready && !stageBlocked,
      stages: FILM_STAGES.map((key) => ({ key, label: FILM_STAGE_LABELS[key] })), entryModes: FILM_ENTRY_MODES,
      supportedAspectRatios: FILM_SUPPORTED_ASPECT_RATIOS,
      blockers: [...(!enabled ? [{ code: "FILM_DISABLED", message: "新创作流程尚未启用。" }] : []),
        ...(!storageReady ? [{ code: "FILM_STORAGE_UNAVAILABLE", message: "创作存储尚未安装。" }] : []),
        ...(!this.deps.authorizeStart ? [{ code: "FILM_AUTHORIZATION_UNAVAILABLE", message: "创作授权检查尚未接通。" }] : []), ...executor.blockers],
      skillVersion: FILM_SKILL_VERSION, videoGenerationEnabled: !!this.deps.autoVideo && enabled,
      ...(enabled && profile && !stageBlocked ? { autoVideo: profile } : {}) };
  }
  private assertProfile(input: FilmProductionStart, profile: FilmProductionOptions["autoVideo"]) {
    if (!input.policy.autoVideo) {
      if (this.deps.autoVideo) fail("FILM_PROFILE_REQUIRED", "请刷新页面并确认本次自动成片设置。");
      return;
    }
    if (!profile || profile.configVersion !== input.policy.autoConfigVersion)
      fail("FILM_PROFILE_CHANGED", "自动成片配置已变化，请刷新并重新确认。");
  }
  private assertRunProfile(run: FilmProductionRun) {
    if (run.input.policy.autoVideo) assertFilmRunProfile(run, this.deps.autoVideo, this.deps.deferredVersions);
    else this.assertProfile(run.input, this.deps.autoVideo);
  }
  async preflight(raw: unknown) {
    const parsed = filmProductionStartSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.policy.autoVideo) fail("VALIDATION_ERROR", "请核对自动成片规格和预算。");
    const options = await this.options();
    this.assertProfile(parsed.data, options.autoVideo);
    if (!options.enabled || !options.executorReady || !options.storageReady || options.blockers.length)
      fail("FILM_EXECUTOR_UNAVAILABLE", options.blockers[0]?.message ?? "自动成片尚未就绪。");
    await this.deps.preflightMembership?.();
    return { ready: true };
  }
  async budget(projectId: string, runId: string, raw: unknown) {
    const result = filmBudgetSchema.safeParse(raw);
    if (!result.success) fail("VALIDATION_ERROR", "请核对新的金额与次数上限。");
    const { expectedVersion, maximumAmount, maxCalls } = result.data;
    const run = await this.deps.store.change(this.scope(projectId, runId), expectedVersion, r => {
      if (!this.enabled() || !r.input.policy.autoVideo || !["NEEDS_ATTENTION","PAUSED"].includes(r.state)
        || r.calls.some(c => ["reserved","pending","submitted","unknown"].includes(c.state)))
        fail("FILM_BUDGET_LOCKED", "请先暂停并确认所有原请求的回执。");
      if (r.actorId !== storeActorId()) fail("FILM_BUDGET_OWNER", "仅本次任务的发起人可调整上限。");
      this.assertRunProfile(r);
      const current = r.budgetRevisions?.at(-1) ?? r.input.policy;
      const change = filmAmountUnits(maximumAmount) - filmAmountUnits(current.maximumAmount!);
      if (change < 0n || maxCalls < current.maxCalls || (change === 0n && maxCalls === current.maxCalls))
        fail("FILM_BUDGET_RANGE", "请提高至少一项上限，保留另一项额度。");
      (r.budgetRevisions ??= []).push({ maximumAmount, maxCalls, at: this.now(), actorId: storeActorId() });
    });
    return { run };
  }
  async start(projectId: string, raw: unknown, context: StudioContext): Promise<{ run: FilmProductionRun; created: boolean }> {
    await this.ready();
    if (!context.idempotencyKey || !/^[\x21-\x7e]{1,200}$/.test(context.idempotencyKey)) fail("VALIDATION_ERROR", "需要固定的请求身份。");
    const parsed = filmProductionStartSchema.safeParse(raw);
    if (!parsed.success) fail("VALIDATION_ERROR", parsed.error.issues[0]?.message ?? "创作设置无效。");
    const input = { ...parsed.data };
    if (input.entry === "idea" && !input.idea.trim() && input.policy.autoVideo) {
      const seed = filmHash({ projectId, key: context.idempotencyKey }).slice(0, 12);
      input.idea = "请原创一个完整的中文短剧故事，前五秒有悬念，结尾有反转。创意种子 " + seed + " 仅用于区分创意，禁止写入剧情或片名。";
    }
    if (input.entry === "script") input.idea = "";
    if (input.entry !== "script") delete input.authorScript;
    if (input.entry !== "continue" && input.entry !== "rework") {
      delete input.sourceRunId; input.sourceArtifacts = [];
    }
    const replay = await this.deps.store.byKey(this.deps.workspaceId, projectId, context.actorId, context.idempotencyKey);
    if (replay) {
      // Exact pre-normalization journals may replay their existing immutable run; only new runs use normalized authority.
      if (replay.inputHash !== filmInputHash(projectId, input) && replay.inputHash !== filmInputHash(projectId, parsed.data)) fail("IDEMPOTENCY_KEY_REUSED", "请求身份已用于不同设置。");
      return { run: replay, created: false };
    }
    if (!FILM_SUPPORTED_ASPECT_RATIOS.some(ratio => ratio === input.settings.aspectRatio))
      fail("VALIDATION_ERROR", "当前新创作仅支持 9:16 竖屏，请调整画幅后重新开始。已有任务保留原设置。");
    if (!this.enabled()) fail("FILM_DISABLED", "新创作流程已关闭，已有成果仍可读取。");
    if (!this.deps.authorizeStart) fail("FILM_AUTHORIZATION_UNAVAILABLE", "创作授权检查尚未接通。");
    const capabilities = await this.deps.executor.ready();
    if (!capabilities.ready || capabilities.blockers.length || (capabilities.pauseBefore && (!this.deps.executor.freezeDeferred || !input.policy.autoVideo)))
      fail("FILM_EXECUTOR_UNAVAILABLE", capabilities.blockers[0]?.message ?? "创作能力尚未就绪。");
    this.assertProfile(input, filmStageProfile(this.deps.autoVideo, this.deps.deferredVersions, capabilities.pauseBefore));
    await this.deps.authorizeStart(projectId, input, context);
    const run = newFilmRun({ workspaceId: this.deps.workspaceId, projectId, actorId: context.actorId,
      ownerAccountId: storeOwnerAccountFilter(), input, now: this.now() });
    if (capabilities.pauseBefore) run.initialPauseBefore = capabilities.pauseBefore;
    if ((input.entry === "continue" || input.entry === "rework") && input.sourceRunId) {
      const source = await this.deps.store.get(this.scope(projectId, input.sourceRunId));
      if (!source) fail("NOT_FOUND", "未找到接力来源任务。");
      filmInheritArtifacts(run, source, input.sourceArtifacts, this.now());
      if (input.entry === "rework") {
        const target = input.sourceArtifacts.map((ref) => source.artifacts.find((a) => a.id === ref.artifactId)).find((a) => a && a.stage !== "postprocess");
        if (!target || target.stage === "postprocess") fail("FILM_SCOPE_REQUIRED", "局部修改需要指定创作阶段的成果。");
        run.generation++;
        run.rework = { expectedVersion: 1, stage: target.stage, instruction: input.idea || "优化指定范围，保留范围外内容。", scope: input.scope };
        run.currentStage = target.stage; run.stages.find((s) => s.key === target.stage)!.state = "pending";
      }
    }
    if (!run.currentStage) run.state = "WAITING_EXTERNAL_VIDEO";
    const created = await this.deps.store.create(run, context.idempotencyKey, this.deps.limits);
    if (created.created && ACTIVE.has(created.run.state)) this.schedule(projectId, run.id);
    return created;
  }
  async get(projectId: string, runId: string): Promise<{ run: FilmProductionRun }> {
    await this.ready(); const run = await this.deps.store.get(this.scope(projectId, runId));
    if (!run) fail("NOT_FOUND", "未找到该创作任务。"); return { run };
  }
  async latest(projectId: string): Promise<{ run: FilmProductionRun | null }> {
    await this.ready(); return { run: await this.deps.store.latest(this.deps.workspaceId, projectId) };
  }
  private action(raw: unknown): number {
    const parsed = filmRunActionSchema.safeParse(raw); if (!parsed.success) fail("VALIDATION_ERROR", "请提供当前任务版本。"); return parsed.data.expectedVersion;
  }
  async pause(projectId: string, runId: string, body: unknown) {
    const expected = this.action(body); await this.ready();
    const run = await this.deps.store.change(this.scope(projectId, runId), expected, (r) => {
      if (r.state === "CANCELED" || r.state === "PREVIEW_READY") fail("FILM_TERMINAL", "该任务已结束。");
      r.state = "PAUSED"; r.blockers = [{ code: "FILM_USER_PAUSED", message: "任务已暂停，不再发起新调用。" }];
      // Do not discard the lease of an already submitted call; its receipt must still be saved.
    }); return { run };
  }
  async cancel(projectId: string, runId: string, body: unknown) {
    const expected = this.action(body); await this.ready();
    const run = await this.deps.store.change(this.scope(projectId, runId), expected, (r) => {
      r.state = "CANCELED"; r.canceledAt ??= this.now(); r.blockers = [];
    }, { allowInactive: true }); return { run };
  }
  /** Read and freeze only the newly confirmed stages. The optimistic write below rechecks this exact snapshot. */
  private async mediaGrant(projectId: string, runId: string, expected: number, configVersion: string) {
    const { run } = await this.get(projectId, runId);
    if (run.rowVersion !== expected) fail("VERSION_CONFLICT", "任务已更新，请重新读取后重试。");
    const stage = filmPauseBefore(run);
    if (!stage || !run.input.policy.autoVideo || run.state !== "NEEDS_ATTENTION" || run.currentStage !== "postprocess"
      || run.blockers[0]?.code !== (stage === "tts" ? "FILM_AWAITING_TTS" : "FILM_AWAITING_VIDEO"))
      fail("FILM_STAGE_LOCKED", "当前任务未等待补充媒体配置。");
    if (run.actorId !== storeActorId()) fail("FILM_BUDGET_OWNER", "仅任务发起人可以确认继续制作。");
    if (run.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state)))
      fail("FILM_REQUEST_UNSETTLED", "请先等待或核实尚未结束的请求。");
    this.assertRunProfile(run);
    const options = await this.options(), next = options.autoVideo;
    if (!options.enabled || !options.storageReady || !options.executorReady || options.blockers.length
      || !next || !this.deps.executor.freezeDeferred || next.pauseBefore === "tts" || next.pauseBefore === stage)
      fail("FILM_EXECUTOR_UNAVAILABLE", options.blockers[0]?.message ?? "下一环节仍未配置好，已有成果已保存。");
    if (next.configVersion !== configVersion) fail("FILM_PROFILE_CHANGED", "自动成片配置已变化，请刷新并重新确认。");
    const media = await this.deps.executor.freezeDeferred(run, next.pauseBefore).catch(error => {
      const issue = safeError(error);
      return fail(issue.code, issue.message);
    });
    const grant = { actorId: run.actorId, at: this.now(), configVersion, pauseBefore: next.pauseBefore, media };
    return { ...grant, hash: filmGrantHash(run, grant) };
  }
  async resume(projectId: string, runId: string, body: unknown) {
    const parsed = filmResumeSchema.safeParse(body);
    if (!parsed.success) fail("VALIDATION_ERROR", "请提供当前任务版本。");
    const { expectedVersion: expected, autoConfigVersion } = parsed.data;
    await this.ready();
    if (!this.enabled()) fail("FILM_DISABLED", "新创作流程已关闭。");
    const grant = autoConfigVersion ? await this.mediaGrant(projectId, runId, expected, autoConfigVersion) : undefined;
    const run = await this.deps.store.change(this.scope(projectId, runId), expected, (r) => {
      if (!this.enabled()) fail("FILM_DISABLED", "新创作流程已关闭。");
      if (r.state === "CANCELED" || r.state === "PREVIEW_READY") fail("FILM_TERMINAL", "该任务已结束，不能重新发送。");
      if (this.deps.autoVideo && !r.input.policy.autoVideo) fail("FILM_LEGACY_ARCHIVE", "旧版任务仅支持查询历史回执。");
      const unknown = r.calls.filter((c) => c.generation === r.generation && c.state === "unknown");
      if (unknown.some((c) => !c.providerRequestId) || (unknown.length && !this.deps.executor.poll)) fail("FILM_REQUEST_UNKNOWN", "请求结果未知，须先核实原请求，不能重新生成。");
      for (const call of unknown) call.state = "pending";
      if (r.leaseOwner && r.leaseUntil && r.leaseUntil > this.now()) fail("FILM_RUN_BUSY", "上次调用正在收取回执，请稍后继续。");
      if (r.calls.some((c) => c.generation === r.generation && c.state === "submitted")) fail("FILM_REQUEST_UNKNOWN", "原调用尚无确定回执，不能重复发送。");
      if (grant) {
        (r.mediaGrants ??= []).push(grant);
        this.assertRunProfile(r);
      } else if (r.blockers.some(b => b.code === "FILM_AWAITING_TTS" || b.code === "FILM_AWAITING_VIDEO"))
        fail("FILM_STAGE_CONFIRMATION_REQUIRED", "请刷新并确认下一环节和剩余预算后继续。");
      r.state = r.currentStage === "postprocess" ? "POSTPROCESSING" : r.currentStage ? "RUNNING" : "WAITING_EXTERNAL_VIDEO";
      r.blockers = []; r.leaseOwner = null; r.leaseUntil = null;
      // A response received while paused is resumed from its saved candidates, never regenerated.
      for (const call of r.calls.filter((c) => c.generation === r.generation && c.stage === r.currentStage && c.state === "answered" && !c.errorCode)) {
        for (const id of call.artifactIds) {
          const candidate = r.artifacts.find((a) => a.id === id);
          if (candidate?.kind === "configuration" && !candidate.adoption && !candidate.stale && call.kind === "local" && call.operationKey === "configuration") {
            filmLockConfiguration(r, candidate.id, this.now()); continue;
          }
          if (!candidate || candidate.adoption || candidate.stale || !r.input.policy.autoAccept || candidate.validation.status !== "passed") continue;
          const current = r.artifacts.find((a) => a.key === candidate.key && a.stage === candidate.stage && a.current);
          filmAdoptArtifact(r, id, current?.id ?? null, "policy_accepted");
        }
        if (call.checkpoint?._filmCompleteStage === true && call.artifactIds.every((id) => r.artifacts.some((a) => a.id === id && a.current && !a.stale))) {
          filmCompleteStage(r, call.stage); retireCompletedRework(r);
        }
      }
    });
    if (ACTIVE.has(run.state)) this.schedule(projectId, runId); return { run };
  }
  async rework(projectId: string, runId: string, raw: unknown) {
    const parsed = filmReworkSchema.safeParse(raw); if (!parsed.success) fail("VALIDATION_ERROR", "修改范围或意见无效。");
    if (!this.enabled()) fail("FILM_DISABLED", "新创作流程已关闭。");
    const request = parsed.data;
    if (request.targetKind && (request.stage !== "cinedance" || request.scope.shotIds.length !== 1)) fail("FILM_SCOPE_REQUIRED", "图片、提示词或配音重做需要指定一个镜头。");
    const run = await this.deps.store.change(this.scope(projectId, runId), request.expectedVersion, (r) => {
      if (r.state === "CANCELED") fail("FILM_TERMINAL", "已取消的任务不能继续改写。");
      if (this.deps.autoVideo && !r.input.policy.autoVideo) fail("FILM_LEGACY_ARCHIVE", "旧版任务仅支持查询历史回执。");
      if (r.calls.some((c) => ["reserved", "submitted", "pending", "unknown"].includes(c.state))) fail("FILM_REQUEST_UNSETTLED", "请先等待或核实尚未结束的请求。");
      if (!request.scope.episodeNos.length && !request.scope.sceneIds.length && !request.scope.shotIds.length) fail("FILM_SCOPE_REQUIRED", "请明确本次要修改的集、场或镜头。");
      if (request.targetKind === "speech") {
        const speech = filmCurrentArtifacts(r).filter(a => a.kind === "speech" && a.stage === "postprocess");
        if (!r.input.policy.autoVideo || !speech.some(a => a.key === "speech:" + request.lineId
          && a.content.shotId === request.scope.shotIds[0] && filmScopeWithin(a.scope, request.scope)))
          fail("FILM_SCOPE_REQUIRED", "请在当前镜头中选择已配音的台词。");
        if (r.actorId !== storeActorId()) fail("FILM_BUDGET_OWNER", "仅任务发起人可以使用本次预算重做配音。");
        if ((r.state !== "PREVIEW_READY" && !(r.currentStage === "postprocess" && ["PAUSED", "NEEDS_ATTENTION"].includes(r.state)))
          || filmAllShots(r).some(({ shot }) => shot.dialogue.some(l => !speech.some(a => a.key === "speech:" + l.lineId))))
          fail("FILM_SPEECH_SWITCH_LOCKED", "请先完成整集对白配音，再选择单句重做。");
        // Speech is a postprocess output. Keep the old take current until the replacement is validated.
        r.generation++; r.rework = filmClone(request); r.currentStage = "postprocess"; r.state = "POSTPROCESSING";
        r.blockers = []; r.leaseOwner = null; r.leaseUntil = null;
        return;
      }
      const displaced = r.stages.find(s => s.key === r.currentStage);
      if (displaced && displaced.key !== request.stage && displaced.state === "running") displaced.state = "pending";
      r.generation++; r.rework = filmClone(request); r.currentStage = request.stage; r.state = "RUNNING"; r.blockers = [];
      r.leaseOwner = null; r.leaseUntil = null;
      const stage = r.stages.find((s) => s.key === request.stage)!; stage.state = "pending"; stage.revisionRounds = 0;
    }); this.schedule(projectId, runId); return { run };
  }
  async reviseArtifact(projectId: string, runId: string, artifactId: string, raw: unknown) {
    const parsed = filmReviseArtifactSchema.safeParse(raw); if (!parsed.success) fail("VALIDATION_ERROR", "候选内容无效。");
    const { run: before } = await this.get(projectId, runId);
    const old = before.artifacts.find((a) => a.id === artifactId); if (!old) fail("NOT_FOUND", "未找到该成果版本。");
    if (old.source === "author" || old.kind === "author_script") fail("FILM_AUTHOR_SCRIPT_READ_ONLY", "作者原稿只读保留，请先按修改意见生成独立候选版本。");
    if (["configuration", "continuity_state", "asset_definition", "generated_video"].includes(old.kind)
      || (before.input.policy.autoVideo && AUTOMATIC_MEDIA.has(old.kind)))
      fail("FILM_INTERNAL_ARTIFACT", "运行配置和生产事实由确切来源派生，不能通过通用成果编辑器改写。");
    const draft: FilmArtifactDraft = { key: old.key, kind: old.kind, content: parsed.data.content, scope: old.scope,
      dependencies: old.dependencies, source: "generated", validation: { status: "not_checked", checks: [] } };
    if (this.deps.executor.validateArtifact) draft.validation = await this.deps.executor.validateArtifact(this.context(before, old.stage), draft);
    const run = await this.deps.store.change(this.scope(projectId, runId), parsed.data.expectedVersion, (r) => {
      if (r.state === "CANCELED") fail("FILM_TERMINAL", "已取消的任务不能改写。");
      const candidate = filmMakeArtifact(r, old.stage, draft, this.now(), { manualRevisionOf: old.id }); r.artifacts.push(candidate);
    }); return { run };
  }
  async acceptArtifact(projectId: string, runId: string, artifactId: string, raw: unknown) {
    const parsed = filmAcceptArtifactSchema.safeParse(raw); if (!parsed.success) fail("VALIDATION_ERROR", "采用请求无效。");
    let continuePostprocess = false;
    const run = await this.deps.store.change(this.scope(projectId, runId), parsed.data.expectedVersion, (r) => {
      if (r.state === "CANCELED") fail("FILM_TERMINAL", "已取消的任务不能采用新成果。");
      const candidate = r.artifacts.find(a => a.id === artifactId), wasCurrent = candidate?.current === true;
      if (candidate && !wasCurrent && externalVideoReplacementLocked(r, candidate)) {
        fail("FILM_VIDEO_REPLACEMENT_LOCKED", "后期已开始或已有成片，不能直接替换当前视频。");
      }
      if (r.input.policy.autoVideo && candidate?.kind === "speech" && !wasCurrent
        && (candidate.adoption || filmCurrentArtifacts(r).some(a => a.key === candidate.key))) {
        continuePostprocess = restoreSpeech(r, candidate, parsed.data.expectedCurrentArtifactId, parsed.data.contentHash, this.enabled(), this.now());
        return;
      }
      const stale = filmAdoptArtifact(r, artifactId, parsed.data.expectedCurrentArtifactId, "human_approved", parsed.data.contentHash, storeActorId(), this.now());
      const synchronize = candidate && !wasCurrent && ["synopsis", "characters", "worldbuilding", "screenplay", "treatment", "acting", "shot_plan", "asset_catalog", "frame", "video_prompt"].includes(candidate.kind);
      if (candidate?.kind === "external_video" && (r.state === "WAITING_EXTERNAL_VIDEO"
        || (r.state === "PAUSED" && (r.currentStage === null || r.currentStage === "postprocess")))) {
        continuePostprocess = advanceUploadedVideos(r, this.enabled());
      } else if (synchronize && candidate.stage !== "postprocess") {
        if (r.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state))) fail("FILM_REQUEST_UNSETTLED", "请先等待或核实尚未结束的请求，再采用新的来源。");
        // A new accepted source begins a new derivation pass, not another AI rewrite of the accepted text.
        const displaced = r.stages.find(s => s.key === r.currentStage);
        if (displaced && displaced.key !== candidate.stage && displaced.state === "running") displaced.state = "pending";
        r.generation++; r.rework = null;
        r.currentStage = candidate.stage;
        const stage = r.stages.find(s => s.key === candidate.stage)!; stage.state = "pending"; stage.revisionRounds = 0;
        r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: "FILM_SOURCE_CHANGED", message: "新版本已采用，点击继续同步受影响的生产成果。", stage: candidate.stage }];
      } else if (stale.length) { r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: "FILM_SOURCE_CHANGED", message: "新版本已采用，受影响的后续成果需要重新准备。" }]; }
    });
    if (continuePostprocess && run.state === "POSTPROCESSING") this.schedule(projectId, runId);
    return { run };
  }

  /** Trusted media service only. Upload candidates use the same adoption CAS and dependency checks. */
  async appendExternalArtifacts(projectId: string, runId: string, input: {
    expectedVersion: number; expectedGeneration: number; artifacts: FilmArtifactDraft[];
  }): Promise<FilmProductionRun> {
    let continueCreative = false, newCreativeSource = false;
    const run = await this.deps.store.change(this.scope(projectId, runId), input.expectedVersion, (r, ctx) => {
      const active = ctx.projectActive && r.state !== "CANCELED" && r.generation === input.expectedGeneration;
      // Older waiting snapshots may still carry a completed scope; only retire it after all receipts settled.
      if (active) retireCompletedRework(r);
      for (const draft of input.artifacts) {
        if (draft.kind === "generated_video" || (r.input.policy.autoVideo
          && (AUTOMATIC_MEDIA.has(draft.kind) || AUTOMATIC_MEDIA.has(draft.key.split(":")[0]!))))
          fail("FILM_VIDEO_REPLACEMENT_LOCKED", "自动成片的配音和镜头视频不能通过手动上传覆盖。");
        const existing = r.artifacts.find((a) => a.key === draft.key && a.contentHash === filmHash(draft.content)
          && !a.stale && (a.current || (!a.adoption && a.generation === r.generation))
          && filmHash(a.dependencies) === filmHash(draft.dependencies ?? []));
        if (existing) continue;
        // Late receipts remain recoverable history, but cannot invalidate video already consumed by postprocessing.
        let historical = !active || externalVideoReplacementLocked(r, draft);
        try { assertFilmDependencies(r, draft.dependencies ?? []); } catch { historical = true; }
        const old = r.artifacts.find(a => a.key === draft.key && a.stage === "cinedance" && a.current);
        const protectedCreativeSource = ["frame", "video_prompt"].includes(draft.kind) && old?.acceptance === "human_approved" && !r.rework;
        const autoAdopt = !historical && r.input.policy.autoAccept && draft.validation.status === "passed" && !protectedCreativeSource;
        if (autoAdopt && ["frame", "video_prompt"].includes(draft.kind)
          && r.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state))) fail("FILM_REQUEST_UNSETTLED", "原请求尚未结束，请收取回执后再替换图片或提示词。");
        const candidate = filmMakeArtifact(r, "cinedance", { ...draft, source: "external" }, this.now(), {
          historical, derived: draft.kind === "external_video",
        });
        candidate.stale = historical;
        r.artifacts.push(candidate);
        // A manual upload/edit remains a reviewable candidate when the current source has human protection.
        if (autoAdopt) {
          filmAdoptArtifact(r, candidate.id, old?.id ?? null, "policy_accepted");
          if (["frame", "video_prompt"].includes(candidate.kind) && candidate.current) {
            newCreativeSource = true;
            r.currentStage = "cinedance"; r.stages.find(s => s.key === "cinedance")!.state = "pending";
            if (r.state !== "PAUSED") {
              r.state = this.enabled() ? "RUNNING" : "NEEDS_ATTENTION";
              r.blockers = this.enabled() ? [] : [{ code: "FILM_DISABLED", message: "新版本已采用；创作能力恢复后点击继续。" }];
              continueCreative = this.enabled();
            }
          }
        }
      }
      if (newCreativeSource) { r.generation++; r.rework = null; r.stages.find(s => s.key === "cinedance")!.revisionRounds = 0; }
    }, { allowInactive: true });
    if (continueCreative && run.state === "RUNNING") this.schedule(projectId, runId);
    return run;
  }
  async notifyUploads(projectId: string, runId: string, input: { expectedVersion: number; expectedGeneration: number }): Promise<FilmProductionRun> {
    const run = await this.deps.store.change(this.scope(projectId, runId), input.expectedVersion, (r) => {
      if (r.generation !== input.expectedGeneration || r.state === "CANCELED") fail("FILM_SOURCE_CHANGED", "回传来源版本已更新。");
      if (r.state === "POSTPROCESSING" || r.state === "PREVIEW_READY") return;
      if (r.state !== "WAITING_EXTERNAL_VIDEO") fail("FILM_UPLOAD_STATE_INVALID", "任务当前不处于等待视频阶段。");
      advanceUploadedVideos(r, this.enabled(), true);
    }); if (run.state === "POSTPROCESSING") this.schedule(projectId, runId); return run;
  }
  /** Trusted publication callback. Read current readiness under the run lock; browser commands retain their own CAS. */
  async reconcilePublishedVideo(projectId: string, runId: string, input: { expectedGeneration: number; videoArtifactId: string }): Promise<FilmProductionRun> {
    let advanced = false;
    const run = await this.deps.store.change(this.scope(projectId, runId), null, r => {
      if (r.generation !== input.expectedGeneration || r.state === "CANCELED") return;
      const published = filmCurrentArtifacts(r).find(a => a.id === input.videoArtifactId && a.kind === "external_video");
      if (!published || !(r.state === "WAITING_EXTERNAL_VIDEO" || r.state === "PAUSED" && (r.currentStage === null || r.currentStage === "postprocess"))) return;
      advanced = advanceUploadedVideos(r, this.enabled());
    });
    if (advanced) this.schedule(projectId, runId);
    return run;
  }

  private context(run: FilmProductionRun, stage = run.currentStage): FilmExecutionContext {
    if (!stage) fail("FILM_STAGE_REQUIRED", "任务没有可执行阶段。");
    return { run, stage, artifacts: filmCurrentArtifacts(run), instruction: run.rework?.instruction ?? null };
  }
  async maintain(): Promise<void> {
    if (!this.enabled() && !this.deps.executor.poll) return;
    if (!await this.deps.store.storageReady().catch(() => false)) return;
    const scopes = await this.deps.store.runnable(this.now(), 10);
    for (const scope of scopes) {
      if (scope.workspaceId !== this.deps.workspaceId) continue;
      await this.collectHistoricalReceipt(this.scope(scope.projectId, scope.runId)).catch(() => undefined);
      if (this.enabled()) await this.drive(scope.projectId, scope.runId).catch(() => undefined);
    }
  }
  /** Receipt-only recovery survives pause/cancel/feature-off/ownership loss. Never plan, send, adopt or advance. */
  private async collectHistoricalReceipt(scope: FilmRunScope): Promise<void> {
    if (this.running.has(scope.runId)) return;
    this.running.add(scope.runId);
    let claimed = false;
    try {
      let callId: string | null = null;
      const run = await this.deps.store.change(scope, null, (r, ctx) => {
        filmRecoverExpired(r, this.now());
        if (r.leaseOwner && r.leaseUntil && r.leaseUntil > this.now()) return;
        if (this.enabled() && ctx.projectActive && ACTIVE.has(r.state)) {
          if (!this.deps.autoVideo || r.input.policy.autoVideo) return;
          // A legacy run can still have a paid receipt. Release its slot and collect into history only.
          r.state = "PAUSED";
          r.blockers = [{ code: "FILM_LEGACY_ARCHIVE", message: "旧版任务已暂停，未结请求仅查询原回执。已有成果可继续查看。" }];
        }
        if (!this.deps.executor.poll) return;
        const pending = r.calls.find(c => c.state === "pending" && c.providerRequestId && c.checkpoint);
        if (!pending) return;
        callId = pending.id; r.leaseOwner = this.executorId; r.leaseUntil = this.lease(this.now()); claimed = true;
      }, { allowInactive: true, background: true });
      if (!claimed || !callId) return;
      const call = run.calls.find(c => c.id === callId)!;
      const request: FilmExecutionRequest = { ...this.context(run, call.stage), operation: call.operation, call };
      const controller = new AbortController(); let heartbeat = Promise.resolve();
      const timer = setInterval(() => {
        heartbeat = heartbeat.then(async () => {
          try { await this.deps.store.change(scope, null, (r) => { this.assertLease(r); r.leaseUntil = this.lease(this.now()); }, { allowInactive: true, background: true }); }
          catch { controller.abort(); }
        });
      }, this.deps.heartbeatMs ?? 30000);
      let result: FilmExecutionResult;
      try { result = await this.deps.executor.poll!({ ...request, signal: controller.signal }); }
      catch { result = { outcome: "unknown", code: "FILM_RECEIPT_QUERY_FAILED", message: "原请求回执暂不可核实，已有请求身份保留。", providerRequestId: call.providerRequestId! }; }
      finally { clearInterval(timer); await heartbeat; }
      // Passing the fence as lost intentionally makes every returned artifact history-only.
      await this.finish(scope, request, result, true);
    } finally {
      if (claimed) await this.release(scope).catch(() => undefined);
      this.running.delete(scope.runId);
    }
  }
  async drive(projectId: string, runId: string): Promise<void> {
    if (this.running.has(runId)) return;
    if (!this.enabled()) { await this.collectHistoricalReceipt(this.scope(projectId, runId)); return; }
    this.running.add(runId); const scope = this.scope(projectId, runId);
    try {
      let claimed = false;
      let run = await this.deps.store.change(scope, null, (r) => {
        filmRecoverExpired(r, this.now());
        if (this.deps.autoVideo && !r.input.policy.autoVideo) return;
        if (!ACTIVE.has(r.state) || !r.currentStage || (r.leaseOwner && r.leaseUntil && r.leaseUntil > this.now())) return;
        r.leaseOwner = this.executorId; r.leaseUntil = this.lease(this.now());
        if (r.state === "READY") r.state = "RUNNING"; claimed = true;
      }, { background: true });
      if (!claimed) return;
      // A finite batch yields to the durable maintenance loop; browser lifetime never controls progress.
      for (let steps = 0; steps < 20; steps++) {
        if (!this.enabled() || !ACTIVE.has(run.state) || !run.currentStage) break;
        const stage = run.currentStage;
        const pending = run.calls.find((c) => c.generation === run.generation && c.stage === stage && c.state === "pending");
        let request: FilmExecutionRequest;
        if (pending) {
          if (!this.deps.executor.poll) fail("FILM_POLL_UNAVAILABLE", "当前请求只能查询原回执，不能重新发送。");
          request = { ...this.context(run), operation: pending.operation, call: pending };
        } else {
          this.assertRunProfile(run);
          const plannedGeneration = run.generation;
          let operation = await this.deps.executor.plan(this.context(run));
          assertFilmMediaStage(run, operation.kind);
          const continuity = stage === "cinedance" ? continuityPromptProof(run, operation) : null;
          if (continuity) operation = { ...operation, metadata: { ...operation.metadata,
            continuityRefresh: { originalInstruction: run.rework!.instruction, sourcePrompt: continuity.sourcePrompt } } };
          const plannedHash = filmCallInputHash(run, stage, operation);
          run = await this.deps.store.change(scope, null, (r) => {
            this.assertLease(r);
            if (!ACTIVE.has(r.state) || r.generation !== plannedGeneration || r.currentStage !== stage
              || plannedHash !== filmCallInputHash(r, stage, operation)) fail("FILM_SOURCE_CHANGED", "发送前来源发生变化，已停止该步骤。");
            if (stage === "cinedance" && r.rework?.stage === stage && operation.kind === "vision") {
              const frame = filmCurrentArtifacts(r).find(a => a.kind === "frame" && a.key === `frame:${String(operation.metadata?.shotId)}`);
              if (frame && !filmScopeWithin(frame.scope, r.rework.scope) && !continuityPromptProof(r, operation))
                fail("FILM_SCOPE_EXCEEDED", "该镜头不在本次修改范围内，也没有可核实的连续性来源变更，未发起生成。");
            }
            if (r.calls.some((c) => c.generation === r.generation && c.operationKey === operation.operationKey && c.state === "answered" && !c.errorCode)) fail("FILM_OPERATION_REPEATED", "该步骤已经完成，不会再次发送。");
            if (operation.metadata?.action === "revise" && stage !== "postprocess") {
              const view = r.stages.find((s) => s.key === stage)!;
              if (view.revisionRounds >= r.input.policy.maxRevisionRounds) fail("FILM_REVISION_LIMIT", "已达到本阶段允许的自动修订轮数。");
              view.revisionRounds++;
            }
            const call = filmNewCall(r, stage, operation, this.now()); r.calls.push(call);
            if (stage !== "postprocess") r.stages.find((s) => s.key === stage)!.state = "running";
          }, { background: true });
          const reserved = run.calls.at(-1)!;
          run = await this.deps.store.change(scope, null, (r) => {
            this.assertLease(r);
            if (!this.enabled() || !ACTIVE.has(r.state) || r.generation !== reserved.generation || r.currentStage !== stage) fail("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送请求。");
            const call = r.calls.find((c) => c.id === reserved.id)!; call.state = "submitted";
            if (filmIsPaid(call.kind)) r.callsUsed++;
          }, { background: true });
          request = { ...this.context(run), operation, call: run.calls.find((c) => c.id === reserved.id)! };
        }
        const controller = new AbortController(); let leaseLost = false;
        let heartbeat = Promise.resolve();
        const timer = setInterval(() => {
          heartbeat = heartbeat.then(async () => {
            try {
              await this.deps.store.change(scope, null, (r, ctx) => {
                this.assertLease(r);
                if (!ctx.projectActive) { leaseLost = true; controller.abort(); return; }
                r.leaseUntil = this.lease(this.now());
                if (r.state === "CANCELED") controller.abort();
              }, { allowInactive: true, background: true });
            } catch { leaseLost = true; controller.abort(); }
          });
        }, this.deps.heartbeatMs ?? 30000);
        let outcome: FilmExecutionResult; let definitelyNotSent = false;
        try {
          outcome = pending ? await this.deps.executor.poll!({ ...request, signal: controller.signal })
            : await this.deps.executor.execute({ ...request, signal: controller.signal });
        } catch (error) {
          const issue = safeError(error);
          definitelyNotSent = !pending && (request.operation.kind === "local" || request.operation.kind === "compose" || error instanceof FilmNotSentError);
          outcome = definitelyNotSent
            ? { outcome: "rejected", code: "FILM_NOT_SENT", message: issue.message, checkpoint: { reasonCode: issue.code } }
            : { outcome: "unknown", code: issue.code, message: "请求回执未确认，已停止新调用。" };
        } finally { clearInterval(timer); await heartbeat; }
        run = await this.finish(scope, request, outcome, leaseLost, definitelyNotSent);
        // Voice reservations are settled by the existing Bailian journal. Receipt queries never incur another hold.
        if (!pending && request.run.input.policy.autoVideo && filmIsPaid(request.call.kind) && request.call.kind !== "tts") {
          await this.deps.settleOperation?.(request.call.clientRequestKey, definitelyNotSent ? "unsent" : outcome.outcome === "unknown" ? "unknown" : "sent")
            .catch(() => undefined); // The durable call is authoritative. Never resubmit to repair accounting.
        }
        if (outcome.outcome === "pending" || leaseLost || !ACTIVE.has(run.state)) break;
      }
      await this.release(scope);
    } catch (error) {
      const issue = safeError(error);
      await this.deps.store.change(scope, null, (r) => {
        if (r.leaseOwner !== this.executorId) return;
        for (const call of r.calls.filter((c) => c.generation === r.generation && c.state === "reserved")) { call.state = "rejected"; call.errorCode = "FILM_NOT_SENT"; call.finishedAt = this.now(); }
        for (const call of r.calls.filter((c) => c.generation === r.generation && c.state === "submitted")) { call.state = "unknown"; call.errorCode = "FILM_REQUEST_UNKNOWN"; call.finishedAt = this.now(); }
        if (r.state !== "CANCELED" && r.state !== "PAUSED") { r.state = "NEEDS_ATTENTION"; r.blockers = [issue]; }
        r.leaseOwner = null; r.leaseUntil = null;
      }, { allowInactive: true, background: true }).catch(() => undefined);
    } finally { this.running.delete(runId); }
  }
  private assertLease(run: FilmProductionRun): void {
    if (run.leaseOwner !== this.executorId || !run.leaseUntil || run.leaseUntil <= this.now()) fail("FILM_LEASE_LOST", "任务执行权已转移。");
  }
  private async release(scope: FilmRunScope): Promise<void> {
    await this.deps.store.change(scope, null, (r) => { if (r.leaseOwner === this.executorId) { r.leaseOwner = null; r.leaseUntil = null; } }, { allowInactive: true, background: true });
  }
  private async finish(scope: FilmRunScope, request: FilmExecutionRequest, result: FilmExecutionResult, leaseLost: boolean, definitelyNotSent = false): Promise<FilmProductionRun> {
    return this.deps.store.change(scope, null, (r, ctx) => {
      const call = r.calls.find((c) => c.id === request.call.id); if (!call) fail("FILM_CALL_NOT_FOUND", "请求记录不存在。");
      if (["answered", "rejected"].includes(call.state)) return;
      const live = !leaseLost && ctx.projectActive && r.leaseOwner === this.executorId && !!r.leaseUntil && r.leaseUntil > this.now()
        && r.generation === request.call.generation && r.state !== "CANCELED" && r.state !== "PAUSED"
        && call.inputHash === filmCallInputHash(r, request.stage, request.operation);
      if (definitelyNotSent && call.state === "submitted" && filmIsPaid(call.kind)) r.callsUsed = Math.max(0, r.callsUsed - 1);
      call.state = result.outcome; call.finishedAt = result.outcome === "pending" ? null : this.now();
      if ("providerRequestId" in result && result.providerRequestId) {
        if (call.providerRequestId && call.providerRequestId !== result.providerRequestId) fail("FILM_RECEIPT_MISMATCH", "供应商回执身份与原请求不一致。");
        call.providerRequestId = result.providerRequestId;
      }
      if ("checkpoint" in result && result.checkpoint) call.checkpoint = result.checkpoint;
      if (result.outcome === "answered") {
        let allAccepted = true; let failedValidation = false;
        call.checkpoint = { ...(call.checkpoint ?? {}), _filmCompleteStage: result.completeStage };
        for (const draft of result.artifacts) {
          let artifact;
          try { artifact = filmMakeArtifact(r, request.stage, draft, this.now(), { derived: isDerivedArtifact(r, request.stage, draft, request) }); }
          catch (error) {
            if (live) {
              allAccepted = false; failedValidation = true; call.errorCode = safeError(error).code;
              r.blockers = [{ ...safeError(error), stage: request.stage }]; continue;
            }
            // A late completion retains its supplied content and original refs but is never current.
            try { artifact = filmMakeArtifact({ ...r, rework: request.run.rework }, request.stage, draft, this.now(), {
              historical: true, derived: isDerivedArtifact(request.run, request.stage, draft, request),
            }); }
            catch { call.errorCode = "FILM_LATE_INVALID_RESULT"; continue; }
            artifact.stale = true;
          }
          r.artifacts.push(artifact);
          call.artifactIds.push(artifact.id);
          if (artifact.validation.status === "failed") failedValidation = true;
          if (live && artifact.kind === "configuration" && request.operation.kind === "local" && request.operation.operationKey === "configuration") {
            try { filmLockConfiguration(r, artifact.id, this.now()); }
            catch (error) { allAccepted = false; call.errorCode = safeError(error).code; r.blockers = [{ ...safeError(error), stage: request.stage }]; }
          } else if (live && r.input.policy.autoAccept && artifact.validation.status === "passed") {
            const current = r.artifacts.find((a) => a.key === artifact.key && a.stage === artifact.stage && a.current);
            try { filmAdoptArtifact(r, artifact.id, current?.id ?? null, "policy_accepted"); }
            catch (error) { allAccepted = false; call.errorCode = safeError(error).code; r.blockers = [{ ...safeError(error), stage: request.stage }]; }
          } else allAccepted = false;
        }
        if (live) {
          if (!allAccepted) {
            const stageView = r.stages.find((s) => s.key === request.stage);
            const timing = call.kind === "tts" && result.artifacts.flatMap(a => a.validation.checks).find(c => !c.passed && c.code === "FILM_DIALOGUE_TOO_LONG");
            if (timing) {
              r.state = "NEEDS_ATTENTION"; r.rework = null;
              r.blockers = [{ code: timing.code, message: timing.message, stage: request.stage }];
            } else if (failedValidation && r.input.policy.autoAccept && stageView && stageView.revisionRounds < r.input.policy.maxRevisionRounds) {
              stageView.revisionRounds++; call.errorCode = "FILM_VALIDATION_FAILED";
            } else { r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: failedValidation ? "FILM_VALIDATION_FAILED" : "FILM_ACCEPTANCE_REQUIRED", message: "候选已保存，需要检查或确认采用。", stage: request.stage }]; }
          }
          else if (r.rework?.targetKind === "speech" && call.kind === "tts"
            && !canRecompose(r, result.artifacts[0]?.scope?.episodeNos[0] ?? 0)) {
            r.state = "PAUSED"; r.rework = null;
            r.blockers = [{ code: "FILM_POSTPROCESS_PAUSED", message: "本句已重新配音，仍有缺失的镜头素材。请核对剩余费用后再继续制作。" }];
          } else if (result.completeStage) {
            try {
              if (request.stage !== "postprocess" && !filmCurrentArtifacts(r).some((a) => a.stage === request.stage)) fail("FILM_STAGE_OUTPUT_REQUIRED", "阶段尚无有效成果。");
              filmCompleteStage(r, request.stage); retireCompletedRework(r);
            } catch (error) { call.errorCode = safeError(error).code; r.state = "NEEDS_ATTENTION"; r.blockers = [{ ...safeError(error), stage: request.stage }]; }
          }
        }
      } else if (result.outcome === "rejected") {
        call.errorCode = result.code;
        if (live) {
          const stage = r.stages.find((s) => s.key === request.stage);
          if (result.retryable && stage && stage.revisionRounds < r.input.policy.maxRevisionRounds) stage.revisionRounds++;
          else { r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: result.code, message: result.message, stage: request.stage }]; if (stage) stage.state = "blocked"; }
        }
      } else if (result.outcome === "unknown") {
        call.errorCode = result.code;
        if (r.state !== "CANCELED" && r.state !== "PAUSED" && r.generation === request.call.generation) { r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: "FILM_REQUEST_UNKNOWN", message: result.message, stage: request.stage }]; }
      }
      if (!live && result.outcome === "answered" && r.state !== "CANCELED" && r.state !== "PAUSED" && r.generation === request.call.generation) {
        r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: "FILM_LATE_RESULT", message: "结果已保留为历史候选，当前来源或执行权已改变。" }];
      }
    }, { allowInactive: true, background: true });
  }
}
