import { describe, expect, it, vi } from "vitest";
import { featureWritingProbe, validWav } from "./feature-writing-probe";

const input = { feature: "writing", vendor: "bailian", apiKey: "sk-test-fake-only", model: "qwen-plus", kind: "admin_test", vendorRequestId: "probe_mock" } as const;
const valid = '{"title":"雨夜重逢"}';
function chat(model: string | undefined, content: string) {
  return Response.json({
    id: "chatcmpl-fixture", model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
  });
}

describe("Bailian draft writing probe", () => {
  it.each([
    ["qwen-plus", "qwen-plus"], ["qwen-plus", "qwen-plus-2025-12-01"], ["qwen4-max", "qwen4-max"],
    ["qwen3.6-flash", "qwen3.6-flash"], ["qwen3.6-flash", "qwen3.6-flash-2026-04-16"],
  ] as const)("sends one request for %s and verifies the %s reply", async (model, reply) => {
    const transport = vi.fn<typeof fetch>(async () => chat(reply, valid));
    const result = await featureWritingProbe(transport)({ ...input, model });
    expect(result).toMatchObject({ ok: true, usage: { status: "present", amount: 28, unit: "token" } });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model, response_format: { type: "json_object" }, enable_thinking: false });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + input.apiKey);
    expect(JSON.stringify(result)).not.toContain(input.apiKey);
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

describe("media draft probes", () => {
  const image = { feature: "storyboard", vendor: "bailian", apiKey: "sk-test-fake-only", model: "qwen-image-3.0", kind: "admin_test", vendorRequestId: "probe_image" } as const;
  const voice = { feature: "voice", vendor: "bailian", apiKey: "sk-test-fake-only", model: "qwen3-tts-flash", kind: "admin_test", vendorRequestId: "probe_voice" } as const;

  it("uses each selected Beijing workspace for submit and image polling, with no redirect or key crossover", async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ output: { task_id: "task-scoped", task_status: "PENDING" } }));
    const probe = featureWritingProbe(transport, { intervalMs: 0, maxPolls: 1 });
    const speechKey = "sk-synthetic-speech";
    await probe({ ...image, mediaWorkspace: "llm-picture" });
    await probe({ ...voice, apiKey: speechKey, mediaWorkspace: "llm-voice" });
    expect(transport.mock.calls.map(([url, init]) => [
      init?.method, String(url), init?.redirect, new Headers(init?.headers).get("authorization"),
    ])).toEqual([
      ["POST", "https://llm-picture.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/image-generation/generation", "error", "Bearer " + image.apiKey],
      ["GET", "https://llm-picture.cn-beijing.maas.aliyuncs.com/api/v1/tasks/task-scoped", "error", "Bearer " + image.apiKey],
      ["POST", "https://llm-voice.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation", "error", "Bearer " + speechKey],
    ]);
  });

  it("refuses arbitrary hosts and secrets in the media workspace before using the transport", async () => {
    const transport = vi.fn<typeof fetch>();
    for (const mediaWorkspace of ["other.example.com", "sk-looks-like-a-key", "synthetic-key"]) {
      await expect(featureWritingProbe(transport)({ ...voice, apiKey: "synthetic-key", mediaWorkspace }))
        .rejects.toMatchObject({ code: "FEATURE_BAILIAN_MEDIA_CONFIG" });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("accepts a Bailian image task without treating a fake success body as a finished picture", async () => {
    const accepted = vi.fn<typeof fetch>(async () => Response.json({ output: { task_id: "task-1" }, request_id: "req-1" }));
    const result = await featureWritingProbe(accepted, { intervalMs: 0, maxPolls: 1 })(image);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("accepted");
    expect(result.message).toContain("已受理");
    const posts = accepted.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(String(posts[0]![0])).toBe("https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation");
    expect(JSON.parse(String(posts[0]![1]?.body))).toMatchObject({ model: "qwen-image-3.0" });
    expect(accepted.mock.calls.some((call) => String(call[0]).includes("/tasks/task-1"))).toBe(true);
    const fake = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    expect(await featureWritingProbe(fake, { intervalMs: 0, maxPolls: 1 })(image)).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(image.apiKey);
  });

  it.each(["FAILED", "CANCELED", "UNKNOWN"] as const)("does not pass a Bailian image task that ends %s", async (taskStatus) => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ output: { task_id: "task-1", task_status: taskStatus } }));
    const result = await featureWritingProbe(transport, { intervalMs: 0, maxPolls: 3 })(image);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe(taskStatus === "UNKNOWN" ? "unknown" : "failed");
    expect(transport.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
  });

  it("passes a Bailian image only after the original task returns a real picture", async () => {
    const picture = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/probe.png";
    const png = Buffer.from(ONE_PIXEL_PNG, "base64");
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "POST") return Response.json({ output: { task_id: "task-ok", task_status: "PENDING" } });
      if (String(url) === picture) return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      return Response.json({ output: { task_id: "task-ok", task_status: "SUCCEEDED", results: [{ url: picture }] } });
    });
    const result = await featureWritingProbe(transport, { intervalMs: 0, maxPolls: 2 })(image);
    expect(result.ok).toBe(true);
    expect(transport.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(image.apiKey);
  });

  it("times out a Bailian image task that stays running and does not start another paid generation", async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init) => Response.json({
      output: { task_id: "task-9", task_status: init?.method === "POST" ? "PENDING" : "RUNNING" },
    }));
    const result = await featureWritingProbe(transport, { intervalMs: 0, maxPolls: 2 })(image);
    expect(result).toMatchObject({ ok: false, outcome: "timeout" });
    expect(transport.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(transport.mock.calls.filter((call) => String(call[0]).includes("/tasks/task-9"))).toHaveLength(2);
  });

  it("refuses a Bailian plan key and an OpenAI probe that has no service address, without calling out", async () => {
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_API_BASE;
    const transport = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    expect(await featureWritingProbe(transport)({ ...image, apiKey: "sk-sp-plan-key-xxxx" })).toMatchObject({ ok: false });
    expect(await featureWritingProbe(transport)({ ...image, feature: "storyboard", vendor: "openai", model: "gpt-image-2.5-sunburst" })).toMatchObject({ ok: false });
    expect(transport).not.toHaveBeenCalled();
  });

  it("requires a real Bailian speech payload and does not pass a bare ok body", async () => {
    const audioUrl = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav";
    const transport = vi.fn<typeof fetch>(async (url) => String(url) === audioUrl
      ? new Response(wavBytes(), { status: 200, headers: { "content-type": "audio/wav" } })
      : Response.json({ output: { finish_reason: "stop", audio: { url: audioUrl } } }));
    const result = await featureWritingProbe(transport)(voice);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("检测通过");
    expect(String(transport.mock.calls[0]![0])).toBe("https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    expect(JSON.parse(String(transport.mock.calls[0]![1]?.body))).toMatchObject({ model: "qwen3-tts-flash" });
    const fake = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    expect(await featureWritingProbe(fake)(voice)).toMatchObject({ ok: false });
    for (const audio of [null, {}, []]) {
      const empty = vi.fn<typeof fetch>(async () => Response.json({ output: { finish_reason: "stop", audio } }));
      expect(await featureWritingProbe(empty)(voice)).toMatchObject({ ok: false });
    }
    const unreachable = vi.fn<typeof fetch>(async () => Response.json({ output: { finish_reason: "stop", audio: { url: "https://evil.example/a.wav" } } }));
    expect(await featureWritingProbe(unreachable)(voice)).toMatchObject({ ok: false });
    expect(unreachable).toHaveBeenCalledTimes(1);
  });

  it("maps MiniMax credential and balance failures and only passes when audio comes back", async () => {
    const bad = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 2049 } }));
    expect(await featureWritingProbe(bad)({ ...voice, vendor: "minimax", model: "speech-2.8-hd" })).toMatchObject({ ok: false, message: expect.stringContaining("凭据无效") });
    expect(String(bad.mock.calls[0]![0])).toBe("https://api.minimaxi.com/v1/t2a_v2");
    const invalid = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 0 }, data: { audio: "aabbccdd11223344" } }));
    expect((await featureWritingProbe(invalid)({ ...voice, vendor: "minimax", model: "speech-2.8-hd" })).ok).toBe(false);
    const audio = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 0 }, data: { audio: wavBytes().toString("hex"), status: 2 } }));
    expect((await featureWritingProbe(audio)({ ...voice, vendor: "minimax", model: "speech-2.8-hd" })).ok).toBe(true);
  });

  it("rejects a truncated OpenAI PNG and accepts a complete one", async () => {
    process.env.OPENAI_BASE_URL = "https://image.example.test";
    const openai = { ...image, vendor: "openai", model: "gpt-image-2.5-sunburst" };
    const broken = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg" }] }));
    expect((await featureWritingProbe(broken)(openai)).ok).toBe(false);
    const whole = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: ONE_PIXEL_PNG }] }));
    expect((await featureWritingProbe(whole)(openai)).ok).toBe(true);
    delete process.env.OPENAI_BASE_URL;
  });

  it("rejects a WAV chunk length that would otherwise keep the parser spinning", () => {
    const bytes = Buffer.alloc(60);
    bytes.write("RIFF", 0);
    bytes.write("WAVE", 8);
    bytes.write("fmt ", 12);
    bytes.writeUInt32LE(0xfffffff8, 16);
    expect(validWav(bytes)).toBe(false);
    expect(validWav(wavBytes())).toBe(true);
  });
});

const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function wavBytes(): Buffer {
  const data = Buffer.alloc(16, 1);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
