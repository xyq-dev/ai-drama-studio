import { describe, expect, it, vi } from "vitest";
import { sendFfApiWriting } from "./text-writing";

const apiKey = "synthetic-ff-key";
const request = { model: "Synthetic/Model:1", system: "写剧本", user: "雨夜", schemaName: "title", jsonSchema: { type: "object" }, maxOutputTokens: 128 };
const content = JSON.stringify({ title: "末班车" });
const message = { role: "assistant", content };
const response = {
  id: "synthetic-request", object: "chat.completion", model: request.model,
  choices: [{ message }], usage: { prompt_tokens: 11, completion_tokens: 7 },
};

describe("FF API account chat contract (0a52486)", () => {
  it.each([undefined, "stop"])("accepts the gateway and relay envelopes, finish_reason=%s", async reason => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      ...response, choices: [{ message, ...(reason ? { finish_reason: reason } : {}) }],
    }));
    const result = await sendFfApiWriting({ request, apiKey, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.playhubs.cn/v1/chat/completions");
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${apiKey}` } });
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      model: request.model, max_tokens: 128, stream: false, response_format: { type: "json_object" },
      messages: [{ role: "system", content: expect.stringContaining("写剧本") }, { role: "user", content: "雨夜" }],
    });
    expect(result).toMatchObject({ outcome: "answered", responseModel: request.model, providerRequestId: response.id, content,
      usage: { status: "present", inputTokens: 11, outputTokens: 7, totalTokens: 18 } });
    expect(JSON.stringify({ body, result })).not.toContain(apiKey);
  });

  it.each([
    { model: undefined }, { model: "Synthetic/Model:2" },
    { choices: [{ message, finish_reason: "length" }] },
    { choices: [{ message: { ...message, tool_calls: [{ id: "tool" }] } }] },
    { choices: [{ message: { role: "user", content } }] },
    { choices: [{ message, finish_reason: null }] },
    { object: undefined },
  ])("rejects an unverified model or incomplete chat response %j", async partial => {
    const fetchImpl = vi.fn(async () => Response.json({ ...response, ...partial }));
    expect(await sendFfApiWriting({ request, apiKey, fetchImpl })).toMatchObject({ outcome: "rejected", content: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([[401, "auth", "rejected"], [402, "quota", "rejected"], [308, "redirect_rejected", "unknown"], [504, "timeout", "unknown"]] as const)(
    "does not retry HTTP %i or expose its body", async (status, errorCode, outcome) => {
      const fetchImpl = vi.fn(async () => new Response(apiKey, { status }));
      const result = await sendFfApiWriting({ request, apiKey, fetchImpl });
      expect(result).toMatchObject({ outcome, errorCode });
      expect(JSON.stringify(result)).not.toContain(apiKey);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("returns unknown and sends once when the deadline expires", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_, opts) => new Promise<Response>((_, reject) => {
      opts?.signal?.addEventListener("abort", () => reject(new Error(apiKey)), { once: true });
    }));
    const result = await sendFfApiWriting({ request, apiKey, fetchImpl, timeoutMs: 5 });
    expect(result).toMatchObject({ outcome: "unknown", errorCode: "timeout" });
    expect(JSON.stringify(result)).not.toContain(apiKey);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not send an invalid catalog id or credential", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await sendFfApiWriting({ request: { ...request, model: "changed id" }, apiKey, fetchImpl });
    await sendFfApiWriting({ request, apiKey: "", fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
