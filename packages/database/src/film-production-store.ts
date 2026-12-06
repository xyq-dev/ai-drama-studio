import type { PoolClient } from "pg";
import type { FilmProductionRun } from "@ai-drama/contracts";
import { assertFilmDependencies, assertFilmSnapshotSize, filmClone, filmIsPaid } from "@ai-drama/domain";
import { PersistenceError, type DatabasePool } from "./job-service";
import { projectOwnerColumnReady, storeOwnerAccountFilter } from "./creator-access-context";

export const FILM_PRODUCTION_STORAGE_VERSION = "ads.film-production.v1";
export interface FilmProductionLimits { maxActiveRuns?: number; maxCallsPerDay?: number }
export interface FilmRunScope { workspaceId: string; projectId: string; runId: string; limits?: FilmProductionLimits }
export interface FilmMutationContext { projectActive: boolean }
export interface FilmProductionStore {
  storageReady(): Promise<boolean>;
  create(run: FilmProductionRun, idempotencyKey: string, limits?: FilmProductionLimits): Promise<{ run: FilmProductionRun; created: boolean }>;
  byKey(workspaceId: string, projectId: string, actorId: string, key: string): Promise<FilmProductionRun | null>;
  get(scope: FilmRunScope): Promise<FilmProductionRun | null>;
  latest(workspaceId: string, projectId: string): Promise<FilmProductionRun | null>;
  change(scope: FilmRunScope, expectedVersion: number | null,
    mutation: (run: FilmProductionRun, context: FilmMutationContext) => void,
    options?: { allowInactive?: boolean; background?: boolean }): Promise<FilmProductionRun>;
  runnable(now: string, limit: number): Promise<FilmRunScope[]>;
}

