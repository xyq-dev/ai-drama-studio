import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL } from "@ai-drama/contracts";
import type { ApiEnv } from "../config/env";
import { BailianSpeech } from "../studio/bailian-speech";
import { SpeechRefusal } from "../studio/bailian-speech-budget";
import { BailianTtsConflict, type BailianTtsRecord } from "./bailian-tts-vault";
import { BailianTtsAdminService } from "./bailian-tts-admin.service";

const initial = { revision: 0, workspaceId: "llm-sample", apiKey: "sk-unit-test-only" };
const sample = { revision: 1, confirmed: true };
const audio = () => new Response('data:{"output":{"type":"sentence-synthesis","audio":{"data":"FAABAA=="}}}\n\ndata:{"output":{"finish_reason":"stop"}}\n\n',
  { headers: { "Content-Type": "text/event-stream" } });
const legacy = { BAILIAN_TTS_ENABLED: true, BAILIAN_TTS_WORKSPACE_ID: initial.workspaceId, BAILIAN_TTS_API_KEY: initial.apiKey };
function setup(patch: Partial<ApiEnv> = {}, loginEnabled = true) {
  const env = { NODE_ENV: "production", APP_WORKSPACE_ID: randomUUID(), BAILIAN_TTS_ALLOW_PRODUCTION: true, ...patch } as ApiEnv;
  let record: BailianTtsRecord | null = null;
  const vault = {
    read: vi.fn(async () => record),
    write: vi.fn(async (next: BailianTtsRecord) => {
      if (next.revision !== (record?.revision ?? 0) + 1) throw new BailianTtsConflict();
      record = next;
    }),
  };
  const request = vi.fn<typeof fetch>(async () => audio());
  const reserve = vi.fn(async () => async () => {});
  const reserveFor = vi.fn(() => reserve);
  const service = () => new BailianTtsAdminService({ env, loginEnabled, reserveFor, vault, request });
  const admin = service();
  const engine = BailianSpeech.dynamic(() => admin.runtime(), reserveFor);
  return { admin, service, request, vault, reserve, reserveFor, engine };
}

