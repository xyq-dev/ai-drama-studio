import { createHash, randomUUID } from "node:crypto";
import {
  AUTO_CREATION_CHECKS_VERSION,
  autoUsesActionableReview,
  BAILIAN_AI_SDK_ADAPTER,
  BAILIAN_WRITING_PROVIDER_KEY,
  FF_API_WRITING_ADAPTER,
  FF_API_WRITING_PROVIDER_KEY,
  ffApiKeySchema,
  ffApiModelIdSchema,
  isBailianWritingKey,
  isBailianWritingModel,
  AUTO_CREATION_INPUT_SCHEMA,
  AUTO_CREATION_PROMPT_MAX_CHARS,
  autoUsesThreeRoundReview,
  AUTO_CREATION_PROMPT_VERSION,
  autoErrorCodeWith,
  autoErrorParts,
  AUTO_CREATION_SELECTION_RULES,
  TITLE_WRITING_CANCELED_BEFORE_SEND,
  autoCreationHardCap,
  autoCreationHasBudget,
  autoUsesSelfCorrection,
  autoUsesV25,
  AUTO_CREATION_MAX_EXPLICIT_BUDGET,
  AUTO_CREATION_SOUND_MAX_CHARS,
  autoCreationMaxRevisionRounds,
  autoRunSettledForGood,
  autoCreationJsonSchema,
  autoCreationNormalCalls,
  autoCreationRevisionsPerRound,
  autoCreationWorstCalls,
  autoCreationWritesStoryProse,
  autoStageEpisodeNo,
  autoStageKind,
  autoStageRound,
  currentUncertainCallIds,
  frozenProviderAdapter,
  isAutoResearchRankingRejection,
  isLegacyDeepseekRun,
  readAutoResearchRejectionDiagnostic,
  readAutoStageRecovery,
  type AutoCallFinish,
  type AutoCallRecord,
  type AutoCallReservation,
  type AutoCreationAuthorization,
  type AutoCreationConstraints,
  type AutoCreationFrozenInput,
  type AutoCreationMaterial,
  type AutoCreationQuality,
  type AutoCreationRunView,
  type AutoCreationStore,
  type AutoResumeBlock,
  type AutoResumePreparation,
  type AutoResumeRequest,
  type AutoUserRevisePreparation,
  type AutoReviewOutput,
  type AutoRunBundle,
  type AutoRunCreation,
  type AutoRunRecord,
  type AutoScriptPlacement,
  type AutoSourcesOutput,
  type AutoStageOutput,
  type AutoStageRecord,
  type TitleWritingProviderKey,
  type TitleWritingRunState,
} from "@ai-drama/contracts";
import {
  autoContextFromStages,
  lastCompletedReview,
  visibleAutoReview,
  type AutoCreationContext,
  automaticStoryRevision,
  autoPackageComplete,
  autoResearchModeOf,
  autoSelectableFindings,
  autoStageDependencies,
  blockingOutsideEpisodes,
  buildAutoCreationPrompt,
  canonicalInputHash,
  collectSources,
  formatAutoEpisode,
  formatAutoStory,
  encodeUserReviseDepends,
  openIssues,
  readUserReviseBrief,
  revisionTargets,
  validateAutoStageOutputWithRecovery,
  type FetchedPage,
} from "@ai-drama/domain";
import {
  TEXT_WRITING_MAX_OUTPUT_TOKENS,
  TEXT_WRITING_TIMEOUT_MS,
  WRITING_ADAPTERS,
  ffApiWritingAdapter,
  providerConfigFor,
  sendWriting,
  type WritingAdapter,
  type WritingProviderConfig,
  type WritingTransport,
} from "./text-writing";
import { sendAiSdkWriting, sdkWritingChatUrl } from "./ai-sdk-writing-adapter";
import { TITLE_WRITING_LOST_AFTER_SEND, TITLE_WRITING_LOST_BEFORE_SEND, writingMembershipOutcome } from "./title-writing-engine";

export const AUTO_CREATION_LEASE_MS = TEXT_WRITING_TIMEOUT_MS * 2;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Identity of a start: the work and the frozen creative input. How the request was authorized (session or token) is
 * recorded with the run but is not part of the identity, so a lost receipt replayed under the other proof still finds it.
 */
export function hashAutoCreationInput(projectId: string, input: AutoCreationFrozenInput): string {
  const {
    authorization: _authorization,
    autoStoryboardAfterScripts,
    storyboardSource,
    storyboardImageProvider,
    ...creative
  } = input;
  // Defaults (autoStoryboardAfterScripts=false, storyboardSource=model, storyboardImageProvider=openai-media)
  // are omitted so keys and hashes from before these options existed stay stable.
  return canonicalInputHash({
    projectId,
    input: {
      ...creative,
      ...(autoStoryboardAfterScripts === true ? { autoStoryboardAfterScripts } : {}),
      ...(storyboardSource === "upload" ? { storyboardSource: "upload" as const } : {}),
      ...(storyboardSource !== "upload" && storyboardImageProvider && storyboardImageProvider !== "openai-media"
        ? { storyboardImageProvider } : {}),
    },
  });
}

export function hashAutoResume(runId: string, confirmed: readonly string[]): string {
  return canonicalInputHash({ runId, kind: "auto-creation-resume", confirmUncertainCallIds: [...confirmed].sort() });
}

/** Identity of a confirmed user-initiated revise: findings, instruction and any uncertain-call acknowledgements. */
export function hashAutoUserRevise(runId: string, request: {
  episodeNumber?: number;
  findingIds: readonly string[];
  instruction: string;
  confirmUncertainCallIds: readonly string[];
}): string {
  return canonicalInputHash({
    runId,
    kind: "auto-creation-user-revise",
    ...(request.episodeNumber === undefined ? {} : { episodeNumber: request.episodeNumber }),
    findingIds: [...request.findingIds].sort(),
    instruction: request.instruction.trim(),
    confirmUncertainCallIds: [...request.confirmUncertainCallIds].sort(),
  });
}

export function newAutoRun(options: {
  workspaceId: string;
  projectId: string;
  actorId: string;
  idempotencyKey: string;
  idea: string;
  constraints: AutoCreationConstraints;
  materials: AutoCreationMaterial[];
  referenceUrls: string[];
  researchFetch: boolean;
  episodeCount: number;
  episodeSeconds: number;
  autoStoryboardAfterScripts?: boolean;
  storyboardSource?: "model" | "upload";
  storyboardImageProvider?: "openai-media" | "dashscope-media";
  revisionRounds: number;
  callBudget: number | null;
  providerKey: AutoCreationFrozenInput["providerKey"];
  model: string;
  writingCredential?: "feature";
  authorization: AutoCreationAuthorization;
  now: Date;
  /**
   * The versions an earlier run under the same key was frozen with, so its replay is compared as that run was hashed.
   * Server side only, read from the stored run; a new run takes the current versions.
   */
  versions?: Pick<AutoCreationFrozenInput, "promptVersion" | "checksVersion">;
}): AutoRunRecord {
  const promptVersion = options.versions?.promptVersion ?? AUTO_CREATION_PROMPT_VERSION;
  if (!Number.isSafeInteger(options.revisionRounds) || options.revisionRounds < 0
    || options.revisionRounds > autoCreationMaxRevisionRounds(promptVersion)) {
    throw new RangeError("Invalid auto-creation revision rounds");
  }
  const cap = autoCreationHardCap(options.episodeCount, options.revisionRounds, promptVersion);
  if (options.callBudget === null ? cap !== null : (!Number.isSafeInteger(options.callBudget)
    || options.callBudget < autoCreationNormalCalls(options.episodeCount)
    || options.callBudget > (cap ?? AUTO_CREATION_MAX_EXPLICIT_BUDGET))) {
    throw new RangeError("Invalid auto-creation call budget");
  }
  const storyboardSource = options.storyboardSource === "upload" ? "upload" as const : "model" as const;
  const input: AutoCreationFrozenInput = {
    schema: AUTO_CREATION_INPUT_SCHEMA,
    promptVersion,
    selectionRules: AUTO_CREATION_SELECTION_RULES,
    checksVersion: options.versions?.checksVersion ?? AUTO_CREATION_CHECKS_VERSION,
    idea: options.idea,
    constraints: options.constraints,
    materials: options.materials,
    referenceUrls: options.referenceUrls,
    researchFetch: options.researchFetch,
    episodeCount: options.episodeCount,
    episodeSeconds: options.episodeSeconds,
    autoStoryboardAfterScripts: storyboardSource === "upload" ? false : options.autoStoryboardAfterScripts === true,
    storyboardSource,
    ...(storyboardSource === "model"
      ? { storyboardImageProvider: options.storyboardImageProvider ?? "openai-media" as const }
      : {}),
    revisionRounds: options.revisionRounds,
    callBudget: options.callBudget,
    maxOutputTokens: TEXT_WRITING_MAX_OUTPUT_TOKENS,
    providerKey: options.providerKey,
    model: options.model,
    ...(options.writingCredential === "feature" ? { writingCredential: "feature" as const } : {}),
    ...(options.providerKey === FF_API_WRITING_PROVIDER_KEY ? { providerAdapter: FF_API_WRITING_ADAPTER }
      : options.providerKey === BAILIAN_WRITING_PROVIDER_KEY ? { providerAdapter: BAILIAN_AI_SDK_ADAPTER }
      : frozenProviderAdapter(options.providerKey)),
    authorization: options.authorization,
  };
  const createdAt = options.now.toISOString();
  return {
    id: randomUUID(),
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    idempotencyKey: options.idempotencyKey,
    inputHash: hashAutoCreationInput(options.projectId, input),
    input,
    state: "running",
    errorCode: null,
    cancelRequestedAt: null,
    executorId: null,
    leaseUntil: null,
    callCap: options.callBudget,
    callsUsed: 0,
    revisionRoundsUsed: 0,
    quality: "pending",
    storySave: "pending",
    storyRevisionId: null,
    createdAt,
    updatedAt: createdAt,
  };
}

