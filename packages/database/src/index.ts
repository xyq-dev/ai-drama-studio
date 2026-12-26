import { Pool, type PoolClient } from "pg";
export { ScriptWorkbenchStore, nextDocumentVersions, workbenchPlanText, workbenchScriptText } from "./script-workbench";
export { ScriptWorkbenchTrashStore } from "./script-workbench-trash";
export { ShortSequelStore, shortSequelAiDraftExpired, shortSequelAiMaterials, shortSequelAiStale, type ShortSequelContext } from "./short-sequel";

export {
  BASE_MIGRATIONS,
  GUARDED_SINGLE_MIGRATIONS,
  WRITING_CANDIDATE_MIGRATION,
  WRITING_CANDIDATE_DEEPSEEK_MIGRATION,
  WRITING_PROVIDER_MIGRATION,
  FF_API_WRITING_MIGRATION,
  AUTO_CREATION_FF_API_MIGRATION,
  AUTO_CREATION_V22_MIGRATION,
  AUTO_CREATION_V24_MIGRATION,
  AUTO_CREATION_V25_MIGRATION,
  AUTO_CREATION_MIGRATION,
  SERIES_WRITING_MIGRATION,
  CREATOR_ACCOUNT_PLAN_MIGRATION,
  UPLOAD_SESSION_MIGRATION,
  STAFF_MEMBERSHIP_MIGRATION,
  ADMIN_WORK_ACTIONS_MIGRATION,
  FILM_PRODUCTION_MIGRATION,
  FILM_MEDIA_UPLOAD_MIGRATION,
  OPERATOR_PERSONAL_OWNER_MIGRATION,
  SHOT_VIDEO_PROMPT_MIGRATION,
  BAILIAN_WRITING_MIGRATION,
  DUBBING_ARCHIVE_MIGRATION,
  CASTING_RIGHTS_MIGRATION, FRAME_BOARD_MIGRATION,
  runMigrations,
  type MigrationClient,
  type MigrationOptions,
  type MigrationPool,
  type MigrationResult,
} from "./migrations";
export {
  JobPersistenceService,
  PersistenceError,
  canRequestComfyUiCancellation,
  isComfyUiMediaJob,
  type AcquiredJob,
  type DatabasePool,
  type CreateWorkflowJobInput,
  type CreatedWorkflowJob,
  type IdempotencyScope,
  type ManualRetryInput,
  type ManualRetryLineage,
  type ManualRetryLink,
  type ManualRetryResult,
  type ManualRetrySource,
  type ProviderEventInput,
  type QueueJobInput,
} from "./job-service";
export {
  RuntimeStore,
  insertProject,
  requestHash,
  type DomainEventView,
  type ExecutionContext,
  type ExpiredLeaseRow,
  type JobView,
  type OutboxDispatchRow,
  type ProjectRecord,
  type WorkflowView,
} from "./runtime-store";
export {
  TextChainService,
  type EpisodeSummary,
  type RevisionCreated,
  type ReviewTransitioned,
  type ScriptRevisionPage,
  type ScriptRevisionView,
  type StoryRevisionPage,
  type StoryRevisionView,
  type TextEntityKind,
  type TextAggregatePage,
  type TextAggregatePointers,
  type TextAggregateSummary,
  type SceneRevisionInput,
  type ShotRevisionInput,
} from "./text-chain";
export { type ScriptDependencyBinding, type ScriptDependencyConsumer } from "./script-dependencies";
export { PROJECT_COST_SUMMARY_SQL, PROJECT_COST_SUMMARY_TRANSACTION, readProjectCostSummary } from "./project-cost-summary";
export { MockTextService, type MockSceneSnapshot, type MockSceneSource,
  type MockShotSnapshot, type MockShotSource } from "./mock-text";

export interface PostgresPoolOptions {
  connectionString: string;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  queryTimeoutMs: number;
}

