import { FF_API_BASE_URL } from "@ai-drama/contracts";
import { DEEPSEEK_CHAT_COMPLETIONS_URL } from "@ai-drama/providers";

export class DubbingTextError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DubbingTextError";
  }
}

/** One text-model call. A bad response is not retried and does not switch provider. */
export async function completeDubbingText(options: {
  provider: "deepseek" | "ff-api";
  model: string;
  apiKey: string;
  system: string;
  user: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<string> {
  const { provider, model, apiKey, system, user, fetchImpl, signal } = options;
  if (apiKey.length < 8 || /\s/u.test(apiKey)) throw new DubbingTextError("DUBBING_TEXT_UNAVAILABLE", "文本模型尚未配置，本次只做本地音色匹配。");
  const url = provider === "deepseek" ? DEEPSEEK_CHAT_COMPLETIONS_URL : `${FF_API_BASE_URL}/chat/completions`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      response_format: { type: "json_object" },
      max_tokens: 800,
      stream: false,
      ...(provider === "deepseek" ? { thinking: { type: "disabled" } } : {}),
    }),
    redirect: "manual",
    signal,
  });
  const raw = await response.text();
  if (raw.includes(apiKey)) throw new DubbingTextError("DUBBING_TEXT_INVALID", "文本模型响应异常，结果已丢弃。");
  if (response.status === 401 || response.status === 402 || response.status === 429 || response.status >= 500 || response.status < 200 || response.status >= 300) {
    throw new DubbingTextError("DUBBING_TEXT_FAILED", "文本模型没有完成分析，未自动重试，也没有改用另一个付费模型。");
  }
  let body: { choices?: Array<{ message?: { content?: string } }> };
  try { body = JSON.parse(raw) as typeof body; }
  catch { throw new DubbingTextError("DUBBING_TEXT_INVALID", "文本模型没有返回规定格式。"); }
  const content = body.choices?.[0]?.message?.content;
  if (!content || content.includes(apiKey)) throw new DubbingTextError("DUBBING_TEXT_INVALID", "文本模型没有返回规定格式。");
  return content;
}