export function autoUncertainCallIds(stages: readonly AutoStageRecord[], calls: readonly AutoCallRecord[]): string[] {
  return currentUncertainCallIds(
    stages.map((stage) => ({ stepKey: stage.stageKey as never, state: stage.state, attemptNo: stage.attemptNo })),
    calls.map((call) => ({ callId: call.id, stepKey: call.stageKey as never, attemptNo: call.attemptNo, state: call.state })),
  );
}

/** Include any reviewed package retained after a regression. */
export function currentEpisodeVersions(stages: readonly AutoStageRecord[]): Record<string, string> {
  const context = autoContextFromStages(stages);
  const result: Record<string, string> = {};
  for (const [episodeNo, value] of context.episodes) result[`episode:${String(episodeNo)}`] = value.stageKey;
  return result;
}

// Never feed a rejected answer back into a new request. Only these local validation outcomes
// have a specific remedy. Unknown transport outcomes must still be reconciled by the user.
function correctionHint(error: string | null): string | null {
  const sound = /^invalid_output@scenes\[([0-9])\]\.sound:too_big$/u.exec(error ?? "");
  if (sound) return `第${Number(sound[1]) + 1}场声音说明超过${AUTO_CREATION_SOUND_MAX_CHARS}字。请保留有意义的音效、先后顺序和对白原意，压缩至60字以内。`;
  if (error === "invalid_output@edits:timing_drift") return "镜头时长修改使全剧偏离目标。请在同场成对调整秒数，核算总时长，保持目标时长不变。";
  return null;
}

function automaticCorrectionHint(run: AutoRunRecord, next: AutoStageRecord, error: string | null): string | null {
  const { promptVersion, checksVersion, revisionRounds } = run.input;
  if (!error || !autoUsesSelfCorrection(promptVersion) || run.storySave !== "pending") return null;
  const v25 = autoUsesV25(promptVersion) && checksVersion === AUTO_CREATION_CHECKS_VERSION;
  if (v25 && revisionRounds > 0 && next.stageKey === "directions") {
    const { code, field, semantic } = autoErrorParts(error);
    if (code !== "unsourced_number" || semantic !== "market_statistic"
      || !/^candidates\[\d+\]\.(?:differentiation|difficultyNote|audienceFit)$/u.test(field ?? "")) return null;
    return "上次选题含无依据的统计数字。请从原始创作要求和已核实的研究重新选题，以人物、冲突和动作说明差异和可拍性，不编造观众观看时长、人数、比例或排名。创作目标时长不代表观众行为。重新提交完整选题，仅返回约定的 JSON。";
  }
  if (autoStageKind(next.stageKey) !== "revise") return null;
  const hint = v25 && error === "invalid_output@edits:desire_omitted"
    ? "请同时修正审稿明确指出的 story.desire 人物动机，使它与大纲、动作和对白一致。"
    : correctionHint(error);
  return hint ? `上次修订未通过校验，原稿未变。${hint}请基于原稿重新提交完整的局部修订补丁，仅返回约定的 JSON。` : null;
}

function pendingPrompt(run: AutoRunRecord, next: AutoStageRecord, context: AutoCreationContext) {
  const prompt = buildAutoCreationPrompt(next.stageKey, run.input, context);
  const hint = next.attemptNo === 1 ? automaticCorrectionHint(run, next, next.errorCode) : null;
  return hint ? { ...prompt, user: `${prompt.user}\n${hint}` } : prompt;
}

/**
 * Whether a stopped run can be continued as it stands. Its next stage is the first one not completed; a resume resets
 * only the stages to redo, so that stage's request is built from the same frozen input and saved stages as it would be
 * after the resume. researchFetch: whether this server reads public pages now.
 */
export function autoResumeBlock(bundle: AutoRunBundle, options: { researchFetch: boolean }): AutoResumeBlock | null {
  const { run } = bundle;
  if (run.state === "running" || run.state === "completed") return null;
  const stages = [...bundle.stages].sort((a, b) => a.ordinal - b.ordinal);
  if (autoRunSettledForGood(run, stages)) return "story_too_large";
  const next = stages.find((stage) => stage.state !== "completed");
  if (!next) return null;
  if (next.stageKey === "sources") return run.input.researchFetch && !options.researchFetch ? "research_fetch_unavailable" : null;
  const context = pendingContext(stages, run.input, next);
  if (autoStageKind(next.stageKey) === "research" && (autoResearchModeOf(context.sources) === null || !context.referenceCatalog)) return "research_sources_missing";
  const prompt = pendingPrompt(run, next, context);
  return prompt.system.length + prompt.user.length > AUTO_CREATION_PROMPT_MAX_CHARS ? "prompt_too_large" : null;
}

/** Preflight and dispatch must agree on the exact revision contract, even after a lost executor. */
function pendingContext(stages: readonly AutoStageRecord[], input: AutoCreationFrozenInput, next: AutoStageRecord) {
  const context = autoContextFromStages(stages);
  // A later manual edit must address the retained script and its findings, not the rejected candidate.
  const latest = context.reviews.at(-1);
  if (latest?.review.retainedReviewKey) {
    const winner = lastCompletedReview(stages);
    if (winner) latest.review = winner;
  }
  if (autoStageKind(next.stageKey) !== "revise") return context;
  const prior = context.reviews.find((item) => autoStageRound(item.stageKey) === autoStageRound(next.stageKey));
  const brief = readUserReviseBrief(next.dependsOn) ?? (prior ? automaticStoryRevision(input, prior.review) : null);
  if (brief) context.userRevise = brief;
  return context;
}

