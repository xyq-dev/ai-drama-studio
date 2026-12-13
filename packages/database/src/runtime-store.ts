import { createHash } from "node:crypto";
import {
  BOOTSTRAP_OPERATOR_OWNER_ID,
  LEGACY_OWNER_ACCOUNT_ID,
  isOperatorPersonalOwnerId,
  operatorPersonalUsername,
  presentStoredAttempt,
  staffPersonalOwnerId,
  type PresentedAttempt,
} from "@ai-drama/domain";
import type { PoolClient, QueryResultRow } from "pg";
import { projectOwnerColumnReady, storeOperatorStaffId, storeOwnerAccountFilter } from "./creator-access-context";
import type { DatabasePool } from "./job-service";
import { canRequestComfyUiCancellation, isComfyUiMediaJob, PersistenceError } from "./job-service";
import { EpisodePlanStore, LEGACY_EPISODE_PLAN, episodePlanReadyIn, type ProjectEpisodePlan } from "./episode-plan";
import { MOCK_MEDIA_JOB_KINDS } from "./mock-media-kinds";
import { readProjectCostSummary as queryProjectCostSummary } from "./project-cost-summary";

export interface OutboxDispatchRow {
  id: string;
  workspaceId: string;
  jobId: string;
  dispatchSeq: number;
}

export interface ExpiredLeaseRow {
  workspaceId: string;
  jobId: string;
  attemptId: string;
  providerConfigurationId: string | null;
  providerRequestId: string | null;
  cancelRequested: boolean;
}

export interface ExecutionContext {
  jobId: string;
  workspaceId: string;
  workflowRunId: string;
  state: string;
  kind: string;
  inputHash: string;
  inputSnapshot: unknown;
  cancelRequested: boolean;
  providerConfigurationId: string | null;
  maxAttempts: number;
  attemptNo: number | null;
  providerRequestId: string | null;
}

export interface MockMediaExecution {
  workspaceId: string;
  jobId: string;
  projectId: string;
  kind: string;
  shotRevisionId: string | null;
  providerConfigurationId: string | null;
  inputHash: string;
  inputSnapshot: unknown;
  state: string;
  cancelRequested: boolean;
}

export type MockImageExecution = MockMediaExecution;

export interface ProjectRecord {
  id: string;
  workspaceId: string;
  title: string;
  premise: string;
  status: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface JobView {
  id: string;
  workspaceId: string;
  projectId: string;
  workflowRunId: string;
  kind: string;
  state: string;
  dispatchSeq: number;
  retryCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  canCancel?: boolean;
  attemptId: string | null;
  attemptNo: number | null;
  providerRequestId: string | null;
  sourceShotRevisionId: string | null;
  /**
   * The episode an episode-level compose job froze in its input; null for every other job. Read-only, taken from
   * the existing frozen snapshot so a reader can tell which episode a running compose belongs to.
   */
  composeEpisodeId: string | null;
  inputHash: string | null;
  attempts: PresentedAttempt[];
}

export interface WorkflowView {
  id: string;
  workspaceId: string;
  projectId: string;
  type: string;
  status: string;
  createdAt: string;
  jobs: JobView[];
}

export interface DomainEventView {
  eventId: string;
  eventType: string;
  occurredAt: string;
  traceId: string;
  data: unknown;
  retentionUntil: string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class RuntimeStore {
  private readonly episodePlans: EpisodePlanStore;

  constructor(private readonly pool: DatabasePool) {
    this.episodePlans = new EpisodePlanStore(pool);
  }

  /** True once the episode plan migration is applied; until then no project may be created with a plan. */
  episodePlanReady(): Promise<boolean> {
    return this.episodePlans.ready();
  }

  /** The stored plan of a project of this workspace; three episodes and no target when none was recorded. */
  getProjectEpisodePlan(workspaceId: string, projectId: string): Promise<ProjectEpisodePlan> {
    return this.episodePlans.read(workspaceId, projectId);
  }

  async requireActiveWorkspace(workspaceId: string): Promise<string> {
    const client = await this.pool.connect();
    try {
      const existing = await client.query<{ id: string; status: string } & QueryResultRow>(
        `SELECT id, status FROM workspace WHERE id = $1`,
        [workspaceId],
      );
      const found = existing.rows[0];
      if (!found || found.status !== "ACTIVE") {
        throw new PersistenceError("WORKSPACE_NOT_ACTIVE", "Configured workspace is missing or inactive");
      }
      return found.id;
    } finally {
      client.release();
    }
  }

  async ensureMockProvider(workspaceId: string, maxAttempts = 3): Promise<string> {
    const client = await this.pool.connect();
    try {
      const created = await client.query<{ id: string } & QueryResultRow>(
        `INSERT INTO provider_configuration
          (workspace_id, provider_key, capability, default_timeout_ms, max_attempts)
         VALUES ($1, 'mock', 'mock.generate', 30000, $2)
         ON CONFLICT (workspace_id, provider_key, capability) DO NOTHING
         RETURNING id`,
        [workspaceId, maxAttempts],
      );
      const insertedId = created.rows[0]?.id;
      if (insertedId) return insertedId;

      const existing = await client.query<{ id: string } & QueryResultRow>(
        `SELECT id FROM provider_configuration
          WHERE workspace_id = $1 AND provider_key = 'mock' AND capability = 'mock.generate'`,
        [workspaceId],
      );
      const existingId = existing.rows[0]?.id;
      if (!existingId) throw new PersistenceError("PROVIDER_CONFIG_INVALID", "Mock provider configuration was not created");
      return existingId;
    } finally {
      client.release();
    }
  }

  async createProject(input: {
    workspaceId: string;
    title: string;
    premise: string;
    ownerAccountId?: string | null;
  }): Promise<ProjectRecord> {
    const client = await this.pool.connect();
    try {
      return await insertProject(client, input);
    } finally {
      client.release();
    }
  }

  /**
   * Lists active projects. When ownerAccountId is set, only that creator's works are returned (phase-4 isolation).
   * Omit ownerAccountId for open access (auth disabled) or an explicit operator ops view.
   */
  async listProjects(
    workspaceId: string,
    limit: number,
    cursor?: string,
    ownerAccountId?: string | null,
  ): Promise<{ items: ProjectRecord[]; nextCursor: string | null }> {
    const client = await this.pool.connect();
    try {
      const params: unknown[] = [workspaceId, limit + 1];
      let ownerSql = "";
      const owner = storeOwnerAccountFilter(ownerAccountId);
      if (owner && await projectOwnerColumnReadyIn(client)) {
        params.push(owner);
        ownerSql = `AND owner_account_id = $${String(params.length)}::uuid`;
      }
      let cursorSql = "";
      if (cursor) {
        const [createdAt, id, extra] = cursor.split("|");
        if (!createdAt || !id || extra !== undefined) {
          throw new PersistenceError("VALIDATION_ERROR", "Project cursor is invalid");
        }
        const parsedDate = new Date(createdAt);
        const isCanonicalIso =
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt) &&
          !Number.isNaN(parsedDate.getTime()) &&
          parsedDate.toISOString() === createdAt;
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
        if (!isCanonicalIso || !isUuid) {
          throw new PersistenceError("VALIDATION_ERROR", "Project cursor is invalid");
        }
        params.push(createdAt, id);
        const createdAtParam = params.length - 1;
        const idParam = params.length;
        cursorSql = `AND (created_at, id) < ($${String(createdAtParam)}::timestamptz, $${String(idParam)}::uuid)`;
      }
      const result = await client.query<QueryResultRow>(
        `SELECT id, workspace_id, title, premise, status, version, created_at, updated_at
           FROM project
          WHERE workspace_id = $1 AND archived_at IS NULL AND status = 'ACTIVE' ${ownerSql} ${cursorSql}
          ORDER BY created_at DESC, id DESC
          LIMIT $2`,
        params,
      );
      const page = result.rows.slice(0, limit).map(mapProject);
      const last = page.at(-1);
      const nextCursor = result.rows.length > limit && last ? `${last.createdAt}|${last.id}` : null;
      return { items: page, nextCursor };
    } finally {
      client.release();
    }
  }

