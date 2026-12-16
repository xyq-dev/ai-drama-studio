import { afterEach, describe, expect, it, vi } from "vitest";
import { BailianTtsRejected, isBailianTtsConfig, renderBailianTts } from "./bailian-tts-transport";

const config = { workspaceId: "ws-test", apiKey: "synthetic-tts-only" };
const input = { voiceId: "longanlingxin_v3.1", text: "开灯。", speed: 1.12, instruction: "轻声，稍急。" };
const headers = { "content-type": "text/event-stream; charset=utf-8" };
const failed = "BAILIAN_TTS_FAILED";
function event(output: object) {
  return "event:result\ndata:" + JSON.stringify({ output, request_id: "example" }) + "\n\n";
}
const audio = (data: string) => event({ type: "sentence-synthesis", finish_reason: "null", audio: { data } });
const bytes = Buffer.from([20, 0, 19, 0, 170, 255]);
const chunk = audio(bytes.toString("base64"));
const end = event({ type: "sentence-end", finish_reason: "null", audio: { data: "" } });
const stop = event({ finish_reason: "stop", audio: { url: "https://download.invalid/never-follow", data: "" } });
const response = (sse: string) => new Response(sse, { headers });

describe("Bailian speech HTTP transport with offline fixtures", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([400, 401, 403, 404, 413, 422, 429])("classifies an explicit HTTP %i as refused without leaking details", async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("secret", { status }));
    const outcome = renderBailianTts(config, input, undefined, request);
    await expect(outcome).rejects.toBeInstanceOf(BailianTtsRejected);
    await expect(outcome).rejects.toThrow(/^BAILIAN_TTS_FAILED$/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uses only the Beijing workspace, sends the chosen controls, and joins segmented multilingual SSE into one WAV", async () => {
    const sse = ":ping\n\nid:1\n" + event({ type: "sentence-begin", original_text: input.text, finish_reason: null })
      + chunk + end + audio("AQA=") + stop;
    const payload = Buffer.from(sse.replaceAll("\n", "\r\n"));
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) { for (const byte of payload) controller.enqueue(Uint8Array.of(byte)); },
      cancel,
    });
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers }));
    const output = await renderBailianTts(config, input, undefined, request);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
      { method: "POST", redirect: "error", signal: expect.any(AbortSignal),
        headers: { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json", "X-DashScope-SSE": "enable" },
        body: expect.any(String) });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      model: "qwen-audio-3.1-tts-plus",
      input: { voice: input.voiceId, text: input.text, rate: input.speed, format: "pcm", sample_rate: 24000, instruction: input.instruction },
    });
    expect(output.toString("hex")).toBe("524946462c00000057415645666d74201000000001000100c05d000080bb000002001000646174610800000014001300aaff0100");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not copy extra fields from a caller, and accepts multiline data frames", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response(chunk.replace('{"output":', '{"output":\n' + "data: ") + stop));
    const extra = { ...input, instruction: "", model: "other", url: "https://example.invalid", volume: 0 };
    await renderBailianTts(config, extra, undefined, request);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).input).toEqual({
      voice: input.voiceId, text: input.text, rate: input.speed, format: "pcm", sample_rate: 24000,
    });
  });

  it.each([
    { workspaceId: "ws.test" }, { workspaceId: "example.com/path?" }, { workspaceId: "a".repeat(64) },
    { workspaceId: "sk-misplaced" }, { workspaceId: "ws-" + config.apiKey }, { workspaceId: "ws/@" },
    { apiKey: "" }, { apiKey: "sk-sp-plan-only" }, { apiKey: "fixture\r\nInvalid: nope" },
  ])("rejects malformed or unsafe credentials before making any request (%o)", async overrides => {
    const request = vi.fn<typeof fetch>();
    const unsafe = { ...config, ...overrides };
    expect(isBailianTtsConfig(unsafe)).toBe(false);
    await expect(renderBailianTts(unsafe, input, undefined, request)).rejects.toThrow(failed);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["redirect", () => Response.redirect("https://example.invalid")],
    ["error", () => new Response(config.apiKey, { status: 429 })],
    ["JSON instead of SSE", () => Response.json({ output: { audio: { url: "https://example.invalid" } } })],
    ["invalid JSON", () => response("data:{\n\n" + chunk + stop)],
    ["provider event", () => response(chunk + "event:error\ndata:{}\n\n" + stop)],
    ["provider code", () => response(chunk + "data:{\"code\":\"InvalidParameter\"}\n\n" + stop)],
    ["EOF after sentence", () => response(chunk + end)],
    ["interrupted final event", () => response(chunk + stop.slice(0, -1))],
    ["rejected finish", () => response(chunk + event({ finish_reason: "error" }))],
    ["no PCM", () => response(stop)],
    ["odd PCM length", () => response(audio("Ag==") + stop)],
    ["malformed base64", () => response(audio("AgA=!") + stop)],
    ["wrong container", () => response(audio(Buffer.from("RIFF").toString("base64")) + stop)],
    ["silence", () => response(audio("AAA=") + stop)],
    ["duration", () => response(chunk + audio(Buffer.alloc(48_000 * 96, 1).toString("base64")) + stop)],
    ["oversized metadata", () => response(":" + "x".repeat(8 * 1024 * 1024) + "\n" + chunk + stop)],
  ] as const)("never returns partial audio or retries on %s", async (_name, fixture) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(fixture());
    await expect(renderBailianTts(config, input, undefined, request)).rejects.toThrow(failed);
    expect(request).toHaveBeenCalledOnce();
  });

  it("redacts raw network errors and sends no request after cancellation", async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error(config.apiKey + input.text));
    await expect(renderBailianTts(config, input, AbortSignal.abort(), request)).rejects.toThrow(failed);
    expect(request).not.toHaveBeenCalled();
    await expect(renderBailianTts(config, input, undefined, request)).rejects.toMatchObject({ message: failed });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "disconnect"])("cancels a stalled SSE reader on %s", async reason => {
    const signal = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const cancel = vi.fn();
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(chunk)); }, cancel });
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers }));
    const pending = renderBailianTts(config, input, signal.signal, request);
    await vi.waitFor(() => expect(body.locked).toBe(true));
    expect(timeout).toHaveBeenCalledWith(60_000);
    (reason === "timeout" ? deadline : signal).abort();
    await expect(pending).rejects.toThrow(failed);
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });
});
