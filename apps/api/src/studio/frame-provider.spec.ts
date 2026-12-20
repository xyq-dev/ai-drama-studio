import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { PersistenceError } from "@ai-drama/database";
import type { RealMediaHttpTransport } from "@ai-drama/providers";
import { FF_API_BASE_URL } from "@ai-drama/contracts";
import { loadApiEnv } from "../config/env";
import { ffImageProbeBlockReason, StudioFrameProvider } from "./frame-provider";
import { FeatureConfigVault } from "../admin/feature-config-vault";
import { FeatureConfigService, type FeatureServerBinding } from "../admin/feature-config.service";
import { FeatureUsageStore } from "../admin/feature-usage-store";
import { featureProbeBlockReason, featureWritingProbe } from "../admin/feature-writing-probe";

const noCodec = ["ffmpeg", "ffprobe"].some(bin => spawnSync(bin, ["-version"]).status !== 0);
const workspaceId = "11111111-1111-4111-8111-111111111111";
const defaults = {
  NODE_ENV: "production", APP_WORKSPACE_ID: workspaceId,
  DATABASE_URL: "postgresql://localhost/test", REDIS_URL: "redis://localhost",
  S3_ENDPOINT: "http://localhost", S3_REGION: "test", S3_BUCKET: "test",
  S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test",
};
const flags = {
  REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 5).toString("base64"),
  FRAME_GENERATION_ENABLED: "true", FRAME_GENERATION_ALLOW_PRODUCTION: "true",
  REAL_MEDIA_ENABLED: "true", REAL_MEDIA_ALLOW_PRODUCTION: "true",
  DASHSCOPE_MEDIA_API_KEY: "synthetic-frame-secret", DASHSCOPE_IMAGE_WORKSPACE_ID: "ws-test",
  DASHSCOPE_MEDIA_CREDENTIAL_VERSION: "key-v1", REAL_MEDIA_PRICE_VERSION: "cny-v1",
  DASHSCOPE_MEDIA_PRICE_IMAGE: "0.18000001", FRAME_REFERENCE_PRICE_CNY: "0.02",
  REAL_MEDIA_MAX_SINGLE_CNY: "1", FILM_VISION_MODELS: "dashscope-media:qwen3-vl-plus",
  FILM_VISION_MAX_CNY: "0.05",
};
const harness = (changes: Record<string, string | undefined> = {}, ff = false) => {
  const env = loadApiEnv({ ...defaults, ...flags, ...changes });
  const transport = vi.fn<RealMediaHttpTransport>(async () => { throw new Error("unexpected offline call"); });
  const featureConfig = { currentImageQuote: vi.fn(async () => null), readBinding: vi.fn(async () => ff ? {
    source: "enabled" as const, feature: "writing" as const, vendor: "ff-api", model: "text-only",
    configVersion: "fixture", credentialRef: "fixture-ref", secret: "synthetic-ff-key",
  } : null) };
  const provider = new StudioFrameProvider({ env, workspaceId, siteLoginValid: true, featureConfig, transport });
  return { provider, env, featureConfig, transport };
};
function reply(payload: unknown, status = 200) {
  return { status, headers: {}, bytes: Buffer.from(JSON.stringify(payload)) };
}
function png(width = 720, height = 1280) {
  function chunk(name: string, data: Buffer) {
    const header = Buffer.alloc(8), crc = Buffer.alloc(4);
    header.writeUInt32BE(data.length); header.write(name, 4);
    crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
    return Buffer.concat([header, data, crc]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("tEXt", Buffer.from("Location\0sensitive-location")),
    chunk("IDAT", deflateSync(Buffer.alloc((1 + 3 * width) * height))), chunk("IEND", Buffer.alloc(0))]);
}
const imageResponse = (bytes: Buffer, count: number) => reply({ request_id: "fixture-1", usage: { input_image_count: count },
  output: { choices: [{ finish_reason: "stop", message: { content: [{ image: "data:image/png;base64," + bytes.toString("base64") }] } }] } });
