import { z } from "zod";
import {
  TITLE_WRITING_DEFAULT_EPISODE_COUNT,
  TITLE_WRITING_DEFAULT_EPISODE_SECONDS,
  TITLE_WRITING_EPISODE_SECONDS_CHOICES,
  TITLE_WRITING_MAX_EPISODES,
  TITLE_WRITING_MIN_EPISODES,
  TITLE_WRITING_PROVIDER_KEYS,
  TITLE_WRITING_PROVIDER_LABELS,
  storedTitleWritingProviderLabel,
  TITLE_WRITING_PROVIDER_PREFERENCE,
  BAILIAN_WRITING_PROVIDER_KEY,
  FF_API_WRITING_ADAPTER,
  ffApiKeySchema,
  ffApiModelIdSchema,
  type FrozenWritingProviderAdapter,
  isBailianWritingKey,
  isBailianWritingModel,
  BAILIAN_AI_SDK_ADAPTER,
  isActiveTitleWritingProvider,
  sdkWritingKind,
  isLegacyDeepseekRun,
  titleWritingRequiredCalls,
  titleWritingResumeSchema,
  titleWritingSettingsSchema,
  titleWritingStartSchema,
  type TitleWritingOptionsView,
  type TitleWritingProviderKey,
  type TitleWritingSettings,
  type TitleWritingStart,
  type TitleWritingStore,
} from "@ai-drama/contracts";
import { BAILIAN_WRITING_MIGRATION, type RuntimeStore } from "@ai-drama/database";
import {
  TITLE_WRITING_CALL_CAP_PER_RUN,
  WRITING_ADAPTERS,
  hashTitleResume,
  isScriptBreakdownRun,
  newTitleRun,
  providerConfigFor,
  sameStartBeforeGuidance,
  titleRunView,
  type TitleRunBundle,
  type TitleWritingEngine,
  type WritingProviderConfig,
} from "@ai-drama/providers";
import type { StudioContext } from "./studio.service";
import { platformCreationAllowed, operatorConfigured, type OperatorProof } from "./operator-access";
import { installedCreatorMembership, openCreatorHold, writingResumeQuotaCheck } from "../membership/creator-task-guard";
import type { MembershipStore } from "../membership/membership-store";

export interface TitleWritingDependencies {
  workspaceId: string;
  nodeEnv: "development" | "test" | "production";
  enabled: boolean;
  /** Explicit production authorization, pre-gated by the runtime on TITLE_WRITING_ALLOW_PRODUCTION and a valid site login. */
  allowProduction?: boolean;
  operatorToken: string | null;
  /** The site login is on: its signed-in administrator is the operator (see operator-access.ts). */
  siteOperator?: boolean;
  defaultProvider: TitleWritingProviderKey | null;
  providers: Record<TitleWritingProviderKey, WritingProviderConfig>;
  store: TitleWritingStore;
  engine: Pick<TitleWritingEngine, "workspaceId" | "drive" | "maintain">;
  /** The project and its episode plan: the plan, not the request, decides N, the target seconds and the version. */
  projects: Pick<RuntimeStore, "getProject" | "getProjectEpisodePlan" | "episodePlanReady">;
  maxCallsPerDay: number;
  maxActiveRuns: number;
  /** Whether the model console holds saved settings waiting for the API restart (options only; never gates a send). */
  configurationPending?: () => Promise<boolean>;
  clock?: () => Date;
  /** Starts server-side work without holding the HTTP request. Tests may run it inline. */
  schedule?: (work: () => Promise<void>) => void;
  /**
   * When a feature-config version is enabled, new tasks use that provider, model, and API key.
   * A null result leaves the existing server choice unchanged. Client provider keys are ignored while a lock is present.
   * apiKey is sent only to the writing engine. It is not stored on the run.
   */
  featureWritingLock?: () => Promise<{
    providerKey: TitleWritingProviderKey | typeof BAILIAN_WRITING_PROVIDER_KEY | "ff-api";
    model: string;
    configVersion: string;
    credentialRef?: string;
    apiKey?: string;
    providerAdapter?: FrozenWritingProviderAdapter;
    modelUnavailable?: boolean;
  } | null>;
  /** Present after the membership migration. Creators are checked before a new run is stored or sent. */
  creatorMembership?: MembershipStore;
  /** Persists the credential reference for a new run before the engine sends. */
  featureWritingCommit?: (input: {
    runId: string;
    projectId: string;
    providerKey: TitleWritingProviderKey | typeof BAILIAN_WRITING_PROVIDER_KEY | "ff-api";
    model: string;
    configVersion: string;
    credentialRef: string;
  }) => Promise<void>;
}

