import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { createPostgresPool, runMigrations } from "@ai-drama/database";
import { MediaS3Client } from "@ai-drama/providers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DubbingDirectorService } from "./dubbing-director.service";
import { DubbingDirectorStore } from "./dubbing-director-store";
import { KokoroSpeech } from "./kokoro-speech";
import { DubbingLibrary } from "./dubbing-library";
import { DubbingArchive, DubbingSqlStore, type DubbingObjects } from "./dubbing-sql";

const url = "postgresql://dubbing_test:disposable-only@127.0.0.1:5432/dubbing_director_disposable";
const rollbackUrl = "postgresql://dubbing_test:disposable-only@127.0.0.1:5432/dubbing_director_rollback";
if (process.env.DATABASE_URL === url || process.env.DATABASE_URL === rollbackUrl || !url.endsWith("/dubbing_director_disposable")) {
  throw new Error("Refusing to use the application database.");
}

const isolated = await (async () => {
  const probe = createPostgresPool({ connectionString: url, connectionTimeoutMs: 1_000, statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 });
  try {
    await probe.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => undefined);
  }
})();
const isolatedIt = isolated ? it : it.skip;

const pool = createPostgresPool({ connectionString: url, connectionTimeoutMs: 5_000, statementTimeoutMs: 15_000, queryTimeoutMs: 15_000 });
const characterId = "11111111-1111-4111-8111-111111111111";
let workspaceId = "";
let projectId = "";
let objects: MediaS3Client;
let server: Server;
const bucket = new Map<string, Buffer>();

function wav() {
  const samples = Buffer.alloc(960);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

beforeAll(async () => {
  if (!isolated) return;
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const migrated = await runMigrations(pool);
  expect(migrated.applied).toContain("20261217000100_dubbing_archive");
  const workspace = await pool.query("INSERT INTO workspace (name) VALUES ('disposable') RETURNING id");
  workspaceId = String((workspace as { rows: Array<{ id: string }> }).rows[0]!.id);
  const project = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'disposable') RETURNING id", [workspaceId]);
  projectId = String((project as { rows: Array<{ id: string }> }).rows[0]!.id);
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ""));
    if (request.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      bucket.set(key, Buffer.concat(chunks));
      response.writeHead(200, { ETag: "\"created\"", "x-amz-checksum-sha256": String(request.headers["x-amz-checksum-sha256"] ?? "") });
      response.end();
      return;
    }
    const body = bucket.get(key);
    if (!body) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": "audio/wav", "content-length": body.length });
    response.end(request.method === "HEAD" ? undefined : body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  objects = new MediaS3Client({ endpoint: `http://127.0.0.1:${port}`, region: "us-east-1", bucket: "dubbing-isolated",
    accessKeyId: "isolated", secretAccessKey: "isolated-secret", forcePathStyle: true });
});

afterAll(async () => {
  if (isolated) {
    objects.destroy();
    await new Promise(resolve => server.close(resolve));
  }
  await pool.end();
});

