import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAILIAN_TTS_MODEL, filmProductionStartSchema, type DubbingVoiceOption,
  type FilmExecutionRequest, type FilmShot } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore, runWithStoreCreatorAccess } from "@ai-drama/database";
import { BOOTSTRAP_OPERATOR_OWNER_ID, filmAdoptArtifact, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import { DefaultFilmProductionExecutor, filmSha256, type FilmMediaPort, type FilmObjectStore } from "@ai-drama/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpeechRefusal, type SpeechReservation } from "./bailian-speech-budget";
import { renderBailianTts } from "./bailian-tts-transport";
import { validDubbingUpload, type DubbingTakeRecord, type DubbingVoiceRecord } from "./dubbing-library";
import type { DubbingSqlStore } from "./dubbing-sql";
import { FilmAutoSpeech } from "./film-auto-speech";
import { FilmProductionService } from "./film-production.service";

const male = "xunanchuan_v3.1", female = "longanlingxin_v3.1";
const voices: DubbingVoiceOption[] = [
  { provider: "bailian", voiceId: female, name: "龙安灵心", gender: "female", ageFeeling: "青年",
    traits: ["清亮"], roles: ["女主角"], description: "年轻女声", enabled: true, verified: true },
  { provider: "bailian", voiceId: male, name: "许南川", gender: "male", ageFeeling: "中年",
    traits: ["浑厚", "沉稳"], roles: ["旁白", "父亲"], description: "成熟男声", enabled: true, verified: true },
];
const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function setup(options: { lock?: boolean; previous?: boolean; otherText?: string; otherMs?: number; limit?: number; rework?: boolean } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), "film-speech-"));
  scratch.push(workDir);
  const workspaceId = randomUUID(), projectId = randomUUID(), ownerAccountId = randomUUID();
  const input = filmProductionStartSchema.parse({ idea: "回家", policy: { maximumAmount: "1", autoVideo: true, autoConfigVersion: "offline" } });
  const run = newFilmRun({ workspaceId, projectId, ownerAccountId, actorId: "creator:" + ownerAccountId, input });
  const adminView = { workspaceId: "ws-fixture", revision: 7, enabled: true, generationEnabled: true, recommendationEnabled: true,
    productionAllowed: true, maxCallsPerDay: 100, verification: "passed" as const, keyConfigured: true, source: "console" as const, verifiedAt: null };
  const admin = { view: async () => adminView, runtime: async () => ({ ...adminView, apiKey: "sk-test-only-key" }) };
  const director = { studio: vi.fn(async () => ({ status: 200, body: { engine: "bailian", available: true, generationEnabled: true,
    recommendationEnabled: true, lockEnabled: true, perTaskLimit: options.limit ?? 20, voices } })) };
  const locks: DubbingVoiceRecord[] = options.lock ? [{ characterId: "dad", engine: "bailian", model: BAILIAN_TTS_MODEL,
    voiceId: female, speed: 1.25, locked: true, instruction: "", updatedAt: run.createdAt }] : [];
  let saved: { record: DubbingTakeRecord; wav: Buffer<ArrayBuffer> } | null = null;
  const records = {
    voices: vi.fn(async () => locks),
    adopt: vi.fn<DubbingSqlStore["adopt"]>(async (projectId, input, wav) => {
      const record = { ...input, projectId, id: randomUUID(), checksum: filmSha256(wav), createdAt: run.createdAt };
      saved = { record, wav: Buffer.from(wav) };
      return record;
    }),
    reclaim: vi.fn(async () => saved?.record ?? null),
    readTake: vi.fn(async () => saved),
  };
  const settle = vi.fn(async () => {});
  const reserve = vi.fn<SpeechReservation>(async () => settle);
  const reserveFor = vi.fn(() => reserve);
  const put = vi.fn<FilmObjectStore["put"]>(async () => "created");
  // Run the actual Bailian SSE decoder and WAV encoder against an in-memory response.
  const transport = vi.fn<typeof fetch>(async () => {
    const output = { type: "sentence-synthesis", finish_reason: "stop", audio: { data: Buffer.alloc(24_000, 5).toString("base64") } };
    return new Response("data: " + JSON.stringify({ output }) + "\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const render: typeof renderBailianTts = (config, data, signal) => renderBailianTts(config, data, signal, transport);
  const deps = { workDir, workspaceId, admin, director, records, reserveFor, unitPrice: "0.00014", objects: { put }, render };
  const service = new FilmAutoSpeech(deps);
  const line = { lineId: "l".repeat(120), text: "晚安！", characterId: "dad" };
  const shot: FilmShot = { shotId: "s".repeat(120), sceneId: "home", episodeNo: 1, shotNo: 1, title: "告别", purpose: "结尾",
    imagePrompt: "门口", action: "挥手", camera: "近景", environment: "夜", durationMs: 3000, characterIds: ["dad"], dialogue: [line] };
  if (options.otherText) shot.dialogue.push({ ...line, lineId: "l2", text: options.otherText });
  function adopt(key: string, kind: string, content: Record<string, unknown>) {
    const artifact = filmMakeArtifact(run, "cinedance", { key, kind, content,
      validation: { status: "passed", checks: [{ code: "OK", passed: true, message: "ok" }] } }, run.createdAt);
    artifact.acceptance = "policy_accepted";
    artifact.current = true;
    run.artifacts.push(artifact);
  }
  const config = await service.freeze(run);
  adopt("configuration", "configuration", { media: { tts: config } });
  adopt("characters", "characters", { characters: [{ id: "dad", name: "父亲", speechStyle: "浑厚沉稳" }] });
  adopt("shot:" + shot.shotId, "shot", shot);
  if (options.otherMs) adopt("speech:l2", "speech", { lineId: "l2", durationMs: options.otherMs });
  if (options.previous) adopt("speech:previous", "speech", { characterId: "dad", lineId: "previous", voiceId: female, speed: 0.85 });
  if (options.rework) run.rework = { targetKind: "speech", stage: "cinedance", instruction: "重做这一句", expectedVersion: 1,
    scope: { episodeNos: [], sceneIds: [], shotIds: [shot.shotId] }, lineId: line.lineId, voiceId: male, speed: 1.1 };
  const operation = { ...await service.quote(run, { text: line.text }), operationKey: "speech:" + line.lineId, kind: "tts" as const,
    metadata: { shotId: shot.shotId, lineId: line.lineId },
    dependencies: run.artifacts.map(a => ({ artifactId: a.id, contentHash: a.contentHash })) };
  const call = filmNewCall(run, "postprocess", operation, run.createdAt);
  run.calls.push(call);
  call.state = "submitted";
  const request: FilmExecutionRequest = { run, call, operation, stage: "postprocess", instruction: null, artifacts: run.artifacts };
  const submit = () => service.speech(request, shot, line);
  return { run, request, service, config, adminView, deps, settle, reserve, reserveFor, transport, submit, records, put, call, line, shot };
}

describe("Film automatic dialogue", () => {
  it("freezes a credential-free catalog, quotes Han billing units and archives measured WAV under the project", async () => {
    const f = await setup();
    expect(await f.service.ready()).toEqual({ ready: true, blockers: [] });
    expect(JSON.stringify(f.config)).not.toMatch(/ws-fixture|sk-test|apiKey/);
    expect(f.call).toMatchObject({ maximumAmount: "0.00070000", currency: "CNY" });
    expect(f.transport).not.toHaveBeenCalled();
    const result = await f.submit();
    expect(f.reserveFor).toHaveBeenCalledExactlyOnceWith(100);
    expect(f.reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorId: f.run.actorId, projectId: f.run.projectId,
      key: f.call.id, sample: false, characters: 5 }));
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("sent");
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(f.transport.mock.calls[0]![1]!.body))).toMatchObject({ model: BAILIAN_TTS_MODEL,
      input: { text: f.line.text, voice: male, rate: 1 } });
    const [, record, wav] = f.records.adopt.mock.calls[0]!;
    expect(record).toMatchObject({ lineId: expect.stringMatching(/^film-[a-z0-9]{64}$/),
      adopted: false, engine: "bailian", speechKey: f.call.id, durationMs: 500 });
    expect(validDubbingUpload(wav)).toBe(true);
    expect(f.put).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ifNoneMatch: "*", contentType: "audio/wav" }));
    const object = f.put.mock.calls[0]![0];
    expect(result).toMatchObject({ outcome: "answered", artifacts: [{ key: f.call.operationKey, kind: "speech",
      content: { ...f.line, voiceId: male, speed: 1, recordingLineId: record.lineId, recordingId: expect.any(String),
        object: { objectKey: object.key, mimeType: "audio/wav", durationMs: 500, checksumSha256: filmSha256(object.bytes) } } }] });
    expect(JSON.stringify(result)).not.toMatch(/ws-fixture|sk-test|apiKey/);
  });

  it.each([
    [{ lock: true }, female, 1.25], [{ previous: true }, female, 0.85], [{ lock: true, rework: true }, male, 1.1],
  ] as const)("honors locked voices, adopted lines and only the targeted rework %j", async (options, voiceId, speed) => {
    const f = await setup(options);
    expect(await f.submit()).toMatchObject({ outcome: "answered", artifacts: [{ content: { voiceId, speed } }] });
    expect(JSON.parse(String(f.transport.mock.calls[0]![1]!.body)).input).toMatchObject({ voice: voiceId, rate: speed });
  });

  it.each([[true, false], [false, false], [true, true]])("only replaces a take that fits (video ready %s, overlong %s)", async (videoReady, overlong) => {
    const f = await setup();
    const { run, call, shot, line } = f;
    const first = await f.submit();
    if (first.outcome !== "answered") throw new Error("missing first recording");
    const original = filmMakeArtifact(run, "postprocess", first.artifacts[0]!, run.createdAt);
    run.artifacts.push(original);
    filmAdoptArtifact(run, original.id, null, "policy_accepted");
    call.state = "answered"; call.artifactIds.push(original.id); run.callsUsed = 1;
    run.state = videoReady ? "PREVIEW_READY" : "NEEDS_ATTENTION";
    run.currentStage = videoReady ? null : "postprocess";
    const preview = { episodeNo: 1, object: { mimeType: "video/mp4", checksumSha256: "b".repeat(64), byteSize: 512, objectKey: "offline" } };
    if (videoReady) {
      for (const [kind, key] of [["generated_video", "generated_video:" + shot.shotId], ["delivery", "delivery:1"]] as const) {
        const artifact = filmMakeArtifact(run, "postprocess", { key, kind, content: preview, scope: original.scope,
          dependencies: kind === "delivery" ? [{ artifactId: original.id, contentHash: original.contentHash }] : original.dependencies,
          validation: original.validation }, run.createdAt);
        run.artifacts.push(artifact);
        filmAdoptArtifact(run, artifact.id, null, "policy_accepted");
      }
    }
    const unused = vi.fn(async (): Promise<never> => { throw new Error("unexpected provider call"); });
    const compose = vi.fn<FilmMediaPort["compose"]>(async request => ({ outcome: "answered", completeStage: false, artifacts: [{
      key: "delivery:1", kind: "delivery", content: preview, scope: original.scope, validation: original.validation,
      dependencies: request.operation.dependencies,
    }] }));
    const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send: unused }, {
      ready: unused, freeze: unused, video: unused, image: unused, readImage: unused, poll: unused, compose,
      quote: (r, kind, metadata) => kind === "tts" ? f.service.quote(r, metadata) : unused(),
      speech: f.service.speech.bind(f.service),
    }, true);
    const store = new InMemoryFilmProductionStore();
    await store.create(run, randomUUID());
    const schedule = vi.fn<(work: () => Promise<void>) => void>();
    const service = new FilmProductionService({ store, workspaceId: run.workspaceId, executor, schedule, enabled: true,
      autoVideo: { configVersion: "offline", maximumAmount: "1", maxCalls: 100, currency: "CNY" } });
    const redo = () => service.rework(run.projectId, run.id, { expectedVersion: run.rowVersion, instruction: "换成女声",
      targetKind: "speech", stage: "cinedance", scope: original.scope, lineId: line.lineId, voiceId: female, speed: 1.2 });
    await expect(redo()).rejects.toMatchObject({ code: "FILM_BUDGET_OWNER" });
    await runWithStoreCreatorAccess({ kind: "scoped", actorId: run.actorId, ownerAccountId: run.ownerAccountId }, async () => {
      if (overlong) {
        const output = { type: "sentence-synthesis", finish_reason: "stop", audio: { data: Buffer.alloc(153600, 5).toString("base64") } };
        f.transport.mockResolvedValueOnce(new Response("data: " + JSON.stringify({ output }) + "\n\n", { headers: { "content-type": "text/event-stream" } }));
      }
      const { run: queued } = await redo();
      expect(queued).toMatchObject({ state: "POSTPROCESSING", currentStage: "postprocess", stages: run.stages });
      expect(queued.artifacts.find(a => a.id === original.id)?.current).toBe(true);
      await schedule.mock.calls[0]![0]();
      const revised = (await service.get(run.projectId, run.id)).run;
      const active = revised.artifacts.find(a => a.current && a.key === original.key)!;
      if (overlong) {
        expect(active.id).toBe(original.id);
        expect(revised).toMatchObject({ state: "NEEDS_ATTENTION", callsUsed: 2, rework: null, blockers: [{ code: "FILM_DIALOGUE_TOO_LONG" }] });
        expect(revised.artifacts.find(a => a.key === "delivery:1")).toMatchObject({ current: true, stale: false });
        expect(revised.artifacts.find(a => a.key === original.key && a.revisionNo === 2)).toMatchObject({ current: false, validation: { status: "failed" } });
        expect(compose).not.toHaveBeenCalled();
        expect(f.transport).toHaveBeenCalledTimes(2);
        return;
      }
      expect(active).toMatchObject({ revisionNo: 2, content: { voiceId: female, speed: 1.2 } });
      expect(revised).toMatchObject({ state: videoReady ? "PREVIEW_READY" : "PAUSED", callsUsed: 2, rework: null });
      await service.acceptArtifact(run.projectId, run.id, original.id, { expectedVersion: revised.rowVersion,
        expectedCurrentArtifactId: active.id, contentHash: original.contentHash });
      if (videoReady) await schedule.mock.calls[1]![0]();
      const restored = (await service.get(run.projectId, run.id)).run;
      expect(restored.artifacts.find(a => a.current && a.key === original.key)).toMatchObject({ revisionNo: 3, content: original.content });
      expect(restored).toMatchObject({ state: videoReady ? "PREVIEW_READY" : "PAUSED", callsUsed: 2 });
      expect(restored.calls.filter(c => c.kind === "tts")).toHaveLength(2);
      expect(compose).toHaveBeenCalledTimes(videoReady ? 2 : 0);
      expect(f.reserve).toHaveBeenCalledTimes(2);
      expect(f.transport).toHaveBeenCalledTimes(2);
      expect(unused).not.toHaveBeenCalled();
    });
  });

  it("blocks missing pricing, configuration drift, tampered quotes, cancellation and aliases for another owner without sending", async () => {
    const f = await setup();
    expect(await new FilmAutoSpeech({ ...f.deps, unitPrice: "0" }).ready()).toMatchObject({ ready: false, blockers: [{ code: "FILM_TTS_PRICE_REQUIRED" }] });
    f.adminView.enabled = false;
    expect(await f.service.ready()).toMatchObject({ ready: false });
    f.adminView.enabled = true;
    f.adminView.revision++;
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_TTS_CONFIG_CHANGED" });
    f.adminView.revision--;
    f.call.maximumAmount = "0";
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_TTS_QUOTE_CHANGED" });
    f.request.signal = AbortSignal.abort();
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_TTS_SOURCE_CHANGED" });
    f.run.ownerAccountId = randomUUID();
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_SPEECH_FORBIDDEN" });
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();
  });

  it.each([[2500, "passed"], [2501, "failed"]])("counts the other %i ms of dialogue before accepting the new 500ms take", async (durationMs, status) => {
    const f = await setup({ otherText: "第二句", otherMs: durationMs });
    expect(await f.submit()).toMatchObject({ outcome: "answered", artifacts: [{ validation: { status } }] });
  });

  it("checks every utterance and the task limit before the first dispatch", async () => {
    const f = await setup({ otherText: "音".repeat(161) });
    await expect(f.service.quote(f.run, { text: "音".repeat(160) })).resolves.toMatchObject({ maximumAmount: "0.04480000" });
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_SPEECH_INVALID" });
    expect(f.reserve).not.toHaveBeenCalled();
    const g = await setup({ limit: 1, otherText: "第二句" });
    await expect(g.submit()).rejects.toMatchObject({ code: "FILM_TTS_TASK_LIMIT" });
    expect(g.reserve).not.toHaveBeenCalled();
  });

  it("allows personal operator projects but refuses an unrelated creator owner or another workspace", async () => {
    const f = await setup();
    f.run.actorId = "server-owner";
    await expect(f.service.freeze(f.run)).rejects.toMatchObject({ code: "FILM_SPEECH_FORBIDDEN" });
    f.run.ownerAccountId = BOOTSTRAP_OPERATOR_OWNER_ID;
    expect(await f.service.freeze(f.run)).toEqual(f.config);
    f.run.ownerAccountId = null;
    expect(await f.service.freeze(f.run)).toEqual(f.config);
    f.run.workspaceId = randomUUID();
    await expect(f.service.freeze(f.run)).rejects.toMatchObject({ code: "FILM_SPEECH_FORBIDDEN" });
    expect(f.transport).not.toHaveBeenCalled();
  });

  it("will not dispatch on a changed shot, disabled policy or saved receipt", async () => {
    const f = await setup();
    f.line.text = "替换台词";
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_TTS_SOURCE_CHANGED" });
    f.line.text = "晚安！";
    f.run.input.policy.autoVideo = false;
    await expect(f.submit()).rejects.toMatchObject({ code: "FILM_SPEECH_POLICY_INVALID" });
    f.run.input.policy.autoVideo = true;
    f.call.providerRequestId = "unverified";
    expect(await f.submit()).toMatchObject({ outcome: "unknown" });
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();
  });

  it("distinguishes refused quota, duplicate holds and unknown transport outcomes without a second request", async () => {
    const f = await setup();
    f.reserve.mockRejectedValueOnce(new SpeechRefusal(429, "BAILIAN_SPEECH_LIMIT", "本日额度已用完"));
    await expect(f.submit()).rejects.toMatchObject({ code: "BAILIAN_SPEECH_LIMIT" });
    f.reserve.mockRejectedValueOnce(new SpeechRefusal(409, "BAILIAN_SPEECH_DUPLICATE", "之前已提交"));
    expect(await f.submit()).toMatchObject({ outcome: "unknown" });
    expect(f.transport).not.toHaveBeenCalled();
    f.transport.mockRejectedValueOnce(new Error("private transport error"));
    expect(await f.submit()).toMatchObject({ outcome: "unknown", code: "FILM_TTS_UNKNOWN" });
    expect(f.settle).toHaveBeenCalledExactlyOnceWith("unknown");
    f.call.state = "unknown";
    expect(await f.service.poll(f.request)).toMatchObject({ outcome: "unknown" });
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.records.adopt).not.toHaveBeenCalled();
  });

  it("recovers only the saved recording on a failed media store, even when paid generation is disabled", async () => {
    const f = await setup();
    f.put.mockRejectedValueOnce(new Error("offline"));
    const result = await f.submit();
    if (result.outcome !== "pending") throw new Error("missing local receipt");
    Object.assign(f.call, { providerRequestId: result.providerRequestId, checkpoint: result.checkpoint, state: "pending" });
    f.adminView.enabled = false;
    expect(await f.service.poll(f.request)).toMatchObject({ outcome: "answered", artifacts: [{ content: { durationMs: 500 } }] });
    expect(f.records.reclaim).toHaveBeenCalledExactlyOnceWith(f.run.projectId, f.call.id, expect.objectContaining({ voiceId: male }));
    f.call.providerRequestId = "film-recording:" + randomUUID();
    expect(await f.service.poll(f.request)).toMatchObject({ outcome: "unknown" });
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.reserve).toHaveBeenCalledTimes(1);
    expect(f.records.adopt).toHaveBeenCalledTimes(1);
  });

  it("refuses a different archive digest and never repeats a paid synthesis on incomplete archival", async () => {
    const f = await setup();
    f.put.mockRejectedValueOnce(new Error("lost receipt"));
    const result = await f.submit();
    if (result.outcome !== "pending") throw new Error("missing local receipt");
    Object.assign(f.call, { providerRequestId: result.providerRequestId, checkpoint: result.checkpoint, state: "pending" });
    const original = await f.records.adopt.mock.results[0]!.value;
    f.records.reclaim.mockResolvedValueOnce({ ...original, checksum: "0".repeat(64) });
    expect(await f.service.poll(f.request)).toMatchObject({ outcome: "unknown" });
    expect(f.records.readTake).not.toHaveBeenCalled();
    expect(f.put).toHaveBeenCalledTimes(1);
    expect(f.transport).toHaveBeenCalledTimes(1);
  });
});
