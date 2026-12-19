/** Real production-size pool, real PostgreSQL and decoded local files; dedicated verified-empty loopback DB only. */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { filmProductionStartSchema, type FilmArtifactDraft, type FilmMediaObject, type FilmShot } from "@ai-drama/contracts";
import { createPostgresPool, PostgresFilmProductionStore, runMigrations, runWithStoreCreatorAccess, withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import { filmAdoptArtifact, filmHash, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import type { FilmObjectStore } from "@ai-drama/providers";
import { filmAcceptanceTarget, verifyEmptyFilmAcceptanceDatabase } from "../../../../packages/database/src/film-production-acceptance-guard";
import { PostgresFilmMediaStore, type FilmMediaUploadRecord } from "./film-media-store";
import { verifyFrameBoard } from "../../test/frame-board-postgres.fixture";
import { CastingService } from "./casting.service";
import { FilmMediaService } from "./film-media.service";
import { FilmProductionService } from "./film-production.service";

const target = filmAcceptanceTarget(process.env);
const pool = createPostgresPool({ connectionString: target.url, connectionTimeoutMs: 2000, statementTimeoutMs: 10000, queryTimeoutMs: 15000 });
let fault: { id: string; mode: "rollback" | "unknown" } | null = null;
let borrowed = 0, peakBorrowed = 0, root: string, video: Buffer;
/** Wrap acknowledgements, not SQL semantics or pool size; all actual statements use PostgreSQL connections. */
const database: DatabasePool = { async connect() {
  const client = await pool.connect(); borrowed++; peakBorrowed = Math.max(peakBorrowed, borrowed);
  let publishing: string | null = null, released = false;
  return new Proxy(client, { get(object, property) {
    if (property === "query") return async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("UPDATE film_media_upload SET") && typeof values?.[2] === "string") {
        const next = JSON.parse(values[2]) as FilmMediaUploadRecord;
        if (next.state === "READY" && next.uploadPath) publishing = next.id;
      }
      if (sql === "COMMIT" && fault?.id === publishing) {
        const mode = fault.mode; fault = null;
        if (mode === "unknown") await object.query(sql, values);
        throw new Error(mode === "unknown" ? "COMMIT acknowledgement lost" : "COMMIT not sent");
      }
      return object.query(sql, values);
    };
    if (property === "release") return () => { if (!released) { released = true; borrowed--; object.release(); } };
    const value = Reflect.get(object, property, object); return typeof value === "function" ? value.bind(object) : value;
  } });
} };
async function q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<{ rows: T[] }> {
  return await pool.query(sql, values) as { rows: T[] };
}
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "verified offline source" }] };

