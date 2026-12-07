import { PersistenceError, withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import type { FilmVideoUpload } from "@ai-drama/contracts";

export interface FilmMediaUploadRecord extends FilmVideoUpload {
  workspaceId: string; projectId: string; actorId: string; generation: number; manifestHash: string;
  inputHash: string; idempotencyKey: string; checksumSha256: string | null; uploadPath: string | null;
  leaseUntil: string | null; rowVersion: number;
}
export interface FilmUploadScope { workspaceId: string; projectId: string; runId: string }
export interface FilmMediaMutationOptions { publishRun?: boolean }
export interface FilmMediaStore {
  ready(): Promise<boolean>;
  byKey(scope: FilmUploadScope, actorId: string, key: string): Promise<FilmMediaUploadRecord | null>;
  create(record: FilmMediaUploadRecord): Promise<FilmMediaUploadRecord>;
  get(scope: FilmUploadScope, id: string): Promise<FilmMediaUploadRecord | null>;
  list(scope: FilmUploadScope): Promise<FilmMediaUploadRecord[]>;
  cleanupCandidates(workspaceId: string, now: string, limit: number): Promise<FilmMediaUploadRecord[]>;
  change(scope: FilmUploadScope, id: string, mutate: (upload: FilmMediaUploadRecord) => void | Promise<void>, options?: FilmMediaMutationOptions): Promise<FilmMediaUploadRecord>;
}
/** API first obtains the owning run through FilmProductionService; SQL additionally binds every operation to all three scope IDs. */
export class PostgresFilmMediaStore implements FilmMediaStore {
  constructor(private readonly pool: DatabasePool) {}
  async ready(): Promise<boolean> {
    const c = await this.pool.connect();
    try { const r = await c.query("SELECT obj_description(to_regclass('film_media_upload')) AS version"); return r.rows[0]?.version === "ads.film-media-upload.v1"; }
    finally { c.release(); }
  }
  private async rows(sql: string, values: unknown[]): Promise<FilmMediaUploadRecord[]> {
    const c = await this.pool.connect(); try { return (await c.query(sql, values)).rows.map(r => r.snapshot as FilmMediaUploadRecord); } finally { c.release(); }
  }
  async byKey(s: FilmUploadScope, actor: string, key: string): Promise<FilmMediaUploadRecord | null> {
    return (await this.rows("SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND project_id=$2 AND run_id=$3 AND actor_id=$4 AND idempotency_key=$5", [s.workspaceId, s.projectId, s.runId, actor, key]))[0] ?? null;
  }
  async create(u: FilmMediaUploadRecord): Promise<FilmMediaUploadRecord> {
    const c = await this.pool.connect();
    try {
      await c.query("INSERT INTO film_media_upload(id,workspace_id,project_id,run_id,actor_id,idempotency_key,input_hash,row_version,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT(workspace_id,run_id,actor_id,idempotency_key) DO NOTHING",
        [u.id, u.workspaceId, u.projectId, u.runId, u.actorId, u.idempotencyKey, u.inputHash, u.rowVersion, JSON.stringify(u)]);
      const r = await c.query("SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND project_id=$2 AND run_id=$3 AND actor_id=$4 AND idempotency_key=$5", [u.workspaceId, u.projectId, u.runId, u.actorId, u.idempotencyKey]);
      const result = r.rows[0]?.snapshot as FilmMediaUploadRecord;
      if (!result || result.inputHash !== u.inputHash) throw new PersistenceError("IDEMPOTENCY_KEY_REUSED", "上传请求身份已用于不同文件。");
      return result;
    } finally { c.release(); }
  }
  async get(s: FilmUploadScope, id: string): Promise<FilmMediaUploadRecord | null> {
    return (await this.rows("SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND project_id=$2 AND run_id=$3 AND id=$4", [s.workspaceId, s.projectId, s.runId, id]))[0] ?? null;
  }
  async list(s: FilmUploadScope): Promise<FilmMediaUploadRecord[]> {
    return this.rows("SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND project_id=$2 AND run_id=$3 ORDER BY created_at DESC LIMIT 1000", [s.workspaceId, s.projectId, s.runId]);
  }
  async cleanupCandidates(workspaceId: string, now: string, limit: number): Promise<FilmMediaUploadRecord[]> {
    return this.rows(`SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND snapshot->>'uploadPath' IS NOT NULL
      AND (snapshot->>'expiresAt'<=$2 OR snapshot->>'state' IN ('READY','STALE'))
      AND COALESCE(snapshot->>'leaseUntil','')<=$2 ORDER BY created_at,id LIMIT $3`,
    [workspaceId, now, Math.min(20, Math.max(1, Math.trunc(limit) || 1))]);
  }
  async change(s: FilmUploadScope, id: string, mutate: (upload: FilmMediaUploadRecord) => void | Promise<void>, options: FilmMediaMutationOptions = {}): Promise<FilmMediaUploadRecord> {
    return withFilmTransaction(this.pool, async c => {
      const r = await c.query("SELECT snapshot FROM film_media_upload WHERE workspace_id=$1 AND project_id=$2 AND run_id=$3 AND id=$4 FOR UPDATE", [s.workspaceId, s.projectId, s.runId, id]);
      const u = r.rows[0]?.snapshot as FilmMediaUploadRecord | undefined;
      if (!u) throw new PersistenceError("NOT_FOUND", "未找到上传会话。");
      await mutate(u); u.rowVersion++;
      await c.query("UPDATE film_media_upload SET row_version=$2,snapshot=$3::jsonb,updated_at=clock_timestamp() WHERE id=$1", [id, u.rowVersion, JSON.stringify(u)]);
      return u;
    }, options.publishRun ? { publicationWorkspaceId: s.workspaceId } : {});
  }
}