type WritingBinding = Awaited<ReturnType<NonNullable<TitleWritingDependencies["featureWritingLock"]>>>;

export interface TitleWritingResult {
  status: number;
  body: unknown;
}

const MESSAGES: Record<string, string> = {
  TITLE_WRITING_DISABLED: "AI 一键创作没有开启。仍可手动创作。",
  TITLE_WRITING_FORBIDDEN: "没有调用权限（需要管理员登录，或在未启用站点登录时提供正确的操作者令牌），没有启动任何调用。",
  TITLE_WRITING_STORAGE_UNAVAILABLE: "创作任务存储还没有就绪（数据库表未创建），没有启动任何调用。",
  TITLE_WRITING_PROVIDER_UNCONFIGURED: "所选模型服务还没有配置完整，没有启动任何调用。",
  TITLE_WRITING_PROVIDER_RETIRED: "这个模型服务已经退役，不能再发起新的创作或重新发送调用。历史记录仍然保留，可以查看。",
  TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE: "所选模型服务的数据库迁移还没有执行，没有创建任务，也没有发出调用。",
  TITLE_WRITING_MODEL_UNAVAILABLE: "所选模型不在服务端允许的列表中。",
  TITLE_WRITING_LEGACY_RUN: "这次任务是 DeepSeek 退役前创建的旧任务，不会再发出请求，也不会改用新的 DeepSeek 模型或其他供应商；已有结果、调用记录和未知费用都保留。如需继续，请新建任务。",
  TITLE_WRITING_RUN_MODEL_UNAVAILABLE: "这次任务冻结的模型已不在服务端允许的列表中，不会改用其他模型，没有发出调用。",
  TITLE_WRITING_RUN_ACTIVE: "这部作品已有一次创作正在进行。",
  TITLE_WRITING_OTHER_TASK_ACTIVE: "这部作品正在进行剧本拆解，标题创作暂时不能开始。没有创建任务，也没有发出调用。",
  TITLE_WRITING_ACTIVE_RUN_CAP: "同时进行的创作已达上限，请等当前创作结束。",
  IDEMPOTENCY_KEY_REUSED: "同一个请求标识被用于不同的内容，已拒绝。",
  TITLE_WRITING_NEEDS_CONFIRMATION: "有结果不确定的调用，可能已经计费。确认后才会重新发送。",
  TITLE_WRITING_CONFIRMATION_STALE: "确认的不确定调用和现在的不一致（可能又出现了新的不确定调用），没有重新发送。请重新查看后再确认。",
  TITLE_WRITING_NOT_RESUMABLE: "这次创作没有需要续跑的步骤。",
  TITLE_WRITING_STORY_NOT_APPROVED: "故事还没有通过审核，剧本暂不能写入分集。",
  TITLE_WRITING_PLAN_MISMATCH: "作品的集数设置和这次创作不一致，没有发出任何调用，也没有写入剧本。",
  TITLE_WRITING_SERIES_PROJECT: "这是系列编剧作品，请在系列编剧页面继续；AI 一键创作只用于 1–6 集的短剧作品，没有发出任何调用。",
  TITLE_WRITING_EPISODE_PLAN_UNAVAILABLE: "集数设置的数据库迁移还没有执行，没有启动任何调用。",
  TITLE_WRITING_DAILY_QUOTA_LOW: "最近 24 小时剩余的调用次数不够完成这次创作，没有创建任务，也没有发出任何调用。",
  TITLE_WRITING_STORY_CHANGED: "审核通过的故事和生成剧本时用的故事不同，请确认后再写入。",
  TITLE_WRITING_NOT_READY: "剧本还没有生成完成。",
  NOT_FOUND: "没有找到这次创作。",
  VALIDATION_ERROR: "请求内容无效。",
};

function failure(status: number, code: string, details?: Record<string, unknown>): TitleWritingResult {
  const message = typeof details?.message === "string" ? details.message : (MESSAGES[code] ?? "请求失败");
  const rest = details ? { ...details } : undefined;
  if (rest && "message" in rest) delete rest.message;
  return { status, body: { error: { code, message, ...(rest && Object.keys(rest).length > 0 ? { details: rest } : {}) } } };
}


/** Named in an option's missing list while the database cannot store runs of that provider. Never a value. */
export const PROVIDER_MIGRATION_GAP = "WRITING_PROVIDER_MIGRATION";

const placeSchema = z.object({ acceptStoryChanged: z.boolean().default(false) }).strict();