  /**
   * Loads one active project. When ownerAccountId is set, another creator's id yields the same NOT_FOUND as a
   * missing project (opaque 404; never a revealing 403).
   */
  async getProject(workspaceId: string, projectId: string, ownerAccountId?: string | null): Promise<ProjectRecord> {
    const client = await this.pool.connect();
    try {
      const params: unknown[] = [projectId, workspaceId];
      let ownerSql = "";
      const owner = storeOwnerAccountFilter(ownerAccountId);
      if (owner && await projectOwnerColumnReadyIn(client)) {
        params.push(owner);
        ownerSql = "AND owner_account_id = $3::uuid";
      }
      const result = await client.query<QueryResultRow>(
        `SELECT id, workspace_id, title, premise, status, version, created_at, updated_at
           FROM project WHERE id = $1 AND workspace_id = $2 AND archived_at IS NULL AND status = 'ACTIVE' ${ownerSql}`,
        params,
      );
      const row = result.rows[0];
      if (!row) throw new PersistenceError("NOT_FOUND", "Project not found");
      return mapProject(row);
    } finally {
      client.release();
    }
  }

  async renameProject(workspaceId: string, projectId: string, title: string, version: number | null): Promise<ProjectRecord> {
    const client = await this.pool.connect();
    try {
      // The UPDATE checks ownership, archive state and the caller's version on the row it actually writes.
      const visible = `id = $1 AND workspace_id = $2 AND archived_at IS NULL AND status = 'ACTIVE'
        AND ($3::text IS NULL OR to_jsonb(project)->>'owner_account_id' = $3)`;
      const identity = [projectId, workspaceId, storeOwnerAccountFilter()];
      const result = await client.query<QueryResultRow>(
        `UPDATE project SET title = $4,
             version = CASE WHEN title = $4 THEN version ELSE version + 1 END,
             updated_at = CASE WHEN title = $4 THEN updated_at ELSE now() END
           WHERE ${visible} AND ($5::integer IS NULL OR version = $5 OR title = $4)
           RETURNING id, workspace_id, title, premise, status, version, created_at, updated_at`,
        [...identity, title, version],
      );
      if (result.rows[0]) return mapProject(result.rows[0]);
      if ((await client.query(`SELECT id FROM project WHERE ${visible}`, identity)).rows.length === 0) {
        throw new PersistenceError("NOT_FOUND", "Project not found");
      }
      throw new PersistenceError("REVISION_CONFLICT", "Project version did not match");
    } finally {
      client.release();
    }
  }

  readProjectCostSummary(workspaceId: string, projectId: string) {
    return queryProjectCostSummary(this.pool, workspaceId, projectId);
  }

