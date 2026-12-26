import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import {
  TITLE_WRITING_CANCELED_BEFORE_SEND,
  writingMembershipOutcome,
  autoCreationHasBudget,
  autoRunSettledForGood,
  autoStageKind,
  currentUncertainCallIds,
  isAutoResearchRankingRejection,
  readAutoResearchRejectionDiagnostic,
  readAutoStageRecovery,
  type AutoCallFinish,
  type AutoCallRecord,
  type AutoCallReservation,
  type AutoCreationQuality,
  type AutoCreationStore,
  type AutoResumePreparation,
  type AutoResumeRequest,
  type AutoUserRevisePreparation,
  type AutoRunBundle,
  type AutoRunCreation,
  type AutoRunRecord,
  type AutoScriptPlacement,
  type AutoStageOutput,
  type AutoStageRecord,
  type AutoCreationProviderKey,
  type TitleWritingRunState,
  type TitleWritingStepKey,
  type TitleWritingUsageView,
} from "@ai-drama/contracts";
import type { DatabasePool } from "./job-service";
import { projectEpisodePlanIn } from "./episode-plan";
import { AUTO_CREATION_MIGRATION, BAILIAN_WRITING_MIGRATION, AUTO_CREATION_FF_API_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION } from "./migrations";
import type { TextChainService } from "./text-chain";
import { settleCreatorQuotaHold } from "./creator-quota-settle";
import { writingQuotaFor } from "./writing-quota";
import { runningWritingRuns, writingCallLockKey } from "./writing-candidate-store";
import { shortSequelEpisodesIn } from "./short-sequel";

export { AUTO_CREATION_MIGRATION };

/** Every column the store reads or writes. Until all exist and the migration is recorded, storageReady() is false. */
export const AUTO_CREATION_TABLES: Readonly<Record<string, readonly string[]>> = {
  auto_creation_run: ["id", "workspace_id", "project_id", "actor_id", "idempotency_key", "input_hash", "input_json", "provider_key", "model",
    "state", "error_code", "cancel_requested_at", "executor_id", "lease_until", "call_cap", "calls_used", "revision_rounds_used", "quality",
    "story_save", "story_revision_id", "created_at", "updated_at"],
  auto_creation_stage: ["run_id", "workspace_id", "stage_key", "ordinal", "state", "attempt_no", "error_code", "output_json", "output_hash",
    "depends_on_json", "script_save", "script_revision_id", "updated_at"],
  auto_creation_call: ["id", "run_id", "workspace_id", "stage_key", "attempt_no", "provider_key", "model", "request_hash", "state", "executor_id",
    "provider_request_id", "response_model", "usage_json", "billing_status", "error_code", "created_at", "finished_at"],
  auto_creation_resume: ["run_id", "workspace_id", "idempotency_key", "request_hash", "confirmed_call_ids", "created_at"],
};

const RUN_COLUMNS = AUTO_CREATION_TABLES.auto_creation_run!.join(", ");
const STAGE_COLUMNS = AUTO_CREATION_TABLES.auto_creation_stage!.join(", ");
const CALL_COLUMNS = AUTO_CREATION_TABLES.auto_creation_call!.filter((column) => column !== "billing_status").join(", ");

type Row = QueryResultRow & Record<string, unknown>;

const RESEARCH_REJECTION_DIAGNOSTIC_KEY = "autoResearchRejectionDiagnostic";
const STAGE_RECOVERY_KEY = "__adsRecovery";

/** A recovery note shares the stage's JSON column, but must never be compared to an upstream output hash. */
function withoutRecovery(metadata: Record<string, unknown> | null): Record<string, string> | null {
  if (!metadata) return null;
  const clean = { ...metadata };
  delete clean[STAGE_RECOVERY_KEY];
  return clean as Record<string, string>;
}

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function toRun(row: Row): AutoRunRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    actorId: String(row.actor_id),
    idempotencyKey: String(row.idempotency_key),
    inputHash: String(row.input_hash),
    // Written only by createRun after the service built and hashed it.
    input: row.input_json as AutoRunRecord["input"],
    state: row.state as TitleWritingRunState,
    errorCode: (row.error_code as string | null) ?? null,
    cancelRequestedAt: isoOrNull(row.cancel_requested_at),
    executorId: (row.executor_id as string | null) ?? null,
    leaseUntil: isoOrNull(row.lease_until),
    callCap: row.call_cap === null ? null : Number(row.call_cap),
    callsUsed: Number(row.calls_used),
    revisionRoundsUsed: Number(row.revision_rounds_used),
    quality: row.quality as AutoCreationQuality,
    storySave: row.story_save as AutoRunRecord["storySave"],
    storyRevisionId: (row.story_revision_id as string | null) ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toStage(row: Row): AutoStageRecord {
  const stageKey = String(row.stage_key);
  const state = row.state as AutoStageRecord["state"];
  const errorCode = (row.error_code as string | null) ?? null;
  const metadata = row.depends_on_json as Record<string, unknown> | null;
  const output = (row.output_json ?? null) as AutoStageOutput | null;
  const recovery = readAutoStageRecovery(stageKey, state, output, metadata?.[STAGE_RECOVERY_KEY]);
  // Rejected research uses this JSON column for a separate diagnostic envelope, never an output dependency.
  const rejectionDiagnostic = isAutoResearchRankingRejection(stageKey, state, errorCode)
    ? readAutoResearchRejectionDiagnostic(metadata?.[RESEARCH_REJECTION_DIAGNOSTIC_KEY]) : null;
  // Pending corrections and user revisions must retain dependencies, including any __adsUserRevise brief.
  const dependsOn = rejectionDiagnostic ? null
    : state === "completed" || (state === "pending" && errorCode !== null) ? withoutRecovery(metadata)
      : metadata && typeof metadata.__adsUserRevise === "string" ? withoutRecovery(metadata)
        : null;
  return {
    runId: String(row.run_id),
    stageKey,
    ordinal: Number(row.ordinal),
    state,
    attemptNo: Number(row.attempt_no),
    errorCode,
    // Written only after the output passed the domain checks.
    output,
    outputHash: (row.output_hash as string | null) ?? null,
    dependsOn,
    ...(recovery ? { recovery } : {}),
    ...(rejectionDiagnostic ? { rejectionDiagnostic } : {}),
    scriptSave: (row.script_save as AutoStageRecord["scriptSave"]) ?? null,
    scriptRevisionId: (row.script_revision_id as string | null) ?? null,
    updatedAt: iso(row.updated_at),
  };
}

function toCall(row: Row): AutoCallRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    workspaceId: String(row.workspace_id),
    stageKey: String(row.stage_key),
    attemptNo: Number(row.attempt_no),
    providerKey: row.provider_key as AutoCallRecord["providerKey"],
    model: String(row.model),
    requestHash: String(row.request_hash),
    state: row.state as AutoCallRecord["state"],
    executorId: String(row.executor_id),
    providerRequestId: (row.provider_request_id as string | null) ?? null,
    responseModel: (row.response_model as string | null) ?? null,
    usage: row.usage_json as TitleWritingUsageView,
    errorCode: (row.error_code as string | null) ?? null,
    createdAt: iso(row.created_at),
    finishedAt: isoOrNull(row.finished_at),
  };
}