isolatedIt("stores a Kokoro voice and recording without a provider or generation job", async () => {
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const voice = await store.saveVoice(projectId, {
    characterId, engine: "kokoro", model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005",
    speed: 1, instruction: "", locked: true,
  });
  const audio = wav();
  const take = await store.adopt(projectId, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-1", characterId, engine: "kokoro",
    model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005", adopted: true, durationMs: 20,
  }, audio);
  const again = new DubbingSqlStore(pool, workspaceId, objects);
  expect((await again.voices(projectId))[0]).toMatchObject({ characterId, voiceId: "kokoro:zf_005", locked: true });
  const loaded = await again.readTake(projectId, take.id);
  expect(loaded?.wav.equals(audio)).toBe(true);
  expect(loaded?.record.checksum).toBe(createHash("sha256").update(audio).digest("hex"));
  const asset = await pool.query(
    "SELECT kind, source_kind, review_status, source_generation_job_id, provider_configuration_id, metadata_json FROM asset WHERE id = (SELECT asset_id FROM dubbing_recording WHERE id = $1)",
    [take.id],
  );
  expect((asset as { rows: Array<Record<string, unknown>> }).rows[0]).toMatchObject({
    kind: "AUDIO", source_kind: "DUBBING", review_status: "DRAFT",
    source_generation_job_id: null, provider_configuration_id: null,
  });
  const jobs = await pool.query("SELECT count(*)::int AS count FROM generation_job");
  const providers = await pool.query("SELECT count(*)::int AS count FROM provider_configuration");
  expect(Number((jobs as { rows: Array<{ count: number }> }).rows[0]!.count)).toBe(0);
  expect(Number((providers as { rows: Array<{ count: number }> }).rows[0]!.count)).toBe(0);
  await expect(pool.query("UPDATE asset SET review_status = 'APPROVED', reviewed_by = 'x', reviewed_at = now(), reviewed_content_hash = checksum_sha256, row_version = row_version + 1 WHERE id = (SELECT asset_id FROM dubbing_recording WHERE id = $1)", [take.id])).rejects.toThrow(/asset_approval_kind_check/);
  const stored = await pool.query("SELECT storage_provider, object_key FROM asset WHERE id = (SELECT asset_id FROM dubbing_recording WHERE id = $1)", [take.id]);
  const objectKey = String((stored as { rows: Array<{ object_key: string; storage_provider: string }> }).rows[0]!.object_key);
  expect((stored as { rows: Array<{ storage_provider: string }> }).rows[0]!.storage_provider).toBe("s3");
  expect(objectKey).toBe(`dubbing/${workspaceId}/${projectId}/${take.id}/${take.checksum}.wav`);
  expect(bucket.get(objectKey)?.equals(audio)).toBe(true);
  const otherWorkspace = await pool.query("INSERT INTO workspace (name) VALUES ('other') RETURNING id");
  const otherId = String((otherWorkspace as { rows: Array<{ id: string }> }).rows[0]!.id);
  const foreign = new DubbingSqlStore(pool, otherId, objects);
  await expect(foreign.voices(projectId)).resolves.toEqual([]);
  await expect(foreign.readTake(projectId, take.id)).resolves.toBeNull();
  const replacement = await store.adopt(projectId, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-1", characterId, engine: "kokoro",
    model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005", adopted: true, durationMs: 20,
  }, wav());
  const adopted = await pool.query("SELECT id FROM dubbing_recording WHERE workspace_id = $1 AND project_id = $2 AND line_id = 'line-1' AND adopted", [workspaceId, projectId]);
  expect((adopted as { rows: Array<{ id: string }> }).rows.map(row => row.id)).toEqual([replacement.id]);
  const broken: DubbingObjects = { put: async () => { throw new Error("bucket down"); }, get: async () => { throw new Error("bucket down"); } };
  const before = await pool.query("SELECT count(*)::int AS count FROM dubbing_recording");
  await expect(new DubbingSqlStore(pool, workspaceId, broken).adopt(projectId, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-9", characterId, engine: "kokoro",
    model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005", adopted: false, durationMs: 20,
  }, wav())).rejects.toMatchObject({ code: "DUBBING_OBJECT_FAILED" });
  const after = await pool.query("SELECT count(*)::int AS count FROM dubbing_recording");
  expect((after as { rows: Array<{ count: number }> }).rows[0]!.count).toBe((before as { rows: Array<{ count: number }> }).rows[0]!.count);
  const orphanStore: DubbingObjects = { put: async () => "created", get: async () => [] };
  await expect(new DubbingSqlStore(pool, workspaceId, orphanStore).adopt(projectId, {
    episodeId: "x".repeat(81), shotId: "shot-1", lineId: "line-8", characterId, engine: "kokoro",
    model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005", adopted: false, durationMs: 20, speechKey: randomUUID(),
  }, wav())).rejects.toMatchObject({ code: "DUBBING_ARCHIVE_INCOMPLETE" });
  const orphans = await pool.query("SELECT count(*)::int AS count FROM dubbing_unreferenced_object");
  expect(Number((orphans as { rows: Array<{ count: number }> }).rows[0]!.count)).toBeGreaterThan(0);
  const jobId = randomUUID();
  await store.putJob(projectId, {
    id: jobId, projectId, engine: "kokoro", model: "kokoro-multi-lang-v1_1", idempotencyKey: jobId,
    status: "partial", createdAt: new Date().toISOString(),
    lines: [
      { lineId: "line-1", text: "已采用", voiceId: "kokoro:zf_005", speed: 1, characterId, status: "skipped", takeId: take.id },
      { lineId: "line-2", text: "失败句", voiceId: "kokoro:zf_005", speed: 1, characterId, status: "failed", error: "超时" },
    ],
  });
  const found = await store.findJob(projectId, jobId);
  expect(found?.lines.map(line => line.status)).toEqual(["skipped", "failed"]);
  await expect(store.putJob(projectId, {
    id: randomUUID(), projectId, engine: "kokoro", model: "kokoro-multi-lang-v1_1", idempotencyKey: jobId,
    status: "queued", createdAt: new Date().toISOString(), lines: [],
  })).rejects.toThrow();
  const zip = await store.exportZip(projectId);
  expect(zip.readUInt32LE(0)).toBe(0x04034b50);
  expect(voice.locked).toBe(true);
});

