import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { FF_API_BASE_URL, ffApiKeySchema, ffApiModelIdSchema } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { assertComfyUiSourceImage, COMFYUI_IMAGE_MAX_BYTES, fetchRealMediaHttp, type RealMediaHttpTransport } from "@ai-drama/providers";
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

function unknown(): never {
  throw new PersistenceError("FRAME_PROVIDER_UNKNOWN", "FF API 生图结果尚未核实，请先核对调用记录，勿重复提交。");
}

// Check the bounded wire format before handing the file to the frame decoder.
function png(encoded: string, secret: string): Buffer {
  const image = Buffer.from(encoded, "base64");
  if (image.length > COMFYUI_IMAGE_MAX_BYTES || image.toString("base64") !== encoded
    || encoded.includes(secret) || image.includes(secret)) unknown();
  const { width, height } = assertComfyUiSourceImage(image, "image/png");
  if (width !== 1024 || height !== 1536) unknown();
  for (let offset = 8; offset < image.length;) {
    const end = offset + 8 + image.readUInt32BE(offset);
    if (crc32(image.subarray(offset + 4, end)) !== image.readUInt32BE(end)) unknown();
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
  } catch { return unknown(); }
  if ([400, 401, 402, 403, 404, 413, 422, 429].includes(result.status)) {
    throw new PersistenceError("FRAME_PROVIDER_REJECTED", "FF API 拒绝生图请求，请核对输入、模型权限和余额。");
  }
  // A duplicate (409) cannot replay the original image. Never submit a replacement request.
  if (result.status !== 200 || result.bytes.byteLength > RESPONSE_LIMIT) return unknown();
  try {
    const requestId = Object.entries(result.headers).find(([name]) => name.toLowerCase() === "x-request-id")?.[1];
    if (!requestId || !/^[\w.-]{1,160}$/.test(requestId) || requestId.includes(apiKey)) return unknown();
    const payload = answer.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)));
    return { bytes: png(payload.data[0].b64_json, apiKey), mimeType: "image/png", requestId };
  } catch { return unknown(); }
}