/** The lock every run start of a workspace (title writing and automatic creation) is serialized under. */
function runLockKey(workspaceId: string): string {
  return `title_writing_run:${workspaceId}`;
}

/**
 * PostgreSQL storage of automatic creation runs (migration 20261019000100_auto_creation). Lock order, as in title
 * writing: workspace run lock → run row → project → episode for starts, resumes and placement; workspace call lock → run
 * row for reservations. Every query names the workspace.
 */
export class PostgresAutoCreationStore implements AutoCreationStore {
  private readyConfirmed = false;

  constructor(private readonly pool: DatabasePool, private readonly textChain: TextChainService) {}

  async storageReady(): Promise<boolean> {
    if (this.readyConfirmed) return true;
    try {
      const ledger = await this.query("SELECT to_regclass('schema_migration') IS NOT NULL AS present", []);
      if (ledger.rows[0]?.present !== true) return false;
      const recorded = await this.query("SELECT 1 FROM schema_migration WHERE name = $1", [AUTO_CREATION_MIGRATION]);
      if (!recorded.rows[0]) return false;
      const result = await this.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`, [Object.keys(AUTO_CREATION_TABLES)]);
      const present = new Set(result.rows.map((row) => `${String(row.table_name)}.${String(row.column_name)}`));
      this.readyConfirmed = Object.entries(AUTO_CREATION_TABLES).every(([table, columns]) => columns.every((column) => present.has(`${table}.${column}`)));
      return this.readyConfirmed;
    } catch {
      return false;
    }
  }

  /** Do not start a V22 run unless the full third revision and review can be persisted. */
  async revisionStorageReady(): Promise<boolean> {
    if (!await this.storageReady()) return false;
    try {
      const { rows } = await this.query(
        `SELECT c.conname, c.convalidated, pg_get_expr(c.conbin, c.conrelid) AS predicate
           FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
          WHERE c.contype = 'c' AND EXISTS (SELECT 1 FROM schema_migration WHERE name = $1)
            AND ((c.conrelid = to_regclass('auto_creation_run') AND a.attname = 'revision_rounds_used')
              OR (c.conrelid = to_regclass('auto_creation_stage') AND a.attname = 'stage_key'))`,
        [AUTO_CREATION_V22_MIGRATION],
      );
      const checks = new Map([
        ["auto_creation_run_revision_rounds_used_check", "((revision_rounds_used >= 0) AND (revision_rounds_used <= 3))"],
        ["auto_creation_stage_stage_key_check", "(stage_key ~ '^(sources|research|directions|bible|outline|episode:[1-6]|review:[1-4]|revise:[1-3]:episode:[1-6])$'::text)"],
        ["auto_creation_stage_check2", "((script_save IS NULL) = (stage_key !~ '^episode:'::text))"],
      ]);
      return rows.length === checks.size && new Set(rows.map(row => row.conname)).size === checks.size
        && rows.every(row => row.convalidated === true && checks.get(String(row.conname)) === row.predicate);
    } catch {
      return false;
    }
  }

  /** Verify both budget migrations and the live V24/V25 checks, even for a finite cap. */
  async callBudgetStorageReady(): Promise<boolean> {
    if (!await this.storageReady()) return false;
    try {
      const { rows } = await this.query(
        `SELECT c.conname, c.convalidated, pg_get_expr(c.conbin, c.conrelid) AS predicate
           FROM pg_constraint c
          WHERE c.conrelid = to_regclass('auto_creation_run') AND c.contype = 'c'
            AND EXISTS (SELECT 1 FROM schema_migration WHERE name = $1)
            AND EXISTS (SELECT 1 FROM schema_migration WHERE name = $2)
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
                          AND a.attname IN ('call_cap', 'calls_used'))
            AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND NOT a.attisdropped
                   AND ((a.attname = 'call_cap' AND NOT a.attnotnull AND a.atttypid = 'integer'::regtype)
                     OR (a.attname = 'calls_used' AND a.attnotnull AND a.atttypid = 'integer'::regtype)
                     OR (a.attname = 'input_json' AND a.attnotnull AND a.atttypid = 'jsonb'::regtype))) = 3`,
        [AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION],
      );
      const checks = new Map([
        ["auto_creation_run_call_cap_check",
          "CASE WHEN ((input_json ->> 'promptVersion'::text) = ANY (ARRAY['ads.auto-creation.prompt.v24'::text, 'ads.auto-creation.prompt.v25'::text])) "
          + "THEN (((call_cap IS NULL) OR (call_cap > 0)) AND (input_json @> jsonb_build_object('callBudget', call_cap))) "
          + "ELSE ((call_cap IS NOT NULL) AND ((call_cap >= 1) AND (call_cap <= 60))) END"],
        ["auto_creation_run_calls_used_check", "((calls_used >= 0) AND ((call_cap IS NULL) OR (calls_used <= call_cap)))"],
      ]);
      return rows.length === checks.size && new Set(rows.map(row => row.conname)).size === checks.size
        && rows.every(row => row.convalidated === true && checks.get(String(row.conname)) === String(row.predicate).replace(/\s+/gu, " ").trim());
    } catch {
      return false;
    }
  }

  /** Check both live constraints with the ledger in one snapshot. Never cache a feature provider's readiness. */
  async providerStorageReady(providerKey: AutoCreationProviderKey): Promise<boolean> {
    if (providerKey !== "bailian" && providerKey !== "ff-api") return this.storageReady();
    if (!await this.storageReady()) return false;
    try {
      const { rows } = await this.query(
        `SELECT EXISTS (SELECT 1 FROM schema_migration WHERE name = $1) AS bailian,
                EXISTS (SELECT 1 FROM schema_migration WHERE name = $2) AS ff,
                c.conrelid, c.convalidated, pg_get_expr(c.conbin, c.conrelid) AS predicate
           FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
          WHERE c.conrelid IN (to_regclass('auto_creation_run'), to_regclass('auto_creation_call'))
            AND c.contype = 'c' AND a.attname = 'provider_key'`,
        [BAILIAN_WRITING_MIGRATION, AUTO_CREATION_FF_API_MIGRATION],
      );
      const [first, second] = rows;
      if (rows.length !== 2 || !first || !second || first.conrelid === second.conrelid
        || first.bailian !== true || (providerKey === "ff-api" && first.ff !== true)) return false;
      const expected = first.ff === true
        ? "(provider_key = ANY (ARRAY['openai'::text, 'anthropic'::text, 'deepseek'::text, 'bailian'::text, 'ff-api'::text]))"
        : "(provider_key = ANY (ARRAY['openai'::text, 'anthropic'::text, 'deepseek'::text, 'bailian'::text]))";
      return rows.every(row => row.convalidated === true && row.predicate === expected);
    } catch {
      return false;
    }
  }

  private async load(client: PoolClient | null, row: Row | undefined): Promise<AutoRunBundle | null> {
    if (!row) return null;
    const run = toRun(row);
    const query = client ? client.query.bind(client) : this.query.bind(this);
    const stages = await query(`SELECT ${STAGE_COLUMNS} FROM auto_creation_stage WHERE run_id = $1 ORDER BY ordinal`, [run.id]) as QueryResult<Row>;
    const calls = await query(`SELECT ${CALL_COLUMNS} FROM auto_creation_call WHERE run_id = $1 ORDER BY created_at, attempt_no`, [run.id]) as QueryResult<Row>;
    return { run, stages: stages.rows.map(toStage), calls: calls.rows.map(toCall) };
  }

  async findRunByKey(workspaceId: string, actorId: string, idempotencyKey: string): Promise<AutoRunBundle | null> {
    const result = await this.query(
      `SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE workspace_id = $1 AND actor_id = $2 AND idempotency_key = $3`,
      [workspaceId, actorId, idempotencyKey]);
    return this.load(null, result.rows[0] as Row | undefined);
  }

  async createRun(run: AutoRunRecord, stageKeys: readonly string[], limits: { maxActiveRuns: number; sinceIso: string; maxCallsPerDay: number; requiredCalls: number }): Promise<AutoRunCreation> {
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [runLockKey(run.workspaceId)]);
      const existing = await client.query<Row>(
        `SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE workspace_id = $1 AND actor_id = $2 AND idempotency_key = $3`,
        [run.workspaceId, run.actorId, run.idempotencyKey]);
      const found = existing.rows[0];
      if (found) {
        const same = String(found.input_hash) === run.inputHash && String(found.project_id) === run.projectId;
        return { kind: same ? "existing" : "conflict", bundle: (await this.load(client, found))! };
      }
      const titles = await client.query<Row>("SELECT to_regclass('title_writing_run') IS NOT NULL AS present");
      const titleRunning = titles.rows[0]?.present === true
        ? (await client.query<Row>("SELECT id, project_id FROM title_writing_run WHERE workspace_id = $1 AND state = 'running'", [run.workspaceId])).rows
        : [];
      const autoRunning = (await runningWritingRuns(client, run.workspaceId)).map((item) => ({ id: item.id, project_id: item.projectId, kind: item.kind }));
      const sameAuto = autoRunning.find((row) => String(row.project_id) === run.projectId);
      if (sameAuto) return { kind: "active", runKind: sameAuto.kind, runId: String(sameAuto.id) };
      const sameTitle = titleRunning.find((row) => String(row.project_id) === run.projectId);
      if (sameTitle) return { kind: "active", runKind: "title", runId: String(sameTitle.id) };
      // A run writes only into a work with no story yet and no earlier automatic run.
      const project = await client.query<Row>(
        `SELECT p.current_story_revision_id, EXISTS (SELECT 1 FROM auto_creation_run a WHERE a.project_id = p.id) AS has_run
           FROM project p WHERE p.id = $1 AND p.workspace_id = $2 FOR UPDATE`, [run.projectId, run.workspaceId]);
      const projectRow = project.rows[0];
      if (!projectRow || projectRow.current_story_revision_id !== null || projectRow.has_run === true) return { kind: "project_not_empty" };
      // One concurrency cap for title writing and automatic creation runs.
      const quota = await writingQuotaFor(this.pool, client, run.workspaceId);
      if (autoRunning.length + titleRunning.length >= quota.maxActiveRuns(limits.maxActiveRuns)) return { kind: "blocked", code: "AUTO_CREATION_ACTIVE_RUN_CAP" };
      // A start check only: the normal calls must still fit the shared rolling cap. Each send still reserves atomically.
      const remainingCalls = await quota.remaining(limits);
      if (remainingCalls !== null && remainingCalls < limits.requiredCalls) {
        return { kind: "blocked", code: "AUTO_CREATION_DAILY_QUOTA_LOW", requiredCalls: limits.requiredCalls, remainingCalls };
      }
      const inserted = await client.query<Row>(
        `INSERT INTO auto_creation_run (id, workspace_id, project_id, actor_id, idempotency_key, input_hash, input_json, provider_key, model,
           state, call_cap, calls_used, revision_rounds_used, quality, story_save, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 'running', $10, 0, 0, 'pending', 'pending', $11, $11)
         RETURNING ${RUN_COLUMNS}`,
        [run.id, run.workspaceId, run.projectId, run.actorId, run.idempotencyKey, run.inputHash, JSON.stringify(run.input),
          run.input.providerKey, run.input.model, run.callCap, run.createdAt]);
      for (const [ordinal, stageKey] of stageKeys.entries()) {
        await client.query(
          `INSERT INTO auto_creation_stage (run_id, workspace_id, stage_key, ordinal, state, attempt_no, script_save, updated_at)
           VALUES ($1, $2, $3, $4, 'pending', 0, $5, $6)`,
          [run.id, run.workspaceId, stageKey, ordinal, autoStageKind(stageKey) === "episode" ? "pending" : null, run.createdAt]);
      }
      return { kind: "created", bundle: (await this.load(client, inserted.rows[0]))! };
    });
  }

  async getRun(workspaceId: string, projectId: string, runId: string): Promise<AutoRunBundle | null> {
    const result = await this.query(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 AND project_id = $3`,
      [runId, workspaceId, projectId]);
    return this.load(null, result.rows[0] as Row | undefined);
  }

  async getRunById(workspaceId: string, runId: string): Promise<AutoRunBundle | null> {
    const result = await this.query(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2`, [runId, workspaceId]);
    return this.load(null, result.rows[0] as Row | undefined);
  }

  async latestRun(workspaceId: string, projectId: string): Promise<AutoRunBundle | null> {
    const result = await this.query(
      `SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE workspace_id = $1 AND project_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [workspaceId, projectId]);
    return this.load(null, result.rows[0] as Row | undefined);
  }

  async claimRun(workspaceId: string, runId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<boolean> {
    const result = await this.query(
      `UPDATE auto_creation_run r SET executor_id = $2, lease_until = $4, updated_at = $3
        WHERE r.id = $1 AND r.workspace_id = $5 AND r.state = 'running'
          AND (r.executor_id IS NULL OR r.executor_id = $2 OR r.lease_until <= $3)
          AND (r.executor_id = $2 OR NOT EXISTS (
            SELECT 1 FROM auto_creation_call c WHERE c.run_id = r.id AND c.state IN ('reserved', 'submitted')))`,
      [runId, executorId, nowIso, leaseUntil, workspaceId]);
    return result.rowCount === 1;
  }

  private async ownedRun(client: PoolClient, workspaceId: string, runId: string, executorId: string, nowIso: string): Promise<AutoRunRecord | null> {
    const result = await client.query<Row>(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 FOR UPDATE`, [runId, workspaceId]);
    const row = result.rows[0];
    if (!row) return null;
    const run = toRun(row);
    if (run.state !== "running" || run.executorId !== executorId || run.leaseUntil === null || run.leaseUntil <= nowIso) return null;
    return run;
  }

  async completeLocalStage(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean> {
    return this.transaction(async (client) => {
      if (!await this.ownedRun(client, workspaceId, runId, executorId, nowIso)) return false;
      const updated = await client.query(
        `UPDATE auto_creation_stage SET state = 'completed', output_json = $3::jsonb, output_hash = $4, depends_on_json = '{}'::jsonb, updated_at = $5
          WHERE run_id = $1 AND stage_key = $2 AND state = 'pending'`,
        [runId, stageKey, JSON.stringify(output), outputHash, nowIso]);
      if (updated.rowCount !== 1) return false;
      await client.query("UPDATE auto_creation_run SET updated_at = $2 WHERE id = $1", [runId, nowIso]);
      return true;
    });
  }

  async appendRound(workspaceId: string, runId: string, executorId: string, stageKeys: readonly string[], round: number, nowIso: string): Promise<boolean> {
    return this.transaction(async (client) => {
      const run = await this.ownedRun(client, workspaceId, runId, executorId, nowIso);
      if (!run || run.revisionRoundsUsed !== round - 1) return false;
      const open = await client.query<Row>(
        "SELECT count(*) FILTER (WHERE state <> 'completed')::int AS open, max(ordinal)::int AS last FROM auto_creation_stage WHERE run_id = $1", [runId]);
      if (Number(open.rows[0]?.open ?? 1) !== 0) return false;
      let ordinal = Number(open.rows[0]?.last ?? 0) + 1;
      for (const stageKey of stageKeys) {
        await client.query(
          `INSERT INTO auto_creation_stage (run_id, workspace_id, stage_key, ordinal, state, attempt_no, updated_at)
           VALUES ($1, $2, $3, $4, 'pending', 0, $5)`, [runId, workspaceId, stageKey, ordinal, nowIso]);
        ordinal += 1;
      }
      await client.query("UPDATE auto_creation_run SET revision_rounds_used = $2, updated_at = $3 WHERE id = $1", [runId, round, nowIso]);
      return true;
    });
  }

  async reserveCall(call: AutoCallRecord, limits: { sinceIso: string; maxCallsPerDay: number }, nowIso: string, leaseUntil: string): Promise<AutoCallReservation> {
    return this.transaction(async (client) => {
      // The same lock as every paid text call of the workspace: the shared count and this insert are atomic.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [writingCallLockKey(call.workspaceId)]);
      const run = await this.ownedRun(client, call.workspaceId, call.runId, call.executorId, nowIso);
      if (!run) return { kind: "lost" };
      if (run.cancelRequestedAt !== null) return { kind: "canceled" };
      if (!autoCreationHasBudget(run.callCap, run.callsUsed)) return { kind: "blocked", code: "AUTO_CREATION_RUN_CAP" };
      const quota = await writingQuotaFor(this.pool, client, call.workspaceId);
      if (await quota.remaining(limits) === 0) return { kind: "blocked", code: "AUTO_CREATION_DAILY_CAP" };
      const stage = await client.query(
        `UPDATE auto_creation_stage SET state = 'reserved', attempt_no = $3, error_code = NULL, updated_at = $4
          WHERE run_id = $1 AND stage_key = $2 AND state = 'pending' AND attempt_no = $3::integer - 1`,
        [call.runId, call.stageKey, call.attemptNo, nowIso]);
      if (stage.rowCount !== 1) return { kind: "lost" };
      await client.query(
        `INSERT INTO auto_creation_call (id, run_id, workspace_id, stage_key, attempt_no, provider_key, model, request_hash, state, executor_id,
           usage_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'reserved', $9, $10::jsonb, $11)`,
        [call.id, call.runId, call.workspaceId, call.stageKey, call.attemptNo, call.providerKey, call.model, call.requestHash, call.executorId,
          JSON.stringify(call.usage), call.createdAt]);
      await client.query("UPDATE auto_creation_run SET calls_used = calls_used + 1, lease_until = $2, updated_at = $3 WHERE id = $1",
        [call.runId, leaseUntil, nowIso]);
      return { kind: "reserved" };
    });
  }

  async markCallSubmitted(workspaceId: string, callId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<"submitted" | "canceled" | "lost"> {
    return this.transaction(async (client) => {
      const found = (await client.query<Row>("SELECT run_id, stage_key FROM auto_creation_call WHERE id = $1 AND workspace_id = $2", [callId, workspaceId])).rows[0];
      if (!found) return "lost";
      // The run row lock orders this against requestCancel.
      const run = await this.ownedRun(client, workspaceId, String(found.run_id), executorId, nowIso);
      if (!run) return "lost";
      if (run.cancelRequestedAt !== null) {
        const closed = await client.query(
          "UPDATE auto_creation_call SET state = 'rejected', error_code = $3, finished_at = $4 WHERE id = $1 AND executor_id = $2 AND state = 'reserved'",
          [callId, executorId, TITLE_WRITING_CANCELED_BEFORE_SEND, nowIso]);
        if (closed.rowCount !== 1) return "lost";
        await client.query("UPDATE auto_creation_stage SET state = 'canceled', error_code = NULL, updated_at = $3 WHERE run_id = $1 AND stage_key = $2",
          [run.id, found.stage_key, nowIso]);
        await client.query("UPDATE auto_creation_run SET updated_at = $2 WHERE id = $1", [run.id, nowIso]);
        return "canceled";
      }
      const updated = await client.query("UPDATE auto_creation_call SET state = 'submitted' WHERE id = $1 AND executor_id = $2 AND state = 'reserved'",
        [callId, executorId]);
      if (updated.rowCount !== 1) return "lost";
      await client.query("UPDATE auto_creation_stage SET state = 'submitted', updated_at = $3 WHERE run_id = $1 AND stage_key = $2", [run.id, found.stage_key, nowIso]);
      await client.query("UPDATE auto_creation_run SET lease_until = $2, updated_at = $3 WHERE id = $1", [run.id, leaseUntil, nowIso]);
      return "submitted";
    });
  }

  async finishCall(workspaceId: string, callId: string, executorId: string, patch: AutoCallFinish, nowIso: string): Promise<boolean> {
    return this.transaction(async (client) => {
      const found = (await client.query<Row>("SELECT run_id, stage_key FROM auto_creation_call WHERE id = $1 AND workspace_id = $2", [callId, workspaceId])).rows[0];
      if (!found) return false;
      const runRow = await client.query<Row>("SELECT executor_id FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [found.run_id, workspaceId]);
      if (runRow.rows[0]?.executor_id !== executorId) return false;
      if (patch.state === "completed" && patch.companionStages) {
        for (const companion of patch.companionStages) {
          const ready = await client.query(
            "SELECT 1 FROM auto_creation_stage WHERE run_id = $1 AND stage_key = $2 AND state = 'completed'",
            [found.run_id, companion.stageKey]);
          if (ready.rowCount !== 1) return false;
        }
      }
      const updated = await client.query(
        `UPDATE auto_creation_call SET state = $3, error_code = $4, provider_request_id = $5, response_model = $6, usage_json = $7::jsonb, finished_at = $8
          WHERE id = $1 AND executor_id = $2 AND state = 'submitted'`,
        [callId, executorId, patch.state, patch.errorCode, patch.providerRequestId, patch.responseModel, JSON.stringify(patch.usage), nowIso]);
      if (updated.rowCount !== 1) return false;
      if (patch.state === "completed" && patch.companionStages) {
        // The submitted-call fence above must succeed before any companion writes. Keep the entire
        // output and its post-revision dependency hashes in this transaction. A review may retain an
        // earlier draft, so its own input hashes need not match the companions being restored.
        const bibleHash = patch.companionStages.find(item => item.stageKey === "bible")?.outputHash ?? patch.dependsOn?.bible ?? null;
        for (const companion of patch.companionStages) {
          const companionUpdated = await client.query(
            `UPDATE auto_creation_stage SET output_json = $3::jsonb, output_hash = $4, updated_at = $5,
              depends_on_json = CASE WHEN stage_key = 'outline' AND $6::text IS NOT NULL
                THEN jsonb_set(COALESCE(depends_on_json, '{}'::jsonb), '{bible}', to_jsonb($6::text)) ELSE depends_on_json END
              WHERE run_id = $1 AND stage_key = $2 AND state = 'completed'`,
            [found.run_id, companion.stageKey, JSON.stringify(companion.output), companion.outputHash, nowIso, bibleHash]);
          if (companionUpdated.rowCount !== 1) throw new Error("auto-creation companion stage update failed");
        }
      }
      // Keep the rejected attempt in the ledger. A correction reserves a fresh attempt through the
      // normal quota path. Persist the stage transition in this transaction to survive a restart.
      const stageState = patch.state === "rejected" && patch.retryCorrection ? "pending" : patch.state;
      const rejectionDiagnostic = isAutoResearchRankingRejection(String(found.stage_key), stageState, patch.errorCode)
        ? readAutoResearchRejectionDiagnostic(patch.rejectionDiagnostic) : null;
      const recovery = readAutoStageRecovery(String(found.stage_key), stageState, patch.output, patch.recovery);
      const hashes = withoutRecovery(patch.dependsOn);
      const stageMetadata = rejectionDiagnostic ? { [RESEARCH_REJECTION_DIAGNOSTIC_KEY]: rejectionDiagnostic }
        : recovery ? { ...hashes, [STAGE_RECOVERY_KEY]: recovery } : hashes;
      const stageUpdated = await client.query(
        `UPDATE auto_creation_stage SET state = $3, error_code = $4, output_json = $5::jsonb, output_hash = $6, depends_on_json = $7::jsonb, updated_at = $8
          WHERE run_id = $1 AND stage_key = $2`,
        [found.run_id, found.stage_key, stageState, patch.errorCode, patch.output === null ? null : JSON.stringify(patch.output), patch.outputHash,
          stageMetadata === null ? null : JSON.stringify(stageMetadata), nowIso]);
      if (stageUpdated.rowCount !== 1) throw new Error("auto-creation stage finish failed");
      await client.query("UPDATE auto_creation_run SET updated_at = $2 WHERE id = $1", [found.run_id, nowIso]);
      return true;
    });
  }

  async peekResume(workspaceId: string, runId: string, resumeKey: string): Promise<{ requestHash: string } | null> {
    const row = (await this.query(
      "SELECT request_hash FROM auto_creation_resume WHERE run_id = $1 AND workspace_id = $2 AND idempotency_key = $3",
      [runId, workspaceId, resumeKey])).rows[0];
    return row ? { requestHash: String(row.request_hash) } : null;
  }

  async saveStory(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost"> {
    return this.transaction(async (client) => {
      const run = await this.ownedRun(client, workspaceId, runId, executorId, nowIso);
      if (!run) return "lost";
      if (run.storySave === "saved") return "saved";
      const project = await client.query<Row>("SELECT version, current_story_revision_id FROM project WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        [run.projectId, run.workspaceId]);
      const projectRow = project.rows[0];
      if (!projectRow || projectRow.current_story_revision_id !== null) {
        await client.query("UPDATE auto_creation_run SET story_save = 'conflict', quality = $3, updated_at = $2 WHERE id = $1", [runId, nowIso, quality]);
        return "conflict";
      }
      // The story editor's own save path: a DRAFT revision, never reviewed here. The author is the machine run, never a person.
      const created = await this.textChain.createStoryRevisionInTransaction(client, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        content: { text: storyText },
        createdBy: `auto-creation:${runId}`,
        expectedVersion: Number(projectRow.version),
        traceId: `auto-creation:${runId}`,
      });
      await client.query("UPDATE auto_creation_run SET story_save = 'saved', story_revision_id = $2, quality = $4, updated_at = $3 WHERE id = $1",
        [runId, created.revisionId, nowIso, quality]);
      return "saved";
    });
  }

  async finishRun(workspaceId: string, runId: string, executorId: string, state: Exclude<TitleWritingRunState, "running">, errorCode: string | null, nowIso: string, quality?: Exclude<AutoCreationQuality, "pending">): Promise<boolean> {
    return this.transaction(async (client) => {
      const updated = await client.query(
        `UPDATE auto_creation_run SET state = $3, error_code = $4, executor_id = NULL, lease_until = NULL, updated_at = $5,
             quality = COALESCE($7, quality)
          WHERE id = $1 AND workspace_id = $6 AND state = 'running' AND executor_id = $2`,
        [runId, executorId, state, errorCode, nowIso, workspaceId, quality ?? null]);
      if (updated.rowCount !== 1) return false;
      if (state === "canceled") {
        await client.query("UPDATE auto_creation_stage SET state = 'canceled', updated_at = $2 WHERE run_id = $1 AND state = 'pending'", [runId, nowIso]);
      }
      const calls = await client.query<{ state: AutoCallRecord["state"]; errorCode: string | null }>(
        'SELECT state, error_code AS "errorCode" FROM auto_creation_call WHERE run_id = $1', [runId]);
      await settleCreatorQuotaHold(client, runId, writingMembershipOutcome(calls.rows));
      return true;
    });
  }

  async requestCancel(workspaceId: string, projectId: string, runId: string, nowIso: string): Promise<AutoRunBundle | null> {
    await this.query(
      `UPDATE auto_creation_run SET cancel_requested_at = $4, updated_at = $4
        WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND state = 'running' AND cancel_requested_at IS NULL`,
      [runId, workspaceId, projectId, nowIso]);
    return this.getRun(workspaceId, projectId, runId);
  }

  async prepareUserRevise(workspaceId: string, projectId: string, runId: string, request: {
    resumeKey: string; requestHash: string; confirmedCallIds: readonly string[]; maxActiveRuns: number; providerReady: boolean;
    findingIds: readonly string[]; instruction: string; stageKeys: readonly string[]; round: number; briefDepends: Record<string, string>;
  }, nowIso: string): Promise<AutoUserRevisePreparation> {
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [runLockKey(workspaceId)]);
      const row = (await client.query<Row>(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 AND project_id = $3 FOR UPDATE`,
        [runId, workspaceId, projectId])).rows[0];
      if (!row) return { kind: "not_found" };
      const run = toRun(row);
      const previous = await client.query<Row>("SELECT request_hash FROM auto_creation_resume WHERE run_id = $1 AND idempotency_key = $2", [runId, request.resumeKey]);
      if (previous.rows[0]) {
        return String(previous.rows[0].request_hash) === request.requestHash ? { kind: "replayed", bundle: (await this.load(client, row))! } : { kind: "key_conflict" };
      }
      if (run.state === "running") return { kind: "active" };
      const titles = await client.query<Row>("SELECT to_regclass('title_writing_run') IS NOT NULL AS present");
      const titleProjects = titles.rows[0]?.present === true
        ? (await client.query<Row>("SELECT project_id FROM title_writing_run WHERE workspace_id = $1 AND state = 'running'", [workspaceId])).rows
          .map((item) => String(item.project_id))
        : [];
      if (titleProjects.includes(projectId)) return { kind: "active" };
      const others = await runningWritingRuns(client, workspaceId);
      if (others.some((item) => (item.kind === "series" || item.kind === "vimax") && item.projectId === projectId)) return { kind: "active" };
      const quota = await writingQuotaFor(this.pool, client, workspaceId);
      if (titleProjects.length + others.length >= quota.maxActiveRuns(request.maxActiveRuns)) return { kind: "active_cap" };
      const stages = (await client.query<Row>(`SELECT ${STAGE_COLUMNS} FROM auto_creation_stage WHERE run_id = $1`, [runId])).rows.map(toStage);
      if (!stages.every((stage) => stage.state === "completed")) return { kind: "not_eligible" };
      if (run.revisionRoundsUsed !== request.round - 1) return { kind: "rounds_exhausted" };
      if (!autoCreationHasBudget(run.callCap, run.callsUsed, request.stageKeys.length)) return { kind: "budget_exhausted" };
      if (!request.providerReady) return { kind: "provider_unconfigured" };
      const calls = (await client.query<Row>("SELECT id, stage_key, attempt_no, state FROM auto_creation_call WHERE run_id = $1", [runId])).rows
        .map((item) => ({ callId: String(item.id), stepKey: String(item.stage_key) as TitleWritingStepKey, attemptNo: Number(item.attempt_no), state: item.state as AutoCallRecord["state"] }));
      const uncertain = currentUncertainCallIds(stages.map((stage) => ({ stepKey: stage.stageKey as TitleWritingStepKey, state: stage.state, attemptNo: stage.attemptNo })), calls);
      const confirmed = [...request.confirmedCallIds].sort();
      if (uncertain.length > 0 && confirmed.length === 0) return { kind: "needs_confirmation" };
      if (uncertain.length !== confirmed.length || uncertain.some((id, index) => id !== confirmed[index])) return { kind: "stale_confirmation" };
      await client.query(
        `INSERT INTO auto_creation_resume (run_id, workspace_id, idempotency_key, request_hash, confirmed_call_ids, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`, [runId, workspaceId, request.resumeKey, request.requestHash, JSON.stringify(confirmed), nowIso]);
      const lastOrdinal = Math.max(0, ...stages.map((stage) => stage.ordinal));
      let ordinal = lastOrdinal + 1;
      for (const stageKey of request.stageKeys) {
        const depends = stageKey.startsWith("revise:") ? request.briefDepends : null;
        await client.query(
          `INSERT INTO auto_creation_stage (run_id, workspace_id, stage_key, ordinal, state, attempt_no, depends_on_json, updated_at)
           VALUES ($1, $2, $3, $4, 'pending', 0, $5::jsonb, $6)`,
          [runId, workspaceId, stageKey, ordinal, depends === null ? null : JSON.stringify(depends), nowIso]);
        ordinal += 1;
      }
      const updated = await client.query<Row>(
        `UPDATE auto_creation_run SET state = 'running', error_code = NULL, cancel_requested_at = NULL, executor_id = NULL, lease_until = NULL,
           revision_rounds_used = $2, quality = 'pending', updated_at = $3
          WHERE id = $1 RETURNING ${RUN_COLUMNS}`, [runId, request.round, nowIso]);
      return { kind: "ok", bundle: (await this.load(client, updated.rows[0]))! };
    });
  }

  async replaceCompletedStageOutput(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean> {
    return this.transaction(async (client) => {
      if (!await this.ownedRun(client, workspaceId, runId, executorId, nowIso)) return false;
      const updated = await client.query(
        `UPDATE auto_creation_stage SET output_json = $3::jsonb, output_hash = $4, updated_at = $5
          WHERE run_id = $1 AND stage_key = $2 AND state = 'completed'`,
        [runId, stageKey, JSON.stringify(output), outputHash, nowIso]);
      if (updated.rowCount !== 1) return false;
      await client.query("UPDATE auto_creation_run SET updated_at = $2 WHERE id = $1", [runId, nowIso]);
      return true;
    });
  }

  async refreshStoryDraft(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost" | "unchanged"> {
    return this.transaction(async (client) => {
      const run = await this.ownedRun(client, workspaceId, runId, executorId, nowIso);
      if (!run) return "lost";
      if (run.storySave !== "saved" || run.storyRevisionId === null) return "unchanged";
      const project = await client.query<Row>(
        "SELECT version, current_story_revision_id FROM project WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
        [run.projectId, run.workspaceId]);
      const projectRow = project.rows[0];
      if (!projectRow || projectRow.current_story_revision_id === null) {
        await client.query("UPDATE auto_creation_run SET quality = $3, updated_at = $2 WHERE id = $1", [runId, nowIso, quality]);
        return "conflict";
      }
      const story = await client.query<Row>(
        "SELECT id, review_status, created_by, content_json FROM story_revision WHERE id = $1 AND project_id = $2 AND workspace_id = $3",
        [projectRow.current_story_revision_id, run.projectId, run.workspaceId]);
      const storyRow = story.rows[0];
      const stillOwnDraft = storyRow
        && String(storyRow.id) === run.storyRevisionId
        && String(storyRow.review_status) === "DRAFT"
        && String(storyRow.created_by) === `auto-creation:${runId}`;
      if (!stillOwnDraft) {
        // Invalidate same-version claim so placeScripts cannot treat the new package as the old reviewed story.
        await client.query(
          "UPDATE auto_creation_run SET story_save = 'conflict', quality = $3, updated_at = $2 WHERE id = $1",
          [runId, nowIso, quality]);
        return "conflict";
      }
      const previousText = (storyRow.content_json as { text?: string } | null)?.text ?? null;
      if (previousText === storyText) {
        await client.query("UPDATE auto_creation_run SET quality = $3, updated_at = $2 WHERE id = $1", [runId, nowIso, quality]);
        return "unchanged";
      }
      const created = await this.textChain.createStoryRevisionInTransaction(client, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        content: { text: storyText },
        createdBy: `auto-creation:${runId}`,
        expectedVersion: Number(projectRow.version),
        traceId: `auto-creation:${runId}`,
      });
      await client.query(
        "UPDATE auto_creation_run SET story_revision_id = $2, quality = $4, updated_at = $3 WHERE id = $1",
        [runId, created.revisionId, nowIso, quality]);
      return "saved";
    });
  }

  async prepareResume(workspaceId: string, projectId: string, runId: string, request: AutoResumeRequest, nowIso: string): Promise<AutoResumePreparation> {
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [runLockKey(workspaceId)]);
      const row = (await client.query<Row>(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 AND project_id = $3 FOR UPDATE`,
        [runId, workspaceId, projectId])).rows[0];
      if (!row) return { kind: "not_found" };
      const run = toRun(row);
      const previous = await client.query<Row>("SELECT request_hash FROM auto_creation_resume WHERE run_id = $1 AND idempotency_key = $2", [runId, request.resumeKey]);
      if (previous.rows[0]) {
        return String(previous.rows[0].request_hash) === request.requestHash ? { kind: "replayed", bundle: (await this.load(client, row))! } : { kind: "key_conflict" };
      }
      if (run.state === "running") return { kind: "active" };
      if (run.state === "completed") return { kind: "not_resumable" };
      const titles = await client.query<Row>("SELECT to_regclass('title_writing_run') IS NOT NULL AS present");
      const titleProjects = titles.rows[0]?.present === true
        ? (await client.query<Row>("SELECT project_id FROM title_writing_run WHERE workspace_id = $1 AND state = 'running'", [workspaceId])).rows
          .map((item) => String(item.project_id))
        : [];
      // Never alongside a title writing run on the same work (the start paths refuse the same overlap).
      if (titleProjects.includes(projectId)) return { kind: "active" };
      const titleRunning = titleProjects.length;
      // Automatic creation runs and series jobs share the cap; a work a series job is writing takes no automatic run.
      const others = await runningWritingRuns(client, workspaceId);
      if (others.some((item) => (item.kind === "series" || item.kind === "vimax") && item.projectId === projectId)) return { kind: "active" };
      const autoRunning = others.length;
      const quota = await writingQuotaFor(this.pool, client, workspaceId);
      if (titleRunning + autoRunning >= quota.maxActiveRuns(request.maxActiveRuns)) return { kind: "active_cap" };
      const stages = (await client.query<Row>(`SELECT ${STAGE_COLUMNS} FROM auto_creation_stage WHERE run_id = $1`, [runId])).rows.map(toStage);
      const calls = (await client.query<Row>("SELECT id, stage_key, attempt_no, state FROM auto_creation_call WHERE run_id = $1", [runId])).rows
        .map((item) => ({ callId: String(item.id), stepKey: String(item.stage_key) as TitleWritingStepKey, attemptNo: Number(item.attempt_no), state: item.state as AutoCallRecord["state"] }));
      const uncertain = currentUncertainCallIds(stages.map((stage) => ({ stepKey: stage.stageKey as TitleWritingStepKey, state: stage.state, attemptNo: stage.attemptNo })), calls);
      const confirmed = [...request.confirmedCallIds].sort();
      if (uncertain.length > 0 && confirmed.length === 0) return { kind: "needs_confirmation" };
      if (uncertain.length !== confirmed.length || uncertain.some((id, index) => id !== confirmed[index])) return { kind: "stale_confirmation" };
      const redo = stages.filter((stage) => stage.state === "unknown" || stage.state === "rejected" || stage.state === "canceled");
      // Nothing to redo and nothing a second save could change (a story too large to save stays too large): final.
      if (redo.length === 0 && (run.storySave !== "pending" || autoRunSettledForGood(run, stages))) return { kind: "not_resumable" };
      if (request.blocked) return { kind: "blocked" };
      const sends = redo.some((stage) => stage.stageKey !== "sources") || stages.some((stage) => stage.state === "pending" && stage.stageKey !== "sources");
      if (sends && !request.providerReady) return { kind: "provider_unconfigured" };
      // The run's frozen call budget is spent: resetting a stage could only stop again before the send.
      if (sends && !autoCreationHasBudget(run.callCap, run.callsUsed)) return { kind: "budget_exhausted" };
      if (sends && request.reserveForSend) {
        const denial = await request.reserveForSend(client);
        if (denial) return { kind: "quota_denied", denial };
      }
      await client.query(
        `INSERT INTO auto_creation_resume (run_id, workspace_id, idempotency_key, request_hash, confirmed_call_ids, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`, [runId, workspaceId, request.resumeKey, request.requestHash, JSON.stringify(confirmed), nowIso]);
      // Keep __adsUserRevise brief so resumed user-revise stays on the multi-artifact path; clear other metadata.
      await client.query(
        `UPDATE auto_creation_stage SET state = 'pending', updated_at = $2,
           depends_on_json = CASE
             WHEN depends_on_json ? '__adsUserRevise'
               THEN jsonb_build_object('__adsUserRevise', depends_on_json->'__adsUserRevise')
             ELSE NULL
           END
         WHERE run_id = $1 AND state IN ('unknown', 'rejected', 'canceled')`,
        [runId, nowIso]);
      const updated = await client.query<Row>(
        `UPDATE auto_creation_run SET state = 'running', error_code = NULL, cancel_requested_at = NULL, executor_id = NULL, lease_until = NULL, updated_at = $2
          WHERE id = $1 RETURNING ${RUN_COLUMNS}`, [runId, nowIso]);
      return { kind: "ok", bundle: (await this.load(client, updated.rows[0]))! };
    });
  }

  async recoverExpired(workspaceId: string, nowIso: string): Promise<number> {
    return this.transaction(async (client) => {
      const expired = await client.query<Row>(
        `SELECT id FROM auto_creation_run WHERE workspace_id = $2 AND state = 'running' AND executor_id IS NOT NULL AND lease_until <= $1
          ORDER BY lease_until LIMIT 50 FOR UPDATE SKIP LOCKED`, [nowIso, workspaceId]);
      for (const row of expired.rows) {
        const runId = String(row.id);
        const neverSent = await client.query<Row>(
          `UPDATE auto_creation_call SET state = 'rejected', error_code = 'executor_lost_before_send', finished_at = $2
            WHERE run_id = $1 AND state = 'reserved' RETURNING stage_key`, [runId, nowIso]);
        for (const call of neverSent.rows) {
          await client.query("UPDATE auto_creation_stage SET state = 'pending', updated_at = $3 WHERE run_id = $1 AND stage_key = $2", [runId, call.stage_key, nowIso]);
        }
        const maybeSent = await client.query<Row>(
          `UPDATE auto_creation_call SET state = 'unknown', error_code = 'executor_lost', finished_at = $2
            WHERE run_id = $1 AND state = 'submitted' RETURNING stage_key`, [runId, nowIso]);
        for (const call of maybeSent.rows) {
          await client.query("UPDATE auto_creation_stage SET state = 'unknown', error_code = 'executor_lost', updated_at = $3 WHERE run_id = $1 AND stage_key = $2",
            [runId, call.stage_key, nowIso]);
        }
        await client.query(maybeSent.rows.length > 0
          ? "UPDATE auto_creation_run SET state = 'needs_attention', error_code = 'executor_lost', executor_id = NULL, lease_until = NULL, updated_at = $2 WHERE id = $1"
          : "UPDATE auto_creation_run SET executor_id = NULL, lease_until = NULL, updated_at = $2 WHERE id = $1", [runId, nowIso]);
      }
      return expired.rows.length;
    });
  }

  async listClaimable(workspaceId: string, nowIso: string, limit: number): Promise<string[]> {
    const result = await this.query(
      `SELECT id FROM auto_creation_run WHERE workspace_id = $3 AND state = 'running' AND (executor_id IS NULL OR lease_until <= $1)
        ORDER BY updated_at LIMIT $2`, [nowIso, limit, workspaceId]);
    return result.rows.map((row) => String(row.id));
  }

  async placeScripts(workspaceId: string, projectId: string, runId: string, scripts: ReadonlyArray<{ episodeNo: number; stageKey: string; text: string }>, options: { acceptStoryChanged: boolean }, actorId: string, nowIso: string): Promise<AutoScriptPlacement> {
    return this.transaction(async (client) => {
      const runRow = (await client.query<Row>(`SELECT ${RUN_COLUMNS} FROM auto_creation_run WHERE id = $1 AND workspace_id = $2 AND project_id = $3 FOR UPDATE`,
        [runId, workspaceId, projectId])).rows[0];
      if (!runRow) return { kind: "not_found" };
      const run = toRun(runRow);
      if (run.state === "running" || scripts.length !== run.input.episodeCount) return { kind: "not_ready" };
      // Only a complete package (every stage, the final review included) is ever placed.
      const unfinished = await client.query<Row>(
        `SELECT count(*) FILTER (WHERE state <> 'completed')::int AS open, count(*) FILTER (WHERE stage_key LIKE 'review:%')::int AS reviews
           FROM auto_creation_stage WHERE run_id = $1`, [runId]);
      if (Number(unfinished.rows[0]?.open ?? 1) !== 0 || Number(unfinished.rows[0]?.reviews ?? 0) === 0) return { kind: "not_ready" };
      // Project → episode, the order of the script editor's save.
      const locked = await client.query("SELECT id FROM project WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [projectId, workspaceId]);
      if (!locked.rows[0]) return { kind: "not_found" };
      const project = (await client.query<Row>(
        `SELECT p.current_story_revision_id, p.approved_story_revision_id, sr.review_status, sr.freshness_status
           FROM project p LEFT JOIN story_revision sr ON sr.id = p.approved_story_revision_id WHERE p.id = $1 AND p.workspace_id = $2`,
        [projectId, workspaceId])).rows[0];
      const approved = project?.approved_story_revision_id as string | null | undefined;
      // Only story_update_conflict (revise finished; package ≠ saved/reviewed story) may place after explicit ack.
      // Initial story_conflict (run never saved its story) stays on story_not_saved even with acceptStoryChanged.
      if (run.errorCode === "story_update_conflict") {
        if (!options.acceptStoryChanged) return { kind: "story_changed" };
        if (!approved || project?.current_story_revision_id !== approved || project.review_status !== "APPROVED" || project.freshness_status !== "CURRENT") {
          return { kind: "story_not_approved" };
        }
      } else {
        // The run's own story must have been saved into this work; accepting a later edit never stands in for that story.
        if (run.storySave !== "saved" || run.storyRevisionId === null) return { kind: "story_not_saved" };
        const own = await client.query("SELECT 1 FROM story_revision WHERE id = $1 AND project_id = $2 AND workspace_id = $3", [run.storyRevisionId, projectId, workspaceId]);
        if (!own.rows[0]) return { kind: "story_not_saved" };
        if (!approved || project?.current_story_revision_id !== approved || project.review_status !== "APPROVED" || project.freshness_status !== "CURRENT") {
          return { kind: "story_not_approved" };
        }
        if (approved !== run.storyRevisionId && !options.acceptStoryChanged) return { kind: "story_changed" };
      }
      const episodes = await client.query<Row>(
        "SELECT id, episode_no, row_version, current_script_revision_id FROM episode WHERE project_id = $1 AND workspace_id = $2 ORDER BY episode_no FOR UPDATE",
        [projectId, workspaceId]);
      const plan = await projectEpisodePlanIn(client, workspaceId, projectId);
      const originalCount = run.input.episodeCount;
      const numbers = episodes.rows.map((row) => Number(row.episode_no));
      const added = plan.episodeCount > originalCount ? await shortSequelEpisodesIn(client, { workspaceId, projectId }) : [];
      if (plan.writingMode !== "short" || numbers.length !== plan.episodeCount || numbers.some((episodeNo, index) => episodeNo !== index + 1)
        || originalCount + added.length !== plan.episodeCount || added.some((episode, index) => episode.episodeNo !== originalCount + index + 1 || episode.originalRunId !== runId)) {
        return { kind: "plan_mismatch" };
      }
      const stages = (await client.query<Row>(`SELECT ${STAGE_COLUMNS} FROM auto_creation_stage WHERE run_id = $1 AND script_save IS NOT NULL`, [runId])).rows.map(toStage);
      for (const episode of episodes.rows.slice(0, originalCount)) {
        const stageKey = `episode:${String(episode.episode_no)}`;
        const stage = stages.find((item) => item.stageKey === stageKey);
        const script = scripts.find((item) => item.episodeNo === Number(episode.episode_no));
        if (!stage || !script || stage.scriptSave === "saved") continue;
        if (episode.current_script_revision_id !== null) {
          await client.query("UPDATE auto_creation_stage SET script_save = 'conflict', updated_at = $3 WHERE run_id = $1 AND stage_key = $2", [runId, stageKey, nowIso]);
          continue;
        }
        const created = await this.textChain.createScriptRevisionInTransaction(client, {
          workspaceId, projectId, episodeId: String(episode.id), sourceStoryRevisionId: approved, content: { text: script.text },
          createdBy: actorId, expectedVersion: Number(episode.row_version), traceId: `auto-creation:${runId}`,
        });
        await client.query("UPDATE auto_creation_stage SET script_save = 'saved', script_revision_id = $3, updated_at = $4 WHERE run_id = $1 AND stage_key = $2",
          [runId, stageKey, created.revisionId, nowIso]);
      }
      await client.query("UPDATE auto_creation_run SET updated_at = $2 WHERE id = $1", [runId, nowIso]);
      return { kind: "ok", bundle: (await this.load(client, runRow))! };
    });
  }

  private async query(sql: string, values: unknown[]): Promise<QueryResult<Row>> {
    const client = await this.pool.connect();
    try {
      return await client.query<Row>(sql, values);
    } finally {
      client.release();
    }
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
