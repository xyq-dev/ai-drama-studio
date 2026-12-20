import { isActiveModelChannel, isFfImageChannel, type UsageAmount } from "@ai-drama/contracts";
import { probeDeepseekWriting, sendFfApiWriting, type RealMediaHttpTransport } from "@ai-drama/providers";
import { z } from "zod";
import { PersistenceError } from "@ai-drama/database";
import type { ApiEnv } from "../config/env";
import { ffImageProbeBlockReason, materializeFfFrame } from "../studio/frame-provider";
import { FfImageError, generateFfImage } from "../studio/ff-image-transport";
import { networkRefusingFeatureProbe, type FeatureProbe, type FeatureProbeInput, type FeatureProbeResult } from "./feature-config.service";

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
  const answer = await sendFfApiWriting(options);
  const total = answer.usage.totalTokens;
  const usage: UsageAmount = total === null ? { status: "unknown" } : { status: "present", amount: total, unit: "token" };
  if (answer.outcome === "unknown") return { ok: false, outcome: "unknown", message: "结果未知，请核对供应商调用记录。", usage };
  if (answer.outcome === "answered" && answer.responseModel !== input.model) {
    return { ok: false, message: "无法确认供应商返回了所选模型。", usage };
  }
  if (answer.outcome !== "answered" || !answer.content) {
    if (answer.errorCode === "quota") {
      return { ok: false, message: "无法计费，请核对 FF API 的余额和模型价格。", usage };
    }
    const message = answer.errorCode === "auth" ? "认证失败，请检查密钥及访问权限。" : "未收到完整的编剧回复，请检查模型配置。";
    return { ok: false, message, usage };
  }
  try {
    if (titleReply.safeParse(JSON.parse(answer.content)).success) return { ok: true, message: "检测通过", usage };
  } catch { /* An incomplete or non-JSON reply cannot verify the draft. */ }
  return { ok: false, message: "模型回复未通过编剧格式检查。", usage };
}

interface ImageProbeContext {
  env: ApiEnv;
  siteLoginValid: boolean;
  imageTransport?: RealMediaHttpTransport;
}

export function featureProbeBlockReason(feature: string, vendor: string, context?: ImageProbeContext, model?: string, imagePriceCny?: string): string | null {
  if (feature === "storyboard" && isFfImageChannel(vendor)) {
    return context ? ffImageProbeBlockReason(context, model ? { imagePriceCny } : undefined) : "未配置生图测试环境。";
  }
  return feature === "writing" && isActiveModelChannel(vendor) ? null : "该渠道已停用。";
}

async function probeImage(input: FeatureProbeInput, context: ImageProbeContext): Promise<FeatureProbeResult> {
  // testDraft has just compared the confirmed price and version to a fresh directory response.
  if (!input.imagePriceCny || !input.imagePriceVersion || !Number.isSafeInteger(input.imagePriceVersion) || input.imagePriceVersion < 1)
    return { ok: false, outcome: "failed", message: "未获取有效生图报价，请刷新报价。" };
  try {
    const result = await generateFfImage({
      quote: { unitPrice: input.imagePriceCny, version: input.imagePriceVersion },
      apiKey: input.apiKey, model: input.model, prompt: "竖幅构图，窗边书桌上的一封信，清晨柔光，无人物，无文字。",
      idempotencyKey: input.vendorRequestId, transport: context.imageTransport,
    });
    const providerRequestId = z.string().uuid().safeParse(result.requestId).data;
    const receipt = {
      providerRequestId, usage: { status: "present", amount: 1, unit: "image" },
      cost: { status: "estimated", amount: input.imagePriceCny, currency: "CNY", rule: "按 FF API 最新报价估算一张" },
    } as const;
    try {
      // A successful FF response can already be billed even if local decoding fails.
      await materializeFfFrame(result.bytes, context.env.FILM_MEDIA_WORK_DIR);
    } catch {
      return { ...receipt, ok: false, outcome: "unknown", message: new FfImageError("processing").message };
    }
    return { ...receipt, ok: true, message: "试生成成功，已校验图片尺寸和内容格式。" };
  } catch (error) {
    if (error instanceof FfImageError) {
      const released = error.reason === "invalid_image" || error.reason === "timeout" || error.reason === "price_changed";
      return { ok: false, outcome: error.code === "FRAME_PROVIDER_REJECTED" ? "failed" : "unknown",
        providerRequestId: error.requestId, message: error.message,
        ...(released && { cost: { status: "present", amount: "0", currency: "CNY", source: "FF API 确认未扣费" } }),
      };
    }
    if (error instanceof PersistenceError && error.code === "FRAME_PROVIDER_REJECTED") {
      return { ok: false, outcome: "failed", message: "FF API 拒绝请求，请核对图片模型权限、密钥和余额。" };
    }
    return { ok: false, outcome: "unknown", message: "试生成结果未确认，请先核对 FF API 调用记录，勿重复提交。" };
  }
}

export function featureWritingProbe(fetchImpl: typeof fetch | undefined, context?: ImageProbeContext): FeatureProbe {
  const refusedProbe = networkRefusingFeatureProbe();
  return async (input) => {
    if (!fetchImpl) return refusedProbe(input);
    if (input.feature === "storyboard") {
      if (!context || input.kind !== "admin_test" || !isFfImageChannel(input.vendor)) return refusedProbe(input);
      const settings = await input.checkFrameSettings?.();
      if (ffImageProbeBlockReason(context, { imagePriceCny: input.imagePriceCny }, settings)) return refusedProbe(input);
      return probeImage(input, context);
    }
    if (featureProbeBlockReason(input.feature, input.vendor, context, input.model, input.imagePriceCny)) return refusedProbe(input);
    if (input.vendor === "ff-api" && input.kind === "admin_test") return probeWritingTitle(input, fetchImpl);
    if (input.vendor === "deepseek") return probeDeepseekWriting({ apiKey: input.apiKey, model: input.model, fetchImpl });
    return refusedProbe(input);
  };
}
