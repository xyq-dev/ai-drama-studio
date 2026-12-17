import { randomUUID } from "node:crypto";
import { BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL, speechVoiceSchema } from "@ai-drama/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../config/env";
import { BailianSpeech } from "./bailian-speech";
import { SpeechRefusal } from "./bailian-speech-budget";
import { BailianTtsRejected } from "./bailian-tts-transport";

const caller = { actorId: "server-owner", projectId: randomUUID(), key: randomUUID() };
const line = { confirmed: true, voiceId: "xunanchuan_v3.1", text: "晚安！", speed: 1, instruction: "放松" };
const audio = Buffer.from("audio");
const env = {
  NODE_ENV: "production", BAILIAN_TTS_ENABLED: true, BAILIAN_TTS_ALLOW_PRODUCTION: true,
  BAILIAN_TTS_WORKSPACE_ID: "ws-studio", BAILIAN_TTS_API_KEY: "sk-test-only-123",
} as ApiEnv;
function setup() {
  const render = vi.fn(async () => audio);
  const settle = vi.fn(async () => {});
  const reserve = vi.fn(async () => settle);
  return { render, reserve, settle, service: new BailianSpeech({ render, reserve }) };
}
describe("Bailian director boundaries", () => {
  it("keeps the entire cloud path off by default, without auth, on plan keys or untrusted workspaces", async () => {
    const { reserve } = setup();
    for (const patch of [{ BAILIAN_TTS_ENABLED: false }, { BAILIAN_TTS_ALLOW_PRODUCTION: false },
      { BAILIAN_TTS_API_KEY: "" }, { BAILIAN_TTS_API_KEY: "sk-sp-123456789" },
      { BAILIAN_TTS_WORKSPACE_ID: "ws-test.example" }, { BAILIAN_TTS_WORKSPACE_ID: "" }, null]) {
      const service = BailianSpeech.fromEnv({ ...env, ...patch }, patch !== null, reserve);
      expect((await service.catalog("actor")).body).toMatchObject({ available: false, voices: [] });
      expect((await service.generate(line, caller)).status).toBe(503);
    }
    expect(reserve).not.toHaveBeenCalled();
  });
  it("lists only the four cloud voices without sending a request or leaking configuration", async () => {
    const { reserve } = setup();
    const service = BailianSpeech.fromEnv(env, true, reserve);
    const catalog = (await service.catalog("actor")).body as { voices: Array<Record<string, unknown>> };
    expect(catalog).toMatchObject({ accountId: "actor", available: true, catalogVersion: BAILIAN_TTS_MODEL });
    expect(catalog.voices.map(v => v.voiceId)).toEqual(["longanlingxin_v3.1","xunanchuan_v3.1","longanhuan_v3.1","longanfengyue_v3.1"]);
    for (const item of catalog.voices) {
      const { speedMin, speedMax, description, ...voice } = item;
      expect([speedMin, speedMax, description]).toEqual([0.7, 1.4, expect.any(String)]);
      expect(speechVoiceSchema.safeParse(voice).success).toBe(true);
    }
    expect(JSON.stringify(catalog)).not.toMatch(/sk-test|ws-studio/);
    expect(reserve).not.toHaveBeenCalled();
  });
  it("refuses unexpected fields, spoofed samples, missing approval, invalid text, keys and speed before any hold", async () => {
    const { service, reserve } = setup();
    for (const patch of [{ voiceId: "legacy" }, { sample: true }, { model: "other" }, { url: "https://other.test" },
      { confirmed: false }, { confirmed: undefined }, { speed: 0.69 }, { speed: 1.41 }, { speed: NaN },
      { text: "？" }, { text: "a\nb" }, { text: "a".repeat(161) }, { instruction: "x".repeat(501) }]) {
      expect((await service.generate({ ...line, ...patch }, caller)).status).toBe(400);
    }
    for (const key of [undefined, "", "not-an-id"]) expect((await service.generate(line, { ...caller, key })).status).toBe(400);
    expect(reserve).not.toHaveBeenCalled();
  });
  it("charges the fixed sample once and passes only the server sample to the provider", async () => {
    const { service, render, reserve, settle } = setup();
    const result = await service.generate({ voiceId: line.voiceId, sample: true, confirmed: true }, caller);
    expect(result).toEqual({ status: 200, body: audio });
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ ...caller, sample: true, requestHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(render).toHaveBeenCalledWith({ text: BAILIAN_SAMPLE_TEXT, voiceId: line.voiceId, speed: 1 }, undefined);
    expect(settle).toHaveBeenCalledWith("sent");
  });
  it("blocks overlapping requests, including new keys, until the first request settles", async () => {
    const { service, reserve, render } = setup();
    const first = service.generate(line, caller);
    expect((await service.generate(line, { ...caller, key: randomUUID() })).status).toBe(429);
    expect((await first).status).toBe(200);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...caller, characters: 5, sample: false }));
    expect(JSON.stringify(reserve.mock.calls)).not.toMatch(/晚安|放松/);
    expect(render).toHaveBeenCalledTimes(1);
  });
  it("fails closed before dispatch when quota or idempotency cannot authorize", async () => {
    const { service, reserve, render } = setup();
    for (const status of [403, 409, 429, 503]) {
      reserve.mockRejectedValueOnce(status === 503 ? new Error("private database") : new SpeechRefusal(status, "DENIED", "拒绝"));
      const result = await service.generate(line, caller);
      expect(result.status).toBe(status);
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(render).not.toHaveBeenCalled();
  });
  it("cancels before reservation or releases a hold if disconnected before dispatch", async () => {
    const { service, render, reserve, settle } = setup();
    const controller = new AbortController();
    expect((await service.generate(line, caller, AbortSignal.abort())).status).toBe(409);
    expect(reserve).not.toHaveBeenCalled();
    reserve.mockImplementationOnce(async () => { controller.abort(); return settle; });
    expect((await service.generate(line, caller, controller.signal)).status).toBe(409);
    expect(settle).toHaveBeenCalledWith("unsent");
    expect(render).not.toHaveBeenCalled();
  });
  it("marks ambiguous outcomes without disclosing secrets or retrying and releases explicit rejections", async () => {
    const { render, settle, service } = setup();
    render.mockRejectedValueOnce(new Error("secret upstream")).mockRejectedValueOnce(new BailianTtsRejected("secret"));
    const result = await service.generate(line, caller);
    expect(result).toMatchObject({ status: 502, body: { error: { code: "BAILIAN_SPEECH_UNKNOWN" } } });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(render).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith("unknown");
    expect((await service.generate(line, { ...caller, key: randomUUID() })).status).toBe(503);
    expect(settle).toHaveBeenLastCalledWith("unsent");
  });
  it("does not discard paid audio or retry if finalizing the local receipt fails", async () => {
    const { render, settle, service } = setup();
    settle.mockRejectedValueOnce(new Error("disk"));
    expect(await service.generate(line, caller)).toEqual({ status: 200, body: audio });
    expect(render).toHaveBeenCalledTimes(1);
  });
});

