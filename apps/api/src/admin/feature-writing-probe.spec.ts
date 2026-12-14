import { describe, expect, it, vi } from "vitest";
import { featureWritingProbe } from "./feature-writing-probe";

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
  it.each(["qwen-plus", "qwen-plus-2025-12-01"])("sends one paid request for the exact selection and verifies the %s reply", async (model) => {
    const transport = vi.fn<typeof fetch>(async () => chat(model, valid));
    const result = await featureWritingProbe(transport)(input);
    expect(result).toMatchObject({ ok: true, usage: { status: "present", amount: 28, unit: "token" } });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: input.model });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + input.apiKey);
    expect(JSON.stringify(result)).not.toContain(input.apiKey);
  });

  it.each([
    ["qwen-plus", "not-json"], ["qwen-plus", '{"ok":true}'], ["qwen-plus", '{"title":"  "}'],
    ["qwen-plus", '{"title":"123"}'], ["other-model", valid], [undefined, valid],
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

  it("accepts a Bailian image task without treating a fake success body as a finished picture", async () => {
    const accepted = vi.fn<typeof fetch>(async () => Response.json({ output: { task_id: "task-1" }, request_id: "req-1" }));
    const result = await featureWritingProbe(accepted)(image);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("没有把成图当作成功");
    const [url, init] = accepted.mock.calls[0]!;
    expect(String(url)).toBe("https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "qwen-image-3.0" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + image.apiKey);
    expect(new Headers(init?.headers).get("x-dashscope-async")).toBe("enable");
    const fake = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    expect(await featureWritingProbe(fake)(image)).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(image.apiKey);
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
    const transport = vi.fn<typeof fetch>(async () => Response.json({ output: { finish_reason: "stop", audio: { url: "https://dashscope.example/a.wav" } } }));
    const result = await featureWritingProbe(transport)(voice);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("真实合成已返回录音");
    expect(String(transport.mock.calls[0]![0])).toBe("https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    expect(JSON.parse(String(transport.mock.calls[0]![1]?.body))).toMatchObject({ model: "qwen3-tts-flash" });
    const fake = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    expect(await featureWritingProbe(fake)(voice)).toMatchObject({ ok: false });
    for (const audio of [null, {}, []]) {
      const empty = vi.fn<typeof fetch>(async () => Response.json({ output: { finish_reason: "stop", audio } }));
      expect(await featureWritingProbe(empty)(voice)).toMatchObject({ ok: false });
    }
  });

  it("maps MiniMax credential and balance failures and only passes when audio comes back", async () => {
    const bad = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 2049 } }));
    expect(await featureWritingProbe(bad)({ ...voice, vendor: "minimax", model: "speech-2.8-hd" })).toMatchObject({ ok: false, message: expect.stringContaining("凭据无效") });
    expect(String(bad.mock.calls[0]![0])).toBe("https://api.minimaxi.com/v1/t2a_v2");
    const audio = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 0 }, data: { audio: "aabbccdd11223344" } }));
    expect((await featureWritingProbe(audio)({ ...voice, vendor: "minimax", model: "speech-2.8-hd" })).ok).toBe(true);
  });
});