export interface PostgresQueryClient {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

export interface PostgresPool extends PostgresQueryClient {
  connect(): Promise<PoolClient>;
  end(): Promise<void>;
  totalCount: number;
}

const HEALTH_SQL = "SELECT 1";

export function createPostgresPool(options: PostgresPoolOptions): PostgresPool {
  return new Pool({
    connectionString: options.connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMs,
    statement_timeout: options.statementTimeoutMs,
    query_timeout: options.queryTimeoutMs,
    max: 4,
    idleTimeoutMillis: 10_000,
  });
}

export async function checkPostgres(
  client: PostgresQueryClient,
  timeoutMs: number,
): Promise<"ok" | "down"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.query(HEALTH_SQL),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("timeout"));
        }, timeoutMs);
      }),
    ]);
    return "ok";
  } catch {
    return "down";
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function closePostgresPool(pool: PostgresPool): Promise<void> {
  await pool.end();
}

export {
  MediaAssetStore,
  type CreateMediaAssetInput,
  type MediaAssetRecord,
} from "./media-assets";
export {
  MOCK_MEDIA_JOB_KINDS,
  MOCK_MEDIA_ROUTES,
  isMockMediaJobKind,
  mockMediaRoute,
  type MockMediaJobKind,
} from "./mock-media-kinds";
export { mockMediaRetryLineage, type MockMediaRetryFlags } from "./mock-media-retry";
export {
  CHARACTER_REFERENCE_STORAGE_UNAVAILABLE,
  CharacterReferenceStore,
  assertFrozenReferencesUsable,
  characterReferenceStorageReady,
  frozenCharacterReferences,
  staleAssetsDependingOn,
  type CharacterReferenceAsset,
  type CharacterReferenceListing,
  type CharacterReferenceSelection,
  type PreparedReferenceGeneration,
  type StrictVideoReference,
} from "./character-reference-store";
export {
  assertFixedMockImageSnapshot,
  assertSyncActualCost,
  guardSynchronousMockImageCost,
  guardSynchronousMockReferenceCost,
  providerCostMatches,
  recordProviderActualCost,
  type ProviderActualCostInput,
  type StoredProviderCost,
} from "./mock-media-cost";
export {
  provisionMockAvProviders,
  resolveMockAvProvisionConfig,
  type MockAvProvisionConfig,
  type MockAvProvisionResult,
} from "./provision-mock-av";
export {
  provisionMockSmProviders,
  resolveMockSmProvisionConfig,
  type MockSmProvisionConfig,
  type MockSmProvisionResult,
} from "./provision-mock-sm";
export { AUTO_CREATION_TABLES, PostgresAutoCreationStore } from "./auto-creation-store";
export * from "./auto-episode-storyboard-media";
export { readAutoEpisodeStoryboardSources, requireAutoEpisodeStoryboardShot,
  type AutoEpisodeStoryboardBlocker, type AutoEpisodeStoryboardScope, type AutoEpisodeStoryboardSource } from "./auto-episode-storyboard-source";
export { SERIES_WRITING_TABLES, PostgresSeriesWritingStore } from "./series-writing-store";
export { PostgresTitleWritingStore, SCRIPT_BREAKDOWN_COLUMNS, SCRIPT_BREAKDOWN_MIGRATION, TITLE_WRITING_MIGRATION, TITLE_WRITING_TABLES } from "./title-writing-store";
export {
  EPISODE_PLAN_COLUMNS,
  EPISODE_PLAN_MIGRATION,
  EpisodePlanStore,
  LEGACY_EPISODE_PLAN,
  episodePlanReadyIn,
  projectEpisodePlanIn,
  type ProjectEpisodePlan,
} from "./episode-plan";
export {
  TITLE_WRITING_ACCEPTANCE_NAME_PATTERN,
  checkTitleWritingAcceptanceEnv,
  verifyTitleWritingAcceptanceDatabase,
  type TitleWritingAcceptanceDecision,
} from "./title-writing-acceptance-guard";
export {
  PostgresWritingCandidateStore,
  WRITING_CANDIDATE_COLUMNS,
  recentWritingCalls,
  readWritingQuotaUsage,
  writingCallLockKey,
} from "./writing-candidate-store";
export { VimaxPreviewSourceStore, type VimaxPreviewSourceRead } from "./vimax-preview-source";
export { VimaxCandidateStore } from "./vimax-candidate-store";
export { registerWritingQuota } from "./writing-quota";
export { PostgresVimaxPlanningStore, VIMAX_PLANNING_COLUMNS } from "./vimax-planning-store";

export * from "./speech-store";
export * from "./speech-batch-store";

export * from "./real-media-store";
export * from "./voice-compose-store";
export * from "./project-library";
export type { AdminJobType } from "./admin-production";
export { AdminOpsStore, type AdminPageQuery, type AdminTrashedWork, type AdminWorkLog, type WorkSignalRow, type WorkReading, type AssetSignalRow, type JobSignalRow, type OwnerFacetRow } from "./admin-ops-store";
export * from "./storage-settings-store";
export * from "./upload-session-store";
export {
  runWithStoreCreatorAccess,
  storeOwnerAccountFilter,
  storeActorId,
  storeOperatorStaffId,
  projectOwnerColumnReady,
  ownedProjectBind,
  type StoreCreatorAccess,
} from "./creator-access-context";
export {
  CreatorAccountStore,
  withAvailableLoginName,
  type CreatorAccountRecord,
  type CreatorAccountStatus,
  type CreatorAccountWithHash,
} from "./creator-account-store";
export { settleCreatorQuotaHold } from "./creator-quota-settle";
export {
  CreatorPlanLedgerStore,
  type CreatorLedgerEntry,
  type CreatorPlanStatus,
  type UsagePlanCatalogRecord,
} from "./creator-plan-ledger-store";
export * from "./film-production-store";
export { withFilmTransaction } from "./film-transaction";
