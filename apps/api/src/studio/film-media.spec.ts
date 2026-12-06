import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { filmProductionStartSchema, type FilmArtifact, type FilmArtifactDraft, type FilmExecutionRequest, type FilmPackageManifest, type FilmProductionRun, type FilmShot, type RealMediaConfiguration } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmHash, filmLockConfiguration, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { filmDownloadOutput, filmReadImage, filmValidateVideo, filmWriteStream, ServerRealMediaRuntime, type FilmObjectStore, type MediaGenerationRequest, type MediaProviderAdapter, type MediaProviderOutput } from "@ai-drama/providers";
import { FilmMediaService } from "./film-media.service";
import { FilmMediaProduction } from "./film-media-production";
import type { FilmMediaStore, FilmMediaUploadRecord, FilmUploadScope } from "./film-media-store";
import { FilmProductionService } from "./film-production.service";

const execute = promisify(execFile), workspaceId = randomUUID(), projectId = randomUUID();
let workDir: string, video: Buffer, image: Buffer, audio: Buffer, longAudio: Buffer;
const ref = (a: FilmArtifact) => ({ artifactId: a.id, contentHash: a.contentHash });
const validation = { status: "passed" as const, checks: [{ code: "CONTROLLED_FIXTURE", passed: true, message: "Controlled offline fixture" }] };
function adopt(run: FilmProductionRun, draft: FilmArtifactDraft, stage: FilmArtifact["stage"] = "cinedance") {
  const old = run.artifacts.find(a => a.current && a.key === draft.key && a.stage === stage);
  const frozen = draft.kind === "configuration" ? { ...draft, content: { models: {}, skillVersion: run.skillVersion, videoMode: "external-upload", ...draft.content } } : draft;
  const a = filmMakeArtifact(run, stage, frozen, new Date().toISOString()); run.artifacts.push(a);
  if (a.kind === "configuration") filmLockConfiguration(run, a.id, new Date().toISOString());
  else filmAdoptArtifact(run, a.id, old?.id ?? null, "policy_accepted"); return a;
}
class UploadStore implements FilmMediaStore {
  records = new Map<string, FilmMediaUploadRecord>();
  async ready() { return true; }
  async byKey(s: FilmUploadScope, actor: string, key: string) { return structuredClone([...this.records.values()].find(u => u.runId === s.runId && u.projectId === s.projectId && u.actorId === actor && u.idempotencyKey === key) ?? null); }
  async create(u: FilmMediaUploadRecord) { this.records.set(u.id, structuredClone(u)); return structuredClone(u); }
  async get(s: FilmUploadScope, id: string) { const u = this.records.get(id); return u?.runId === s.runId && u.projectId === s.projectId ? structuredClone(u) : null; }
  async list(s: FilmUploadScope) { return structuredClone([...this.records.values()].filter(u => u.runId === s.runId)); }
  async change(s: FilmUploadScope, id: string, f: (u: FilmMediaUploadRecord) => void) {
    const u = await this.get(s, id); if (!u) throw new Error("missing"); f(u); u.rowVersion++; this.records.set(id, structuredClone(u)); return u;
  }
}
function objects() {
  const values = new Map<string, Buffer>();
  const put = vi.fn(async (input: { key: string; bytes: Uint8Array }) => { if (values.has(input.key)) return "exists" as const; values.set(input.key, Buffer.from(input.bytes)); return "created" as const; });
  const putFile = vi.fn(async (input: { key: string; path: string }) => put({ key: input.key, bytes: await readFile(input.path) }));
  const store: FilmObjectStore = { put, putFile, async get(key) { const b = values.get(key); if (!b) throw new Error("missing object"); return (async function* () { for (let i = 0; i < b.length; i += 8192) yield b.subarray(i, i + 8192); })(); } };
  return { store, values, putFile };
}
function request(run: FilmProductionRun, kind: "image" | "tts" | "compose", key: string, dependencies: FilmArtifact[] = []): FilmExecutionRequest {
  const operation = { kind, operationKey: key, dependencies: dependencies.map(ref) };
  return { run, stage: kind === "image" ? "cinedance" : "postprocess", artifacts: run.artifacts.filter(a => a.current), instruction: null, operation,
    call: { id: randomUUID(), runId: run.id, generation: run.generation, stage: kind === "image" ? "cinedance" : "postprocess", operationKey: key, kind,
      state: "submitted", clientRequestKey: randomUUID(), providerRequestId: null, inputHash: filmHash(operation), maximumAmount: "1", currency: "CNY", operation,
      artifactIds: [], checkpoint: null, errorCode: null, createdAt: new Date().toISOString(), finishedAt: null } };
}
function production(store: FilmObjectStore, providerOutput?: MediaProviderOutput) {
  const calls: MediaGenerationRequest[] = [], authorize = vi.fn(async () => undefined), locks = new Map<string, Record<string, unknown>>(); let enabled = true;
  const cipherRuntime = new ServerRealMediaRuntime(workspaceId, { REAL_MEDIA_ENABLED: "true", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 5).toString("base64") }, true);
  const config = (capability: "image.generate" | "audio.tts"): RealMediaConfiguration => ({ id: capability === "image.generate" ? "bfa0d13b-fcce-4d68-a76f-8e949adcc66e" : "d2dfe4bc-71a1-4e7b-9fb2-df213ebd1809",
    version: "fixture-v1", providerKey: "dashscope-media", capability, model: capability === "image.generate" ? "qwen-image-3.0" : "qwen3-tts-flash", region: "beijing",
    credentialRef: "env:dashscope-media", credentialVersion: "fixture-v1", priceVersion: "fixture-v1", currency: "CNY", unitPrice: "0.001", maximumOperationAmount: "10", unitType: capability === "image.generate" ? "image" : "character",
    parameters: { voice: "Cherry" }, enabled: true, queryAllowed: true });
  const adapter: MediaProviderAdapter = { providerKey: "dashscope-media", capabilities: () => ["image.generate", "audio.tts"],
    async submit(input) { calls.push(input); return { kind: "succeeded", providerRequestId: `fixture-${calls.length}`, outputs: [providerOutput ?? { kind: input.capability === "image.generate" ? "IMAGE" : "AUDIO", retrieval: { kind: "HANDLE", handle: "fixture" } }] }; },
    async inspect() { throw new Error("Synchronous saved receipt must be reused"); }, async resolveOutput(output) {
      if (output.retrieval.kind === "URI" && output.retrieval.uri.startsWith("data:image/png;base64,")) return { uri: output.retrieval.uri };
      throw new Error("Never network in fixture"); } };
  const runtime = { enabled: true, receiptCipher: cipherRuntime.receiptCipher, mediaEnvironment: () => ({}),
    configurationForImageProvider: async () => config("image.generate"), configurationFor: async () => config("audio.tts"), minimaxTtsConfiguration: async () => null,
    minimaxSpeechCatalog: async () => ({ available: false, reasonCode: "SPEECH_PROVIDER_NOT_CONFIGURED", catalogVersion: "none", voices: [] }),
    speechCatalog: async () => ({ available: true, reasonCode: null, catalogVersion: "fixture-v1", voices: [{ voiceId: "Cherry" }] }), adapterFor: async () => adapter };
  const featureConfig = { readBinding: async (feature: string) => enabled ? ({ source: "enabled", feature, vendor: "bailian", model: feature === "storyboard" ? "qwen-image-3.0" : "qwen3-tts-flash", configVersion: "fixture-v1", credentialRef: "fixture", secret: "offline-fixture-key" }) : null,
    rememberLock: async (lock: Record<string, unknown>) => { locks.set(String(lock.taskId), lock); }, credentialForTask: async (_f: string, _w: string, id: string) => { const lock = locks.get(id); return lock ? { ...lock, apiKey: "offline-fixture-key", versionId: "fixture-v1" } : null; }, recordExecution: async () => undefined };
  const p = new FilmMediaProduction({ workspaceId, objects: store, workDir, mediaWorkerRoot: resolve("../../services/media-worker/src"),
    mediaRuntime: runtime as never, runtimeFactory: () => runtime as never, featureConfig: featureConfig as never, authorizeOperation: authorize,
    downloadOutput: async output => providerOutput ? filmDownloadOutput(output, adapter) : output.kind === "IMAGE" ? image : audio });
  return { port: p, calls, authorize, disable() { enabled = false; } };
}
async function scene() {
  const obj = objects(), gen = production(obj.store);
  const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "离线夹具", policy: { maximumAmount: "20" } }) });
  adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
  const shots: FilmShot[] = [1, 2].map(n => ({ shotId: `s${n}`, sceneId: "scene1", episodeNo: 1, shotNo: n, title: `镜头 ${n}`, purpose: "fixture", durationMs: 1000,
    imagePrompt: "fixture", action: "move", camera: "static", environment: "room", characterIds: ["hero"], dialogue: [{ lineId: `line${n}`, characterId: "hero", text: "你好" }] }));
  const plan = adopt(run, { key: "shot_plan:1", kind: "shot_plan", content: { shots }, validation });
  const script = adopt(run, { key: "screenplay:1", kind: "screenplay", content: { body: "fixture" }, validation }, "screenplay");
  const acting = adopt(run, { key: "acting:1", kind: "acting", content: { body: "fixture" }, validation }, "acting");
  const entries: FilmPackageManifest["shots"] = [];
  for (const shot of shots) {
    const req = request(run, "image", `frame:${shot.shotId}`, [plan]), pending = await gen.port.image(req, { key: `frame:${shot.shotId}`, prompt: shot.imagePrompt, shot });
    expect(pending.outcome).toBe("pending"); if (pending.outcome !== "pending") throw new Error("pending expected");
    req.call.checkpoint = pending.checkpoint; req.call.providerRequestId = pending.providerRequestId;
    const answer = await gen.port.poll(req); if (answer.outcome !== "answered") throw new Error("answer expected");
    const frame = adopt(run, answer.artifacts[0]!);
    const object = frame.content.object as { checksumSha256: string };
    const prompt = adopt(run, { key: `video_prompt:${shot.shotId}`, kind: "video_prompt", content: { shotId: shot.shotId, frameArtifactId: frame.id, frameSha256: object.checksumSha256,
      scriptArtifactId: script.id, planningArtifactId: plan.id, actingArtifactId: acting.id, templateVersion: "generic.image-to-video.v1", referenceRole: "first-frame", aspectRatio: "9:16", durationMs: 1000,
      audioPolicy: "replace-dialogue", observedImage: "fixture actual image", continuityEvidence: ["fixture"], conflicts: [], text: "Use this actual first frame", inputMode: "verified-image-bytes" },
      dependencies: [ref(frame), ref(plan), ref(script), ref(acting)], validation });
    entries.push({ shot, shotRevisionId: plan.id, frameArtifactId: frame.id, frameSha256: object.checksumSha256, promptArtifactId: prompt.id, promptContentHash: prompt.contentHash,
      imageFile: `frames/${shot.shotId}.png`, promptFile: `prompts/${shot.shotId}.txt` });
  }
  const dependencies = run.artifacts.filter(a => ["frame", "video_prompt"].includes(a.kind)).map(ref);
  const body = { schema: "ads.external-video-package.v1" as const, packageId: randomUUID(), runId: run.id, projectId, runGeneration: run.generation,
    createdAt: new Date().toISOString(), aspectRatio: "9:16" as const, audioPolicy: "replace-dialogue" as const,
    units: [{ unitId: "scene1_unit_1", shots: shots.map((s, i) => ({ shotId: s.shotId, shotRevisionId: plan.id, startMs: i * 1000, endMs: (i + 1) * 1000 })), durationMs: 2000 }], dependencies, shots: entries };
  const pack = adopt(run, { key: "video_package:scene1", kind: "video_package", content: { ...body, manifestHash: filmHash(body) }, dependencies, validation });
  run.state = "WAITING_EXTERNAL_VIDEO"; run.currentStage = null;
  const coreStore = new InMemoryFilmProductionStore(); coreStore.runs.set(run.id, structuredClone(run));
  const core = new FilmProductionService({ workspaceId, store: coreStore, executor: { ready: async () => ({ ready: true, blockers: [] }), plan: async () => { throw new Error("not used"); }, execute: async () => { throw new Error("not used"); } }, enabled: true, schedule: () => undefined });
  const uploads = new UploadStore(), service = new FilmMediaService({ workspaceId, core, store: uploads, objects: obj.store, workDir });
  return { run, shots, plan, pack, coreStore, core, uploads, service, obj, gen };
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "film-test-"));
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=90x160:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", join(workDir, "fixture.mp4")]);
  await execute("ffmpeg", ["-v", "error", "-i", join(workDir, "fixture.mp4"), "-frames:v", "1", "-c:v", "png", join(workDir, "fixture.png")]);
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000", "-t", "0.28", "-c:a", "pcm_s16le", join(workDir, "fixture.wav")]);
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000", "-t", "1.5", "-c:a", "pcm_s16le", join(workDir, "long.wav")]);
  [video, image, audio, longAudio] = await Promise.all(["fixture.mp4", "fixture.png", "fixture.wav", "long.wav"].map(name => readFile(join(workDir, name))));
}, 30000);
afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