  async listUndispatched(limit: number, now = new Date()): Promise<OutboxDispatchRow[]> {
    return this.queryOutbox(
      `SELECT id, workspace_id, job_id, dispatch_seq
         FROM dispatch_outbox
        WHERE dispatched_at IS NULL AND available_at <= $1
        ORDER BY available_at, dispatch_seq
        LIMIT $2`,
      [now, limit],
    );
  }

  async listOrphanQueued(graceMs: number, limit: number, now = new Date()): Promise<OutboxDispatchRow[]> {
    const cutoff = new Date(now.getTime() - graceMs);
    return this.queryOutbox(
      `SELECT o.id, o.workspace_id, o.job_id, o.dispatch_seq
         FROM dispatch_outbox o
         JOIN generation_job j ON j.id = o.job_id AND j.workspace_id = o.workspace_id
        WHERE j.state = 'QUEUED'
          AND j.dispatch_seq = o.dispatch_seq
          AND o.dispatched_at IS NOT NULL
          AND o.dispatched_at <= $1
          AND (j.next_run_at IS NULL OR j.next_run_at <= $3)
        ORDER BY o.dispatched_at
        LIMIT $2`,
      [cutoff, limit, now],
    );
  }

  async markDispatched(outboxId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(
        `UPDATE dispatch_outbox
            SET dispatched_at = COALESCE(dispatched_at, now())
          WHERE id = $1`,
        [outboxId],
      );
    } finally {
      client.release();
    }
  }