async function fixture(unitCount: number, autoPostprocess = false) {
  let time = Date.parse("2026-12-07T00:00:00.000Z");
  const workDir = await mkdtemp(join(root, "work-"));
  const workspaceId = (await q<{ id: string }>("INSERT INTO workspace(name) VALUES($1) RETURNING id", [randomUUID()])).rows[0]!.id;
  const project = (await q<{ id: string; owner_account_id: string }>("INSERT INTO project(workspace_id,title) VALUES($1,'upload concurrency fixture') RETURNING id,owner_account_id", [workspaceId])).rows[0]!;
  const run = newFilmRun({ workspaceId, projectId: project.id, ownerAccountId: project.owner_account_id, actorId: "offline-owner", now: new Date(time).toISOString(),
    input: filmProductionStartSchema.parse({ idea: "真实数据库上传回归", policy: { autoPostprocess } }) });
  const shots: FilmShot[] = Array.from({ length: unitCount }, (_, i) => ({ shotId: `shot${i + 1}`, sceneId: "scene1", episodeNo: 1, shotNo: i + 1,
    title: "离线镜头", purpose: "fixture", durationMs: 1000, imagePrompt: "fixture", action: "静止", camera: "固定", environment: "室内", characterIds: [], dialogue: [] }));
  const entries = shots.map(shot => ({ shot, shotRevisionId: randomUUID(), frameArtifactId: randomUUID(), frameSha256: "a".repeat(64),
    promptArtifactId: randomUUID(), promptContentHash: "b".repeat(64), imageFile: `frames/${shot.shotId}.png`, promptFile: `prompts/${shot.shotId}.txt` }));
  const body = { schema: "ads.external-video-package.v1", packageId: randomUUID(), runId: run.id, projectId: project.id, runGeneration: run.generation,
    createdAt: new Date(time).toISOString(), aspectRatio: "9:16", audioPolicy: "preserve-original", dependencies: [], shots: entries,
    units: entries.map((entry, i) => ({ unitId: `unit${i + 1}`, durationMs: 1000,
      shots: [{ shotId: entry.shot.shotId, shotRevisionId: entry.shotRevisionId, startMs: 0, endMs: 1000 }] })) };
  const pack = filmMakeArtifact(run, "cinedance", { key: "video_package:scene1", kind: "video_package", content: { ...body, manifestHash: filmHash(body) }, validation }, new Date(time).toISOString());
  run.artifacts.push(pack); filmAdoptArtifact(run, pack.id, null, "policy_accepted"); run.state = "WAITING_EXTERNAL_VIDEO"; run.currentStage = null;
  const runStore = new PostgresFilmProductionStore(database, () => new Date(time).toISOString()); await runStore.create(run, randomUUID());
  const scheduled = vi.fn((_work: () => Promise<void>) => undefined);
  const core = new FilmProductionService({ workspaceId, store: runStore, enabled: true, schedule: scheduled, clock: () => new Date(time),
    executor: { ready: async () => ({ ready: true, blockers: [] }), plan: async () => { throw new Error("No model planning"); }, execute: async () => { throw new Error("No provider calls"); } } });
  const uploads = new PostgresFilmMediaStore(database), values = new Map<string, Buffer>();
  const objects: FilmObjectStore = {
    put: vi.fn(async input => { if (values.has(input.key)) return "exists"; values.set(input.key, Buffer.from(input.bytes)); return "created"; }),
    putFile: vi.fn(async input => { if (values.has(input.key)) return "exists"; values.set(input.key, await readFile(input.path)); return "created"; }),
    async get(key) { const bytes = values.get(key); if (!bytes) throw new Error("missing object"); return Readable.from([bytes]); },
  };
  const media = new FilmMediaService({ workspaceId, core, store: uploads, objects, workDir, clock: () => new Date(time) });
  const scope = { workspaceId, projectId: project.id, runId: run.id };
  const create = async (unitNo = 1) => (await media.createUpload(project.id, run.id, { expectedVersion: run.rowVersion, packageArtifactId: pack.id,
    manifestHash: pack.content.manifestHash, unitId: `unit${unitNo}`, fileName: "fixture.mp4", contentType: "video/mp4", byteSize: video.length }, randomUUID())).upload;
  const put = (id: string) => media.putUpload(project.id, run.id, id, Readable.from([video]), { contentType: "video/mp4" });
  const complete = (id: string) => media.completeUpload(project.id, run.id, id, "same-completion-key");
  return { scope, run, pack, body, uploads, core, media, objects, values, create, put, complete, scheduled,
    advance(ms: number) { time += ms; }, record: (id: string) => uploads.get(scope, id) };
}

