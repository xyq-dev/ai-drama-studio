import { offeredWritingProviders, retiredChannel } from "./writing-channels";
import {
  AUTO_CREATION_DEFAULT_EPISODES,
  AUTO_CREATION_DEFAULT_SECONDS,
  AUTO_CREATION_MAX_REVISION_ROUNDS,
  AUTO_CREATION_PROMPT_MAX_CHARS,
  autoUsesThreeRoundReview,
  autoUsesSelfCorrection,
  FF_API_BASE_URL,
  FF_API_WRITING_ADAPTER,
  ffApiKeySchema,
  ffApiModelIdSchema,
  TITLE_WRITING_EPISODE_SECONDS_CHOICES,
  TITLE_WRITING_MAX_EPISODES,
  TITLE_WRITING_MIN_EPISODES,
  TITLE_WRITING_PROVIDER_PREFERENCE,
  autoCreationHardCap,
  autoCreationInitialStageKeys,
  autoCreationMaxRevisionRounds,
  autoCreationNormalCalls,
  autoCreationPlaceSchema,
  autoCreationResumeSchema,
  autoCreationStartSchema,
  autoCreationUserReviseSchema,
  isActiveTitleWritingProvider,
  storedTitleWritingProviderLabel,
  type AutoCreationFrozenInput,
  type FrozenWritingProviderAdapter,
  isLegacyDeepseekRun,
  type AutoCreationOptionsView, type WritingAvailability, type WritingQuotaSettings,
  type AutoCreationStore,
  type AutoRunBundle,
  type TitleWritingProviderKey,
} from "@ai-drama/contracts";
import type { RuntimeStore } from "@ai-drama/database";
import {
  builtInSources,
  autoPackageJson,
  autoPackageMarkdown,
  encodeUserReviseDepends,
  planAutoUserRevise,
} from "@ai-drama/domain";
import {
  TEXT_WRITING_MAX_OUTPUT_TOKENS,
  WRITING_ADAPTERS,
  autoResumeBlock,
  autoRunView,
  autoScriptsOf,
  hashAutoResume,
  hashAutoUserRevise,
  newAutoRun,
  providerConfigFor,
  urlProblem,
  type AutoCreationEngine,
  type WritingProviderConfig,
} from "@ai-drama/providers";
import { asProof, platformCreationAllowed, operatorConfigured, type OperatorProof } from "./operator-access";
import type { StudioContext } from "./studio.service";
import { PROVIDER_MIGRATION_GAP } from "./title-writing.service";

import { installedCreatorMembership, openCreatorHold, writingResumeQuotaCheck } from "../membership/creator-task-guard";
import type { MembershipStore } from "../membership/membership-store";

export interface AutoCreationDependencies {
  creatorMembership?: MembershipStore;
  workspaceId: string;
  /** Title writing is active (its switch and production authorization) and AUTO_CREATION_ENABLED is true. */
  enabled: boolean;
  disabledReasons?: AutoCreationOptionsView["disabledReasons"];
  operatorToken: string | null;
  siteOperator?: boolean;
  defaultProvider: TitleWritingProviderKey | null;
  providers: Record<TitleWritingProviderKey, WritingProviderConfig>;
  store: AutoCreationStore;
  engine: Pick<AutoCreationEngine, "workspaceId" | "executorId" | "drive" | "maintain">;
  projects: Pick<RuntimeStore, "getProject" | "getProjectEpisodePlan" | "episodePlanReady">;
  quotaPreview?: (required: number) => Promise<{ policy: WritingQuotaSettings; availability: WritingAvailability }>;
  maxCallsPerDay: number;
  maxActiveRuns: number;
  research: { fetchEnabled: boolean; allowedHosts: readonly string[] };
  configurationPending?: () => Promise<boolean>;
  /**
   * Enabled admin writing config for new tasks. A null result keeps the process default.
   * An unavailable lock is refused. It is never replaced by another model.
   */
  featureWritingLock?: () => Promise<{
    providerKey: TitleWritingProviderKey | "bailian" | "ff-api";
    model: string;
    configVersion: string;
    credentialRef?: string;
    apiKey?: string;
    modelUnavailable?: boolean;
    providerAdapter?: FrozenWritingProviderAdapter;
  } | null>;
  featureWritingCommit?: (input: {
    runId: string;
    projectId: string;
    providerKey: TitleWritingProviderKey | "bailian" | "ff-api";
    model: string;
    configVersion: string;
    credentialRef: string;
  }) => Promise<void>;
  /** The credential frozen on an existing feature run. A missing snapshot is not replaced by the process key. */
  featureCredential?: (run: { id: string; providerKey: string; model: string }) => Promise<{ apiKey: string; url: string; models: readonly string[] } | null>;
  clock?: () => Date;
  schedule?: (work: () => Promise<void>) => void;
}

export interface AutoCreationResult {
  status: number;
  body: unknown;
  /** Set for a package download: the body is this text with this type and file name. */
  download?: { contentType: string; fileName: string; text: string };
}

type WritingLock = Awaited<ReturnType<NonNullable<AutoCreationDependencies["featureWritingLock"]>>>;
const REVISION_STORAGE_GAP = "编剧修订的存储尚未就绪，请联系管理员检查数据库迁移。";
const FF_STORAGE_GAP = "FF API 自动创作的存储尚未就绪，请联系管理员检查数据库迁移。";

function validFfModel(apiKey: string | undefined, model: string): boolean {
  return Boolean(apiKey && ffApiKeySchema.safeParse(apiKey).success && ffApiModelIdSchema.safeParse(model).success
    && !model.includes(apiKey));
}

