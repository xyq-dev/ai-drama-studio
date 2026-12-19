import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { RealMediaHttpResponse, RealMediaHttpTransport } from "@ai-drama/providers";
import { describe, expect, it, vi } from "vitest";
import { generateFfImage } from "./ff-image-transport";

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
