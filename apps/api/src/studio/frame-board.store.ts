import { randomUUID } from "node:crypto";
import type { FrameBoard, FrameImage } from "@ai-drama/contracts";
import { withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import { filmHash } from "@ai-drama/domain";
import { filmObjectKey, filmSha256, type FilmObjectStore } from "@ai-drama/providers";
import { changed, invalid, targetOf } from "./frame-board";
import type { FrameReference } from "./frame-provider";

export type Db = Awaited<ReturnType<DatabasePool["connect"]>>;
export interface FrameScope { projectId: string; runId: string; episodeNo: number }
export interface FrameContext extends FrameScope {
  workspaceId: string;
  owner: string;
  actor: string;
  id: string;
  initial: FrameBoard;
  updatedAt: string;
}
export type ActorBinding = { characterId: string; grantId: string };
export interface ImageRecord {
  id: string;
  checksum: string;
  mime_type: FrameReference["mimeType"];
  byte_size: number;
  target_id: string;
  source: FrameImage["source"];
  grant_ids: string[];
  actor_bindings: ActorBinding[];
}
export type FrameObjects = Pick<FilmObjectStore, "get" | "put">;
const LIMIT = 8 * 1024 * 1024;

/** Object keys are built from authenticated scope and immutable records, never a URL or posted identifier. */
function objectKey(ctx: FrameContext, row: ImageRecord) {
  // The router accepts private binary blobs. The generic film-image reader rejects
  // .bin, and no upload, media artifact or public asset record is ever created.
  return filmObjectKey(ctx, row.id, row.checksum, "bin");
}

export class FrameStore {
  constructor(readonly pool: DatabasePool, readonly objects: FrameObjects) {}

  async ready() {
    return withFilmTransaction(this.pool, async db => {
      const result = await db.query(`SELECT to_regclass('frame_board') AS boards, obj_description(to_regclass('frame_board'),'pg_class') AS version,
        to_regclass('frame_call') AS calls, to_regclass('frame_image') AS images, to_regclass('frame_board_history') AS history`);
      const row = result.rows[0];
      if (row && !row.boards && !row.calls && !row.images && !row.history) return false;
      if (row?.version !== "ads.frame-board.v1" || !row.calls || !row.images || !row.history)
        invalid("分镜图存储版本不完整。", "REAL_MEDIA_STORAGE_NOT_READY");
      return true;
    });
  }

  async scope(db: Db, ctx: FrameContext) {
    const result = await db.query(`SELECT 1 FROM project p JOIN auto_creation_run r ON r.workspace_id=p.workspace_id AND r.project_id=p.id
      WHERE p.workspace_id=$1 AND p.id=$2 AND p.owner_account_id=$3 AND p.status='ACTIVE' AND p.archived_at IS NULL
      AND r.id=$4 AND r.state='completed' AND date_trunc('milliseconds',r.updated_at)=$5::timestamptz FOR SHARE OF p,r`,
    [ctx.workspaceId, ctx.projectId, ctx.owner, ctx.runId, ctx.updatedAt]);
    if (!result.rows[0]) changed();
  }

  private async load(db: Db, ctx: FrameContext, lock: boolean, receiptOnly = false): Promise<FrameBoard> {
    // An archived project or superseded writing version still needs its outstanding
    // reservation settled. This path cannot create a board or return data to readers.
    if (!receiptOnly) await this.scope(db, ctx);
    const params = [ctx.id, ctx.workspaceId, ctx.projectId, ctx.owner, ctx.runId, ctx.episodeNo];
    if (lock && !receiptOnly) await db.query(`INSERT INTO frame_board(id,workspace_id,project_id,owner_account_id,run_id,episode_no,snapshot)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (id) DO NOTHING`, [...params, JSON.stringify(ctx.initial)]);
    const result = await db.query(`SELECT snapshot FROM frame_board WHERE id=$1 AND workspace_id=$2 AND project_id=$3
      AND owner_account_id=$4 AND run_id=$5 AND episode_no=$6` + (lock ? " FOR UPDATE" : ""), params);
    if (lock && !result.rows[0]) changed();
    return (result.rows[0]?.snapshot ?? structuredClone(ctx.initial)) as FrameBoard;
  }

  read(ctx: FrameContext, lock = false) {
    return withFilmTransaction(this.pool, db => this.load(db, ctx, lock));
  }

  async mutate(ctx: FrameContext, version: string | null, action: string, change: unknown,
    work: (db: Db, board: FrameBoard) => Promise<boolean | void> | void): Promise<FrameBoard> {
    return withFilmTransaction(this.pool, async db => {
      const receiptOnly = ["unknown", "unsent", "rejected"].includes(action);
      const board = await this.load(db, ctx, true, receiptOnly);
      if (version && version !== board.version) changed();
      if (await work(db, board) === false) return board;
      board.version = filmHash({ previous: board.version, action, change, nonce: randomUUID() });
      const updated = await db.query(`UPDATE frame_board SET snapshot=$2::jsonb,revision=revision+1,updated_at=now()
        WHERE id=$1 RETURNING revision`, [ctx.id, JSON.stringify(board)]);
      await db.query(`INSERT INTO frame_board_history(board_id,revision,actor_id,action,change)
        VALUES ($1,$2,$3,$4,$5::jsonb)`, [ctx.id, updated.rows[0]!.revision, ctx.actor, action, JSON.stringify(change)]);
      return board;
    });
  }

  async image(ctx: FrameContext, imageId: string, targetId?: string): Promise<ImageRecord> {
    return withFilmTransaction(this.pool, async db => {
      await this.scope(db, ctx);
      const result = await db.query<ImageRecord>(`SELECT id,checksum,byte_size,mime_type,source,target_id,grant_ids,actor_bindings FROM frame_image
        WHERE id=$1 AND board_id=$2 AND workspace_id=$3 AND project_id=$4 AND owner_account_id=$5`,
      [imageId, ctx.id, ctx.workspaceId, ctx.projectId, ctx.owner]);
      const image = result.rows[0];
      if (!image || (targetId && image.target_id !== targetId)) invalid("未找到本集的图片。", "NOT_FOUND");
      return image;
    });
  }

  async bytes(ctx: FrameContext, row: ImageRecord): Promise<FrameReference> {
    const bytes: Buffer[] = [];
    let size = 0;
    for await (const chunk of await this.objects.get(objectKey(ctx, row))) {
      size += chunk.byteLength;
      if (size > row.byte_size || size > LIMIT) invalid("图片大小异常。", "OBJECT_HASH_MISMATCH");
      bytes.push(Buffer.from(chunk));
    }
    const data = Buffer.concat(bytes);
    if (size !== row.byte_size || filmSha256(data) !== row.checksum) invalid("图片校验失败。", "OBJECT_HASH_MISMATCH");
    return { mimeType: row.mime_type, bytes: data };
  }

  /** Block exact reuploads of this owner's private files or previously protected results.
   * This is a provenance check, not a substitute for the upload attestation. */
  async checkUpload(ctx: FrameContext, hashes: string[], grants: string[]) {
    return withFilmTransaction(this.pool, async db => {
      const result = await db.query(`SELECT 1 FROM casting_file WHERE workspace_id=$1 AND owner_account_id=$2
        AND digest=ANY($3::text[]) UNION ALL
        SELECT 1 FROM frame_image WHERE workspace_id=$1 AND owner_account_id=$2 AND checksum=ANY($3::text[])
        AND cardinality(grant_ids)>0 AND (project_id<>$4 OR NOT grant_ids <@ $5::uuid[]) LIMIT 1`,
      [ctx.workspaceId, ctx.owner, hashes, ctx.projectId, grants]);
      if (result.rows.length) invalid("不能通过普通上传复用肖像、凭证或受限画面，请核对演员库授权。", "CASTING_NOT_AUTHORIZED");
    });
  }

  async put(ctx: FrameContext, targetId: string, ref: FrameReference, grantIds: string[], actorBindings: ActorBinding[],
    source: FrameImage["source"]): Promise<ImageRecord> {
    const row: ImageRecord = { id: randomUUID(), target_id: targetId, mime_type: ref.mimeType, byte_size: ref.bytes.length,
      checksum: filmSha256(ref.bytes), grant_ids: grantIds, actor_bindings: actorBindings, source };
    if (row.byte_size <= 0 || row.byte_size > LIMIT) invalid("图片不能超过 8 MiB。");
    await this.objects.put({ key: objectKey(ctx, row), bytes: ref.bytes, contentType: "application/octet-stream", checksumSha256: row.checksum, ifNoneMatch: "*" });
    await this.bytes(ctx, row);
    return row;
  }

  async append(db: Db, ctx: FrameContext, board: FrameBoard, row: ImageRecord) {
    await db.query(`INSERT INTO frame_image(id,board_id,workspace_id,project_id,owner_account_id,target_id,source,mime_type,byte_size,checksum,grant_ids,actor_bindings)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid[],$12::jsonb)`, [row.id, ctx.id, ctx.workspaceId, ctx.projectId, ctx.owner,
      row.target_id, row.source, row.mime_type, row.byte_size, row.checksum, row.grant_ids, JSON.stringify(row.actor_bindings)]);
    targetOf(board, row.target_id).images.push({ id: row.id, source: row.source, createdAt: new Date().toISOString(),
      url: `/api/v1/projects/${ctx.projectId}/auto-runs/${ctx.runId}/frames/${ctx.episodeNo}/images/${row.id}/content` });
  }
}