/** Run view, with the bounded research refusal excerpt available only to authenticated readers. */
export function autoRunView(bundle: AutoRunBundle, options: { researchFetch?: boolean; includeResearchRejectionDiagnostic?: boolean } = {}): AutoCreationRunView {
  const { run } = bundle;
  const input = run.input;
  const stages = [...bundle.stages].sort((a, b) => a.ordinal - b.ordinal);
  const current = currentEpisodeVersions(stages);
  const currentKeys = new Set(Object.values(current));
  const hashes = new Map(stages.filter((stage) => stage.outputHash).map((stage) => [stage.stageKey, stage.outputHash!] as const));
  const sources = stages.find((stage) => stage.stageKey === "sources" && stage.state === "completed")?.output as AutoSourcesOutput | undefined;
  const lastReview = lastCompletedReview(stages);
  const allDone = stages.every((stage) => stage.state === "completed");
  const selectable = lastReview ? autoSelectableFindings(lastReview) : [];
  return {
    runId: run.id,
    projectId: run.projectId,
    inputVersion: input.schema,
    promptVersion: input.promptVersion,
    checksVersion: input.checksVersion,
    idea: input.idea,
    constraints: input.constraints,
    episodeCount: input.episodeCount,
    episodeSeconds: input.episodeSeconds,
    autoStoryboardAfterScripts: input.autoStoryboardAfterScripts === true,
    storyboardSource: input.storyboardSource === "upload" ? "upload" : "model",
    ...(input.storyboardSource === "upload"
      ? {}
      : { storyboardImageProvider: input.storyboardImageProvider ?? "openai-media" }),
    providerKey: input.providerKey,
    model: input.model,
    authorization: input.authorization,
    researchFetch: input.researchFetch,
    researchMode: sources?.researchMode ?? null,
    state: run.state,
    errorCode: run.errorCode,
    cancelRequested: run.cancelRequestedAt !== null,
    budget: {
      normalCalls: autoCreationNormalCalls(input.episodeCount),
      worstCalls: autoCreationWorstCalls(input.episodeCount, input.revisionRounds, input.promptVersion),
      hardCap: autoCreationHardCap(input.episodeCount, input.revisionRounds, input.promptVersion),
      callBudget: input.callBudget,
      revisionRounds: input.revisionRounds,
      revisionsPerRound: autoCreationRevisionsPerRound(input.episodeCount),
      maxOutputTokensPerCall: input.maxOutputTokens,
      maxPromptChars: AUTO_CREATION_PROMPT_MAX_CHARS,
      billing: "unknown",
    },
    callsUsed: run.callsUsed,
    callCap: run.callCap,
    revisionRoundsUsed: run.revisionRoundsUsed,
    quality: run.quality,
    openIssues: run.quality === "needs_work" && lastReview ? openIssues(lastReview) : [],
    storySave: run.storySave,
    storyRevisionId: run.storyRevisionId,
    packageStatus: allDone && run.state !== "running" ? "ready" : run.state === "running" ? "in_progress" : "incomplete",
    videoStatus: "not_started",
    currentEpisodes: current,
    stages: stages.map((stage) => {
      const kind = autoStageKind(stage.stageKey);
      const episodeNo = autoStageEpisodeNo(stage.stageKey);
      const isEpisodeVersion = (kind === "episode" || kind === "revise") && stage.state === "completed";
      const changed = Object.entries(stage.dependsOn ?? {}).some(([key, hash]) => {
        const depEpisode = autoStageEpisodeNo(key);
        // A revision is built from its own episode's earlier version: that version being replaced is the point of it.
        if (depEpisode !== null && kind === "revise" && depEpisode === episodeNo) return false;
        if (depEpisode !== null && current[`episode:${String(depEpisode)}`] !== key) return true;
        return hashes.get(key) !== hash;
      });
      const rejectionDiagnostic = options.includeResearchRejectionDiagnostic && isAutoResearchRankingRejection(stage.stageKey, stage.state, stage.errorCode)
        ? readAutoResearchRejectionDiagnostic(stage.rejectionDiagnostic) : null;
      const recovery = readAutoStageRecovery(stage.stageKey, stage.state, stage.output, stage.recovery);
      return {
        stageKey: stage.stageKey,
        kind,
        state: stage.state,
        attemptNo: stage.attemptNo,
        errorCode: stage.errorCode,
        output: stage.state !== "completed" ? null : kind === "review" && stage.output
          ? visibleAutoReview(stage.output as AutoReviewOutput) : stage.output,
        ...(recovery ? { recovery } : {}),
        ...(rejectionDiagnostic ? { rejectionDiagnostic } : {}),
        upstreamChanged: stage.state === "completed" && kind !== "review" && changed,
        supersededBy: isEpisodeVersion && !currentKeys.has(stage.stageKey) && episodeNo !== null ? current[`episode:${String(episodeNo)}`] ?? null : null,
        scriptSave: stage.scriptSave,
        scriptRevisionId: stage.scriptRevisionId,
      };
    }),
    calls: [...bundle.calls].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((call) => ({
      callId: call.id, stageKey: call.stageKey, attemptNo: call.attemptNo, providerKey: call.providerKey, model: call.model,
      responseModel: call.responseModel, providerRequestId: call.providerRequestId, state: call.state, errorCode: call.errorCode,
      usage: call.usage, billingStatus: "unknown", createdAt: call.createdAt, finishedAt: call.finishedAt,
    })),
    legacyProviderRun: isLegacyDeepseekRun(input),
    // Without the server's research setting, a frozen read is assumed available (the resume itself checks it).
    resumeBlock: autoResumeBlock(bundle, { researchFetch: options.researchFetch ?? true }),
    storyUpdateConflict: run.errorCode === "story_update_conflict",
    selectableFindings: selectable,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/** The scripts a placement writes: the current version of every episode, formatted for the script editor. */
export function autoScriptsOf(bundle: AutoRunBundle): Array<{ episodeNo: number; stageKey: string; text: string }> {
  const context = autoContextFromStages(bundle.stages);
  if (!context.bible) return [];
  return [...context.episodes.entries()].sort(([a], [b]) => a - b)
    .map(([episodeNo, value]) => ({ episodeNo, stageKey: value.stageKey, text: formatAutoEpisode(value.episode, context.bible!) }));
}

/** Compare only verified, blocking findings, in severity order. No model self-score can waive a blocker. */
function regressed(candidate: AutoReviewOutput, previous: AutoReviewOutput): boolean {
  const current = openIssues(candidate);
  const baseline = openIssues(previous);
  for (const severity of ["high", "medium", "low"]) {
    const delta = current.filter(item => item.severity === severity).length
      - baseline.filter(item => item.severity === severity).length;
    if (delta !== 0) return delta > 0;
  }
  return false;
}

/**
 * Only an automatic single-episode patch can rewrite the setting and outline. Capture their reviewed values
 * before the patch overwrites them. finishCall commits the retention decision and any restoration atomically.
 * Multi-episode runs need only the review key, since all their original episode stages are still present.
 */
function reviewSelection(run: AutoRunRecord, stages: readonly AutoStageRecord[], context: AutoCreationContext,
  review: AutoReviewOutput): { output: AutoReviewOutput; restore?: AutoReviewOutput["storyCheckpoint"] } {
  if (!autoUsesThreeRoundReview(run.input.promptVersion) || run.storySave !== "pending" || review.passed) {
    return { output: review };
  }
  const previous = context.reviews.at(-1);
  if (previous && regressed(review, previous.review)) {
    const stored = stages.find(item => item.stageKey === previous.stageKey)?.output as AutoReviewOutput;
    return { output: { ...review, retainedReviewKey: previous.stageKey }, restore: stored.storyCheckpoint };
  }
  if (run.input.episodeCount === 1 && context.bible && context.outline
    && run.revisionRoundsUsed < run.input.revisionRounds && autoCreationHasBudget(run.callCap, run.callsUsed, 2)) {
    return { output: { ...review, storyCheckpoint: { bible: context.bible, outline: context.outline } } };
  }
  return { output: review };
}

export interface AutoCreationEngineDeps {
  workspaceId: string;
  store: AutoCreationStore;
  providers: Record<TitleWritingProviderKey, WritingProviderConfig>;
  transport: WritingTransport;
  maxCallsPerDay: number;
  /** Reads public pages for a run that froze researchFetch = true. Absent: such pages are recorded as not read. */
  fetchPages?: (urls: readonly string[]) => Promise<FetchedPage[]>;
  /** The public URLs a run with researchFetch reads besides its own reference URLs (the official entries). */
  defaultResearchUrls?: readonly string[];
  adapters?: Readonly<Record<TitleWritingProviderKey, WritingAdapter>>;
  /** Only the runtime injects the real transport. No SDK calls without this explicit dependency. */
  sdkFetch?: typeof fetch;
  /** A feature run must resolve exactly its own frozen credential. */
  featureCredential?: (run: { id: string; providerKey: string; model: string }) => Promise<{ apiKey: string; url: string; models: readonly string[] } | null>;
  clock?: () => Date;
  executorId?: string;
  leaseMs?: number;
  timeoutMs?: number;
  send?: typeof sendWriting;
  onMembershipSignal?: (event: { runId: string; outcome: "unsent" | "unknown" | "sent" }) => Promise<void>;
}

/**
 * Drives automatic creation runs inside the API process: one stage per pass, each pass re-reading the stored run.
 * A completed stage is never sent again; an uncertain call stops the run for a person; a revision round is a new,
 * budgeted stage appended only after a review asked for it and only when the run's own call budget still covers it.
 */
export class AutoCreationEngine {
  readonly executorId: string;
  readonly workspaceId: string;
  private readonly running = new Set<string>();

  constructor(private readonly deps: AutoCreationEngineDeps) {
    this.executorId = deps.executorId ?? `auto-creation:${randomUUID()}`;
    this.workspaceId = deps.workspaceId;
  }

  private now(): Date {
    return this.deps.clock ? this.deps.clock() : new Date();
  }

  private lease(from: Date): string {
    return new Date(from.getTime() + (this.deps.leaseMs ?? AUTO_CREATION_LEASE_MS)).toISOString();
  }

  async drive(runId: string): Promise<void> {
    if (this.running.has(runId)) return;
    this.running.add(runId);
    try {
      const claimedAt = this.now();
      if (!await this.deps.store.claimRun(this.workspaceId, runId, this.executorId, claimedAt.toISOString(), this.lease(claimedAt))) return;
      while (await this.advance(runId)) {
        // One stage per pass.
      }
    } finally {
      this.running.delete(runId);
    }
  }

  async maintain(limit = 5): Promise<void> {
    const nowIso = this.now().toISOString();
    await this.deps.store.recoverExpired(this.workspaceId, nowIso);
    for (const runId of await this.deps.store.listClaimable(this.workspaceId, nowIso, limit)) await this.drive(runId);
  }

  private async finish(runId: string, state: Exclude<TitleWritingRunState, "running">, errorCode: string | null,
    quality?: Exclude<AutoCreationQuality, "pending">): Promise<false> {
    const bundle = this.deps.onMembershipSignal ? await this.deps.store.getRunById(this.workspaceId, runId) : null;
    const finished = await this.deps.store.finishRun(this.workspaceId, runId, this.executorId, state, errorCode, this.now().toISOString(), quality);
    if (finished && bundle && this.deps.onMembershipSignal) {
      await this.deps.onMembershipSignal({ runId, outcome: writingMembershipOutcome(bundle.calls) }).catch(() => undefined);
    }
    return false;
  }

  private async advance(runId: string): Promise<boolean> {
    const bundle = await this.deps.store.getRunById(this.workspaceId, runId);
    if (!bundle || bundle.run.workspaceId !== this.workspaceId || bundle.run.state !== "running" || bundle.run.executorId !== this.executorId) return false;
    const { run } = bundle;
    if (run.cancelRequestedAt !== null) return this.finish(runId, "canceled", null);
    const stages = [...bundle.stages].sort((a, b) => a.ordinal - b.ordinal);
    const anyCompleted = stages.some((stage) => stage.state === "completed" && stage.stageKey !== "sources");
    const next = stages.find((stage) => stage.state !== "completed");
    if (!next) return this.afterStages(bundle, stages);
    if (next.state === "unknown") return this.finish(runId, "needs_attention", next.errorCode ?? "uncertain_call");
    // The run keeps the bare rule; the stage and its call keep where it was (see autoErrorCodeWith).
    if (next.state === "rejected") return this.finish(runId, anyCompleted ? "partial" : "failed", next.errorCode === null ? null : autoErrorParts(next.errorCode).code);
    if (next.state === "reserved" || next.state === "submitted") return false;
    if (next.state === "canceled") return this.finish(runId, "canceled", null);
    if (next.stageKey === "sources") {
      // A run that froze a public page read is never completed without it: its reference URLs would silently go
      // missing from the sources. It stops before the snapshot, keeping its input, and continues once the read is back.
      if (run.input.researchFetch && !this.deps.fetchPages) return this.finish(runId, "needs_attention", "research_fetch_unavailable");
      const urls = run.input.researchFetch ? [...new Set([...(this.deps.defaultResearchUrls ?? []), ...run.input.referenceUrls])] : [];
      const pages = urls.length > 0 && this.deps.fetchPages ? await this.deps.fetchPages(urls) : [];
      const output = collectSources(run.input, pages, this.now().toISOString());
      return this.deps.store.completeLocalStage(this.workspaceId, runId, this.executorId, "sources", output, canonicalInputHash(output), this.now().toISOString());
    }
    if (isLegacyDeepseekRun(run.input)) return this.finish(runId, "needs_attention", "legacy_provider_run");
    if ((autoUsesThreeRoundReview(run.input.promptVersion) && !await this.deps.store.revisionStorageReady())
      || (autoUsesSelfCorrection(run.input.promptVersion) && !await this.deps.store.callBudgetStorageReady())) {
      return this.finish(runId, "needs_attention", "revision_storage_unavailable");
    }
    // Never another provider or model: the run's own, frozen ones, or nothing.
    const listed = providerConfigFor(this.deps.providers, run.input.providerKey);
    const ffApi = run.input.providerKey === FF_API_WRITING_PROVIDER_KEY;
    if (ffApi && (run.input.writingCredential !== "feature" || run.input.providerAdapter !== FF_API_WRITING_ADAPTER
      || !await this.deps.store.providerStorageReady(FF_API_WRITING_PROVIDER_KEY))) {
      return this.finish(runId, "needs_attention", "provider_unconfigured");
    }
    const adapter = ffApi ? ffApiWritingAdapter : listed ? (this.deps.adapters ?? WRITING_ADAPTERS)[listed.providerKey] : undefined;
    const bailian = run.input.providerKey === BAILIAN_WRITING_PROVIDER_KEY;
    const feature = adapter || bailian
      ? await this.deps.featureCredential?.({ id: run.id, providerKey: run.input.providerKey, model: run.input.model }) ?? null : null;
    const frozen = feature?.models.includes(run.input.model) && feature.apiKey ? feature : null;
    if (run.input.writingCredential === "feature" && !frozen) {
      return this.finish(runId, "needs_attention", "provider_unconfigured");
    }
    // FF only accepts the frozen task credential, model and exact gateway URL. Refuse before reserving a call.
    if (ffApi && (!frozen || frozen.url !== ffApiWritingAdapter.url || !ffApiKeySchema.safeParse(frozen.apiKey).success
      || !ffApiModelIdSchema.safeParse(run.input.model).success || run.input.model.includes(frozen.apiKey))) {
      return this.finish(runId, "needs_attention", "provider_unconfigured");
    }
    if (bailian && (run.input.writingCredential !== "feature" || run.input.providerAdapter !== BAILIAN_AI_SDK_ADAPTER
      || !this.deps.sdkFetch || !isBailianWritingKey(frozen?.apiKey) || !isBailianWritingModel(run.input.model)
      || !await this.deps.store.providerStorageReady(BAILIAN_WRITING_PROVIDER_KEY))) {
      return this.finish(runId, "needs_attention", "provider_unconfigured");
    }
    const provider = frozen ? { ...frozen, ok: true, workspaceId: null } : listed;
    if ((!bailian && !adapter) || !provider?.ok || !provider.models.includes(run.input.model)) {
      return this.finish(runId, "needs_attention", "provider_unconfigured");
    }
    const context = pendingContext(stages, run.input, next);
    const userBrief = context.userRevise;
    // The research contract is chosen by the run's own saved snapshot, never by the current options: without a valid
    // one nothing is reserved or sent, and no mode is assumed.
    const researchMode = autoResearchModeOf(context.sources);
    if (autoStageKind(next.stageKey) === "research" && (researchMode === null || !context.referenceCatalog)) {
      return this.finish(runId, "needs_attention", "research_sources_missing");
    }
    const prompt = pendingPrompt(run, next, context);
    if (prompt.system.length + prompt.user.length > AUTO_CREATION_PROMPT_MAX_CHARS) {
      return this.finish(runId, "needs_attention", "prompt_too_large");
    }
    // Research uses the saved catalog. Outline and revisions follow their frozen run's contracts.
    const schema = autoCreationJsonSchema(prompt.kind, run.input.episodeCount, prompt.kind === "research" ? researchMode : null,
      prompt.kind === "research" ? context.referenceCatalog ?? null : null, prompt.revisionReferences,
      autoCreationWritesStoryProse(run.input.promptVersion), Boolean(userBrief), run.input.promptVersion);
    const request = {
      model: run.input.model,
      system: prompt.system,
      user: prompt.user,
      schemaName: schema.name,
      jsonSchema: schema.schema,
      maxOutputTokens: run.input.maxOutputTokens,
    };
    const reservedAt = this.now();
    const call: AutoCallRecord = {
      id: randomUUID(),
      runId,
      workspaceId: this.workspaceId,
      stageKey: next.stageKey,
      attemptNo: next.attemptNo + 1,
      providerKey: run.input.providerKey,
      model: run.input.model,
      requestHash: adapter ? sha256(`${provider.url}\n${adapter.buildBody(request)}`)
        : sha256(JSON.stringify([sdkWritingChatUrl("bailian"), run.input.providerAdapter, request])),
      state: "reserved",
      executorId: this.executorId,
      providerRequestId: null,
      responseModel: null,
      usage: { status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null },
      errorCode: null,
      createdAt: reservedAt.toISOString(),
      finishedAt: null,
    };
    const reservation: AutoCallReservation = await this.deps.store.reserveCall(call, {
      sinceIso: new Date(reservedAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      maxCallsPerDay: this.deps.maxCallsPerDay,
    }, reservedAt.toISOString(), this.lease(reservedAt));
    if (reservation.kind === "lost") return false;
    if (reservation.kind === "canceled") return this.finish(runId, "canceled", null);
    if (reservation.kind === "blocked") return this.finish(runId, anyCompleted ? "partial" : "failed", reservation.code);
    const submittedAt = this.now();
    const submission = await this.deps.store.markCallSubmitted(this.workspaceId, call.id, this.executorId, submittedAt.toISOString(), this.lease(submittedAt));
    if (submission === "canceled") return this.finish(runId, "canceled", null);
    if (submission !== "submitted") return false;
    const options = { apiKey: provider.apiKey, request, ...(this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : {}) };
    const exchange = adapter
      ? await (this.deps.send ?? sendWriting)({ ...options, adapter, url: provider.url, workspaceId: provider.workspaceId, transport: this.deps.transport })
      : await sendAiSdkWriting({ ...options, kind: "bailian", fetchImpl: this.deps.sdkFetch });
    let patch: AutoCallFinish;
    const common = { providerRequestId: exchange.providerRequestId, responseModel: exchange.responseModel, usage: exchange.usage };
    // User-revise brief must survive reject/unknown so resume stays on the multi-artifact path.
    const preservedUserBrief = userBrief ? encodeUserReviseDepends(userBrief) : null;
    if (exchange.outcome === "answered" && exchange.content !== null) {
      const checked = validateAutoStageOutputWithRecovery(next.stageKey, exchange.content, run.input, context);
      if (checked.ok) {
        const selection = autoStageKind(next.stageKey) === "review"
          ? reviewSelection(run, stages, context, checked.output as AutoReviewOutput) : null;
        const output = selection?.output ?? checked.output;
        const story = selection?.restore ?? checked.userReviseApply;
        const companionStages = story ? [
          { stageKey: "bible", output: story.bible, outputHash: canonicalInputHash(story.bible) },
          { stageKey: "outline", output: story.outline, outputHash: canonicalInputHash(story.outline) },
        ] : undefined;
        const dependsOn = autoStageDependencies(next.stageKey, stages);
        // A review read the actual candidate, even when its transaction restores an earlier story.
        if (checked.userReviseApply) {
          for (const item of companionStages ?? []) dependsOn[item.stageKey] = item.outputHash;
        }
        patch = { state: "completed", errorCode: null, output, outputHash: canonicalInputHash(output), dependsOn,
          ...(checked.recovery ? { recovery: checked.recovery } : {}),
          ...(companionStages ? { companionStages } : {}),
          ...common };
        return this.deps.store.finishCall(this.workspaceId, call.id, this.executorId, patch, this.now().toISOString());
      }
      const errorCode = autoErrorCodeWith(checked.code, checked.field, checked.category, checked.semantic, checked.rule, checked.reason);
      const diagnostic = isAutoResearchRankingRejection(next.stageKey, "rejected", errorCode)
        ? readAutoResearchRejectionDiagnostic(checked.rejectionDiagnostic) : null;
      // An escaped key echo inside the answer's JSON could evade the transport's literal redaction.
      const rejectionDiagnostic = diagnostic && !exchange.content.replace(/\\u([0-9a-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).includes(provider.apiKey)
        ? diagnostic : null;
      // callsUsed is the snapshot before this attempt. Reserve the correction and every outstanding stage through review.
      const retryCorrection = call.attemptNo === 1 && automaticCorrectionHint(run, next, errorCode) !== null
        && autoCreationHasBudget(run.callCap, run.callsUsed, 1 + stages.filter(stage => stage.state !== "completed").length);
      patch = { state: "rejected", errorCode, output: null, outputHash: null, dependsOn: preservedUserBrief,
        ...(retryCorrection && { retryCorrection }),
        ...(rejectionDiagnostic ? { rejectionDiagnostic } : {}), ...common };
    } else {
      patch = { state: exchange.outcome === "unknown" ? "unknown" : "rejected", errorCode: exchange.errorCode ?? "invalid_output",
        output: null, outputHash: null, dependsOn: preservedUserBrief, ...common };
    }
    return this.deps.store.finishCall(this.workspaceId, call.id, this.executorId, patch, this.now().toISOString());
  }

  /**
   * Every stage completed; the last one is a review. Either a revision round is appended (blocking issues on
   * episodes, a round left, and the run's call budget covers the whole round), or the run is settled: the machine
   * draft is saved and the quality recorded. Exhausted rounds or budget leave quality at needs_work, never passed.
   */
  private async afterStages(bundle: AutoRunBundle, stages: readonly AutoStageRecord[]): Promise<boolean> {
    const { run } = bundle;
    const lastReviewStage = [...stages].reverse().find((stage) => autoStageKind(stage.stageKey) === "review");
    if (!lastReviewStage) return this.finish(run.id, "failed", "invalid_step");
    const review = lastReviewStage.output as AutoReviewOutput;
    const round = autoStageRound(lastReviewStage.stageKey)!;
    const quality: Exclude<AutoCreationQuality, "pending"> = review.passed ? "passed" : "needs_work";
    let errorCode: string | null = null;
    // Automatic rounds precede the first save attempt. After either a save or a human draft conflict,
    // result-page edits authorize only their quoted round. Keep the frozen pre-v20 continuation policy.
    const reviewedManualEdit = autoUsesActionableReview(run.input.promptVersion) && run.storySave !== "pending";
    if (review.retainedReviewKey) {
      // Repeating the same request against the same earlier draft could spend the remaining budget in a loop.
      errorCode = "revision_regressed";
    } else if (!review.passed && !reviewedManualEdit) {
      const story = automaticStoryRevision(run.input, review);
      const targets = story?.episodeTargets ?? revisionTargets(review, run.input.episodeCount);
      const roundsLeft = round <= run.input.revisionRounds && run.revisionRoundsUsed < round;
      // A story-frozen revision cannot fix a setting or outline problem, even if there are episode findings too.
      if (!story && blockingOutsideEpisodes(review)) {
        errorCode = "unrevisable_issues";
      } else if (targets.length > 0 && roundsLeft) {
        // The whole round must fit the run's own budget before any of it is planned.
        if (autoCreationHasBudget(run.callCap, run.callsUsed, targets.length + 1)) {
          const keys = [...targets.map((episodeNo) => `revise:${String(round)}:episode:${String(episodeNo)}`), `review:${String(round + 1)}`];
          return this.deps.store.appendRound(this.workspaceId, run.id, this.executorId, keys, round, this.now().toISOString());
        }
        errorCode = "revision_budget_exhausted";
      } else {
        errorCode = targets.length > 0 ? "revision_rounds_exhausted" : "unrevisable_issues";
      }
    }
    if (run.storySave === "saved") {
      const refreshedText = formatAutoStory(run.id, quality, autoContextFromStages(stages));
      if (refreshedText !== null) {
        const refreshed = await this.deps.store.refreshStoryDraft(this.workspaceId, run.id, this.executorId, refreshedText, quality, this.now().toISOString());
        if (refreshed === "lost") return false;
        if (refreshed === "conflict") return this.finish(run.id, "completed", "story_update_conflict", quality);
      }
      return this.finish(run.id, "completed", errorCode, quality);
    }
    if (run.storySave === "conflict") return this.finish(run.id, "needs_attention", "story_conflict", reviewedManualEdit ? quality : undefined);
    const text = formatAutoStory(run.id, quality, autoContextFromStages(stages));
    if (text === null) return this.finish(run.id, "needs_attention", "story_too_large", quality);
    const saved = await this.deps.store.saveStory(this.workspaceId, run.id, this.executorId, text, quality, this.now().toISOString());
    if (saved === "lost") return false;
    if (saved === "conflict") return this.finish(run.id, "needs_attention", "story_conflict");
    return this.finish(run.id, "completed", errorCode);
  }
}

// ---------------------------------------------------------------------------------------------------------------

interface MemoryAutoProject {
  workspaceId: string;
  episodeCount: number;
  stories: Array<{ id: string; text: string; reviewStatus: "DRAFT" | "APPROVED"; createdBy: string }>;
  currentStoryId: string | null;
  approvedStoryId: string | null;
  episodes: Map<number, { id: string; currentScriptId: string | null; scripts: Array<{ id: string; text: string; createdBy: string }> }>;
}

function expired(leaseUntil: string | null, nowIso: string): boolean {
  return leaseUntil === null || leaseUntil <= nowIso;
}

/** In-process store for tests: each method reads and writes without an await in between. */
export class InMemoryAutoCreationStore implements AutoCreationStore {
  readonly runs: AutoRunRecord[] = [];
  readonly stages: AutoStageRecord[] = [];
  readonly calls: AutoCallRecord[] = [];
  readonly resumes: Array<{ runId: string; key: string; requestHash: string }> = [];
  readonly projects = new Map<string, MemoryAutoProject>();
  /** Calls of title writing and online candidates in the same workspace (the shared daily cap). */
  readonly otherCalls: Array<{ workspaceId: string; createdAt: string }> = [];
  /** Projects with a running title writing run. */
  readonly titleRunning = new Map<string, string>();
  ready = true;

  addProject(workspaceId: string, projectId: string, episodeCount = 1): MemoryAutoProject {
    const project: MemoryAutoProject = { workspaceId, episodeCount, stories: [], currentStoryId: null, approvedStoryId: null, episodes: new Map() };
    this.projects.set(projectId, project);
    return project;
  }

  approveCurrentStory(projectId: string): void {
    const project = this.projects.get(projectId)!;
    const story = project.stories.find((item) => item.id === project.currentStoryId)!;
    story.reviewStatus = "APPROVED";
    project.approvedStoryId = story.id;
    for (let episodeNo = 1; episodeNo <= project.episodeCount; episodeNo += 1) {
      if (!project.episodes.has(episodeNo)) project.episodes.set(episodeNo, { id: randomUUID(), currentScriptId: null, scripts: [] });
    }
  }

  writeHumanStory(projectId: string, text: string): string {
    const project = this.projects.get(projectId)!;
    const id = randomUUID();
    project.stories.push({ id, text, reviewStatus: "DRAFT", createdBy: "person" });
    project.currentStoryId = id;
    return id;
  }

  writeHumanScript(projectId: string, episodeNo: number, text: string): void {
    const episode = this.projects.get(projectId)!.episodes.get(episodeNo)!;
    const id = randomUUID();
    episode.scripts.push({ id, text, createdBy: "person" });
    episode.currentScriptId = id;
  }

  private bundle(run: AutoRunRecord): AutoRunBundle {
    return structuredClone({ run, stages: this.stages.filter((stage) => stage.runId === run.id), calls: this.calls.filter((call) => call.runId === run.id) });
  }

  private run(runId: string): AutoRunRecord {
    const run = this.runs.find((item) => item.id === runId);
    if (!run) throw new Error("run not found");
    return run;
  }

  private stage(runId: string, stageKey: string): AutoStageRecord {
    const stage = this.stages.find((item) => item.runId === runId && item.stageKey === stageKey);
    if (!stage) throw new Error("stage not found");
    return stage;
  }

  private owns(run: AutoRunRecord, workspaceId: string, executorId: string, nowIso: string): boolean {
    return run.workspaceId === workspaceId && run.state === "running" && run.executorId === executorId && !expired(run.leaseUntil, nowIso);
  }

  private recent(workspaceId: string, sinceIso: string): number {
    return this.calls.filter((call) => call.workspaceId === workspaceId && call.createdAt >= sinceIso).length
      + this.otherCalls.filter((call) => call.workspaceId === workspaceId && call.createdAt >= sinceIso).length;
  }

  async storageReady(): Promise<boolean> {
    return this.ready;
  }

  async revisionStorageReady(): Promise<boolean> {
    return this.storageReady();
  }

  async callBudgetStorageReady(): Promise<boolean> {
    return this.storageReady();
  }

  async providerStorageReady(): Promise<boolean> {
    return this.ready;
  }

  async findRunByKey(workspaceId: string, actorId: string, idempotencyKey: string): Promise<AutoRunBundle | null> {
    const run = this.runs.find((item) => item.workspaceId === workspaceId && item.actorId === actorId && item.idempotencyKey === idempotencyKey);
    return run ? this.bundle(run) : null;
  }

  async createRun(run: AutoRunRecord, stageKeys: readonly string[], limits: { maxActiveRuns: number; sinceIso: string; maxCallsPerDay: number; requiredCalls: number }): Promise<AutoRunCreation> {
    const existing = this.runs.find((item) => item.workspaceId === run.workspaceId && item.actorId === run.actorId && item.idempotencyKey === run.idempotencyKey);
    if (existing) return { kind: existing.inputHash === run.inputHash && existing.projectId === run.projectId ? "existing" : "conflict", bundle: this.bundle(existing) };
    const sameProject = this.runs.find((item) => item.projectId === run.projectId && item.state === "running");
    if (sameProject) return { kind: "active", runKind: "auto", runId: sameProject.id };
    const title = this.titleRunning.get(run.projectId);
    if (title) return { kind: "active", runKind: "title", runId: title };
    const project = this.projects.get(run.projectId);
    if (!project || project.currentStoryId !== null || this.runs.some((item) => item.projectId === run.projectId)) return { kind: "project_not_empty" };
    const active = this.runs.filter((item) => item.workspaceId === run.workspaceId && item.state === "running").length + this.titleRunning.size;
    if (active >= limits.maxActiveRuns) return { kind: "blocked", code: "AUTO_CREATION_ACTIVE_RUN_CAP" };
    const remainingCalls = Math.max(0, limits.maxCallsPerDay - this.recent(run.workspaceId, limits.sinceIso));
    if (remainingCalls < limits.requiredCalls) return { kind: "blocked", code: "AUTO_CREATION_DAILY_QUOTA_LOW", requiredCalls: limits.requiredCalls, remainingCalls };
    this.runs.push(structuredClone(run));
    stageKeys.forEach((stageKey, ordinal) => this.stages.push({
      runId: run.id, stageKey, ordinal, state: "pending", attemptNo: 0, errorCode: null, output: null, outputHash: null, dependsOn: null,
      scriptSave: autoStageKind(stageKey) === "episode" ? "pending" : null, scriptRevisionId: null, updatedAt: run.createdAt,
    }));
    return { kind: "created", bundle: this.bundle(this.run(run.id)) };
  }

  async getRun(workspaceId: string, projectId: string, runId: string): Promise<AutoRunBundle | null> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId && item.projectId === projectId);
    return run ? this.bundle(run) : null;
  }

  async getRunById(workspaceId: string, runId: string): Promise<AutoRunBundle | null> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId);
    return run ? this.bundle(run) : null;
  }

  async latestRun(workspaceId: string, projectId: string): Promise<AutoRunBundle | null> {
    const run = this.runs.filter((item) => item.workspaceId === workspaceId && item.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
    return run ? this.bundle(run) : null;
  }

  async claimRun(workspaceId: string, runId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<boolean> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId);
    if (!run || run.state !== "running") return false;
    if (run.executorId !== null && run.executorId !== executorId && !expired(run.leaseUntil, nowIso)) return false;
    if (run.executorId !== executorId && this.calls.some((call) => call.runId === runId && (call.state === "reserved" || call.state === "submitted"))) return false;
    Object.assign(run, { executorId, leaseUntil, updatedAt: nowIso });
    return true;
  }

  async completeLocalStage(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean> {
    const run = this.run(runId);
    if (!this.owns(run, workspaceId, executorId, nowIso)) return false;
    const stage = this.stage(runId, stageKey);
    if (stage.state !== "pending") return false;
    Object.assign(stage, { state: "completed", output: structuredClone(output), outputHash, dependsOn: {}, updatedAt: nowIso });
    run.updatedAt = nowIso;
    return true;
  }

  async appendRound(workspaceId: string, runId: string, executorId: string, stageKeys: readonly string[], round: number, nowIso: string): Promise<boolean> {
    const run = this.run(runId);
    if (!this.owns(run, workspaceId, executorId, nowIso) || run.revisionRoundsUsed !== round - 1) return false;
    const mine = this.stages.filter((stage) => stage.runId === runId);
    if (mine.some((stage) => stage.state !== "completed")) return false;
    let ordinal = Math.max(...mine.map((stage) => stage.ordinal)) + 1;
    for (const stageKey of stageKeys) {
      this.stages.push({ runId, stageKey, ordinal, state: "pending", attemptNo: 0, errorCode: null, output: null, outputHash: null,
        dependsOn: null, scriptSave: null, scriptRevisionId: null, updatedAt: nowIso });
      ordinal += 1;
    }
    Object.assign(run, { revisionRoundsUsed: round, updatedAt: nowIso });
    return true;
  }

  async reserveCall(call: AutoCallRecord, limits: { sinceIso: string; maxCallsPerDay: number }, nowIso: string, leaseUntil: string): Promise<AutoCallReservation> {
    const run = this.run(call.runId);
    if (!this.owns(run, call.workspaceId, call.executorId, nowIso)) return { kind: "lost" };
    if (run.cancelRequestedAt !== null) return { kind: "canceled" };
    if (!autoCreationHasBudget(run.callCap, run.callsUsed)) return { kind: "blocked", code: "AUTO_CREATION_RUN_CAP" };
    if (this.recent(call.workspaceId, limits.sinceIso) >= limits.maxCallsPerDay) return { kind: "blocked", code: "AUTO_CREATION_DAILY_CAP" };
    const stage = this.stage(call.runId, call.stageKey);
    if (stage.state !== "pending" || stage.attemptNo + 1 !== call.attemptNo) return { kind: "lost" };
    this.calls.push(structuredClone(call));
    Object.assign(stage, { state: "reserved", attemptNo: call.attemptNo, errorCode: null, updatedAt: nowIso });
    Object.assign(run, { callsUsed: run.callsUsed + 1, leaseUntil, updatedAt: nowIso });
    return { kind: "reserved" };
  }

  async markCallSubmitted(workspaceId: string, callId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<"submitted" | "canceled" | "lost"> {
    const call = this.calls.find((item) => item.id === callId);
    if (!call) return "lost";
    const run = this.run(call.runId);
    if (call.state !== "reserved" || call.executorId !== executorId || !this.owns(run, workspaceId, executorId, nowIso)) return "lost";
    const stage = this.stage(call.runId, call.stageKey);
    if (run.cancelRequestedAt !== null) {
      Object.assign(call, { state: "rejected", errorCode: TITLE_WRITING_CANCELED_BEFORE_SEND, finishedAt: nowIso });
      Object.assign(stage, { state: "canceled", updatedAt: nowIso });
      return "canceled";
    }
    call.state = "submitted";
    Object.assign(stage, { state: "submitted", updatedAt: nowIso });
    Object.assign(run, { leaseUntil, updatedAt: nowIso });
    return "submitted";
  }

  async finishCall(workspaceId: string, callId: string, executorId: string, patch: AutoCallFinish, nowIso: string): Promise<boolean> {
    const call = this.calls.find((item) => item.id === callId);
    if (!call) return false;
    const run = this.run(call.runId);
    if (run.workspaceId !== workspaceId || call.state !== "submitted" || call.executorId !== executorId || run.executorId !== executorId) return false;
    if (patch.state === "completed" && patch.companionStages) {
      for (const companion of patch.companionStages) {
        const target = this.stage(call.runId, companion.stageKey);
        if (target.state !== "completed") return false;
      }
      // Persist synced bible/outline before marking the revise stage complete so a mid-write crash cannot leave
      // a completed round with stale companions.
      for (const companion of patch.companionStages) {
        const target = this.stage(call.runId, companion.stageKey);
        const bibleHash = patch.companionStages.find(item => item.stageKey === "bible")?.outputHash ?? patch.dependsOn?.bible;
        if (companion.stageKey === "outline" && bibleHash) {
          target.dependsOn = { ...target.dependsOn, bible: bibleHash };
        }
        Object.assign(target, { output: structuredClone(companion.output), outputHash: companion.outputHash, updatedAt: nowIso });
      }
    }
    Object.assign(call, { state: patch.state, errorCode: patch.errorCode, providerRequestId: patch.providerRequestId, responseModel: patch.responseModel,
      usage: patch.usage, finishedAt: nowIso });
    const stage = this.stage(call.runId, call.stageKey);
    const rejectionDiagnostic = isAutoResearchRankingRejection(call.stageKey, patch.state, patch.errorCode)
      ? readAutoResearchRejectionDiagnostic(patch.rejectionDiagnostic) : null;
    const recovery = readAutoStageRecovery(call.stageKey, patch.state, patch.output, patch.recovery);
    delete stage.rejectionDiagnostic;
    delete stage.recovery;
    Object.assign(stage, { state: patch.state === "rejected" && patch.retryCorrection ? "pending" : patch.state,
      errorCode: patch.errorCode, output: structuredClone(patch.output),
      ...(rejectionDiagnostic ? { rejectionDiagnostic } : {}),
      ...(recovery ? { recovery } : {}),
      outputHash: patch.outputHash, dependsOn: patch.dependsOn, updatedAt: nowIso });
    run.updatedAt = nowIso;
    return true;
  }

  async saveStory(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost"> {
    const run = this.run(runId);
    if (!this.owns(run, workspaceId, executorId, nowIso)) return "lost";
    if (run.storySave === "saved") return "saved";
    const project = this.projects.get(run.projectId)!;
    if (project.currentStoryId !== null) {
      Object.assign(run, { storySave: "conflict", quality, updatedAt: nowIso });
      return "conflict";
    }
    const id = randomUUID();
    project.stories.push({ id, text: storyText, reviewStatus: "DRAFT", createdBy: `auto-creation:${runId}` });
    project.currentStoryId = id;
    Object.assign(run, { storySave: "saved", storyRevisionId: id, quality, updatedAt: nowIso });
    return "saved";
  }

  async finishRun(workspaceId: string, runId: string, executorId: string, state: Exclude<TitleWritingRunState, "running">, errorCode: string | null, nowIso: string, quality?: Exclude<AutoCreationQuality, "pending">): Promise<boolean> {
    const run = this.run(runId);
    if (run.workspaceId !== workspaceId || run.state !== "running" || run.executorId !== executorId) return false;
    if (state === "canceled") {
      for (const stage of this.stages.filter((item) => item.runId === runId && item.state === "pending")) Object.assign(stage, { state: "canceled", updatedAt: nowIso });
    }
    Object.assign(run, { state, errorCode, executorId: null, leaseUntil: null, updatedAt: nowIso, ...(quality ? { quality } : {}) });
    return true;
  }

  async requestCancel(workspaceId: string, projectId: string, runId: string, nowIso: string): Promise<AutoRunBundle | null> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId && item.projectId === projectId);
    if (!run) return null;
    if (run.state === "running" && run.cancelRequestedAt === null) Object.assign(run, { cancelRequestedAt: nowIso, updatedAt: nowIso });
    return this.bundle(run);
  }

  async prepareUserRevise(workspaceId: string, projectId: string, runId: string, request: {
    resumeKey: string; requestHash: string; confirmedCallIds: readonly string[]; maxActiveRuns: number; providerReady: boolean;
    findingIds: readonly string[]; instruction: string; stageKeys: readonly string[]; round: number; briefDepends: Record<string, string>;
  }, nowIso: string): Promise<AutoUserRevisePreparation> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId && item.projectId === projectId);
    if (!run) return { kind: "not_found" };
    const previous = this.resumes.find((item) => item.runId === runId && item.key === request.resumeKey);
    if (previous) return previous.requestHash === request.requestHash ? { kind: "replayed", bundle: this.bundle(run) } : { kind: "key_conflict" };
    if (run.state === "running") return { kind: "active" };
    if (this.titleRunning.has(projectId)) return { kind: "active" };
    if (this.runs.filter((item) => item.workspaceId === workspaceId && item.state === "running").length + this.titleRunning.size >= request.maxActiveRuns) {
      return { kind: "active_cap" };
    }
    const stages = this.stages.filter((item) => item.runId === runId);
    if (!stages.every((stage) => stage.state === "completed")) return { kind: "not_eligible" };
    if (run.revisionRoundsUsed !== request.round - 1) return { kind: "rounds_exhausted" };
    if (!autoCreationHasBudget(run.callCap, run.callsUsed, request.stageKeys.length)) return { kind: "budget_exhausted" };
    if (!request.providerReady) return { kind: "provider_unconfigured" };
    const uncertain = autoUncertainCallIds(stages, this.calls.filter((item) => item.runId === runId));
    const confirmed = [...request.confirmedCallIds].sort();
    if (uncertain.length > 0 && confirmed.length === 0) return { kind: "needs_confirmation" };
    if (uncertain.length !== confirmed.length || uncertain.some((id, index) => id !== confirmed[index])) return { kind: "stale_confirmation" };
    this.resumes.push({ runId, key: request.resumeKey, requestHash: request.requestHash });
    let ordinal = Math.max(...stages.map((stage) => stage.ordinal)) + 1;
    for (const stageKey of request.stageKeys) {
      this.stages.push({
        runId, stageKey, ordinal, state: "pending", attemptNo: 0, errorCode: null, output: null, outputHash: null,
        dependsOn: stageKey.startsWith("revise:") ? { ...request.briefDepends } : null,
        scriptSave: null, scriptRevisionId: null, updatedAt: nowIso,
      });
      ordinal += 1;
    }
    Object.assign(run, {
      state: "running", errorCode: null, cancelRequestedAt: null, executorId: null, leaseUntil: null,
      revisionRoundsUsed: request.round, quality: "pending", updatedAt: nowIso,
    });
    return { kind: "ok", bundle: this.bundle(run) };
  }

  async replaceCompletedStageOutput(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean> {
    const run = this.run(runId);
    if (!this.owns(run, workspaceId, executorId, nowIso)) return false;
    const stage = this.stage(runId, stageKey);
    if (stage.state !== "completed") return false;
    Object.assign(stage, { output: structuredClone(output), outputHash, updatedAt: nowIso });
    run.updatedAt = nowIso;
    return true;
  }

  async peekResume(workspaceId: string, runId: string, resumeKey: string): Promise<{ requestHash: string } | null> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId);
    if (!run) return null;
    const previous = this.resumes.find((item) => item.runId === runId && item.key === resumeKey);
    return previous ? { requestHash: previous.requestHash } : null;
  }

  async refreshStoryDraft(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost" | "unchanged"> {
    const run = this.run(runId);
    if (!this.owns(run, workspaceId, executorId, nowIso)) return "lost";
    if (run.storySave !== "saved" || run.storyRevisionId === null) return "unchanged";
    const project = this.projects.get(run.projectId)!;
    const current = project.stories.find((story) => story.id === project.currentStoryId);
    if (!current || current.id !== run.storyRevisionId || current.reviewStatus !== "DRAFT"
      || current.createdBy !== `auto-creation:${runId}`) {
      // Invalidate same-version claim so placeScripts cannot treat the new package as the old reviewed story.
      Object.assign(run, { storySave: "conflict", quality, updatedAt: nowIso });
      return "conflict";
    }
    if (current.text === storyText) {
      Object.assign(run, { quality, updatedAt: nowIso });
      return "unchanged";
    }
    const id = randomUUID();
    project.stories.push({ id, text: storyText, reviewStatus: "DRAFT", createdBy: `auto-creation:${runId}` });
    project.currentStoryId = id;
    Object.assign(run, { storyRevisionId: id, quality, updatedAt: nowIso });
    return "saved";
  }

  async prepareResume(workspaceId: string, projectId: string, runId: string, request: AutoResumeRequest, nowIso: string): Promise<AutoResumePreparation> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId && item.projectId === projectId);
    if (!run) return { kind: "not_found" };
    const previous = this.resumes.find((item) => item.runId === runId && item.key === request.resumeKey);
    if (previous) return previous.requestHash === request.requestHash ? { kind: "replayed", bundle: this.bundle(run) } : { kind: "key_conflict" };
    if (run.state === "running") return { kind: "active" };
    if (run.state === "completed") return { kind: "not_resumable" };
    // Never alongside a title writing run on the same work.
    if (this.titleRunning.has(projectId)) return { kind: "active" };
    if (this.runs.filter((item) => item.workspaceId === workspaceId && item.state === "running").length + this.titleRunning.size >= request.maxActiveRuns) return { kind: "active_cap" };
    const stages = this.stages.filter((item) => item.runId === runId);
    const uncertain = autoUncertainCallIds(stages, this.calls.filter((item) => item.runId === runId));
    const confirmed = [...request.confirmedCallIds].sort();
    if (uncertain.length > 0 && confirmed.length === 0) return { kind: "needs_confirmation" };
    if (uncertain.length !== confirmed.length || uncertain.some((id, index) => id !== confirmed[index])) return { kind: "stale_confirmation" };
    const redo = stages.filter((stage) => stage.state === "unknown" || stage.state === "rejected" || stage.state === "canceled");
    if (redo.length === 0 && (run.storySave !== "pending" || autoRunSettledForGood(run, stages))) return { kind: "not_resumable" };
    if (request.blocked) return { kind: "blocked" };
    const sends = redo.some((stage) => stage.stageKey !== "sources") || stages.some((stage) => stage.state === "pending" && stage.stageKey !== "sources");
    if (sends && !request.providerReady) return { kind: "provider_unconfigured" };
    if (sends && !autoCreationHasBudget(run.callCap, run.callsUsed)) return { kind: "budget_exhausted" };
    if (sends && request.reserveForSend) {
      const denial = await request.reserveForSend();
      if (denial) return { kind: "quota_denied", denial };
    }
    this.resumes.push({ runId, key: request.resumeKey, requestHash: request.requestHash });
    for (const stage of redo) {
      delete stage.rejectionDiagnostic;
      delete stage.recovery;
      Object.assign(stage, { state: "pending", updatedAt: nowIso });
    }
    Object.assign(run, { state: "running", errorCode: null, cancelRequestedAt: null, executorId: null, leaseUntil: null, updatedAt: nowIso });
    return { kind: "ok", bundle: this.bundle(run) };
  }

  async recoverExpired(workspaceId: string, nowIso: string): Promise<number> {
    let recovered = 0;
    for (const run of this.runs) {
      if (run.workspaceId !== workspaceId || run.state !== "running" || run.executorId === null || !expired(run.leaseUntil, nowIso)) continue;
      recovered += 1;
      let uncertain = false;
      for (const call of this.calls.filter((item) => item.runId === run.id)) {
        const stage = this.stage(run.id, call.stageKey);
        if (call.state === "reserved") {
          Object.assign(call, { state: "rejected", errorCode: TITLE_WRITING_LOST_BEFORE_SEND, finishedAt: nowIso });
          Object.assign(stage, { state: "pending", updatedAt: nowIso });
        } else if (call.state === "submitted") {
          Object.assign(call, { state: "unknown", errorCode: TITLE_WRITING_LOST_AFTER_SEND, finishedAt: nowIso });
          Object.assign(stage, { state: "unknown", errorCode: TITLE_WRITING_LOST_AFTER_SEND, updatedAt: nowIso });
          uncertain = true;
        }
      }
      Object.assign(run, uncertain
        ? { state: "needs_attention", errorCode: TITLE_WRITING_LOST_AFTER_SEND, executorId: null, leaseUntil: null, updatedAt: nowIso }
        : { executorId: null, leaseUntil: null, updatedAt: nowIso });
    }
    return recovered;
  }

  async listClaimable(workspaceId: string, nowIso: string, limit: number): Promise<string[]> {
    return this.runs.filter((run) => run.workspaceId === workspaceId && run.state === "running" && (run.executorId === null || expired(run.leaseUntil, nowIso)))
      .slice(0, limit).map((run) => run.id);
  }

  async placeScripts(workspaceId: string, projectId: string, runId: string, scripts: ReadonlyArray<{ episodeNo: number; stageKey: string; text: string }>, options: { acceptStoryChanged: boolean }, actorId: string, nowIso: string): Promise<AutoScriptPlacement> {
    const run = this.runs.find((item) => item.id === runId && item.workspaceId === workspaceId && item.projectId === projectId);
    if (!run) return { kind: "not_found" };
    // Only a complete package (every stage, the final review included) is ever placed.
    if (run.state === "running" || scripts.length !== run.input.episodeCount
      || !autoPackageComplete(this.stages.filter((stage) => stage.runId === runId))) return { kind: "not_ready" };
    const project = this.projects.get(projectId)!;
    // Only story_update_conflict (revise finished; package ≠ saved/reviewed story) may place after explicit ack.
    // Initial story_conflict (run never saved its story) stays on story_not_saved even with acceptStoryChanged.
    if (run.errorCode === "story_update_conflict") {
      if (!options.acceptStoryChanged) return { kind: "story_changed" };
      // Explicit ack: still require an approved current story, then place against it.
      if (!project.approvedStoryId || project.currentStoryId !== project.approvedStoryId) return { kind: "story_not_approved" };
    } else {
      // The run's own story must have been saved; accepting a later edit never stands in for that story.
      if (run.storySave !== "saved" || run.storyRevisionId === null || !project.stories.some((story) => story.id === run.storyRevisionId)) {
        return { kind: "story_not_saved" };
      }
      if (!project.approvedStoryId || project.currentStoryId !== project.approvedStoryId) return { kind: "story_not_approved" };
      if (project.approvedStoryId !== run.storyRevisionId && !options.acceptStoryChanged) return { kind: "story_changed" };
    }
    if (project.episodeCount !== run.input.episodeCount || project.episodes.size !== run.input.episodeCount) return { kind: "plan_mismatch" };
    for (const script of scripts) {
      const episode = project.episodes.get(script.episodeNo)!;
      const stage = this.stage(runId, `episode:${String(script.episodeNo)}`);
      if (stage.scriptSave === "saved") continue;
      if (episode.currentScriptId !== null) {
        Object.assign(stage, { scriptSave: "conflict", updatedAt: nowIso });
        continue;
      }
      const id = randomUUID();
      episode.scripts.push({ id, text: script.text, createdBy: actorId });
      episode.currentScriptId = id;
      Object.assign(stage, { scriptSave: "saved", scriptRevisionId: id, updatedAt: nowIso });
    }
    run.updatedAt = nowIso;
    return { kind: "ok", bundle: this.bundle(run) };
  }
}
