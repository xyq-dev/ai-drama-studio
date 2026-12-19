import { spawnSync } from "node:child_process";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { PersistenceError } from "@ai-drama/database";
import type { RealMediaHttpTransport } from "@ai-drama/providers";
import { FF_API_BASE_URL } from "@ai-drama/contracts";
import { loadApiEnv } from "../config/env";
import { StudioFrameProvider } from "./frame-provider";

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
  const featureConfig = { readBinding: vi.fn(async () => ff ? {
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
