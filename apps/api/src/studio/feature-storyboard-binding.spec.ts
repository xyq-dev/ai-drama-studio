import { describe, expect, it, vi } from "vitest";
import { resolveAutoCreationMediaOptions } from "@ai-drama/domain";
import { ServerRealMediaRuntime } from "@ai-drama/providers";
import type { FeatureServerBinding } from "../admin/feature-config.service";
import { storyboardImageBinding } from "./feature-storyboard-binding";

const workspace = "11111111-1111-4111-8111-111111111111";
const profile = {
  REAL_MEDIA_ENABLED: "true", REAL_MEDIA_PRICE_VERSION: "price-v1",
  REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 9).toString("base64"),
  DASHSCOPE_MEDIA_API_KEY: "test-image-credential", DASHSCOPE_MEDIA_PRICE_IMAGE: "0.18",
};
const openai = {
  OPENAI_MEDIA_API_KEY: "test-openai-credential", OPENAI_MEDIA_PRICE_IMAGE: "0.04",
  OPENAI_BASE_URL: "https://image.example.test",
};
const bailian: FeatureServerBinding = {
  source: "enabled", feature: "storyboard", vendor: "bailian", model: "qwen-image-3.0",
  secret: profile.DASHSCOPE_MEDIA_API_KEY, configVersion: "v1", credentialRef: "test-ref",
};

function setup(env = {}, binding: FeatureServerBinding | null = null) {
  const readBinding = vi.fn(async () => binding);
  const runtime = new ServerRealMediaRuntime(workspace, { ...profile, ...env }, true);
  const store = { storageReady: vi.fn(async () => true), configurationStillEnabled: vi.fn(async () => true) };
  const routes = storyboardImageBinding({ readBinding }, runtime, store);
  const options = async () => resolveAutoCreationMediaOptions(await routes.mediaImageProbe());
  return { ...routes, options, readBinding, store, runtime };
}

describe("creator image routing", () => {
  it("defaults to the available image profile, never inferring video or voice readiness from its provider id", async () => {
    const { options } = setup({ REAL_MEDIA_IMAGE_PROVIDER: "openai-media" });
    const media = await options();
    expect(media).toMatchObject({ lockedImageProvider: null, defaultImageProvider: "dashscope-media", mockOnly: false });
    expect(media.realProviders).not.toContain("dashscope-media");
    expect(media.imageProviders.find(item => item.connected)).toMatchObject({
      providerKey: "dashscope-media", model: "qwen-image-3.0", currency: "CNY", unitPrice: "0.18",
    });
    expect(JSON.stringify(media)).not.toContain(profile.DASHSCOPE_MEDIA_API_KEY);
  });

  it("honors a process preference when available and uses the media default when unset", async () => {
    expect((await setup(openai).options()).defaultImageProvider).toBe("dashscope-media");
    expect((await setup({ ...openai, REAL_MEDIA_IMAGE_PROVIDER: "openai-media" }).options()).defaultImageProvider).toBe("openai-media");
    expect((await setup({ ...openai, DASHSCOPE_MEDIA_PRICE_IMAGE: undefined }).options()).defaultImageProvider).toBe("openai-media");
  });

  it("selects the live image profile and refuses a conflicting quote even after a key changes", async () => {
    const s = setup({ ...openai, REAL_MEDIA_IMAGE_PROVIDER: "openai-media" }, bailian);
    expect(await s.options()).toMatchObject({ lockedImageProvider: "dashscope-media", defaultImageProvider: "dashscope-media" });
    expect(s.readBinding).toHaveBeenCalledWith("storyboard");
    expect(await s.featureImageProvider()).toBe("dashscope-media");
    expect(await s.configurationForImageProvider("openai-media")).toBeNull();
    expect(await s.configurationForImageProvider("dashscope-media")).toMatchObject({ model: "qwen-image-3.0" });
    s.runtime.reloadMediaApiKeys({ ...openai, DASHSCOPE_MEDIA_API_KEY: "new-media-credential" });
    expect(await s.options()).toMatchObject({ lockedImageProvider: "dashscope-media", defaultImageProvider: null });
    expect(await s.configurationForImageProvider("dashscope-media")).toBeNull();
  });

  it("does not silently use a different model, the process default or a writing credential when the binding is invalid", async () => {
    for (const invalid of [{ modelUnavailable: true }, { model: "qwen-plus" }, { secret: "text-key-only" }]) {
      const s = setup(openai, { ...bailian, ...invalid });
      expect((await s.options()).imageProviders.some(item => item.connected)).toBe(false);
      expect(await s.configurationForImageProvider("dashscope-media")).toBeNull();
    }
  });

  it("uses the enabled image secret when the process has no media key, and refuses a plan key", async () => {
    const secret = "feature-image-key-only";
    const installed = setup({ DASHSCOPE_MEDIA_API_KEY: undefined }, { ...bailian, secret });
    expect(await installed.configurationForImageProvider("dashscope-media")).toMatchObject({ model: "qwen-image-3.0" });
    expect(installed.runtime.mediaEnvironment().DASHSCOPE_MEDIA_API_KEY).toBe(secret);
    const plan = setup({ DASHSCOPE_MEDIA_API_KEY: undefined }, { ...bailian, secret: "sk-sp-plan-key-xxxx" });
    expect(await plan.configurationForImageProvider("dashscope-media")).toBeNull();
  });

  it("does not expose an image default when the vault, quote tables, DB enablement or budget is unavailable", async () => {
    const s = setup();
    s.readBinding.mockRejectedValueOnce(new Error("vault offline"));
    expect((await s.options()).defaultImageProvider).toBeNull();
    s.store.storageReady.mockResolvedValueOnce(false);
    expect((await s.options()).defaultImageProvider).toBeNull();
    s.store.configurationStillEnabled.mockResolvedValueOnce(false);
    expect((await s.options()).defaultImageProvider).toBeNull();
    expect((await setup({ REAL_MEDIA_MAX_SINGLE_CNY: "0.01" }).options()).defaultImageProvider).toBeNull();
    expect((await setup({ DASHSCOPE_MEDIA_API_KEY: "sk-sp-test-plan" }).options()).defaultImageProvider).toBeNull();
  });
});