beforeAll(async () => {
  await verifyEmptyFilmAcceptanceDatabase({ query: sql => q(sql) }, target.name);
  await runMigrations(pool);
  await q("CREATE TABLE film_transaction_probe(id text PRIMARY KEY)");
  root = await mkdtemp(join(tmpdir(), "film-pg-uploads-")); const path = join(root, "video.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:size=90x160:rate=25", "-t", "1",
    "-an", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", path]); video = await readFile(path);
});
afterEach(() => { fault = null; vi.restoreAllMocks(); });
afterAll(async () => { await pool.end(); if (root) await rm(root, { recursive: true, force: true }); });

describe("film upload publication with the real four-connection pool", () => {
  it.each([true, false])("atomically rechecks readiness after another tab saves a candidate between publication and notification, autoPostprocess=%s", async autoPostprocess => {
    const h = await fixture(1, autoPostprocess), upload = await h.create(), change = h.uploads.change.bind(h.uploads);
    let savedVersion = 0;
    vi.spyOn(h.uploads, "change").mockImplementation(async (scope, id, mutate, options) => {
      const result = await change(scope, id, mutate, options);
      if (result.state === "READY" && result.uploadPath === null && !savedVersion) {
        const published = (await h.core.get(h.scope.projectId, h.run.id)).run;
        expect(published.state).toBe("WAITING_EXTERNAL_VIDEO");
        const saved = (await h.core.reviseArtifact(h.scope.projectId, h.run.id, h.pack.id, { expectedVersion: published.rowVersion,
          content: { ...h.pack.content, fixtureDraft: "saved in another tab" } })).run;
        savedVersion = saved.rowVersion;
      }
      return result;
    });
    await h.put(upload.id); const completed = await h.complete(upload.id);
    expect(savedVersion).toBeGreaterThan(0); expect(completed.run.rowVersion).toBeGreaterThan(savedVersion);
    expect(completed.run).toMatchObject({ currentStage: "postprocess", state: autoPostprocess ? "POSTPROCESSING" : "PAUSED" });
    expect(completed.run.artifacts.find(a => a.content.fixtureDraft === "saved in another tab")).toMatchObject({ current: false, adoption: null });
    expect(completed.run.artifacts.filter(a => a.kind === "external_video" && a.current)).toHaveLength(1);
    const replay = await h.complete(upload.id);
    expect(replay.run.state).toBe(completed.run.state); expect(replay.run.calls).toEqual([]); expect(replay.run.callsUsed).toBe(0);
    expect(h.scheduled).toHaveBeenCalledTimes(autoPostprocess ? 1 : 0); expect(h.objects.putFile).toHaveBeenCalledTimes(1);
    expect(await h.record(upload.id)).toMatchObject({ state: "READY", uploadPath: null, videoArtifactId: completed.upload.videoArtifactId });
    await expect(h.core.notifyUploads(h.scope.projectId, h.run.id, { expectedVersion: savedVersion, expectedGeneration: h.run.generation }))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });
  it("completes four simultaneous uploads without nested acquisitions or starving an unrelated query", async () => {
    const h = await fixture(4), uploads = await Promise.all([1, 2, 3, 4].map(h.create)); await Promise.all(uploads.map(u => h.put(u.id)));
    const allStored = gate(), release = gate(); let count = 0;
    vi.mocked(h.objects.putFile).mockImplementation(async input => {
      h.values.set(input.key, await readFile(input.path)); if (++count === 4) allStored.release(); await release.promise; return "created";
    });
    peakBorrowed = 0;
    const completions = uploads.map(u => h.complete(u.id)), settled = Promise.allSettled(completions);
    try {
      await Promise.race([allStored.promise, settled.then(() => { throw new Error("not all uploads reached the storage gate"); })]);
      expect(count).toBe(4); release.release();
      const unrelated = q<{ value: number }>("SELECT 42 AS value");
      const results = await settled;
      expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
      expect((await unrelated).rows[0]?.value).toBe(42); expect(pool.totalCount).toBe(4); expect(peakBorrowed).toBe(4);
      const current = (await h.core.get(h.scope.projectId, h.run.id)).run;
      expect(current.state).toBe("PAUSED"); expect(current.artifacts.filter(a => a.kind === "external_video" && a.current)).toHaveLength(4);
      const journals = await Promise.all(uploads.map(u => h.record(u.id)));
      expect(journals.every(u => u?.state === "READY" && u.uploadPath === null)).toBe(true); expect(h.values.size).toBe(4);
    } finally { release.release(); await settled; }
  });
  it("rejects an old attempt before publication after a different worker completed it and a newer video was adopted", async () => {
    const h = await fixture(2), u = await h.create(), entered = gate(), release = gate(); await h.put(u.id);
    const path = (await h.record(u.id))!.uploadPath!; let objectKey = "";
    vi.mocked(h.objects.putFile).mockImplementationOnce(async input => {
      objectKey = input.key; h.values.set(input.key, await readFile(input.path)); entered.release(); await release.promise; return "created";
    });
    const result = h.complete(u.id).then(value => ({ value }), error => ({ error }));
    try {
      await Promise.race([entered.promise, result.then(() => { throw new Error("missing object gate"); })]); h.advance(13 * 60000);
      const probe = (await h.record(u.id))!.probe!;
      const object: FilmMediaObject = { objectKey, checksumSha256: probe.checksumSha256, byteSize: probe.byteSize, mimeType: "video/mp4",
        width: probe.width, height: probe.height, durationMs: probe.durationMs };
      const original: FilmArtifactDraft = { key: "external_video:unit1", kind: "external_video", content: { unitId: "unit1", uploadId: u.id, object, probe, shots: h.body.units[0]!.shots },
        dependencies: [{ artifactId: h.pack.id, contentHash: h.pack.contentHash }], scope: { episodeNos: [1], sceneIds: [], shotIds: ["shot1"] }, validation };
      // Commit process B's recovery through the actual shared transaction, without A's process-local active-path registry.
      await h.uploads.change(h.scope, u.id, async value => {
        const latest = (await h.core.get(h.scope.projectId, h.run.id)).run;
        const adopted = await h.core.appendExternalArtifacts(h.scope.projectId, h.run.id, { expectedVersion: latest.rowVersion, expectedGeneration: latest.generation, artifacts: [original] });
        value.state = "READY"; value.videoArtifactId = adopted.artifacts.find(a => a.content.uploadId === u.id)!.id; value.uploadPath = null; value.leaseUntil = null;
      }, { publishRun: true });
      await rm(dirname(path), { recursive: true, force: true });
      const replacementId = randomUUID(), replacementKey = objectKey.replace(u.id, replacementId); h.values.set(replacementKey, video);
      const latest = (await h.core.get(h.scope.projectId, h.run.id)).run;
      const current = await h.core.appendExternalArtifacts(h.scope.projectId, h.run.id, { expectedVersion: latest.rowVersion, expectedGeneration: latest.generation,
        artifacts: [{ ...original, content: { ...original.content, uploadId: replacementId, object: { ...object, objectKey: replacementKey } } }] });
      const savedUpload = await h.record(u.id), append = vi.spyOn(h.core, "appendExternalArtifacts"); release.release();
      expect(await result).toMatchObject({ error: { code: "FILM_UPLOAD_BUSY" } }); expect(append).not.toHaveBeenCalled();
      expect((await h.core.get(h.scope.projectId, h.run.id)).run).toEqual(current); expect(await h.record(u.id)).toEqual(savedUpload);
      expect(current.artifacts.find(a => a.key === original.key && a.current)?.content.uploadId).toBe(replacementId);
    } finally { release.release(); await result; }
  });
  it.each(["rollback", "unknown"] as const)("retains recovery bytes when the joint publication COMMIT has a %s outcome", async mode => {
    const h = await fixture(1), u = await h.create(); await h.put(u.id); const path = (await h.record(u.id))!.uploadPath!;
    fault = { id: u.id, mode }; await expect(h.complete(u.id)).rejects.toThrow(); expect(fault).toBeNull(); expect(await readFile(path)).toEqual(video);
    const current = (await h.core.get(h.scope.projectId, h.run.id)).run, journal = (await h.record(u.id))!;
    expect(current.artifacts.filter(a => a.kind === "external_video")).toHaveLength(mode === "rollback" ? 0 : 1);
    expect(journal.state).toBe(mode === "rollback" ? "FAILED" : "READY"); expect(journal.uploadPath).toBe(path);
    expect((await h.complete(u.id)).upload.state).toBe("READY"); await h.media.maintain();
    expect((await h.record(u.id))!.uploadPath).toBeNull(); await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await h.core.get(h.scope.projectId, h.run.id)).run.artifacts.filter(a => a.kind === "external_video")).toHaveLength(1);
    expect(h.values.size).toBe(1);
  });
  it("rolls back caught nested failures, rejects a different pool and never reuses a released transaction context", async () => {
    const id = randomUUID();
    await expect(withFilmTransaction(database, async client => {
      await client.query("INSERT INTO film_transaction_probe(id) VALUES($1)", [id]);
      await withFilmTransaction(database, async () => { throw new Error("nested failure"); }).catch(() => undefined);
    })).rejects.toThrow("nested failure");
    expect((await q("SELECT id FROM film_transaction_probe WHERE id=$1", [id])).rows).toHaveLength(0);
    const foreign = { connect: vi.fn(async () => { throw new Error("must not acquire"); }) };
    await expect(withFilmTransaction(database, async () => {
      await withFilmTransaction(foreign, async () => undefined).catch(() => undefined);
    })).rejects.toMatchObject({ code: "FILM_TRANSACTION_POOL_MISMATCH" }); expect(foreign.connect).not.toHaveBeenCalled();
    const release = gate(), query = vi.fn(); let late!: Promise<unknown>;
    await withFilmTransaction(database, async () => { late = release.promise.then(() => withFilmTransaction(database, async () => { query(); })); });
    release.release(); await expect(late).rejects.toMatchObject({ code: "FILM_TRANSACTION_CLOSED" }); expect(query).not.toHaveBeenCalled();
  });
});

