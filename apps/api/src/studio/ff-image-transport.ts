import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { FF_API_BASE_URL, ffApiKeySchema, ffApiModelIdSchema } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { assertComfyUiSourceImage, COMFYUI_IMAGE_MAX_BYTES, fetchRealMediaHttp, type RealMediaHttpResponse, type RealMediaHttpTransport } from "@ai-drama/providers";
import { z } from "zod";

export const FF_IMAGE_URL = FF_API_BASE_URL + "/images/generations";
export const FF_IMAGE_SIZE = "1024x1536";
// FF waits up to 165 seconds for the upstream, then settles and returns the PNG.
export const FF_IMAGE_TIMEOUT_MS = 180_000;
const RESPONSE_LIMIT = 12 * 1024 * 1024;
const answer = z.object({
  created: z.number().int().positive(),
  data: z.tuple([z.object({
    b64_json: z.string().min(1).max(Math.ceil(COMFYUI_IMAGE_MAX_BYTES / 3) * 4),
  }).strict()]),
}).strict();

interface FfImageRequest {
  apiKey: string;
  model: string;
  prompt: string;
  idempotencyKey: string;
  authorize?: () => Promise<void>;
  transport?: RealMediaHttpTransport;
}

const declined = {
  timeout: "FF API 确认上游生图超时，本次未扣费。",
  invalid_image: "FF API 未收到符合规格的图片，本次未扣费。请检查上游生图渠道。",
  unavailable: "FF API 生图渠道或模型暂不可用，请核对渠道并刷新模型报价。",
  balance: "请检查 FF API 人民币账户状态及可用余额。",
  permission: "FF API 身份验证或访问权限检查未通过，请核对渠道密钥和权限。",
  rate_limit: "FF API 当前请求过多，请稍后再试。",
  input: "FF API 未接受生图参数，请检查提示词和图片规格。",
  rejected: "FF API 拒绝生图请求，请核对输入、模型权限和余额。",
};
const uncertain = {
  processing: "FF API 已返回图片，红果处理图片失败，可能已计费。请核对调用记录和媒体处理环境。",
  duplicate: "FF API 已受理过这次请求，无法再次返回原图。请核对调用记录，勿重复提交。",
  network: "连接中断或本地等待超时，可能已计费。请核对 FF API 调用记录，勿重复提交。",
  bad_response: "未能校验 FF API 返回的图片或回执，可能已计费。请核对调用记录，勿重复提交。",
  unconfirmed: "FF API 生图结果尚未核实，可能已计费。请核对调用记录，勿重复提交。",
};
type FfImageReason = keyof typeof declined | keyof typeof uncertain;
const messages = { ...declined, ...uncertain };

export class FfImageError extends PersistenceError {
  constructor(readonly reason: FfImageReason, readonly requestId?: string) {
    super(Object.hasOwn(declined, reason) ? "FRAME_PROVIDER_REJECTED" : "FRAME_PROVIDER_UNKNOWN", messages[reason]);
  }
}

// FF /v1/images/generations returns a single error object. Never relay provider messages or HTML.
const ffFailure = z.object({
  error: z.object({ code: z.string(), message: z.string().optional(), request_id: z.string().uuid().optional(),
    config_version: z.number().int().optional() }).strict(),
}).strict();
function failureCode({ bytes }: RealMediaHttpResponse, requestId?: string): string | undefined {
  if (bytes.byteLength > 16 * 1024) return;
  try {
    const error = ffFailure.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))).data?.error;
    if (error?.request_id && error.request_id !== requestId) return;
    return error?.code;
  } catch { return; }
}

function failureReason(response: RealMediaHttpResponse, requestId?: string): FfImageReason {
  const { status } = response;
  const code = failureCode(response, requestId);
  // FF releases the reservation before returning these specific failures. A proxy timeout,
  // a lost response or a failed settlement cannot prove that the account was not charged.
  if (requestId) {
    if (status === 504 && code === "image_upstream_timeout") return "timeout";
    if (status === 502 && code === "image_upstream_failed") return "invalid_image";
    if (status === 503 && code === "image_upstream_unavailable") return "unavailable";
    if (status === 503 && code === "rmb_billing_paused") return "balance";
    if (status === 409 && code === "catalog_version_conflict") return "unavailable";
  }
  // The platform readiness check runs before FF allocates a request ID.
  if (status === 503 && code === "ff_platform_not_ready") return "unavailable";
  if (status === 409 && code === "image_request_exists") return "duplicate";
  // Preserve the original explicit HTTP refusals even when the body is absent.
  if (status === 402 || (status === 403 && code === "rmb_wallet_required")) return "balance";
  if (status === 401 || status === 403) return "permission";
  if (status === 404) return "unavailable";
  if (status === 429) return "rate_limit";
  if (status === 413 || status === 422) return "input";
  if (status === 400) return "rejected";
  return "unconfirmed";
}