const MESSAGES: Record<string, string> = {
  AUTO_CREATION_DISABLED: "AI 自动创作没有开启。原有的 AI 一键创作和手动创作不受影响。",
  AUTO_CREATION_FORBIDDEN: "没有调用权限（需要管理员登录，或在未启用站点登录时提供正确的操作者令牌），没有启动任何调用。",
  AUTO_CREATION_STORAGE_UNAVAILABLE: "AI 自动创作的数据库迁移（20261019000100_auto_creation）还没有执行，没有创建任务，也没有发出调用。",
  AUTO_CREATION_EPISODE_PLAN_UNAVAILABLE: "集数设置的数据库迁移还没有执行，没有启动任何调用。",
  AUTO_CREATION_PLAN_REQUIRED: "这部作品没有集数和时长设置，AI 自动创作只用于新建的、带集数设置的作品。",
  AUTO_CREATION_PLAN_MISMATCH: "请求的集数或时长和作品的设置不一致，没有发出任何调用。",
  AUTO_CREATION_SERIES_PROJECT: "这是系列编剧作品，请在系列编剧页面继续；AI 自动创作只用于 1–6 集的短剧作品，没有发出任何调用。",
  AUTO_CREATION_PROJECT_NOT_EMPTY: "这部作品已经有故事或已经做过自动创作，不会覆盖。请新建作品再开始。",
  AUTO_CREATION_PROVIDER_UNCONFIGURED: "所选（或默认）模型服务现在不可用，没有发出调用，也不会自动改用其他模型服务。",
  AUTO_CREATION_PROVIDER_RETIRED: "这个模型服务已经退役，不能再发起新的创作。",
  AUTO_CREATION_MODEL_UNAVAILABLE: "当前启用的编剧模型不可用，没有改用其他模型，也没有发出调用。",
  AUTO_CREATION_BUDGET_TOO_LOW: "调用预算少于正常完成所需的次数，没有创建任务，也没有发出任何调用。",
  AUTO_CREATION_BUDGET_TOO_HIGH: "调用预算超过了这次创作允许的最坏上限。",
  AUTO_CREATION_DAILY_QUOTA_LOW: "最近 24 小时剩余的调用次数不够完成这次创作的正常流程，没有创建任务，也没有发出任何调用。",
  AUTO_CREATION_ACTIVE_RUN_CAP: "同时进行的 AI 创作已达管理员设置的上限，请等当前创作结束。没有创建任务。",
  AUTO_CREATION_RUN_ACTIVE: "这部作品已有一次 AI 创作正在进行。",
  AUTO_CREATION_RESEARCH_FETCH_DISABLED: "服务端没有开启公开页面读取，不能附带参考网址。可以去掉网址，或把资料文字作为你的资料粘贴进来。",
  AUTO_CREATION_REFERENCE_URL_REFUSED: "参考网址不在服务端允许读取的范围内，没有创建任务。",
  AUTO_CREATION_LEGACY_RUN: "这次任务是 DeepSeek 退役前创建的旧任务，不会再发出请求。",
  AUTO_CREATION_RUN_MODEL_UNAVAILABLE: "这次任务冻结的模型已不在允许列表中，不会改用其他模型，没有发出调用。",
  AUTO_CREATION_NEEDS_CONFIRMATION: "有结果不确定的调用，可能已经计费。确认后才会重新发送。",
  AUTO_CREATION_CONFIRMATION_STALE: "确认的不确定调用和现在的不一致，没有重新发送。请重新查看后再确认。",
  AUTO_CREATION_NOT_RESUMABLE: "这次创作没有需要续跑的阶段。",
  AUTO_CREATION_PROMPT_TOO_LARGE: "按已保存的成果，下一步的输入超过了输入长度上限，续跑也只会停在同一步，没有续跑，也没有重置任何阶段。已有成果仍可查看和下载；如需继续，请新建创作。",
  AUTO_CREATION_RESEARCH_UNAVAILABLE: "这次创作在开始时选择了读取公开页面，但服务端现在关闭了页面读取，没有续跑，也没有重置任何阶段。参考网址保留在任务里；恢复页面读取后可以继续。",
  AUTO_CREATION_RESEARCH_SOURCES_MISSING: "下一步是研究，但这次创作没有有效的已保存资料快照，无法确定研究契约（资料有限或有市场资料），没有续跑，也没有发出调用；不会默认按有市场资料处理。",
  AUTO_CREATION_BUDGET_EXHAUSTED: "这次创作冻结的调用预算已经用完，续跑也无法发送，没有重置任何阶段。已有成果仍可查看和下载；如需继续，请新建创作。",
  AUTO_CREATION_STORY_NOT_APPROVED: "故事还没有通过人工审核，剧本暂不能写入分集。机器质量检查不能代替人工审核。",
  AUTO_CREATION_STORY_CHANGED: "人工审核通过的故事和生成剧本时用的故事不同，请确认后再写入。",
  AUTO_CREATION_NOT_READY: "剧本包还没有完成。",
  AUTO_CREATION_USER_REVISE_EMPTY: "请至少勾选一条审阅意见，或写下修改说明，才能发起改稿。没有扣次，也没有发出调用。",
  AUTO_CREATION_USER_REVISE_NOT_ELIGIBLE: "这次创作现在不能按意见再改一稿（需要已完成或机器检查已通过，且仍有剩余修改轮次和调用预算）。没有扣次，也没有发出调用。",
  AUTO_CREATION_USER_REVISE_UNKNOWN_FINDING: "所选意见不在本次机器审阅结果中，没有扣次，也没有发出调用。",
  AUTO_CREATION_USER_REVISE_TOO_MANY_EPISODES: "所选意见覆盖的集数超过本轮改稿上限。请减少勾选后再试；没有扣次，也没有发出调用。",
  AUTO_CREATION_ROUNDS_EXHAUSTED: "修改轮次已经用完，不能再发起改稿。没有扣次，也没有发出调用。",
  IDEMPOTENCY_KEY_REUSED: "同一个请求标识被用于不同的内容，已拒绝。",
  NOT_FOUND: "没有找到这次创作。",
  VALIDATION_ERROR: "请求内容无效。",
};

function failure(status: number, code: string, details?: Record<string, unknown>): AutoCreationResult {
  const message = typeof details?.message === "string" ? details.message : (MESSAGES[code] ?? "请求失败");
  return { status, body: { error: { code, message, ...(details ? { details } : {}) } } };
}

/**
 * Project-scoped AI automatic creation. Starting and resuming may cost money: the switch, the operator, ready storage,
 * the work's plan, the run's budget, the provider and the shared quota are all checked before any write or send.
 * Reads never call a provider. Machine quality checks, a person's review and publication stay separate facts.
 */
