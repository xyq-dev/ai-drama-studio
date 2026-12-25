import { WritingQuota, writingAvailability } from "../admin/writing-quota";
import type { WritingQuotaSettings } from "@ai-drama/contracts";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { isAbsolute, dirname, join } from "node:path";
import {
  JobPersistenceService,
  CharacterReferenceStore,
  MediaAssetStore,
  MockTextService,
  PostgresAutoCreationStore,
  PostgresSeriesWritingStore,
  PostgresTitleWritingStore,
  PostgresWritingCandidateStore,
  PostgresFilmProductionStore, PersistenceError, storeActorId, storeOwnerAccountFilter,
  RuntimeStore,
  ShortSequelStore,
  TextChainService,
  VimaxPreviewSourceStore,
  VimaxCandidateStore,
  closePostgresPool,
  createPostgresPool, registerWritingQuota, readWritingQuotaUsage,
  openStorageSettingsStore, storageSettingsOptions,
  type PostgresPool,
} from "@ai-drama/database";
import { studioWritingProviders } from "./writing-channels";
import { writingFeatureBinding } from "./feature-writing-binding";
import { sampleVideoGenerationEnabled, realMediaAccessAllowed, filmMediaObjectSchema, type FilmProductionRun, type AutoCreationOptionsView, type TitleRunKind } from "@ai-drama/contracts";
import {
  ServerRealMediaRuntime, AutoCreationEngine, SeriesWritingEngine, TitleWritingEngine, WritingCandidateExecutor, DefaultFilmProductionExecutor, assertFilmMediaStage, createFetchTransport, createResearchFetcher, titleWritingProviderConfigs,
} from "@ai-drama/providers";
import { creatorAccountIdFromActor, AUTO_CREATION_DEFAULT_ALLOWED_HOSTS, OCEAN_ENGINE_ENTRY_URLS } from "@ai-drama/domain";
import { AutoCreationService } from "./auto-creation.service";
import { ShortSequelAiService } from "./short-sequel-ai.service";
import { SeriesWritingService } from "./series-writing.service";
import type { ApiEnv } from "../config/env";
import { siteAuthFromEnv } from "../auth/site-auth.config";
import { ScriptBreakdownService } from "./script-breakdown.service";
import { VimaxPreviewService } from "./vimax-preview.service";
import { VimaxCandidateService } from "./vimax-candidate.service";
import { StudioService } from "./studio.service";
import { TitleWritingService } from "./title-writing.service";
import { writingWorkspaceIdle } from "./writing-activation";
import { WritingCandidateService } from "./writing-candidate.service";
import { adminBootstrap } from "../admin/admin-bootstrap";
import { AdminModelsService, managedProviderConfigs } from "../admin/admin-models.service";
import { FeatureConfigService } from "../admin/feature-config.service";
import { featureWritingProbe, featureProbeBlockReason } from "../admin/feature-writing-probe";
import { FeatureConfigVault, featureVaultPath } from "../admin/feature-config-vault";
import { FeatureUsageStore, featureUsagePath } from "../admin/feature-usage-store";
import { OperationLogStore, operationLogPath, setOperationJournal } from "../admin/operation-log-store";
import { readSkillRuns } from "../admin/skill-run-reader";
import { legacyLiveFor, legacySecretFor } from "../admin/feature-config.legacy";
import {
  PostgresVimaxPlanningStore, RealMediaStore, PostgresSpeechStore, PostgresSpeechBatchStore, PostgresVoiceComposeStore,
  UploadSessionStore,
} from "@ai-drama/database";
import { VimaxPlanningExecutor, createRealMediaReceiptCipher, MediaS3Client, ManagedStorageRouter, readVerifiedS3MediaObject, readVerifiedUploadObject } from "@ai-drama/providers";
import { StorageSettingsService } from "../admin/storage-settings.service";
import { VimaxPlanningService } from "./vimax-planning.service";
import { RealMediaService } from "./real-media.service";
import { SpeechService } from "./speech.service";
import { BailianTtsAdminService } from "../admin/bailian-tts-admin.service";
import { BailianTtsVault } from "../admin/bailian-tts-vault";
import { BailianSpeech } from "./bailian-speech";
import { reserveBailianSpeech } from "./bailian-speech-budget";
import { KokoroSpeech } from "./kokoro-speech";
import { DubbingDirectorService } from "./dubbing-director.service";
import { DubbingDirectorStore } from "./dubbing-director-store";
import { DubbingLibrary } from "./dubbing-library";
import { DubbingSqlStore } from "./dubbing-sql";
import { VoiceComposeService } from "./voice-compose.service";
import { AssetUploadService } from "./asset-upload.service";
import { FilmProductionService } from "./film-production.service";
import { assertFilmRunProfile, filmProfileVersions } from "./film-media-grants";
import { FilmMediaService } from "./film-media.service";
import { CastingService } from "./casting.service";
import { FrameBoardService } from "./frame-board.service";
import { StudioFrameProvider } from "./frame-provider";
import { portraitAccess } from "./portrait-access";
import { PostgresFilmMediaStore } from "./film-media-store";
import { FilmAutoSpeech } from "./film-auto-speech";
import { FilmAutoVideo } from "./film-auto-video";
import { FilmMediaProduction } from "./film-media-production";
import { FilmModelGateway } from "./film-model-gateway";
import { requireWritingForNewProject } from "../membership/creator-task-guard";