describe("film media real offline pipeline", () => {
  it("downloads real original files, validates a multi-shot upload once, streams ranges, measures TTS and composes a decoded delivery without video provider calls", async () => {
    const s = await scene();
    const zip = await s.service.downloadPackage(projectId, s.run.id, s.pack.id), chunks: Buffer[] = [];
    for await (const chunk of zip.stream) chunks.push(Buffer.from(chunk));
    const zipPath = join(workDir, "package.zip"); await writeFile(zipPath, Buffer.concat(chunks));
    const listing = await execute("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(','.join(z.namelist())); assert z.read('frames/s1.png').startswith(bytes.fromhex('89504e47'))", zipPath]);
    expect(listing.stdout).toContain("manifest.json"); expect(listing.stdout).toContain("prompts/s2.txt");
    const start = { expectedVersion: s.run.rowVersion, packageArtifactId: s.pack.id, manifestHash: s.pack.content.manifestHash, unitId: "scene1_unit_1", fileName: "unrelated-name.mp4", byteSize: video.length, contentType: "video/mp4" };
    const { upload } = await s.service.createUpload(projectId, s.run.id, start, "stable-upload");
    expect((await s.service.createUpload(projectId, s.run.id, start, "stable-upload")).upload.id).toBe(upload.id);
    await s.service.putUpload(projectId, s.run.id, upload.id, createReadStream(join(workDir, "fixture.mp4")), { contentType: "video/mp4", contentLength: String(video.length) });
    const completed = await s.service.completeUpload(projectId, s.run.id, upload.id, "stable-complete");
    expect(completed.upload.state).toBe("READY"); expect(completed.upload.probe?.decoded).toBe(true); expect(completed.run.state).toBe("POSTPROCESSING");
    const replay = await s.service.completeUpload(projectId, s.run.id, upload.id, "stable-complete");
    expect(replay.upload.videoArtifactId).toBe(completed.upload.videoArtifactId);
    expect(s.obj.putFile.mock.calls.filter(([input]) => input.key.endsWith(".mp4"))).toHaveLength(1);
    const clip = completed.run.artifacts.find(a => a.id === completed.upload.videoArtifactId)!;
    expect(clip.content.shots).toHaveLength(2); expect(clip.current).toBe(true);
    const range = await s.service.content(projectId, s.run.id, clip.id, "bytes=0-10"), returned: Buffer[] = [];
    for await (const chunk of range.stream) returned.push(Buffer.from(chunk));
    expect(range.status).toBe(206); expect(Buffer.concat(returned)).toEqual(video.subarray(0, 11));
    const run = completed.run;
    for (const shot of s.shots) {
      const req = request(run, "tts", `speech:${shot.dialogue[0]!.lineId}`, [s.plan]), pending = await s.gen.port.speech(req, shot, shot.dialogue[0]!);
      if (pending.outcome !== "pending") throw new Error("pending expected"); req.call.checkpoint = pending.checkpoint; req.call.providerRequestId = pending.providerRequestId;
      const result = await s.gen.port.poll(req); if (result.outcome !== "answered") throw new Error("answered expected"); adopt(run, result.artifacts[0]!, "postprocess");
    }
    const result = await s.gen.port.compose(request(run, "compose", "compose:1"), 1);
    expect(result.outcome).toBe("answered"); if (result.outcome !== "answered") throw new Error(JSON.stringify(result));
    const delivery = result.artifacts[0]!, object = delivery.content.object as { objectKey: string; durationMs: number; width: number; height: number };
    expect(object.durationMs).toBeGreaterThanOrEqual(2000); expect(object.durationMs).toBeLessThan(2100); expect(object.width / object.height).toBe(9 / 16);
    expect(delivery.content.subtitlePolicy).toBe("measured-speech"); expect(delivery.content.subtitleCues).toMatchObject([{ startMs: 0, endMs: 280 }, { startMs: 1000, endMs: 1280 }]);
    const path = join(workDir, "result.mp4"); await writeFile(path, s.obj.values.get(object.objectKey)!);
    const probe = await filmValidateVideo(path, { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "9:16" }); expect(probe.decoded).toBe(true); expect(probe.hasAudio).toBe(true);
    expect(s.gen.calls.map(c => c.capability)).toEqual(["image.generate", "image.generate", "audio.tts", "audio.tts"]);
    expect(s.gen.authorize).toHaveBeenCalledTimes(4); expect(s.gen.authorize.mock.calls.every(c => typeof c[2] === "string")).toBe(true);
  }, 90000);
  it("retains a late source-generation upload as historical and never starts postprocessing", async () => {
    const s = await scene();
    const { upload } = await s.service.createUpload(projectId, s.run.id, { expectedVersion: 1, packageArtifactId: s.pack.id, manifestHash: s.pack.content.manifestHash, unitId: "scene1_unit_1", fileName: "old.mp4", byteSize: video.length, contentType: "video/mp4" }, "stale");
    await s.service.putUpload(projectId, s.run.id, upload.id, createReadStream(join(workDir, "fixture.mp4")), { contentType: "video/mp4" });
    s.coreStore.runs.get(s.run.id)!.generation++;
    const completed = await s.service.completeUpload(projectId, s.run.id, upload.id, "stale-complete");
    expect(completed.upload.state).toBe("STALE"); expect(completed.run.artifacts.find(a => a.id === completed.upload.videoArtifactId)?.current).toBe(false); expect(completed.run.state).toBe("WAITING_EXTERNAL_VIDEO");
  }, 30000);
  it("rejects body overflow and wrong duration/aspect and prevents cross-project image reads", async () => {
    const path = join(workDir, "oversize"); await expect(filmWriteStream((async function* () { yield Buffer.alloc(12); })(), path, 10)).rejects.toThrow();
    await expect(filmValidateVideo(join(workDir, "fixture.mp4"), { workDir }, { contentType: "video/mp4", durationMs: 4000, aspectRatio: "9:16" })).rejects.toThrow("FILM_VIDEO_PROFILE_INVALID");
    await expect(filmValidateVideo(join(workDir, "fixture.mp4"), { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "16:9" })).rejects.toThrow("FILM_VIDEO_PROFILE_INVALID");
    const s = await scene(), frame = s.run.artifacts.find(a => a.kind === "frame")!;
    await expect(filmReadImage(s.obj.store, { workspaceId, projectId: randomUUID(), runId: s.run.id }, frame.content.object as never)).rejects.toThrow("FILM_MEDIA_SOURCE_INVALID");
  }, 30000);
  it("replays a saved paid receipt after admin disable without resubmitting", async () => {
    const obj = objects(), gen = production(obj.store), run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "fixture" }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const req = request(run, "image", "asset_image:reference"), result = await gen.port.image(req, { key: "asset_image:reference", prompt: "fixture", assetId: "reference" });
    if (result.outcome !== "pending") throw new Error("pending expected"); req.call.checkpoint = result.checkpoint; req.call.providerRequestId = result.providerRequestId; gen.disable();
    expect((await gen.port.poll(req)).outcome).toBe("answered"); expect(gen.calls).toHaveLength(1);
    await expect(gen.port.image(request(run, "image", "asset_image:another"), { key: "asset_image:another", prompt: "fixture", assetId: "another" })).rejects.toThrow(); expect(gen.calls).toHaveLength(1);
  }, 30000);
  it("keeps multiple real images above 16 MiB out of the aggregate and verifies the saved encrypted receipt before a no-resubmit recovery", async () => {
    const rawPath = join(workDir, "large-source.rgb"), imagePath = join(workDir, "large-source.png");
    await writeFile(rawPath, randomBytes(2500 * 2500 * 3));
    await execute("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", "2500x2500", "-i", rawPath,
      "-frames:v", "1", "-c:v", "png", "-threads", "1", imagePath], { timeout: 30000 });
    const largeImage = await readFile(imagePath);
    expect(largeImage.byteLength).toBeGreaterThan(16 * 1024 * 1024); expect(largeImage.byteLength).toBeLessThan(20 * 1024 * 1024);
    const obj = objects(), gen = production(obj.store, { kind: "IMAGE", retrieval: { kind: "URI", uri: `data:image/png;base64,${largeImage.toString("base64")}` } });
    const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "large offline fixture" }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const requests: FilmExecutionRequest[] = [];
    for (const assetId of ["reference-a", "reference-b"]) {
      const req = request(run, "image", `asset_image:${assetId}`), result = await gen.port.image(req, { key: `asset_image:${assetId}`, prompt: "fixture", assetId });
      expect(result.outcome).toBe("pending"); if (result.outcome !== "pending") throw new Error("pending expected");
      req.call.checkpoint = result.checkpoint; req.call.providerRequestId = result.providerRequestId; requests.push(req);
      expect(result.checkpoint).not.toHaveProperty("receipt"); expect(Buffer.byteLength(JSON.stringify(result.checkpoint))).toBeLessThan(4096);
      const descriptor = result.checkpoint.receiptObject as { objectKey: string; byteSize: number; mimeType: string };
      expect(descriptor.objectKey).toMatch(/\.bin$/); expect(descriptor.mimeType).toBe("application/octet-stream");
      expect(obj.values.get(descriptor.objectKey)?.byteLength).toBe(descriptor.byteSize); expect(descriptor.byteSize).toBeGreaterThan(16 * 1024 * 1024);
    }
    const snapshot = JSON.stringify({ ...run, calls: requests.map(r => r.call) });
    expect(Buffer.byteLength(snapshot)).toBeLessThan(32 * 1024); expect(snapshot).not.toContain("data:image/png"); expect(snapshot).not.toContain("payload");
    gen.disable();
    const recovered = await gen.port.poll(requests[0]!); expect(recovered.outcome).toBe("answered"); expect(gen.calls).toHaveLength(2);
    if (recovered.outcome !== "answered") throw new Error("answer expected");
    expect(recovered.artifacts[0]?.content.object).toMatchObject({ width: 2500, height: 2500, mimeType: "image/png" });
    const second = requests[1]!, saved = second.call.checkpoint!.receiptObject as { objectKey: string };
    const originalKey = saved.objectKey, get = vi.spyOn(obj.store, "get"); get.mockClear();
    saved.objectKey = originalKey.replace(projectId, randomUUID());
    await expect(gen.port.poll(second)).rejects.toMatchObject({ code: "FILM_MEDIA_RECEIPT_INVALID" }); expect(get).not.toHaveBeenCalled();
    saved.objectKey = originalKey; const stored = obj.values.get(originalKey)!; stored[0] = stored[0]! ^ 1;
    await expect(gen.port.poll(second)).rejects.toThrow("FILM_MEDIA_CHECKSUM_INVALID"); expect(gen.calls).toHaveLength(2);
  }, 90000);
  it("refuses overlong measured dialogue and keeps original audio without invented subtitles", async () => {
    const dir = await mkdtemp(join(workDir, "timing-"));
    await writeFile(join(dir, "video.mp4"), video); await writeFile(join(dir, "speech.wav"), longAudio);
    const shot = { videoFile: "video.mp4", startMs: 0, endMs: 1000, speech: [{ file: "speech.wav", durationMs: 1500, lineId: "line", text: "不会截断对白" }] };
    await writeFile(join(dir, "plan.json"), JSON.stringify({ audioPolicy: "replace-dialogue", aspectRatio: "9:16", shots: [shot] }));
    await expect(execute("python3", ["-m", "media_worker.film_compose", "--input-dir", dir, "--output", join(dir, "out.mp4")], { env: { ...process.env, PYTHONPATH: resolve("../../services/media-worker/src") } })).rejects.toMatchObject({ stdout: expect.stringContaining("FILM_DIALOGUE_TOO_LONG") });
    await writeFile(join(dir, "plan.json"), JSON.stringify({ audioPolicy: "preserve-original", aspectRatio: "9:16", shots: [{ ...shot, speech: [] }] }));
    const result = await execute("python3", ["-m", "media_worker.film_compose", "--input-dir", dir, "--output", join(dir, "out.mp4")], { env: { ...process.env, PYTHONPATH: resolve("../../services/media-worker/src") } });
    const measured = JSON.parse(result.stdout); expect(measured.subtitles).toEqual([]); expect(measured.decoded).toBe(true); expect(measured.quality.findings.some((f: { code: string }) => f.code === "SILENCE")).toBe(false);
  }, 60000);
});