describe("Bailian model console and runtime integration", () => {
  it("does not contact a provider when the admin opens a blank configuration or saves a key", async () => {
    const { admin, request } = setup();
    expect(await admin.view()).toMatchObject({ keyConfigured: false, enabled: false, source: "none", maxCallsPerDay: 100 });
    const view = await admin.save(initial);
    expect(view).toMatchObject({ revision: 1, keyConfigured: true, verification: "untested", enabled: false });
    expect(JSON.stringify(view)).not.toContain(initial.apiKey);
    await expect(admin.activate({ revision: 1, enabled: true })).rejects.toMatchObject({ code: "BAILIAN_TRIAL_REQUIRED" });
    expect(request).not.toHaveBeenCalled();
    expect(await admin.runtime()).toBeNull();
  });

  it.each([{ apiKey: "sk-sp-token-plan" }, { apiKey: "SK-SP-token-plan" }, { apiKey: "••••••••" },
    { workspaceId: "ws.example.cn" }, { workspaceId: "sk-credential" }, { workspaceId: "../escape" },
    { apiKey: "abc\r\nattack" }, { model: "other" }, { baseURL: "https://other.invalid/" }, { enabled: true }])(
    "rejects invalid credentials or extra controls without dispatch %j", async patch => {
      const { admin, request, vault } = setup();
      await expect(admin.save({ ...initial, ...patch })).rejects.toMatchObject({ status: 400 });
      await expect(admin.check({ ...initial, ...patch })).rejects.toMatchObject({ status: 400 });
      expect(request).not.toHaveBeenCalled();
      expect(vault.write).not.toHaveBeenCalled();
    });

  it("checks a draft and a saved key against a Beijing directory only, with no side effects", async () => {
    const { admin, request, reserve } = setup();
    request.mockImplementation(async () => Response.json({ success: true, output: { models: [{ model: "other" }] } }));
    expect(await admin.check(initial)).toEqual({ connected: true });
    expect((await admin.view()).keyConfigured).toBe(false);
    await admin.save(initial);
    await admin.check({ revision: 1, workspaceId: initial.workspaceId });
    expect(request).toHaveBeenLastCalledWith("https://llm-sample.cn-beijing.maas.aliyuncs.com/api/v1/models?page_no=1&page_size=1",
      expect.objectContaining({ method: "GET", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer " + initial.apiKey }) }));
    expect(reserve).not.toHaveBeenCalled();
    expect(await admin.view()).toMatchObject({ revision: 1, verification: "untested", enabled: false });
  });

  it("sanitizes a directory refusal, an untrusted body, an oversized response and a timeout", async () => {
    const { admin, request } = setup();
    request.mockResolvedValueOnce(new Response(initial.apiKey, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ success: false, msg: initial.apiKey }))
      .mockResolvedValueOnce(new Response("x".repeat(262145))).mockRejectedValueOnce(new Error(initial.apiKey));
    for (const status of [422,502,502,502]) {
      const error = await admin.check(initial).catch(e => e);
      expect(error.status).toBe(status);
      expect(String(error)).not.toContain(initial.apiKey);
    }
  });

  it("requires an explicit trial with revision and unique request identity, then separate enablement", async () => {
    const { admin, service, engine, request, reserve, reserveFor } = setup();
    await admin.save(initial);
    for (const raw of [{ revision: 1 }, { ...sample, confirmed: false }, { ...sample, text: "forged" }]) {
      await expect(admin.trial(raw, randomUUID())).rejects.toMatchObject({ status: 400 });
    }
    await expect(admin.trial(sample, undefined)).rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
    const key = randomUUID();
    expect((await admin.trial(sample, key)).toString("ascii", 0, 4)).toBe("RIFF");
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ actorId: "server-owner", sample: true, key }));
    expect(reserveFor).toHaveBeenCalledWith(100);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: BAILIAN_TTS_MODEL, input: { text: BAILIAN_SAMPLE_TEXT, voice: "longanlingxin_v3.1" },
    });
    expect(await admin.view()).toMatchObject({ revision: 3, verification: "passed", enabled: false });
    expect((await engine.catalog("owner")).body).toMatchObject({ available: false });
    await service().activate({ revision: 3, enabled: true });
    expect((await engine.catalog("owner")).body).toMatchObject({ available: true });
    await expect(admin.trial({ ...sample, revision: 4 }, randomUUID())).rejects.toMatchObject({ code: "BAILIAN_DISABLE_FIRST" });
    await service().settings({ revision: 4, maxCallsPerDay: 42, recommendationEnabled: false, generationEnabled: true });
    expect((await engine.catalog("owner")).body).toMatchObject({ recommendationEnabled: false, generationEnabled: true });
    expect(await admin.runtime()).toMatchObject({ maxCallsPerDay: 42, apiKey: initial.apiKey });
    await admin.save({ revision: 5, workspaceId: "llm-other" });
    expect(await admin.view()).toMatchObject({ revision: 6, verifiedAt: null, verification: "untested", enabled: false });
    expect(await admin.runtime()).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("prevents concurrent trial dispatch and prevents a stale successful test activating a replacement key", async () => {
    const { admin, service, request } = setup();
    await admin.save(initial);
    const delayed = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(delayed.promise);
    const first = admin.trial(sample, randomUUID());
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await expect(admin.trial(sample, randomUUID())).rejects.toMatchObject({ code: "BAILIAN_SPEECH_BUSY" });
    await expect(service().trial(sample, randomUUID())).rejects.toMatchObject({ code: "ADMIN_CONFIG_CONFLICT" });
    await service().save({ ...initial, apiKey: "replacement-only", revision: 2 });
    delayed.resolve(audio());
    await expect(first).rejects.toBeInstanceOf(BailianTtsConflict);
    expect((await admin.view()).verification).toBe("untested");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("blocks trials and enablement under production restrictions or disabled site auth", async () => {
    for (const { admin, request } of [setup({ BAILIAN_TTS_ALLOW_PRODUCTION: false }), setup({}, false)]) {
      await admin.save(initial);
      await expect(admin.trial(sample, randomUUID())).rejects.toMatchObject({ status: 403 });
      await expect(admin.activate({ revision: 1, enabled: true })).rejects.toMatchObject({ status: 403 });
      expect(await admin.runtime()).toBeNull();
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("handles an unknown dispatch, explicit rejection and quota exhaustion without automatic retries", async () => {
    const { admin, request, reserve } = setup();
    await admin.save(initial);
    request.mockRejectedValueOnce(new Error(initial.apiKey)).mockResolvedValueOnce(new Response("secret", { status: 403 }));
    await expect(admin.trial(sample, randomUUID())).rejects.toMatchObject({ code: "BAILIAN_SPEECH_UNKNOWN" });
    expect((await admin.view()).verification).toBe("unknown");
    await expect(admin.trial({ revision: 2, confirmed: true }, randomUUID())).rejects.toMatchObject({ code: "BAILIAN_SPEECH_REJECTED" });
    expect((await admin.view()).verification).toBe("failed");
    reserve.mockRejectedValueOnce(new SpeechRefusal(429, "BAILIAN_SPEECH_LIMIT", "quota"));
    await expect(admin.trial({ revision: 4, confirmed: true }, randomUUID())).rejects.toMatchObject({ status: 429 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("uses the original environment only before management, never after stop or a vault read failure", async () => {
    const { admin, engine, vault, service } = setup(legacy);
    expect(await admin.view()).toMatchObject({ source: "environment", enabled: true });
    await admin.activate({ revision: 0, enabled: false });
    expect(await service().runtime()).toBeNull();
    vault.read.mockRejectedValueOnce(new Error("corrupt"));
    expect((await engine.catalog("owner")).body).toMatchObject({ available: false });
    await expect(admin.settings({ maxCallsPerDay: 0, revision: 1, recommendationEnabled: true, generationEnabled: true })).rejects.toMatchObject({ status: 400 });
    await expect(admin.save(initial)).rejects.toMatchObject({ status: 409 });
  });
});