/** One bounded, versioned aggregate owns the workflow, immutable artifact history and request ledger. */
export class PostgresFilmProductionStore implements FilmProductionStore {
  constructor(private readonly pool: DatabasePool, private readonly now = () => new Date().toISOString()) {}
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query("BEGIN"); const result = await work(client); await client.query("COMMIT"); return result; }
    catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  async storageReady(): Promise<boolean> {
    return this.transaction(async (client) => {
      const result = await client.query<{ version: string | null }>("SELECT obj_description(to_regclass('film_production_run'),'pg_class') AS version");
      return result.rows[0]?.version === FILM_PRODUCTION_STORAGE_VERSION;
    });
  }
  private async project(client: PoolClient, workspaceId: string, projectId: string, options: {
    allowInactive?: boolean; owner?: string | null; expectedVersion?: number; lock?: boolean; historicalReceipt?: boolean;
  } = {}): Promise<boolean> {
    const owner = options.owner === undefined ? storeOwnerAccountFilter() : options.owner;
    const ownership = await projectOwnerColumnReady(client);
    if (owner && !ownership) throw new PersistenceError("FILM_OWNERSHIP_UNAVAILABLE", "作品权限存储尚未就绪。");
    const filterOwner = !!owner && !options.historicalReceipt;
    const rows = await client.query<{ status: string; archived_at: string | null; version: number; owner_account_id: string | null }>(
      `SELECT status,archived_at,version,${ownership ? "owner_account_id" : "NULL::uuid AS owner_account_id"} FROM project WHERE id=$1 AND workspace_id=$2 ${filterOwner ? "AND owner_account_id=$3::uuid" : ""} ${options.lock ? "FOR UPDATE" : "FOR SHARE"}`,
      filterOwner ? [projectId, workspaceId, owner] : [projectId, workspaceId]);
    const project = rows.rows[0];
    if (!project) throw new PersistenceError("NOT_FOUND", "未找到该作品。");
    if (options.expectedVersion !== undefined && project.version !== options.expectedVersion) throw new PersistenceError("VERSION_CONFLICT", "作品已更新，请重新读取。");
    // Only trusted background receipt/release paths may retain a result after ownership changes.
    // They receive projectActive=false, preventing adoption or any subsequent send.
    const active = project.status === "ACTIVE" && project.archived_at === null && (!owner || project.owner_account_id === owner);
    if (!active && !options.allowInactive) throw new PersistenceError("FILM_PROJECT_INACTIVE", "作品已归档，不能继续创作。");
    return active;
  }
  async create(run: FilmProductionRun, idempotencyKey: string, limits: FilmProductionLimits = {}): Promise<{ run: FilmProductionRun; created: boolean }> {
    assertFilmSnapshotSize(run);
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`film-production:${run.workspaceId}`]);
      await this.project(client, run.workspaceId, run.projectId, { lock: true, allowInactive: true });
      const prior = await client.query<{ snapshot: FilmProductionRun }>("SELECT snapshot FROM film_production_run WHERE workspace_id=$1 AND actor_id=$2 AND idempotency_key=$3", [run.workspaceId, run.actorId, idempotencyKey]);
      const old = prior.rows[0]?.snapshot;
      if (old) {
        if (old.projectId !== run.projectId || old.inputHash !== run.inputHash) throw new PersistenceError("IDEMPOTENCY_KEY_REUSED", "请求身份已用于不同内容。");
        return { run: old, created: false };
      }
      await this.project(client, run.workspaceId, run.projectId, { lock: true, expectedVersion: run.input.expectedProjectVersion });
      if (run.input.sourceRunId) {
        const source = await client.query<{ snapshot: FilmProductionRun }>("SELECT snapshot FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 AND id=$3", [run.workspaceId, run.projectId, run.input.sourceRunId]);
        if (!source.rows[0]) throw new PersistenceError("FILM_SOURCE_CHANGED", "接力来源已不存在。");
        assertFilmDependencies(source.rows[0].snapshot, run.input.sourceArtifacts);
      }
      const active = await client.query<{ total: number; same_project: number }>("SELECT count(*)::int AS total,count(*) FILTER (WHERE project_id=$2)::int AS same_project FROM film_production_run WHERE workspace_id=$1 AND state IN ('READY','RUNNING','POSTPROCESSING')", [run.workspaceId, run.projectId]);
      if (Number(active.rows[0]?.same_project) > 0 || Number(active.rows[0]?.total) >= boundedActive(limits)) throw new PersistenceError("FILM_RUN_ACTIVE", "当前已有正在执行的创作任务，请等待或暂停后再开始。");
      await client.query(`INSERT INTO film_production_run(id,workspace_id,project_id,actor_id,owner_account_id,idempotency_key,input_hash,state,row_version,generation,snapshot,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)`,
      [run.id, run.workspaceId, run.projectId, run.actorId, run.ownerAccountId, idempotencyKey, run.inputHash, run.state, run.rowVersion, run.generation, JSON.stringify(run), run.createdAt, run.updatedAt]);
      return { run, created: true };
    });
  }
  async byKey(workspaceId: string, projectId: string, actorId: string, key: string): Promise<FilmProductionRun | null> {
    return this.transaction(async (client) => {
      await this.project(client, workspaceId, projectId, { allowInactive: true });
      const result = await client.query<{ snapshot: FilmProductionRun }>("SELECT snapshot FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 AND actor_id=$3 AND idempotency_key=$4", [workspaceId, projectId, actorId, key]);
      return result.rows[0]?.snapshot ?? null;
    });
  }
  async get(scope: FilmRunScope): Promise<FilmProductionRun | null> {
    return this.transaction(async (client) => {
      await this.project(client, scope.workspaceId, scope.projectId, { allowInactive: true });
      const result = await client.query<{ snapshot: FilmProductionRun }>("SELECT snapshot FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 AND id=$3", [scope.workspaceId, scope.projectId, scope.runId]);
      return result.rows[0]?.snapshot ?? null;
    });
  }
  async latest(workspaceId: string, projectId: string): Promise<FilmProductionRun | null> {
    return this.transaction(async (client) => {
      await this.project(client, workspaceId, projectId, { allowInactive: true });
      const result = await client.query<{ snapshot: FilmProductionRun }>("SELECT snapshot FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1", [workspaceId, projectId]);
      return result.rows[0]?.snapshot ?? null;
    });
  }
  async change(scope: FilmRunScope, expectedVersion: number | null, mutation: (run: FilmProductionRun, context: FilmMutationContext) => void,
    options: { allowInactive?: boolean; background?: boolean } = {}): Promise<FilmProductionRun> {
    return this.transaction(async (client) => {
      // Always lock project before run, matching start/archive and every adoption transaction.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`film-production:${scope.workspaceId}`]);
      const initial = await client.query<{ owner_account_id: string | null }>("SELECT owner_account_id FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 AND id=$3", [scope.workspaceId, scope.projectId, scope.runId]);
      if (!initial.rows[0]) throw new PersistenceError("NOT_FOUND", "未找到该创作任务。");
      const projectActive = await this.project(client, scope.workspaceId, scope.projectId, {
        allowInactive: options.allowInactive, lock: true,
        historicalReceipt: options.background === true && options.allowInactive === true,
        ...(options.background ? { owner: initial.rows[0].owner_account_id } : {}),
      });
      const result = await client.query<{ snapshot: FilmProductionRun; row_version: number }>("SELECT snapshot,row_version FROM film_production_run WHERE workspace_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE", [scope.workspaceId, scope.projectId, scope.runId]);
      const row = result.rows[0];
      if (!row) throw new PersistenceError("NOT_FOUND", "未找到该创作任务。");
      if (expectedVersion !== null && row.row_version !== expectedVersion) throw new PersistenceError("VERSION_CONFLICT", "任务已更新，请重新读取后重试。");
      const run = filmClone(row.snapshot);
      mutation(run, { projectActive });
      if (!isActive(row.snapshot.state) && isActive(run.state)) {
        const active = await client.query<{ total: number; same_project: number }>("SELECT count(*)::int AS total,count(*) FILTER (WHERE project_id=$3)::int AS same_project FROM film_production_run WHERE workspace_id=$1 AND id<>$2 AND state IN ('READY','RUNNING','POSTPROCESSING')", [scope.workspaceId, scope.runId, scope.projectId]);
        if (Number(active.rows[0]?.same_project) > 0 || Number(active.rows[0]?.total) >= boundedActive(scope.limits)) throw new PersistenceError("FILM_RUN_ACTIVE", "当前已有正在执行的创作任务。");
      }
      const previousIds = new Set(row.snapshot.calls.map((c) => c.id));
      const newlyReserved = run.calls.filter((c) => !previousIds.has(c.id) && filmIsPaid(c.kind)).length;
      if (newlyReserved) {
        const since = new Date(Date.parse(this.now()) - 86400000).toISOString();
        const used = await client.query<{ total: number }>(`SELECT count(*)::int AS total FROM film_production_run r
          CROSS JOIN LATERAL jsonb_array_elements(r.snapshot->'calls') c
          WHERE r.workspace_id=$1 AND c->>'kind' IN ('text','image','vision','tts') AND c->>'createdAt'>=$2
            AND c->>'errorCode' IS DISTINCT FROM 'FILM_NOT_SENT'`, [scope.workspaceId, since]);
        if (Number(used.rows[0]?.total) + newlyReserved > boundedDaily(scope.limits)) throw new PersistenceError("FILM_DAILY_CALL_LIMIT", "今日自动创作调用额度已用完，已有成果已保留。");
      }
      run.rowVersion = row.row_version + 1; run.updatedAt = this.now(); assertFilmSnapshotSize(run);
      await client.query(`UPDATE film_production_run SET state=$4,row_version=$5,generation=$6,snapshot=$7::jsonb,updated_at=$8,
        lease_owner=$9,lease_until=$10 WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND row_version=$11`,
      [scope.workspaceId, scope.projectId, scope.runId, run.state, run.rowVersion, run.generation, JSON.stringify(run), run.updatedAt, run.leaseOwner, run.leaseUntil, row.row_version]);
      return run;
    });
  }
  async runnable(now: string, limit: number): Promise<FilmRunScope[]> {
    return this.transaction(async (client) => {
      const result = await client.query<{ id: string; workspace_id: string; project_id: string }>(`SELECT id,workspace_id,project_id FROM film_production_run
        WHERE (state IN ('READY','RUNNING','POSTPROCESSING') OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(snapshot->'calls') c WHERE c->>'state'='pending'
            AND c->>'providerRequestId' IS NOT NULL AND c->'checkpoint' IS NOT NULL AND c->'checkpoint'<>'null'::jsonb
        )) AND (lease_until IS NULL OR lease_until<=$1)
        ORDER BY updated_at,id LIMIT $2`, [now, Math.min(50, Math.max(1, limit))]);
      return result.rows.map((r) => ({ workspaceId: r.workspace_id, projectId: r.project_id, runId: r.id }));
    });
  }
}

