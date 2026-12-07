import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { filmProductionStartSchema, type FilmArtifact, type FilmArtifactDraft, type FilmExecutionRequest, type FilmMediaObject, type FilmPackageManifest, type FilmProductionRun, type FilmScope, type FilmShot, type RealMediaConfiguration } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmHash, filmLockConfiguration, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { DefaultFilmProductionExecutor, FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION, filmCurrentArtifacts, filmDownloadOutput, filmObjectKey, filmReadImage, filmSha256, filmValidateVideo, filmWriteStream, ServerRealMediaRuntime, type FilmModelPort, type FilmObjectStore, type MediaGenerationRequest, type MediaProviderAdapter, type MediaProviderOutput } from "@ai-drama/providers";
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
  else filmAdoptArtifact(run, a.id, old?.id ?? null, run.input.policy.autoAccept ? "policy_accepted" : "human_approved"); return a;
}
class UploadStore implements FilmMediaStore {
  records = new Map<string, FilmMediaUploadRecord>();
  async ready() { return true; }
  async byKey(s: FilmUploadScope, actor: string, key: string) { return structuredClone([...this.records.values()].find(u => u.runId === s.runId && u.projectId === s.projectId && u.actorId === actor && u.idempotencyKey === key) ?? null); }
  async create(u: FilmMediaUploadRecord) { this.records.set(u.id, structuredClone(u)); return structuredClone(u); }
  async get(s: FilmUploadScope, id: string) { const u = this.records.get(id); return u?.runId === s.runId && u.projectId === s.projectId ? structuredClone(u) : null; }
  async list(s: FilmUploadScope) { return structuredClone([...this.records.values()].filter(u => u.runId === s.runId)); }
  async cleanupCandidates(workspace: string, now: string, limit: number) {
    return structuredClone([...this.records.values()].filter(u => u.workspaceId === workspace && u.uploadPath
      && (u.expiresAt <= now || ["READY", "STALE"].includes(u.state)) && (!u.leaseUntil || u.leaseUntil <= now)).slice(0, Math.min(limit, 20)));
  }
  async change(s: FilmUploadScope, id: string, f: (u: FilmMediaUploadRecord) => void | Promise<void>) {
    const u = await this.get(s, id); if (!u) throw new Error("missing"); await f(u); u.rowVersion++; this.records.set(id, structuredClone(u)); return u;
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
function assetDefinition(run: FilmProductionRun, assetId: string, applicable: FilmScope = { episodeNos: [], sceneIds: [], shotIds: [] }, dependencies: FilmArtifact[] = []) {
  return adopt(run, { key: `asset_definition:${assetId}`, kind: "asset_definition", content: { assetId, kind: "character", name: assetId,
    description: "fixture reference", imagePrompt: "fixture", characterId: "hero", sceneIds: applicable.sceneIds }, scope: applicable, dependencies: dependencies.map(ref), validation }, "assets");
}
async function assetsRequest(run: FilmProductionRun, executor: DefaultFilmProductionExecutor): Promise<FilmExecutionRequest> {
  const operation = await executor.plan({ run, stage: "assets", artifacts: filmCurrentArtifacts(run), instruction: run.rework?.instruction ?? null });
  const req = request(run, "image", operation.operationKey);
  req.stage = "assets"; req.operation = operation; req.instruction = run.rework?.instruction ?? null;
  Object.assign(req.call, { stage: "assets", operation, kind: operation.kind, inputHash: filmHash(operation), maximumAmount: operation.maximumAmount ?? null, currency: operation.currency ?? null });
  return req;
}
function production(store: FilmObjectStore, providerOutput?: MediaProviderOutput, imageConfiguration: Partial<RealMediaConfiguration> = {}) {
  const calls: MediaGenerationRequest[] = [], authorize = vi.fn(async () => undefined), locks = new Map<string, Record<string, unknown>>(); let enabled = true;
  const cipherRuntime = new ServerRealMediaRuntime(workspaceId, { REAL_MEDIA_ENABLED: "true", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 5).toString("base64") }, true);
  const config = (capability: "image.generate" | "audio.tts"): RealMediaConfiguration => ({ id: capability === "image.generate" ? "bfa0d13b-fcce-4d68-a76f-8e949adcc66e" : "d2dfe4bc-71a1-4e7b-9fb2-df213ebd1809",
    version: "fixture-v1", providerKey: "dashscope-media", capability, model: capability === "image.generate" ? "qwen-image-3.0" : "qwen3-tts-flash", region: "beijing",
    credentialRef: "env:dashscope-media", credentialVersion: "fixture-v1", priceVersion: "fixture-v1", currency: "CNY", unitPrice: "0.001", maximumOperationAmount: "10", unitType: capability === "image.generate" ? "image" : "character",
    parameters: capability === "image.generate" ? {} : { voice: "Cherry" }, enabled: true, queryAllowed: true,
    ...(capability === "image.generate" ? imageConfiguration : {}) });
  const adapter: MediaProviderAdapter = { providerKey: config("image.generate").providerKey, capabilities: () => ["image.generate", "audio.tts"],
    async submit(input) { calls.push(input); return { kind: "succeeded", providerRequestId: `fixture-${calls.length}`, outputs: [providerOutput ?? { kind: input.capability === "image.generate" ? "IMAGE" : "AUDIO", retrieval: { kind: "HANDLE", handle: "fixture" } }] }; },
    async inspect() { throw new Error("Synchronous saved receipt must be reused"); }, async resolveOutput(output) {
      if (output.retrieval.kind === "URI" && output.retrieval.uri.startsWith("data:image/png;base64,")) return { uri: output.retrieval.uri };
      throw new Error("Never network in fixture"); } };
  const runtime = { enabled: true, receiptCipher: cipherRuntime.receiptCipher, mediaEnvironment: () => ({}),
    configurationForImageProvider: async () => config("image.generate"), configurationFor: async () => config("audio.tts"), minimaxTtsConfiguration: async () => null,
    minimaxSpeechCatalog: async () => ({ available: false, reasonCode: "SPEECH_PROVIDER_NOT_CONFIGURED", catalogVersion: "none", voices: [] }),
    speechCatalog: async () => ({ available: true, reasonCode: null, catalogVersion: "fixture-v1", voices: [{ voiceId: "Cherry" }] }), adapterFor: async () => adapter };
  const featureConfig = { readBinding: async (feature: string) => enabled ? ({ source: "enabled", feature,
    vendor: feature === "storyboard" && config("image.generate").providerKey === "openai-media" ? "openai" : "bailian",
    model: feature === "storyboard" ? config("image.generate").model : "qwen3-tts-flash", configVersion: "fixture-v1", credentialRef: "fixture", secret: "offline-fixture-key" }) : null,
    rememberLock: async (lock: Record<string, unknown>) => { locks.set(String(lock.taskId), lock); }, credentialForTask: async (_f: string, _w: string, id: string) => { const lock = locks.get(id); return lock ? { ...lock, apiKey: "offline-fixture-key", versionId: "fixture-v1" } : null; }, recordExecution: async () => undefined };
  const p = new FilmMediaProduction({ workspaceId, objects: store, workDir, mediaWorkerRoot: resolve("../../services/media-worker/src"),
    mediaRuntime: runtime as never, runtimeFactory: () => runtime as never, featureConfig: featureConfig as never, authorizeOperation: authorize,
    downloadOutput: async output => providerOutput ? filmDownloadOutput(output, adapter) : output.kind === "IMAGE" ? image : audio });
  return { port: p, calls, authorize, config, featureConfig, adapter, disable() { enabled = false; } };
}
const openAiImageProfile: Partial<RealMediaConfiguration> = { providerKey: "openai-media", model: "gpt-image-2.5-sunburst", region: "image.example.test",
  credentialRef: "env:openai-media", currency: "USD", parameters: { baseUrl: "https://image.example.test", quality: "max", size: "1024x1536" } };
/** Existing locked snapshots deliberately bypass new-start validation; recovery must not replace their configuration. */
async function legacyImageConfiguration(gen: ReturnType<typeof production>, run: FilmProductionRun) {
  const binding = (await gen.featureConfig.readBinding("storyboard"))!;
  await gen.featureConfig.rememberLock({ workspaceId, projectId, taskId: `${run.id}:media:image`, feature: "storyboard", versionId: binding.configVersion,
    vendor: binding.vendor, model: binding.model, credentialRef: binding.credentialRef });
  return { image: { configuration: gen.config("image.generate"), binding: { vendor: binding.vendor, model: binding.model,
    configVersion: binding.configVersion, credentialRef: binding.credentialRef } } };
}
async function imageOutput(width: number, height: number): Promise<MediaProviderOutput> {
  const path = join(workDir, `frame-${randomUUID()}.png`);
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=blue:s=${width}x${height}`, "-frames:v", "1", "-threads", "1", "-c:v", "png", path]);
  return { kind: "IMAGE", retrieval: { kind: "URI", uri: `data:image/png;base64,${(await readFile(path)).toString("base64")}` } };
}
async function coverageVideo(videoSeconds: number, audioSeconds: number, gap = false, contentType: "video/mp4" | "video/webm" = "video/mp4") {
  const path = join(workDir, `coverage-${randomUUID()}.${contentType === "video/mp4" ? "mp4" : "webm"}`);
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=blue:s=90x160:r=25:d=${videoSeconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${audioSeconds}`,
    ...(gap ? ["-vf", "select=lt(t\\,0.5)+gte(t\\,14.5)", "-fps_mode", "vfr"] : []),
    "-c:v", contentType === "video/mp4" ? "libx264" : "libvpx-vp9", "-threads", "1", "-pix_fmt", "yuv420p",
    "-c:a", contentType === "video/mp4" ? "aac" : "libopus", path], { timeout: 30000 });
  return path;
}
async function scene(autoPostprocess = true, shotDurationMs = 1000) {
  const obj = objects(), gen = production(obj.store);
  const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "离线夹具", policy: { maximumAmount: "20", autoPostprocess } }) });
  adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
  const shots: FilmShot[] = [1, 2].map(n => ({ shotId: `s${n}`, sceneId: "scene1", episodeNo: 1, shotNo: n, title: `镜头 ${n}`, purpose: "fixture", durationMs: shotDurationMs,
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
      scriptArtifactId: script.id, planningArtifactId: plan.id, actingArtifactId: acting.id, templateVersion: "generic.image-to-video.v1", referenceRole: "first-frame", aspectRatio: "9:16", durationMs: shotDurationMs,
      audioPolicy: "replace-dialogue", observedImage: "fixture actual image", continuityEvidence: ["fixture"], conflicts: [], text: "Use this actual first frame", inputMode: "verified-image-bytes" },
      dependencies: [ref(frame), ref(plan), ref(script), ref(acting)], validation });
    entries.push({ shot, shotRevisionId: plan.id, frameArtifactId: frame.id, frameSha256: object.checksumSha256, promptArtifactId: prompt.id, promptContentHash: prompt.contentHash,
      imageFile: `frames/${shot.shotId}.png`, promptFile: `prompts/${shot.shotId}.txt` });
  }
  const dependencies = run.artifacts.filter(a => ["frame", "video_prompt"].includes(a.kind)).map(ref);
  const body = { schema: "ads.external-video-package.v1" as const, packageId: randomUUID(), runId: run.id, projectId, runGeneration: run.generation,
    createdAt: new Date().toISOString(), aspectRatio: "9:16" as const, audioPolicy: "replace-dialogue" as const,
    units: [{ unitId: "scene1_unit_1", shots: shots.map((s, i) => ({ shotId: s.shotId, shotRevisionId: plan.id, startMs: i * shotDurationMs, endMs: (i + 1) * shotDurationMs })), durationMs: shots.length * shotDurationMs }], dependencies, shots: entries };
  const pack = adopt(run, { key: "video_package:scene1", kind: "video_package", content: { ...body, manifestHash: filmHash(body) }, dependencies, validation });
  run.state = "WAITING_EXTERNAL_VIDEO"; run.currentStage = null;
  const coreStore = new InMemoryFilmProductionStore(); coreStore.runs.set(run.id, structuredClone(run));
  const scheduled = vi.fn((_work: () => Promise<void>) => undefined);
  const core = new FilmProductionService({ workspaceId, store: coreStore, executor: { ready: async () => ({ ready: true, blockers: [] }), plan: async () => { throw new Error("not used"); }, execute: async () => { throw new Error("not used"); } }, enabled: true, schedule: scheduled });
  const uploads = new UploadStore(), service = new FilmMediaService({ workspaceId, core, store: uploads, objects: obj.store, workDir });
  return { run, shots, plan, pack, coreStore, core, uploads, service, obj, gen, scheduled };
}
async function frameRegenerationScene(imagePrompt: string, providerOutput?: MediaProviderOutput) {
  const obj = objects(), gen = production(obj.store, providerOutput);
  const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "Frame regeneration boundary", policy: { maximumAmount: "20", autoAccept: false } }) });
  adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
  const shot: FilmShot = { shotId: "frame_shot", sceneId: "frame_scene", episodeNo: 1, shotNo: 1, title: "Opening", purpose: "Introduce the room", durationMs: 1000,
    imagePrompt, action: "The person turns", camera: "Fixed medium shot", environment: "Daylight", characterIds: ["hero"],
    dialogue: [{ lineId: "frame_line", characterId: "hero", text: "你好" }] };
  const scope = { episodeNos: [1], sceneIds: [shot.sceneId], shotIds: [shot.shotId] };
  const script = adopt(run, { key: `screenplay_scene:${shot.sceneId}`, kind: "screenplay_scene", content: { action: shot.action, dialogue: shot.dialogue }, scope, validation }, "screenplay");
  const acting = adopt(run, { key: `acting_scene:${shot.sceneId}`, kind: "acting_scene", content: { action: "Turn slowly" }, scope, validation }, "acting");
  adopt(run, { key: "shot_plan:1", kind: "shot_plan", content: { shots: [shot] }, scope, validation });
  const source = adopt(run, { key: `shot:${shot.shotId}`, kind: "shot", content: { ...shot }, scope, dependencies: [ref(script), ref(acting)], validation });
  const checksumSha256 = filmSha256(image), objectKey = filmObjectKey({ workspaceId, projectId, runId: run.id }, randomUUID(), checksumSha256, "png");
  await obj.store.put({ key: objectKey, bytes: image, contentType: "image/png", checksumSha256, ifNoneMatch: "*" });
  const oldFrame = adopt(run, { key: `frame:${shot.shotId}`, kind: "frame", content: { shotId: shot.shotId,
    object: { objectKey, checksumSha256, byteSize: image.length, mimeType: "image/png", width: 90, height: 160 } }, scope, dependencies: [ref(source)], validation });
  run.state = "WAITING_EXTERNAL_VIDEO"; run.currentStage = null;
  const send = vi.fn<FilmModelPort["send"]>(async () => { throw new Error("Frame rerender must not add a text or vision call before adoption"); });
  const executor = new DefaultFilmProductionExecutor({ ready: async () => ({ ready: true, blockers: [] }), freeze: async () => ({}), send }, gen.port);
  const store = new InMemoryFilmProductionStore(); store.runs.set(run.id, structuredClone(run));
  const core = new FilmProductionService({ workspaceId, store, executor, enabled: true, schedule: () => undefined });
  const service = new FilmMediaService({ workspaceId, core, store: new UploadStore(), objects: obj.store, workDir });
  return { run, shot, source, oldFrame, gen, send, core, service };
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
  it.each(["automatic", "manual-policy", "user-paused"] as const)("reconciles the final published upload against a concurrent candidate save with %s postprocessing", async mode => {
    const s = await scene(mode !== "manual-policy"), change = s.uploads.change.bind(s.uploads);
    let interleaved: FilmProductionRun | null = null;
    vi.spyOn(s.uploads, "change").mockImplementation(async (scope, id, mutate) => {
      const result = await change(scope, id, mutate);
      if (result.state === "READY" && result.uploadPath === null && !interleaved) {
        const published = (await s.core.get(projectId, s.run.id)).run;
        expect(published.state).toBe("WAITING_EXTERNAL_VIDEO");
        const script = published.artifacts.find(a => a.kind === "screenplay" && a.current)!;
        interleaved = (await s.core.reviseArtifact(projectId, s.run.id, script.id,
          { expectedVersion: published.rowVersion, content: { ...script.content, body: "Another tab saved a candidate" } })).run;
        if (mode === "user-paused") interleaved = (await s.core.pause(projectId, s.run.id, { expectedVersion: interleaved.rowVersion })).run;
      }
      return result;
    });
    const { upload } = await s.service.createUpload(projectId, s.run.id, { expectedVersion: s.run.rowVersion, packageArtifactId: s.pack.id,
      manifestHash: s.pack.content.manifestHash, unitId: "scene1_unit_1", fileName: "fixture.mp4", byteSize: video.length, contentType: "video/mp4" }, "concurrent-ready");
    await s.service.putUpload(projectId, s.run.id, upload.id, createReadStream(join(workDir, "fixture.mp4")), { contentType: "video/mp4", contentLength: String(video.length) });
    const completed = await s.service.completeUpload(projectId, s.run.id, upload.id, "concurrent-complete");
    expect(interleaved).not.toBeNull(); expect(completed.upload.state).toBe("READY");
    expect(completed.run).toMatchObject({ state: mode === "automatic" ? "POSTPROCESSING" : "PAUSED", currentStage: "postprocess" });
    expect(completed.run.rowVersion).toBeGreaterThan(interleaved!.rowVersion);
    expect(completed.run.artifacts.find(a => a.content.body === "Another tab saved a candidate")).toMatchObject({ current: false, adoption: null });
    if (mode === "user-paused") expect(completed.run.blockers[0]?.code).toBe("FILM_USER_PAUSED");
    if (mode === "manual-policy") expect(completed.run.blockers[0]?.code).toBe("FILM_POSTPROCESS_PAUSED");
    const replay = await s.service.completeUpload(projectId, s.run.id, upload.id, "concurrent-complete");
    expect(replay.run.state).toBe(completed.run.state);
    expect(replay.run.artifacts.filter(a => a.kind === "external_video")).toHaveLength(1);
    expect(s.scheduled).toHaveBeenCalledTimes(mode === "automatic" ? 1 : 0);
    expect(s.gen.calls).toHaveLength(2); expect(replay.run.callsUsed).toBe(0);
    expect(s.obj.putFile.mock.calls.filter(([input]) => input.key.endsWith(".mp4"))).toHaveLength(1);
  }, 30000);
  it.each(["frame", "prompt"] as const)("retains a new manual %s as a candidate beside a human-approved current source under autoAccept", async kind => {
    const s = await scene(), before = (await s.core.get(projectId, s.run.id)).run;
    const key = `${kind === "frame" ? "frame" : "video_prompt"}:s1`, previous = before.artifacts.find(a => a.key === key && a.current)!;
    const protectedRun = (await s.core.acceptArtifact(projectId, s.run.id, previous.id, { expectedVersion: before.rowVersion,
      expectedCurrentArtifactId: previous.id, contentHash: previous.contentHash })).run;
    let saved: FilmProductionRun;
    if (kind === "prompt") {
      const frame = protectedRun.artifacts.find(a => a.key === "frame:s1" && a.current)!;
      saved = (await s.service.editPrompt(projectId, s.run.id, "s1", { expectedVersion: protectedRun.rowVersion, frameArtifactId: frame.id,
        frameSha256: (frame.content.object as FilmMediaObject).checksumSha256, text: "A deliberate manual prompt revision" })).run;
    } else {
      const checksumSha256 = filmSha256(image), assetId = randomUUID(), object: FilmMediaObject = {
        objectKey: `uploads/${workspaceId}/${projectId}/${assetId}/${checksumSha256}.png`, checksumSha256, byteSize: image.length, mimeType: "image/png", width: 90, height: 160 };
      await s.obj.store.put({ key: object.objectKey, bytes: image, contentType: object.mimeType, checksumSha256, ifNoneMatch: "*" });
      const service = new FilmMediaService({ workspaceId, core: s.core, store: s.uploads, objects: s.obj.store, workDir, uploadedAsset: async () => ({ ...object }) });
      saved = (await service.replaceFrame(projectId, s.run.id, "s1", { expectedVersion: protectedRun.rowVersion, assetId })).run;
    }
    const candidate = saved.artifacts.at(-1)!;
    expect(saved.input.policy.autoAccept).toBe(true);
    expect(saved).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", currentStage: null, blockers: [], generation: protectedRun.generation });
    expect(candidate).toMatchObject({ key, current: false, stale: false, acceptance: "validated", source: "external", adoption: null, validation: { status: "passed" } });
    expect(saved.artifacts.find(a => a.id === previous.id)).toEqual(protectedRun.artifacts.find(a => a.id === previous.id));
    expect(saved.artifacts.find(a => a.id === s.pack.id)).toMatchObject({ current: true, stale: false });
    expect((await s.service.view(projectId, s.run.id)).shots[0]![kind === "frame" ? "frame" : "prompt"]?.artifactId).toBe(previous.id);
    expect(s.scheduled).not.toHaveBeenCalled();
    const adopted = (await s.core.acceptArtifact(projectId, s.run.id, candidate.id, { expectedVersion: saved.rowVersion,
      expectedCurrentArtifactId: previous.id, contentHash: candidate.contentHash })).run;
    expect(adopted).toMatchObject({ state: "NEEDS_ATTENTION", currentStage: "cinedance", generation: protectedRun.generation + 1 });
    expect(adopted.artifacts.find(a => a.id === candidate.id)).toMatchObject({ current: true, acceptance: "human_approved", adoption: { mode: "human" } });
    expect(adopted.artifacts.find(a => a.id === s.pack.id)).toMatchObject({ current: false, stale: true });
    expect(s.gen.calls).toHaveLength(2); expect(s.scheduled).not.toHaveBeenCalled();
  }, 30000);
  it("blocks the incompatible frozen OpenAI 2:3 profile in readiness and before authorizing or creating a new film run", async () => {
    const obj = objects(), gen = production(obj.store, undefined, openAiImageProfile), store = new InMemoryFilmProductionStore();
    const unused = vi.fn(async () => { throw new Error("No model dispatch is authorized"); }), authorizeStart = vi.fn(async () => undefined);
    const core = new FilmProductionService({ workspaceId, store, enabled: true, authorizeStart, schedule: () => undefined,
      executor: new DefaultFilmProductionExecutor({ ready: async () => ({ ready: true, blockers: [] }), freeze: unused, send: unused }, gen.port) });
    await expect(gen.port.ready()).resolves.toMatchObject({ ready: false, blockers: [{ code: "FILM_IMAGE_PROFILE_UNSUPPORTED" }] });
    await expect(core.start(projectId, { idea: "fixture", settings: { aspectRatio: "9:16" } },
      { actorId: "creator", traceId: "fixture", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "FILM_EXECUTOR_UNAVAILABLE" });
    expect(store.runs.size).toBe(0); expect(authorizeStart).not.toHaveBeenCalled(); expect(unused).not.toHaveBeenCalled(); expect(gen.calls).toHaveLength(0);
  });
  it.each([
    { aspectRatio: "16:9", profile: {}, code: "FILM_ASPECT_RATIO_UNSUPPORTED" },
    { aspectRatio: "1:1", profile: {}, code: "FILM_ASPECT_RATIO_UNSUPPORTED" },
    { aspectRatio: "9:16", profile: openAiImageProfile, code: "FILM_IMAGE_PROFILE_UNSUPPORTED" },
    { aspectRatio: "9:16", profile: { parameters: { size: "1280*720" } }, code: "FILM_IMAGE_PROFILE_UNSUPPORTED" },
  ])("rejects $aspectRatio / $code at freeze, quote and direct old-run dispatch without supplier or quota calls", async ({ aspectRatio, profile, code }) => {
    const obj = objects(), gen = production(obj.store, undefined, profile), run = newFilmRun({ workspaceId, projectId, actorId: "creator", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ idea: "legacy fixture", settings: { aspectRatio } }) });
    await expect(gen.port.freeze(run)).rejects.toMatchObject({ code });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await legacyImageConfiguration(gen, run) }, validation }, "synopsis");
    const source = assetDefinition(run, "reference"), before = structuredClone(run);
    await expect(gen.port.quote(run, "image", {})).rejects.toMatchObject({ code });
    await expect(gen.port.image(request(run, "image", "asset_image:reference", [source]),
      { key: "asset_image:reference", assetId: "reference", prompt: "fixture" })).rejects.toMatchObject({ name: "FilmNotSentError", code });
    expect(gen.calls).toHaveLength(0); expect(gen.authorize).not.toHaveBeenCalled(); expect(run).toEqual(before); expect(obj.values.size).toBe(0);
  });
  it.each([[96, 144], [160, 90], [96, 96]])("does not adopt or package a real %i x %i image returned for a 9:16 shot; the paid receipt remains recoverable", async (width, height) => {
    const s = await frameRegenerationScene("fixture", await imageOutput(width!, height!));
    const started = await s.service.regenerate(projectId, s.run.id, s.shot.shotId, { expectedVersion: s.run.rowVersion, kind: "image" });
    await s.core.drive(projectId, s.run.id); await s.core.drive(projectId, s.run.id);
    const failed = (await s.core.get(projectId, s.run.id)).run;
    expect(failed.state).toBe("NEEDS_ATTENTION"); expect(failed.calls).toHaveLength(1);
    expect(failed.calls[0]).toMatchObject({ state: "rejected", errorCode: "FILM_FRAME_ASPECT_RATIO_INVALID", providerRequestId: "fixture-1",
      checkpoint: { schema: "ads.film-provider-receipt.v1", receiptObject: { mimeType: "application/octet-stream" } } });
    expect(failed.artifacts.some(a => a.generation === started.run.generation && ["frame", "video_package"].includes(a.kind))).toBe(false);
    await s.core.maintain(); expect(s.gen.calls).toHaveLength(1); expect(s.send).not.toHaveBeenCalled();
  }, 30000);
  it("queries an old incompatible OpenAI receipt after disable, rejects its actual 2:3 frame and never resubmits or changes the frozen run", async () => {
    const output = await imageOutput(96, 144), obj = objects(), gen = production(obj.store, output, openAiImageProfile);
    const run = newFilmRun({ workspaceId, projectId, actorId: "creator", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "legacy OpenAI receipt" }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await legacyImageConfiguration(gen, run) }, validation }, "synopsis");
    const req = request(run, "image", "frame:legacy"); req.call.providerRequestId = "original-image-request";
    req.call.checkpoint = { schema: "ads.film-provider-receipt.v1", kind: "image", metadata: { key: "frame:legacy", shotId: "legacy", episodeNo: 1, sceneId: "scene1" }, configuration: gen.config("image.generate") };
    const inspect = vi.spyOn(gen.adapter, "inspect").mockResolvedValue({ state: "SUCCEEDED", outputs: [output], responseHash: "a".repeat(64), normalizedEventKey: "original-receipt", observedAt: new Date().toISOString() });
    const before = structuredClone(run); gen.disable();
    const pending = await gen.port.poll(req); if (pending.outcome !== "pending") throw new Error("Saved receipt expected"); req.call.checkpoint = pending.checkpoint;
    await expect(gen.port.poll(req)).resolves.toMatchObject({ outcome: "rejected", code: "FILM_FRAME_ASPECT_RATIO_INVALID", providerRequestId: "original-image-request", checkpoint: pending.checkpoint });
    expect(inspect).toHaveBeenCalledExactlyOnceWith("original-image-request"); expect(gen.calls).toHaveLength(0); expect(gen.authorize).not.toHaveBeenCalled();
    expect([...obj.values.keys()].every(key => key.endsWith(".bin"))).toBe(true); expect(run).toEqual(before);
  });
  it("measures replacement image bytes before adoption, refuses three wrong ratios despite forged dimensions, and keeps the exact valid upload", async () => {
    const s = await scene(), before = (await s.core.get(projectId, s.run.id)).run, append = vi.spyOn(s.core, "appendExternalArtifacts");
    let uploaded: FilmMediaObject;
    const service = new FilmMediaService({ workspaceId, core: s.core, store: s.uploads, objects: s.obj.store, workDir, uploadedAsset: async () => ({ ...uploaded }) });
    for (const [width, height] of [[96, 144], [160, 90], [96, 96], [90, 160]]) {
      const output = await imageOutput(width!, height!); if (output.retrieval.kind !== "URI") throw new Error("URI fixture expected");
      const bytes = Buffer.from(output.retrieval.uri.split(",")[1]!, "base64"), checksumSha256 = filmSha256(bytes), assetId = randomUUID();
      uploaded = { objectKey: `uploads/${workspaceId}/${projectId}/${assetId}/${checksumSha256}.png`, checksumSha256, byteSize: bytes.length,
        mimeType: "image/png", width: 90, height: 160 };
      await s.obj.store.put({ key: uploaded.objectKey, bytes, contentType: uploaded.mimeType, checksumSha256, ifNoneMatch: "*" });
      const input = { expectedVersion: before.rowVersion, assetId };
      if (width !== 90) {
        await expect(service.replaceFrame(projectId, s.run.id, s.shots[0]!.shotId, input)).rejects.toMatchObject({ code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
        expect(append).not.toHaveBeenCalled(); expect((await s.core.get(projectId, s.run.id)).run).toEqual(before);
      } else {
        const result = await service.replaceFrame(projectId, s.run.id, s.shots[0]!.shotId, input);
        expect(result.run.artifacts.find(a => a.current && a.key === `frame:${s.shots[0]!.shotId}`)?.content.object).toEqual(uploaded);
        expect(s.obj.values.get(uploaded.objectKey)).toEqual(bytes); expect(append).toHaveBeenCalledTimes(1);
      }
    }
    expect(s.gen.calls).toHaveLength(2);
  }, 30000);
  it("keeps a historical wrong-ratio frame readable but blocks editing its prompt or downloading a falsely labelled package", async () => {
    const s = await scene(), stored = s.coreStore.runs.get(s.run.id)!, frame = stored.artifacts.find(a => a.key === "frame:s1")!;
    Object.assign(frame.content.object as object, { width: 1024, height: 1536 });
    const before = structuredClone(stored), prompt = stored.artifacts.find(a => a.key === "video_prompt:s1")!;
    const view = await s.service.view(projectId, s.run.id);
    expect(view.shots[0]).toMatchObject({ state: "stale", frame: { artifactId: frame.id }, prompt: { stale: true } });
    await expect(s.service.editPrompt(projectId, s.run.id, "s1", { expectedVersion: stored.rowVersion, frameArtifactId: frame.id,
      frameSha256: (frame.content.object as FilmMediaObject).checksumSha256, text: prompt.content.text })).rejects.toMatchObject({ code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
    await expect(s.service.downloadPackage(projectId, s.run.id, s.pack.id)).rejects.toMatchObject({ code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
    expect((await s.core.get(projectId, s.run.id)).run).toEqual(before); expect(s.gen.calls).toHaveLength(2);
  });
  it.each([1900, 2000])("rerenders an accepted %i UTF-16 prompt byte-for-byte through the actual media submit and receipt layers", async (length) => {
    const original = `  ${"镜".repeat(length - 6)}🎬\n `, s = await frameRegenerationScene(original);
    expect(original.length).toBe(length);
    const started = await s.service.regenerate(projectId, s.run.id, s.shot.shotId, { expectedVersion: s.run.rowVersion, kind: "image" });
    expect(started.run.rework?.instruction).toBe(FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION);
    await s.core.drive(projectId, s.run.id);
    const submitted = (await s.core.get(projectId, s.run.id)).run;
    expect(submitted.calls).toHaveLength(1); expect(submitted.calls[0]).toMatchObject({ kind: "image", state: "pending",
      operation: { metadata: { shotId: s.shot.shotId, regeneration: { mode: "rerender", instruction: FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION } } } });
    expect(submitted.calls[0]!.operation.dependencies).toContainEqual(ref(s.source));
    expect(s.gen.calls).toHaveLength(1); expect(s.gen.calls[0]!.inputSnapshot).toMatchObject({ sourceText: original });
    await s.core.drive(projectId, s.run.id);
    const ready = (await s.core.get(projectId, s.run.id)).run, candidate = ready.artifacts.find(a => a.kind === "frame" && a.generation === started.run.generation)!;
    expect(ready.state).toBe("NEEDS_ATTENTION"); expect(candidate.validation.status).toBe("passed"); expect(candidate.dependencies).toContainEqual(ref(s.source));
    const adopted = await s.core.acceptArtifact(projectId, s.run.id, candidate.id, { expectedVersion: ready.rowVersion,
      expectedCurrentArtifactId: s.oldFrame.id, contentHash: candidate.contentHash });
    expect(adopted.run.artifacts.find(a => a.id === candidate.id)?.current).toBe(true);
    expect(adopted.run.rework).toBeNull();
    expect(adopted.run.calls[0]!.operation.metadata?.regeneration).toEqual({ mode: "rerender", instruction: FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION });
    expect(adopted.run.artifacts.find(a => a.id === s.source.id)).toMatchObject({ current: true, contentHash: s.source.contentHash, content: s.shot });
    expect(s.gen.calls).toHaveLength(1); expect(s.send).not.toHaveBeenCalled();
  }, 30000);
  it("sends a custom image change in full with the accepted prompt and all locked shot constraints", async () => {
    const s = await frameRegenerationScene("A person in a blue coat stands in a room."), instruction = "把主光调暖，保留人物身份与对白。";
    await s.service.regenerate(projectId, s.run.id, s.shot.shotId, { expectedVersion: s.run.rowVersion, kind: "image", instruction });
    await s.core.drive(projectId, s.run.id);
    const run = (await s.core.get(projectId, s.run.id)).run, prompt = (s.gen.calls[0]!.inputSnapshot as { sourceText: string }).sourceText;
    expect(run.calls[0]).toMatchObject({ state: "pending", operation: { metadata: { regeneration: { mode: "modify", instruction } } } });
    expect(prompt.length).toBeLessThanOrEqual(2000); expect(prompt).toContain(s.shot.imagePrompt); expect(prompt).toContain(instruction);
    expect(prompt).toContain("修改要求不能覆盖这些来源约束");
    expect(JSON.parse(prompt.split("当前镜头来源：")[1]!)).toEqual({ shotId: s.shot.shotId, sceneId: s.shot.sceneId, episodeNo: s.shot.episodeNo,
      characterIds: s.shot.characterIds, action: s.shot.action, camera: s.shot.camera, environment: s.shot.environment, dialogue: s.shot.dialogue });
    expect(run.calls[0]!.operation.dependencies).toContainEqual(ref(s.source)); expect(s.gen.calls).toHaveLength(1); expect(s.send).not.toHaveBeenCalled();
  }, 30000);
  it("blocks oversized custom UTF-16 input before any supplier send and accepts new shorter instructions without repeating the failed operation", async () => {
    const s = await frameRegenerationScene("A person in a blue coat stands in a room."), imageCall = vi.spyOn(s.gen.port, "image"), oversized = "🎬".repeat(1000);
    await s.service.regenerate(projectId, s.run.id, s.shot.shotId, { expectedVersion: s.run.rowVersion, kind: "image", instruction: oversized });
    await s.core.drive(projectId, s.run.id);
    const blocked = (await s.core.get(projectId, s.run.id)).run, prompt = imageCall.mock.calls[0]![1].prompt;
    expect(prompt).toContain(oversized); expect(prompt.length).toBeGreaterThan(2000); expect([...prompt].length).toBeLessThan(2000);
    expect(blocked.state).toBe("NEEDS_ATTENTION"); expect(blocked.callsUsed).toBe(0);
    expect(blocked.calls[0]).toMatchObject({ state: "rejected", errorCode: "FILM_NOT_SENT", providerRequestId: null,
      checkpoint: { reasonCode: "FILM_MEDIA_INPUT_LIMIT" }, operation: { metadata: { regeneration: { mode: "modify", instruction: oversized } } } });
    expect(blocked.blockers[0]?.message).toContain(`合计长度为 ${prompt.length}`);
    expect(blocked.blockers[0]?.message).toContain("上限为 2000"); expect(blocked.blockers[0]?.message).toContain("缩短修改意见");
    expect(blocked.blockers[0]?.message).toContain("上传替换图"); expect(blocked.artifacts.find(a => a.id === s.oldFrame.id)?.current).toBe(true);
    expect(s.gen.calls).toHaveLength(0); expect(s.gen.authorize).not.toHaveBeenCalled();
    const instruction = "把主光调暖。", restarted = await s.service.regenerate(projectId, s.run.id, s.shot.shotId, { expectedVersion: blocked.rowVersion, kind: "image", instruction });
    expect(restarted.run.generation).toBe(blocked.generation + 1);
    await s.core.drive(projectId, s.run.id); await s.core.drive(projectId, s.run.id);
    const ready = (await s.core.get(projectId, s.run.id)).run, candidate = ready.artifacts.find(a => a.kind === "frame" && a.generation === restarted.run.generation)!;
    expect(ready.calls).toHaveLength(2); expect(ready.calls[1]).toMatchObject({ state: "answered", errorCode: null, operationKey: blocked.calls[0]!.operationKey,
      operation: { metadata: { regeneration: { mode: "modify", instruction } } } });
    expect(ready.calls[1]!.inputHash).not.toBe(blocked.calls[0]!.inputHash); expect(ready.callsUsed).toBe(1);
    expect(candidate.validation.status).toBe("passed"); expect(s.gen.calls).toHaveLength(1); expect(s.gen.calls[0]!.inputSnapshot).toMatchObject({ sourceText: expect.stringContaining(instruction) });
    const adopted = await s.core.acceptArtifact(projectId, s.run.id, candidate.id, { expectedVersion: ready.rowVersion,
      expectedCurrentArtifactId: s.oldFrame.id, contentHash: candidate.contentHash });
    expect(adopted.run.artifacts.find(a => a.id === candidate.id)?.current).toBe(true);
    expect(adopted.run.calls.some(c => c.errorCode === "FILM_OPERATION_REPEATED" || c.state === "unknown")).toBe(false); expect(s.send).not.toHaveBeenCalled();
  }, 30000);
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
    expect(delivery.content.subtitlePolicy).toBe("measured-speech");
    const cues = delivery.content.subtitleCues as Array<{ startMs: number; endMs: number }>;
    expect(cues).toHaveLength(2); expect(cues.map(cue => cue.endMs - cue.startMs)).toEqual([280, 280]);
    expect(cues[1]!.startMs - cues[0]!.startMs).toBe(1000);
    const path = join(workDir, "result.mp4"); await writeFile(path, s.obj.values.get(object.objectKey)!);
    const probe = await filmValidateVideo(path, { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "9:16" }); expect(probe.decoded).toBe(true); expect(probe.hasAudio).toBe(true);
    const timeline = JSON.parse((await execute("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "json", path])).stdout) as { packets: Array<{ pts_time: string }> };
    const frames = timeline.packets.map(packet => Number(packet.pts_time) * 1000).sort((a, b) => a - b);
    expect(frames.length).toBeGreaterThanOrEqual(50); expect(frames.every(Number.isFinite)).toBe(true);
    // Two one-second shots at the fixed 25fps render rate. Compare final presentation times,
    // allowing one frame for the single AAC mux origin and burn-in re-encoding quantization.
    for (const [index, cue] of cues.entries()) {
      expect(Math.abs(cue.startMs - frames[index * 25]!)).toBeLessThanOrEqual(40);
      expect(cue.startMs).toBeGreaterThanOrEqual(0); expect(cue.endMs).toBeLessThanOrEqual(object.durationMs);
    }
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
  it("keeps an adopted real delivery when a second session for the same unit completes after preview is ready", async () => {
    const s = await scene();
    const input = { expectedVersion: s.run.rowVersion, packageArtifactId: s.pack.id, manifestHash: s.pack.content.manifestHash,
      unitId: "scene1_unit_1", fileName: "same-unit.mp4", byteSize: video.length, contentType: "video/mp4" };
    const first = (await s.service.createUpload(projectId, s.run.id, input, "first-unit-session")).upload;
    const late = (await s.service.createUpload(projectId, s.run.id, input, "late-unit-session")).upload;
    for (const upload of [first, late]) await s.service.putUpload(projectId, s.run.id, upload.id,
      createReadStream(join(workDir, "fixture.mp4")), { contentType: "video/mp4" });
    const completed = await s.service.completeUpload(projectId, s.run.id, first.id, "first-complete");
    expect(completed.run.state).toBe("POSTPROCESSING");
    const unused = vi.fn(async () => { throw new Error("No additional writing or video generation"); });
    const core = new FilmProductionService({ workspaceId, store: s.coreStore, enabled: true, schedule: () => undefined,
      executor: new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send: unused }, s.gen.port) });
    let preview = completed.run;
    for (let attempt = 0; attempt < 8 && preview.state === "POSTPROCESSING"; attempt++) {
      await core.drive(projectId, s.run.id); preview = (await core.get(projectId, s.run.id)).run;
    }
    expect(preview).toMatchObject({ state: "PREVIEW_READY", currentStage: null });
    const delivery = preview.artifacts.find(a => a.kind === "delivery" && a.current)!;
    expect(delivery).toBeDefined();
    const deliveryObject = delivery.content.object as { objectKey: string };
    const actual = join(workDir, `late-session-delivery-${s.run.id}.mp4`); await writeFile(actual, s.obj.values.get(deliveryObject.objectKey)!);
    expect((await filmValidateVideo(actual, { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "9:16" })).decoded).toBe(true);
    const supplierCalls = s.gen.calls.length;
    const returned = await s.service.completeUpload(projectId, s.run.id, late.id, "late-complete");
    expect(returned.upload.state).toBe("STALE");
    expect(returned.run).toMatchObject({ state: "PREVIEW_READY", currentStage: null, generation: preview.generation, calls: preview.calls });
    expect(returned.run.artifacts.find(a => a.id === delivery.id)).toEqual(delivery);
    expect(returned.run.artifacts.find(a => a.id === completed.upload.videoArtifactId)).toEqual(preview.artifacts.find(a => a.id === completed.upload.videoArtifactId));
    const history = returned.run.artifacts.find(a => a.id === returned.upload.videoArtifactId)!;
    expect(history).toMatchObject({ current: false, stale: true, adoption: null });
    await expect(core.acceptArtifact(projectId, s.run.id, history.id, { expectedVersion: returned.run.rowVersion,
      expectedCurrentArtifactId: completed.upload.videoArtifactId, contentHash: history.contentHash })).rejects.toMatchObject({ code: "FILM_VIDEO_REPLACEMENT_LOCKED" });
    expect((await core.get(projectId, s.run.id)).run).toEqual(returned.run);
    await core.maintain(); expect(s.gen.calls).toHaveLength(supplierCalls); expect(unused).not.toHaveBeenCalled();
    expect(s.gen.calls.every(call => call.capability === "image.generate" || call.capability === "audio.tts")).toBe(true);
  }, 90000);
  it("rejects body overflow and wrong duration/aspect and prevents cross-project image reads", async () => {
    const path = join(workDir, "oversize"); await expect(filmWriteStream((async function* () { yield Buffer.alloc(12); })(), path, 10)).rejects.toThrow();
    await expect(filmValidateVideo(join(workDir, "fixture.mp4"), { workDir }, { contentType: "video/mp4", durationMs: 4000, aspectRatio: "9:16" })).rejects.toThrow("FILM_VIDEO_PROFILE_INVALID");
    await expect(filmValidateVideo(join(workDir, "fixture.mp4"), { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "16:9" })).rejects.toThrow("FILM_VIDEO_PROFILE_INVALID");
    const s = await scene(), frame = s.run.artifacts.find(a => a.kind === "frame")!;
    await expect(filmReadImage(s.obj.store, { workspaceId, projectId: randomUUID(), runId: s.run.id }, frame.content.object as never)).rejects.toThrow("FILM_MEDIA_SOURCE_INVALID");
  }, 30000);
  it.each([
    { label: "one second of picture with fifteen seconds of audio", videoSeconds: 1, audioSeconds: 15, gap: false, code: "FILM_VIDEO_COVERAGE_INVALID" },
    { label: "a 200ms picture shortfall hidden by audio", videoSeconds: 14.8, audioSeconds: 15, gap: false, code: "FILM_VIDEO_COVERAGE_INVALID" },
    { label: "a fourteen-second internal picture gap", videoSeconds: 15, audioSeconds: 15, gap: true, code: "FILM_VIDEO_COVERAGE_INVALID" },
    { label: "overlong audio despite complete picture", videoSeconds: 15, audioSeconds: 30, gap: false, code: "FILM_VIDEO_PROFILE_INVALID" },
  ])("refuses $label without substituting container duration for picture coverage", async ({ videoSeconds, audioSeconds, gap, code }) => {
    const path = await coverageVideo(videoSeconds, audioSeconds, gap);
    await expect(filmValidateVideo(path, { workDir }, { contentType: "video/mp4", durationMs: 15000, aspectRatio: "9:16" })).rejects.toThrow(code);
  }, 30000);
  it.each(["video/mp4", "video/webm"] as const)("accepts normal equal-length decoded picture and audio in %s", async contentType => {
    const path = await coverageVideo(15, 15, false, contentType);
    const probe = await filmValidateVideo(path, { workDir }, { contentType, durationMs: 15000, aspectRatio: "9:16" });
    expect(probe).toMatchObject({ decoded: true, hasAudio: true, width: 90, height: 160 });
    expect(Math.abs(probe.durationMs - 15000)).toBeLessThanOrEqual(250);
  }, 30000);
  it("never publishes a completed upload whose one-second video track is masked by fifteen-second audio", async () => {
    const s = await scene(true, 7500), path = await coverageVideo(1, 15), bytes = await readFile(path);
    const objectWrites = s.obj.putFile.mock.calls.length; // Earlier image-receipt objects are already persisted.
    const { upload } = await s.service.createUpload(projectId, s.run.id, { expectedVersion: s.run.rowVersion, packageArtifactId: s.pack.id,
      manifestHash: s.pack.content.manifestHash, unitId: "scene1_unit_1", fileName: "short-picture.mp4", byteSize: bytes.length, contentType: "video/mp4" }, "short-picture");
    await s.service.putUpload(projectId, s.run.id, upload.id, createReadStream(path), { contentType: "video/mp4", contentLength: String(bytes.length) });
    await expect(s.service.completeUpload(projectId, s.run.id, upload.id, "complete-short-picture")).rejects.toMatchObject({ code: "FILM_VIDEO_COVERAGE_INVALID" });
    expect(s.uploads.records.get(upload.id)).toMatchObject({ state: "FAILED", uploadPath: null, probe: null, videoArtifactId: null });
    const current = (await s.core.get(projectId, s.run.id)).run;
    expect(current.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(current.artifacts.some(a => a.kind === "external_video")).toBe(false);
    expect(s.obj.putFile).toHaveBeenCalledTimes(objectWrites); expect(s.scheduled).not.toHaveBeenCalled(); expect(s.gen.calls).toHaveLength(2);
  }, 30000);
  it("replays a saved paid receipt after admin disable without resubmitting", async () => {
    const obj = objects(), gen = production(obj.store), run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "fixture" }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const definition = assetDefinition(run, "reference"), another = assetDefinition(run, "another");
    const req = request(run, "image", "asset_image:reference", [definition]), result = await gen.port.image(req, { key: "asset_image:reference", prompt: "fixture", assetId: "reference" });
    if (result.outcome !== "pending") throw new Error("pending expected"); req.call.checkpoint = result.checkpoint; req.call.providerRequestId = result.providerRequestId; gen.disable();
    expect((await gen.port.poll(req)).outcome).toBe("answered"); expect(gen.calls).toHaveLength(1);
    await expect(gen.port.image(request(run, "image", "asset_image:another", [another]), { key: "asset_image:another", prompt: "fixture", assetId: "another" })).rejects.toThrow(); expect(gen.calls).toHaveLength(1);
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
      const definition = assetDefinition(run, assetId);
      const req = request(run, "image", `asset_image:${assetId}`, [definition]), result = await gen.port.image(req, { key: `asset_image:${assetId}`, prompt: "fixture", assetId });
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
  it.each([
    { name: "local scene", definitionScope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: [] }, authorizedScope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: [] } },
    { name: "global asset with all frozen episodes authorized", definitionScope: { episodeNos: [], sceneIds: [], shotIds: [] }, authorizedScope: { episodeNos: [1, 2], sceneIds: [], shotIds: [] } },
  ])("builds and adopts an actual replacement image within its exact definition scope: $name", async ({ definitionScope, authorizedScope }) => {
    const obj = objects(), gen = production(obj.store);
    const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ idea: "scoped asset replacement", settings: { episodeCount: 2 }, policy: { maximumAmount: "20" } }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const characters = adopt(run, { key: "characters", kind: "characters", content: { characters: [{ id: "hero", name: "Hero", goal: "discover", background: "clerk",
      appearance: "blue coat", speechStyle: "brief", knowledge: [] }] }, validation }, "characters");
    if (definitionScope.sceneIds.length) adopt(run, { key: "treatment_scene:scene1", kind: "treatment_scene", content: { sceneId: "scene1" }, scope: definitionScope, validation }, "treatment");
    const source = assetDefinition(run, "hero_reference", definitionScope, [characters]);
    adopt(run, { key: "asset_catalog", kind: "asset_catalog", content: { assets: [source.content] }, validation }, "assets");
    const send = vi.fn<FilmModelPort["send"]>(async () => { throw new Error("Asset scope recovery must not send a text model request"); });
    const executor = new DefaultFilmProductionExecutor({ ready: async () => ({ ready: true, blockers: [] }), freeze: async () => ({}), send }, gen.port);
    const initial = await assetsRequest(run, executor), submitted = await executor.execute(initial);
    expect(initial.operation.kind).toBe("image"); if (submitted.outcome !== "pending") throw new Error("pending expected");
    initial.call.checkpoint = submitted.checkpoint; initial.call.providerRequestId = submitted.providerRequestId;
    const first = await executor.poll(initial); if (first.outcome !== "answered") throw new Error("answered expected");
    const oldImage = adopt(run, first.artifacts[0]!, "assets");

    run.generation++; run.currentStage = "assets";
    run.rework = { expectedVersion: run.rowVersion, stage: "assets", instruction: "Adjust the reference within the authorized scope", scope: authorizedScope };
    adopt(run, { key: "asset_catalog", kind: "asset_catalog", content: { assets: [{ ...source.content, description: "updated reference", imagePrompt: "updated fixture" }] }, validation }, "assets");
    const projectionRequest = await assetsRequest(run, executor), projectionResult = await executor.execute(projectionRequest);
    expect(projectionRequest.operation.kind).toBe("local"); if (projectionResult.outcome !== "answered") throw new Error("projection expected");
    expect(projectionResult.artifacts).toHaveLength(1);
    const definition = filmMakeArtifact(run, "assets", projectionResult.artifacts[0]!, new Date().toISOString(), { derived: true });
    run.artifacts.push(definition); filmAdoptArtifact(run, definition.id, source.id, "policy_accepted");
    expect(definition.kind).toBe("asset_definition"); expect(definition.scope).toEqual(definitionScope);
    expect(oldImage.stale).toBe(true); expect(oldImage.current).toBe(false);

    const replacement = await assetsRequest(run, executor), pending = await executor.execute(replacement);
    expect(replacement.operation.kind).toBe("image"); expect(replacement.operation.dependencies).toContainEqual(ref(definition));
    if (pending.outcome !== "pending") throw new Error("pending expected");
    replacement.call.checkpoint = pending.checkpoint; replacement.call.providerRequestId = pending.providerRequestId;
    const result = await executor.poll(replacement); if (result.outcome !== "answered") throw new Error("answered expected");
    const imageDraft = result.artifacts[0]!;
    expect(imageDraft.kind).toBe("asset_image"); expect(imageDraft.scope).toEqual(authorizedScope); expect(imageDraft.dependencies).toContainEqual(ref(definition));
    // Image adoption intentionally uses the ordinary strict scope path, never the derived-projection exemption.
    const imageArtifact = adopt(run, imageDraft, "assets");
    expect(imageArtifact.current).toBe(true); expect(run.rework.scope).toEqual(authorizedScope);
    const saved = imageArtifact.content.object as { objectKey: string; byteSize: number; width: number; height: number };
    expect(obj.values.get(saved.objectKey)?.byteLength).toBe(saved.byteSize); expect(saved).toMatchObject({ width: 90, height: 160 });
    expect(gen.calls).toHaveLength(2); expect(send).not.toHaveBeenCalled();
  }, 30000);
  it.each([
    { name: "shared episodes and scenes", definitionScope: { episodeNos: [1, 2], sceneIds: ["scene1", "scene2"], shotIds: [] } },
    { name: "global asset", definitionScope: { episodeNos: [], sceneIds: [], shotIds: [] } },
    { name: "scene with unresolved episode", definitionScope: { episodeNos: [], sceneIds: ["scene1"], shotIds: [] } },
  ])("rejects a partially authorized asset before any supplier send: $name", async ({ definitionScope }) => {
    const obj = objects(), gen = production(obj.store);
    const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ idea: "scope preflight", settings: { episodeCount: 2 } }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const definition = assetDefinition(run, "shared", definitionScope);
    const authorizedScope = { episodeNos: [1], sceneIds: ["scene1"], shotIds: [] };
    run.rework = { expectedVersion: run.rowVersion, stage: "assets", instruction: "Change only scene1", scope: authorizedScope };
    const req = request(run, "image", "asset_image:shared", [definition]); req.stage = "assets"; req.call.stage = "assets";
    await expect(gen.port.image(req, { key: "asset_image:shared", prompt: "fixture", assetId: "shared" })).rejects.toMatchObject({ name: "FilmNotSentError", code: "FILM_SCOPE_EXCEEDED" });
    expect(gen.calls).toHaveLength(0); expect(gen.authorize).not.toHaveBeenCalled(); expect(run.rework.scope).toEqual(authorizedScope); expect(definition.scope).toEqual(definitionScope);
  });
  it("requires the exact dependency hash before submitting an asset image", async () => {
    const obj = objects(), gen = production(obj.store);
    const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input: filmProductionStartSchema.parse({ idea: "exact scope source" }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const definition = assetDefinition(run, "reference"), req = request(run, "image", "asset_image:reference", [definition]);
    req.operation.dependencies![0]!.contentHash = "0".repeat(64);
    await expect(gen.port.image(req, { key: "asset_image:reference", prompt: "fixture", assetId: "reference" })).rejects.toMatchObject({ name: "FilmNotSentError", code: "FILM_ASSET_SOURCE_INVALID" });
    expect(gen.calls).toHaveLength(0); expect(gen.authorize).not.toHaveBeenCalled();
  });
  it("recovers the original asset definition scope from a paid receipt after its current definition changes", async () => {
    const obj = objects(), gen = production(obj.store);
    const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ idea: "historical scope receipt", settings: { episodeCount: 2 } }) });
    adopt(run, { key: "configuration", kind: "configuration", content: { media: await gen.port.freeze(run) }, validation }, "synopsis");
    const originalScope = { episodeNos: [1], sceneIds: ["scene1"], shotIds: [] }, source = assetDefinition(run, "reference", originalScope);
    const req = request(run, "image", "asset_image:reference", [source]); req.stage = "assets"; req.call.stage = "assets";
    const pending = await gen.port.image(req, { key: "asset_image:reference", prompt: "fixture", assetId: "reference" });
    if (pending.outcome !== "pending") throw new Error("pending expected"); req.call.checkpoint = pending.checkpoint; req.call.providerRequestId = pending.providerRequestId;
    const replacement = assetDefinition(run, "reference", { episodeNos: [2], sceneIds: ["scene2"], shotIds: [] });
    expect(replacement.current).toBe(true); expect(source.current).toBe(false);
    const result = await gen.port.poll(req); if (result.outcome !== "answered") throw new Error("answered expected");
    const draft = result.artifacts[0]!;
    expect(draft.scope).toEqual(originalScope); expect(draft.dependencies).toEqual([ref(source)]); expect(gen.calls).toHaveLength(1);
    expect(() => filmMakeArtifact(run, "assets", draft, new Date().toISOString())).toThrow(expect.objectContaining({ code: "FILM_SOURCE_CHANGED" }));
    const historical = filmMakeArtifact(run, "assets", draft, new Date().toISOString(), { historical: true });
    expect(historical.current).toBe(false); expect(historical.scope).toEqual(originalScope);
  }, 30000);
});
