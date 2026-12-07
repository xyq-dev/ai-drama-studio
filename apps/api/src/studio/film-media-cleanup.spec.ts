import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { filmProductionStartSchema, type FilmArtifactDraft, type FilmShot } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore, PersistenceError } from "@ai-drama/database";
import { filmAdoptArtifact, filmHash, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import type { FilmObjectStore } from "@ai-drama/providers";
import { FilmMediaService } from "./film-media.service";
import type { FilmMediaStore, FilmMediaUploadRecord, FilmUploadScope } from "./film-media-store";
import { FilmProductionService } from "./film-production.service";

class Uploads implements FilmMediaStore {
  readonly records = new Map<string, FilmMediaUploadRecord>();
  readonly ready = vi.fn(async () => true);
  failCommit?: (next: FilmMediaUploadRecord) => boolean;
  private queue = Promise.resolve();
  private matches(s: FilmUploadScope, u: FilmMediaUploadRecord) {
    return u.workspaceId === s.workspaceId && u.projectId === s.projectId && u.runId === s.runId;
  }
  async byKey(s: FilmUploadScope, actor: string, key: string) {
    return structuredClone([...this.records.values()].find(u => this.matches(s, u) && u.actorId === actor && u.idempotencyKey === key) ?? null);
  }
  async create(u: FilmMediaUploadRecord) { this.records.set(u.id, structuredClone(u)); return structuredClone(u); }
  async get(s: FilmUploadScope, id: string) { const u = this.records.get(id); return u && this.matches(s, u) ? structuredClone(u) : null; }
  async list(s: FilmUploadScope) { return structuredClone([...this.records.values()].filter(u => this.matches(s, u))); }
  readonly cleanupCandidates = vi.fn(async (workspace: string, now: string, limit: number) => structuredClone([...this.records.values()]
    .filter(u => u.workspaceId === workspace && u.uploadPath && (u.expiresAt <= now || ["READY", "STALE"].includes(u.state))
      && (!u.leaseUntil || u.leaseUntil <= now)).slice(0, Math.min(20, limit))));
  change(s: FilmUploadScope, id: string, mutate: (u: FilmMediaUploadRecord) => void | Promise<void>) {
    const result = this.queue.then(async () => {
      const u = await this.get(s, id); if (!u) throw new PersistenceError("NOT_FOUND", "missing scoped upload");
      await mutate(u); u.rowVersion++;
      if (this.failCommit?.(u)) { this.failCommit = undefined; throw new Error("database acknowledgement lost"); }
      this.records.set(id, structuredClone(u)); return structuredClone(u);
    });
    this.queue = result.then(() => undefined, () => undefined); return result;
  }
}

const base = Date.parse("2026-12-07T00:00:00.000Z"), roots: string[] = [];
let fixtureRoot: string, video: Buffer;
const exists = (path: string) => access(path).then(() => true, () => false);
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
async function fixture(additionalUnit = false) {
  const workDir = await mkdtemp(join(tmpdir(), "film-cleanup-")); roots.push(workDir);
  const workspaceId = randomUUID(), projectId = randomUUID(), owner = randomUUID(); let milliseconds = base;
  const run = newFilmRun({ workspaceId, projectId, ownerAccountId: owner, actorId: "fixture-owner", now: new Date(base).toISOString(),
    input: filmProductionStartSchema.parse({ idea: "离线回收测试", policy: { autoPostprocess: false } }) });
  const shot: FilmShot = { shotId: "shot1", sceneId: "scene1", episodeNo: 1, shotNo: 1, title: "测试镜头", purpose: "fixture", durationMs: 1000,
    imagePrompt: "fixture", action: "静止", camera: "固定", environment: "室内", characterIds: [], dialogue: [] };
  const body = { schema: "ads.external-video-package.v1", packageId: randomUUID(), runId: run.id, projectId, runGeneration: run.generation,
    createdAt: new Date(base).toISOString(), aspectRatio: "9:16", audioPolicy: "preserve-original",
    units: [{ unitId: "unit1", shots: [{ shotId: "shot1", shotRevisionId: randomUUID(), startMs: 0, endMs: 1000 }], durationMs: 1000 }],
    dependencies: [], shots: [{ shot, shotRevisionId: randomUUID(), frameArtifactId: randomUUID(), frameSha256: "a".repeat(64),
      promptArtifactId: randomUUID(), promptContentHash: "b".repeat(64), imageFile: "frames/shot1.png", promptFile: "prompts/shot1.txt" }] };
  if (additionalUnit) {
    const revision = randomUUID();
    body.units.push({ unitId: "unit2", shots: [{ shotId: "shot2", shotRevisionId: revision, startMs: 0, endMs: 1000 }], durationMs: 1000 });
    body.shots.push({ ...body.shots[0]!, shot: { ...shot, shotId: "shot2", shotNo: 2 }, shotRevisionId: revision,
      imageFile: "frames/shot2.png", promptFile: "prompts/shot2.txt" });
  }
  const pack = filmMakeArtifact(run, "cinedance", { key: "video_package:scene1", kind: "video_package", content: { ...body, manifestHash: filmHash(body) },
    validation: { status: "passed", checks: [{ code: "FIXTURE", passed: true, message: "offline fixture" }] } }, new Date(base).toISOString());
  run.artifacts.push(pack); filmAdoptArtifact(run, pack.id, null, "policy_accepted"); run.state = "WAITING_EXTERNAL_VIDEO"; run.currentStage = null;
  const coreStore = new InMemoryFilmProductionStore(); coreStore.runs.set(run.id, structuredClone(run)); coreStore.projectOwners.set(projectId, owner);
  const core = new FilmProductionService({ workspaceId, store: coreStore, enabled: true, schedule: () => undefined,
    executor: { ready: async () => ({ ready: true, blockers: [] }), plan: async () => null, execute: async () => { throw new Error("No supplier calls"); } } });
  const uploads = new Uploads(), values = new Map<string, Buffer>();
  const objects: FilmObjectStore = {
    put: vi.fn(async input => { if (values.has(input.key)) return "exists"; values.set(input.key, Buffer.from(input.bytes)); return "created"; }),
    putFile: vi.fn(async input => { if (values.has(input.key)) return "exists"; values.set(input.key, await readFile(input.path)); return "created"; }),
    async get(key) { const data = values.get(key); if (!data) throw new Error("missing object"); return Readable.from([data]); },
  };
  const deps = { workspaceId, core, store: uploads, objects, workDir, clock: () => new Date(milliseconds) };
  const service = new FilmMediaService(deps), scope = { workspaceId, projectId, runId: run.id };
  const create = async (byteSize = video.length) => (await service.createUpload(projectId, run.id, { expectedVersion: run.rowVersion,
    packageArtifactId: pack.id, manifestHash: pack.content.manifestHash, unitId: "unit1", fileName: "fixture.mp4", byteSize, contentType: "video/mp4" }, randomUUID())).upload;
  const stage = async (state: FilmMediaUploadRecord["state"] = "UPLOADED", leaseUntil: string | null = null) => {
    const u = await create(), dir = await mkdtemp(join(workDir, "film-upload-")), path = join(dir, "source"); await writeFile(path, video);
    await uploads.change(scope, u.id, current => { current.state = state; current.uploadPath = path; current.receivedBytes = video.length;
      current.checksumSha256 = createHash("sha256").update(video).digest("hex"); current.leaseUntil = leaseUntil; });
    return { id: u.id, path };
  };
  return { service, deps, uploads, objects, values, scope, run, coreStore, workDir, create, stage,
    advance(ms: number) { milliseconds += ms; }, now: () => new Date(milliseconds).toISOString(),
    record: (id: string) => structuredClone(uploads.records.get(id)!),
    put: (id: string, bytes = video) => service.putUpload(projectId, run.id, id, Readable.from([bytes]), { contentType: "video/mp4" }),
    complete: (id: string) => service.completeUpload(projectId, run.id, id, "same-completion") };
}

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "film-cleanup-fixture-")); const path = join(fixtureRoot, "fixture.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:size=90x160:rate=25", "-t", "1",
    "-an", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", path]); video = await readFile(path);
}, 30000);
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
afterAll(async () => { await rm(fixtureRoot, { recursive: true, force: true }); });