it("keeps private photos, proof files, roles and historic authorizations isolated on PostgreSQL", async () => {
  const workspaceId = (await q<{ id: string }>("INSERT INTO workspace(name) VALUES($1) RETURNING id", [randomUUID()])).rows[0]!.id;
  const account = randomUUID(), other = randomUUID(), reviewer = randomUUID(), project = randomUUID(), another = randomUUID();
  const run = randomUUID(), character = "C1";
  await q(`INSERT INTO creator_account(id,workspace_id,username,password_hash,status)
    VALUES ($1,$3,'one','fixture','ACTIVE'),($2,$3,'two','fixture','ACTIVE')`, [account, other, workspaceId]);
  await q(`INSERT INTO project(id,workspace_id,owner_account_id,title)
    VALUES ($1,$3,$4,'casting fixture'),($2,$3,$4,'second work')`, [project, another, workspaceId, account]);
  await q(`INSERT INTO auto_creation_run(id,workspace_id,project_id,actor_id,idempotency_key,input_hash,input_json,
    provider_key,model,state,call_cap,created_at,updated_at)
    VALUES($1,$2,$3,'fixture','fixture',repeat('a',64),'{}','deepseek','fixture','completed',10,now(),now())`,
  [run, workspaceId, project]);
  await q(`INSERT INTO auto_creation_stage(run_id,workspace_id,stage_key,ordinal,state,output_json,output_hash,updated_at)
    VALUES($1,$2,'bible',0,'completed',$3,repeat('b',64),now())`, [run, workspaceId,
    JSON.stringify({ characters: [{ id: "C1", presence: "on_screen" }, { id: "C2", presence: "mentioned" }] })]);
  const service = new CastingService(database, workspaceId);
  const user = <T>(id: string, callback: () => T) =>
    runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: id, actorId: "creator:" + id }, callback);
  const denied = { code: "CASTING_NOT_AUTHORIZED" }, missing = { code: "NOT_FOUND" };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=", "base64");
  const anotherPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZioAAAAASUVORK5CYII=", "base64");
  await expect(service.list(project)).rejects.toMatchObject(denied);
  await user(account, async () => {
    const { id: main } = await service.upload("photo", "image/png", png);
    const { id: angle } = await service.upload("photo", "image/png", anotherPng);
    const { id: proof } = await service.upload("proof", "image/png", png);
    expect(main).not.toBe(proof);
    expect(await service.upload("photo", "image/png", png)).toEqual({ id: main });
    expect((await service.file(main)).bytes).toEqual(png);
    await user(other, async () => {
      await expect(service.list(project)).rejects.toMatchObject(missing);
      await expect(service.file(main)).rejects.toMatchObject(missing);
      await expect(service.file(proof)).rejects.toMatchObject(missing);
    });
    const terms = { portraitProofId: proof, photoProofId: proof, explicitConsent: true, uses: ["image"], expiresOn: "2099-01-01" };
    await expect(service.submit(project, { ...terms, name: "A", photoIds: [proof] })).rejects.toMatchObject(missing);
    const { grantId, actorId } = await service.submit(project, { ...terms, name: "A", photoIds: [main, angle] });
    const bind = { grantId, writingRunId: run, characterId: character, expectedGrantId: null };
    await expect(service.bind(project, bind)).rejects.toMatchObject(denied);
    const review = (await service.reviews()).items[0];
    expect(review).toMatchObject({ id: grantId, status: "pending", actor: { id: actorId, name: "A", photoIds: [main, angle] } });
    expect((await service.reviewFile(grantId, proof)).bytes).toEqual(png);
    const orphan = await service.upload("proof", "image/png", anotherPng);
    await expect(service.reviewFile(grantId, orphan.id)).rejects.toMatchObject(missing);
    const accept = { decision: "approved", reason: "offline test" };
    await service.review(grantId, accept, reviewer);
    await expect(service.review(grantId, accept, reviewer)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(service.bind(project, { ...bind, characterId: "C2" })).rejects.toMatchObject(missing);
    await expect(service.bind(another, bind)).rejects.toMatchObject(missing);
    const concurrent = await Promise.allSettled([service.bind(project, bind), service.bind(project, bind)]);
    expect(concurrent.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    const resolve = () => service.resolve(project, account, [character], "image", run);
    expect(await resolve()).toEqual([{ grantId, actorId, characterId: character,
      photos: [{ bytes: png, mimeType: "image/png" }, { bytes: anotherPng, mimeType: "image/png" }] }]);
    expect((await service.resolve(project, account, [character], "image", run, true))[0]?.photos)
      .toEqual([{ bytes: png, mimeType: "image/png" }]);
    expect(await service.resolve(project, account, [character], "image", randomUUID())).toEqual([]);
    await expect(service.assertUnbound(project, account)).rejects.toMatchObject({ code: "CASTING_MAPPING_REQUIRED" });
    await expect(service.assertProjectUsage(project, account, "video")).rejects.toMatchObject(denied);
    await expect(service.checkGrants(another, account, [grantId], "image")).rejects.toMatchObject(denied);
    await expect(service.checkGrants(project, account, [grantId], "commercial")).rejects.toMatchObject(denied);
    const next = await service.submit(another, { ...terms, actorId, uses: ["image", "video"] });
    await service.review(next.grantId, accept, reviewer);
    await service.checkGrants(another, account, [next.grantId], "video");
    await q("UPDATE casting_grant SET expires_on='2020-01-01' WHERE id=$1", [next.grantId]);
    expect((await service.list(another)).grants[0]?.status).toBe("expired");
    await expect(service.checkGrants(another, account, [next.grantId], "video")).rejects.toMatchObject(denied);
    await q("UPDATE auto_creation_stage SET output_hash=repeat('f',64) WHERE run_id=$1", [run]);
    await expect(resolve()).rejects.toMatchObject(denied);
    await q("UPDATE auto_creation_stage SET output_hash=repeat('b',64) WHERE run_id=$1", [run]);
    await service.revoke(project, { grantId });
    await expect(resolve()).rejects.toMatchObject(denied);
    await service.bind(project, { ...bind, grantId: null, expectedGrantId: grantId });
    expect(await resolve()).toEqual([]);
    await service.assertUnbound(project, account);
    await service.assertProjectUsage(project, account, "video");
    const updated = await service.submit(project, { ...terms, actorId, uses: ["image", "video", "commercial"] });
    await service.review(updated.grantId, accept, reviewer);
    await service.bind(project, { ...bind, grantId: updated.grantId });
    await service.assertProjectUsage(project, account, "video");
    await service.assertProjectUsage(project, account, "commercial");
    await expect(service.assertProjectUsage(project, null, "video")).rejects.toMatchObject(denied);
    await service.review(updated.grantId, { decision: "revoked", reason: "Withdrawn" }, reviewer);
    await expect(service.assertProjectUsage(project, account, "commercial")).rejects.toMatchObject(denied);
    await expect(service.checkGrants(project, account, [grantId], "image")).rejects.toMatchObject(denied);
  });
});

it("checks frame board publication and permissions on PostgreSQL", async () => {
  await verifyFrameBoard(pool);
}, 90_000);
