import { createHash, randomUUID } from "node:crypto";
import {
  DUBBING_MAX_WAV_BYTES, dubbingDurationMs as durationMs,
  type DubbingJobRecord, type DubbingTakeRecord, type DubbingVoiceRecord,
} from "./dubbing-library";

export interface DubbingClient {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}
export interface DubbingPool {
  connect(): Promise<DubbingClient>;
}
/** Same put/get shape as MediaS3Client and ManagedStorageRouter. */
export interface DubbingObjects {
  put(input: { key: string; bytes: Uint8Array; contentType: string; checksumSha256: string; ifNoneMatch: "*" }): Promise<"created" | "exists">;
  get(key: string): Promise<AsyncIterable<Uint8Array>>;
}

const STORAGE = "s3";

async function readObject(store: DubbingObjects, key: string, checksum: string, byteSize: number) {
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of await store.get(key)) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > DUBBING_MAX_WAV_BYTES || size > byteSize) {
      throw Object.assign(new Error("正式录音大小与归档不符。"), { status: 502, code: "DUBBING_OBJECT_MISMATCH" });
    }
    hash.update(bytes);
    chunks.push(bytes);
  }
  const wav = Buffer.concat(chunks);
  if (size !== wav.length || hash.digest("hex") !== checksum || (byteSize > 0 && size !== byteSize)) {
    throw Object.assign(new Error("对象存储里的录音和归档记录不一致。"), { status: 502, code: "DUBBING_OBJECT_MISMATCH" });
  }
  return wav;
}

/** Project-scoped voices, adopted recordings and batch tasks. No provider or generation job is created. */
export class DubbingSqlStore {
  constructor(
    private readonly pool: DubbingPool,
    private readonly workspaceId: string,
    private readonly objects: DubbingObjects,
  ) {}

