import { describe, expect, it, vi } from "vitest";
import type { RealMediaHttpTransport } from "@ai-drama/providers";
import { loadApiEnv } from "../config/env";
import { featureWritingProbe, featureProbeBlockReason } from "./feature-writing-probe";

const input = { feature: "writing", vendor: "ff-api", apiKey: "sk-test-fake-only", model: "qwen-plus", kind: "admin_test", vendorRequestId: "probe_mock" } as const;
const valid = '{"title":"雨夜重逢"}';
function chat(model: string | undefined, content: string) {
  return Response.json({
    id: "chatcmpl-fixture", model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
  });
}

describe("FF API writing probe", () => {
  it("sends one request to the selected channel even when a synced model shares a retired name", async () => {
    const transport = vi.fn<typeof fetch>(async () => chat(input.model, valid));
    expect(await featureWritingProbe(transport)(input)).toMatchObject({ ok: true });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(String(transport.mock.calls[0]?.[0])).toBe("https://api.playhubs.cn/v1/chat/completions");
  });

  it.each([
    ["qwen-plus", "not-json"], ["qwen-plus", '{"ok":true}'], ["qwen-plus", '{"title":"  "}'],
    ["qwen-plus", '{"title":"123"}'], ["other-model", valid], ["qwen4-max", valid], ["qwen-plus-2099-01-01", valid], [undefined, valid],
  ])("withholds a pass for response model %s and content %s", async (model, content) => {
    const transport = vi.fn(async () => chat(model, content!));
    expect(await featureWritingProbe(transport)(input)).toMatchObject({ ok: false });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("returns unknown once for HTTP timeout and never exposes the error body", async () => {
    const transport = vi.fn(async () => Response.json({ error: { message: input.apiKey } }, { status: 408 }));
    const result = await featureWritingProbe(transport)(input);
    expect(result).toMatchObject({ ok: false, outcome: "unknown" });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(input.apiKey);
  });
});

describe("retired probes", () => {
  it.each([
    ["writing", "openai"], ["writing", "bailian"], ["writing", "anthropic"], ["writing", "google"],
    ["storyboard", "bailian"], ["storyboard", "openai"], ["voice", "minimax"], ["voice", "bailian"],
    ["voice", "ff-api"], ["storyboard", "deepseek"],
  ] as const)("blocks %s / %s before any transport for all request types", async (feature, vendor) => {
    const transport = vi.fn<typeof fetch>();
    expect(featureProbeBlockReason(feature, vendor)).toBeTruthy();
    for (const kind of ["admin_test", "production"] as const) {
      await expect(featureWritingProbe(transport)({ ...input, feature, vendor, kind }))
        .rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    }
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("FF API image probe", () => {
  it("never sends a changed quote or a production task and distinguishes refusals from uncertain charges", async () => {
    const env = loadApiEnv({
      NODE_ENV: "production", APP_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
      DATABASE_URL: "postgresql://localhost/test", REDIS_URL: "redis://localhost",
      S3_ENDPOINT: "http://localhost", S3_REGION: "test", S3_BUCKET: "test",
      S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test",
      REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 5).toString("base64"),
      FRAME_GENERATION_ENABLED: "true", FRAME_GENERATION_ALLOW_PRODUCTION: "true",
      REAL_MEDIA_ENABLED: "true", REAL_MEDIA_ALLOW_PRODUCTION: "true",
      REAL_MEDIA_PRICE_VERSION: "cny-v1", REAL_MEDIA_MAX_SINGLE_CNY: "1",
    });
    const image = { ...input, model: "gpt-image-2.6-flare", feature: "storyboard", vendor: "ff-api-image",
      imagePriceCny: "0.20", imagePriceVersion: 4 } as const;
    const chatTransport = vi.fn<typeof fetch>();
    const imageTransport = vi.fn<RealMediaHttpTransport>(async () => ({
      status: 403, headers: {}, bytes: Buffer.from(input.apiKey),
    }));
    const probe = featureWritingProbe(chatTransport, { env, siteLoginValid: true, imageTransport });
    await expect(probe({ ...image, kind: "production" })).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    for (const imagePriceCny of [undefined, "0", "invalid", "1.01"]) {
      await expect(probe({ ...image, imagePriceCny })).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    }
    for (const imagePriceVersion of [undefined, 0, -1, 1.01, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(probe({ ...image, imagePriceVersion })).resolves.toMatchObject({ ok: false, outcome: "failed" });
    }
    expect(imageTransport).not.toHaveBeenCalled();
    const refused = await probe(image);
    expect(refused).toMatchObject({ ok: false, outcome: "failed" });
    expect(JSON.parse(imageTransport.mock.calls[0]![0].body!)).toMatchObject({
      model: image.model, expected_price_version: 4, max_unit_price_cny: "0.20",
    });
    imageTransport.mockRejectedValueOnce(new Error(input.apiKey));
    const unknown = await probe({ ...image, vendor: "ff-api" });
    expect(unknown).toMatchObject({ ok: false, outcome: "unknown" });
    expect(JSON.stringify([refused, unknown])).not.toContain(input.apiKey);
    const requestId = "8cdaaa35-318b-5056-939d-12c707d923ef";
    imageTransport.mockResolvedValueOnce({ status: 409, headers: { "X-Request-Id": requestId },
      bytes: Buffer.from(JSON.stringify({ error: { code: "image_price_changed" } })) });
    const changed = await probe(image);
    expect(changed).toMatchObject({ ok: false, outcome: "failed", message: expect.stringContaining("刷新报价"),
      providerRequestId: requestId, cost: { status: "present", currency: "CNY", amount: "0" } });
    expect(imageTransport).toHaveBeenCalledTimes(3);
    imageTransport.mockResolvedValueOnce({ status: 504, headers: { "X-Request-Id": requestId },
      bytes: Buffer.from(JSON.stringify({ error: { code: "image_upstream_timeout", message: input.apiKey } })) });
    const timeout = await probe(image);
    expect(timeout).toMatchObject({ ok: false, outcome: "failed", message: expect.stringContaining("未扣费"),
      providerRequestId: requestId, cost: { status: "present", currency: "CNY", amount: "0" } });
    expect(JSON.stringify(timeout)).not.toContain(input.apiKey);
    imageTransport.mockResolvedValueOnce({ status: 504, headers: {}, bytes: Buffer.from("<html>timeout</html>") });
    const gateway = await probe(image);
    expect(gateway).toMatchObject({ ok: false, outcome: "unknown", message: expect.stringContaining("可能已计费") });
    expect(gateway.cost).toBeUndefined();
    expect(imageTransport).toHaveBeenCalledTimes(5);
    expect(chatTransport).not.toHaveBeenCalled();
  });
});
