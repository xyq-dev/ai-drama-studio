import { describe, expect, it, vi } from "vitest";
import { ServerRealMediaRuntime, type RealMediaEnvironment } from "@ai-drama/providers";
import type { FeatureServerBinding } from "../admin/feature-config.service";
import { CreatorSpeechRoute } from "./creator-speech-route";

const workspace = "00000000-0000-4000-8000-000000000001";
const env = {
  REAL_MEDIA_ENABLED: "true", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 33).toString("base64"),
  REAL_MEDIA_PRICE_VERSION: "fixture-v1", REAL_MEDIA_VOICE_PROVIDER: "dashscope-media",
  DASHSCOPE_TTS_API_KEY: "synthetic-tts-only", DASHSCOPE_TTS_WORKSPACE_ID: "ws-example",
  DASHSCOPE_MEDIA_API_KEY: "synthetic-media-only", DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER: "0.0001",
  MINIMAX_API_KEY: "synthetic-minimax-only", MINIMAX_TTS_PRICE_CHARACTER: "0.0002",
};
const binding: FeatureServerBinding = {
  source: "enabled", feature: "voice", vendor: "bailian", model: "qwen3-tts-flash",
  configVersion: "cfg-v1", credentialRef: "fixture", secret: env.DASHSCOPE_TTS_API_KEY,
};
function fixture(overrides: Partial<RealMediaEnvironment> = {}, lock: FeatureServerBinding | null = null) {
  const runtime = new ServerRealMediaRuntime(workspace, { ...env, ...overrides }, true,
    async () => { throw new Error("No media calls in a capability probe"); });
  const media = {
    configurationStillEnabled: vi.fn(async () => true),
    receiptReady: vi.fn(() => true),
    storageReady: vi.fn(async () => true),
  };
  const speech = { storageReady: vi.fn(async () => true) };
  const features = { readBinding: vi.fn(async () => lock) };
  return { route: new CreatorSpeechRoute(runtime, features, media, speech), features, media, speech };
}

describe("creator speech route", () => {
  it("matches the price-gated configuration, catalog and active binding without exposing secrets", async () => {
    const { route } = fixture({}, binding);
    const configuration = await route.configuration();
    const catalog = await route.catalog();
    expect(configuration?.parameters.creatorVoice).toBe(true);
    expect((await route.probe()).vendor).toBe("bailian");
    expect(catalog.available).toBe(true);
    expect(catalog.voices.map(voice => voice.voiceId)).toEqual(["Cherry", "Ethan", "Serena"]);
    expect(catalog.voices.every(voice => voice.providerConfigurationVersion === configuration?.version)).toBe(true);
    expect(JSON.stringify({ catalog, probe: await route.probe() })).not.toMatch(/synthetic-|ws-example/);
  });
  it("keeps MiniMax as default and gives enabled bindings precedence over deployment defaults", async () => {
    const { route } = fixture({ REAL_MEDIA_VOICE_PROVIDER: undefined });
    expect(await route.configuration()).toMatchObject({ providerKey: "minimax-tts" });
    const enabled = fixture({}, { ...binding, vendor: "minimax", model: "speech-2.8-hd", secret: env.MINIMAX_API_KEY });
    expect((await enabled.route.catalog()).voices[0]?.providerKey).toBe("minimax-tts");
    const legacy = fixture({ REAL_MEDIA_VOICE_PROVIDER: undefined }, { ...binding, secret: env.DASHSCOPE_MEDIA_API_KEY });
    expect(await legacy.route.configuration()).toMatchObject({ providerKey: "dashscope-media" });
  });
  it("closes the generic shot route under explicit voice selection, including a missing dedicated key", async () => {
    expect(await fixture().route.legacyShotConfiguration()).toBeNull();
    expect(await fixture({ DASHSCOPE_TTS_API_KEY: undefined }).route.legacyShotConfiguration()).toBeNull();
    expect(await fixture({ REAL_MEDIA_VOICE_PROVIDER: undefined }, binding).route.legacyShotConfiguration()).toBeNull();
    expect(await fixture({ REAL_MEDIA_VOICE_PROVIDER: undefined }).route.legacyShotConfiguration()).toMatchObject({
      providerKey: "dashscope-media", capability: "audio.tts",
    });
  });
  it.each([{ secret: "different-key" }, { model: "qwen-image-3.0" }, { vendor: "other" }, { modelUnavailable: true }])(
    "refuses another active profile (%o) instead of falling back", async (override) => {
      const { route } = fixture({}, { ...binding, ...override });
      expect(await route.configuration()).toBeNull();
      expect((await route.catalog()).voices).toEqual([]);
    });
  it("requires voice storage, receipt protection, DB enablement, an actual voice key and a usable price", async () => {
    const { route, media, features, speech } = fixture();
    speech.storageReady.mockResolvedValueOnce(false);
    expect(await route.configuration()).toBeNull();
    media.receiptReady.mockReturnValueOnce(false);
    expect(await route.configuration()).toBeNull();
    media.storageReady.mockResolvedValueOnce(false);
    expect(await route.configuration()).toBeNull();
    media.configurationStillEnabled.mockResolvedValueOnce(false);
    expect(await route.configuration()).toBeNull();
    features.readBinding.mockRejectedValueOnce(new Error("unreadable feature vault"));
    expect(await route.configuration()).toBeNull();
    for (const overrides of [{ DASHSCOPE_TTS_API_KEY: undefined }, { DASHSCOPE_TTS_API_KEY: "sk-sp-plan-only" },
      { DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER: undefined }, { REAL_MEDIA_MAX_SINGLE_CNY: "0.00001" }]) {
      expect((await fixture(overrides).route.catalog()).available).toBe(false);
    }
  });
});
