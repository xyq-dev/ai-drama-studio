import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDubbingArchive, chosen, type Cue, type Recording } from "./dubbing-project";
import { importWav, rememberTake, syncRecordings } from "./dubbing-archive-client";

function recording(text: string): Recording {
  return { blob: new Blob(["RIFFxxxxWAVE", text], { type: "audio/wav" }), takeId: text, durationMs: 5000, peaks: [1], speed: 1, voiceName: "原声" };
}
const cue = { key: "台词", text: "你好", speakerName: "旁白", shot: { episodeId: "e", ordinal: 1, shotId: "s" }, startMs: 0 } as Cue;
const A = recording("local-one");
const B = recording("local-two");
const draft = { revision: 5, voices: {}, cues: { 台词: { takes: { A, B }, selected: "A" as const } } };
class Decoder {
  async decodeAudioData() {
    return { numberOfChannels: 2, duration: 1, length: 10, getChannelData: () => new Float32Array(10).fill(0.5) };
  }
}
afterEach(() => { vi.unstubAllGlobals(); });
describe("server recording choices", () => {
  it("keeps both local slots and exports the current remote adoption for this episode", async () => {
    vi.stubGlobal("OfflineAudioContext", Decoder);
    const get = vi.fn().mockResolvedValueOnce(Response.json({ takes: [
      { lineId: "台词", id: "new", adopted: true, episodeId: "e" },
      { lineId: "台词", id: "old", adopted: false, episodeId: "e" },
      { lineId: "台词", id: "other", adopted: true, episodeId: "other" },
    ] })).mockResolvedValueOnce(new Response(recording("new").blob));
    vi.stubGlobal("fetch", get);
    const synced = await syncRecordings("p", "e", draft);
    expect(chosen(synced.cues.台词)?.takeId).toBe("new");
    expect(synced.cues.台词?.takes).toEqual({ A, B });
    expect(draft.cues.台词.selected).toBe("A");
    const zip = await (await buildDubbingArchive("灯塔", 1, [cue], synced)).text();
    expect(zip).toMatch(/已采用\/0*1-同步版.wav/);
    expect(zip).toContain("RIFFxxxxWAVEnew");
    expect(zip).toMatch(/备选\/0*1-A.wav/);
    expect(zip).toMatch(/备选\/0*1-B.wav/);
    get.mockResolvedValueOnce(Response.json({ takes: [{ lineId: "台词", id: B.takeId, adopted: true, episodeId: "e" }] }));
    expect(chosen((await syncRecordings("p", "e", synced)).cues.台词)).toBe(B);
    expect(get).toHaveBeenCalledTimes(3);
  });
  it("fails closed on a missing server version and adopts an existing take without uploading it again", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: A.takeId }));
    vi.stubGlobal("fetch", request);
    await expect(syncRecordings("p", "e", draft)).rejects.toThrow("未能核对");
    expect((await rememberTake("p", cue, A)).takeId).toBe(A.takeId);
    expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ takeId: A.takeId, lineId: "台词" });
  });
  it("uploads raw audio with UTF-8 metadata, keeps the local choice on failure and permits retry", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({ id: "saved" }));
    vi.stubGlobal("fetch", request);
    const local = { ...A, takeId: undefined, voiceId: "kokoro:zf_005", engine: "kokoro" as const };
    await expect(rememberTake("p", cue, local)).rejects.toThrow("重新采用");
    expect(local.takeId).toBeUndefined();
    expect((await rememberTake("p", cue, local)).takeId).toBe("saved");
    const [url, init] = request.mock.calls[1]!;
    expect(url).toMatch(/dubbing-takes\/audio$/);
    expect(init.body).toBe(A.blob);
    expect(JSON.parse(Buffer.from(init.headers["X-Dubbing-Metadata"], "base64").toString())).toMatchObject({ lineId: "台词", engine: "kokoro" });
    vi.stubGlobal("OfflineAudioContext", Decoder);
    const data = new DataView(await (await importWav(local.blob)).arrayBuffer());
    expect(data.getUint16(22, true)).toBe(1);
    expect(data.getUint32(24, true)).toBe(24000);
    expect(data.getUint32(40, true)).toBe(20);
  });
});