// Check the bounded wire format before handing the file to the frame decoder.
function png(encoded: string, secret: string): Buffer {
  const image = Buffer.from(encoded, "base64");
  if (image.length > COMFYUI_IMAGE_MAX_BYTES || image.toString("base64") !== encoded
    || encoded.includes(secret) || image.includes(secret)) throw new Error("INVALID_FF_PNG");
  const { width, height } = assertComfyUiSourceImage(image, "image/png");
  if (width !== 1024 || height !== 1536) throw new Error("INVALID_FF_PNG");
  for (let offset = 8; offset < image.length;) {
    const end = offset + 8 + image.readUInt32BE(offset);
    if (crc32(image.subarray(offset + 4, end)) !== image.readUInt32BE(end)) throw new Error("INVALID_FF_PNG");
    offset = end + 4;
  }
  return image;
}

/** One FF account-key text-to-image call. The caller owns catalog selection and the durable operation ID. */
export async function generateFfImage(input: FfImageRequest): Promise<{
  bytes: Buffer; mimeType: "image/png"; requestId: string;
}> {
  const { apiKey, model, prompt, idempotencyKey, transport = fetchRealMediaHttp } = input;
  if (!ffApiKeySchema.safeParse(apiKey).success || !ffApiModelIdSchema.safeParse(model).success
    || model.includes(apiKey) || model.startsWith("sk-") || !idempotencyKey?.trim()) {
    throw new PersistenceError("FRAME_PROVIDER_UNAVAILABLE", "请核对 FF API 图片密钥、模型和任务配置。");
  }
  const body = JSON.stringify({
    model, prompt, n: 1, size: FF_IMAGE_SIZE, quality: "max", output_format: "png", response_format: "b64_json",
  });
  if (!prompt?.trim() || prompt.includes(apiKey) || Buffer.byteLength(body) > 65_536) {
    throw new PersistenceError("FRAME_PROMPT_INVALID", "请检查 FF API 生图提示词和长度。");
  }
  const headers = {
    Authorization: "Bearer " + apiKey, "Content-Type": "application/json",
    "Idempotency-Key": createHash("sha256").update(idempotencyKey).digest("hex"),
  };
  // Authorization failures must stay local and must not be recorded as a dispatched operation.
  await input.authorize?.();
  let result;
  try {
    result = await transport({ method: "POST", url: FF_IMAGE_URL, headers, body,
      timeoutMs: FF_IMAGE_TIMEOUT_MS, maxResponseBytes: RESPONSE_LIMIT });
  } catch (error) {
    throw new FfImageError(error instanceof Error && error.message === "MEDIA_RESPONSE_LIMIT" ? "bad_response" : "network");
  }
  const ids = Object.entries(result.headers).filter(([name]) => name.toLowerCase() === "x-request-id");
  const raw = ids.length === 1 ? ids[0]?.[1] : undefined;
  const requestId = raw && /^[\w.-]{1,160}$/.test(raw) && !raw.toLowerCase().includes(apiKey.toLowerCase()) ? raw : undefined;
  // Older successful transports may use opaque IDs. Only FF UUIDs can be shown on a failure.
  const receipt = requestId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)
    ? requestId : undefined;
  if (result.status !== 200) throw new FfImageError(failureReason(result, receipt), receipt);
  if (!requestId || result.bytes.byteLength > RESPONSE_LIMIT) throw new FfImageError("bad_response", receipt);
  try {
    const payload = answer.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)));
    return { bytes: png(payload.data[0].b64_json, apiKey), mimeType: "image/png", requestId };
  } catch { throw new FfImageError("bad_response", receipt); }
}
