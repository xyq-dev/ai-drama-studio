import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerRealMediaRuntime } from "@ai-drama/providers";
import { loadApiEnv } from "../config/env";
import { adminBootstrap } from "./admin-bootstrap";
import { AdminMediaKeysService } from "./admin-media-keys.service";
import { provisionMediaEnvironment } from "./real-media-provision";

const SYNTHETIC = "synthetic-openai-media-key-never-live";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const base = {
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:55432/unused",
  REDIS_URL: "redis://127.0.0.1:56379",
  S3_ENDPOINT: "http://127.0.0.1:59000",
  S3_REGION: "us-east-1",
  S3_BUCKET: "test",
  S3_ACCESS_KEY_ID: "unused",
  S3_SECRET_ACCESS_KEY: "unused",
  APP_WORKSPACE_ID: WORKSPACE,
};
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(extra: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "admin-media-keys-"));
  await chmod(directory, 0o700);
  directories.push(directory);
  const env = loadApiEnv({
    ...base,
    MODEL_ADMIN_ENABLED: "true",
    MODEL_ADMIN_MASTER_KEY: randomBytes(32).toString("hex"),
    MODEL_ADMIN_CONFIG_PATH: join(directory, "models.enc"),
    ...extra,
  });
  return { env, bootstrap: adminBootstrap(env)!, directory };
}