isolatedIt("does not list a recording when the object store rejects the write", async () => {
  const broken: DubbingObjects = { put: async () => { throw new Error("bucket down"); }, get: async () => { throw new Error("bucket down"); } };
  const archive = new DubbingArchive(new DubbingLibrary(null), new DubbingSqlStore(pool, workspaceId, broken));
  const accountId = randomUUID();
  await expect(archive.adopt(accountId, projectId, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-rejected", characterId, engine: "kokoro",
    model: "kokoro-multi-lang-v1_1", voiceId: "kokoro:zf_005", adopted: false, durationMs: 20,
  }, wav())).rejects.toMatchObject({ code: "DUBBING_OBJECT_FAILED" });
  expect(await archive.takes(accountId, projectId)).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ lineId: "line-rejected" }),
  ]));
});

isolatedIt("reclaims an orphaned object, reports a stale lease, and refuses a second runner", async () => {
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const puts = bucket.size;
  const lostKey = randomUUID();
  await expect(store.adopt(projectId, {
    episodeId: "x".repeat(81), shotId: "shot-1", lineId: "line-lost", characterId, engine: "bailian",
    model: "qwen-audio-3.1-tts-plus", voiceId: "longanlingxin_v3.1", adopted: false, durationMs: 20, speechKey: lostKey,
  }, wav())).rejects.toMatchObject({ code: "DUBBING_ARCHIVE_INCOMPLETE" });
  expect(bucket.size).toBe(puts + 1);
  const reclaimed = await store.reclaim(projectId, lostKey, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-lost", characterId, engine: "bailian",
    model: "qwen-audio-3.1-tts-plus", voiceId: "longanlingxin_v3.1", adopted: false, durationMs: 20,
  });
  expect(reclaimed?.lineId).toBe("line-lost");
  expect(bucket.size).toBe(puts + 1);
  const again = await store.reclaim(projectId, lostKey, {
    episodeId: "episode-1", shotId: "shot-1", lineId: "line-lost", characterId, engine: "bailian",
    model: "qwen-audio-3.1-tts-plus", voiceId: "longanlingxin_v3.1", adopted: false, durationMs: 20,
  });
  expect(again?.id).toBe(reclaimed?.id);
  const jobId = randomUUID();
  await store.putJob(projectId, {
    id: jobId, projectId, engine: "kokoro", model: "kokoro-multi-lang-v1_1", idempotencyKey: jobId,
    status: "running", createdAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    lines: [{ lineId: "line-lost", text: "未完成", voiceId: "kokoro:zf_005", speed: 1, characterId, status: "pending" }],
  });
  expect((await store.findJob(projectId, jobId))?.detached).toBe(true);
  await store.touchLease(projectId, jobId);
  expect((await store.findJob(projectId, jobId))?.detached).toBe(false);
  const held = await store.tryLock(jobId);
  expect(held).toEqual(expect.any(Function));
  await expect(store.tryLock(jobId)).resolves.toBeNull();
  await held!();
  await pool.query(
    `UPDATE dubbing_task_line SET billing = 'unarchived', status = 'failed', error = '未归档'
      WHERE task_id = $1`, [jobId]);
  await expect(pool.query(`UPDATE dubbing_task_line SET billing = 'open' WHERE task_id = $1`, [jobId])).rejects.toThrow(/billing/);
  await expect(pool.query(
    `INSERT INTO asset (workspace_id, project_id, kind, storage_provider, object_key, mime_type, byte_size, checksum_sha256, source_kind)
     VALUES ($1,$2,'IMAGE','s3',$3,'image/png',1,$4,'DUBBING')`,
    [workspaceId, projectId, `dubbing/${workspaceId}/${projectId}/${randomUUID()}/${"ab".repeat(32)}.png`, "ab".repeat(32)],
  )).rejects.toThrow(/asset_source_kind_check/);
});