/**
 * Project-scoped title-driven writing. Starting and resuming may cost money, so they need the switch, the operator
 * token, ready storage and a configured provider before anything is reserved. Reads never call a provider.
 */
export class TitleWritingService {
  constructor(private readonly deps: TitleWritingDependencies) {
    // Recovery and execution must never reach another workspace's runs.
    if (deps.engine.workspaceId !== deps.workspaceId) throw new Error("title writing engine is bound to another workspace");
  }

  private now(): Date {
    return this.deps.clock ? this.deps.clock() : new Date();
  }

  private active(): boolean {
    return this.deps.enabled && (this.deps.nodeEnv !== "production" || this.deps.allowProduction === true);
  }

  private async ffApiIssue(locked: WritingBinding): Promise<string | null> {
    if (locked?.providerAdapter !== FF_API_WRITING_ADAPTER || !ffApiKeySchema.safeParse(locked.apiKey).success) {
      return "TITLE_WRITING_PROVIDER_UNCONFIGURED";
    }
    if (locked.modelUnavailable || !ffApiModelIdSchema.safeParse(locked.model).success) return "TITLE_WRITING_MODEL_UNAVAILABLE";
    if (!await this.deps.store.ffApiStorageReady?.()) return "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE";
    return null;
  }

  /**
   * The enabled feature-config binding new tasks will use, once storage can accept that provider.
   * Bailian keeps its own storage check. DeepSeek and the other process providers use providerStorageReady.
   * The API key stays on the lock and is never copied into the options response.
   */
  private async enabledWritingBinding(locked: WritingBinding): Promise<{
    providerKey: TitleWritingProviderKey | typeof BAILIAN_WRITING_PROVIDER_KEY | "ff-api";
    model: string;
  } | null> {
    if (!locked?.apiKey || !locked.model) return null;
    if (locked.providerKey === BAILIAN_WRITING_PROVIDER_KEY) {
      if (locked.modelUnavailable || !isBailianWritingKey(locked.apiKey) || !isBailianWritingModel(locked.model)
        || locked.providerAdapter !== BAILIAN_AI_SDK_ADAPTER || !locked.credentialRef || !this.deps.featureWritingCommit) return null;
      return await this.deps.store.bailianStorageReady?.() ? { providerKey: locked.providerKey, model: locked.model } : null;
    }
    if (!isActiveTitleWritingProvider(locked.providerKey)) return null;
    return await this.deps.store.providerStorageReady(locked.providerKey)
      ? { providerKey: locked.providerKey, model: locked.model }
      : null;
  }

  private schedule(runId: string): void {
    const work = () => this.deps.engine.drive(runId);
    if (this.deps.schedule) {
      this.deps.schedule(work);
      return;
    }
    setImmediate(() => { void work().catch(() => undefined); });
  }