  async recordDispatchFailure(outboxId: string, message: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(
        `UPDATE dispatch_outbox
            SET dispatch_attempts = dispatch_attempts + 1, last_error = $2
          WHERE id = $1 AND dispatched_at IS NULL`,
        [outboxId, message.slice(0, 500)],
      );
    } finally {
      client.release();
    }
  }

  async listWaitingExternal(limit: number): Promise<ExpiredLeaseRow[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.workspace_id, j.id AS job_id, ja.id AS attempt_id,
                ja.provider_configuration_id, ja.provider_request_id, j.cancel_requested_at
           FROM generation_job j
           JOIN LATERAL (
             SELECT id, provider_configuration_id, provider_request_id
               FROM job_attempt
              WHERE generation_job_id = j.id
              ORDER BY attempt_no DESC
              LIMIT 1
           ) ja ON true
          WHERE j.state = 'WAITING_EXTERNAL'
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1'
            AND j.kind <> ALL(ARRAY['MEDIA_IMAGE','MEDIA_VIDEO','MEDIA_TTS','MEDIA_SUBTITLE','MEDIA_MUSIC','MEDIA_CHARACTER_REFERENCE'])
            AND ja.provider_request_id IS NOT NULL
            AND (j.next_run_at IS NULL OR j.next_run_at <= now())
          ORDER BY j.updated_at
          LIMIT $1`,
        [limit],
      );
      return result.rows.map(mapLease);
    } finally {
      client.release();
    }
  }

  async listExpiredRunning(limit: number, now = new Date()): Promise<ExpiredLeaseRow[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.workspace_id, j.id AS job_id, ja.id AS attempt_id,
                ja.provider_configuration_id, ja.provider_request_id, j.cancel_requested_at
           FROM generation_job j
           JOIN LATERAL (
             SELECT id, provider_configuration_id, provider_request_id
               FROM job_attempt
              WHERE generation_job_id = j.id
              ORDER BY attempt_no DESC
              LIMIT 1
           ) ja ON true
          WHERE j.state = 'RUNNING'
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1'
            AND j.kind <> ALL(ARRAY['MEDIA_IMAGE','MEDIA_VIDEO','MEDIA_TTS','MEDIA_SUBTITLE','MEDIA_MUSIC','MEDIA_CHARACTER_REFERENCE'])
            AND j.lease_until IS NOT NULL AND j.lease_until <= $1
          ORDER BY j.lease_until
          LIMIT $2`,
        [now, limit],
      );
      return result.rows.map(mapLease);
    } finally {
      client.release();
    }
  }

  async listExpiredMockMedia(
    limit: number,
    now = new Date(),
    kinds: readonly string[] = MOCK_MEDIA_JOB_KINDS,
  ): Promise<ExpiredLeaseRow[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.workspace_id, j.id AS job_id, ja.id AS attempt_id,
                ja.provider_configuration_id, ja.provider_request_id, j.cancel_requested_at
           FROM generation_job j
           JOIN LATERAL (
             SELECT id, provider_configuration_id, provider_request_id FROM job_attempt
              WHERE generation_job_id = j.id ORDER BY attempt_no DESC LIMIT 1
           ) ja ON true
          WHERE j.kind = ANY($3::text[]) AND j.state = 'RUNNING'
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1'
            AND j.lease_until IS NOT NULL AND j.lease_until <= $1
          ORDER BY j.lease_until LIMIT $2`,
        [now, limit, kinds],
      );
      return result.rows.map(mapLease);
    } finally {
      client.release();
    }
  }

  /** Character reference generation jobs run on their own worker route, never the text or shot media paths. */
  async loadCharacterReferenceExecution(workspaceId: string, jobId: string): Promise<{
    projectId: string;
    state: string;
    cancelRequested: boolean;
    inputHash: string;
    inputSnapshot: unknown;
    providerConfigurationId: string | null;
  } | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.project_id, j.state, j.cancel_requested_at, j.input_hash, j.input_snapshot, pc.id AS provider_configuration_id
           FROM generation_job j
           LEFT JOIN provider_configuration pc ON pc.workspace_id = j.workspace_id
            AND pc.provider_key = 'mock-media' AND pc.capability = 'image.generate' AND pc.enabled
          WHERE j.id = $1 AND j.workspace_id = $2 AND j.kind = 'MEDIA_CHARACTER_REFERENCE'
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1'`,
        [jobId, workspaceId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        projectId: String(row.project_id),
        state: String(row.state),
        cancelRequested: row.cancel_requested_at !== null,
        inputHash: String(row.input_hash),
        inputSnapshot: row.input_snapshot,
        providerConfigurationId: row.provider_configuration_id === null ? null : String(row.provider_configuration_id),
      };
    } finally {
      client.release();
    }
  }

  async loadComposeJob(workspaceId: string, jobId: string): Promise<{
    projectId: string;
    shotRevisionId: string | null;
    state: string;
    dispatchSeq: number;
    inputHash: string;
    inputSnapshot: unknown;
    cancelRequested: boolean;
  } | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT project_id, source_shot_revision_id, state, dispatch_seq, input_hash, input_snapshot, cancel_requested_at
           FROM generation_job WHERE id = $1 AND workspace_id = $2 AND kind = 'MEDIA_COMPOSE'`,
        [jobId, workspaceId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        projectId: String(row.project_id),
        shotRevisionId: row.source_shot_revision_id === null ? null : String(row.source_shot_revision_id),
        state: String(row.state),
        dispatchSeq: Number(row.dispatch_seq),
        inputHash: String(row.input_hash),
        inputSnapshot: row.input_snapshot,
        cancelRequested: row.cancel_requested_at !== null,
      };
    } finally {
      client.release();
    }
  }

  async readJobKind(workspaceId: string, jobId: string): Promise<string | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        "SELECT kind FROM generation_job WHERE id = $1 AND workspace_id = $2",
        [jobId, workspaceId],
      );
      return result.rows[0] ? String(result.rows[0].kind) : null;
    } finally {
      client.release();
    }
  }

  /** Inspect base Job metadata even when optional media tables or credentials are unavailable. */
  async readJobDispatchMetadata(workspaceId: string, jobId: string): Promise<{ kind: string; schema: string | null } | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        "SELECT kind,input_snapshot->>'schema' AS schema FROM generation_job WHERE id=$1 AND workspace_id=$2", [jobId, workspaceId]);
      const row = result.rows[0];
      return row ? { kind: String(row.kind), schema: row.schema === null ? null : String(row.schema) } : null;
    } finally { client.release(); }
  }

  async loadMockMediaExecution(workspaceId: string, jobId: string): Promise<MockMediaExecution | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.id, j.workspace_id, j.project_id, j.kind, j.source_shot_revision_id,
                j.input_hash, j.input_snapshot, j.state, j.cancel_requested_at,
                pc.id AS provider_configuration_id
           FROM generation_job j
           LEFT JOIN provider_configuration pc ON pc.workspace_id = j.workspace_id
             AND pc.provider_key = 'mock-media' AND pc.enabled
             AND pc.capability = CASE j.kind
               WHEN 'MEDIA_IMAGE' THEN 'image.generate'
               WHEN 'MEDIA_VIDEO' THEN 'video.generate'
               WHEN 'MEDIA_TTS' THEN 'audio.tts'
               WHEN 'MEDIA_SUBTITLE' THEN 'subtitle.generate'
               WHEN 'MEDIA_MUSIC' THEN 'audio.music'
               ELSE NULL
             END
          WHERE j.id = $1 AND j.workspace_id = $2 AND j.kind = ANY($3::text[])
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1' `,
        [jobId, workspaceId, MOCK_MEDIA_JOB_KINDS],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        workspaceId: String(row.workspace_id), jobId: String(row.id), projectId: String(row.project_id),
        kind: String(row.kind),
        shotRevisionId: row.source_shot_revision_id === null ? null : String(row.source_shot_revision_id),
        providerConfigurationId: row.provider_configuration_id === null ? null : String(row.provider_configuration_id),
        inputHash: String(row.input_hash), inputSnapshot: row.input_snapshot,
        state: String(row.state), cancelRequested: row.cancel_requested_at !== null,
      };
    } finally {
      client.release();
    }
  }

  async loadExecution(workspaceId: string, jobId: string): Promise<ExecutionContext | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(
        `SELECT j.id, j.workspace_id, j.workflow_run_id, j.state, j.kind, j.input_hash, j.input_snapshot, j.cancel_requested_at,
                pc.id AS provider_configuration_id, pc.max_attempts,
                latest.attempt_no, latest.provider_request_id
           FROM generation_job j
           LEFT JOIN LATERAL (SELECT attempt_no, provider_request_id FROM job_attempt
             WHERE generation_job_id = j.id ORDER BY attempt_no DESC LIMIT 1) latest ON true
           LEFT JOIN provider_configuration pc
             ON pc.workspace_id = j.workspace_id AND pc.provider_key = 'mock' AND pc.capability = 'mock.generate'
          WHERE j.id = $1 AND j.workspace_id = $2
            AND (j.input_snapshot->>'schema') IS DISTINCT FROM 'real-media.v1'`,
        [jobId, workspaceId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        jobId: String(row.id),
        workspaceId: String(row.workspace_id),
        workflowRunId: String(row.workflow_run_id),
        state: String(row.state),
        kind: String(row.kind),
        inputHash: String(row.input_hash),
        inputSnapshot: row.input_snapshot,
        cancelRequested: row.cancel_requested_at !== null,
        providerConfigurationId: row.provider_configuration_id ? String(row.provider_configuration_id) : null,
        maxAttempts: Number(row.max_attempts ?? 3),
        attemptNo: row.attempt_no === null ? null : Number(row.attempt_no),
        providerRequestId: row.provider_request_id === null ? null : String(row.provider_request_id),
      };
    } finally {
      client.release();
    }
  }

  async getJob(workspaceId: string, jobId: string): Promise<JobView> {
    const client = await this.pool.connect();
    try {
      const params: unknown[] = [jobId, workspaceId];
      let ownerSql = "";
      const owner = storeOwnerAccountFilter();
      if (owner && await projectOwnerColumnReadyIn(client)) {
        params.push(owner);
        ownerSql = `AND EXISTS (
          SELECT 1 FROM project p
           WHERE p.id = j.project_id AND p.workspace_id = j.workspace_id
             AND p.archived_at IS NULL AND p.status = 'ACTIVE'
             AND p.owner_account_id = $3::uuid
        )`;
      }
      const jobs = await this.queryJobs(
        `SELECT ${JOB_COLUMNS}
           FROM generation_job j
           ${ATTEMPT_JOINS}
          WHERE j.id = $1 AND j.workspace_id = $2 ${ownerSql}`,
        params,
        client,
      );
      const job = jobs[0];
      if (!job) throw new PersistenceError("NOT_FOUND", "Generation job not found");
      return job;
    } finally {
      client.release();
    }
  }

  async getWorkflow(workspaceId: string, workflowRunId: string): Promise<WorkflowView> {
    const client = await this.pool.connect();
    try {
      return await this.getWorkflowWithClient(client, workspaceId, workflowRunId);
    } finally {
      client.release();
    }
  }

  async listWorkflows(workspaceId: string, projectId: string): Promise<WorkflowView[]> {
    const client = await this.pool.connect();
    try {
      const runs = await client.query<QueryResultRow>(
        `SELECT id FROM workflow_run
          WHERE workspace_id = $1 AND project_id = $2
          ORDER BY created_at DESC, id DESC`,
        [workspaceId, projectId],
      );
      const views: WorkflowView[] = [];
      for (const run of runs.rows) {
        views.push(await this.getWorkflowWithClient(client, workspaceId, String(run.id)));
      }
      return views;
    } finally {
      client.release();
    }
  }

  private async getWorkflowWithClient(
    client: PoolClient,
    workspaceId: string,
    workflowRunId: string,
  ): Promise<WorkflowView> {
    const params: unknown[] = [workflowRunId, workspaceId];
    let ownerSql = "";
    const owner = storeOwnerAccountFilter();
    if (owner && await projectOwnerColumnReadyIn(client)) {
      params.push(owner);
      ownerSql = `AND EXISTS (
        SELECT 1 FROM project p
         WHERE p.id = workflow_run.project_id AND p.workspace_id = workflow_run.workspace_id
           AND p.archived_at IS NULL AND p.status = 'ACTIVE'
           AND p.owner_account_id = $3::uuid
      )`;
    }
    const workflow = await client.query<QueryResultRow>(
      `SELECT id, workspace_id, project_id, type, status, created_at
         FROM workflow_run WHERE id = $1 AND workspace_id = $2 ${ownerSql}`,
      params,
    );
    const row = workflow.rows[0];
    if (!row) throw new PersistenceError("NOT_FOUND", "Workflow run not found");
    const jobs = await this.queryJobs(
      `SELECT ${JOB_COLUMNS}
         FROM generation_job j
         ${ATTEMPT_JOINS}
        WHERE j.workflow_run_id = $1 AND j.workspace_id = $2
        ORDER BY j.created_at, j.id`,
      [workflowRunId, workspaceId],
      client,
    );
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      type: String(row.type),
      status: String(row.status),
      createdAt: iso(row.created_at as Date),
      jobs,
    };
  }

  async assertCursor(workspaceId: string, lastEventId: string): Promise<void> {
    if (!/^\d+$/.test(lastEventId)) {
      throw new PersistenceError("VALIDATION_ERROR", "Last-Event-ID must be a numeric cursor");
    }
    const client = await this.pool.connect();
    try {
      const event = await client.query<QueryResultRow>(
        `SELECT retention_until FROM domain_event WHERE id = $1 AND workspace_id = $2`,
        [lastEventId, workspaceId],
      );
      const row = event.rows[0];
      if (!row) {
        const older = await client.query<QueryResultRow>(
          `SELECT 1 FROM domain_event WHERE workspace_id = $1 AND id > $2 LIMIT 1`,
          [workspaceId, lastEventId],
        );
        const any = await client.query<QueryResultRow>(
          `SELECT 1 FROM domain_event WHERE workspace_id = $1 LIMIT 1`,
          [workspaceId],
        );
        if (any.rows.length > 0 && older.rows.length === 0 && lastEventId !== "0") {
          throw new PersistenceError("EVENT_CURSOR_EXPIRED", "Event cursor is outside the retention window");
        }
        if (any.rows.length > 0 && older.rows.length > 0) {
          throw new PersistenceError("EVENT_CURSOR_EXPIRED", "Event cursor is outside the retention window");
        }
        return;
      }
      const retention = row.retention_until as Date | null;
      if (retention && retention.getTime() <= Date.now()) {
        throw new PersistenceError("EVENT_CURSOR_EXPIRED", "Event cursor is outside the retention window");
      }
    } finally {
      client.release();
    }
  }

  async listEventsAfter(workspaceId: string, lastEventId: string, limit: number): Promise<DomainEventView[]> {
    const client = await this.pool.connect();
    try {
      const params: unknown[] = [workspaceId, lastEventId, limit];
      let ownerSql = "";
      const owner = storeOwnerAccountFilter();
      if (owner && await projectOwnerColumnReadyIn(client)) {
        params.push(owner);
        // Scoped creators only see events tied to their projects; workspace-global rows stay operator/open-only.
        ownerSql = `AND e.project_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM project p
           WHERE p.id = e.project_id AND p.workspace_id = e.workspace_id
             AND p.archived_at IS NULL AND p.status = 'ACTIVE'
             AND p.owner_account_id = $4::uuid
        )`;
      }
      const result = await client.query<QueryResultRow>(
        `SELECT e.id, e.event_type, e.occurred_at, e.trace_id, e.payload_json, e.retention_until
           FROM domain_event e
          WHERE e.workspace_id = $1 AND e.id > $2
            AND (e.retention_until IS NULL OR e.retention_until > now())
            ${ownerSql}
          ORDER BY e.id
          LIMIT $3`,
        params,
      );
      return result.rows.map((row) => ({
        eventId: String(row.id),
        eventType: String(row.event_type),
        occurredAt: iso(row.occurred_at as Date),
        traceId: String(row.trace_id),
        data: row.payload_json,
        retentionUntil: row.retention_until ? iso(row.retention_until as Date) : null,
      }));
    } finally {
      client.release();
    }
  }

  private async queryOutbox(sql: string, params: unknown[]): Promise<OutboxDispatchRow[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<QueryResultRow>(sql, params);
      return result.rows.map((row) => ({
        id: String(row.id),
        workspaceId: String(row.workspace_id),
        jobId: String(row.job_id),
        dispatchSeq: Number(row.dispatch_seq),
      }));
    } finally {
      client.release();
    }
  }

  private async queryJobs(sql: string, params: unknown[], existing?: PoolClient): Promise<JobView[]> {
    const client = existing ?? (await this.pool.connect());
    try {
      const result = await client.query<QueryResultRow>(sql, params);
      return result.rows.map(mapJob);
    } finally {
      if (!existing) client.release();
    }
  }
}