/** Title writing recovery pass. Only expired leases are fenced, so a live run is never touched. */
const TITLE_WRITING_MAINTENANCE_MS = 15_000;

@Injectable()
export class StudioRuntime implements OnModuleDestroy {
  readonly store: RuntimeStore;
  readonly service: StudioService;
  readonly titleWriting: TitleWritingService | null;
  private readonly titleMaintenance: NodeJS.Timeout | null;
  private readonly candidateMaintenance: NodeJS.Timeout | null;
  private readonly autoMaintenance: NodeJS.Timeout | null;
  private readonly seriesMaintenance: NodeJS.Timeout | null;
  private readonly planningMaintenance: NodeJS.Timeout | null;
  private readonly filmMaintenance: NodeJS.Timeout | null;

  constructor(
    readonly pool: PostgresPool,
    service: StudioService,
    store: RuntimeStore,
    titleWriting: TitleWritingService | null = null,
    readonly adminModels: AdminModelsService | null = null,
    /** Whether the model console routes are open (MODEL_ADMIN_ENABLED); access itself needs the site login. */
    readonly adminConsoleEnabled = false,
    /** Script breakdown: same switch, token, providers, quota and engine as title writing. */
    readonly scriptBreakdown: ScriptBreakdownService | null = null,
    /** Online candidates of the workbench writing assistant: same switch, operator, providers and daily cap. */
    readonly writingCandidates: WritingCandidateService | null = null,
    /** AI automatic creation: title writing's switch, operator, providers and limits, plus AUTO_CREATION_ENABLED. */
    readonly autoCreation: AutoCreationService | null = null,
    /** Series writing (1–60 episodes): title writing's switch, operator, providers and limits, plus SERIES_WRITING_ENABLED. */
    readonly seriesWriting: SeriesWritingService | null = null,
    /** Read-only single-scene candidate previews; no paid engine, task or persistence dependency. */
    readonly vimaxPreview: VimaxPreviewService | null = null,
    /** Imported candidates and two explicit local writes. No provider or maintenance loop. */
    readonly vimaxCandidates: VimaxCandidateService | null = null,
    readonly vimaxPlanning: VimaxPlanningService | null = null,
    readonly realMedia: RealMediaService | null = null,
    readonly speech: SpeechService | null = null,
    readonly voiceCompose: VoiceComposeService | null = null,
    private readonly closeMediaStorage: (() => void) | null = null,
    readonly storageSettings: StorageSettingsService | null = null,
    readonly shortSequelAi: ShortSequelAiService | null = null,
    /** Image uploads for storyboard/source; uses object storage without image-provider keys. */
    readonly assetUpload: AssetUploadService | null = null,
    /** Per-feature drafts. Null when the encrypted admin directory is not configured. */
    readonly featureConfig: FeatureConfigService | null = null,
    readonly filmProduction: FilmProductionService | null = null,
    readonly filmMedia: FilmMediaService | null = null,
    readonly bailianTtsAdmin: BailianTtsAdminService | null = null,
    readonly casting: CastingService | null = null,
    readonly frameBoard: FrameBoardService | null = null,
  ) {
    this.service = service;
    this.store = store;
    this.titleWriting = titleWriting;
    // After a restart, runs whose executor lease expired are fenced and, while the feature is on, continued.
    this.titleMaintenance = titleWriting
      ? setInterval(() => { void titleWriting.maintain().catch(() => undefined); }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.titleMaintenance?.unref();
    // Expired candidate leases become rejected (never sent) or unknown (maybe sent); nothing is ever resent.
    this.candidateMaintenance = writingCandidates
      ? setInterval(() => { void writingCandidates.maintain().catch(() => undefined); }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.candidateMaintenance?.unref();
    // Automatic creation runs: expired leases are fenced always; runs continue only while the feature is on.
    this.autoMaintenance = autoCreation
      ? setInterval(() => { void autoCreation.maintain().catch(() => undefined); }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.autoMaintenance?.unref();
    // Series jobs: expired leases are fenced always; jobs continue only while the feature is on.
    this.seriesMaintenance = seriesWriting
      ? setInterval(() => { void seriesWriting.maintain().catch(() => undefined); }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.seriesMaintenance?.unref();
    this.planningMaintenance = vimaxPlanning
      ? setInterval(() => { void vimaxPlanning.maintain().catch(() => undefined); }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.planningMaintenance?.unref();
    // Reclaim abandoned staging files even while new production runs are disabled.
    this.filmMaintenance = filmProduction || filmMedia
      ? setInterval(() => {
        if (filmProduction) void filmProduction.maintain().catch(() => undefined);
        if (filmMedia) void filmMedia.maintain().catch(() => undefined);
      }, TITLE_WRITING_MAINTENANCE_MS)
      : null;
    this.filmMaintenance?.unref();
  }

  static async open(env: ApiEnv): Promise<StudioRuntime> {
    const admin = adminBootstrap(env);
    const pool = createPostgresPool({
      connectionString: env.DATABASE_URL,
      connectionTimeoutMs: env.HEALTH_CHECK_TIMEOUT_MS,
      statementTimeoutMs: 10_000,
      queryTimeoutMs: 10_000,
    });
    const store = new RuntimeStore(pool);
    const workspaceId = await store.requireActiveWorkspace(env.APP_WORKSPACE_ID);
    const legacyStorage = { provider: "s3" as const, prefix: "", endpoint: env.S3_ENDPOINT, region: env.S3_REGION,
      bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, forcePathStyle: env.S3_FORCE_PATH_STYLE };
    let storageAuthority: Awaited<ReturnType<typeof openStorageSettingsStore>>;
    try { storageAuthority = await openStorageSettingsStore(pool, workspaceId, env, legacyStorage); }
    catch (error) { await closePostgresPool(pool); throw error; }
    const storageOptions = storageSettingsOptions(env);
    const storageSettings = storageAuthority && storageOptions.enabled ? new StorageSettingsService(storageAuthority, storageOptions) : null;
    const jobs = new JobPersistenceService(pool);
    const textChain = new TextChainService(pool);
    const absoluteDir = env.MOCK_OBJECT_DIR && isAbsolute(env.MOCK_OBJECT_DIR) ? env.MOCK_OBJECT_DIR : null;
    const nonProduction = env.NODE_ENV !== "production";
    const siteLoginValid = siteAuthFromEnv(env).kind === "enabled";
    const realAccessAllowed=realMediaAccessAllowed({nodeEnv:env.NODE_ENV,siteAuthConfigured:siteLoginValid,
      allowProduction:env.REAL_MEDIA_ENV?.REAL_MEDIA_ALLOW_PRODUCTION==="true"});
    // Archive access is separate from the explicitly enabled automatic film runtime.
    const receiptCipher = createRealMediaReceiptCipher(env.REAL_MEDIA_ENV ?? {});
    const titleWritingAllowProduction = env.TITLE_WRITING_ALLOW_PRODUCTION && siteLoginValid;
    const titleWritingEnabled = env.TITLE_WRITING_ENABLED && (nonProduction || titleWritingAllowProduction);
    // Script breakdown has its own switch: turning on title writing never starts or resumes a breakdown.
    const scriptBreakdownEnabled = nonProduction && env.TITLE_WRITING_ENABLED && env.SCRIPT_BREAKDOWN_ENABLED;
    const mockImageEnabled = nonProduction && env.M3_MOCK_IMAGE_ENABLED && Boolean(absoluteDir);
    const mockAvEnabled = nonProduction && env.M3_MOCK_AV_ENABLED && Boolean(absoluteDir);
    const mockSmEnabled = nonProduction && env.M3_MOCK_SUBTITLE_MUSIC_ENABLED && Boolean(absoluteDir);
    const realComposeAllowed = realAccessAllowed && Boolean(receiptCipher);
    const configuredComposeDir = env.M4_COMPOSE_OBJECT_DIR;
    const composeObjectDir = (nonProduction || realComposeAllowed) && configuredComposeDir && isAbsolute(configuredComposeDir)
      ? configuredComposeDir : null;
    const localComposeEnabled = env.M4_LOCAL_COMPOSE_ENABLED && Boolean(composeObjectDir && (absoluteDir || realComposeAllowed));
    const episodeComposeEnabled = env.M4_LOCAL_EPISODE_COMPOSE_ENABLED && Boolean(composeObjectDir);
    const titleStore = new PostgresTitleWritingStore(pool, textChain);
    const autoStore = new PostgresAutoCreationStore(pool, textChain);
    const candidateStore = new PostgresWritingCandidateStore(pool);
    let adminModels: AdminModelsService | null;
    try {
      // Activation waits until no paid text work of the workspace is sending with the active configuration.
      adminModels = admin ? await AdminModelsService.open(env, admin, () => writingWorkspaceIdle(pool, workspaceId),
        { enabled: titleWritingEnabled, productionBlocked: !nonProduction && !titleWritingAllowProduction, siteOperator: siteLoginValid },
      async () => ({
        titleWriting: await titleStore.storageReady(),
        claude: await titleStore.providerStorageReady("anthropic"),
        candidates: await candidateStore.storageReady(),
        deepseek: await candidateStore.providerStorageReady("deepseek"),
      })) : null;
    } catch (error) {
      await closePostgresPool(pool);
      throw error;
    }
    const legacyModels = () => adminModels?.runtimeSettings() ?? null;
    let featureConfig: FeatureConfigService | null = null;
    if (admin) {
      try {
        featureConfig = await FeatureConfigService.open({
          vault: await FeatureConfigVault.open({ path: featureVaultPath(admin.path), masterKey: admin.masterKey }),
          usage: new FeatureUsageStore(featureUsagePath(admin.path)),
          probe: featureWritingProbe(globalThis.fetch, { env, siteLoginValid }),
          directoryFetch: globalThis.fetch,
          homeWorkspaceId: workspaceId,
          legacy: {
            live: async () => ({
              writing: legacyLiveFor("writing", legacyModels()), storyboard: null, voice: null,
            }),
            secret: async (feature, vendor) => legacySecretFor(feature, vendor, legacyModels()),
            vendorSecret: async (feature, vendor) =>
              feature === "writing" && vendor === "deepseek" ? adminModels?.vendorSecret(vendor) ?? null : null,
          },
          policy: {
            frameContext: { env, siteLoginValid },
            readSkillRuns: () => readSkillRuns(pool, workspaceId),
            ffApiWritingStorageReady: () => titleStore.ffApiStorageReady(),
            probeBlockReason: (feature, vendor, model, imagePriceCny) =>
              featureProbeBlockReason(feature, vendor, { env, siteLoginValid }, model, imagePriceCny),
          },
        });
      } catch (error) {
        await closePostgresPool(pool);
        throw error;
      }
    }
    const managed = adminModels?.runtimeSettings();
    const titleProviders = managed ? managedProviderConfigs(managed) : studioWritingProviders(titleWritingProviderConfigs({}));
    const maxCallsPerDay = managed?.maxCallsPerDay ?? env.TITLE_WRITING_MAX_CALLS_PER_DAY;
    const maxActiveRuns = managed?.maxActiveRuns ?? env.TITLE_WRITING_MAX_ACTIVE_RUNS;
    const initialQuota: WritingQuotaSettings = { mode: "fixed", maxCallsPerDay, maxActiveRuns, warningPercent: 80 };
    const usage = (settings: WritingQuotaSettings, required: number) =>
      readWritingQuotaUsage(pool, workspaceId, new Date(), settings, required);
    const quota = admin && adminModels ? new WritingQuota(admin, workspaceId, initialQuota, usage, async () => {
      const current = await featureConfig?.readBinding("writing");
      return current && !current.modelUnavailable && current.secret ? { provider: current.vendor, model: current.model } : null;
    }) : null;
    const writingLimits = async () => quota ? await quota.settings() : initialQuota;
    if (adminModels && quota) {
      adminModels.writingQuota = quota;
      registerWritingQuota(pool, workspaceId, writingLimits);
    }
    // The shared recovery engine must enforce the same authorization as the HTTP services, for each run kind.
    const allowedRunKinds: TitleRunKind[] = [];
    if (titleWritingEnabled) allowedRunKinds.push("title");
    if (scriptBreakdownEnabled) allowedRunKinds.push("script_breakdown");
    // Only the real fetch transport is wired. A missing configuration never falls back to a Mock answer. One engine
    // drives runs of both kinds, so recovery and the per-run in-process guard cover title writing and breakdowns alike.
    const writingBinding = writingFeatureBinding(featureConfig, workspaceId);
    const { installCreatorMembership } = await import("../membership/creator-task-guard");
    const { PostgresMembershipStore } = await import("../membership/membership-store");
    const membership = new PostgresMembershipStore(pool);
    installCreatorMembership(membership, workspaceId);
    const titleEngine = new TitleWritingEngine({
      workspaceId,
      store: titleStore,
      providers: titleProviders,
      transport: createFetchTransport(),
      sdkFetch: globalThis.fetch,
      maxCallsPerDay,
      allowedRunKinds,
      ...writingBinding.engine,
      ...(featureConfig ? {
        onProductionExchange: async (event) => {
          const locked = await featureConfig!.credentialForTask("writing", workspaceId, event.runId);
          const usage = event.usage.status === "present" && event.usage.totalTokens !== null
            ? { status: "present" as const, amount: event.usage.totalTokens, unit: "token" as const }
            : { status: "unknown" as const };
          await featureConfig!.recordExecution({
            feature: "writing",
            workspaceId,
            projectId: event.projectId,
            projectLabel: event.projectId,
            episodeId: null,
            episodeLabel: "整部作品",
            taskId: event.runId,
            actorId: event.actorId,
            vendor: locked?.vendor ?? event.providerKey,
            model: event.model,
            configVersion: locked?.versionId ?? null,
            credentialRef: locked?.credentialRef ?? null,
            vendorRequestId: event.vendorRequestId,
            result: event.result,
            usage,
            cost: { status: "pending" },
          });
        },
      } : {}),
    });
    const configuredDefault = managed ? managed.defaultProvider : env.TITLE_WRITING_DEFAULT_PROVIDER;
    const defaultProvider = configuredDefault === "deepseek" ? configuredDefault : null;
    // Options say when the console holds saved settings this API has not applied yet (never a value, never a gate).
    const configurationPending = adminModels ? async () => await adminModels!.pendingRestart() : undefined;
    const titleWriting = new TitleWritingService({
      writingLimits,
      workspaceId,
      nodeEnv: env.NODE_ENV,
      enabled: titleWritingEnabled,
      allowProduction: titleWritingAllowProduction,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null,
      siteOperator: siteLoginValid,
      defaultProvider,
      providers: titleProviders,
      store: titleStore,
      engine: titleEngine,
      projects: store,
      maxCallsPerDay,
      maxActiveRuns,
      ...(configurationPending ? { configurationPending } : {}),
      ...writingBinding.service,
    });
    const scriptBreakdown = new ScriptBreakdownService({
      writingLimits,
      workspaceId,
      nodeEnv: env.NODE_ENV,
      enabled: scriptBreakdownEnabled,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null,
      siteOperator: siteLoginValid,
      defaultProvider,
      providers: titleProviders,
      store: titleStore,
      engine: titleEngine,
      projects: store,
      maxCallsPerDay,
      maxActiveRuns,
    });
    const writingCandidates = new WritingCandidateService({
      writingLimits,
      ...(featureConfig && { skillEnabled: (id) => featureConfig!.skillEnabled(id) }),
      workspaceId,
      nodeEnv: env.NODE_ENV,
      enabled: titleWritingEnabled,
      allowProduction: titleWritingAllowProduction,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null,
      siteOperator: siteLoginValid,
      defaultProvider,
      providers: titleProviders,
      store: candidateStore,
      creatorMembership: membership,
      executor: new WritingCandidateExecutor({ workspaceId, store: candidateStore, providers: titleProviders, transport: createFetchTransport() }),
      projects: store,
      maxCallsPerDay,
      ...(configurationPending ? { configurationPending } : {}),
    });
    // AI automatic creation needs title writing to be active and its own switch. Public pages are read only when
    // AUTO_CREATION_RESEARCH_FETCH=true, and only from the allowed hosts (official Ocean Engine hosts by default).
    const autoCreationEnabled = titleWritingEnabled && env.AUTO_CREATION_ENABLED;
    // Explain each missing prerequisite separately without changing the authorization decision.
    const disabledReasons: NonNullable<AutoCreationOptionsView["disabledReasons"]> = [];
    if (!env.AUTO_CREATION_ENABLED) disabledReasons.push("auto_creation");
    if (!env.TITLE_WRITING_ENABLED) disabledReasons.push("title_writing");
    if (!nonProduction && !env.TITLE_WRITING_ALLOW_PRODUCTION) disabledReasons.push("production_permission");
    if (!nonProduction && !siteLoginValid) disabledReasons.push("site_login");
    const allowedHosts = env.AUTO_CREATION_RESEARCH_HOSTS ? env.AUTO_CREATION_RESEARCH_HOSTS.split(",") : [...AUTO_CREATION_DEFAULT_ALLOWED_HOSTS];
    const autoEngine = new AutoCreationEngine({
      workspaceId,
      store: autoStore,
      sdkFetch: globalThis.fetch,
      providers: titleProviders,
      transport: createFetchTransport(),
      maxCallsPerDay,
      ...writingBinding.engine,
      ...(env.AUTO_CREATION_RESEARCH_FETCH ? { fetchPages: createResearchFetcher({ allowedHosts }), defaultResearchUrls: [...OCEAN_ENGINE_ENTRY_URLS] } : {}),
    });
    const autoCreation = new AutoCreationService({
      quotaPreview: async (required) => {
        const policy = await writingLimits();
        return { policy, availability: await writingAvailability(policy, required, usage) };
      },
      workspaceId,
      creatorMembership: membership,
      enabled: autoCreationEnabled,
      disabledReasons,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null,
      siteOperator: siteLoginValid,
      defaultProvider,
      providers: titleProviders,
      store: autoStore,
      engine: autoEngine,
      projects: store,
      maxCallsPerDay,
      maxActiveRuns,
      research: { fetchEnabled: env.AUTO_CREATION_RESEARCH_FETCH, allowedHosts },
      ...(configurationPending ? { configurationPending } : {}),
      ...writingBinding.service,
      ...(writingBinding.engine.featureCredential ? { featureCredential: writingBinding.engine.featureCredential } : {}),
    });
    const shortSequelAi = new ShortSequelAiService({ workspaceId, enabled: autoCreationEnabled,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null, siteOperator: siteLoginValid, defaultProvider,
      providers: titleProviders, source: new ShortSequelStore(pool), store: candidateStore,
      transport: createFetchTransport(), maxCallsPerDay, maxActiveRuns });
    // Series writing needs title writing to be active and its own switch; research reads follow the automatic creation settings.
    const seriesStore = new PostgresSeriesWritingStore(pool, textChain);
    const seriesEngine = new SeriesWritingEngine({
      workspaceId,
      store: seriesStore,
      providers: titleProviders,
      transport: createFetchTransport(),
      maxCallsPerDay,
      maxActiveRuns,
      ...(env.AUTO_CREATION_RESEARCH_FETCH ? { fetchPages: createResearchFetcher({ allowedHosts }), defaultResearchUrls: [...OCEAN_ENGINE_ENTRY_URLS] } : {}),
    });
    const seriesWriting = new SeriesWritingService({
      writingLimits,
      workspaceId,
      enabled: titleWritingEnabled && env.SERIES_WRITING_ENABLED,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null,
      siteOperator: siteLoginValid,
      defaultProvider,
      providers: titleProviders,
      store: seriesStore,
      engine: seriesEngine,
      projects: store,
      maxCallsPerDay,
      maxActiveRuns,
      research: { fetchEnabled: env.AUTO_CREATION_RESEARCH_FETCH, allowedHosts },
      ...(configurationPending ? { configurationPending } : {}),
    });
    const vimaxProductionAllowed = env.VIMAX_ALLOW_PRODUCTION === true && siteLoginValid;
    const planningStore = new PostgresVimaxPlanningStore(pool);
    const vimaxPlanning = new VimaxPlanningService({
      writingLimits, workspaceId, nodeEnv: env.NODE_ENV,
      ...(featureConfig && { skillEnabled: (id) => featureConfig!.skillEnabled(id) }),
      enabled: titleWritingEnabled && env.VIMAX_PLANNING_ENABLED === true,
      allowProduction: vimaxProductionAllowed, siteAuthRequired: siteLoginValid, siteOperator: siteLoginValid,
      operatorToken: env.TITLE_WRITING_OPERATOR_TOKEN ?? null, defaultProvider, providers: titleProviders,
      store: planningStore, executor: new VimaxPlanningExecutor({ workspaceId, store: planningStore, providers: titleProviders,
        transport: createFetchTransport() }), maxCallsPerDay, maxActiveRuns });

    const mediaAssets = new MediaAssetStore(pool);
    const mediaStore = new RealMediaStore(pool, receiptCipher ? { receiptCipher } : {});
    const speechStore = new PostgresSpeechStore(pool, jobs);
    const objectStore = storageAuthority
      ? new ManagedStorageRouter(storageAuthority, storageOptions)
      : new MediaS3Client(legacyStorage);
    const mediaClient = receiptCipher ? objectStore : null;
    const assetUpload = new AssetUploadService({
      workspaceId,
      store: new UploadSessionStore(pool),
      objects: objectStore,
    });
    // Legacy quotes cannot be activated by old credentials, paid-media flags, or a client-supplied provider.
    const realMedia = new RealMediaService({
      workspaceId, enabled: false, readEnabled: realAccessAllowed, characterReferenceGate: env.M3_CHARACTER_REFERENCE_GATE,
      store: mediaStore, jobs, assets: mediaAssets, configurationFor: async () => null,
      objects: {
        // Generated media reads require receipt protection. Uploaded sources have their own content verification.
        readVerified: mediaClient
          ? (asset, scope) => readVerifiedS3MediaObject(mediaClient, asset, scope)
          : async () => { throw new Error("MEDIA_OBJECT_CONTENT_INVALID"); },
        readUpload: (asset, scope) => readVerifiedUploadObject(objectStore, asset, scope),
      },
    });
    const reserveFor = (limit: number) => reserveBailianSpeech(workspaceId, jobs, membership, limit);
    const bailianTtsAdmin = admin ? new BailianTtsAdminService({
      vault: new BailianTtsVault(admin), env, loginEnabled: siteLoginValid, reserveFor,
    }) : null;
    const kokoro = KokoroSpeech.fromEnv(env, siteLoginValid);
    const director = new DubbingDirectorService({
      store: DubbingDirectorStore.beside(admin?.path ?? null),
      library: new DubbingLibrary(admin?.path ? join(dirname(admin.path), "dubbing-library") : null),
      records: new DubbingSqlStore(pool, workspaceId, objectStore),
      kokoro,
      bailian: async () => {
        try {
          const view = bailianTtsAdmin ? await bailianTtsAdmin.view() : null;
          if (!view) return { ready: false, reason: "阿里云百炼尚未配置。", keyConfigured: false, maxCallsPerDay: null, revision: null };
          const ready = Boolean(view.enabled && view.keyConfigured && view.verification === "passed");
          const reason = ready ? null : !view.keyConfigured ? "尚未配置百炼密钥。" : view.verification !== "passed" ? "百炼试音尚未通过。" : "百炼配音未启用。";
          return { ready, reason, keyConfigured: view.keyConfigured, maxCallsPerDay: view.maxCallsPerDay, revision: view.revision };
        } catch {
          return { ready: false, reason: "百炼配置暂时无法读取。", keyConfigured: false, maxCallsPerDay: null, revision: null };
        }
      },
      textBinding: async () => {
        const binding = featureConfig ? await featureConfig.readBinding("writing") : null;
        if (!binding || binding.modelUnavailable || !binding.secret) return null;
        if (binding.vendor !== "deepseek" && binding.vendor !== "ff-api") return null;
        return { provider: binding.vendor, model: binding.model, apiKey: binding.secret };
      },
    });
    const speech = new SpeechService({ workspaceId, store: speechStore, batchStore: new PostgresSpeechBatchStore(pool, jobs),
      bailian: bailianTtsAdmin ? BailianSpeech.dynamic(() => bailianTtsAdmin.runtime(), reserveFor)
        : BailianSpeech.fromEnv(env, siteLoginValid, reserveFor(env.BAILIAN_TTS_MAX_CALLS_PER_DAY ?? 100)),
      director, generation: null });
    const voiceCompose = new VoiceComposeService({ workspaceId,
      enabled: realComposeAllowed && env.M4_LOCAL_COMPOSE_ENABLED && Boolean(composeObjectDir), jobs,
      store: new PostgresVoiceComposeStore(pool, jobs), speech: speechStore });
    const filmWorkDir = env.FILM_MEDIA_WORK_DIR ?? "/tmp/ai-drama-film-media";
    const casting = new CastingService(pool, workspaceId);
    const frameBoard = new FrameBoardService({
      pool, workspaceId, auto: autoCreation, casting, membership, objects: objectStore, workDir: filmWorkDir,
      provider: new StudioFrameProvider({ env, workspaceId, siteLoginValid, featureConfig }),
    });
    const portraits = portraitAccess(casting, frameBoard);
    const filmEnv = env.FILM_AUTO_MEDIA_ENV;
    const amount = env.FILM_AUTO_BUDGET_CNY;
    const filmEnabled = Boolean(siteLoginValid && realComposeAllowed && env.FILM_PRODUCTION_ENABLED && env.FILM_AUTO_VIDEO_ENABLED
      && (nonProduction || env.FILM_PRODUCTION_ALLOW_PRODUCTION) && filmEnv?.REAL_MEDIA_ENABLED === "true"
      && amount && /^\d{1,9}(?:\.\d{1,8})?$/.test(amount) && /[1-9]/.test(amount));
    const prices = { text: env.FILM_TEXT_MAX_CNY ?? "", vision: env.FILM_VISION_MAX_CNY ?? "" };
    const visionModels = (env.FILM_VISION_MODELS ?? "").split(",").map(model => model.trim()).filter(Boolean);
    const maxCalls = Math.min(env.FILM_AUTO_MAX_CALLS ?? 100, env.FILM_PRODUCTION_MAX_CALLS_PER_DAY ?? 200);
    const versions = filmProfileVersions({ prices, visionModels, amount, maxCalls, tts: env.FILM_TTS_PRICE_PER_CHARACTER_CNY ?? null,
      version: filmEnv?.REAL_MEDIA_PRICE_VERSION ?? null, image: filmEnv?.DASHSCOPE_MEDIA_PRICE_IMAGE ?? null,
      video: filmEnv?.DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND ?? null, maximum: filmEnv?.REAL_MEDIA_MAX_SINGLE_CNY ?? null });
    const autoVideo = filmEnabled ? { maximumAmount: amount!, currency: "CNY" as const, maxCalls, configVersion: versions.full } : undefined;
    const authorizeOperation = async (run: FilmProductionRun, kind: "text" | "vision" | "image" | "tts" | "video", key: string) => {
      if (!filmEnabled || !run.input.policy.autoVideo || run.workspaceId !== workspaceId)
        throw new PersistenceError("FILM_PROFILE_CHANGED", "自动成片配置已变化，未发送请求。");
      assertFilmRunProfile(run, autoVideo, versions.deferred);
      assertFilmMediaStage(run, kind);
      const account = creatorAccountIdFromActor(run.actorId);
      if ((!account && run.actorId !== "server-owner") || (account && account !== run.ownerAccountId))
        throw new PersistenceError("FILM_ACTOR_INVALID", "请使用作品所属账号重试。");
      if (kind === "image" || kind === "vision" || kind === "video") {
        await portraits.checkAutomatic(run.projectId, run.ownerAccountId);
      }
      const feature = kind === "text" || kind === "vision" ? "writing" : kind === "tts" ? "voice" : kind;
      if (!account) return;
      const hold = await membership.reserve(workspaceId, { accountId: account, feature, projectId: run.projectId,
        taskKey: key, idempotencyKey: key, operation: "film-" + kind });
      if (!hold.ok) throw new PersistenceError(hold.code, hold.message);
      if ("skipped" in hold) throw new PersistenceError("FILM_MEMBERSHIP_UNAVAILABLE", "会员额度暂不可验证，未发送请求。");
    };
    let filmExecutor = DefaultFilmProductionExecutor.archiveOnly();
    if (filmEnv && siteLoginValid && realComposeAllowed && (nonProduction || env.FILM_PRODUCTION_ALLOW_PRODUCTION)) {
      const mediaRuntime = new ServerRealMediaRuntime(workspaceId, filmEnv, filmEnabled);
      const common = { workspaceId, objects: objectStore, workDir: filmWorkDir };
      const media = new FilmMediaProduction({ ...common, mediaRuntime, featureConfig, authorizeOperation,
        ...(env.FILM_MEDIA_WORKER_ROOT ? { mediaWorkerRoot: env.FILM_MEDIA_WORKER_ROOT } : {}),
        autoVideo: new FilmAutoVideo({ ...common, mediaRuntime, authorizeOperation }),
        autoSpeech: new FilmAutoSpeech({ ...common, admin: bailianTtsAdmin, reserveFor, director,
          archiveReady: async () => (await pool.query(`SELECT
            EXISTS (SELECT 1 FROM schema_migration WHERE name = '20261217000100_dubbing_archive')
            AND to_regclass('dubbing_character_voice') IS NOT NULL AND to_regclass('dubbing_recording') IS NOT NULL
            AND to_regclass('dubbing_task') IS NOT NULL AND to_regclass('dubbing_task_line') IS NOT NULL
            AND to_regclass('dubbing_unreferenced_object') IS NOT NULL AS ready`) as { rows: { ready: boolean }[] }).rows[0]?.ready === true,
          records: new DubbingSqlStore(pool, workspaceId, objectStore), unitPrice: env.FILM_TTS_PRICE_PER_CHARACTER_CNY ?? "" }) });
      const gateway = new FilmModelGateway({ workspaceId, config: featureConfig, enabled: () => filmEnabled, prices, visionModels, authorizeOperation });
      const executor = new DefaultFilmProductionExecutor(gateway, media, true);
      filmExecutor = filmEnabled ? executor : { ...filmExecutor, poll: executor.poll.bind(executor) };
    }
    const filmProduction = new FilmProductionService({ workspaceId, store: new PostgresFilmProductionStore(pool),
      executor: filmExecutor, enabled: filmEnabled, ...(autoVideo ? { autoVideo, deferredVersions: versions.deferred } : {}),
      settleOperation: (runId, outcome) => membership.noteRun({ runId, outcome }),
      preflightMembership: async () => { await requireWritingForNewProject(workspaceId, storeActorId(), undefined, membership); },
      limits: { maxActiveRuns: env.FILM_PRODUCTION_MAX_ACTIVE_RUNS ?? 1, maxCallsPerDay: env.FILM_PRODUCTION_MAX_CALLS_PER_DAY ?? 200 },
      authorizeStart: async (projectId, _input, context) => {
        await store.getProject(workspaceId, projectId);
        await portraits.checkAutomatic(projectId, storeOwnerAccountFilter());
        await requireWritingForNewProject(workspaceId, context.actorId, undefined, membership);
      } });
    const filmMedia = new FilmMediaService({ core: filmProduction, workspaceId, store: new PostgresFilmMediaStore(pool), objects: objectStore,
      mediaWorkerRoot: env.FILM_MEDIA_WORKER_ROOT,
      authorizeEditPreview: filmEnabled ? async projectId => { await store.getProject(workspaceId, projectId); } : undefined,
      checkPortraitUsage: portraits.check, workDir: filmWorkDir, uploadedAsset: async (projectId, assetId) => {
        // A completed upload in the same owned project is the authority, never an arbitrary object key from the client.
        const result = await pool.query(
          `SELECT a.object_key,a.checksum_sha256,a.byte_size::text,a.mime_type FROM asset a
           JOIN upload_session u ON u.completed_asset_id=a.id AND u.project_id=a.project_id AND u.workspace_id=a.workspace_id
           WHERE a.id=$1 AND a.project_id=$2 AND a.workspace_id=$3 AND a.kind='IMAGE' AND a.source_kind='UPLOAD' AND u.status='COMPLETED'`,
          [assetId, projectId, workspaceId]);
        const asset = (result as { rows: Array<{ object_key: string; checksum_sha256: string; byte_size: string; mime_type: string }> }).rows[0];
        if (!asset) throw new PersistenceError("NOT_FOUND", "未找到本作品已完成的原图上传。");
        return filmMediaObjectSchema.parse({ objectKey: asset.object_key, checksumSha256: asset.checksum_sha256,
          byteSize: Number(asset.byte_size), mimeType: asset.mime_type });
      } });
    if (admin) setOperationJournal(new OperationLogStore(operationLogPath(admin.path)));
    return new StudioRuntime(pool,
      new StudioService(jobs, store, textChain, workspaceId, new MockTextService(pool), new MediaAssetStore(pool),
        mockImageEnabled, absoluteDir, mockAvEnabled, mockSmEnabled, localComposeEnabled, composeObjectDir, episodeComposeEnabled,
        sampleVideoGenerationEnabled({
          nodeEnv: env.NODE_ENV,
          sampleFlag: env.M4_MOCK_SAMPLE_VIDEO_ENABLED,
          avFlag: env.M3_MOCK_AV_ENABLED,
          directoryReady: Boolean(absoluteDir),
        }),
        new CharacterReferenceStore(pool),
        env.M3_CHARACTER_REFERENCE_GATE, realComposeAllowed && localComposeEnabled, !nonProduction,
        featureConfig ? () => featureConfig.skillEnabled("qc-skill") : undefined,
        projectId => portraits.check(projectId, storeOwnerAccountFilter(), "commercial")), store, titleWriting,
      adminModels, admin?.enabled ?? false, scriptBreakdown, writingCandidates, autoCreation, seriesWriting,
      new VimaxPreviewService({ workspaceId, nodeEnv: env.NODE_ENV, allowProduction: vimaxProductionAllowed, source: new VimaxPreviewSourceStore(pool) }),
      new VimaxCandidateService({ workspaceId, nodeEnv: env.NODE_ENV, allowProduction: vimaxProductionAllowed, store: new VimaxCandidateStore(pool, textChain) }),
      vimaxPlanning, realMedia, speech, voiceCompose, () => objectStore.destroy(), storageSettings,
      shortSequelAi, assetUpload, featureConfig, filmProduction, filmMedia, bailianTtsAdmin, casting, frameBoard);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.titleMaintenance) clearInterval(this.titleMaintenance);
    if (this.candidateMaintenance) clearInterval(this.candidateMaintenance);
    if (this.autoMaintenance) clearInterval(this.autoMaintenance);
    if (this.seriesMaintenance) clearInterval(this.seriesMaintenance);
    if (this.planningMaintenance) clearInterval(this.planningMaintenance);
    if (this.filmMaintenance) clearInterval(this.filmMaintenance);
    this.closeMediaStorage?.();
    await closePostgresPool(this.pool);
  }
}