  async options(viewerIsCreator = false): Promise<TitleWritingResult> {
    const storageReady = await this.deps.store.storageReady();
    // start() prefers this lock for new tasks. The page must see the same choice, including DeepSeek.
    const locked = await this.deps.featureWritingLock?.() ?? null;
    const ffIssue = locked?.providerKey === "ff-api" ? await this.ffApiIssue(locked) : null;
    const binding = !storageReady || ffIssue ? null
      : locked?.providerKey === "ff-api" ? { providerKey: locked.providerKey, model: locked.model } : await this.enabledWritingBinding(locked);
    const featureOnly = locked?.providerKey === "ff-api" || locked?.providerKey === BAILIAN_WRITING_PROVIDER_KEY;
    const providers: TitleWritingOptionsView["providers"] = featureOnly ? [{
      providerKey: locked.providerKey,
      label: storedTitleWritingProviderLabel(locked.providerKey),
      ready: binding !== null,
      models: [locked.model],
      defaultModel: locked.model,
      missing: [],
    }] : await Promise.all(TITLE_WRITING_PROVIDER_KEYS.map(async (providerKey) => {
      const config = this.deps.providers[providerKey];
      // A provider whose runs the database cannot store yet (Claude before its migration) is not offered as ready.
      const stored = storageReady && await this.deps.store.providerStorageReady(providerKey);
      const fromBinding = binding?.providerKey === providerKey;
      const processReady = config.ok && (!storageReady || stored);
      const models = fromBinding && binding && !config.models.includes(binding.model)
        ? [binding.model, ...config.models]
        : config.models;
      const missing = fromBinding
        ? []
        : [...(config.ok ? [] : config.missing), ...(storageReady && !stored ? [PROVIDER_MIGRATION_GAP] : [])];
      return {
        providerKey,
        label: WRITING_ADAPTERS[providerKey].label,
        ready: processReady || Boolean(fromBinding),
        models,
        defaultModel: fromBinding && binding ? binding.model : (models[0] ?? null),
        missing,
      };
    }));
    // Without a ready configured default, Claude is offered first (TITLE_WRITING_PROVIDER_PREFERENCE).
    const firstReady = TITLE_WRITING_PROVIDER_PREFERENCE.find((key) => providers.find((item) => item.providerKey === key)?.ready) ?? null;
    // An enabled binding (Bailian or a process provider such as DeepSeek) is enough to submit. Storage must already
    // accept that key. An unready process default is not reported while the binding will serve new tasks: the page
    // would select it, mark the target blocked, and never reach start().
    const configuredDefault = this.deps.defaultProvider ?? null;
    const reportedDefault = featureOnly ? locked.providerKey : binding?.providerKey ?? configuredDefault ?? firstReady;
    const code = !this.active() ? "TITLE_WRITING_DISABLED"
      : !operatorConfigured(this.deps) ? "TITLE_WRITING_FORBIDDEN"
        : !storageReady ? "TITLE_WRITING_STORAGE_UNAVAILABLE"
          : ffIssue ?? (firstReady === null && binding === null ? "TITLE_WRITING_PROVIDER_UNCONFIGURED" : "TITLE_WRITING_READY");
    const body: TitleWritingOptionsView = {
      enabled: this.active(),
      code,
      storageReady,
      operatorTokenRequired: this.deps.siteOperator !== true,
      viewerIsCreator,
      defaultProvider: reportedDefault,
      providers,
      configurationPending: await this.configurationPending(),
      maxCallsPerDay: this.deps.maxCallsPerDay,
      maxActiveRuns: this.deps.maxActiveRuns,
      callCapPerRun: TITLE_WRITING_CALL_CAP_PER_RUN,
      billing: "unknown",
      defaults: titleWritingSettingsSchema.parse({}),
      episodePlan: {
        minEpisodes: TITLE_WRITING_MIN_EPISODES,
        maxEpisodes: TITLE_WRITING_MAX_EPISODES,
        defaultEpisodes: TITLE_WRITING_DEFAULT_EPISODE_COUNT,
        secondsChoices: [...TITLE_WRITING_EPISODE_SECONDS_CHOICES],
        defaultSeconds: TITLE_WRITING_DEFAULT_EPISODE_SECONDS,
      },
      episodePlanReady: await this.deps.projects.episodePlanReady(),
    };
    return { status: 200, body };
  }

  /** Whether the console holds saved settings the API has not applied yet. Unknown counts as not pending. */
  private async configurationPending(): Promise<boolean> {
    try {
      return this.deps.configurationPending ? await this.deps.configurationPending() : false;
    } catch {
      return false;
    }
  }

  /** Switch, token, then storage: every refusal happens before any reservation or provider send. */
  private async gate(token: OperatorProof | string | undefined): Promise<TitleWritingResult | null> {
    if (!this.active()) return failure(404, "TITLE_WRITING_DISABLED");
    if (!platformCreationAllowed(this.deps, token)) return failure(403, "TITLE_WRITING_FORBIDDEN");
    if (!await this.deps.store.storageReady()) return failure(503, "TITLE_WRITING_STORAGE_UNAVAILABLE");
    return null;
  }

  private async readable(projectId: string): Promise<TitleWritingResult | null> {
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    if (!await this.deps.store.storageReady()) return failure(503, "TITLE_WRITING_STORAGE_UNAVAILABLE");
    return null;
  }

  /** A script breakdown run is not a title run: these routes never show, cancel, resume or place one. */
  private found(bundle: TitleRunBundle | null, status = 200): TitleWritingResult {
    return bundle && !isScriptBreakdownRun(bundle.run) ? { status, body: { run: titleRunView(bundle) } } : failure(404, "NOT_FOUND");
  }