  async voices(projectId: string): Promise<DubbingVoiceRecord[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{
        character_id: string; engine: "kokoro" | "bailian"; model: string; voice_id: string;
        speed: number; instruction: string; locked: boolean; updated_at: Date;
      }>(
        `SELECT character_id, engine, model, voice_id, speed, instruction, locked, updated_at
           FROM dubbing_character_voice WHERE workspace_id = $1 AND project_id = $2`,
        [this.workspaceId, projectId],
      );
      return result.rows.map(row => ({
        characterId: row.character_id, engine: row.engine, model: row.model, voiceId: row.voice_id,
        speed: Number(row.speed), instruction: row.instruction, locked: row.locked,
        updatedAt: new Date(row.updated_at).toISOString(),
      }));
    } finally { client.release(); }
  }

  async saveVoice(projectId: string, voice: Omit<DubbingVoiceRecord, "updatedAt">) {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ updated_at: Date }>(
        `INSERT INTO dubbing_character_voice
           (workspace_id, project_id, character_id, engine, model, voice_id, speed, instruction, locked)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (workspace_id, project_id, character_id) DO UPDATE SET
           engine = EXCLUDED.engine, model = EXCLUDED.model, voice_id = EXCLUDED.voice_id,
           speed = EXCLUDED.speed, instruction = EXCLUDED.instruction, locked = EXCLUDED.locked,
           row_version = dubbing_character_voice.row_version + 1, updated_at = now()
         RETURNING updated_at`,
        [this.workspaceId, projectId, voice.characterId, voice.engine, voice.model, voice.voiceId, voice.speed, voice.instruction, voice.locked],
      );
      return { ...voice, updatedAt: new Date(result.rows[0]!.updated_at).toISOString() };
    } finally { client.release(); }
  }

  async takes(projectId: string, episodeId?: string): Promise<DubbingTakeRecord[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<Record<string, unknown>>(
        `SELECT r.id, r.episode_id, r.shot_id, r.line_id, r.character_id, r.engine, r.model, r.voice_id,
                r.adopted, r.duration_ms, a.checksum_sha256, r.created_at
           FROM dubbing_recording r JOIN asset a ON a.id = r.asset_id
          WHERE r.workspace_id = $1 AND r.project_id = $2 AND ($3::text IS NULL OR r.episode_id = $3)
          ORDER BY r.created_at, r.id`,
        [this.workspaceId, projectId, episodeId ?? null],
      );
      return result.rows.map(row => this.take(projectId, row));
    } finally { client.release(); }
  }

  // A new upload and choosing an existing recording must serialize on the same dialogue line.
  private async lockSelection(client: DubbingClient, projectId: string, lineId: string) {
    await client.query("SELECT pg_advisory_xact_lock(842171, hashtext($1))", [JSON.stringify([this.workspaceId, projectId, lineId])]);
  }

  private async clearSelection(client: DubbingClient, projectId: string, lineId: string) {
    await client.query(
      `UPDATE dubbing_recording SET adopted = false
        WHERE workspace_id = $1 AND project_id = $2 AND line_id = $3 AND adopted`,
      [this.workspaceId, projectId, lineId],
    );
  }

  /** Adopt a saved version without moving any audio or accepting replacement attribution. */
  async selectTake(projectId: string, id: string, lineId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.lockSelection(client, projectId, lineId);
      const selected = await client.query<Record<string, unknown>>(
        `SELECT r.id, r.episode_id, r.shot_id, r.line_id, r.character_id, r.engine, r.model, r.voice_id,
                r.adopted, r.duration_ms, a.checksum_sha256, r.created_at
           FROM dubbing_recording r JOIN asset a ON a.id = r.asset_id
          WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.id = $3 AND r.line_id = $4
          FOR UPDATE OF r`,
        [this.workspaceId, projectId, id, lineId],
      );
      const row = selected.rows[0];
      if (row && !row.adopted) {
        await this.clearSelection(client, projectId, lineId);
        await client.query(
          `UPDATE dubbing_recording SET adopted = true
            WHERE workspace_id = $1 AND project_id = $2 AND id = $3 AND line_id = $4`,
          [this.workspaceId, projectId, id, lineId],
        );
      }
      await client.query("COMMIT");
      return row ? this.take(projectId, { ...row, adopted: true }) : null;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async adopt(projectId: string, input: Omit<DubbingTakeRecord, "id" | "projectId" | "checksum" | "createdAt"> & { speechKey?: string }, wav: Buffer) {
    if (wav.length <= 44 || wav.length > DUBBING_MAX_WAV_BYTES || wav.toString("ascii", 0, 4) !== "RIFF") {
      throw Object.assign(new Error("录音文件无效。"), { status: 400, code: "DUBBING_TAKE_INVALID" });
    }
    const id = randomUUID();
    const checksum = createHash("sha256").update(wav).digest("hex");
    const key = `dubbing/${this.workspaceId}/${projectId}/${id}/${checksum}.wav`;
    // Commit the recovery pointer before PUT, independently of the archive transaction.
    // A connection outage after PUT must not strand a paid recording.
    const journal = input.engine === "bailian" && !!input.speechKey;
    if (journal) {
      const writer = await this.pool.connect();
      try {
        await this.noteOrphan(writer, projectId, key, checksum, wav.length, input.speechKey);
      } finally { writer.release(); }
    }
    try {
      await this.objects.put({ key, bytes: wav, contentType: "audio/wav", checksumSha256: checksum, ifNoneMatch: "*" });
    } catch {
      throw Object.assign(new Error("正式录音没有写入对象存储，没有记为已保存。"), { status: 502, code: "DUBBING_OBJECT_FAILED" });
    }
    let client: DubbingClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      if (input.adopted) {
        await this.lockSelection(client, projectId, input.lineId);
        await this.clearSelection(client, projectId, input.lineId);
      }
      const asset = await client.query<{ id: string }>(
        `INSERT INTO asset
           (workspace_id, project_id, kind, storage_provider, object_key, mime_type, byte_size,
            checksum_sha256, duration_ms, source_kind, metadata_json)
         VALUES ($1,$2,'AUDIO',$3,$4,'audio/wav',$5,$6,$7,$9,$8::jsonb)
         RETURNING id`,
        [this.workspaceId, projectId, STORAGE, key, wav.length, checksum, durationMs(wav), JSON.stringify({
          schema: "dubbing-recording.v1", origin: input.engine === "import" ? "user-upload" : "dubbing-director",
          engine: input.engine, model: input.model, voiceId: input.voiceId,
        }), input.engine === "import" ? "UPLOAD" : "DUBBING"],
      );
      const created = await client.query<{ created_at: Date }>(
        `INSERT INTO dubbing_recording
           (id, workspace_id, project_id, asset_id, episode_id, shot_id, line_id, character_id,
            engine, model, voice_id, adopted, duration_ms, speech_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING created_at`,
        [id, this.workspaceId, projectId, asset.rows[0]!.id, input.episodeId, input.shotId, input.lineId,
          input.characterId, input.engine, input.model, input.voiceId, input.adopted, durationMs(wav), input.speechKey ?? null],
      );
      if (journal) {
        await client.query("DELETE FROM dubbing_unreferenced_object WHERE workspace_id = $1 AND object_key = $2", [this.workspaceId, key]);
      }
      await client.query("COMMIT");
      return {
        ...input, id, projectId, checksum, durationMs: durationMs(wav),
        createdAt: new Date(created.rows[0]!.created_at).toISOString(),
      } satisfies DubbingTakeRecord;
    } catch (error) {
      await client?.query("ROLLBACK").catch(() => undefined);
      if (!journal && client) {
        await this.noteOrphan(client, projectId, key, checksum, wav.length, input.speechKey).catch(() => undefined);
      }
      throw Object.assign(new Error("对象已经写入，但归档没有完成。可以重试。这次没有重复合成。"), { status: 502, code: "DUBBING_ARCHIVE_INCOMPLETE", cause: error });
    } finally { client?.release(); }
  }

  async readTake(projectId: string, id: string) {
    const client = await this.pool.connect();
    let row: Record<string, unknown> | undefined;
    try {
      const result = await client.query<Record<string, unknown>>(
        `SELECT r.id, r.episode_id, r.shot_id, r.line_id, r.character_id, r.engine, r.model, r.voice_id,
                r.adopted, r.duration_ms, a.checksum_sha256, a.object_key, a.byte_size, r.created_at
           FROM dubbing_recording r JOIN asset a ON a.id = r.asset_id
          WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.id = $3`,
        [this.workspaceId, projectId, id],
      );
      row = result.rows[0];
    } finally { client.release(); }
    if (!row) return null;
    const wav = await readObject(this.objects, String(row.object_key), String(row.checksum_sha256), Number(row.byte_size));
    return { record: this.take(projectId, row), wav };
  }

  async jobs(projectId: string) {
    const client = await this.pool.connect();
    try {
      const tasks = await client.query<{ id: string }>(
        `SELECT id FROM dubbing_task WHERE workspace_id = $1 AND project_id = $2 ORDER BY created_at DESC`,
        [this.workspaceId, projectId],
      );
      const found = [];
      for (const task of tasks.rows) {
        const job = await this.readJob(client, projectId, task.id);
        if (job) found.push(job);
      }
      return found;
    } finally { client.release(); }
  }

  async findJob(projectId: string, key: string) {
    const client = await this.pool.connect();
    try { return await this.readJob(client, projectId, key); }
    finally { client.release(); }
  }

  async cancelJob(projectId: string, jobId: string) {
    const client = await this.pool.connect();
    try {
      // Do not write a stale snapshot of lines while an in-flight take is being archived.
      await client.query(
        `UPDATE dubbing_task SET status = 'cancelled', lease_expires_at = NULL, updated_at = now()
          WHERE workspace_id = $1 AND project_id = $2 AND id = $3 AND status IN ('queued','running')`,
        [this.workspaceId, projectId, jobId],
      );
      return await this.readJob(client, projectId, jobId);
    } finally { client.release(); }
  }

  async putJob(projectId: string, job: DubbingJobRecord, reopenCancelled = false) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Cancellation can land while a provider is returning an already-paid take.
      // Commit its line progress without implicitly restarting the cancelled batch.
      const updated = await client.query<{ status: DubbingJobRecord["status"] }>(
        `INSERT INTO dubbing_task (id, workspace_id, project_id, idempotency_key, engine, model, status, lease_expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET
           status = CASE WHEN dubbing_task.status = 'cancelled' AND NOT $10 THEN 'cancelled' ELSE EXCLUDED.status END,
           lease_expires_at = CASE WHEN dubbing_task.status = 'cancelled' AND NOT $10 THEN NULL ELSE EXCLUDED.lease_expires_at END,
           updated_at = now()
         WHERE dubbing_task.workspace_id = EXCLUDED.workspace_id AND dubbing_task.project_id = EXCLUDED.project_id
         RETURNING status`,
        [job.id, this.workspaceId, projectId, job.idempotencyKey, job.engine, job.model, job.status, job.leaseExpiresAt ?? null, job.createdAt, reopenCancelled],
      );
      if (!updated.rows[0]) throw Object.assign(new Error("配音任务编号冲突。"), { status: 409, code: "DUBBING_JOB_CONFLICT" });
      for (const [index, line] of job.lines.entries()) {
        const saved = await client.query<{ speech_key: string }>(
          `INSERT INTO dubbing_task_line
             (task_id, workspace_id, project_id, ordinal, line_id, line_text, voice_id, speed, character_id,
              episode_id, shot_id, speech_key, status, billing, error, recording_id, instruction)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (task_id, ordinal) DO UPDATE SET
             speech_key = EXCLUDED.speech_key, status = EXCLUDED.status, billing = EXCLUDED.billing, error = EXCLUDED.error, recording_id = EXCLUDED.recording_id
           RETURNING speech_key`,
          [job.id, this.workspaceId, projectId, index + 1, line.lineId, line.text, line.voiceId, line.speed,
            line.characterId, line.episodeId || "episode", line.shotId || line.lineId, line.speechKey ?? randomUUID(),
            line.status, line.billing ?? "open", line.error ?? null, line.takeId ?? null, line.instruction ?? ""],
        );
        line.speechKey = saved.rows[0]!.speech_key;
      }
      await client.query("COMMIT");
      return updated.rows[0].status === "cancelled" ? { ...job, status: "cancelled" as const, leaseExpiresAt: undefined } : job;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async touchLease(projectId: string, jobId: string) {
    const client = await this.pool.connect();
    try {
      await client.query(
        `UPDATE dubbing_task SET lease_expires_at = now() + interval '20 seconds', updated_at = now()
          WHERE workspace_id = $1 AND project_id = $2 AND id = $3 AND status = 'running'`,
        [this.workspaceId, projectId, jobId],
      );
    } finally { client.release(); }
  }

  async reclaim(projectId: string, speechKey: string, input: Omit<DubbingTakeRecord, "id" | "projectId" | "checksum" | "createdAt">) {
    const client = await this.pool.connect();
    try {
      const saved = await client.query<Record<string, unknown>>(
        `SELECT r.id, r.episode_id, r.shot_id, r.line_id, r.character_id, r.engine, r.model, r.voice_id,
                r.adopted, r.duration_ms, a.checksum_sha256, r.created_at
           FROM dubbing_recording r JOIN asset a ON a.id = r.asset_id
          WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.speech_key = $3`,
        [this.workspaceId, projectId, speechKey],
      );
      if (saved.rows[0]) return this.take(projectId, saved.rows[0]);
      const found = await client.query<{ object_key: string; checksum_sha256: string; byte_size: string }>(
        `SELECT object_key, checksum_sha256, byte_size FROM dubbing_unreferenced_object
          WHERE workspace_id = $1 AND project_id = $2 AND speech_key = $3`,
        [this.workspaceId, projectId, speechKey],
      );
      const row = found.rows[0];
      if (!row) return null;
      const key = row.object_key;
      const checksum = row.checksum_sha256;
      const parts = key.split("/");
      const id = parts[3] ?? "";
      if (parts.length !== 5 || parts[0] !== "dubbing" || parts[1] !== this.workspaceId || parts[2] !== projectId || parts[4] !== `${checksum}.wav`) return null;
      const wav = await readObject(this.objects, key, checksum, Number(row.byte_size)).catch(() => null);
      if (!wav) return null;
      await client.query("BEGIN");
      const asset = await client.query<{ id: string }>(
        `INSERT INTO asset
           (workspace_id, project_id, kind, storage_provider, object_key, mime_type, byte_size,
            checksum_sha256, duration_ms, source_kind, metadata_json)
         VALUES ($1,$2,'AUDIO',$3,$4,'audio/wav',$5,$6,$7,'DUBBING',$8::jsonb)
         ON CONFLICT (storage_provider, object_key) DO NOTHING
         RETURNING id`,
        [this.workspaceId, projectId, STORAGE, key, wav.length, checksum, durationMs(wav), JSON.stringify({
          schema: "dubbing-recording.v1", origin: "dubbing-director", engine: input.engine, model: input.model, voiceId: input.voiceId,
        })],
      );
      const assetId = asset.rows[0]?.id ?? (await client.query<{ id: string }>(
        `SELECT id FROM asset WHERE storage_provider = $1 AND object_key = $2 AND workspace_id = $3`,
        [STORAGE, key, this.workspaceId],
      )).rows[0]?.id;
      if (!assetId) throw new Error("orphan asset missing");
      const created = await client.query<{ created_at: Date }>(
        `INSERT INTO dubbing_recording
           (id, workspace_id, project_id, asset_id, episode_id, shot_id, line_id, character_id,
            engine, model, voice_id, adopted, duration_ms, speech_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET speech_key = COALESCE(dubbing_recording.speech_key, EXCLUDED.speech_key)
         RETURNING created_at`,
        [id, this.workspaceId, projectId, assetId, input.episodeId, input.shotId, input.lineId,
          input.characterId, input.engine, input.model, input.voiceId, false, durationMs(wav), speechKey],
      );
      await client.query(
        `DELETE FROM dubbing_unreferenced_object WHERE workspace_id = $1 AND object_key = $2`,
        [this.workspaceId, key],
      );
      await client.query("COMMIT");
      return {
        ...input, id, projectId, checksum, adopted: false, durationMs: durationMs(wav),
        createdAt: new Date(created.rows[0]!.created_at).toISOString(),
      } satisfies DubbingTakeRecord;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async tryLock(projectId: string): Promise<(() => Promise<void>) | null> {
    const client = await this.pool.connect();
    const key = [842170, this.workspaceId + ":" + projectId.toLowerCase()];
    try {
      const locked = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked", key);
      if (!locked.rows[0]?.locked) { client.release(); return null; }
      return async () => {
        try { await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", key); }
        finally { client.release(); }
      };
    } catch (error) { client.release(); throw error; }
  }

  private async noteOrphan(client: DubbingClient, projectId: string, key: string, checksum: string, byteSize: number, speechKey?: string) {
    await client.query(
      `INSERT INTO dubbing_unreferenced_object (workspace_id, project_id, object_key, checksum_sha256, byte_size, speech_key)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id, object_key) DO NOTHING`,
      [this.workspaceId, projectId, key, checksum, byteSize, speechKey ?? null],
    );
  }

  async exportZip(projectId: string, episodeId?: string) {
    const takes = (await this.takes(projectId, episodeId)).filter(item => item.adopted);
    const files: Array<{ name: string; bytes: Buffer }> = [];
    let total = 0;
    for (const take of takes) {
      const found = await this.readTake(projectId, take.id);
      if (!found) throw Object.assign(new Error("正式录音读取失败，请刷新后重新导出。"), { status: 409, code: "DUBBING_TAKE_NOT_FOUND" });
      total += found.wav.length;
      if (total > 128 * 1024 * 1024 || files.length >= 65_534) {
        throw Object.assign(new Error("导出录音过多，请分集下载。"), { status: 413, code: "DUBBING_EXPORT_TOO_LARGE" });
      }
      // lineId can contain the entire script line including path separators. Use only the server UUID.
      files.push({ name: `${String(files.length + 1).padStart(4, "0")}-${take.id}.wav`, bytes: found.wav });
    }
    return zipStore(files);
  }

  private take(projectId: string, row: Record<string, unknown>): DubbingTakeRecord {
    return {
      id: String(row.id), projectId, episodeId: String(row.episode_id), shotId: String(row.shot_id),
      lineId: String(row.line_id), characterId: String(row.character_id),
      engine: row.engine as DubbingTakeRecord["engine"], model: String(row.model), voiceId: String(row.voice_id),
      adopted: Boolean(row.adopted), durationMs: Number(row.duration_ms), checksum: String(row.checksum_sha256),
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  private async readJob(client: DubbingClient, projectId: string, key: string): Promise<DubbingJobRecord | null> {
    const task = await client.query<Record<string, unknown>>(
      `SELECT id, engine, model, idempotency_key, status, created_at, lease_expires_at,
              (status IN ('queued', 'running') AND (lease_expires_at IS NULL OR lease_expires_at <= now())) AS detached
         FROM dubbing_task
        WHERE workspace_id = $1 AND project_id = $2 AND (id = $3 OR idempotency_key = $3::uuid)`,
      [this.workspaceId, projectId, key],
    );
    const row = task.rows[0];
    if (!row) return null;
    const lines = await client.query<Record<string, unknown>>(
      `SELECT line_id, line_text, voice_id, speed, instruction, character_id, episode_id, shot_id, speech_key, status, billing, error, recording_id
         FROM dubbing_task_line WHERE task_id = $1 ORDER BY ordinal`,
      [row.id],
    );
    return {
      id: String(row.id), projectId, engine: row.engine as DubbingJobRecord["engine"], model: String(row.model),
      idempotencyKey: String(row.idempotency_key), status: row.status as DubbingJobRecord["status"],
      createdAt: new Date(String(row.created_at)).toISOString(),
      ...(row.lease_expires_at ? { leaseExpiresAt: new Date(String(row.lease_expires_at)).toISOString() } : {}),
      detached: Boolean(row.detached),
      lines: lines.rows.map(line => ({
        lineId: String(line.line_id), text: String(line.line_text), voiceId: String(line.voice_id),
        speed: Number(line.speed), characterId: String(line.character_id),
        ...(line.instruction ? { instruction: String(line.instruction) } : {}),
        episodeId: String(line.episode_id), shotId: String(line.shot_id), speechKey: String(line.speech_key),
        status: line.status as DubbingJobRecord["lines"][number]["status"],
        billing: line.billing as DubbingJobRecord["lines"][number]["billing"],
        ...(line.error ? { error: String(line.error) } : {}),
        ...(line.recording_id ? { takeId: String(line.recording_id) } : {}),
      })),
    };
  }
}

function zipStore(files: Array<{ name: string; bytes: Buffer }>) {
  const parts: Buffer[] = [];
  let offset = 0;
  const central: Buffer[] = [];
  for (const file of files) {
    const name = Buffer.from(file.name);
    const crc = crc32(file.bytes);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.bytes.length, 18);
    local.writeUInt32LE(file.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    parts.push(local, file.bytes);
    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(file.bytes.length, 20);
    entry.writeUInt32LE(file.bytes.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    name.copy(entry, 46);
    central.push(entry);
    offset += local.length + file.bytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

function missingRelation(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "42P01");
}

/** Old file recordings remain readable. New audio is persisted only in SQL and the object store. */
export class DubbingArchive {
  constructor(private readonly file: import("./dubbing-library").DubbingLibrary, private readonly sql: DubbingSqlStore) {}

  async voices(accountId: string, projectId: string) {
    const local = await this.file.voices(accountId, projectId);
    try {
      const remote = await this.sql.voices(projectId);
      const merged = new Map(local.map(voice => [voice.characterId, voice]));
      for (const voice of remote) merged.set(voice.characterId, voice);
      return [...merged.values()];
    } catch (error) {
      if (missingRelation(error)) return local;
      throw error;
    }
  }

  async saveVoice(accountId: string, projectId: string, voice: Omit<DubbingVoiceRecord, "updatedAt">) {
    const saved = await this.file.saveVoice(accountId, projectId, voice);
    try { return await this.sql.saveVoice(projectId, voice); }
    catch (error) { if (missingRelation(error)) return saved; throw error; }
  }

  async takes(accountId: string, projectId: string) {
    const local = await this.file.takes(accountId, projectId);
    try {
      const remote = await this.sql.takes(projectId);
      const selected = new Set(remote.filter(item => item.adopted).map(item => item.lineId));
      return [...remote, ...local.filter(item => !remote.some(saved =>
        saved.id === item.id || (saved.lineId === item.lineId && saved.checksum === item.checksum)))
        .map(item => selected.has(item.lineId) ? { ...item, adopted: false } : item)];
    } catch (error) { if (missingRelation(error)) return local; throw error; }
  }

  adopt(_accountId: string, projectId: string, input: Omit<DubbingTakeRecord, "id" | "projectId" | "checksum" | "createdAt"> & { speechKey?: string }, wav: Buffer) {
    return this.sql.adopt(projectId, input, wav);
  }

  async selectTake(accountId: string, projectId: string, id: string, lineId: string) {
    const selected = await this.sql.selectTake(projectId, id, lineId);
    if (selected) return selected;
    // A file-only selection predating the archive must become durable before reporting success.
    const legacy = await this.file.readTake(accountId, projectId, id);
    if (!legacy || legacy.record.projectId !== projectId || legacy.record.lineId !== lineId) return null;
    const { episodeId, shotId, characterId, engine, model, voiceId, durationMs, checksum } = legacy.record;
    if (createHash("sha256").update(legacy.wav).digest("hex") !== checksum) {
      throw Object.assign(new Error("历史录音与原始校验值不一致。"), { status: 502, code: "DUBBING_OBJECT_MISMATCH" });
    }
    const same = (await this.sql.takes(projectId, episodeId)).find(take => take.lineId === lineId && take.checksum === checksum);
    if (same) return this.sql.selectTake(projectId, same.id, lineId);
    return this.sql.adopt(projectId, { episodeId, shotId, lineId, characterId, engine, model, voiceId, durationMs, adopted: true }, legacy.wav);
  }

  async touchLease(accountId: string, projectId: string, jobId: string) {
    await this.file.touchLease(accountId, projectId, jobId).catch(() => undefined);
    try { await this.sql.touchLease(projectId, jobId); }
    catch (error) { if (!missingRelation(error)) throw error; }
  }

  reclaim(projectId: string, speechKey: string, input: Omit<DubbingTakeRecord, "id" | "projectId" | "checksum" | "createdAt">) {
    return this.sql.reclaim(projectId, speechKey, input);
  }

  async readTake(accountId: string, projectId: string, id: string) {
    try {
      const remote = await this.sql.readTake(projectId, id);
      if (remote) return remote;
    } catch (error) { if (!missingRelation(error)) throw error; }
    return this.file.readTake(accountId, projectId, id);
  }

  async jobs(accountId: string, projectId: string) {
    try { return await this.sql.jobs(projectId); }
    catch (error) { if (missingRelation(error)) return this.file.jobs(accountId, projectId); throw error; }
  }

  async findJob(accountId: string, projectId: string, key: string) {
    try {
      const remote = await this.sql.findJob(projectId, key);
      if (remote) return remote;
    } catch (error) { if (!missingRelation(error)) throw error; }
    return this.file.findJob(accountId, projectId, key);
  }

  async tryLock(projectId: string) {
    return this.sql.tryLock(projectId);
  }

  async cancelJob(accountId: string, projectId: string, jobId: string) {
    try {
      const saved = await this.sql.cancelJob(projectId, jobId);
      if (saved?.status === "cancelled") await this.file.cancelJob(accountId, projectId, jobId).catch(() => undefined);
      return saved;
    } catch (error) {
      if (missingRelation(error)) return this.file.cancelJob(accountId, projectId, jobId);
      throw error;
    }
  }

  async putJob(accountId: string, projectId: string, job: DubbingJobRecord, reopenCancelled = false) {
    try {
      const saved = await this.sql.putJob(projectId, job, reopenCancelled);
      await this.file.putJob(accountId, projectId, saved, reopenCancelled).catch(() => undefined);
      return saved;
    } catch (error) {
      if (missingRelation(error)) return this.file.putJob(accountId, projectId, job, reopenCancelled);
      throw error;
    }
  }

  exportZip(projectId: string, episodeId?: string) { return this.sql.exportZip(projectId, episodeId); }
}

function crc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