const approved = async () => {};
const frame = { mimeType: "image/png" as const, bytes: png() };

describe("private storyboard provider", () => {
  it("does not read a release file, import unrelated credentials, or enable film production", () => {
    const ignored = loadApiEnv(defaults, flags);
    expect(ignored.FRAME_GENERATION_ENABLED).toBe(false);
    expect(ignored.FRAME_GENERATION_ALLOW_PRODUCTION).toBe(false);
    expect(ignored.FRAME_MEDIA_ENV).toBeUndefined();
    expect(ignored.FRAME_REFERENCE_PRICE_CNY).toBeUndefined();
    const { env } = harness({ OPENAI_MEDIA_API_KEY: "unused-credential", DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "1" });
    expect(env.FRAME_MEDIA_ENV?.DASHSCOPE_MEDIA_API_KEY).toBe(flags.DASHSCOPE_MEDIA_API_KEY);
    expect(env.FRAME_MEDIA_ENV).not.toHaveProperty("OPENAI_MEDIA_API_KEY");
    expect(env.FRAME_MEDIA_ENV).not.toHaveProperty("DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND");
    expect(env.REAL_MEDIA_ENV).not.toHaveProperty("DASHSCOPE_MEDIA_API_KEY");
    expect(env.FILM_AUTO_MEDIA_ENV).toBeUndefined();
    expect(env.FILM_AUTO_VIDEO_ENABLED).toBe(false);
    expect(() => harness({ FRAME_GENERATION_ENABLED: "maybe" })).toThrow(/FRAME_GENERATION_ENABLED/);
  });

  it.each(["FRAME_GENERATION_ENABLED", "FRAME_GENERATION_ALLOW_PRODUCTION", "REAL_MEDIA_ENABLED",
    "REAL_MEDIA_ALLOW_PRODUCTION", "REAL_MEDIA_RECEIPT_KEY", "REAL_MEDIA_MAX_SINGLE_CNY",
    "REAL_MEDIA_PRICE_VERSION", "DASHSCOPE_MEDIA_API_KEY", "DASHSCOPE_MEDIA_PRICE_IMAGE"])("fails closed without %s", async name => {
    const { provider, transport } = harness({ [name]: undefined });
    await expect(provider.quote("image", 0)).rejects.toBeInstanceOf(PersistenceError);
    expect(transport).not.toHaveBeenCalled();
  });

  it("includes every reference in the ceiling, binds key and quote, and never exposes secrets", async () => {
    const { provider, transport, env } = harness();
    const zero = await provider.quote("image", 0);
    expect(zero.price).toBe("0.18000001");
    const three = await provider.quote("image", 3);
    expect(three).toMatchObject({ provider: "dashscope-media", price: "0.24000001", model: "qwen-image-3.0" });
    expect(three.version).not.toBe(zero.version);
    expect(JSON.stringify(three)).not.toContain(flags.DASHSCOPE_MEDIA_API_KEY);
    await expect(provider.quote("image", 4)).rejects.toMatchObject({ code: "FRAME_REFERENCE_LIMIT" });
    await expect(provider.quote("vision", 0)).rejects.toMatchObject({ code: "FRAME_REFERENCE_LIMIT" });
    env.FRAME_MEDIA_ENV!.REAL_MEDIA_MAX_SINGLE_CNY = "0.24";
    await expect(provider.quote("image", 3)).rejects.toMatchObject({ code: "FRAME_PRICE_EXCEEDED" });
    env.FRAME_MEDIA_ENV!.REAL_MEDIA_MAX_SINGLE_CNY = "1";
    env.FRAME_MEDIA_ENV!.DASHSCOPE_MEDIA_API_KEY = "synthetic-new-secret";
    await expect(provider.image("人物", [], "sample", zero.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    env.FRAME_MEDIA_ENV!.DASHSCOPE_MEDIA_API_KEY = "sk-sp-not-media";
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PROVIDER_UNAVAILABLE" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not guess the vision channel or drop an unpriced or invalid photo", async () => {
    const { provider, transport } = harness({ FRAME_REFERENCE_PRICE_CNY: undefined, FILM_VISION_MODELS: "other:unknown,dashscope-media:qwen3-vl-plus" });
    await expect(provider.quote("image", 1)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
    await expect(provider.quote("vision", 1)).rejects.toMatchObject({ code: "FRAME_VISION_UNVERIFIED" });
    await expect(provider.image("人物", [{ ...frame, bytes: Buffer.from("not an image") }], "attempt", "v", approved))
      .rejects.toMatchObject({ code: "FRAME_SOURCE_INVALID" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not retry a timeout, fetch an external URL, or expose a provider error", async () => {
    const { provider, transport } = harness();
    const version = (await provider.quote("image", 0)).version;
    transport.mockRejectedValueOnce(new Error(flags.DASHSCOPE_MEDIA_API_KEY))
      .mockResolvedValueOnce(reply({ code: "bad", message: flags.DASHSCOPE_MEDIA_API_KEY }, 400))
      .mockResolvedValueOnce(reply({ output: { choices: [{ message: { content: [{ image: "https://invalid.example/" }] } }] } }));
    for (const [i, code] of ["FRAME_PROVIDER_UNKNOWN", "FRAME_PROVIDER_REJECTED", "FRAME_PROVIDER_UNKNOWN"].entries()) {
      await expect(provider.image("雨夜", [], String(i), version, approved)).rejects.toMatchObject({
        code, message: expect.not.stringContaining(flags.DASHSCOPE_MEDIA_API_KEY),
      });
    }
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.skipIf(noCodec)("sends up to three ordered pixel inputs, removes metadata and rechecks rights before POST", async () => {
    const { provider, transport } = harness();
    const inputs = ["演员甲", "车站", "雨伞"].map((label, i) => ({ bytes: png(64 + i, 64), label,
      mimeType: "image/png" as const, privateActorId: "private-actor", evidence: "secret-evidence" }));
    const { version } = await provider.quote("image", 3);
    const authorize = vi.fn(async () => { expect(transport).not.toHaveBeenCalled(); });
    transport.mockResolvedValueOnce(imageResponse(frame.bytes, 3));
    const actual = await provider.image("回头", inputs, "single-id", version, authorize);
    expect(actual.requestId).toBe("fixture-1");
    expect(actual.bytes.equals(frame.bytes)).toBe(true);
    expect(authorize).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledOnce();
    const sent = transport.mock.calls[0]![0];
    expect(sent.url).toBe("https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    expect(sent.body).not.toMatch(/secret-evidence|private-actor|synthetic-frame-secret/);
    const input = JSON.parse(sent.body!);
    expect(input.parameters).toMatchObject({ n: 1, size: "720*1280", response_format: "b64_json" });
    const content = input.input.messages[0].content;
    expect(content).toHaveLength(4);
    expect(content[3].text).toContain("图1：演员甲，图2：车站，图3：雨伞");
    for (const [i, block] of content.slice(0, 3).entries()) {
      const bytes = Buffer.from(block.image.split(",")[1], "base64");
      expect(bytes.readUInt32BE(16)).toBe(64 + i);
      expect(bytes.includes("sensitive-location")).toBe(false);
    }
  }, 30000);

  it.skipIf(noCodec)("stops after revocation, and treats wrong-size outputs as possibly billable", async () => {
    const { provider, transport } = harness();
    const { version } = await provider.quote("image", 1);
    await expect(provider.image("角色", [frame], "one", version, async () => { throw new PersistenceError("REVOKED", "授权已撤销"); }))
      .rejects.toMatchObject({ code: "REVOKED" });
    expect(transport).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(imageResponse(png(400, 400), 1)).mockResolvedValueOnce(imageResponse(frame.bytes, 0));
    await expect(provider.image("角色", [frame], "two", version, approved)).rejects.toMatchObject({ code: "FRAME_PROVIDER_UNKNOWN" });
    await expect(provider.image("角色", [frame], "three", version, approved)).rejects.toMatchObject({ code: "FRAME_PROVIDER_UNKNOWN" });
    expect(transport).toHaveBeenCalledTimes(2);
  }, 30000);

  it.skipIf(noCodec).each(["dashscope-media:qwen3-vl-plus", "ff-api:verified-model"])("uses the selected frame for %s and refuses an unverified destination", async visual => {
    const { provider, transport } = harness({ FILM_VISION_MODELS: visual }, true);
    const { version, model, price } = await provider.quote("vision", 1);
    expect(price).toBe("0.05000000");
    transport.mockResolvedValueOnce(reply({ model, choices: [{ finish_reason: "stop", message: {
      role: "assistant", content: JSON.stringify({ prompt: "镜头缓慢推近，林夏收起雨伞。" }),
    } }] }));
    await expect(provider.vision("雨夜", frame, "request", version, approved)).resolves.toContain("收起雨伞");
    const sent = transport.mock.calls[0]![0];
    expect(sent.url).toBe(visual.startsWith("ff-api:") ? FF_API_BASE_URL + "/chat/completions"
      : "https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions");
    const data = JSON.parse(sent.body!);
    expect(data.messages[0].content[0].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(data.messages[0].content[1].text).toContain("雨夜");
    expect(transport).toHaveBeenCalledOnce();
    await expect(harness({ FILM_VISION_MODELS: "ff-api:verified-model" }).provider.quote("vision", 1))
      .rejects.toMatchObject({ code: "FRAME_PROVIDER_UNAVAILABLE" });
  }, 30000);
});


const ffModel = "gpt-image-2.5-sunburst";
const ffHarness = (changes: Record<string, string | undefined> = {}) => {
  const { env, transport } = harness({
    DASHSCOPE_MEDIA_API_KEY: undefined, DASHSCOPE_MEDIA_PRICE_IMAGE: undefined,
    ...changes,
  });
  const binding: FeatureServerBinding = { source: "enabled", feature: "storyboard", vendor: "ff-api-image", model: ffModel,
    configVersion: "image-v1", credentialRef: "private-image", secret: "synthetic-image-secret" };
  const readBinding = vi.fn(async (): Promise<FeatureServerBinding | null> => binding);
  const tariff = { unitPrice: "0.17000009", version: 4 };
  const currentImageQuote = vi.fn(async (_vendor: string, _key: string, model: string) => model === ffModel ? { ...tariff } : null);
  const provider = new StudioFrameProvider({ env, workspaceId, featureConfig: { readBinding, currentImageQuote }, siteLoginValid: true, transport });
  return { env, transport, binding, readBinding, provider, tariff, currentImageQuote };
};

describe("FF API storyboard binding", () => {
  it.skipIf(noCodec)("uses the verified channel after restart and requires a fresh confirmation after repricing", async () => {
    const { env, transport, binding } = ffHarness({ REAL_MEDIA_MAX_SINGLE_CNY: "2" });
    const dir = await mkdtemp(join(tmpdir(), "ff-frames-"));
    try {
      const vault = { path: join(dir, "config.enc"), masterKey: randomBytes(32) };
      const pricing = { currency: "CNY", unit: "image", unit_price: "1.5", version: 4 };
      const directory = vi.fn<typeof fetch>(async () => Response.json({ object: "list", data: [{
        id: ffModel, api_type: "image", billing_unit: "image", quality: "max", size: "1024x1536",
        endpoint: "/v1/images/generations", output_format: "png", pricing,
      }] }));
      const context = { env, siteLoginValid: true, imageTransport: transport };
      const open = async () => FeatureConfigService.open({
        vault: await FeatureConfigVault.open(vault), usage: new FeatureUsageStore(join(dir, "usage.json")),
        directoryFetch: directory, probe: featureWritingProbe(directory, context), policy: {
          probeBlockReason: (feature, vendor, model, imagePriceCny) => featureProbeBlockReason(feature, vendor, context, model, imagePriceCny),
        },
      });
      const admin = await open();
      const input = { secretAction: "replace" as const, expectedRevision: 0, apiKey: binding.secret };
      await admin.ffApiImage.check(input);
      await admin.ffApiImage.save({ ...input, requireCheck: true });
      const vendor = "ff-api-image";
      const draft = await admin.saveDraft("storyboard", {
        vendor, expectedRevision: (await admin.view()).revision, model: ffModel, secretAction: "bind_vendor",
      });
      expect(directory).toHaveBeenCalledOnce();
      expect(transport).not.toHaveBeenCalled();

      transport.mockResolvedValue({ ...reply({ created: 1, data: [{ b64_json: png(1024, 1536).toString("base64") }] }),
        headers: { "x-request-id": "fixture-ff-image" } });
      const { view } = await admin.testDraft("storyboard", { vendor, expectedRevision: draft.revision, confirmCost: true,
        imagePriceCny: pricing.unit_price, imagePriceVersion: pricing.version });
      const slot = view.features.find(f => f.feature === "storyboard")!.slots.find(s => s.vendor === vendor)!;
      expect(slot.testToken).toBeTruthy();
      await admin.enable("storyboard", { vendor, expectedRevision: view.revision, testToken: slot.testToken! });
      expect(transport).toHaveBeenCalledOnce();

      const reopenCreator = async () => new StudioFrameProvider({
        env, workspaceId, siteLoginValid: true, featureConfig: await open(), transport,
      });
      const provider = await reopenCreator();
      const quote = await provider.quote("image", 0);
      expect(quote).toMatchObject({ provider: "ff-api", model: ffModel, price: "1.50000000" });
      const result = await provider.image("城市街景", [], "image-task", quote.version, approved);
      expect(result.bytes.readUInt32BE(16)).toBe(864);
      for (const [call] of transport.mock.calls) {
        expect(call.headers.Authorization).toBe("Bearer " + binding.secret);
        expect(JSON.parse(call.body!)).toMatchObject({ expected_price_version: 4, max_unit_price_cny: "1.5" });
      }

      pricing.version++;
      await expect(provider.image("街景", [], "stale", quote.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
      pricing.unit_price = "1.75";
      const newer = await (await reopenCreator()).quote("image", 0);
      expect(newer).toMatchObject({ price: "1.75000000" });
      expect(newer.version).not.toBe(quote.version);
      directory.mockResolvedValueOnce(new Response("", { status: 401 }));
      await expect(provider.image("街景", [], "failed", newer.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
      pricing.unit_price = "2.01";
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_EXCEEDED" });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it.skipIf(noCodec)("manages an isolated FF policy without process switches, survives restart and revokes old estimates", async () => {
    const env = loadApiEnv(defaults);
    const { transport, binding } = ffHarness();
    const directory = vi.fn<typeof fetch>(async () => Response.json({ object: "list", data: [{
      id: ffModel, api_type: "image", billing_unit: "image", quality: "max", size: "1024x1536",
      endpoint: "/v1/images/generations", output_format: "png",
      pricing: { currency: "CNY", unit: "image", unit_price: "1.5", version: 4 },
    }] }));
    const dir = await mkdtemp(join(tmpdir(), "ff-settings-"));
    try {
      const options = { path: join(dir, "config.enc"), masterKey: randomBytes(32) };
      const context = { env, siteLoginValid: true, imageTransport: transport };
      const probe = featureWritingProbe(directory, context);
      let beforeSend: (() => Promise<void>) | undefined;
      const open = async () => FeatureConfigService.open({
        vault: await FeatureConfigVault.open(options), usage: new FeatureUsageStore(join(dir, "usage.json")),
        directoryFetch: directory, probe: async input => { await beforeSend?.(); return probe(input); },
        policy: { frameContext: context, probeBlockReason: (f, v, m, p) => featureProbeBlockReason(f, v, context, m, p) },
      });
      const admin = await open();
      const provider = new StudioFrameProvider({ env, workspaceId, siteLoginValid: true, featureConfig: admin, transport });
      const initial = await admin.view();
      expect(initial.frameSettings).toMatchObject({ mode: "off", source: "environment", production: true, receiptReady: false });
      const save = (mode: "test" | "live" | "off", maxSingleCny: string | null, expectedRevision: number) =>
        admin.setFrameSettings({ mode, maxSingleCny, expectedRevision, confirmCost: mode !== "off" });
      const view = await save("test", "1.50", initial.revision);
      expect(view.frameSettings).toMatchObject({ mode: "test", maxSingleCny: "1.50", source: "admin", production: true, receiptReady: true });
      expect((await (await open()).view()).frameSettings).toEqual(view.frameSettings);
      expect(directory).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      const vault = await FeatureConfigVault.open(options);
      const key = (await vault.read()).frameSettings!.receiptKey;
      expect(Buffer.from(key, "base64")).toHaveLength(32);
      expect(JSON.stringify(view)).not.toContain(key);
      expect((await readFile(options.path, "utf8"))).not.toContain(key);
      await expect(save("live", "2", initial.revision)).rejects.toMatchObject({ code: "ADMIN_CONFIG_CONFLICT" });
      const input = { secretAction: "replace" as const, expectedRevision: 0, apiKey: binding.secret };
      await admin.ffApiImage.check(input);
      await admin.ffApiImage.save({ ...input, requireCheck: true });
      const vendor = "ff-api-image";
      const draft = await admin.saveDraft("storyboard", {
        vendor, expectedRevision: (await admin.view()).revision, model: ffModel, secretAction: "bind_vendor",
      });
      transport.mockResolvedValue({ ...reply({ created: 1, data: [{ b64_json: png(1024, 1536).toString("base64") }] }),
        headers: { "x-request-id": "fixture-managed" } });
      beforeSend = async () => { await save("off", null, (await admin.view()).revision); };
      await expect(admin.testDraft("storyboard", { vendor, expectedRevision: draft.revision, confirmCost: true,
        imagePriceCny: "1.5", imagePriceVersion: 4 })).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
      expect(transport).not.toHaveBeenCalled();
      beforeSend = undefined;
      const resumed = await save("test", "1.50", (await admin.view()).revision);
      const tested = await admin.testDraft("storyboard", { vendor, expectedRevision: resumed.revision, confirmCost: true,
        imagePriceCny: "1.5", imagePriceVersion: 4 });
      expect(tested.probe?.ok).toBe(true);
      const testToken = tested.view.features.find(f => f.feature === "storyboard")!.slots.find(s => s.vendor === vendor)!.testToken!;
      await expect(admin.enable("storyboard", { vendor, expectedRevision: tested.view.revision, testToken }))
        .rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
      const live = await save("live", "1.5", tested.view.revision);
      expect(await admin.readBinding("storyboard")).toBeNull();
      const enabled = await admin.enable("storyboard", { vendor, expectedRevision: live.revision, testToken });
      const first = await provider.quote("image", 0);
      expect(first.price).toBe("1.50000000");
      expect(JSON.stringify(enabled)).not.toContain(key);
      expect(JSON.stringify(first)).not.toContain(key);
      await expect(provider.quote("vision", 1)).rejects.toMatchObject({ code: "FRAME_GENERATION_DISABLED" });
      await expect(provider.quote("image", 1)).rejects.toMatchObject({ code: "FRAME_REFERENCE_LIMIT" });
      const limited = await save("live", "1.49999999", enabled.revision);
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_EXCEEDED" });
      const paused = await save("off", null, limited.revision);
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_GENERATION_DISABLED" });
      const restricted = await save("test", "1.50", paused.revision);
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_GENERATION_DISABLED" });
      const restored = await save("live", "1.5", restricted.revision);
      const authorize = vi.fn(async () => {});
      await expect(provider.image("天空", [], "old", first.version, authorize)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
      expect(authorize).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledOnce();
      const current = await provider.quote("image", 0);
      expect(current.version).not.toBe(first.version);
      await provider.image("天空", [], "new", current.version, authorize);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(authorize).toHaveBeenCalledOnce();
      expect(env.FRAME_GENERATION_ENABLED).toBe(false);
      expect(env.FILM_AUTO_VIDEO_ENABLED).toBe(false);
      expect(env.FRAME_MEDIA_ENV).toBeUndefined();
      expect((await vault.read()).frameSettings?.receiptKey).toBe(key);
      await vault.update(doc => { doc.frameSettings!.production = false; }, restored.revision);
      expect((await admin.view()).frameSettings?.mode).toBe("off");
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_GENERATION_DISABLED" });
      await expect(new StudioFrameProvider({ ...context, env, siteLoginValid: false, workspaceId, featureConfig: admin })
        .quote("image", 0)).rejects.toMatchObject({ code: "FRAME_GENERATION_DISABLED" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("ignores legacy prices and refuses stale, missing or invalid quotes without spending", async () => {
    const { provider, transport, currentImageQuote, binding } = ffHarness({ FRAME_FF_IMAGE_PRICES_CNY: '{"legacy":"0.01"}' });
    const quote = await provider.quote("image", 0);
    expect(currentImageQuote).toHaveBeenCalledWith(binding.vendor, binding.secret, ffModel);
    expect(quote.price).toBe("0.17000009");
    for (const result of [null, { unitPrice: "0", version: 1 }, { unitPrice: "0.10", version: 0 }]) {
      currentImageQuote.mockResolvedValueOnce(result);
      await expect(provider.image("画面", [], "t", quote.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
    }
    currentImageQuote.mockRejectedValueOnce(new Error("timeout"));
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["FRAME_GENERATION_ENABLED", "FRAME_GENERATION_ALLOW_PRODUCTION", "REAL_MEDIA_ENABLED", "REAL_MEDIA_ALLOW_PRODUCTION",
    "REAL_MEDIA_RECEIPT_KEY", "REAL_MEDIA_PRICE_VERSION", "REAL_MEDIA_MAX_SINGLE_CNY"])(
    "blocks probes and creator requests without %s", async name => {
      const { provider, transport, env } = ffHarness({ [name]: undefined });
      expect(ffImageProbeBlockReason({ env, siteLoginValid: true }, { imagePriceCny: "0.17" })).toBeTruthy();
      await expect(provider.quote("image", 0)).rejects.toBeInstanceOf(PersistenceError);
      expect(transport).not.toHaveBeenCalled();
    });

  it("requires explicit permissions and exact prices even when a working legacy key exists", async () => {
    const { provider, transport, env, binding, readBinding } = ffHarness(flags);
    const ctx = { env, siteLoginValid: true };
    expect(ffImageProbeBlockReason({ env, siteLoginValid: false })).toBeTruthy();
    expect(ffImageProbeBlockReason(ctx, {})).toContain("报价");
    expect(ffImageProbeBlockReason(ctx, { imagePriceCny: "0.17000009" })).toBeNull();
    env.FRAME_MEDIA_ENV!.REAL_MEDIA_MAX_SINGLE_CNY = "0.17";
    expect(ffImageProbeBlockReason(ctx, { imagePriceCny: "0.17000009" })).toContain("上限");
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_EXCEEDED" });
    env.FRAME_MEDIA_ENV!.REAL_MEDIA_MAX_SINGLE_CNY = "1";
    readBinding.mockRejectedValueOnce(new Error("vault unavailable"));
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PROVIDER_UNAVAILABLE" });
    for (const invalid of [{ feature: "writing" as const }, { modelUnavailable: true }, { vendor: "retired" }, { secret: "" }]) {
      readBinding.mockResolvedValueOnce({ ...binding, ...invalid });
      await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PROVIDER_UNAVAILABLE" });
    }
    binding.model = "other";
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
    binding.model = "toString";
    await expect(provider.quote("image", 0)).rejects.toMatchObject({ code: "FRAME_PRICE_REQUIRED" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects all attached references and invalidates the quote after a binding or price change", async () => {
    const { provider, transport, tariff, binding, readBinding } = ffHarness();
    const quote = await provider.quote("image", 0);
    expect(readBinding).toHaveBeenCalledWith("storyboard");
    expect(quote).toMatchObject({ model: ffModel, provider: "ff-api", price: "0.17000009" });
    expect(JSON.stringify(quote)).not.toContain(binding.secret);
    await expect(provider.quote("image", 1)).rejects.toMatchObject({ code: "FRAME_REFERENCE_LIMIT" });
    binding.vendor = "ff-api";
    await expect(provider.image("街景", [], "one", quote.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    binding.vendor = "ff-api-image";
    binding.configVersion = "image-v2";
    await expect(provider.image("街景", [], "one", quote.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    binding.configVersion = "image-v1";
    tariff.unitPrice = "0.18";
    await expect(provider.image("街景", [], "one", quote.version, approved)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rechecks the binding after the board waits for its final transaction locks", async () => {
    const { provider, binding, transport, readBinding } = ffHarness();
    const { version } = await provider.quote("image", 0);
    await expect(provider.image("街景", [], "one", version, async recheck => {
      readBinding.mockResolvedValue({ ...binding, configVersion: "changed" });
      await recheck!();
    })).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects a binding switched while the final FF API price lookup is in flight", async () => {
    const { provider, transport, binding, readBinding, currentImageQuote, tariff } = ffHarness();
    const { version } = await provider.quote("image", 0);
    currentImageQuote.mockImplementationOnce(async () => {
      readBinding.mockResolvedValue({ ...binding, vendor: "ff-api", configVersion: "image-v2" });
      return tariff;
    });
    const authorize = vi.fn(async () => {});
    await expect(provider.image("街景", [], "one", version, authorize)).rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    expect(authorize).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it.skipIf(noCodec).each(["ff-api-image", "ff-api"])("generates via %s with a final rights check and returns a verified 9:16 frame", async vendor => {
    const { provider, transport, binding } = ffHarness();
    binding.vendor = vendor;
    const { version } = await provider.quote("image", 0);
    await expect(provider.image("街景", [], "one", version, async () => { throw new PersistenceError("REVOKED", "授权已撤销"); }))
      .rejects.toMatchObject({ code: "REVOKED" });
    expect(transport).not.toHaveBeenCalled();
    const authorize = vi.fn(async () => { expect(transport).not.toHaveBeenCalled(); });
    transport.mockResolvedValueOnce({ ...reply({ created: 1, data: [{ b64_json: png(1024, 1536).toString("base64") }] }),
      headers: { "x-request-id": "fixture-a1" } });
    const result = await provider.image("街景", [], "one", version, authorize);
    expect(transport).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledOnce();
    const sent = transport.mock.calls[0]![0];
    expect(sent.url).toBe(FF_API_BASE_URL + "/images/generations");
    expect(sent.headers.Authorization).toBe("Bearer " + binding.secret);
    expect(JSON.parse(sent.body!)).toMatchObject({ model: ffModel, prompt: "街景", n: 1, size: "1024x1536",
      expected_price_version: 4, max_unit_price_cny: "0.17000009" });
    expect(result.requestId).toBe("fixture-a1");
    expect(result.bytes.readUInt32BE(16)).toBe(864);
    expect(result.bytes.readUInt32BE(20)).toBe(1536);
    expect(result.bytes.includes("sensitive-location")).toBe(false);
  }, 30000);
});