isolatedIt("keeps cancellation sticky across late SQL progress, heartbeat and completion writes", async () => {
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const id = randomUUID();
  const running = await store.putJob(projectId, {
    id, projectId, engine: "bailian", model: "cloud", idempotencyKey: id,
    status: "running", createdAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 20_000).toISOString(),
    lines: [{ lineId: "inflight", text: "台词", voiceId: "cloud", characterId, speed: 1, status: "pending" }],
  });
  const cancel = new DubbingSqlStore(pool, workspaceId, objects);
  expect(await cancel.cancelJob(projectId, id)).toMatchObject({ status: "cancelled" });
  running.lines[0]!.status = "done";
  expect(await store.putJob(projectId, running)).toMatchObject({ status: "cancelled" });
  await store.touchLease(projectId, id);
  expect(await store.putJob(projectId, { ...running, status: "done" })).toMatchObject({ status: "cancelled" });
  const saved = await store.findJob(projectId, id);
  expect(saved).toMatchObject({ status: "cancelled", lines: [{ status: "done" }] });
  expect(saved?.leaseExpiresAt).toBeUndefined();
  expect(await store.putJob(projectId, running, true)).toMatchObject({ status: "running" });
  expect(await store.putJob(projectId, { ...running, status: "done" })).toMatchObject({ status: "done" });
  expect(await cancel.cancelJob(projectId, id)).toMatchObject({ status: "done" });
});

function directorWithStore(records: DubbingSqlStore) {
  return new DubbingDirectorService({
    store: new DubbingDirectorStore(null), kokoro: new KokoroSpeech(), records,
    bailian: async () => ({ ready: true, keyConfigured: true, reason: null, maxCallsPerDay: 100, revision: 1 }),
    textBinding: async () => null,
  });
}

isolatedIt("round-trips complete 160-character unplanned cue keys through batch, recording and adoption", async () => {
  const created = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'long-cue') RETURNING id", [workspaceId]);
  const project = String((created as { rows: Array<{ id: string }> }).rows[0]!.id);
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const api = directorWithStore(store);
  const shotId = randomUUID();
  const episodeId = randomUUID();
  const idempotencyKey = randomUUID();
  const lines = ["台".repeat(160), '字' + '"'.repeat(159)].map((text, i) => ({
    lineId: JSON.stringify([shotId, "unassigned:" + shotId + ":" + i, text]),
    text, shotId, episodeId, characterId, voiceId: "longanlingxin_v3.1", speed: 1,
  }));
  expect(lines.map(item => item.lineId.length)).toEqual([255, 414]);
  const send = vi.fn(async () => ({ status: 200, body: wav() }));
  const body = { idempotencyKey, confirmed: true, lines };
  const rejected = await api.createJob("actor", project, { ...body, lines: [{ ...lines[0], lineId: "x".repeat(513) }] }, undefined, send);
  expect(rejected.status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  expect((await store.findJob(project, idempotencyKey))).toBeNull();
  expect(await api.createJob("actor", project, body, undefined, send)).toMatchObject({ body: { status: "done" } });
  const recovered = await store.findJob(project, idempotencyKey);
  expect(recovered?.lines.map(line => line.lineId)).toEqual(lines.map(line => line.lineId));
  for (const { lineId, takeId } of recovered!.lines) {
    expect(await api.adoptTake("actor", project, { lineId, takeId })).toMatchObject({ status: 200, body: { lineId, adopted: true } });
  }
  expect((await store.takes(project, episodeId)).filter(row => row.adopted)).toHaveLength(2);
  expect(send).toHaveBeenCalledTimes(2);
});

