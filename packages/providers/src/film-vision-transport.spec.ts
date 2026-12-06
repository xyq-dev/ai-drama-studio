import { describe, expect, it, vi } from "vitest";
import { ffApiWritingAdapter, openAiWritingAdapter, anthropicWritingAdapter, deepseekWritingAdapter, sendWriting, type WritingAdapter, type WritingRequest, type WritingTransport } from "./text-writing";

const image = { mimeType: "image/png" as const, base64: Buffer.from("verified image fixture bytes").toString("base64") };
const request: WritingRequest = { model: "verified-fixture-model", system: "Read the attached real image and return JSON.", user: "image hash is only a binding, not image input",
  images: [image], schemaName: "film_video_prompt", jsonSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, maxOutputTokens: 1024 };
function setup(adapter: WritingAdapter) {
  const transport = vi.fn<WritingTransport>(async () => ({ status: 400, headers: { get: () => null }, body: new TextEncoder().encode("bad request fixture") }));
  const send = (r = request) => sendWriting({ adapter, url: adapter.url, apiKey: "sk-test-not-a-real-key-12345678901234567890", request: r, transport });
  return { transport, send };
}
describe("film image inputs reach the real adapter body", () => {
  it("places verified bytes in an OpenAI input_image block", async () => {
    const h = setup(openAiWritingAdapter); await h.send();
    expect(h.transport).toHaveBeenCalledTimes(1);
    const body = JSON.parse(h.transport.mock.calls[0]![0].body);
    expect(body.input[0].content).toEqual([{ type: "input_text", text: request.user }, { type: "input_image", image_url: `data:image/png;base64,${image.base64}`, detail: "high" }]);
    expect(body.store).toBe(false);
  });
  it("places verified bytes in the FF API chat image_url block", async () => {
    const h = setup(ffApiWritingAdapter); await h.send();
    expect(h.transport).toHaveBeenCalledTimes(1);
    const body = JSON.parse(h.transport.mock.calls[0]![0].body);
    expect(body.messages.at(-1).content).toEqual([{ type: "text", text: request.user }, { type: "image_url", image_url: { url: `data:image/png;base64,${image.base64}`, detail: "high" } }]);
  });
  it.each([anthropicWritingAdapter, deepseekWritingAdapter])("refuses unimplemented vision transports before any send: $providerKey", async adapter => {
    const h = setup(adapter); expect((await h.send()).outcome).toBe("rejected"); expect(h.transport).not.toHaveBeenCalled();
  });
  it("refuses malformed or oversized image data without silently falling back to text", async () => {
    const h = setup(openAiWritingAdapter);
    for (const base64 of ["not base64%", "a".repeat(28_000_001)]) expect((await h.send({ ...request, images: [{ ...image, base64 }] })).outcome).toBe("rejected");
    expect(h.transport).not.toHaveBeenCalled();
  });
  it("preserves the original text-only request shape", async () => {
    const h = setup(openAiWritingAdapter); await h.send({ ...request, images: undefined });
    expect(JSON.parse(h.transport.mock.calls[0]![0].body).input).toBe(request.user);
  });
});
