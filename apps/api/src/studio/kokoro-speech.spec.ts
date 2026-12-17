import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KOKORO_VERIFIED_VOICES } from "@ai-drama/contracts";
import { KokoroGate } from "./kokoro-gate";
import { KokoroSpeech, type KokoroRunner } from "./kokoro-speech";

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

const probe = Buffer.from(JSON.stringify({ ok: true, speakers: 103, sampleRate: 24000 }));

describe("Kokoro speech", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

  function engine(run: KokoroRunner) {
    return (async () => {
      const dir = await mkdtemp(join(tmpdir(), "kokoro-cache-"));
      dirs.push(dir);
      return new KokoroSpeech(run, new KokoroGate(join(dir, "lock")), join(dir, "cache"));
    })();
  }

  it("maps only the six verified voices after a real speaker count", async () => {
    const speech = await engine(async job => "probe" in job ? probe : wav());
    const catalog = await speech.catalog("account");
    const voices = (catalog.body as { voices: Array<{ voiceId: string; sid: number }> }).voices;
    expect(voices.map(voice => [voice.voiceId, voice.sid])).toEqual(KOKORO_VERIFIED_VOICES.map(voice => [voice.voiceId, voice.sid]));
  });

  it("reuses one synthesis for the same sample and does not call anything else", async () => {
    let runs = 0;
    const speech = await engine(async job => {
      if ("probe" in job) return probe;
      runs += 1;
      return wav();
    });
    const first = await speech.generate({ voiceId: "kokoro:zm_072", sample: true });
    const second = await speech.generate({ voiceId: "kokoro:zm_072", sample: true });
    expect(first.status).toBe(200);
    expect(second.body).toBe(first.body);
    expect(runs).toBe(1);
  });

  it("limits memory to 32 entries when replaying recordings from disk", async () => {
    let runs = 0;
    const speech = await engine(async job => {
      if ("probe" in job) return probe;
      runs++;
      return wav();
    });
    const play = (i: number) => speech.generate({ voiceId: "kokoro:zm_072", text: "第" + i + "句", speed: 1 });
    for (let i = 0; i < 33; i++) expect((await play(i)).status).toBe(200);
    speech["cache"].clear();
    for (let i = 0; i < 33; i++) expect((await play(i)).status).toBe(200);
    expect(runs).toBe(33);
    expect(speech["cache"].size).toBe(32);
  });

  it("reports a local failure without a second provider", async () => {
    const speech = await engine(async job => {
      if ("probe" in job) return probe;
      throw new Error("model failed");
    });
    const result = await speech.generate({ voiceId: "kokoro:zm_072", text: "饭还热着，先吃两口吧。", speed: 0.95 });
    expect(result).toMatchObject({ status: 503, body: { error: { code: "LOCAL_SPEECH_FAILED" } } });
  });

  it("rejects an invented voice id", async () => {
    const speech = await engine(async job => "probe" in job ? probe : wav());
    const result = await speech.generate({ voiceId: "kokoro:zm_999", sample: true });
    expect(result).toMatchObject({ status: 400, body: { error: { code: "LOCAL_SPEECH_INVALID" } } });
  });
});
