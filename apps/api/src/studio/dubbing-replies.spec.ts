import { afterEach, describe, expect, it, vi } from "vitest";
import { DubbingReplies } from "./dubbing-replies";
import { DubbingDirectorStore } from "./dubbing-director-store";
import { DubbingDirectorService } from "./dubbing-director.service";
import { KokoroSpeech } from "./kokoro-speech";

const scope = { accountId: "a", projectId: "p" };
const voiceId = "longanlingxin_v3.1";
const paid = { voiceId, text: "第一句", confirmed: true, idempotencyKey: "00000000-0000-4000-8000-000000000001" };
function service(store = new DubbingDirectorStore(null)) {
  return new DubbingDirectorService({
    store, kokoro: new KokoroSpeech(), textBinding: async () => null,
    bailian: async () => ({ ready: true, reason: null, keyConfigured: true, maxCallsPerDay: 100, revision: 3 }),
  });
}

describe("scoped dubbing replies and policy", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("checks confirmation even on replay, binds requests to account, project and contents", async () => {
    const api = service();
    const send = vi.fn(async () => ({ status: 200, body: Buffer.from("audio") }));
    const speak = (body: unknown, context = scope) => api.routeSpeech(body, undefined, send, undefined, context);
    const first = await speak(paid);
    expect(first.status).toBe(200);
    expect(await speak(paid)).toBe(first);
    expect((await speak({ ...paid, confirmed: false })).status).toBe(409);
    expect((await speak({ ...paid, text: "另一句" })).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await speak(paid, { ...scope, accountId: "b" })).not.toBe(first);
    expect(await speak(paid, { ...scope, projectId: "other" })).not.toBe(first);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("bounds memory by age, bytes and count, never caches errors or double-sends a pending request", async () => {
    vi.useFakeTimers();
    const cache = new DubbingReplies(8, 2);
    const send = vi.fn(async () => ({ status: 200, body: Buffer.alloc(4) }));
    const run = (id: string) => cache.run(scope, "kokoro", id, "request", send);
    const first = run("1");
    expect((await run("1")).status).toBe(409);
    expect(await run("1")).toBe(await first);
    await run("2"); await run("3"); await run("1");
    expect(send).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(120_001);
    await run("1");
    expect(send).toHaveBeenCalledTimes(5);
    send.mockResolvedValueOnce({ status: 503, body: Buffer.alloc(1) });
    await run("4"); await run("4");
    send.mockResolvedValueOnce({ status: 200, body: Buffer.alloc(9) });
    await run("5"); await run("5");
    expect(send).toHaveBeenCalledTimes(9);
  });
  it("enforces disabled features on direct calls and returns effective settings to the studio", async () => {
    const store = new DubbingDirectorStore(null);
    await store.update(0, value => ({ ...value,
      strategies: { ...value.strategies, oneClick: false, performance: false, lockVoice: false },
      cost: { ...value.cost, perTaskLimit: 2, showBatchPreview: false },
    }));
    const api = service(store);
    const send = vi.fn();
    expect((await api.studio("a")).body).toMatchObject({
      engine: "bailian", generationEnabled: false, performanceEnabled: false, lockEnabled: false, perTaskLimit: 2, showBatchPreview: false,
    });
    expect((await api.routeSpeech(paid, undefined, send)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    expect((await api.saveVoice("a", "p", { characterId: "narrator", voiceId, speed: 1, locked: true })).status).toBe(403);
    const result = await api.analyze({ characterId: "narrator", characterName: "旁白", line: "你好" });
    expect(result.body).toMatchObject({ result: { sceneEmotion: "", recommendations: expect.arrayContaining([
      expect.objectContaining({ speed: 1, emotion: "", performanceGuide: "" }),
    ]) } });
  });
});