const ATTEMPT_JOINS = `
LEFT JOIN LATERAL (
  SELECT ja.id, ja.attempt_no, ja.provider_request_id,
         ja.started_at, ja.finished_at, pc.provider_key,
         COALESCE(ledger.model, NULLIF(ja.request_snapshot->>'model', '')) AS attempt_model,
         ledger.amount_decimal::text AS cost_amount,
         ledger.currency::text AS cost_currency,
         ledger.kind AS cost_kind,
         CASE
           WHEN jsonb_typeof(ja.error_json) = 'object' AND (ja.error_json->>'code') ~ '^[A-Za-z0-9_.:-]{1,80}$'
           THEN ja.error_json->>'code' ELSE NULL
         END AS attempt_error_code,
         octet_length(ja.request_snapshot::text) AS request_bytes
    FROM job_attempt ja
    LEFT JOIN provider_configuration pc
      ON pc.id = ja.provider_configuration_id AND pc.workspace_id = ja.workspace_id
    LEFT JOIN LATERAL (
      SELECT amount_decimal, currency, kind, model
        FROM cost_ledger WHERE job_attempt_id = ja.id
       ORDER BY CASE WHEN kind = 'ACTUAL' THEN 0 ELSE 1 END, occurred_at DESC
       LIMIT 1
    ) ledger ON true
   WHERE ja.generation_job_id = j.id
   ORDER BY ja.attempt_no DESC
   LIMIT 1
) ja ON true
LEFT JOIN LATERAL (
  SELECT COALESCE(json_agg(json_build_object(
           'attemptNo', item.attempt_no,
           'providerKey', item.provider_key,
           'model', item.attempt_model,
           'startedAt', item.started_at,
           'finishedAt', item.finished_at,
           'errorCode', item.attempt_error_code,
           'requestBytes', item.request_bytes,
           'costAmount', item.cost_amount,
           'costCurrency', item.cost_currency,
           'costKind', item.cost_kind
         ) ORDER BY item.attempt_no), '[]'::json) AS attempts_json
    FROM (
      SELECT ja.attempt_no, pc.provider_key,
             COALESCE(ledger.model, NULLIF(ja.request_snapshot->>'model', '')) AS attempt_model,
             ja.started_at, ja.finished_at,
             CASE
               WHEN jsonb_typeof(ja.error_json) = 'object' AND (ja.error_json->>'code') ~ '^[A-Za-z0-9_.:-]{1,80}$'
               THEN ja.error_json->>'code' ELSE NULL
             END AS attempt_error_code,
             octet_length(ja.request_snapshot::text) AS request_bytes,
             ledger.amount_decimal::text AS cost_amount,
             ledger.currency::text AS cost_currency,
             ledger.kind AS cost_kind
        FROM job_attempt ja
        LEFT JOIN provider_configuration pc
          ON pc.id = ja.provider_configuration_id AND pc.workspace_id = ja.workspace_id
        LEFT JOIN LATERAL (
          SELECT amount_decimal, currency, kind, model
            FROM cost_ledger WHERE job_attempt_id = ja.id
           ORDER BY CASE WHEN kind = 'ACTUAL' THEN 0 ELSE 1 END, occurred_at DESC
           LIMIT 1
        ) ledger ON true
       WHERE ja.generation_job_id = j.id
    ) item
) attempt_rows ON true`;

