import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { RealMediaHttpResponse, RealMediaHttpTransport } from "@ai-drama/providers";
import { describe, expect, it, vi } from "vitest";
import { FfImageError, generateFfImage } from "./ff-image-transport";

function png(width = 1024, height = 1536) {
  function chunk(name: string, data: Buffer) {
    const record = Buffer.alloc(12 + data.length);
    record.writeUInt32BE(data.length);
    record.write(name, 4);
    data.copy(record, 8);
    record.writeUInt32BE(crc32(record.subarray(4, -4)), record.length - 4);
    return record;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((1 + 3 * width) * height))), chunk("IEND", Buffer.alloc(0))]);
}
const image = png();
const input = {
  model: "ff/other-image", prompt: "书房窗边的一封信", apiKey: "synthetic-ff-media-key", idempotencyKey: "test-frame-1",
};
const output = { b64_json: image.toString("base64") };
const reply = (data: unknown = [output], status = 200) => ({
  status, headers: { "X-Request-ID": "ff-image-receipt-1" },
  bytes: Buffer.from(JSON.stringify({ created: 1_770_000_000, data })),
});
const unknown = { code: "FRAME_PROVIDER_UNKNOWN" };
const requestId = "8cdaaa35-318b-5056-939d-12c707d923ef";
const failure = (status: number, code: string, id = requestId): RealMediaHttpResponse => ({
  status, headers: { "x-request-id": id },
  bytes: Buffer.from(JSON.stringify({ error: { code, message: "private upstream text " + input.apiKey } })),
});