export class AutoCreationService {
  constructor(private readonly deps: AutoCreationDependencies) {
    if (deps.engine.workspaceId !== deps.workspaceId) throw new Error("auto creation engine is bound to another workspace");
  }

  private now(): Date {
    return this.deps.clock ? this.deps.clock() : new Date();
  }

  private schedule(runId: string): void {
    const work = () => this.deps.engine.drive(runId);
    if (this.deps.schedule) {
      this.deps.schedule(work);
      return;
    }
    setImmediate(() => { void work().catch(() => undefined); });
  }

  /** FF API has no process default. It can only run through a complete, enabled writing binding. */
  private usableFfLock(locked: WritingLock): boolean {
    return Boolean(locked?.providerKey === "ff-api" && locked.providerAdapter === FF_API_WRITING_ADAPTER
      && locked.configVersion && locked.credentialRef && !locked.modelUnavailable && validFfModel(locked.apiKey, locked.model)
      && this.deps.featureWritingCommit && this.deps.featureCredential);
  }

  async options(viewerIsCreator = false, { includeDisabledReasons = false } = {}): Promise<AutoCreationResult> {
    const locked = await this.deps.featureWritingLock?.() ?? null;
    const lockedKey = locked?.providerKey === "deepseek" || locked?.providerKey === "ff-api" ? locked.providerKey : null;
    const baseReady = await this.deps.store.storageReady()
      && (lockedKey !== "ff-api" || await this.deps.store.providerStorageReady("ff-api"));
    const storageReady = baseReady && await this.deps.store.revisionStorageReady() && await this.deps.store.callBudgetStorageReady();
    const lockBlocks = lockedKey === "ff-api" ? !this.usableFfLock(locked)
      : locked !== null && (locked.modelUnavailable || !locked.apiKey || lockedKey === null);
    const providers: AutoCreationOptionsView["providers"] = locked?.providerKey === "ff-api" ? [{
      providerKey: locked.providerKey, label: storedTitleWritingProviderLabel(locked.providerKey),
      ready: storageReady && !lockBlocks, models: lockBlocks ? [] : [locked.model], defaultModel: lockBlocks ? null : locked.model,
      missing: !storageReady ? [baseReady ? REVISION_STORAGE_GAP : FF_STORAGE_GAP] : lockBlocks ? ["当前启用的 FF API 编剧模型不可用"] : [],
    }] : offeredWritingProviders(this.deps.providers).map((providerKey) => {
      const config = this.deps.providers[providerKey];
      return {
        providerKey, label: WRITING_ADAPTERS[providerKey].label, ready: config.ok, models: config.models,
        defaultModel: config.models[0] ?? null, missing: config.ok ? [] : config.missing,
      };
    });
    if (locked && lockedKey === "deepseek") {
      const slot = providers.find((item) => item.providerKey === lockedKey);
      if (slot) {
        if (!slot.models.includes(locked.model)) slot.models = [locked.model, ...slot.models];
        slot.defaultModel = locked.model;
        if (locked.modelUnavailable || !locked.apiKey) {
          slot.ready = false;
          slot.missing = ["当前启用的编剧模型不可用"];
        } else {
          slot.ready = true;
          slot.missing = [];
        }
      }
    }
    if (locked) {
      for (const slot of providers) {
        if (slot.providerKey === lockedKey) continue;
        slot.ready = false;
        slot.missing = ["当前启用的是另一项编剧配置，没有改用这项。"];
      }
    }
    const firstReady = lockedKey && providers.some((item) => item.providerKey === lockedKey && item.ready) ? lockedKey
      : TITLE_WRITING_PROVIDER_PREFERENCE.find((key) => providers.find((item) => item.providerKey === key)?.ready) ?? null;
    const code = !this.deps.enabled ? "AUTO_CREATION_DISABLED"
      : !operatorConfigured(this.deps) ? "AUTO_CREATION_FORBIDDEN"
        : !storageReady ? "AUTO_CREATION_STORAGE_UNAVAILABLE"
          : lockBlocks ? "AUTO_CREATION_MODEL_UNAVAILABLE"
            : firstReady === null ? "AUTO_CREATION_PROVIDER_UNCONFIGURED" : "AUTO_CREATION_READY";
    const snapshot = builtInSources();
    const readableMarket = snapshot.filter((source) => source.topic === "market" && source.status === "read").length;
    let pending: boolean;
    try {
      pending = this.deps.configurationPending ? await this.deps.configurationPending() : false;
    } catch {
      pending = false;
    }
    const quota = this.deps.quotaPreview && storageReady && this.deps.enabled
      ? await this.deps.quotaPreview(autoCreationNormalCalls(1)).catch(() => null) : undefined;
    const body: AutoCreationOptionsView = {
      enabled: this.deps.enabled,
      code,
      ...(code === "AUTO_CREATION_DISABLED" && !viewerIsCreator && includeDisabledReasons && this.deps.disabledReasons?.length
        ? { disabledReasons: [...this.deps.disabledReasons] } : {}),
      storageReady,
      operatorTokenRequired: this.deps.siteOperator !== true,
      viewerIsCreator,
      defaultProvider: lockBlocks && !lockedKey ? null : lockedKey ?? this.deps.defaultProvider ?? firstReady,
      providers,
      configurationPending: pending,
      maxCallsPerDay: quota?.policy.maxCallsPerDay ?? this.deps.maxCallsPerDay,
      maxActiveRuns: quota?.policy.maxActiveRuns ?? this.deps.maxActiveRuns,
      ...(quota !== undefined && { writingAvailability: quota?.availability ?? null }),
      billing: "unknown",
      episodePlan: {
        minEpisodes: TITLE_WRITING_MIN_EPISODES, maxEpisodes: TITLE_WRITING_MAX_EPISODES, defaultEpisodes: AUTO_CREATION_DEFAULT_EPISODES,
        secondsChoices: [...TITLE_WRITING_EPISODE_SECONDS_CHOICES], defaultSeconds: AUTO_CREATION_DEFAULT_SECONDS,
      },
      episodePlanReady: await this.deps.projects.episodePlanReady(),
      unlimitedCalls: storageReady,
      directionRetry: storageReady,
      revisionRounds: { max: AUTO_CREATION_MAX_REVISION_ROUNDS, default: AUTO_CREATION_MAX_REVISION_ROUNDS },
      maxOutputTokensPerCall: TEXT_WRITING_MAX_OUTPUT_TOKENS,
      maxPromptChars: AUTO_CREATION_PROMPT_MAX_CHARS,
      research: {
        fetchEnabled: this.deps.research.fetchEnabled,
        allowedHosts: this.deps.research.fetchEnabled ? [...this.deps.research.allowedHosts] : [],
        builtInSources: snapshot.length,
        readableMarketSources: readableMarket,
        // Without a readable market source in the snapshot, only a successful read at run time could change this.
        expectedMode: readableMarket > 0 ? "sourced" : "limited",
        visualAnalysis: false,
      },
      media: {
        realProviders: [], imageProviders: [], mockOnly: true,
        missing: ["正式配音、生图与视频生成已暂停，可上传已有素材。"],
      },
    };
    return { status: 200, body };
  }

