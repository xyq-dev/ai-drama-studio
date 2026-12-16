import { describe, expect, it, vi } from "vitest";
import { speechVoiceSchema } from "@ai-drama/contracts";
import type { ApiEnv } from "../config/env";
import { LocalSpeech } from "./local-speech";

const input = { text: "风停了。", speed: 1, voiceId: "kokoro:zf_005" };
const ready = Buffer.from("ready");
const audio = Buffer.from("524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000008000", "hex");

describe("offline Mandarin speech", () => {
  it("only admits logged-in installations with explicit, absolute local configuration", async () => {
    const env = { LOCAL_SPEECH_ENABLED: true, LOCAL_SPEECH_PYTHON: "/missing/python", LOCAL_SPEECH_MODEL_DIR: "/models" } as ApiEnv;
    for (const engine of [new LocalSpeech(), LocalSpeech.fromEnv(env, false), LocalSpeech.fromEnv(env, true),
      LocalSpeech.fromEnv({ ...env, LOCAL_SPEECH_ENABLED: false }, true),
      LocalSpeech.fromEnv({ ...env, LOCAL_SPEECH_PYTHON: "./tool" }, true)]) {
      await expect(engine.catalog("owner")).resolves.toMatchObject({ status: 200,
        body: { accountId: "owner", available: false, reasonCode: "LOCAL_SPEECH_UNAVAILABLE", voices: [] } });
      await expect(engine.generate(input)).resolves.toMatchObject({ status: 503, body: { error: { code: "LOCAL_SPEECH_UNAVAILABLE" } } });
    }
  });

  it("shares the probe, not user identity or text, and limits synthesis to the six pinned voice IDs", async () => {
    const run = vi.fn(async (job: object) => "probe" in job ? ready : audio);
    const engine = new LocalSpeech(run);
    const [a, b] = await Promise.all([engine.catalog("alice"), engine.catalog("bob")]);
    expect(run).toHaveBeenCalledOnce();
    expect(a.body).toMatchObject({ accountId: "alice", available: true });
    expect(b.body).toMatchObject({ accountId: "bob", available: true });
    const voices = (a.body as { voices: Array<Record<string, unknown>> }).voices;
    expect(voices).toHaveLength(6);
    for (const { description, speedMin, speedMax, ...record } of voices) {
      const voice = speechVoiceSchema.parse(record);
      expect(voice.voiceId).toBe(voice.catalogVoiceId);
      expect(description).toBeTruthy();
      expect(voice.capabilities).toMatchObject({ speedMin, speedMax, maxTextCharacters: 160 });
      expect(await engine.generate({ voiceId: voice.voiceId, sample: true })).toEqual({ status: 200, body: audio });
    }
    expect(run.mock.calls.slice(1).map(([job]) => job)).toEqual([5, 64, 45, 3, 80, 72].map(sid => ({
      sid, speed: 1, text: "风停了，你听，远处传来了海浪的声音。",
    })));
  });

  it("never lets a request select a program, extra model, external endpoint, voice or unbounded input", async () => {
    const run = vi.fn(async () => audio);
    const engine = new LocalSpeech(run);
    for (const value of [{ ...input, voiceId: "kokoro:zf_999" }, { ...input, sid: 99 }, { ...input, speed: 1.401 },
      { ...input, speed: 0.699 }, { ...input, speed: "1" }, { ...input, text: " " }, { ...input, text: "呀".repeat(161) },
      { ...input, text: "啊\0" }, { ...input, sample: true }, { ...input, python: "tool" }, { ...input, url: "file:///" }]) {
      expect(await engine.generate(value)).toMatchObject({ status: 400 });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("allows one active inference, returns busy without queuing, and releases the slot on completion", async () => {
    const hold = Promise.withResolvers<Buffer>();
    const started = Promise.withResolvers<void>();
    const run = vi.fn(async (job: object) => {
      if ("probe" in job) return ready;
      started.resolve();
      return hold.promise;
    });
    const engine = new LocalSpeech(run);
    const task = engine.generate(input);
    await started.promise;
    expect(await engine.generate(input)).toMatchObject({ status: 429, body: { error: { code: "LOCAL_SPEECH_BUSY" } } });
    hold.resolve(audio);
    await expect(task).resolves.toEqual({ status: 200, body: audio });
    expect(await engine.generate(input)).toMatchObject({ status: 200 });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("refuses malformed output, cancellation and process failures without reflecting local details", async () => {
    const broken = Buffer.from(audio);
    broken.writeUInt32LE(44100, 24);
    for (const output of [Buffer.from("bad"), broken, undefined]) {
      const engine = new LocalSpeech(async job => {
        if ("probe" in job) return ready;
        if (!output) throw new Error("private child stderr");
        return output;
      });
      const result = await engine.generate(input);
      expect(result).toMatchObject({ status: 503, body: { error: { code: "LOCAL_SPEECH_FAILED" } } });
      expect(JSON.stringify(result)).not.toContain("private");
    }
    const run = vi.fn(async () => ready);
    expect(await new LocalSpeech(run).generate(input, AbortSignal.abort())).toMatchObject({ status: 503 });
    expect(run).toHaveBeenCalledOnce();
  });
});
