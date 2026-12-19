import { createHash } from "node:crypto";
import { PersistenceError, storeOwnerAccountFilter, withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import { assertComfyUiSourceImage } from "@ai-drama/providers";
import { z } from "zod";

type Client = Awaited<ReturnType<DatabasePool["connect"]>>;
type Mime = "image/jpeg" | "image/png";
export type CastingUsage = "image" | "video" | "commercial";
export interface CastingReference {
  actorId: string; characterId: string; grantId: string;
  photos: { mimeType: Mime; bytes: Buffer }[];
}

const id = z.string().uuid().toLowerCase();
const character = z.string().regex(/^C[1-8]$/);
const authorization = {
  portraitProofId: id, photoProofId: id, explicitConsent: z.literal(true),
  uses: z.array(z.enum(["image", "video", "commercial"])).min(1).max(3)
    .refine(list => list.includes("image") && new Set(list).size === list.length),
  expiresOn: z.iso.date(),
};
const submission = z.union([
  z.object({ ...authorization, actorId: id }).strict(),
  z.object({ ...authorization, name: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u),
    photoIds: z.array(id).min(1).max(3).refine(list => new Set(list).size === list.length) }).strict(),
]);
const binding = z.object({ characterId: character, writingRunId: id, grantId: id.nullable(), expectedGrantId: id.nullable() }).strict();
const decision = z.object({ decision: z.enum(["approved", "rejected", "revoked"]), reason: z.string().trim().min(1).max(500).refine(text => !text.includes("\0")) }).strict();
const today = "(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date";
const photoList = "array_remove(ARRAY[a.main_photo,a.angle_photo,a.profile_photo],NULL)";
const grantColumns = `g.id, g.project_id AS "projectId", g.actor_id AS "actorId",
  g.portrait_proof_id AS "portraitProofId", g.photo_proof_id AS "photoProofId",
  g.uses, to_char(g.expires_on,'YYYY-MM-DD') AS "expiresOn",
  CASE WHEN g.status IN ('pending','approved') AND g.expires_on<${today} THEN 'expired' ELSE g.status END AS status,
  coalesce(g.revoke_reason,g.review_reason) AS reason`;
const authorized = `g.status='approved' AND g.expires_on>=${today} AND g.consent_version='bailian-beijing-v1'`;
function invalid(message: string): never { throw new PersistenceError("VALIDATION_ERROR", message); }
function missing(): never { throw new PersistenceError("NOT_FOUND", "找不到这项素材或作品。"); }
function conflict(): never { throw new PersistenceError("REVISION_CONFLICT", "演员绑定或授权状态已更新，请刷新后重试。"); }
function denied(): never {
  throw new PersistenceError("CASTING_NOT_AUTHORIZED", "未取得本作品当前用途的有效授权，或角色设定已变更。请重新核对演员授权。");
}
function owner(): string {
  // An open site, an unauthenticated worker or a cross-owner ops view must not expose a personal library.
  return storeOwnerAccountFilter() ?? denied();
}
function input<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : invalid("请检查演员、照片、授权凭证、处理同意、用途和有效期。");
}
function uuid(value: string) { return input(id, value); }
function digest(bytes: Buffer) { return createHash("sha256").update(bytes).digest("hex"); }
function checkedFile(row?: { mime_type: Mime; content: Buffer; digest: string }) {
  if (!row || digest(row.content) !== row.digest) missing();
  return { mimeType: row.mime_type, bytes: row.content };
}

/** The private files are deliberately outside the generic asset, content and export routes. */
export class CastingService {
  constructor(private readonly pool: DatabasePool, private readonly workspaceId: string) {}

  private async transaction<T>(work: (db: Client) => Promise<T>): Promise<T> {
    return withFilmTransaction(this.pool, async db => {
      const check = await db.query("SELECT obj_description(to_regclass('casting_binding'),'pg_class') AS version");
      if (check.rows[0]?.version !== "ads.casting.v1")
        throw new PersistenceError("CHARACTER_REFERENCE_STORAGE_UNAVAILABLE", "演员库尚未启用，暂时无法处理照片和授权。");
      return work(db);
    });
  }