  private async gate(token: OperatorProof | string | undefined): Promise<AutoCreationResult | null> {
    if (!this.deps.enabled) return failure(404, "AUTO_CREATION_DISABLED");
    if (!platformCreationAllowed(this.deps, token)) return failure(403, "AUTO_CREATION_FORBIDDEN");
    if (!await this.deps.store.storageReady()) return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE");
    return null;
  }

  private async readable(projectId: string): Promise<AutoCreationResult | null> {
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    if (!await this.deps.store.storageReady()) return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE");
    return null;
  }

  private view(bundle: AutoRunBundle, includeResearchRejectionDiagnostic = false) {
    return autoRunView(bundle, { researchFetch: this.deps.research.fetchEnabled, includeResearchRejectionDiagnostic });
  }

  /** A feature run resumes only on its frozen credential. A process run still has to be on the process allowlist. */
  private async runProviderReady(input: AutoCreationFrozenInput, runId: string): Promise<boolean> {
    if (isLegacyDeepseekRun(input) || retiredChannel(this.deps.providers, input.providerKey)) return false;
    if (input.providerKey === "ff-api" && (input.writingCredential !== "feature" || input.providerAdapter !== FF_API_WRITING_ADAPTER
      || !await this.deps.store.providerStorageReady("ff-api"))) return false;
    if (input.writingCredential === "feature") {
      const feature = await this.deps.featureCredential?.({ id: runId, providerKey: input.providerKey, model: input.model }) ?? null;
      if (!feature?.apiKey || !feature.models.includes(input.model)) return false;
      return input.providerKey !== "ff-api"
        || (feature.url === FF_API_BASE_URL + "/chat/completions" && validFfModel(feature.apiKey, input.model));
    }
    const provider = providerConfigFor(this.deps.providers, input.providerKey);
    return provider !== null && provider.ok && provider.models.includes(input.model);
  }

  private found(bundle: AutoRunBundle | null, status = 200, includeResearchRejectionDiagnostic = false): AutoCreationResult {
    return bundle ? { status, body: { run: this.view(bundle, includeResearchRejectionDiagnostic) } } : failure(404, "NOT_FOUND");
  }