const JOB_COLUMNS = `j.id, j.workspace_id, j.project_id, j.workflow_run_id, j.kind, j.state,
  j.dispatch_seq, j.retry_count, j.error_code, j.error_message, j.source_shot_revision_id, j.input_hash,
  j.cancel_requested_at,
  CASE WHEN j.input_snapshot->>'schema' = 'real-media.v1'
         AND j.input_snapshot #>> '{configuration,providerKey}' = 'comfyui'
       THEN jsonb_build_object('schema','real-media.v1','configuration',jsonb_build_object('providerKey','comfyui',
         'parameters',jsonb_build_object('targetedCancellation',j.input_snapshot #> '{configuration,parameters,targetedCancellation}')))
       END AS comfyui_cancellation_profile,
  CASE WHEN j.kind = 'MEDIA_COMPOSE' AND j.source_shot_revision_id IS NULL
       THEN j.input_snapshot #>> '{input,episodeId}' END AS compose_episode_id,
  ja.id AS attempt_id, ja.attempt_no, ja.provider_request_id,
  ja.started_at, ja.finished_at, ja.provider_key, ja.attempt_model,
  ja.cost_amount, ja.cost_currency, ja.cost_kind, ja.attempt_error_code, ja.request_bytes,
  attempt_rows.attempts_json`;