  private async project(db: Client, projectId: string, account: string, write = false) {
    const scope = [this.workspaceId, uuid(account), uuid(projectId)];
    const result = await db.query(`SELECT id FROM project WHERE workspace_id=$1 AND owner_account_id=$2 AND id=$3
      AND status='ACTIVE' AND archived_at IS NULL FOR ${write ? "UPDATE" : "SHARE"}`, scope);
    if (!result.rows.length) missing();
    return scope;
  }

  async upload(kind: unknown, mime: string | undefined, bytes: unknown) {
    const account = owner();
    const purpose = input(z.enum(["photo", "proof"]), kind);
    const type = mime?.split(";", 1)[0]?.trim().toLowerCase();
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 4 * 1024 * 1024 || (type !== "image/jpeg" && type !== "image/png"))
      invalid("请上传不超过 4 MiB 的 JPEG 或 PNG 图片。");
    try { assertComfyUiSourceImage(bytes, type); }
    catch { invalid("图片内容无效或尺寸超过 4096 像素。"); }
    return this.transaction(async db => {
      const scope = [this.workspaceId, account];
      // Serialize quota, orphan cleanup and reuse. Files attached to a grant or actor never change.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["casting:" + scope.join(":")]);
      await db.query(`DELETE FROM casting_file f WHERE workspace_id=$1 AND owner_account_id=$2
        AND created_at<now()-interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM casting_actor a WHERE a.workspace_id=$1 AND a.owner_account_id=$2
          AND f.id IN (a.main_photo,a.angle_photo,a.profile_photo))
        AND NOT EXISTS (SELECT 1 FROM casting_grant g WHERE g.workspace_id=$1 AND g.owner_account_id=$2
          AND f.id IN (g.portrait_proof_id,g.photo_proof_id))`, scope);
      const hash = digest(bytes);
      const existing = await db.query<{ id: string }>(
        "SELECT id FROM casting_file WHERE workspace_id=$1 AND owner_account_id=$2 AND purpose=$3 AND digest=$4",
        [...scope, purpose, hash]);
      if (existing.rows[0]) return existing.rows[0];
      const current = await db.query(`SELECT coalesce(sum(octet_length(content)),0) AS used, count(*) AS files
        FROM casting_file WHERE workspace_id=$1 AND owner_account_id=$2`, scope);
      if (Number(current.rows[0]?.used) + bytes.length > 256 * 1024 * 1024 || Number(current.rows[0]?.files) >= 1000)
        invalid("私有演员库容量不足，请联系管理员。");
      return (await db.query<{ id: string }>(`INSERT INTO casting_file(workspace_id,owner_account_id,purpose,mime_type,digest,content)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [...scope, purpose, type, hash, bytes])).rows[0]!;
    });
  }

  async file(fileId: string) {
    const account = owner();
    return this.transaction(async db => checkedFile((await db.query(`SELECT mime_type,content,digest FROM casting_file
      WHERE workspace_id=$1 AND owner_account_id=$2 AND id=$3`, [this.workspaceId, account, uuid(fileId)])).rows[0]));
  }

  async list(projectId: string) {
    const account = owner();
    return this.transaction(async db => {
      const scope = await this.project(db, projectId, account);
      const actors = (await db.query(`SELECT a.id,a.name,${photoList} AS "photoIds" FROM casting_actor a
        WHERE a.workspace_id=$1 AND a.owner_account_id=$2 ORDER BY a.created_at DESC,a.id`, scope.slice(0, 2))).rows;
      const grants = (await db.query(`SELECT ${grantColumns} FROM casting_grant g
        WHERE g.workspace_id=$1 AND g.owner_account_id=$2 AND g.project_id=$3 ORDER BY g.submitted_at DESC,g.id`, scope)).rows;
      const bindings = (await db.query(`SELECT writing_run_id AS "writingRunId",character_id AS "characterId",grant_id AS "grantId"
        FROM casting_binding WHERE workspace_id=$1 AND owner_account_id=$2 AND project_id=$3 AND ended_at IS NULL`, scope)).rows;
      return { actors, grants, bindings };
    });
  }

  async submit(projectId: string, value: unknown) {
    const account = owner(), data = input(submission, value);
    return this.transaction(async db => {
      const scope = await this.project(db, projectId, account, true);
      if (!(await db.query(`SELECT 1 WHERE $1::date>=${today}`, [data.expiresOn])).rows.length) invalid("截止日期已过，请更新授权。");
      const photos = "photoIds" in data ? data.photoIds : [];
      const proofs = [...new Set([data.portraitProofId, data.photoProofId])];
      const files = await db.query(`SELECT id FROM casting_file WHERE workspace_id=$1 AND owner_account_id=$2
        AND ((purpose='photo' AND id=ANY($3::uuid[])) OR (purpose='proof' AND id=ANY($4::uuid[]))) FOR SHARE`,
      [this.workspaceId, account, photos, proofs]);
      if (files.rows.length !== proofs.length + photos.length) missing();
      let actorId: string;
      if ("actorId" in data) {
        actorId = data.actorId;
        if (!(await db.query("SELECT 1 FROM casting_actor WHERE workspace_id=$1 AND owner_account_id=$2 AND id=$3",
          [this.workspaceId, account, actorId])).rows.length) missing();
      } else {
        const actor = await db.query<{ id: string }>(`INSERT INTO casting_actor
          (workspace_id,owner_account_id,name,main_photo,angle_photo,profile_photo) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [this.workspaceId, account, data.name, photos[0], photos[1] ?? null, photos[2] ?? null]);
        actorId = actor.rows[0]!.id;
      }
      const grant = await db.query<{ id: string }>(`INSERT INTO casting_grant
        (workspace_id,owner_account_id,project_id,actor_id,portrait_proof_id,photo_proof_id,uses,expires_on,consent_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'bailian-beijing-v1') RETURNING id`,
      [...scope, actorId, data.portraitProofId, data.photoProofId, data.uses, data.expiresOn]);
      return { actorId, grantId: grant.rows[0]!.id };
    });
  }

  async bind(projectId: string, value: unknown) {
    const account = owner(), data = input(binding, value);
    return this.transaction(async db => {
      const scope = await this.project(db, projectId, account, true);
      const params = [...scope, data.writingRunId, data.characterId];
      const previous = (await db.query(`SELECT id,grant_id FROM casting_binding WHERE workspace_id=$1 AND owner_account_id=$2
        AND project_id=$3 AND writing_run_id=$4 AND character_id=$5 AND ended_at IS NULL FOR UPDATE`, params)).rows[0];
      if ((previous?.grant_id ?? null) !== data.expectedGrantId) conflict();
      if (previous) await db.query("UPDATE casting_binding SET ended_at=now() WHERE id=$1", [previous.id]);
      if (data.grantId) {
        const bible = (await db.query<{ output_hash: string }>(`SELECT s.output_hash FROM auto_creation_run r
          JOIN auto_creation_stage s ON s.run_id=r.id AND s.workspace_id=r.workspace_id
          WHERE r.workspace_id=$1 AND r.project_id=$2 AND r.id=$3 AND r.state='completed'
            AND s.stage_key='bible' AND s.state='completed'
            AND s.output_json->'characters' @> jsonb_build_array(jsonb_build_object('id',$4::text,'presence','on_screen'))
          FOR SHARE OF r,s`, [this.workspaceId, projectId, data.writingRunId, data.characterId])).rows[0];
        if (!bible?.output_hash) missing();
        await this.validate(db, scope, [data.grantId], "image");
        await db.query(`INSERT INTO casting_binding
          (workspace_id,owner_account_id,project_id,writing_run_id,character_id,grant_id,bible_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7)`, [...params, data.grantId, bible.output_hash]);
      }
      return { ok: true };
    });
  }

  async revoke(projectId: string, value: unknown) {
    const account = owner(), data = input(z.object({ grantId: id }).strict(), value);
    return this.transaction(async db => {
      const scope = await this.project(db, projectId, account);
      const result = await db.query(`UPDATE casting_grant SET status='revoked',revoked_by=owner_account_id,
        revoked_at=now(),revoke_reason='创作者撤销' WHERE workspace_id=$1 AND owner_account_id=$2 AND project_id=$3 AND id=$4
        AND status IN ('pending','approved') RETURNING id`, [...scope, data.grantId]);
      if (!result.rows.length) conflict();
      return { ok: true };
    });
  }

  async reviews() {
    return this.transaction(async db => {
      const result = await db.query(`SELECT ${grantColumns},p.title AS "projectTitle",
        jsonb_build_object('id',a.id,'name',a.name,'photoIds',${photoList}) AS actor
        FROM casting_grant g JOIN casting_actor a ON a.id=g.actor_id JOIN project p ON p.id=g.project_id
        WHERE g.workspace_id=$1 AND p.owner_account_id=g.owner_account_id
        ORDER BY g.status='pending' DESC,g.submitted_at DESC,g.id`, [this.workspaceId]);
      return { items: result.rows };
    });
  }

  async reviewFile(grantId: string, fileId: string) {
    return this.transaction(async db => checkedFile((await db.query(`SELECT f.mime_type,f.content,f.digest
      FROM casting_grant g JOIN casting_actor a ON a.id=g.actor_id
      JOIN casting_file f ON f.workspace_id=g.workspace_id AND f.owner_account_id=g.owner_account_id
        AND f.id IN (a.main_photo,a.angle_photo,a.profile_photo,g.portrait_proof_id,g.photo_proof_id)
      WHERE g.workspace_id=$1 AND g.id=$2 AND f.id=$3`, [this.workspaceId, uuid(grantId), uuid(fileId)])).rows[0]));
  }

  async review(grantId: string, value: unknown, reviewer: string) {
    const data = input(decision, value);
    const revoke = data.decision === "revoked";
    return this.transaction(async db => {
      const result = await db.query(`UPDATE casting_grant SET status=$3,
        ${revoke ? "revoked_by=$4,revoked_at=now(),revoke_reason=$5" : "reviewed_by=$4,reviewed_at=now(),review_reason=$5"}
        WHERE workspace_id=$1 AND id=$2 AND ${revoke ? "status IN ('approved','pending')" : "status='pending' AND expires_on>=" + today}
        RETURNING id`, [this.workspaceId, uuid(grantId), data.decision, uuid(reviewer), data.reason]);
      if (!result.rows.length) conflict();
      return { ok: true };
    });
  }

  private async validate(db: Client, scope: string[], grantIds: string[], usage: CastingUsage) {
    const result = await db.query(`SELECT id FROM casting_grant g WHERE workspace_id=$1 AND owner_account_id=$2
      AND project_id=$3 AND id=ANY($4::uuid[]) AND ${authorized} AND $5=ANY(g.uses) FOR SHARE`, [...scope, grantIds, usage]);
    if (result.rows.length !== new Set(grantIds).size) denied();
  }

  /** Revalidate the immutable grants of the actual artifact, even if the character has been unbound. */
  async checkGrants(projectId: string, ownerAccountId: string, grantIds: readonly string[], usage: CastingUsage) {
    if (!grantIds.length) return;
    await this.transaction(async db => {
      const scope = await this.project(db, projectId, ownerAccountId);
      await this.validate(db, scope, grantIds.map(uuid), usage);
    });
  }

  /** IDs must come from the trusted writing stage, never from a browser-supplied actor or photo list. */
  async resolve(projectId: string, ownerAccountId: string, characterIds: readonly string[], usage: CastingUsage,
    writingRunId: string, mainOnly = false): Promise<CastingReference[]> {
    return this.transaction(async db => {
      const scope = await this.project(db, projectId, ownerAccountId);
      const result = await db.query<{ character_id: string; grant_id: string; actor_id: string; photos: string[]; valid: boolean }>(
        `SELECT b.character_id,b.grant_id,g.actor_id,${mainOnly ? "ARRAY[a.main_photo]" : photoList} AS photos,
          (${authorized} AND $6=ANY(g.uses) AND s.output_hash=b.bible_hash AND s.state='completed'
            AND b.owner_account_id=$2) AS valid
        FROM casting_binding b JOIN casting_grant g ON g.id=b.grant_id JOIN casting_actor a ON a.id=g.actor_id
        LEFT JOIN auto_creation_stage s ON s.workspace_id=b.workspace_id AND s.run_id=b.writing_run_id AND s.stage_key='bible'
        WHERE b.workspace_id=$1 AND b.project_id=$3 AND b.writing_run_id=$4 AND b.character_id=ANY($5::text[])
          AND b.ended_at IS NULL ORDER BY b.character_id FOR SHARE OF b,g`,
        [...scope, uuid(writingRunId), characterIds.map(c => input(character, c)), usage]);
      if (result.rows.some(row => !row.valid)) denied();
      const ids = result.rows.flatMap(row => row.photos);
      if (!ids.length) return [];
      const files = await db.query(`SELECT id,content,mime_type,digest FROM casting_file WHERE workspace_id=$1
        AND owner_account_id=$2 AND purpose='photo' AND id=ANY($3::uuid[])`, [this.workspaceId, ownerAccountId, ids]);
      const indexed = new Map(files.rows.map(row => [row.id, row]));
      return result.rows.map(row => ({
        characterId: row.character_id, actorId: row.actor_id, grantId: row.grant_id,
        photos: row.photos.map(photo => checkedFile(indexed.get(photo))),
      }));
    });
  }

  /** A legacy film run has no reliable C1..C8 mapping. Never reinterpret a bound shot as ordinary text. */
  async assertUnbound(projectId: string, _ownerAccountId?: string | null): Promise<void> {
    await withFilmTransaction(this.pool, async db => {
      if (!(await db.query("SELECT to_regclass('casting_binding') AS bindings")).rows[0]?.bindings) return;
      const result = await db.query(`SELECT 1 FROM casting_binding
        WHERE workspace_id=$1 AND project_id=$2 AND ended_at IS NULL LIMIT 1`, [this.workspaceId, projectId]);
      if (result.rows.length) throw new PersistenceError("CASTING_MAPPING_REQUIRED", "作品使用了指定演员，请在原编剧稿的分镜图中继续制作。");
    });
  }

  async assertProjectUsage(projectId: string, ownerAccountId: string | null, usage: "video" | "commercial"): Promise<void> {
    await withFilmTransaction(this.pool, async db => {
      if (!(await db.query("SELECT to_regclass('casting_binding') AS bindings")).rows[0]?.bindings) return;
      // No extra project lock after acquiring binding locks: bind() always locks the project first.
      const result = await db.query<{ valid: boolean }>(`SELECT
        (b.owner_account_id=$3 AND p.owner_account_id=b.owner_account_id AND p.status='ACTIVE' AND p.archived_at IS NULL
          AND s.output_hash=b.bible_hash AND s.state='completed' AND ${authorized} AND $4=ANY(g.uses)) AS valid
        FROM casting_binding b JOIN casting_grant g ON g.id=b.grant_id JOIN project p ON p.id=b.project_id
        LEFT JOIN auto_creation_stage s ON s.workspace_id=b.workspace_id AND s.run_id=b.writing_run_id AND s.stage_key='bible'
        WHERE b.workspace_id=$1 AND b.project_id=$2 AND b.ended_at IS NULL FOR SHARE OF b,g`,
      [this.workspaceId, projectId, ownerAccountId, usage]);
      if (result.rows.some(row => !row.valid)) denied();
    });
  }
}