isolatedIt("restores the frozen Bailian direction from SQL before resubmitting an unsent line", async () => {
  const created = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'frozen-instruction') RETURNING id", [workspaceId]);
  const project = String((created as { rows: Array<{ id: string }> }).rows[0]!.id);
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const id = randomUUID();
  const instruction = "语气放轻，停半拍。";
  const attempts: unknown[] = [];
  const send = async (body: unknown) => {
    attempts.push(body);
    return attempts.length === 1 ? { status: 429, body: {} } : { status: 200, body: wav() };
  };
  const task = await directorWithStore(store).createJob("actor", project, {
    idempotencyKey: id, confirmed: true,
    lines: [{ lineId: "freeze", text: "等一下", characterId, voiceId: "longanlingxin_v3.1", speed: 0.95, instruction }],
  }, undefined, send);
  expect(task).toMatchObject({ body: { status: "partial" } });
  await expect(pool.query("UPDATE dubbing_task_line SET instruction = '新指导' WHERE task_id = $1", [id]))
    .rejects.toThrow(/input is frozen/);
  const reopened = new DubbingSqlStore(pool, workspaceId, objects);
  expect((await reopened.findJob(project, id))?.lines[0]?.instruction).toBe(instruction);
  const resumed = await directorWithStore(reopened).resumeJob("actor", project, id, undefined, send, true);
  expect(resumed).toMatchObject({ body: { status: "done" } });
  expect(attempts).toMatchObject([{ instruction, speed: 0.95 }, { instruction, speed: 0.95 }]);
});

isolatedIt("retries a confirmed refusal with a fresh persisted key and never retries an ambiguous submission", async () => {
  const created = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'retry') RETURNING id", [workspaceId]);
  const project = String((created as { rows: Array<{ id: string }> }).rows[0]!.id);
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const api = directorWithStore(store);
  const id = randomUUID();
  const keys: Array<string | undefined> = [];
  const send = vi.fn(async (_body: unknown, _signal?: AbortSignal, key?: string) => {
    keys.push(key);
    const code = keys.length === 1 ? "BAILIAN_SPEECH_REJECTED" : "BAILIAN_SPEECH_UNKNOWN";
    return { status: 503, body: { error: { code, message: "模拟服务响应" } } };
  });
  await api.createJob("actor", project, {
    idempotencyKey: id, confirmed: true,
    lines: [{ lineId: "retry", text: "再次确认", characterId, voiceId: "longanlingxin_v3.1", speed: 1 }],
  }, undefined, send);
  const retryKey = (await store.findJob(project, id))!.lines[0]!.speechKey;
  expect(keys[0]).toBeTruthy();
  expect(retryKey).not.toBe(keys[0]);
  expect((await api.resumeJob("actor", project, id, undefined, send)).status).toBe(409);
  await api.resumeJob("actor", project, id, undefined, send, true);
  await api.resumeJob("actor", project, id, undefined, send, true);
  expect(keys).toEqual([expect.any(String), retryKey]);
  expect((await store.findJob(project, id))!.lines[0]!.speechKey).toBe(retryKey);
});

isolatedIt("recovers paid audio after losing the connection immediately after PUT", async () => {
  const speechKey = randomUUID();
  const input = { episodeId: "e", shotId: "s", lineId: "connection", characterId, engine: "bailian" as const,
    model: "cloud", voiceId: "longanlingxin_v3.1", adopted: false, durationMs: 20, speechKey };
  let offline = false;
  const put = vi.fn(async (args: Parameters<DubbingObjects["put"]>[0]) => {
    const result = await objects.put(args);
    offline = true;
    return result;
  });
  const store = new DubbingSqlStore({ connect: async () => {
    if (offline) throw new Error("database offline");
    return pool.connect();
  } }, workspaceId, { put, get: key => objects.get(key) });
  await expect(store.adopt(projectId, input, wav())).rejects.toMatchObject({ code: "DUBBING_ARCHIVE_INCOMPLETE" });
  const recovered = await new DubbingSqlStore(pool, workspaceId, objects).reclaim(projectId, speechKey, input);
  expect(recovered?.lineId).toBe("connection");
  expect(put).toHaveBeenCalledOnce();
});