/**
 * Creates a project. Without a plan the statement is the one used before the episode plan existed, so it also works on
 * a database without the plan columns, and the project is a three-episode project with no target. With a plan the
 * episode plan migration must be applied (checked in this transaction), otherwise nothing is written.
 */
export async function insertProject(
  client: PoolClient,
  input: {
    workspaceId: string;
    title: string;
    premise: string;
    plan?: { episodeCount: number; targetEpisodeSeconds: number };
    /** When set, stamps creator ownership. When omitted, the DB trigger assigns the workspace legacy owner. */
    ownerAccountId?: string | null;
  },
): Promise<ProjectRecord & ProjectEpisodePlan> {
  if (input.plan && !await episodePlanReadyIn(client)) {
    throw new PersistenceError("EPISODE_PLAN_UNAVAILABLE", "Episode plan storage is not migrated; nothing was created");
  }
  const owner = storeOwnerAccountFilter(input.ownerAccountId ?? undefined);
  const hasOwnerColumn = await projectOwnerColumnReadyIn(client);
  // Operator SITE_AUTH stamps the well-known legacy owner. Workspaces provisioned after the migration
  // (or acceptance DBs) may not have that row yet; ensure it before the FK insert. Creator stamps are
  // already real ACTIVE rows. Auth-disabled creates omit owner and rely on the DB trigger.
  if (hasOwnerColumn && owner && isOperatorPersonalOwnerId(owner)) {
    await ensureOperatorPersonalAccount(client, input.workspaceId, owner);
  }
  if (hasOwnerColumn && owner === LEGACY_OWNER_ACCOUNT_ID) {
    await client.query(
      `INSERT INTO creator_account (id, workspace_id, username, password_hash, status)
       SELECT $1::uuid, $2::uuid, 'legacy-owner', 'legacy-not-a-password-hash', 'LEGACY'
        WHERE NOT EXISTS (SELECT 1 FROM creator_account WHERE id = $1::uuid)
          AND NOT EXISTS (
            SELECT 1 FROM creator_account WHERE workspace_id = $2::uuid AND username = 'legacy-owner'
          )`,
      [owner, input.workspaceId],
    );
  }
  const result = input.plan
    ? await client.query<QueryResultRow>(
      hasOwnerColumn && owner
        ? `INSERT INTO project (workspace_id, title, premise, episode_count, target_episode_seconds, owner_account_id)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, workspace_id, title, premise, status, version, created_at, updated_at`
        : `INSERT INTO project (workspace_id, title, premise, episode_count, target_episode_seconds)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, workspace_id, title, premise, status, version, created_at, updated_at`,
      hasOwnerColumn && owner
        ? [input.workspaceId, input.title, input.premise, input.plan.episodeCount, input.plan.targetEpisodeSeconds, owner]
        : [input.workspaceId, input.title, input.premise, input.plan.episodeCount, input.plan.targetEpisodeSeconds],
    )
    : await client.query<QueryResultRow>(
      hasOwnerColumn && owner
        ? `INSERT INTO project (workspace_id, title, premise, owner_account_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id, workspace_id, title, premise, status, version, created_at, updated_at`
        : `INSERT INTO project (workspace_id, title, premise)
           VALUES ($1, $2, $3)
           RETURNING id, workspace_id, title, premise, status, version, created_at, updated_at`,
      hasOwnerColumn && owner
        ? [input.workspaceId, input.title, input.premise, owner]
        : [input.workspaceId, input.title, input.premise],
    );
  const row = result.rows[0];
  if (!row) throw new PersistenceError("PROJECT_CREATE_FAILED", "Project was not created");
  return { ...mapProject(row), ...(input.plan ? { ...input.plan, writingMode: "short" as const } : LEGACY_EPISODE_PLAN) };
}

async function projectOwnerColumnReadyIn(client: PoolClient): Promise<boolean> {
  return projectOwnerColumnReady(client);
}

/**
 * Creates the operator's personal creator_account anchor if this database has the ownership column.
 * Does not retarget existing projects. A missing column refuses the create instead of writing a login-able row.
 */
