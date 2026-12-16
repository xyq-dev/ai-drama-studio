import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyManagedMediaKeys, ServerRealMediaRuntime, type RealMediaHttpTransport } from "@ai-drama/providers";
import { mediaKeyVaultBootstrap, openWorkerMediaKeyVault, refreshWorkerMediaKeys } from "./media-key-reload";

describe("worker media key vault bootstrap", () => {
  it.skipIf(process.platform === "win32")("refreshes speech separately and keeps the last media version for polling only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "worker-bailian-reload-"));
    try {
      const bootstrap = { MODEL_ADMIN_CONFIG_PATH: join(directory, "models.enc"), MODEL_ADMIN_MASTER_KEY: randomBytes(32).toString("hex") };
      const env = {
        REAL_MEDIA_ENABLED: "true", REAL_MEDIA_VOICE_PROVIDER: "dashscope-media",
        REAL_MEDIA_PRICE_VERSION: "test-only", REAL_MEDIA_RECEIPT_KEY: randomBytes(32).toString("base64"),
        DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "1", DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER: "0.1",
      };
      const vault = (await openWorkerMediaKeyVault(bootstrap))!;
      const workspace = "00000000-0000-4000-8000-000000000001";
      const transport = vi.fn<RealMediaHttpTransport>(async () => ({
        status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ output: { task_id: "test_video", task_status: "PENDING" } })),
      }));
      const worker = new ServerRealMediaRuntime(workspace, env, true, transport);
      const slot = { slot: "DASHSCOPE_MEDIA_API_KEY", secretAction: "replace", apiKey: "synthetic-media-one" } as const;
      await vault.updateSlot({ ...slot, expectedRevision: 0 });
      await refreshWorkerMediaKeys(vault, env, worker);
      const video = (await worker.configurationFor("video.generate"))!;
      expect(video.model).toBe("wan2.6-i2v-flash");
      expect(await worker.configurationFor("audio.tts", "creator")).toBeNull();
      await vault.updateBailianSpeech({ expectedRevision: 1, apiKey: "synthetic-speech-one", workspaceId: "ws-one" });
      await refreshWorkerMediaKeys(vault, env, worker);
      const speech = (await worker.configurationFor("audio.tts", "creator"))!;
      expect(speech.parameters.creatorVoice).toBe(true);
      expect(await worker.configurationFor("video.generate")).toEqual(video);
      await vault.updateSlot({ ...slot, expectedRevision: 2 });
      await refreshWorkerMediaKeys(vault, env, worker);
      expect(await worker.configurationFor("video.generate")).toEqual(video);
      await vault.updateSlot({ ...slot, expectedRevision: 3, apiKey: "synthetic-media-two" });
      await refreshWorkerMediaKeys(vault, env, worker);
      expect((await worker.configurationFor("video.generate"))!.credentialVersion).not.toBe(video.credentialVersion);
      await expect(worker.adapterFor(video, "submit")).rejects.toThrow("REAL_MEDIA_CONFIGURATION_CHANGED");
      await (await worker.adapterFor(video, "query")).inspect("test_video");
      expect(transport).toHaveBeenCalledOnce();
      expect(transport.mock.calls[0]![0]).toMatchObject({ method: "GET", headers: { Authorization: "Bearer synthetic-media-one" } });
      expect(await worker.configurationFor("audio.tts", "creator")).toEqual(speech);
      await vault.updateBailianSpeech({ expectedRevision: 4, apiKey: "synthetic-speech-two", workspaceId: "ws-two" });
      await refreshWorkerMediaKeys(vault, env, worker);
      await expect(worker.adapterFor(speech, "submit")).rejects.toThrow("REAL_MEDIA_CREDENTIAL_VERSION_UNAVAILABLE");
      const restarted = new ServerRealMediaRuntime(workspace, applyManagedMediaKeys(env, (await vault.read()).saved), true, transport);
      expect(await restarted.configurationFor("audio.tts", "creator")).toEqual(await worker.configurationFor("audio.tts", "creator"));
      expect(await restarted.configurationFor("video.generate")).toEqual(await worker.configurationFor("video.generate"));
      await vault.updateSlot({ ...slot, expectedRevision: 5, apiKey: "synthetic-media-three" });
      await refreshWorkerMediaKeys(vault, env, worker);
      await expect(worker.adapterFor(video, "query")).rejects.toThrow("REAL_MEDIA_CREDENTIAL_VERSION_UNAVAILABLE");
      expect(transport).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("stays unused only when both MODEL_ADMIN path and master key are absent", () => {
    expect(mediaKeyVaultBootstrap({})).toBeNull();
  });

  it("fails closed on a partial or malformed vault configuration", () => {
    expect(() => mediaKeyVaultBootstrap({ MODEL_ADMIN_CONFIG_PATH: "/private/models/models.enc" })).toThrow(
      "MODEL_ADMIN_MEDIA_KEY_VAULT_MISCONFIGURED",
    );
    expect(() => mediaKeyVaultBootstrap({ MODEL_ADMIN_MASTER_KEY: "a".repeat(64) })).toThrow(
      "MODEL_ADMIN_MEDIA_KEY_VAULT_MISCONFIGURED",
    );
    expect(() =>
      mediaKeyVaultBootstrap({
        MODEL_ADMIN_CONFIG_PATH: "/private/models/models.enc",
        MODEL_ADMIN_MASTER_KEY: "not-hex",
      }),
    ).toThrow("MODEL_ADMIN_MEDIA_KEY_VAULT_MISCONFIGURED");
  });

  it("opens the sibling media-keys path when both values are valid", () => {
    const bootstrap = mediaKeyVaultBootstrap({
      MODEL_ADMIN_CONFIG_PATH: "/private/models/models.enc",
      MODEL_ADMIN_MASTER_KEY: "a".repeat(64),
    });
    expect(bootstrap?.path).toBe("/private/models/media-keys.enc");
    expect(bootstrap?.masterKey).toHaveLength(32);
  });
});