isolatedIt("recovers an orphaned paid batch through the real SQL line trigger without sending or writing twice", async () => {
  const created = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'paid-recovery') RETURNING id", [workspaceId]);
  const project = String((created as { rows: Array<{ id: string }> }).rows[0]!.id);
  const store = new DubbingSqlStore(pool, workspaceId, objects);
  const adopt = store.adopt.bind(store);
  // Reject this INSERT after PUT. Recovery must use the original valid episodeId.
  vi.spyOn(store, "adopt").mockImplementationOnce((id, input, bytes) => adopt(id, { ...input, episodeId: "x".repeat(81) }, bytes));
  const send = vi.fn(async () => ({ status: 200, body: wav() }));
  const id = randomUUID();
  const before = bucket.size;
  const task = await directorWithStore(store).createJob("actor", project, {
    idempotencyKey: id, confirmed: true,
    lines: [{ lineId: "paid-recovery", text: "付费句子", characterId, voiceId: "longanlingxin_v3.1", speed: 1 }],
  }, undefined, send);
  expect(task).toMatchObject({ body: { status: "partial", lines: [{ status: "failed", billing: "submitted" }] } });
  expect(bucket.size).toBe(before + 1);
  const key = (await store.findJob(project, id))?.lines[0]?.speechKey;
  expect(key).toBeTruthy();
  const resumed = await directorWithStore(store).resumeJob("actor", project, id, undefined, send);
  expect(resumed).toMatchObject({ status: 200, body: { status: "done" } });
  const persisted = await store.findJob(project, id);
  expect(persisted).toMatchObject({ status: "done", lines: [{ status: "done", speechKey: key, takeId: expect.any(String) }] });
  expect((await store.readTake(project, persisted!.lines[0]!.takeId!))?.wav).toEqual(wav());
  expect((await pool.query("SELECT * FROM dubbing_unreferenced_object WHERE speech_key = $1", [key])).rows).toHaveLength(0);
  expect(send).toHaveBeenCalledOnce();
  expect(bucket.size).toBe(before + 1);
});

isolatedIt("drops only the dubbing tables on the second disposable database", async () => {
  const other = createPostgresPool({ connectionString: rollbackUrl, connectionTimeoutMs: 5_000, statementTimeoutMs: 30_000, queryTimeoutMs: 30_000 });
  try {
    await other.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await runMigrations(other);
    const workspace = await other.query("INSERT INTO workspace (name) VALUES ('rollback') RETURNING id");
    const workspaceId = String((workspace as { rows: Array<{ id: string }> }).rows[0]!.id);
    const project = await other.query("INSERT INTO project (workspace_id, title) VALUES ($1, 'rollback') RETURNING id", [workspaceId]);
    const projectId = String((project as { rows: Array<{ id: string }> }).rows[0]!.id);
    await other.query(
      `INSERT INTO asset (workspace_id, project_id, kind, storage_provider, object_key, mime_type, byte_size, checksum_sha256, source_kind)
       VALUES ($1,$2,'AUDIO','dubbing-object-store','kept.wav','audio/wav',44,$3,'UPLOAD')`,
      [workspaceId, projectId, "ab".repeat(32)],
    );
    const rollback = await readFile(new URL("../../../../packages/database/prisma/migrations/20261217000100_dubbing_archive/rollback.sql", import.meta.url), "utf8");
    await other.query(rollback);
    const tables = await other.query("SELECT to_regclass('public.dubbing_recording') AS recording, to_regclass('public.asset') AS asset");
    expect((tables as { rows: Array<{ recording: string | null; asset: string }> }).rows[0]).toMatchObject({ recording: null, asset: "asset" });
    const kept = await other.query("SELECT count(*)::int AS count FROM asset");
    expect(Number((kept as { rows: Array<{ count: number }> }).rows[0]!.count)).toBe(1);
  } finally {
    await other.end();
  }
});