describe("Bailian live settings", () => {
  const initial = { apiKey: "sk-test-one", workspaceId: "ws-first", maxCallsPerDay: 100,
    recommendationEnabled: true, generationEnabled: true };
  const sample = { confirmed: true, voiceId: line.voiceId, sample: true };
  function live() {
    const { reserve, settle } = setup();
    const resolve = vi.fn<() => Promise<typeof initial | null>>().mockResolvedValue(initial);
    const reserveFor = vi.fn((_limit: number) => reserve);
    const render = vi.fn(async () => audio);
    const service = BailianSpeech.dynamic(resolve, reserveFor, render);
    return { resolve, reserveFor, render, settle, service };
  }
  it("reads updates on each request and uses the newly selected limit and credentials without exposing them", async () => {
    const { resolve, reserveFor, render, service } = live();
    const first = await service.catalog("actor");
    expect(first.body).toMatchObject({ available: true, recommendationEnabled: true, generationEnabled: true });
    expect(JSON.stringify(first)).not.toMatch(/sk-test|ws-first|apiKey|workspaceId|maxCallsPerDay/);
    expect(reserveFor).not.toHaveBeenCalled();
    expect((await service.generate(line, caller)).status).toBe(200);
    expect(reserveFor).toHaveBeenLastCalledWith(100);
    const changed = { ...initial, apiKey: "sk-test-two", workspaceId: "ws-second", maxCallsPerDay: 7, recommendationEnabled: false };
    resolve.mockResolvedValue(changed);
    expect((await service.generate(line, { ...caller, key: randomUUID() })).status).toBe(200);
    expect(reserveFor).toHaveBeenLastCalledWith(7);
    expect(render).toHaveBeenLastCalledWith({ apiKey: changed.apiKey, workspaceId: changed.workspaceId }, expect.objectContaining({ text: line.text }), undefined);
    const next = await service.catalog("actor");
    expect(next.body).toMatchObject({ recommendationEnabled: false, generationEnabled: true, available: true });
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(render).toHaveBeenCalledTimes(2);
  });
  it("allows only the fixed sample when one-click generation is off and stops both when disabled", async () => {
    const { resolve, reserveFor, render, service } = live();
    resolve.mockResolvedValue({ ...initial, generationEnabled: false });
    expect((await service.catalog("actor")).body).toMatchObject({ available: true, generationEnabled: false, recommendationEnabled: true });
    expect(await service.generate(line, caller)).toMatchObject({ status: 403, body: { error: { code: "BAILIAN_GENERATION_DISABLED" } } });
    expect(reserveFor).not.toHaveBeenCalled();
    expect((await service.generate(sample, caller)).status).toBe(200);
    expect(render).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { voiceId: line.voiceId, text: BAILIAN_SAMPLE_TEXT, speed: 1 }, undefined);
    resolve.mockResolvedValue(null);
    expect((await service.generate(sample, { ...caller, key: randomUUID() })).status).toBe(503);
    expect((await service.catalog("actor")).body).toMatchObject({
      accountId: "actor", available: false, voices: [], generationEnabled: false, recommendationEnabled: false,
    });
    expect(reserveFor).toHaveBeenCalledOnce();
  });
  it("fails closed after a storage error or invalid configuration even after successful reads", async () => {
    const { resolve, reserveFor, render, service } = live();
    expect((await service.catalog("actor")).body).toMatchObject({ available: true });
    resolve.mockRejectedValue(new Error("private path and key"));
    expect(JSON.stringify(await service.catalog("actor"))).not.toContain("private");
    expect((await service.generate(line, caller)).status).toBe(503);
    for (const patch of [{ apiKey: "sk-sp-test-key" }, { workspaceId: "a.bad.test" }, { maxCallsPerDay: NaN },
      { maxCallsPerDay: 0 }, { maxCallsPerDay: 10_001 }, { maxCallsPerDay: 1.1 }, { generationEnabled: undefined }]) {
      resolve.mockResolvedValue({ ...initial, ...patch } as typeof initial);
      expect((await service.catalog("actor")).body).toMatchObject({ available: false });
      expect((await service.generate(sample, caller)).status).toBe(503);
    }
    expect(render).not.toHaveBeenCalled();
    expect(reserveFor).not.toHaveBeenCalled();
  });
  it("keeps the same actor lock while resolving settings, and aborts before a quota hold", async () => {
    const { resolve, service, reserveFor } = live();
    const controller = new AbortController();
    const first = service.generate(line, caller, controller.signal);
    resolve.mockResolvedValue({ ...initial, maxCallsPerDay: 2 });
    const overlapping = service.generate(line, { ...caller, key: randomUUID() });
    controller.abort();
    expect((await overlapping).status).toBe(429);
    expect((await first).status).toBe(409);
    expect(reserveFor).not.toHaveBeenCalled();
    expect((await service.generate(line, caller)).status).toBe(200);
    expect(reserveFor).toHaveBeenCalledExactlyOnceWith(2);
  });
});
