import { QWEN_PLUS_MODEL, type UsageAmount } from "@ai-drama/contracts";
import { probeDeepseekWriting, sendAiSdkWriting, sendFfApiWriting } from "@ai-drama/providers";
import { z } from "zod";
import { FeatureConfigError, networkRefusingFeatureProbe, type FeatureProbe, type FeatureProbeInput, type FeatureProbeResult } from "./feature-config.service";

const titleReply = z.object({ title: z.string().trim().max(40).regex(/\p{Script=Han}/u) }).strict();

async function probeWritingTitle(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  const options = {
    apiKey: input.apiKey,
    fetchImpl,
    timeoutMs: 30_000,
    request: {
      model: input.model,
      system: "你是短剧编剧。只返回规定的 JSON 对象。",
      user: '为一部讲述雨夜重逢的短剧拟一个简短的中文剧名，按 {"title":"剧名"} 格式返回。',
      schemaName: "writing_probe_title",
      jsonSchema: z.toJSONSchema(titleReply),
      maxOutputTokens: 128,
    },
  };
  const answer = input.vendor === "ff-api"
    ? await sendFfApiWriting(options)
    : await sendAiSdkWriting({ ...options, kind: "bailian" });
  const total = answer.usage.totalTokens;
  const usage: UsageAmount = total === null ? { status: "unknown" } : { status: "present", amount: total, unit: "token" };
  if (answer.outcome === "unknown") return { ok: false, outcome: "unknown", message: "结果未知，请核对供应商调用记录。", usage };
  if (answer.outcome !== "answered" || !answer.content) {
    if (input.vendor === "ff-api" && answer.errorCode === "quota") {
      return { ok: false, message: "无法计费，请核对 FF API 的余额和模型价格。", usage };
    }
    const message = answer.errorCode === "auth" ? "认证失败，请检查密钥及访问权限。" : "未收到完整的编剧回复，请检查模型配置。";
    return { ok: false, message, usage };
  }
  // The Beijing qwen-plus alias currently maps to this documented snapshot (2026-11-23).
  const expected = input.vendor === "ff-api"
    ? answer.responseModel === input.model
    : answer.responseModel === QWEN_PLUS_MODEL || answer.responseModel === "qwen-plus-2025-12-01";
  if (!expected) {
    return { ok: false, message: "无法确认供应商返回了所选模型。", usage };
  }
  try {
    if (titleReply.safeParse(JSON.parse(answer.content)).success) return { ok: true, message: "检测通过", usage };
  } catch { /* An incomplete or non-JSON reply cannot verify the draft. */ }
  return { ok: false, message: "模型回复未通过编剧格式检查。", usage };
}

export function featureProbeBlockReason(feature: string, vendor: string): string | null {
  return feature === "writing" && (vendor === "deepseek" || vendor === "bailian" || vendor === "ff-api")
    ? null : "此渠道尚未开放草稿验证。";
}

/** Only enabled writing probes may use the injected transport. */
export function featureWritingProbe(fetchImpl: typeof fetch | undefined): FeatureProbe {
  const refused = networkRefusingFeatureProbe();
  return async (input) => {
    if (featureProbeBlockReason(input.feature, input.vendor)) return refused(input);
    if (!fetchImpl) {
      throw new FeatureConfigError(503, "FEATURE_PROBE_REFUSED", "当前环境未接通供应商检测，测试没有发出。");
    }
    if (input.vendor === "bailian" || input.vendor === "ff-api") {
      return input.kind === "admin_test" ? probeWritingTitle(input, fetchImpl) : refused(input);
    }
    return probeDeepseekWriting({ apiKey: input.apiKey, model: input.model, fetchImpl });
  };
}
