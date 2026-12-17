import { afterEach, describe, expect, it, vi } from "vitest";
import { BAILIAN_TTS_MODEL } from "@ai-drama/contracts";
import { fetchBailianVoices, previewBailianVoice, synthesizeBailian, type BailianVoice } from "./bailian-speech";

const voiceId = "longanlingxin_v3.1";
const voice: BailianVoice = {
  name: "龙安灵心", description: "自然明快", locale: "zh-CN", voiceId, catalogVoiceId: voiceId,
  providerConfigurationId: "11111111-1111-4111-8111-111111111111", providerConfigurationVersion: "1",
  providerKey: "bailian-tts", model: BAILIAN_TTS_MODEL, modelVersion: BAILIAN_TTS_MODEL, rightsRef: "fixture",
  speedMin: 0.7, speedMax: 1.4, capabilities: { emotions: ["neutral"], speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160 },
};
const catalog = { accountId: "creator", catalogVersion: BAILIAN_TTS_MODEL, available: true, voices: [voice], reasonCode: null };
function audio() {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF"); bytes.writeUInt32LE(38, 4);
  bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24); bytes.writeUInt32LE(48_000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(2, 40);
  return new Response(bytes, { headers: { "Content-Type": "audio/wav" } });
}

afterEach(() => vi.unstubAllGlobals());
describe("project Bailian speech", () => {
  it("keeps the account scope even when the model is off and rejects unverified account or catalog data", async () => {
    const off = { ...catalog, available: false, voices: [], reasonCode: "BAILIAN_SPEECH_UNAVAILABLE" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json(off))
      .mockResolvedValueOnce(Response.json({ ...catalog, accountId: "" }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [voice, voice] }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [{ ...voice, speedMin: 0.5 }] }))
      .mockResolvedValueOnce(Response.json({ ...catalog, catalogVersion: "retired" }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [{ ...voice, providerKey: "retired" }] }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [{ ...voice, model: "old" }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchBailianVoices("p")).toEqual({ ...catalog, recommendationEnabled: true, generationEnabled: true });
    expect(await fetchBailianVoices("p")).toEqual({ ...off, recommendationEnabled: false, generationEnabled: false });
    for (let i = 0; i < 6; i++) await expect(fetchBailianVoices("p")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(fetch).toHaveBeenCalledWith("/api/v1/projects/p/bailian-speech", expect.objectContaining({ method: "GET", cache: "no-store" }));
  });

  it("applies each flag independently, validates types and lets the master switch override both", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...catalog, recommendationEnabled: false, generationEnabled: true }))
      .mockResolvedValueOnce(Response.json({ ...catalog, recommendationEnabled: true, generationEnabled: false }))
      .mockResolvedValueOnce(Response.json({ ...catalog, available: false, voices: [], recommendationEnabled: true, generationEnabled: true }))
      .mockResolvedValueOnce(Response.json({ ...catalog, generationEnabled: "false" }))
      .mockResolvedValueOnce(Response.json({ ...catalog, recommendationEnabled: null }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchBailianVoices("p")).toMatchObject({ ...catalog, recommendationEnabled: false, generationEnabled: true });
    expect(await fetchBailianVoices("p")).toMatchObject({ ...catalog, recommendationEnabled: true, generationEnabled: false });
    expect(await fetchBailianVoices("p")).toMatchObject({ available: false, recommendationEnabled: false, generationEnabled: false });
    await expect(fetchBailianVoices("p")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(fetchBailianVoices("p")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("only sends the selected line or sample flag with CSRF and forwards cancellation", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => audio());
    const token = "x".repeat(43);
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("document", { cookie: "ads_csrf=" + token });
    const { signal } = new AbortController();
    const selected = { voiceId, text: "海生号？", speed: 1.12, confirmed: true as const, instruction: "紧张\n重读", projectNotes: "never send" };
    expect((await synthesizeBailian("p", selected, signal)).size).toBe(46);
    expect((await synthesizeBailian("p", { voiceId, sample: true, confirmed: true })).type).toBe("audio/wav");
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/v1/projects/p/bailian-speech", expect.objectContaining({
      method: "POST", credentials: "same-origin", redirect: "error", signal,
      headers: expect.objectContaining({ "X-CSRF-Token": token, "Idempotency-Key": expect.any(String) }),
      body: JSON.stringify({ voiceId, text: selected.text, speed: selected.speed, confirmed: true, instruction: selected.instruction }),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/v1/projects/p/bailian-speech", expect.objectContaining({
      body: JSON.stringify({ voiceId, sample: true, confirmed: true }),
    }));
    const ids = fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("idempotency-key"));
    expect(ids.every(key => key?.length === 36)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  it("requests explicit confirmation before a paid sample and replays it from this episode's memory", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const fetch = vi.fn(async () => audio());
    vi.stubGlobal("window", { confirm });
    vi.stubGlobal("fetch", fetch);
    const cache = new Map<string, Blob | null>();
    const sample = () => previewBailianVoice("p", voice, cache, new AbortController().signal);
    expect(await sample()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0]![0]).toContain("阿里云百炼");
    expect(confirm.mock.calls[0]![0]).toContain("1 次配音额度");
    expect(confirm.mock.calls[0]![0]).toContain("<¥0.01");
    const wav = await sample();
    expect(wav?.size).toBe(46);
    expect(await sample()).toBe(wav);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("warns before resubmitting a sample with an unknown result, but not after a pre-dispatch rejection", async () => {
    const confirm = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false);
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { code: "BAILIAN_QUOTA_UNAVAILABLE" } }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "BAILIAN_SPEECH_UNKNOWN" } }, { status: 502 }));
    vi.stubGlobal("window", { confirm });
    vi.stubGlobal("fetch", fetch);
    const cache = new Map<string, Blob | null>();
    const sample = () => previewBailianVoice("p", voice, cache, new AbortController().signal);
    await expect(sample()).rejects.toMatchObject({ code: "BAILIAN_QUOTA_UNAVAILABLE" });
    await expect(sample()).rejects.toMatchObject({ code: "BAILIAN_SPEECH_UNKNOWN" });
    expect(confirm.mock.calls[1]![0]).not.toContain("重复收费");
    expect(await sample()).toBeNull();
    expect(confirm.mock.calls[2]![0]).toContain("重复收费");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects unusable text and speeds before sending, corrupted audio and non-audio responses, without retries", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: "BAILIAN_SPEECH_BUSY", message: "正忙" } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ data: "wrong" }))
      .mockResolvedValueOnce(new Response("bogus", { headers: { "Content-Type": "audio/wav" } }));
    vi.stubGlobal("fetch", fetch);
    const input = { voiceId, text: "你好", speed: 1, confirmed: true as const };
    for (const body of [{ voiceId, sample: true }, { ...input, confirmed: false }]) {
      await expect(synthesizeBailian("p", body as typeof input)).rejects.toMatchObject({ code: "BAILIAN_SPEECH_INVALID" });
    }
    for (const patch of [{ text: "。！" }, { text: "太".repeat(161) }, { text: "多\n行" }, { speed: 2 }, { voiceId: "" }, { instruction: "慢".repeat(501) }, { instruction: "慢\x00" }]) {
      await expect(synthesizeBailian("p", { ...input, ...patch })).rejects.toMatchObject({ code: "BAILIAN_SPEECH_INVALID" });
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(synthesizeBailian("p", input)).rejects.toMatchObject({ code: "BAILIAN_SPEECH_BUSY", message: "正忙" });
    await expect(synthesizeBailian("p", input)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(synthesizeBailian("p", input)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
