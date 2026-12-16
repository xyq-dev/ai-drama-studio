import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchLocalVoices, synthesizeLocal, type LocalVoice } from "./local-speech";

const voiceId = "kokoro:zf_005";
const voice: LocalVoice = {
  name: "清亮女声", description: "自然明快", locale: "zh-CN", voiceId, catalogVoiceId: voiceId,
  providerConfigurationId: "11111111-1111-4111-8111-111111111111", providerConfigurationVersion: "1",
  providerKey: "local-kokoro", model: "kokoro", modelVersion: "1", rightsRef: "fixture",
  speedMin: 0.7, speedMax: 1.4, capabilities: { emotions: ["neutral"], speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160 },
};
const catalog = { accountId: "creator", catalogVersion: "1", available: true, voices: [voice], reasonCode: null };
function audio() {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF"); bytes.writeUInt32LE(38, 4);
  bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24); bytes.writeUInt32LE(48_000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(2, 40);
  return new Response(bytes, { headers: { "Content-Type": "audio/wav" } });
}

afterEach(() => vi.unstubAllGlobals());
describe("project local speech", () => {
  it("keeps the account scope even when the model is off and rejects unverified account or catalog data", async () => {
    const off = { ...catalog, available: false, voices: [], reasonCode: "LOCAL_SPEECH_UNAVAILABLE" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json(off))
      .mockResolvedValueOnce(Response.json({ ...catalog, accountId: "" }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [voice, voice] }))
      .mockResolvedValueOnce(Response.json({ ...catalog, voices: [{ ...voice, speedMin: 0.5 }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchLocalVoices("p")).toEqual(catalog);
    expect(await fetchLocalVoices("p")).toEqual(off);
    for (let i = 0; i < 3; i++) await expect(fetchLocalVoices("p")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(fetch).toHaveBeenCalledWith("/api/v1/projects/p/local-speech", expect.objectContaining({ method: "GET", cache: "no-store" }));
  });

  it("only sends the selected line or sample flag with CSRF and forwards cancellation", async () => {
    const fetch = vi.fn(async () => audio());
    const token = "x".repeat(43);
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("document", { cookie: "ads_csrf=" + token });
    const { signal } = new AbortController();
    const selected = { voiceId, text: "海生号？", speed: 1.12, projectNotes: "never send" };
    expect((await synthesizeLocal("p", selected, signal)).size).toBe(46);
    expect((await synthesizeLocal("p", { voiceId, sample: true })).type).toBe("audio/wav");
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/v1/projects/p/local-speech", expect.objectContaining({
      method: "POST", credentials: "same-origin", redirect: "error", signal,
      headers: expect.objectContaining({ "X-CSRF-Token": token }), body: JSON.stringify({ voiceId, text: selected.text, speed: selected.speed }),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/v1/projects/p/local-speech", expect.objectContaining({
      body: JSON.stringify({ voiceId, sample: true }),
    }));
  });

  it("rejects unusable text and speeds before sending, corrupted audio and non-audio responses, without retries", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: "LOCAL_SPEECH_BUSY", message: "正忙" } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ data: "wrong" }))
      .mockResolvedValueOnce(new Response("bogus", { headers: { "Content-Type": "audio/wav" } }));
    vi.stubGlobal("fetch", fetch);
    const input = { voiceId, text: "你好", speed: 1 };
    for (const patch of [{ text: "。！" }, { text: "太".repeat(161) }, { text: "多\n行" }, { speed: 2 }, { voiceId: "" }]) {
      await expect(synthesizeLocal("p", { ...input, ...patch })).rejects.toMatchObject({ code: "LOCAL_SPEECH_INVALID" });
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(synthesizeLocal("p", input)).rejects.toMatchObject({ code: "LOCAL_SPEECH_BUSY", message: "正忙" });
    await expect(synthesizeLocal("p", input)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(synthesizeLocal("p", input)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
