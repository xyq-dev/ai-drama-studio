import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DubbingDirectorService } from "./dubbing-director.service";
import { DubbingDirectorStore, EMPTY_DIRECTOR_FILE } from "./dubbing-director-store";
import { DubbingLibrary } from "./dubbing-library";
import { KokoroGate } from "./kokoro-gate";
import { KokoroSpeech, type KokoroRunner } from "./kokoro-speech";
import type { SpeechResult } from "./speech.service";

const probe = Buffer.from(JSON.stringify({ ok: true, speakers: 103, sampleRate: 24000 }));
const bailianReady = { ready: true, reason: null, keyConfigured: true, maxCallsPerDay: 100, revision: 3 };
const account = "account";
const project = "11111111-1111-4111-8111-111111111111";
const voice = "kokoro:zf_005";
const cloudVoice = "longanlingxin_v3.1";

function wav() {
  const samples = 480;
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF"); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24); data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 2 ? 4000 : -4000, 44 + i * 2);
  return data;
}

describe("dubbing engine route", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

  function service(run: KokoroRunner, library?: DubbingLibrary, bailianStatus = async () => bailianReady) {
    return (async () => {
      const dir = await mkdtemp(join(tmpdir(), "route-"));
      dirs.push(dir);
      const kokoro = new KokoroSpeech(run, new KokoroGate(join(dir, "lock")), join(dir, "cache"));
      return new DubbingDirectorService({
        store: new DubbingDirectorStore(null), kokoro, library, bailian: bailianStatus, textBinding: async () => null,
      });
    })();
  }

  it("A: Kokoro preview, one line and a batch never call Bailian", async () => {
    const calls: string[] = [];
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 500, body: { error: { code: "SHOULD_NOT_RUN" } } }));
    const api = await service(async job => {
      if ("probe" in job) return probe;
      expect(job).not.toHaveProperty("instruction");
      calls.push(job.text);
      return wav();
    });
    expect((await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员")).status).toBe(200);
    const sample = await api.routeSpeech({ voiceId: voice, sample: true }, undefined, bailian);
    expect(sample.status).toBe(200);
    expect(Buffer.isBuffer(sample.body)).toBe(true);
    expect(sample.headers?.["X-Dubbing-Engine"]).toBe("kokoro");
    const line = await api.routeSpeech({ voiceId: voice, text: "第一句。", speed: 1 }, undefined, bailian);
    expect(line.status).toBe(200);
    const job = await api.createJob(account, project, {
      idempotencyKey: "22222222-2222-4222-8222-222222222222",
      lines: [
        { lineId: "a", text: "整集一句。", voiceId: voice, speed: 1, characterId: "hero", instruction: "仅供本地试音参考" },
        { lineId: "b", text: "整集二句。", voiceId: voice, speed: 1, characterId: "hero" },
      ],
    }, undefined, bailian);
    expect(job.status).toBe(200);
    expect(job.body).toMatchObject({ engine: "kokoro", status: "done" });
    expect(bailian).not.toHaveBeenCalled();
    expect(calls).toEqual(["有些事情，小时候我们不明白，等到自己当了父母，才知道当年的他们有多不容易。", "第一句。", "整集一句。", "整集二句。"]);
  });

  it("B: Bailian requires confirmation and then uses the cloud callback", async () => {
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 200, body: wav() }));
    const api = await service(async job => "probe" in job ? probe : wav());
    const blocked = await api.routeSpeech({ voiceId: cloudVoice, text: "云端一句。", speed: 1 }, undefined, bailian);
    expect(blocked).toMatchObject({ status: 409, body: { error: { code: "DUBBING_COST_CONFIRMATION" } } });
    expect(bailian).not.toHaveBeenCalled();
    const allowed = await api.routeSpeech({ voiceId: cloudVoice, text: "云端一句。", speed: 1, confirmed: true, instruction: "压低声音" }, undefined, bailian);
    expect(allowed.status).toBe(200);
    expect(allowed.headers?.["X-Dubbing-Engine"]).toBe("bailian");
    expect(bailian).toHaveBeenCalledOnce();
    expect(bailian.mock.calls[0]?.[0]).toMatchObject({ voiceId: cloudVoice, text: "云端一句。", confirmed: true, instruction: "压低声音" });
  });

  it("C: an unavailable Kokoro engine does not call Bailian", async () => {
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 200, body: wav() }));
    let probed = false;
    const api = await service(async job => {
      if ("probe" in job && !probed) { probed = true; return probe; }
      throw new Error("offline");
    });
    expect((await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员")).status).toBe(200);
    const result = await api.routeSpeech({ voiceId: voice, text: "失败。", speed: 1, confirmed: true }, undefined, bailian);
    expect(result.status).toBe(503);
    expect((result.body as { error: { message: string } }).error.message).toMatch(/不会自动改用|没有自动改用/);
    expect(bailian).not.toHaveBeenCalled();
  });

  it("D: a locked character voice is readable for every episode of the work", async () => {
    const api = await service(async job => "probe" in job ? probe : wav());
    await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    const saved = await api.saveVoice(account, project, {
      characterId: "mother", voiceId: voice, speed: 0.95, instruction: "轻声", locked: true,
    });
    expect(saved.status).toBe(200);
    const listed = await api.listVoices(account, project);
    expect(listed.body).toMatchObject({ voices: [{ characterId: "mother", voiceId: voice, engine: "kokoro", locked: true, speed: 0.95 }] });
  });

  it("E: another library reader restores the adopted recording and the locked voice", async () => {
    const root = await mkdtemp(join(tmpdir(), "library-"));
    dirs.push(root);
    const first = await service(async job => "probe" in job ? probe : wav(), new DubbingLibrary(root));
    await first.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    await first.saveVoice(account, project, { characterId: "mother", voiceId: voice, speed: 1, instruction: "", locked: true });
    const adopted = await first.adoptTake(account, project, {
      episodeId: "episode-2", shotId: "shot", lineId: "line", characterId: "mother",
      voiceId: voice, engine: "kokoro", model: "kokoro-multi-lang-v1_1", adopted: true, durationMs: 20,
      wavBase64: wav().toString("base64"),
    });
    expect(adopted.status).toBe(201);
    const id = (adopted.body as { id: string }).id;
    const second = await service(async job => "probe" in job ? probe : wav(), new DubbingLibrary(root));
    const voices = await second.listVoices(account, project);
    expect(voices.body).toMatchObject({ voices: [{ characterId: "mother", locked: true, voiceId: voice }] });
    const audio = await second.readTake(account, project, id);
    expect(audio.status).toBe(200);
    expect(Buffer.isBuffer(audio.body)).toBe(true);
  });

  it("F: resume retries only the failed line and a repeated key does not synthesize again", async () => {
    const seen: string[] = [];
    let fail = true;
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 500, body: {} }));
    const api = await service(async job => {
      if ("probe" in job) return probe;
      seen.push(job.text);
      if (job.text === "失败句。" && fail) { fail = false; throw new Error("busy"); }
      return wav();
    });
    await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    await api.adoptTake(account, project, {
      episodeId: "episode", shotId: "shot", lineId: "kept", characterId: "mother",
      voiceId: voice, engine: "kokoro", model: "kokoro-multi-lang-v1_1", adopted: true, durationMs: 20,
      wavBase64: wav().toString("base64"),
    });
    const key = "33333333-3333-4333-8333-333333333333";
    const created = await api.createJob(account, project, {
      idempotencyKey: key,
      lines: [
        { lineId: "kept", text: "已采用。", voiceId: voice, speed: 1, characterId: "mother" },
        { lineId: "ok", text: "完成句。", voiceId: voice, speed: 1, characterId: "mother" },
        { lineId: "bad", text: "失败句。", voiceId: voice, speed: 1, characterId: "mother" },
      ],
    }, undefined, bailian);
    expect(created.body).toMatchObject({
      status: "partial",
      lines: [
        { lineId: "kept", status: "skipped" },
        { lineId: "ok", status: "done" },
        { lineId: "bad", status: "failed" },
      ],
    });
    const again = await api.createJob(account, project, {
      idempotencyKey: key,
      lines: [{ lineId: "ok", text: "完成句。", voiceId: voice, speed: 1, characterId: "mother" }],
    }, undefined, bailian);
    expect((again.body as { lines: unknown[] }).lines).toHaveLength(3);
    const resumed = await api.resumeJob(account, project, key, undefined, bailian);
    expect(resumed.body).toMatchObject({
      status: "done",
      lines: [
        { lineId: "kept", status: "skipped" },
        { lineId: "ok", status: "done" },
        { lineId: "bad", status: "done" },
      ],
    });
    expect(seen.filter(text => text === "完成句。")).toHaveLength(1);
    expect(seen.filter(text => text === "已采用。")).toHaveLength(0);
    expect(seen.filter(text => text === "失败句。")).toHaveLength(2);
    expect(bailian).not.toHaveBeenCalled();
  });

  it("G: switching the default engine leaves the frozen job and the adopted take unchanged", async () => {
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 200, body: wav() }));
    const api = await service(async job => "probe" in job ? probe : wav());
    await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    const adopted = await api.adoptTake(account, project, {
      episodeId: "episode", shotId: "shot", lineId: "old", characterId: "mother",
      voiceId: voice, engine: "kokoro", model: "kokoro-multi-lang-v1_1", adopted: true, durationMs: 20,
      wavBase64: wav().toString("base64"),
    });
    const key = "44444444-4444-4444-8444-444444444444";
    await api.createJob(account, project, {
      idempotencyKey: key,
      lines: [{ lineId: "fresh", text: "历史一句。", voiceId: voice, speed: 1, characterId: "mother" }],
    }, undefined, bailian);
    const switched = await api.setDefault({ revision: 1, engine: "bailian" }, "管理员");
    expect(switched.body).toMatchObject({ defaultEngine: "bailian" });
    const job = await api.readJob(account, project, key);
    expect(job.body).toMatchObject({ engine: "kokoro", model: "kokoro-multi-lang-v1_1", status: "done" });
    const audio = await api.readTake(account, project, (adopted.body as { id: string }).id);
    expect(audio.headers?.["X-Dubbing-Engine"]).toBe("kokoro");
    const resumed = await api.resumeJob(account, project, key, undefined, bailian);
    expect(resumed.body).toMatchObject({ engine: "kokoro", status: "done" });
    expect(bailian).not.toHaveBeenCalled();
  });

  it("H: a billed Bailian line is not sent again when the audio was not archived", async () => {
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({
      status: 409,
      body: { error: { code: "BAILIAN_SPEECH_DUPLICATE", message: "这次配音已提交，请核对已有录音与账单，未重复提交。" } },
    }));
    const api = await service(async job => "probe" in job ? probe : wav());
    const created = await api.createJob(account, project, {
      idempotencyKey: "55555555-5555-4555-8555-555555555555", confirmed: true,
      lines: [{ lineId: "paid", text: "已提交。", voiceId: cloudVoice, speed: 1, characterId: "hero" }],
    }, undefined, bailian);
    expect(created.body).toMatchObject({
      status: "partial",
      lines: [{ status: "failed", billing: "unarchived", error: expect.stringMatching(/没有再次扣费/) }],
    });
    expect(bailian).toHaveBeenCalledOnce();
    const resumed = await api.resumeJob(account, project, "55555555-5555-4555-8555-555555555555", undefined, bailian);
    expect(bailian).toHaveBeenCalledOnce();
    expect(resumed.body).toMatchObject({ lines: [{ billing: "unarchived", status: "failed" }] });
    const again = await api.createJob(account, project, {
      idempotencyKey: "66666666-6666-4666-8666-666666666666",
      lines: [{ lineId: "paid", text: "已提交。", voiceId: cloudVoice, speed: 1, characterId: "hero" }],
    }, undefined, bailian);
    expect(again).toMatchObject({ status: 409, body: { error: { code: "DUBBING_COST_CONFIRMATION" } } });
    expect(bailian).toHaveBeenCalledOnce();
    const repaid = await api.createJob(account, project, {
      idempotencyKey: "66666666-6666-4666-8666-666666666666", confirmed: true,
      lines: [{ lineId: "paid", text: "已提交。", voiceId: cloudVoice, speed: 1, characterId: "hero" }],
    }, undefined, bailian);
    expect(repaid.status).toBe(200);
    expect(bailian).toHaveBeenCalledTimes(2);
  });

  it("keeps a cancellation made during cloud rendering, saves the paid take and requires explicit paid resume", async () => {
    const api = await service(async () => probe);
    const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const lines = ["one", "two"].map(lineId => ({ lineId, text: lineId, voiceId: cloudVoice, speed: 1, characterId: "hero" }));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const bailian = vi.fn(async (): Promise<SpeechResult> => {
      signalStarted();
      await held;
      return { status: 200, body: wav() };
    });
    const run = api.createJob(account, project, { idempotencyKey: key, confirmed: true, lines }, undefined, bailian);
    await started;
    try {
      expect(await api.cancelJob(account, project, key)).toMatchObject({ status: 200, body: { status: "cancelled" } });
      // A cancelled runner still owns the project until its in-flight take settles.
      expect(await api.createJob(account, project, { idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", confirmed: true, lines }, undefined, bailian))
        .toMatchObject({ status: 409, body: { error: { code: "DUBBING_JOB_BUSY" } } });
    } finally { release(); }
    expect(await run).toMatchObject({ body: { status: "cancelled", lines: [{ status: "done" }, { status: "pending" }] } });
    expect(await api.readJob(account, project, key)).toMatchObject({ body: { status: "cancelled" } });
    await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    expect(await api.resumeJob(account, project, key, undefined, bailian))
      .toMatchObject({ status: 409, body: { error: { code: "DUBBING_COST_CONFIRMATION" } } });
    expect(bailian).toHaveBeenCalledOnce();
    expect(await api.resumeJob(account, project, key, undefined, bailian, true))
      .toMatchObject({ body: { status: "done", engine: "bailian", lines: [{ status: "done" }, { status: "done" }] } });
    expect(bailian).toHaveBeenCalledTimes(2);
  });

  it("preserves distinct Bailian directions through a file-library reload and rejects oversized instructions", async () => {
    const root = await mkdtemp(join(tmpdir(), "dubbing-directions-"));
    dirs.push(root);
    const director = () => service(async () => probe, new DubbingLibrary(root));
    const first = await director();
    const key = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const received: unknown[] = [];
    const send = async (body: unknown): Promise<SpeechResult> => {
      received.push(body);
      return received.length === 2 ? { status: 429, body: {} } : { status: 200, body: wav() };
    };
    const lines = ["轻声问", "停半拍再回答"].map((instruction, i) => ({
      lineId: String(i), text: `台词${i}`, voiceId: cloudVoice, speed: 1, characterId: "hero", instruction,
    }));
    const input = { idempotencyKey: key, confirmed: true, lines };
    const invalid = { ...input, lines: [{ ...lines[0], instruction: "轻".repeat(501) }] };
    expect((await first.createJob(account, project, invalid, undefined, send)).status).toBe(400);
    expect(received).toHaveLength(0);
    expect(await first.createJob(account, project, input, undefined, send)).toMatchObject({ body: { status: "partial" } });
    const second = await director();
    expect(await second.resumeJob(account, project, key, undefined, send, true)).toMatchObject({ body: { status: "done" } });
    expect(received).toMatchObject([
      { text: "台词0", instruction: "轻声问" },
      { text: "台词1", instruction: "停半拍再回答" },
      { text: "台词1", instruction: "停半拍再回答" },
    ]);
  });

  it("enforces generation policy and rejects mixed episodes and duplicate lines before creating a batch", async () => {
    const api = await service(async () => probe);
    const bailian = vi.fn(async (): Promise<SpeechResult> => ({ status: 200, body: wav() }));
    const lines = ["one", "two"].map(lineId => ({ lineId, text: lineId, voiceId: cloudVoice, speed: 1, characterId: "hero" }));
    const create = (list: unknown[]) => api.createJob(account, project, {
      idempotencyKey: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", confirmed: true, lines: list,
    }, undefined, bailian);
    await api.setDefault({ revision: 0, engine: "bailian" }, "管理员");
    const policy = (revision: number, oneClick: boolean) => api.save({
      revision, sampleText: EMPTY_DIRECTOR_FILE.sampleText, strategies: { ...EMPTY_DIRECTOR_FILE.strategies, oneClick },
      cost: { ...EMPTY_DIRECTOR_FILE.cost, perTaskLimit: 1 },
    }, "管理员");
    expect((await policy(1, false)).status).toBe(200);
    expect((await create(lines.slice(0, 1))).status).toBe(403);
    expect((await policy(2, true)).status).toBe(200);
    expect(await create(lines)).toMatchObject({ status: 400, body: { error: { code: "DUBBING_TASK_LIMIT" } } });
    expect(await create([lines[0], { ...lines[1], episodeId: "another" }])).toMatchObject({ status: 400, body: { error: { code: "DUBBING_JOB_INVALID" } } });
    expect(await create([lines[0], lines[0]])).toMatchObject({ status: 400, body: { error: { code: "DUBBING_JOB_INVALID" } } });
    expect(await api.listJobs(account, project)).toMatchObject({ body: { jobs: [] } });
    expect(bailian).not.toHaveBeenCalled();
  });

  it("I: a running task with an expired lease is detached and a second runner does not start", async () => {
    const root = await mkdtemp(join(tmpdir(), "lease-"));
    dirs.push(root);
    const library = new DubbingLibrary(root);
    const running = {
      id: "77777777-7777-4777-8777-777777777777", projectId: project, engine: "kokoro" as const,
      model: "kokoro-multi-lang-v1_1", idempotencyKey: "77777777-7777-4777-8777-777777777777",
      status: "running" as const, createdAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
      lines: [{ lineId: "open", text: "未完成。", voiceId: voice, speed: 1, characterId: "hero", status: "pending" as const }],
    };
    await library.putJob(account, project, running);
    const api = await service(async job => "probe" in job ? probe : wav(), library);
    await api.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    const listed = await api.listJobs(account, project);
    expect(listed.body).toMatchObject({ jobs: [{ id: running.id, detached: true, status: "running" }] });
    const blocked = await api.createJob(account, project, {
      idempotencyKey: "88888888-8888-4888-8888-888888888888",
      lines: [{ lineId: "other", text: "另一句。", voiceId: voice, speed: 1, characterId: "hero" }],
    }, undefined, vi.fn(async (): Promise<SpeechResult> => ({ status: 500, body: {} })));
    expect(blocked).toMatchObject({ status: 409, body: { error: { code: "DUBBING_JOB_ACTIVE", message: expect.stringMatching(/已经中断/) } } });
  });
});