describe.skipIf(process.platform === "win32")("admin media keys service", () => {
  it("persists speech with its own workspace, without activating it or changing the media key", async () => {
    const { bootstrap, directory } = await fixture();
    const env = {
      DASHSCOPE_IMAGE_WORKSPACE_ID: "ws-image", DASHSCOPE_MEDIA_API_KEY: "synthetic-media-old",
      DASHSCOPE_MEDIA_PRICE_IMAGE: "0.2", DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER: "0.0001", REAL_MEDIA_PRICE_VERSION: "demo",
      REAL_MEDIA_VOICE_PROVIDER: "minimax-tts",
    };
    const settings = { ...env, MODEL_ADMIN_CONFIG_PATH: bootstrap.path, MODEL_ADMIN_MASTER_KEY: bootstrap.masterKey.toString("hex") };
    await expect(provisionMediaEnvironment(settings)).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
    const runtime = new ServerRealMediaRuntime(WORKSPACE, env, false);
    const service = await AdminMediaKeysService.open(bootstrap, env, runtime);
    expect((await service.view()).bailian).toEqual({
      runtimeReady: false, imagePriceConfigured: true, videoPriceConfigured: false, speechPriceConfigured: true,
      speechKeyConfigured: false, speechWorkspaceId: null, imageWorkspaceId: "ws-image", speechSelected: false,
    });
    expect(await service.bailianCredential("voice")).toEqual({ revision: 0, apiKey: null, workspaceId: null });
    const input = { expectedRevision: 0, workspaceId: "ws-speech", apiKey: "synthetic-voice-one" };
    const view = await service.updateBailianSpeech(input);
    expect(view).toMatchObject({
      savedRevision: 1, source: "managed", pendingRestart: false,
      bailian: { speechKeyConfigured: true, speechSelected: false, speechWorkspaceId: "ws-speech", runtimeReady: false },
    });
    expect(JSON.stringify(view)).not.toMatch(/synthetic-|admin-[0-9a-f]{8}/);
    expect(await readFile(join(directory, "media-keys.enc"), "utf8")).not.toMatch(/synthetic-|ws-speech/);
    expect(runtime.mediaEnvironment()).toMatchObject({
      DASHSCOPE_TTS_WORKSPACE_ID: "ws-speech", DASHSCOPE_TTS_API_KEY: input.apiKey,
      DASHSCOPE_MEDIA_API_KEY: "synthetic-media-old", REAL_MEDIA_VOICE_PROVIDER: "minimax-tts",
    });
    for (const feature of ["storyboard", "video"] as const) {
      expect(await service.bailianCredential(feature)).toEqual({ revision: 1, apiKey: "synthetic-media-old", workspaceId: "ws-image" });
    }
    expect(await service.bailianCredential("voice")).toEqual({ revision: 1, apiKey: input.apiKey, workspaceId: "ws-speech" });
    await expect(service.updateBailianSpeech(input)).rejects.toMatchObject({ status: 409 });
    await expect(service.updateSlot({ expectedRevision: 0, slot: "DASHSCOPE_MEDIA_API_KEY", secretAction: "clear" }))
      .rejects.toMatchObject({ status: 409 });
    const first = runtime.mediaEnvironment().DASHSCOPE_TTS_CREDENTIAL_VERSION;
    await service.updateBailianSpeech({ ...input, expectedRevision: 1 });
    expect(runtime.mediaEnvironment().DASHSCOPE_TTS_CREDENTIAL_VERSION).toBe(first);
    const replacement = { expectedRevision: 2, apiKey: "synthetic-voice-two", workspaceId: "ws-new" };
    await service.updateBailianSpeech(replacement);
    const next = runtime.mediaEnvironment();
    expect(next.DASHSCOPE_TTS_CREDENTIAL_VERSION).not.toBe(first);
    const plan = await provisionMediaEnvironment(settings);
    expect(plan.DASHSCOPE_TTS_CREDENTIAL_VERSION).toBe(next.DASHSCOPE_TTS_CREDENTIAL_VERSION);
    expect(plan.DASHSCOPE_TTS_API_KEY).toBe(replacement.apiKey);
    const reopened = await AdminMediaKeysService.open(bootstrap, env, null);
    expect(await reopened.bailianCredential("voice")).toEqual({ revision: 3, apiKey: replacement.apiKey, workspaceId: "ws-new" });
    expect(JSON.stringify(await reopened.view())).not.toMatch(/synthetic-/);
  });

  it("rejects legacy plan credentials, accidental credential reflection and unversioned prices", async () => {
    const { bootstrap } = await fixture();
    const env = {
      DASHSCOPE_MEDIA_API_KEY: "sk-sp-test-only", DASHSCOPE_TTS_API_KEY: "synthetic-speech",
      DASHSCOPE_IMAGE_WORKSPACE_ID: "sk-sp-test-only", DASHSCOPE_TTS_WORKSPACE_ID: "synthetic-speech",
      DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "1", DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER: "0.1",
    };
    const service = await AdminMediaKeysService.open(bootstrap, env, null);
    const view = await service.view();
    expect(view.bailian).toMatchObject({
      videoPriceConfigured: false, speechPriceConfigured: false, speechWorkspaceId: null, imageWorkspaceId: null,
    });
    expect(view.slots.find((s) => s.slot === "DASHSCOPE_MEDIA_API_KEY")?.keyConfigured).toBe(false);
    expect(await service.bailianCredential("video")).toEqual({ revision: 0, apiKey: null, workspaceId: null });
    expect(await service.bailianCredential("voice")).toEqual({ revision: 0, apiKey: null, workspaceId: null });
    expect(JSON.stringify(view)).not.toMatch(/sk-sp-test|synthetic-speech/);
    await expect(service.updateSlot({ expectedRevision: 0, slot: "DASHSCOPE_MEDIA_API_KEY", secretAction: "replace", apiKey: "sk-sp-test-only" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(service.updateBailianSpeech({ expectedRevision: 0, workspaceId: "voice", apiKey: "sk-sp-test-only" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(service.updateBailianSpeech({ expectedRevision: 0, workspaceId: env.DASHSCOPE_TTS_API_KEY, apiKey: "new-voice-key" }))
      .rejects.toMatchObject({ status: 400 });
    expect(await service.publishFromFeature("DASHSCOPE_MEDIA_API_KEY", "sk-sp-test-only")).toBe("conflict");
    expect((await service.view()).savedRevision).toBe(0);
  });

  it("does not let a historical Bailian feature overwrite a process key or undo a managed clear on restart", async () => {
    const slot = "DASHSCOPE_MEDIA_API_KEY";
    const { bootstrap } = await fixture();
    const env = { [slot]: "synthetic-process-key" };
    const legacy = "synthetic-legacy-key";
    const service = await AdminMediaKeysService.open(bootstrap, env, null);
    expect(await service.classifyFeatureKey(slot, legacy)).toBe("conflict");
    expect(await service.publishFromFeature(slot, legacy)).toBe("conflict");
    expect(await service.publishFromFeature(slot, env[slot])).toBe("unchanged");
    expect(await service.bailianCredential("storyboard")).toMatchObject({ revision: 0, apiKey: env[slot] });
    const missing = await AdminMediaKeysService.open(bootstrap, {}, null);
    expect(await missing.publishFromFeature(slot, legacy)).toBe("applied");
    expect(await missing.bailianCredential("storyboard")).toMatchObject({ revision: 1, apiKey: legacy });
    await missing.updateSlot({ slot, secretAction: "clear", expectedRevision: 1 });
    const restarted = await AdminMediaKeysService.open(bootstrap, env, null);
    expect(await restarted.publishFromFeature(slot, legacy)).toBe("conflict");
    expect(await restarted.bailianCredential("video")).toMatchObject({ revision: 2, apiKey: null });
  });

  it("hot-reloads a replaced key into the runtime and never returns the secret", async () => {
    const { bootstrap } = await fixture();
    const processMediaEnv = {
      OPENAI_MEDIA_API_KEY: "stale-env-openai-media-key",
      DASHSCOPE_MEDIA_API_KEY: "env-dashscope-media-key",
      REAL_MEDIA_ENABLED: "false",
    };
    const runtime = new ServerRealMediaRuntime(WORKSPACE, processMediaEnv, false);
    const service = await AdminMediaKeysService.open(bootstrap, processMediaEnv, runtime);
    const before = await service.view();
    expect(before.slots.find((s) => s.slot === "OPENAI_MEDIA_API_KEY")).toMatchObject({
      status: "saved",
      source: "environment",
      managed: false,
    });
    expect(JSON.stringify(before)).not.toContain("stale-env-openai-media-key");

    const saved = await service.updateSlot({
      expectedRevision: 0,
      slot: "OPENAI_MEDIA_API_KEY",
      secretAction: "replace",
      apiKey: SYNTHETIC,
    });
    expect(saved.pendingRestart).toBe(false);
    expect(saved.slots.find((s) => s.slot === "OPENAI_MEDIA_API_KEY")).toMatchObject({
      status: "saved",
      source: "managed",
      managed: true,
      keyConfigured: true,
      priceConfigured: false,
      serviceState: "saved_not_ready",
    });
    expect(JSON.stringify(saved)).not.toContain(SYNTHETIC);
    expect(runtime.mediaEnvironment().OPENAI_MEDIA_API_KEY).toBe(SYNTHETIC);
    expect(await readFile(join(bootstrap.path.replace(/models\.enc$/, "media-keys.enc")), "utf8")).not.toContain(SYNTHETIC);
  });

  it("managed clear never falls back to a stale environment secret", async () => {
    const { bootstrap } = await fixture();
    const processMediaEnv = { MINIMAX_API_KEY: "stale-env-minimax-key-value" };
    const runtime = new ServerRealMediaRuntime(WORKSPACE, processMediaEnv, false);
    const reload = vi.spyOn(runtime, "reloadMediaApiKeys");
    const service = await AdminMediaKeysService.open(bootstrap, processMediaEnv, runtime);
    await service.updateSlot({ expectedRevision: 0, slot: "MINIMAX_API_KEY", secretAction: "replace", apiKey: "synthetic-minimax-key-aa" });
    const cleared = await service.updateSlot({ expectedRevision: 1, slot: "MINIMAX_API_KEY", secretAction: "clear" });
    expect(cleared.slots.find((s) => s.slot === "MINIMAX_API_KEY")).toMatchObject({
      status: "empty",
      managed: true,
      source: "none",
      keyConfigured: false,
      serviceState: "unconfigured",
    });
    expect(runtime.mediaEnvironment().MINIMAX_API_KEY).toBeUndefined();
    expect(reload).toHaveBeenCalled();
    expect(JSON.stringify(cleared)).not.toMatch(/stale-env-minimax|synthetic-minimax/);
  });

  it("leaves never-managed slots on env fallback", async () => {
    const { bootstrap } = await fixture();
    const processMediaEnv = { DASHSCOPE_MEDIA_API_KEY: "env-only-dashscope-media-key" };
    const runtime = new ServerRealMediaRuntime(WORKSPACE, processMediaEnv, false);
    const service = await AdminMediaKeysService.open(bootstrap, processMediaEnv, runtime);
    await service.updateSlot({
      expectedRevision: 0,
      slot: "OPENAI_MEDIA_API_KEY",
      secretAction: "replace",
      apiKey: SYNTHETIC,
    });
    const view = await service.view();
    expect(view.slots.find((s) => s.slot === "DASHSCOPE_MEDIA_API_KEY")).toMatchObject({
      managed: false,
      source: "environment",
      keyConfigured: true,
    });
    expect(runtime.mediaEnvironment().DASHSCOPE_MEDIA_API_KEY).toBe("env-only-dashscope-media-key");
  });
});