  async start(projectId: string, body: unknown, token: OperatorProof | string | undefined, context: StudioContext): Promise<AutoCreationResult> {
    const refused = await this.gate(token);
    if (refused) return refused;
    if (!context.idempotencyKey || context.idempotencyKey.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    const parsed = autoCreationStartSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR", { field: parsed.error.issues[0]?.path.join(".") ?? "body" });
    const request = parsed.data;
    // The work's plan, not the request, decides N and the seconds.
    const plan = await this.deps.projects.getProjectEpisodePlan(this.deps.workspaceId, projectId);
    // A series work is written by series writing only: the short-drama flow keeps its 1–6 episode contract.
    if (plan.writingMode === "series") return failure(409, "AUTO_CREATION_SERIES_PROJECT");
    if (plan.targetEpisodeSeconds === null) return failure(409, "AUTO_CREATION_PLAN_REQUIRED");
    if (!await this.deps.projects.episodePlanReady()) return failure(503, "AUTO_CREATION_EPISODE_PLAN_UNAVAILABLE");
    if ((request.episodeCount !== undefined && request.episodeCount !== plan.episodeCount)
      || (request.episodeSeconds !== undefined && request.episodeSeconds !== plan.targetEpisodeSeconds)) {
      return failure(409, "AUTO_CREATION_PLAN_MISMATCH", { episodeCount: plan.episodeCount, episodeSeconds: plan.targetEpisodeSeconds });
    }
    // A key already used is answered from its run, whatever the providers or switches are now.
    const previous = await this.deps.store.findRunByKey(this.deps.workspaceId, context.actorId, context.idempotencyKey);
    const replayed = previous && previous.run.projectId === projectId ? previous.run.input : null;
    const locked = previous ? null : await this.deps.featureWritingLock?.() ?? null;
    const unavailable = [locked?.providerKey, request.providerKey].find(key => retiredChannel(this.deps.providers, key));
    if (!previous && unavailable) {
      return failure(409, "AUTO_CREATION_PROVIDER_RETIRED", { providerKey: unavailable, label: storedTitleWritingProviderLabel(unavailable) });
    }
    if (!previous && (request.storyboardImageProvider || request.autoStoryboardAfterScripts ||
      (body && typeof body === "object" && "storyboardSource" in body && body.storyboardSource === "model"))) {
      return failure(409, "AUTO_CREATION_MODEL_UNAVAILABLE", { message: "模型生图已暂停，请刷新后使用上传分镜图。" });
    }
    if (!previous && (request.providerKey === "ff-api" || locked?.providerKey === "ff-api") && !this.usableFfLock(locked)) {
      return failure(409, "AUTO_CREATION_MODEL_UNAVAILABLE");
    }
    if (!previous && locked && (locked.modelUnavailable || !locked.apiKey)) {
      return failure(409, "AUTO_CREATION_MODEL_UNAVAILABLE", { message: "当前启用的编剧模型不可用，没有改用其他模型，也没有发出调用。" });
    }
    if (!previous && locked && locked.providerKey !== "ff-api" && !isActiveTitleWritingProvider(locked.providerKey)) {
      return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { providerKey: locked.providerKey, message: "已启用的编剧渠道还不能用于自动创作，没有改用其他模型。" });
    }
    if (!previous && locked && ((request.providerKey && request.providerKey !== locked.providerKey) || (request.model && request.model !== locked.model))) {
      return failure(409, "AUTO_CREATION_MODEL_UNAVAILABLE", { message: "编剧配置已更新，请刷新后确认模型。没有改用其他模型。" });
    }
    const providerKey = !previous && locked && (locked.providerKey === "ff-api" || isActiveTitleWritingProvider(locked.providerKey))
      ? locked.providerKey
      : request.providerKey ?? replayed?.providerKey ?? this.deps.defaultProvider
        ?? TITLE_WRITING_PROVIDER_PREFERENCE.find((key) => this.deps.providers[key].ok) ?? offeredWritingProviders(this.deps.providers)[0]!;
    let model = !previous && locked?.model ? locked.model : request.model ?? replayed?.model;
    const writingCredential = replayed?.writingCredential === "feature"
      ? "feature" as const
      : !previous && locked?.apiKey && locked.credentialRef ? "feature" as const : undefined;
    const researchFetch = replayed ? replayed.researchFetch : this.deps.research.fetchEnabled;
    // The schema supplies today's default. Omitting the field on a replay means the original version's default,
    // not the stored value (which may have been an explicit opt-out).
    const revisionRounds = replayed && !(body && typeof body === "object" && "revisionRounds" in body)
      ? autoCreationMaxRevisionRounds(replayed.promptVersion) : request.revisionRounds;
    const hardCap = autoCreationHardCap(plan.episodeCount, revisionRounds, replayed?.promptVersion);
    const normal = autoCreationNormalCalls(plan.episodeCount);
    const callBudget = request.callBudget === undefined ? hardCap : request.callBudget;
    // Do not normalize a different budget under an existing key, even if today's ceiling is lower.
    if (previous && (!replayed || plan.episodeCount !== replayed.episodeCount
      || callBudget !== replayed.callBudget || revisionRounds !== replayed.revisionRounds
      || revisionRounds > autoCreationMaxRevisionRounds(replayed.promptVersion))) {
      return failure(409, "IDEMPOTENCY_KEY_REUSED");
    }
    if (!previous) {
      if (callBudget !== null && callBudget < normal) return failure(400, "AUTO_CREATION_BUDGET_TOO_LOW", { normalCalls: normal, callBudget });
      if (hardCap !== null && (callBudget === null || callBudget > hardCap)) return failure(400, "AUTO_CREATION_BUDGET_TOO_HIGH", { hardCap, callBudget });
      if (request.referenceUrls.length > 0 && !researchFetch) return failure(400, "AUTO_CREATION_RESEARCH_FETCH_DISABLED");
      const badUrl = request.referenceUrls.find((url) => urlProblem(url, this.deps.research.allowedHosts) !== null);
      if (badUrl) return failure(400, "AUTO_CREATION_REFERENCE_URL_REFUSED", { reason: urlProblem(badUrl, this.deps.research.allowedHosts) });
      if (isActiveTitleWritingProvider(providerKey)) {
        // The enabled writing config is used, or nothing is. A missing process key does not switch models.
        const provider = this.deps.providers[providerKey];
        const usingLock = locked?.providerKey === providerKey && locked.model === model && Boolean(locked.apiKey);
        if (!usingLock) {
          if (!provider.ok) return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { providerKey, missing: provider.missing });
          model ??= provider.models[0]!;
          if (!provider.models.includes(model)) return failure(400, "AUTO_CREATION_MODEL_UNAVAILABLE", { providerKey });
        } else if (!model) {
          return failure(400, "AUTO_CREATION_MODEL_UNAVAILABLE", { providerKey, message: "当前启用的编剧模型不可用，没有改用其他模型，也没有发出调用。" });
        }
      } else if (providerKey !== "ff-api") {
        return failure(409, "AUTO_CREATION_PROVIDER_RETIRED", { providerKey, label: storedTitleWritingProviderLabel(providerKey) });
      }
      if (!await this.deps.store.providerStorageReady(providerKey)) {
        return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE", {
          providerKey, ...(providerKey === "ff-api" ? { message: FF_STORAGE_GAP, missing: [FF_STORAGE_GAP] } : { missing: [PROVIDER_MIGRATION_GAP] }),
        });
      }
      if (!await this.deps.store.revisionStorageReady() || !await this.deps.store.callBudgetStorageReady()) {
        return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE", { message: REVISION_STORAGE_GAP });
      }
    }
    model ??= providerConfigFor(this.deps.providers, providerKey)?.models[0];
    if (model === undefined) return failure(409, "IDEMPOTENCY_KEY_REUSED");
    const startedAt = this.now();
    const proof = asProof(token);
    const run = newAutoRun({
      workspaceId: this.deps.workspaceId,
      projectId,
      actorId: context.actorId,
      idempotencyKey: context.idempotencyKey,
      idea: request.idea,
      constraints: request.constraints,
      materials: request.materials,
      referenceUrls: request.referenceUrls,
      researchFetch,
      episodeCount: plan.episodeCount,
      episodeSeconds: plan.targetEpisodeSeconds,
      autoStoryboardAfterScripts: request.autoStoryboardAfterScripts,
      // An omitted source used to mean model. Preserve that meaning only for the original receipt.
      storyboardSource: body && typeof body === "object" && "storyboardSource" in body
        ? request.storyboardSource : replayed?.storyboardSource ?? (previous ? "model" : "upload"),
      storyboardImageProvider: request.storyboardImageProvider,
      revisionRounds,
      callBudget,
      providerKey,
      model,
      ...(writingCredential ? { writingCredential } : {}),
      authorization: { mode: "auto", proof: this.deps.siteOperator === true && proof.session ? "site_session" : "operator_token",
        initiatedBy: context.actorId, executor: "auto-creation-engine" },
      now: startedAt,
      // A replay is compared with the versions its run was frozen with (an older run keeps its own); every request field
      // still takes part in the hash, so changed content under the key stays a conflict.
      ...(replayed ? { versions: { promptVersion: replayed.promptVersion, checksVersion: replayed.checksVersion } } : {}),
    });
    const membership = this.deps.creatorMembership ?? installedCreatorMembership()?.store;
    const hold = previous ? null : await openCreatorHold(membership, this.deps.workspaceId, context, "writing", projectId, "auto-creation");
    if (hold?.denied) return failure(402, hold.denied.code, { message: hold.denied.message });
    try {
      const created = await this.deps.store.createRun(run, autoCreationInitialStageKeys(plan.episodeCount), {
        maxActiveRuns: this.deps.maxActiveRuns,
        sinceIso: new Date(startedAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        maxCallsPerDay: this.deps.maxCallsPerDay,
        requiredCalls: normal,
      });
      if (created.kind === "blocked") {
        if (created.code !== "AUTO_CREATION_DAILY_QUOTA_LOW") return failure(429, created.code);
        const { requiredCalls, remainingCalls } = created;
        if (!this.deps.quotaPreview) return failure(429, created.code, { requiredCalls, remainingCalls });
        const quota = await this.deps.quotaPreview(requiredCalls).catch(() => null);
        const readyAt = quota?.availability.readyAt ?? null;
        const retry = readyAt ? "预计 " + new Date(readyAt).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
        }) + "（北京时间）可重试。" : "请等待额度恢复或联系管理员。";
        const message = `最近 24 小时剩余 ${remainingCalls} 次，启动至少需要 ${requiredCalls} 次。本次未发出调用。${retry}`;
        return { status: 429, body: { error: { code: created.code, message, details: { requiredCalls, remainingCalls, readyAt } } } };
      }
      if (created.kind === "project_not_empty") return failure(409, "AUTO_CREATION_PROJECT_NOT_EMPTY");
      if (created.kind === "active") return failure(409, "AUTO_CREATION_RUN_ACTIVE", created.runKind === "auto" ? { runId: created.runId } : { runKind: created.runKind });
      if (created.bundle.run.projectId === projectId) hold?.keep();
      if (created.kind === "conflict") return failure(409, "IDEMPOTENCY_KEY_REUSED");
      if (created.kind === "created") {
        if (hold?.holdId) await membership?.bindTask(hold.holdId, created.bundle.run.id);
        if (writingCredential === "feature" && locked?.apiKey && locked.credentialRef && locked.model) {
          const heldAt = this.now();
          const holder = this.deps.engine.executorId;
          const held = await this.deps.store.claimRun(
            this.deps.workspaceId, created.bundle.run.id, holder, heldAt.toISOString(),
            new Date(heldAt.getTime() + 60_000).toISOString(),
          );
          if (!held) {
            return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { message: "启用的编剧凭据还没有写入这次任务，没有改用其他密钥，也没有发出调用。" });
          }
          try {
            if (!this.deps.featureWritingCommit) throw new Error("missing feature writing commit");
            await this.deps.featureWritingCommit({
              runId: created.bundle.run.id,
              projectId,
              providerKey: locked.providerKey,
              model: locked.model,
              configVersion: locked.configVersion,
              credentialRef: locked.credentialRef,
            });
          } catch {
            await this.deps.store.finishRun(this.deps.workspaceId, created.bundle.run.id, holder, "needs_attention", "provider_unconfigured", this.now().toISOString());
            return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { message: "启用的编剧凭据没有写入这次任务，没有改用其他密钥，也没有发出调用。" });
          }
        }
        this.schedule(created.bundle.run.id);
      }
      return this.found(created.bundle, created.kind === "created" ? 201 : 200);
    } finally {
      await hold?.release();
    }
  }

  async startReceipt(projectId: string, actorId: string, key?: string): Promise<AutoCreationResult> {
    if (!key?.trim() || key.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const bundle = await this.deps.store.findRunByKey(this.deps.workspaceId, actorId, key);
    const receipt = bundle?.run.projectId === projectId ? { projectId, runId: bundle.run.id } : null;
    return { status: 200, body: { receipt } };
  }

  async latest(projectId: string, includeResearchRejectionDiagnostic = false): Promise<AutoCreationResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const bundle = await this.deps.store.latestRun(this.deps.workspaceId, projectId);
    return { status: 200, body: { run: bundle ? this.view(bundle, includeResearchRejectionDiagnostic) : null } };
  }

  async get(projectId: string, runId: string, includeResearchRejectionDiagnostic = false): Promise<AutoCreationResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    return this.found(await this.deps.store.getRun(this.deps.workspaceId, projectId, runId), 200, includeResearchRejectionDiagnostic);
  }

  async cancel(projectId: string, runId: string): Promise<AutoCreationResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    return this.found(await this.deps.store.requestCancel(this.deps.workspaceId, projectId, runId, this.now().toISOString()));
  }

  /**
   * Result-page user revise: without confirm, only quotes the call/round cost; with confirm + Idempotency-Key, starts
   * a multi-artifact revise round. UNKNOWN mid-flight uses the existing resume path (not auto-resent).
   */
  async userRevise(projectId: string, runId: string, body: unknown, token: OperatorProof | string | undefined, context: StudioContext): Promise<AutoCreationResult> {
    const refused = await this.gate(token);
    if (refused) return refused;
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    const parsed = autoCreationUserReviseSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR", { field: parsed.error.issues[0]?.path.join(".") ?? "body" });
    const existing = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!existing) return failure(404, "NOT_FOUND");
    const findingIds = [...new Set(parsed.data.findingIds.map((id) => id.trim()).filter(Boolean))];
    const instruction = parsed.data.instruction.trim();
    const episodeNumber = parsed.data.episodeNumber;
    const confirmed = parsed.data.confirmUncertainCallIds;

    // Confirm: replay a matching resume identity before eligibility / remaining-rounds checks.
    if (parsed.data.confirm) {
      if (!context.idempotencyKey || context.idempotencyKey.length > 200) {
        return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
      }
      if (findingIds.length === 0 && instruction.length === 0) return failure(400, "AUTO_CREATION_USER_REVISE_EMPTY");
      const requestHash = hashAutoUserRevise(runId, { findingIds, instruction, episodeNumber, confirmUncertainCallIds: confirmed });
      const peeked = await this.deps.store.peekResume(this.deps.workspaceId, runId, context.idempotencyKey);
      if (peeked) {
        if (peeked.requestHash !== requestHash) return failure(409, "IDEMPOTENCY_KEY_REUSED");
        const latest = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
        if (!latest) return failure(404, "NOT_FOUND");
        return this.found(latest);
      }
    }

    if ((autoUsesThreeRoundReview(existing.run.input.promptVersion) && !await this.deps.store.revisionStorageReady())
      || (autoUsesSelfCorrection(existing.run.input.promptVersion) && !await this.deps.store.callBudgetStorageReady())) {
      return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE", { message: REVISION_STORAGE_GAP });
    }
    const planned = planAutoUserRevise(existing, { findingIds, instruction, episodeNumber });
    if (!planned.ok) {
      if (planned.code === "empty") return failure(400, "AUTO_CREATION_USER_REVISE_EMPTY");
      if (planned.code === "invalid_episode") return failure(400, "VALIDATION_ERROR", { field: "episodeNumber" });
      if (planned.code === "unknown_finding") return failure(400, "AUTO_CREATION_USER_REVISE_UNKNOWN_FINDING");
      if (planned.code === "too_many_episodes") return failure(400, "AUTO_CREATION_USER_REVISE_TOO_MANY_EPISODES");
      if (planned.code === "rounds_exhausted") return failure(409, "AUTO_CREATION_ROUNDS_EXHAUSTED");
      if (planned.code === "budget_exhausted") {
        return failure(409, "AUTO_CREATION_BUDGET_EXHAUSTED", { callsUsed: existing.run.callsUsed, callCap: existing.run.callCap });
      }
      return failure(409, "AUTO_CREATION_USER_REVISE_NOT_ELIGIBLE");
    }
    if (!parsed.data.confirm) {
      return { status: 200, body: { quote: planned.quote, run: this.view(existing) } };
    }
    if (!context.idempotencyKey || context.idempotencyKey.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    const input = existing.run.input;
    const legacy = isLegacyDeepseekRun(input);
    const provider = providerConfigFor(this.deps.providers, input.providerKey);
    const round = existing.run.revisionRoundsUsed + 1;
    const stageKeys = [
      ...planned.brief.episodeTargets.map((episodeNo) => `revise:${String(round)}:episode:${String(episodeNo)}`),
      `review:${String(round + 1)}`,
    ];
    const prepared = await this.deps.store.prepareUserRevise(this.deps.workspaceId, projectId, runId, {
      resumeKey: context.idempotencyKey,
      requestHash: hashAutoUserRevise(runId, {
        episodeNumber,
        findingIds: planned.brief.findingIds,
        instruction: planned.brief.instruction,
        confirmUncertainCallIds: confirmed,
      }),
      confirmedCallIds: confirmed,
      maxActiveRuns: this.deps.maxActiveRuns,
      providerReady: await this.runProviderReady(input, runId),
      findingIds: planned.brief.findingIds,
      instruction: planned.brief.instruction,
      stageKeys,
      round,
      briefDepends: encodeUserReviseDepends(planned.brief),
    }, this.now().toISOString());
    if (prepared.kind === "replayed") return this.found(prepared.bundle);
    if (prepared.kind !== "ok") {
      if (prepared.kind === "not_found") return failure(404, "NOT_FOUND");
      if (prepared.kind === "active") return failure(409, "AUTO_CREATION_RUN_ACTIVE", { runId });
      if (prepared.kind === "active_cap") return failure(429, "AUTO_CREATION_ACTIVE_RUN_CAP");
      if (prepared.kind === "needs_confirmation") return failure(409, "AUTO_CREATION_NEEDS_CONFIRMATION");
      if (prepared.kind === "stale_confirmation") return failure(409, "AUTO_CREATION_CONFIRMATION_STALE");
      if (prepared.kind === "key_conflict") return failure(409, "IDEMPOTENCY_KEY_REUSED");
      if (prepared.kind === "empty") return failure(400, "AUTO_CREATION_USER_REVISE_EMPTY");
      if (prepared.kind === "unknown_finding") return failure(400, "AUTO_CREATION_USER_REVISE_UNKNOWN_FINDING");
      if (prepared.kind === "rounds_exhausted") return failure(409, "AUTO_CREATION_ROUNDS_EXHAUSTED");
      if (prepared.kind === "budget_exhausted") {
        return failure(409, "AUTO_CREATION_BUDGET_EXHAUSTED", { callsUsed: existing.run.callsUsed, callCap: existing.run.callCap });
      }
      if (prepared.kind === "provider_unconfigured") {
        if (legacy) return failure(409, "AUTO_CREATION_LEGACY_RUN", { providerKey: input.providerKey, model: input.model });
        if (provider?.ok) return failure(409, "AUTO_CREATION_RUN_MODEL_UNAVAILABLE", { providerKey: input.providerKey, model: input.model });
        return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { providerKey: input.providerKey, missing: provider && !provider.ok ? provider.missing : [] });
      }
      return failure(409, "AUTO_CREATION_USER_REVISE_NOT_ELIGIBLE");
    }
    this.schedule(runId);
    return this.found(prepared.bundle);
  }

  async resume(projectId: string, runId: string, body: unknown, token: OperatorProof | string | undefined, context: StudioContext): Promise<AutoCreationResult> {
    const refused = await this.gate(token);
    if (refused) return refused;
    if (!context.idempotencyKey || context.idempotencyKey.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    const parsed = autoCreationResumeSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR", { field: parsed.error.issues[0]?.path.join(".") ?? "body" });
    const existing = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!existing) return failure(404, "NOT_FOUND");
    const input = existing.run.input;
    const legacy = isLegacyDeepseekRun(input);
    const provider = providerConfigFor(this.deps.providers, input.providerKey);
    const confirmed = parsed.data.confirmUncertainCallIds;
    // A stopped run is not running, so its saved stages cannot change before the store decides; a replayed key is
    // still answered first. A run final for good (story_too_large) is refused by the store itself.
    const block = autoResumeBlock(existing, { researchFetch: this.deps.research.fetchEnabled });
    const revisionReady = (!autoUsesThreeRoundReview(input.promptVersion) || await this.deps.store.revisionStorageReady())
      && (!autoUsesSelfCorrection(input.promptVersion) || await this.deps.store.callBudgetStorageReady());
    const quota = writingResumeQuotaCheck(this.deps.creatorMembership ?? installedCreatorMembership()?.store, existing.run, "auto-creation");
    const prepared = await this.deps.store.prepareResume(this.deps.workspaceId, projectId, runId, {
      ...(quota ? { reserveForSend: quota } : {}),
      resumeKey: context.idempotencyKey,
      requestHash: hashAutoResume(runId, confirmed),
      confirmedCallIds: confirmed,
      maxActiveRuns: this.deps.maxActiveRuns,
      providerReady: await this.runProviderReady(input, runId),
      blocked: !revisionReady || block === "prompt_too_large" || block === "research_fetch_unavailable" || block === "research_sources_missing",
    }, this.now().toISOString());
    if (prepared.kind === "quota_denied") return failure(402, prepared.denial.code, { message: prepared.denial.message });
    if (prepared.kind === "replayed") return this.found(prepared.bundle);
    if (prepared.kind !== "ok") {
      if (prepared.kind === "not_found") return failure(404, "NOT_FOUND");
      if (prepared.kind === "active") return failure(409, "AUTO_CREATION_RUN_ACTIVE", { runId });
      if (prepared.kind === "active_cap") return failure(429, "AUTO_CREATION_ACTIVE_RUN_CAP");
      if (prepared.kind === "needs_confirmation") return failure(409, "AUTO_CREATION_NEEDS_CONFIRMATION");
      if (prepared.kind === "stale_confirmation") return failure(409, "AUTO_CREATION_CONFIRMATION_STALE");
      if (prepared.kind === "key_conflict") return failure(409, "IDEMPOTENCY_KEY_REUSED");
      if (prepared.kind === "blocked") {
        if (!revisionReady) return failure(503, "AUTO_CREATION_STORAGE_UNAVAILABLE", { message: REVISION_STORAGE_GAP });
        if (block === "research_fetch_unavailable") return failure(503, "AUTO_CREATION_RESEARCH_UNAVAILABLE");
        return block === "research_sources_missing" ? failure(409, "AUTO_CREATION_RESEARCH_SOURCES_MISSING") : failure(409, "AUTO_CREATION_PROMPT_TOO_LARGE");
      }
      if (prepared.kind === "budget_exhausted") return failure(409, "AUTO_CREATION_BUDGET_EXHAUSTED", { callsUsed: existing.run.callsUsed, callCap: existing.run.callCap });
      if (prepared.kind === "provider_unconfigured") {
        if (legacy) return failure(409, "AUTO_CREATION_LEGACY_RUN", { providerKey: input.providerKey, model: input.model });
        if (provider?.ok) return failure(409, "AUTO_CREATION_RUN_MODEL_UNAVAILABLE", { providerKey: input.providerKey, model: input.model });
        return failure(503, "AUTO_CREATION_PROVIDER_UNCONFIGURED", { providerKey: input.providerKey, missing: provider && !provider.ok ? provider.missing : [] });
      }
      return failure(409, "AUTO_CREATION_NOT_RESUMABLE");
    }
    this.schedule(runId);
    return this.found(prepared.bundle);
  }

  /** After a person approved the story in the existing review: the current version of every episode, in one action. */
  async placeScripts(projectId: string, runId: string, body: unknown, context: StudioContext): Promise<AutoCreationResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const parsed = autoCreationPlaceSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR");
    const existing = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!existing) return failure(404, "NOT_FOUND");
    const placed = await this.deps.store.placeScripts(this.deps.workspaceId, projectId, runId, autoScriptsOf(existing),
      { acceptStoryChanged: parsed.data.acceptStoryChanged }, context.actorId, this.now().toISOString());
    if (placed.kind !== "ok") {
      if (placed.kind === "not_found") return failure(404, "NOT_FOUND");
      if (placed.kind === "not_ready") return failure(409, "AUTO_CREATION_NOT_READY");
      if (placed.kind === "story_not_saved") return failure(409, "AUTO_CREATION_STORY_NOT_SAVED");
      if (placed.kind === "story_not_approved") return failure(409, "AUTO_CREATION_STORY_NOT_APPROVED");
      if (placed.kind === "plan_mismatch") return failure(409, "AUTO_CREATION_PLAN_MISMATCH");
      return failure(409, "AUTO_CREATION_STORY_CHANGED");
    }
    return this.found(placed.bundle);
  }

  /** The script package: Markdown for people, JSON for machines. Reads only. */
  async package(projectId: string, runId: string, format: string | undefined): Promise<AutoCreationResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const bundle = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!bundle) return failure(404, "NOT_FOUND");
    const { run } = bundle;
    const meta = { runId: run.id, projectId, input: run.input, quality: run.quality, state: run.state, callsUsed: run.callsUsed,
      callCap: run.callCap, revisionRoundsUsed: run.revisionRoundsUsed, storySave: run.storySave, generatedAt: this.now().toISOString() };
    const stem = `ai-auto-creation-${run.id.slice(0, 8)}`;
    if (format === "markdown") {
      return { status: 200, body: null, download: { contentType: "text/markdown; charset=utf-8", fileName: `${stem}.md`, text: autoPackageMarkdown(meta, bundle.stages, { includeResearch: false }) } };
    }
    if (format === "json") {
      return { status: 200, body: null, download: { contentType: "application/json; charset=utf-8", fileName: `${stem}.json`,
        text: JSON.stringify(autoPackageJson(meta, bundle.stages), null, 2) } };
    }
    return failure(400, "VALIDATION_ERROR", { field: "format" });
  }

  /** Fences expired executors always; continues runs (which may send) only while the feature is on. */
  async maintain(): Promise<void> {
    if (!await this.deps.store.storageReady()) return;
    if (this.deps.enabled) {
      await this.deps.engine.maintain();
      return;
    }
    await this.deps.store.recoverExpired(this.deps.workspaceId, this.now().toISOString());
  }
}
