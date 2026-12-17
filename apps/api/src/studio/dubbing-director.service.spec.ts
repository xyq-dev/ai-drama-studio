import { describe, expect, it, vi } from "vitest";
import { KOKORO_VERIFIED_VOICES } from "@ai-drama/contracts";
import { DubbingDirectorService } from "./dubbing-director.service";
import { DubbingDirectorStore } from "./dubbing-director-store";
import { KokoroGate } from "./kokoro-gate";
import { KokoroSpeech } from "./kokoro-speech";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const probe = Buffer.from(JSON.stringify({ ok: true, speakers: 103, sampleRate: 24000 }));
const bailianReady = { ready: true, reason: null, keyConfigured: true, maxCallsPerDay: 100, revision: 3 };

describe("dubbing director service", () => {
  it("rejects an outdated snapshot even after the competing process releases the lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "director-race-"));
    try {
      const path = join(dir, "director.json");
      const first = new DubbingDirectorStore(path);
      const second = new DubbingDirectorStore(path);
      const stale = await second.read();
      await first.update(0, current => ({ ...current, defaultEngine: "kokoro" }));
      const load = vi.spyOn(second as unknown as { load(): Promise<typeof stale> }, "load").mockResolvedValueOnce(stale);
      await expect(second.update(0, current => current)).rejects.toMatchObject({ status: 409 });
      load.mockRestore();
      expect(await second.read()).toMatchObject({ revision: 1, defaultEngine: "kokoro" });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("keeps an existing Bailian deployment as the default until an administrator saves Kokoro", async () => {
    const dir = await mkdtemp(join(tmpdir(), "director-"));
    const kokoro = new KokoroSpeech(async () => probe, new KokoroGate(join(dir, "lock")), join(dir, "cache"));
    const fetchImpl = vi.fn();
    const service = new DubbingDirectorService({
      store: new DubbingDirectorStore(null), kokoro, fetchImpl,
      bailian: async () => bailianReady,
      textBinding: async () => ({ provider: "deepseek", model: "deepseek-v4-flash", apiKey: "sk-test-key-123456" }),
    });
    const view = await service.adminView();
    expect(view.body).toMatchObject({ defaultEngine: "bailian", savedEngine: null, videoUnderstanding: false });
    const blocked = await service.analyze({ characterId: "z", characterName: "张建国", line: "饭还热着。" });
    expect(blocked).toMatchObject({ status: 409, body: { error: { code: "DUBBING_TEXT_CONFIRMATION" } } });
    expect(fetchImpl).not.toHaveBeenCalled();
    const switched = await service.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    expect(switched.body).toMatchObject({ defaultEngine: "kokoro" });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses to enable an engine that is not ready and does not invent a voice", async () => {
    const kokoro = new KokoroSpeech();
    const service = new DubbingDirectorService({
      store: new DubbingDirectorStore(null), kokoro,
      bailian: async () => ({ ready: false, reason: "尚未配置百炼密钥。", keyConfigured: false, maxCallsPerDay: null, revision: null }),
      textBinding: async () => null,
    });
    const denied = await service.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    expect(denied).toMatchObject({ status: 409, body: { error: { code: "DUBBING_ENGINE_UNAVAILABLE" } } });
    const voice = await service.updateVoice({
      revision: 0, voiceId: "kokoro:zm_999", name: "虚构", gender: "male", ageFeeling: "中年",
      traits: ["低沉"], roles: ["父亲"], description: "不存在", enabled: true,
    }, "管理员");
    expect(voice).toMatchObject({ status: 400, body: { error: { code: "DUBBING_VOICE_UNKNOWN" } } });
    const renamed = await service.updateVoice({
      revision: 0, voiceId: KOKORO_VERIFIED_VOICES[5]!.voiceId, name: "老陈", gender: "male", ageFeeling: "中年",
      traits: ["低沉"], roles: ["父亲"], description: "创作参考", enabled: false,
    }, "管理员");
    expect(renamed.status).toBe(200);
    const studio = await service.studio("account");
    const voices = (studio.body as { voices: Array<{ voiceId: string }> }).voices;
    expect(voices.some(item => item.voiceId === "kokoro:zm_999")).toBe(false);
  });

  it("does not call Bailian when Kokoro synthesis fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "director-fail-"));
    const kokoro = new KokoroSpeech(async job => {
      if ("probe" in job) return probe;
      throw new Error("failed");
    }, new KokoroGate(join(dir, "lock")), join(dir, "cache"));
    const bailian = vi.fn(async () => bailianReady);
    const service = new DubbingDirectorService({
      store: new DubbingDirectorStore(null), kokoro, bailian, textBinding: async () => null,
    });
    await service.setDefault({ revision: 0, engine: "kokoro" }, "管理员");
    const result = await service.synthesize({ voiceId: "kokoro:zm_072", text: "饭还热着。", speed: 1 });
    expect(result).toMatchObject({ status: 503, body: { error: { code: "LOCAL_SPEECH_FAILED" } } });
    expect((result.body as { error: { message: string } }).error.message).toContain("不会自动改用阿里云百炼");
    await rm(dir, { recursive: true, force: true });
  });
});