export async function ensureOperatorPersonalAccount(client: PoolClient, workspaceId: string, ownerId: string): Promise<void> {
  const ready = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'creator_account' AND column_name = 'ownership_kind'
     ) AS present`,
  );
  if (ready.rows[0]?.present !== true) {
    throw new PersistenceError("OWNER_ACCOUNT_UNAVAILABLE", "管理员个人作品归属尚未迁移，没有创建作品");
  }
  const staffColumn = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'creator_account' AND column_name = 'staff_id'
     ) AS present`,
  );
  const staffTable = await client.query<{ present: boolean }>(`SELECT to_regclass('staff_account') IS NOT NULL AS present`);
  let linkedStaff: string | null = null;
  const staffId = storeOperatorStaffId();
  if (staffId && staffColumn.rows[0]?.present === true && staffTable.rows[0]?.present === true) {
    try {
      if (staffPersonalOwnerId(staffId) === ownerId.toLowerCase()) linkedStaff = staffId;
    } catch {
      linkedStaff = null;
    }
  }
  const kind = ownerId.toLowerCase() === BOOTSTRAP_OPERATOR_OWNER_ID ? "bootstrap_operator" : "staff_personal";
  const username = operatorPersonalUsername(ownerId);
  // Two creates with different idempotency keys can both observe the missing row. ON CONFLICT
  // makes the second insert a no-op instead of rolling back the project.
  if (staffColumn.rows[0]?.present === true) {
    await client.query(
      `INSERT INTO creator_account (id, workspace_id, username, password_hash, status, ownership_kind, staff_id)
       SELECT $1::uuid, $2::uuid, $3, 'operator-personal-not-a-password-hash', 'ACTIVE', $4,
              CASE WHEN $5::uuid IS NULL THEN NULL ELSE (SELECT id FROM staff_account WHERE id = $5::uuid) END
        WHERE NOT EXISTS (SELECT 1 FROM creator_account WHERE id = $1::uuid)
       ON CONFLICT DO NOTHING`,
      [ownerId, workspaceId, username, kind, linkedStaff],
    );
  } else {
    await client.query(
      `INSERT INTO creator_account (id, workspace_id, username, password_hash, status, ownership_kind)
       SELECT $1::uuid, $2::uuid, $3, 'operator-personal-not-a-password-hash', 'ACTIVE', $4
        WHERE NOT EXISTS (SELECT 1 FROM creator_account WHERE id = $1::uuid)
       ON CONFLICT DO NOTHING`,
      [ownerId, workspaceId, username, kind],
    );
  }
}

function mapLease(row: QueryResultRow): ExpiredLeaseRow {
  return {
    workspaceId: String(row.workspace_id),
    jobId: String(row.job_id),
    attemptId: String(row.attempt_id),
    providerConfigurationId: row.provider_configuration_id ? String(row.provider_configuration_id) : null,
    providerRequestId: row.provider_request_id ? String(row.provider_request_id) : null,
    cancelRequested: row.cancel_requested_at !== null,
  };
}

function mapProject(row: QueryResultRow): ProjectRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    title: String(row.title),
    premise: String(row.premise),
    status: String(row.status),
    version: Number(row.version),
    createdAt: iso(row.created_at as Date),
    updatedAt: iso(row.updated_at as Date),
  };
}

function mapJob(row: QueryResultRow): JobView {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    workflowRunId: String(row.workflow_run_id),
    kind: String(row.kind),
    state: String(row.state),
    dispatchSeq: Number(row.dispatch_seq),
    retryCount: Number(row.retry_count),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    ...(isComfyUiMediaJob(row.comfyui_cancellation_profile) ? { canCancel: canRequestComfyUiCancellation({
      state: String(row.state), errorCode: row.error_code ?? null, cancelRequested: row.cancel_requested_at != null,
      inputSnapshot: row.comfyui_cancellation_profile,
    }) } : {}),
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    attemptNo: row.attempt_no === null || row.attempt_no === undefined ? null : Number(row.attempt_no),
    providerRequestId: row.provider_request_id ? String(row.provider_request_id) : null,
    sourceShotRevisionId: row.source_shot_revision_id == null ? null : String(row.source_shot_revision_id),
    composeEpisodeId: row.compose_episode_id == null ? null : String(row.compose_episode_id),
    inputHash: row.input_hash == null ? null : String(row.input_hash),
    attempts: mapAttempts(row.attempts_json, row.input_hash == null ? null : String(row.input_hash)),
  };
}

function mapAttempts(value: unknown, inputHash: string | null): PresentedAttempt[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const attemptNo = Number(row.attemptNo);
    if (!Number.isInteger(attemptNo) || attemptNo < 1) return [];
    return [presentStoredAttempt({
      attemptNo,
      providerKey: row.providerKey == null ? null : String(row.providerKey),
      model: row.model == null ? null : String(row.model),
      startedAt: row.startedAt == null ? null : String(row.startedAt),
      finishedAt: row.finishedAt == null ? null : String(row.finishedAt),
      errorCode: row.errorCode == null ? null : String(row.errorCode),
      inputHash,
      requestBytes: Number(row.requestBytes ?? 0),
      costAmount: row.costAmount == null ? null : String(row.costAmount),
      costCurrency: row.costCurrency == null ? null : String(row.costCurrency).trim(),
      costKind: row.costKind == null ? null : String(row.costKind),
    })];
  });
}

export function requestHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