describe("FF API image transport", () => {
  it("authorizes just before dispatch, sends the exact FF single-image profile and keeps its receipt", async () => {
    const authorize = vi.fn(async () => {});
    const transport = vi.fn<RealMediaHttpTransport>().mockResolvedValue(reply());
    await expect(generateFfImage({ ...input, transport, authorize })).resolves.toEqual({
      requestId: "ff-image-receipt-1", mimeType: "image/png", bytes: image,
    });
    expect(authorize).toHaveBeenCalledBefore(transport);
    expect(transport).toHaveBeenCalledTimes(1);
    const request = transport.mock.calls[0]![0];
    expect(request).toMatchObject({
      method: "POST", url: "https://api.playhubs.cn/v1/images/generations",
      headers: {
        Authorization: "Bearer " + input.apiKey, "Content-Type": "application/json",
        "Idempotency-Key": createHash("sha256").update(input.idempotencyKey).digest("hex"),
      },
      timeoutMs: 180_000, maxResponseBytes: 12 * 1024 * 1024,
    });
    expect(JSON.parse(request.body!)).toEqual({
      model: input.model, prompt: input.prompt, size: "1024x1536", n: 1, quality: "max",
      response_format: "b64_json", output_format: "png",
    });
  });

  it("neither dispatches nor claims a provider failure if validation or authorization fails", async () => {
    const transport = vi.fn<RealMediaHttpTransport>();
    const denied = new Error("grant changed");
    const authorize = vi.fn(async () => { throw denied; });
    for (const change of [
      { prompt: "" }, { prompt: "汉".repeat(22_000) }, { apiKey: "invalid\r\nsecret" },
      { model: input.apiKey }, { prompt: input.apiKey }, { model: "bad name" }, { idempotencyKey: "" },
    ]) await expect(generateFfImage({ ...input, ...change, transport, authorize })).rejects.toThrow();
    expect(authorize).not.toHaveBeenCalled();
    await expect(generateFfImage({ ...input, transport, authorize })).rejects.toBe(denied);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([400, 401, 402, 403, 404, 413, 422, 429])("handles explicit refusal %i without retry", async status => {
    const transport = vi.fn<RealMediaHttpTransport>().mockResolvedValue(reply([input.apiKey], status));
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
      code: "FRAME_PROVIDER_REJECTED", message: expect.not.stringContaining(input.apiKey),
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    [504, "image_upstream_timeout", "timeout"],
    [502, "image_upstream_failed", "invalid_image"],
    [503, "image_upstream_unavailable", "unavailable"],
    [503, "rmb_billing_paused", "balance"],
    [409, "catalog_version_conflict", "unavailable"],
    [402, "rmb_insufficient_balance", "balance"],
    [403, "rmb_wallet_required", "balance"],
    [401, "invalid_client_key", "permission"],
    [404, "image_model_unavailable", "unavailable"],
    [429, "concurrency_exceeded", "rate_limit"],
    [422, "validation_failed", "input"],
  ] as const)("recognizes FF refusal %i %s without propagating private details", async (status, code, reason) => {
    const transport = vi.fn<RealMediaHttpTransport>().mockResolvedValue(failure(status, code));
    const error = await generateFfImage({ ...input, transport }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfImageError);
    expect(error).toMatchObject({ code: "FRAME_PROVIDER_REJECTED", reason, requestId });
    expect(String(error)).not.toContain("private upstream");
    expect(String(error) + JSON.stringify(error)).not.toContain(input.apiKey);
    if (status === 502 || status === 504) expect(String(error)).toContain("未扣费");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("recognizes the platform readiness error before any request ID exists", async () => {
    const transport = vi.fn<RealMediaHttpTransport>().mockResolvedValue({ ...failure(503, "ff_platform_not_ready"), headers: {} });
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
      code: "FRAME_PROVIDER_REJECTED", reason: "unavailable", requestId: undefined,
    });
  });

  it("does not infer a released hold from an invalid response, a proxy or a different FF error", async () => {
    const genuine = failure(504, "image_upstream_timeout");
    const responses = [
      failure(502, "image_upstream_timeout"), failure(504, "image_upstream_failed"),
      failure(500, "internal"), failure(503, "upstream_timeout"), failure(409, "state_conflict"),
      { ...genuine, bytes: Buffer.from("<html>Gateway Timeout</html>") },
      { ...genuine, bytes: Buffer.from(JSON.stringify({ error: { code: "image_upstream_timeout",
        request_id: "9cdaaa35-318b-5056-939d-12c707d923ef" } })) },
      { ...genuine, bytes: Buffer.from('{"error":{"code":"image_upstream_timeout"},"data":[]}') },
      { ...genuine, bytes: Buffer.from('{"error":{"code":"image_upstream_timeout"}}' + " ".repeat(20_000)) },
    ];
    const transport = vi.fn<RealMediaHttpTransport>();
    for (const response of responses) {
      transport.mockResolvedValueOnce(response);
      await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
        ...unknown, reason: "unconfirmed", requestId, message: expect.not.stringContaining("未扣费"),
      });
    }
    expect(transport).toHaveBeenCalledTimes(responses.length);
  });

  it("never exposes an unsafe, conflicting or secret-bearing failure receipt", async () => {
    const genuine = failure(502, "image_upstream_failed");
    const transport = vi.fn<RealMediaHttpTransport>();
    const invalidHeaders: Record<string, string>[] = [
      {}, { "X-Oneapi-Request-Id": requestId }, { "X-Request-ID": "ff-image-receipt-1" },
      { "X-Request-ID": "00000000-0000-0000-0000-000000000000" }, { "x-request-id": requestId + "\r\n" },
      { "X-Request-ID": input.apiKey }, { "X-Request-ID": requestId, "x-request-id": requestId },
    ];
    for (const headers of invalidHeaders) {
      transport.mockResolvedValueOnce({ ...genuine, headers });
      await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
        ...unknown, reason: "unconfirmed", requestId: undefined,
      });
    }
    transport.mockResolvedValueOnce(genuine);
    await expect(generateFfImage({ ...input, apiKey: requestId.slice(0, 8).toUpperCase(), transport }))
      .rejects.toMatchObject({ ...unknown, requestId: undefined });
  });

  it("distinguishes a duplicate, a local timeout and a broken 200 response without retry", async () => {
    const transport = vi.fn<RealMediaHttpTransport>().mockResolvedValueOnce(failure(409, "image_request_exists"))
      .mockRejectedValueOnce(new DOMException(input.apiKey, "TimeoutError"))
      .mockResolvedValueOnce({ ...reply([]), headers: { "X-Request-ID": requestId } });
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({ ...unknown, reason: "duplicate", requestId });
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
      ...unknown, reason: "network", message: expect.stringContaining("本地等待超时"), requestId: undefined,
    });
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({ ...unknown, reason: "bad_response", requestId });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("keeps duplicates, redirects, timeouts and lost responses uncertain and never follows, retries or leaks", async () => {
    const transport = vi.fn<RealMediaHttpTransport>();
    for (const status of [302, 408, 409, 500, 502, 504]) {
      transport.mockResolvedValueOnce(reply(undefined, status));
      await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject(unknown);
    }
    transport.mockRejectedValueOnce(new Error(input.apiKey));
    await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject({
      ...unknown, message: expect.not.stringContaining(input.apiKey),
    });
    expect(transport).toHaveBeenCalledTimes(7);
  });

  it("requires a single bounded canonical PNG at the quoted dimensions and a safe request ID", async () => {
    const damaged = Buffer.from(image);
    damaged[damaged.length - 1] = 1;
    const bad: RealMediaHttpResponse[] = [
      reply([]), reply([output, output]), reply([{ url: "https://example.invalid/" }]),
      reply([{ ...output, url: "https://example.invalid/" }]), reply([{ b64_json: output.b64_json + "\n" }]),
      reply([{ b64_json: png(1, 1).toString("base64") }]), reply([{ b64_json: damaged.toString("base64") }]),
      reply([{ b64_json: image.subarray(0, -1).toString("base64") }]), reply([{ b64_json: "bm90LXBuZw==" }]),
      { ...reply(), headers: {} }, { ...reply(), headers: { "x-request-id": "ff-" + input.apiKey } },
      { ...reply(), bytes: Buffer.from("{") }, { ...reply(), bytes: Buffer.alloc(12 * 1024 * 1024 + 1) },
    ];
    const transport = vi.fn<RealMediaHttpTransport>();
    for (const response of bad) {
      transport.mockResolvedValueOnce(response);
      await expect(generateFfImage({ ...input, transport })).rejects.toMatchObject(unknown);
    }
    expect(transport).toHaveBeenCalledTimes(bad.length);
  });
});