describe("film upload staged-file lifecycle", () => {
  it("deletes a definitely invalid video and clears its reachable path after real ffprobe validation", async () => {
    const h = await fixture(), bytes = Buffer.alloc(1024, 7), u = await h.create(bytes.length); await h.put(u.id, bytes);
    const path = h.record(u.id).uploadPath!; expect(await exists(path)).toBe(true);
    await expect(h.complete(u.id)).rejects.toMatchObject({ code: "FILM_VIDEO_VALIDATION_FAILED" });
    expect(h.record(u.id)).toMatchObject({ state: "FAILED", uploadPath: null, leaseUntil: null, receivedBytes: 0 });
    expect(await exists(path)).toBe(false); expect(await exists(dirname(path))).toBe(false); expect(h.objects.putFile).not.toHaveBeenCalled();
  });
  it("replaces a failed attempt's exact source without recursively deleting other files", async () => {
    const h = await fixture(), old = await h.stage("FAILED"), keep = join(dirname(old.path), "keep-user-file"); await writeFile(keep, "keep");
    await h.put(old.id); const next = h.record(old.id).uploadPath!;
    expect(next).not.toBe(old.path); expect(await exists(old.path)).toBe(false); expect(await readFile(keep, "utf8")).toBe("keep");
    expect(await readFile(next)).toEqual(video); expect(h.record(old.id).state).toBe("UPLOADED");
  });
  it("cleans a failed raw transfer and leaves the same upload session retryable", async () => {
    const h = await fixture(), u = await h.create(); await expect(h.put(u.id, Buffer.concat([video, Buffer.from("extra")]))).rejects.toMatchObject({ code: "FILM_UPLOAD_TRANSFER_FAILED" });
    expect(h.record(u.id)).toMatchObject({ state: "FAILED", uploadPath: null, receivedBytes: 0 });
    await h.put(u.id); expect(await readFile(h.record(u.id).uploadPath!)).toEqual(video);
  });
  it("keeps a verified file after an uncertain object-store acknowledgement and cleans it after idempotent recovery", async () => {
    const h = await fixture(), u = await h.create(); await h.put(u.id); const path = h.record(u.id).uploadPath!;
    const put = h.objects.putFile; vi.mocked(h.objects.putFile).mockImplementationOnce(async input => {
      h.values.set(input.key, await readFile(input.path)); throw new Error("object acknowledgement lost");
    });
    await expect(h.complete(u.id)).rejects.toThrow(); expect(h.record(u.id)).toMatchObject({ state: "FAILED", uploadPath: path, probe: { decoded: true } });
    await h.service.maintain(); expect(await exists(path)).toBe(true); expect(h.values.size).toBe(1);
    const recovered = await h.complete(u.id); expect(recovered.upload.state).toBe("READY");
    expect(h.record(u.id).uploadPath).toBeNull(); expect(await exists(path)).toBe(false); expect(h.values.size).toBe(1); expect(put).toHaveBeenCalledTimes(2);
    await h.service.maintain(); expect(h.values.size).toBe(1); expect(h.record(u.id).videoArtifactId).toBe(recovered.upload.videoArtifactId);
  });
  it("fences a late object acknowledgement before publication after another worker adopted a newer video", async () => {
    const h = await fixture(true), u = await h.create(), entered = gate(), release = gate(); await h.put(u.id);
    const path = h.record(u.id).uploadPath!; let objectKey = "";
    vi.mocked(h.objects.putFile).mockImplementationOnce(async input => {
      objectKey = input.key; h.values.set(input.key, await readFile(input.path)); entered.release(); await release.promise; return "created";
    });
    const result = h.complete(u.id).then(value => ({ value }), error => ({ error }));
    try {
      await Promise.race([entered.promise, result.then(() => { throw new Error("completion did not reach the object-store gate"); })]);
      h.advance(13 * 60000); // A's heartbeat is unavailable; a different process can reclaim the expired attempt.
      const probe = h.record(u.id).probe!, pack = h.run.artifacts.find(a => a.kind === "video_package")!;
      const unit = (pack.content.units as Array<{ unitId: string; shots: unknown[] }>)[0]!;
      const object = { objectKey, checksumSha256: probe.checksumSha256, byteSize: probe.byteSize, mimeType: "video/mp4",
        width: probe.width, height: probe.height, durationMs: probe.durationMs };
      const original: FilmArtifactDraft = { key: "external_video:unit1", kind: "external_video",
        content: { unitId: "unit1", uploadId: u.id, object, probe, shots: unit.shots },
        dependencies: [{ artifactId: pack.id, contentHash: pack.contentHash }], scope: { episodeNos: [1], sceneIds: [], shotIds: ["shot1"] },
        validation: { status: "passed", checks: [{ code: "VERIFIED_OTHER_WORKER", passed: true, message: "same decoded fixture" }] } };
      // Simulate committed work from process B, which does not share A's in-process active-path set.
      let current = await h.deps.core.appendExternalArtifacts(h.scope.projectId, h.run.id,
        { expectedVersion: h.run.rowVersion, expectedGeneration: h.run.generation, artifacts: [original] });
      const originalArtifact = current.artifacts.find(a => a.content.uploadId === u.id)!;
      await h.uploads.change(h.scope, u.id, value => {
        value.state = "READY"; value.videoArtifactId = originalArtifact.id; value.leaseUntil = null; value.uploadPath = null;
      });
      await rm(dirname(path), { recursive: true, force: true });
      await expect(h.deps.core.notifyUploads(h.scope.projectId, h.run.id, { expectedVersion: current.rowVersion, expectedGeneration: current.generation }))
        .rejects.toMatchObject({ code: "FILM_VIDEOS_INCOMPLETE" });
      const replacementId = randomUUID(), replacementKey = objectKey.replace(u.id, replacementId); h.values.set(replacementKey, video);
      current = await h.deps.core.appendExternalArtifacts(h.scope.projectId, h.run.id, { expectedVersion: current.rowVersion, expectedGeneration: current.generation,
        artifacts: [{ ...original, content: { ...original.content, uploadId: replacementId, object: { ...object, objectKey: replacementKey } } }] });
      expect(current.artifacts.find(a => a.id === originalArtifact.id)).toMatchObject({ current: false, adoption: { mode: "policy" } });
      const settledUpload = h.record(u.id), append = vi.spyOn(h.deps.core, "appendExternalArtifacts"); release.release();
      expect(await result).toMatchObject({ error: { code: "FILM_UPLOAD_BUSY" } }); expect(append).not.toHaveBeenCalled();
      expect(h.coreStore.runs.get(h.run.id)).toEqual(current); expect(h.record(u.id)).toEqual(settledUpload);
      expect(current.artifacts.find(a => a.key === original.key && a.current)?.content.uploadId).toBe(replacementId);
      expect(h.values.size).toBe(2);
    } finally { release.release(); await result; }
  });
  it("recovers complete bytes after a lost transfer database acknowledgement without another PUT", async () => {
    const h = await fixture(), u = await h.create(); h.uploads.failCommit = next => next.state === "UPLOADED";
    await expect(h.put(u.id)).rejects.toThrow("database acknowledgement lost");
    const before = h.record(u.id); expect(before.state).toBe("UPLOADING"); expect(await readFile(before.uploadPath!)).toEqual(video);
    await expect(h.complete(u.id)).rejects.toMatchObject({ code: "FILM_UPLOAD_BUSY" });
    h.advance(13 * 60000);
    expect((await h.complete(u.id)).upload.state).toBe("READY"); expect(await exists(before.uploadPath!)).toBe(false); expect(h.values.size).toBe(1);
  });
  it("reclaims at most twenty expired abandoned sessions per pass and leaves a fresh recovery session alone", async () => {
    const h = await fixture(), abandoned: { id: string; path: string }[] = [];
    for (let i = 0; i < 21; i++) abandoned.push(await h.stage(i % 2 ? "UPLOADING" : "FAILED", new Date(base + 60000).toISOString()));
    h.advance(25 * 3600000); const fresh = await h.stage("FAILED");
    await h.service.maintain(); expect(h.uploads.cleanupCandidates).toHaveBeenLastCalledWith(h.scope.workspaceId, h.now(), 20);
    expect((await Promise.all(abandoned.map(u => exists(u.path)))).filter(Boolean)).toHaveLength(1); expect(await exists(fresh.path)).toBe(true);
    await h.service.maintain(); expect((await Promise.all(abandoned.map(u => exists(u.path)))).some(Boolean)).toBe(false);
    expect(abandoned.every(u => h.record(u.id).error?.code === "FILM_UPLOAD_EXPIRED" && h.record(u.id).uploadPath === null)).toBe(true);
    expect(await exists(fresh.path)).toBe(true);
  });
  it("rechecks a lease renewed after the maintenance query and preserves READY identity while cleaning leftover staging", async () => {
    const h = await fixture(), active = await h.stage("VALIDATING"), ready = await h.stage("READY");
    const artifactId = randomUUID(); await h.uploads.change(h.scope, ready.id, u => { u.videoArtifactId = artifactId; });
    h.advance(25 * 3600000);
    const query = h.uploads.cleanupCandidates.getMockImplementation()!;
    h.uploads.cleanupCandidates.mockImplementationOnce(async (...args) => {
      const candidates = await query(...args);
      await h.uploads.change(h.scope, active.id, u => { u.leaseUntil = new Date(Date.parse(h.now()) + 60000).toISOString(); }); return candidates;
    });
    await h.service.maintain(); expect(await exists(active.path)).toBe(true); expect(h.record(active.id).state).toBe("VALIDATING");
    expect(await exists(ready.path)).toBe(false); expect(h.record(ready.id)).toMatchObject({ state: "READY", videoArtifactId: artifactId, uploadPath: null });
  });
  it("keeps a concurrently active raw stream even when its session expires, and refuses a competing PUT", async () => {
    const h = await fixture(), u = await h.create(), entered = gate(), release = gate(); h.advance(24 * 3600000 - 60000);
    const uploading = h.service.putUpload(h.scope.projectId, h.run.id, u.id, (async function* () {
      yield video.subarray(0, 100); entered.release(); await release.promise; yield video.subarray(100);
    })(), { contentType: "video/mp4" });
    await entered.promise; const path = h.record(u.id).uploadPath!;
    await expect(h.put(u.id)).rejects.toMatchObject({ code: "FILM_UPLOAD_BUSY" });
    h.advance(2 * 60000); await new FilmMediaService(h.deps).maintain(); expect(await exists(path)).toBe(true);
    release.release(); expect((await uploading).upload.state).toBe("UPLOADED");
    await h.service.maintain(); expect(await exists(path)).toBe(false); expect(h.record(u.id).error?.code).toBe("FILM_UPLOAD_EXPIRED");
  });
  it("does not delete a concurrently validating source while an object write is still active", async () => {
    const h = await fixture(), u = await h.create(); await h.put(u.id); const path = h.record(u.id).uploadPath!, entered = gate(), release = gate();
    h.advance(24 * 3600000 - 60000);
    vi.mocked(h.objects.putFile).mockImplementationOnce(async input => { entered.release(); await release.promise; h.values.set(input.key, await readFile(input.path)); return "created"; });
    const completing = h.complete(u.id); await entered.promise; h.advance(2 * 60000);
    await new FilmMediaService(h.deps).maintain(); await expect(h.complete(u.id)).rejects.toMatchObject({ code: "FILM_UPLOAD_BUSY" });
    expect(await exists(path)).toBe(true); release.release(); expect((await completing).upload.state).toBe("READY");
    expect(await exists(path)).toBe(false); expect(h.values.size).toBe(1);
  });
  it.each(["outside", "nested", "directory-symlink", "source-symlink"] as const)("never removes an untrusted %s path", async kind => {
    const h = await fixture(), u = await h.create(), outside = await mkdtemp(join(tmpdir(), "film-user-")); roots.push(outside);
    const victim = join(outside, "source"); await writeFile(victim, "user file"); let unsafe = victim;
    if (kind === "nested") { const dir = join(h.workDir, "other", "film-upload-nested"); await mkdir(dir, { recursive: true }); unsafe = join(dir, "source"); await writeFile(unsafe, "user file"); }
    if (kind === "directory-symlink") { const link = join(h.workDir, "film-upload-linked"); await symlink(outside, link, "dir"); unsafe = join(link, "source"); }
    if (kind === "source-symlink") { const dir = await mkdtemp(join(h.workDir, "film-upload-")); unsafe = join(dir, "source"); await symlink(victim, unsafe); }
    await h.uploads.change(h.scope, u.id, current => { current.uploadPath = unsafe; current.state = "FAILED"; }); h.advance(25 * 3600000);
    await h.service.maintain(); expect(await readFile(victim, "utf8")).toBe("user file"); expect(await readFile(unsafe, "utf8")).toBe("user file");
    expect(h.record(u.id)).toMatchObject({ uploadPath: null, error: { code: "FILM_UPLOAD_FILE_INVALID" } });
  });
  it("does not run cleanup without the upload schema and honors a denied owning-run read before touching staging", async () => {
    const h = await fixture(), staged = await h.stage(); h.uploads.ready.mockResolvedValue(false); h.advance(25 * 3600000);
    await h.service.maintain(); expect(h.uploads.cleanupCandidates).not.toHaveBeenCalled(); expect(await exists(staged.path)).toBe(true);
    vi.spyOn(h.deps.core, "get").mockRejectedValueOnce(new PersistenceError("NOT_FOUND", "owning run is not accessible"));
    await expect(h.complete(staged.id)).rejects.toMatchObject({ code: "NOT_FOUND" }); expect(await exists(staged.path)).toBe(true);
  });
});