  async start(projectId: string, body: unknown, token: OperatorProof | string | undefined, context: StudioContext): Promise<TitleWritingResult> {
    const refused = await this.gate(token);
    if (refused) return refused;
    if (!context.idempotencyKey || context.idempotencyKey.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    const parsed = titleWritingStartSchema.safeParse(body);
    if (!parsed.success) return failure(400, "VALIDATION_ERROR", { field: parsed.error.issues[0]?.path.join(".") ?? "body" });
    const frozen = await this.frozenSettings(projectId, parsed.data.settings);
    if ("refusal" in frozen) return frozen.refusal;
    // A request identity already used is answered from its stored run (createRun below returns it, or refuses a different
    // input), whatever the providers are now: a lost receipt of a start made with a provider that was retired or
    // switched off since must stay recoverable and must never create a second run. Where the replayed body left the
    // provider or model to the server, the stored run's own choice is used. No gate below writes or sends for a replay.
    const previous = await this.deps.store.findRunByKey(this.deps.workspaceId, context.actorId, context.idempotencyKey);
    const replayed = previous && previous.run.projectId === projectId && !isScriptBreakdownRun(previous.run) ? previous.run.input : null;
    const locked = previous ? null : await this.deps.featureWritingLock?.() ?? null;
    // A replay compares the stored effective provider and model. The client's original choice is not applied again.
    const providerKey = previous
      ? (replayed?.providerKey ?? this.deps.defaultProvider
        ?? TITLE_WRITING_PROVIDER_PREFERENCE.find((key) => this.deps.providers[key].ok) ?? TITLE_WRITING_PROVIDER_PREFERENCE[0]!)
      : (locked?.providerKey ?? parsed.data.providerKey ?? replayed?.providerKey ?? this.deps.defaultProvider
        ?? TITLE_WRITING_PROVIDER_PREFERENCE.find((key) => this.deps.providers[key].ok) ?? TITLE_WRITING_PROVIDER_PREFERENCE[0]!);
    let model = previous ? (replayed?.model ?? parsed.data.model) : (locked?.model ?? parsed.data.model ?? replayed?.model);
    if (!previous) {
      // New requests only: a retired provider is refused here, never moved to another provider.
      // Bailian is a new stored key and is not in the process-provider table.
      if ((locked?.providerKey === "ff-api" || parsed.data.providerKey === "ff-api"
        || locked?.providerKey === BAILIAN_WRITING_PROVIDER_KEY || parsed.data.providerKey === BAILIAN_WRITING_PROVIDER_KEY)
        && ((parsed.data.providerKey && parsed.data.providerKey !== locked?.providerKey)
          || (parsed.data.model && parsed.data.model !== locked?.model))) {
        return failure(409, "TITLE_WRITING_MODEL_UNAVAILABLE", { message: "编剧配置已更新，请刷新后确认模型。" });
      }
      if (providerKey === "ff-api") {
        const issue = await this.ffApiIssue(locked);
        if (issue === "TITLE_WRITING_MODEL_UNAVAILABLE") {
          return failure(409, issue, { providerKey, message: "当前编剧模型不可用，请联系管理员更换模型。" });
        }
        if (issue === "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE") {
          return failure(503, issue, { providerKey, message: "编剧存储尚未就绪，请联系运维" });
        }
        if (issue) return failure(503, issue, { providerKey });
      } else if (providerKey === BAILIAN_WRITING_PROVIDER_KEY) {
        if (!isBailianWritingKey(locked?.apiKey) || !locked.credentialRef
          || locked.providerAdapter !== BAILIAN_AI_SDK_ADAPTER || !this.deps.featureWritingCommit) {
          return failure(503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", { providerKey, missing: ["FEATURE_WRITING_KEY"] });
        }
        if (locked.modelUnavailable || !isBailianWritingModel(model)) return failure(400, "TITLE_WRITING_MODEL_UNAVAILABLE", { providerKey });
        if (!await this.deps.store.bailianStorageReady?.()) {
          return failure(503, "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE", { providerKey, missing: [BAILIAN_WRITING_MIGRATION] });
        }
      } else if (!isActiveTitleWritingProvider(providerKey)) {
        return failure(409, "TITLE_WRITING_PROVIDER_RETIRED", { providerKey, label: TITLE_WRITING_PROVIDER_LABELS[providerKey] });
      } else {
        const provider = this.deps.providers[providerKey];
        const featureKey = Boolean(locked?.apiKey);
        if (!featureKey && !provider.ok) return failure(503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", { providerKey, missing: provider.missing });
        if (!featureKey) model ??= provider.ok ? provider.models[0]! : undefined;
        if (!featureKey && provider.ok && model && !provider.models.includes(model)) return failure(400, "TITLE_WRITING_MODEL_UNAVAILABLE", { providerKey });
        if (featureKey && !model) return failure(503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", { providerKey, missing: provider.ok ? provider.missing : ["FEATURE_WRITING_MODEL"] });
        if (!await this.deps.store.providerStorageReady(providerKey)) {
          return failure(503, "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE", { providerKey, missing: [PROVIDER_MIGRATION_GAP] });
        }
      }
    }
    if (model === undefined) {
      const config = providerConfigFor(this.deps.providers, providerKey);
      model = config?.models[0];
    }
    // A replayed key whose body names no model and whose provider has no models left can only be compared, never sent.
    if (model === undefined) return failure(409, "IDEMPOTENCY_KEY_REUSED");
    const startedAt = this.now();
    const run = newTitleRun({
      workspaceId: this.deps.workspaceId,
      projectId,
      actorId: context.actorId,
      idempotencyKey: context.idempotencyKey,
      title: parsed.data.title,
      settings: frozen.settings,
      providerKey,
      model,
      now: startedAt,
      version: frozen.version,
      // A start stored before the DeepSeek adapter mark existed is compared with the input it was stored with, so its
      // replay is still answered from that run instead of being refused as a different request.
      withoutAdapterMark: replayed !== null && replayed.providerAdapter === undefined,
      ...(locked?.providerAdapter
        ? { providerAdapter: locked.providerAdapter }
        : replayed?.providerAdapter
          ? { providerAdapter: replayed.providerAdapter }
          : {}),
    });
    // The store looks the key up first: a replay of an existing run is returned whatever the quota is now. A new v2
    // run needs N+2 calls left in the rolling 24 hours; this reserves nothing. v1 keeps its existing per-call checks.
    const membership = this.deps.creatorMembership ?? installedCreatorMembership()?.store;
    const hold = previous
      ? { denied: null, holdId: null as string | null, keep() {}, async release() {} }
      : await openCreatorHold(membership, this.deps.workspaceId, context, "writing", projectId, "title-writing");
    if (hold.denied) return failure(402, hold.denied.code, { message: hold.denied.message });
    let created;
    try {
    created = await this.deps.store.createRun(run, {
      maxActiveRuns: this.deps.maxActiveRuns,
      ...(frozen.version === 2 ? {
        quota: {
          sinceIso: new Date(startedAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
          maxCallsPerDay: this.deps.maxCallsPerDay,
          requiredCalls: titleWritingRequiredCalls(frozen.settings.episodeCount),
        },
      } : {}),
    });
    if (created.kind === "blocked") {
      return created.code === "TITLE_WRITING_DAILY_QUOTA_LOW"
        ? failure(429, created.code, { requiredCalls: created.requiredCalls, remainingCalls: created.remainingCalls })
        : failure(429, created.code);
    }
    // Both contenders reserved the same unit only for the same project and run kind.
    if (created.kind !== "active" && created.bundle.run.projectId === projectId && !isScriptBreakdownRun(created.bundle.run)) hold.keep();
    // A start stored with prompt v2 or v3 and replayed after an upgrade is the same request, not a reused key.
    if (created.kind === "conflict" && !sameStartBeforeGuidance(created.bundle.run, run)) return failure(409, "IDEMPOTENCY_KEY_REUSED");
    // One AI task per work. Only a running title run is offered to be opened; a running script breakdown is named as the
    // other task and its run id is not exposed as a title run (the writing page could not show it).
    if (created.kind === "active") {
      return isScriptBreakdownRun(created.bundle.run)
        ? failure(409, "TITLE_WRITING_OTHER_TASK_ACTIVE", { taskKind: "script_breakdown" })
        : failure(409, "TITLE_WRITING_RUN_ACTIVE", { runId: created.bundle.run.id });
    }
    if (created.bundle.run.projectId !== projectId || isScriptBreakdownRun(created.bundle.run)) return failure(409, "IDEMPOTENCY_KEY_REUSED");
    if (created.kind === "created") {
      if (hold.holdId) await membership?.bindTask(hold.holdId, created.bundle.run.id);
      if (locked?.apiKey && locked.credentialRef && model) {
        await this.deps.featureWritingCommit?.({
          runId: created.bundle.run.id,
          projectId,
          providerKey: locked.providerKey,
          model,
          configVersion: locked.configVersion,
          credentialRef: locked.credentialRef,
        });
      }
      this.schedule(created.bundle.run.id);
    }
    return this.found(created.bundle, created.kind === "created" ? 201 : 200);
    } finally {
      await hold.release();
    }
  }

  /**
   * The settings a new run freezes, from the project's episode plan. A project with a plan gets a v2 run of exactly its
   * N and target seconds; sent values must equal them. A project without a plan keeps the v1 rules unchanged (three
   * episodes, 30–180 seconds), so requests saved by an older page replay to the same input and hash.
   */
  private async frozenSettings(projectId: string, sent: TitleWritingStart["settings"]):
    Promise<{ version: 1 | 2; settings: TitleWritingSettings } | { refusal: TitleWritingResult }> {
    const plan = await this.deps.projects.getProjectEpisodePlan(this.deps.workspaceId, projectId);
    // A series work is written by series writing only: title writing keeps its 1–6 episode contract.
    if (plan.writingMode === "series") return { refusal: failure(409, "TITLE_WRITING_SERIES_PROJECT") };
    if (plan.targetEpisodeSeconds === null) {
      const v1 = titleWritingSettingsSchema.safeParse(sent ?? {});
      if (!v1.success) return { refusal: failure(400, "VALIDATION_ERROR", { field: `settings.${v1.error.issues[0]?.path.join(".") ?? ""}` }) };
      return { version: 1, settings: v1.data };
    }
    if (!await this.deps.projects.episodePlanReady()) return { refusal: failure(503, "TITLE_WRITING_EPISODE_PLAN_UNAVAILABLE") };
    const planned = { episodeCount: plan.episodeCount, targetEpisodeSeconds: plan.targetEpisodeSeconds };
    if ((sent?.episodeCount !== undefined && sent.episodeCount !== plan.episodeCount)
      || (sent?.episodeSeconds !== undefined && sent.episodeSeconds !== plan.targetEpisodeSeconds)) {
      return { refusal: failure(409, "TITLE_WRITING_PLAN_MISMATCH", planned) };
    }
    return { version: 2, settings: { episodeCount: plan.episodeCount, episodeSeconds: plan.targetEpisodeSeconds, style: (sent?.style ?? "").trim() } };
  }

  async startReceipt(projectId: string, actorId: string, key?: string): Promise<TitleWritingResult> {
    if (!key?.trim() || key.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const bundle = await this.deps.store.findRunByKey(this.deps.workspaceId, actorId, key);
    const receipt = bundle?.run.projectId === projectId && !isScriptBreakdownRun(bundle.run) ? { projectId, runId: bundle.run.id } : null;
    return { status: 200, body: { receipt } };
  }

  async latest(projectId: string): Promise<TitleWritingResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const bundle = await this.deps.store.latestRun(this.deps.workspaceId, projectId);
    return { status: 200, body: { run: bundle ? titleRunView(bundle) : null } };
  }

  async get(projectId: string, runId: string): Promise<TitleWritingResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    return this.found(await this.deps.store.getRun(this.deps.workspaceId, projectId, runId));
  }

  /** Stops later steps. A call already sent keeps its real outcome; billing stays unknown either way. */
  async cancel(projectId: string, runId: string): Promise<TitleWritingResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const existing = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!existing || isScriptBreakdownRun(existing.run)) return failure(404, "NOT_FOUND");
    return this.found(await this.deps.store.requestCancel(this.deps.workspaceId, projectId, runId, this.now().toISOString()));
  }

  /**
   * Resumes only what the person saw: the confirmation must name exactly the run's current uncertain calls, checked in
   * the store transaction. The Idempotency-Key identifies this one action; a replay after a lost receipt returns the
   * current run and never resets or sends anything again.
   */
  async resume(projectId: string, runId: string, body: unknown, token: OperatorProof | string | undefined, context: StudioContext): Promise<TitleWritingResult> {
    const refused = await this.gate(token);
    if (refused) return refused;
    if (!context.idempotencyKey || context.idempotencyKey.length > 200) return failure(400, "VALIDATION_ERROR", { field: "Idempotency-Key" });
    await this.deps.projects.getProject(this.deps.workspaceId, projectId);
    const parsed = titleWritingResumeSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR", { field: parsed.error.issues[0]?.path.join(".") ?? "body" });
    const existing = await this.deps.store.getRun(this.deps.workspaceId, projectId, runId);
    if (!existing || isScriptBreakdownRun(existing.run)) return failure(404, "NOT_FOUND");
    // The store decides under the run lock, after its replay check, whether this resume would send a call: only then
    // must the run's own provider and model be ready. A replayed resume and a resume that only saves an answer already
    // stored need no provider. A retired provider is never ready, so its run is never sent for again.
    const runProvider = existing.run.input.providerKey;
    const legacy = isLegacyDeepseekRun(existing.run.input);
    const provider = providerConfigFor(this.deps.providers, runProvider);
    const ffApiReady = runProvider === "ff-api" && "providerAdapter" in existing.run.input
      && existing.run.input.providerAdapter === FF_API_WRITING_ADAPTER && await this.deps.store.ffApiStorageReady?.() === true;
    const sdk = sdkWritingKind(runProvider, "providerAdapter" in existing.run.input ? existing.run.input.providerAdapter : undefined);
    const sdkReady = sdk === "bailian"
      ? isBailianWritingModel(existing.run.input.model) && await this.deps.store.bailianStorageReady?.() === true
      : sdk !== null;
    const confirmed = parsed.data.confirmUncertainCallIds;
    const quota = writingResumeQuotaCheck(this.deps.creatorMembership ?? installedCreatorMembership()?.store, existing.run, "title-writing");
    const prepared = await this.deps.store.prepareResume(this.deps.workspaceId, projectId, runId, {
      ...(quota ? { reserveForSend: quota } : {}),
      resumeKey: context.idempotencyKey,
      requestHash: hashTitleResume(runId, confirmed),
      confirmedCallIds: confirmed,
      maxActiveRuns: this.deps.maxActiveRuns,
      // A DeepSeek run from before the retirement is never sent for again (only an answer already stored may be saved).
      providerReady: !legacy && (
        ffApiReady || sdkReady
        || (provider !== null && provider.ok && provider.models.includes(existing.run.input.model))
      ),
    }, this.now().toISOString());
    if (prepared.kind === "quota_denied") return failure(402, prepared.denial.code, { message: prepared.denial.message });
    if (prepared.kind === "replayed") return this.found(prepared.bundle);
    if (prepared.kind !== "ok") {
      if (prepared.kind === "not_found") return failure(404, "NOT_FOUND");
      if (prepared.kind === "active") return failure(409, "TITLE_WRITING_RUN_ACTIVE", { runId });
      if (prepared.kind === "active_cap") return failure(429, "TITLE_WRITING_ACTIVE_RUN_CAP");
      if (prepared.kind === "needs_confirmation") return failure(409, "TITLE_WRITING_NEEDS_CONFIRMATION");
      if (prepared.kind === "stale_confirmation") return failure(409, "TITLE_WRITING_CONFIRMATION_STALE");
      if (prepared.kind === "key_conflict") return failure(409, "IDEMPOTENCY_KEY_REUSED");
      if (prepared.kind === "provider_unconfigured") {
        if (legacy) return failure(409, "TITLE_WRITING_LEGACY_RUN", { providerKey: runProvider, model: existing.run.input.model });
        if (provider?.ok && !provider.models.includes(existing.run.input.model)) {
          return failure(409, "TITLE_WRITING_RUN_MODEL_UNAVAILABLE", { providerKey: runProvider, model: existing.run.input.model });
        }
        if (runProvider === "ff-api") return failure(503, "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE", { providerKey: runProvider });
        if (sdk) {
          return failure(503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", { providerKey: runProvider, missing: ["FEATURE_WRITING_KEY"] });
        }
        return isActiveTitleWritingProvider(runProvider)
          ? failure(503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", { providerKey: runProvider, missing: provider && !provider.ok ? provider.missing : [] })
          : failure(409, "TITLE_WRITING_PROVIDER_RETIRED", {
            providerKey: runProvider,
            label: storedTitleWritingProviderLabel(runProvider),
          });
      }
      return failure(409, "TITLE_WRITING_NOT_RESUMABLE");
    }
    this.schedule(runId);
    return this.found(prepared.bundle);
  }

  async placeScripts(projectId: string, runId: string, body: unknown, context: StudioContext): Promise<TitleWritingResult> {
    const refused = await this.readable(projectId);
    if (refused) return refused;
    const parsed = placeSchema.safeParse(body ?? {});
    if (!parsed.success) return failure(400, "VALIDATION_ERROR");
    const placed = await this.deps.store.placeScripts(this.deps.workspaceId, projectId, runId,
      { acceptStoryChanged: parsed.data.acceptStoryChanged }, context.actorId, this.now().toISOString());
    if (placed.kind !== "ok") {
      if (placed.kind === "not_found") return failure(404, "NOT_FOUND");
      if (placed.kind === "not_ready") return failure(409, "TITLE_WRITING_NOT_READY");
      if (placed.kind === "story_not_approved") return failure(409, "TITLE_WRITING_STORY_NOT_APPROVED");
      if (placed.kind === "plan_mismatch") return failure(409, "TITLE_WRITING_PLAN_MISMATCH");
      return failure(409, "TITLE_WRITING_STORY_CHANGED");
    }
    return this.found(placed.bundle);
  }

  /**
   * Fences expired executors of this workspace always; continues its runs (which may send) only while the feature is
   * on. Runs of other workspaces are never read, fenced, finished or sent for.
   */
  async maintain(): Promise<void> {
    if (!await this.deps.store.storageReady()) return;
    if (this.active()) {
      await this.deps.engine.maintain();
      return;
    }
    await this.deps.store.recoverExpired(this.deps.workspaceId, this.now().toISOString());
  }
}