/** Serializable fixture store for domain/service tests; never installed by production runtime. */
export class InMemoryFilmProductionStore implements FilmProductionStore {
  readonly runs = new Map<string, FilmProductionRun>();
  readonly keys = new Map<string, string>();
  readonly inactiveProjects = new Set<string>();
  readonly projectOwners = new Map<string, string | null>();
  ready = true;
  private queue = Promise.resolve();
  constructor(private readonly now = () => new Date().toISOString()) {}
  private async serialized<T>(work: () => T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; }); const before = this.queue; this.queue = next;
    await before; try { return work(); } finally { release(); }
  }
  async storageReady() { return this.ready; }
  async create(run: FilmProductionRun, key: string, limits: FilmProductionLimits = {}) {
    return this.serialized(() => {
      const identity = `${run.workspaceId}:${run.actorId}:${key}`; const id = this.keys.get(identity); const old = id ? this.runs.get(id) : null;
      if (old) {
        if (old.projectId !== run.projectId || old.inputHash !== run.inputHash) throw new PersistenceError("IDEMPOTENCY_KEY_REUSED", "请求身份冲突。");
        return { run: filmClone(old), created: false };
      }
      if (this.inactiveProjects.has(run.projectId)) throw new PersistenceError("FILM_PROJECT_INACTIVE", "作品已归档。");
      if (run.input.sourceRunId) {
        const source = this.runs.get(run.input.sourceRunId);
        if (!source || source.workspaceId !== run.workspaceId || source.projectId !== run.projectId) throw new PersistenceError("FILM_SOURCE_CHANGED", "接力来源已不存在。");
        assertFilmDependencies(source, run.input.sourceArtifacts);
      }
      assertFilmSnapshotSize(run);
      const active = [...this.runs.values()].filter((r) => r.workspaceId === run.workspaceId && isActive(r.state));
      if (active.some((r) => r.projectId === run.projectId) || active.length >= boundedActive(limits)) throw new PersistenceError("FILM_RUN_ACTIVE", "任务正在执行。");
      this.runs.set(run.id, filmClone(run)); this.keys.set(identity, run.id); return { run: filmClone(run), created: true };
    });
  }
  async byKey(workspaceId: string, projectId: string, actorId: string, key: string) {
    const id = this.keys.get(`${workspaceId}:${actorId}:${key}`); const run = id ? this.runs.get(id) : null;
    return run && run.projectId === projectId ? filmClone(run) : null;
  }
  async get(scope: FilmRunScope) { const run = this.runs.get(scope.runId); return run && run.workspaceId === scope.workspaceId && run.projectId === scope.projectId ? filmClone(run) : null; }
  async latest(workspaceId: string, projectId: string) {
    const run = [...this.runs.values()].filter((r) => r.workspaceId === workspaceId && r.projectId === projectId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return run ? filmClone(run) : null;
  }
  async change(scope: FilmRunScope, expectedVersion: number | null, mutation: (run: FilmProductionRun, context: FilmMutationContext) => void,
    options: { allowInactive?: boolean; background?: boolean } = {}) {
    return this.serialized(() => {
      const stored = this.runs.get(scope.runId);
      if (!stored || stored.workspaceId !== scope.workspaceId || stored.projectId !== scope.projectId) throw new PersistenceError("NOT_FOUND", "未找到任务。");
      if (expectedVersion !== null && stored.rowVersion !== expectedVersion) throw new PersistenceError("VERSION_CONFLICT", "任务版本已改变。");
      const owner = options.background ? stored.ownerAccountId : storeOwnerAccountFilter();
      const ownerMatches = !owner || !this.projectOwners.has(scope.projectId) || this.projectOwners.get(scope.projectId) === owner;
      if (!ownerMatches && !(options.allowInactive && options.background)) throw new PersistenceError("NOT_FOUND", "未找到该作品。");
      const projectActive = !this.inactiveProjects.has(scope.projectId) && ownerMatches;
      if (!projectActive && !options.allowInactive) throw new PersistenceError("FILM_PROJECT_INACTIVE", "作品已归档。");
      const run = filmClone(stored); mutation(run, { projectActive }); run.rowVersion++; run.updatedAt = this.now(); assertFilmSnapshotSize(run);
      const active = [...this.runs.values()].filter((r) => r.workspaceId === scope.workspaceId && r.id !== run.id && isActive(r.state));
      if (!isActive(stored.state) && isActive(run.state) && (active.some((r) => r.projectId === run.projectId) || active.length >= boundedActive(scope.limits))) throw new PersistenceError("FILM_RUN_ACTIVE", "任务正在执行。");
      const previousIds = new Set(stored.calls.map((c) => c.id));
      const added = run.calls.filter((c) => !previousIds.has(c.id) && filmIsPaid(c.kind)).length;
      const since = new Date(Date.parse(this.now()) - 86400000).toISOString();
      const used = [...this.runs.values()].filter((r) => r.workspaceId === scope.workspaceId).flatMap((r) => r.calls)
        .filter((c) => filmIsPaid(c.kind) && c.createdAt >= since && c.errorCode !== "FILM_NOT_SENT").length;
      if (added && used + added > boundedDaily(scope.limits)) throw new PersistenceError("FILM_DAILY_CALL_LIMIT", "今日自动创作调用额度已用完。");
      this.runs.set(run.id, filmClone(run)); return filmClone(run);
    });
  }
  async runnable(now: string, limit: number) { return [...this.runs.values()].filter((r) => (["READY", "RUNNING", "POSTPROCESSING"].includes(r.state)
    || r.calls.some(c => c.state === "pending" && c.providerRequestId && c.checkpoint))
    && (!r.leaseUntil || r.leaseUntil <= now)).slice(0, limit).map((r) => ({ workspaceId: r.workspaceId, projectId: r.projectId, runId: r.id })); }
}
function isActive(state: string): boolean { return ["READY", "RUNNING", "POSTPROCESSING"].includes(state); }
function boundedActive(limits?: FilmProductionLimits): number { return Math.max(1, Math.min(20, limits?.maxActiveRuns ?? 1)); }
function boundedDaily(limits?: FilmProductionLimits): number { return Math.max(1, Math.min(5000, limits?.maxCallsPerDay ?? 200)); }
