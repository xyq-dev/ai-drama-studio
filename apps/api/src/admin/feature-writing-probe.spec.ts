import { describe, expect, it, vi } from "vitest";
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
