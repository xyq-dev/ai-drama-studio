import { FF_API_BASE_URL, ffApiKeySchema, imageReceiptViewSchema, type ImageReceiptView } from "@ai-drama/contracts";
import { z } from "zod";
import { imageFailureHint, imageIdempotencyKey } from "../studio/ff-image-transport";
import type { StoredUsage } from "./feature-usage-store";

const endpoint = FF_API_BASE_URL + "/images/receipt";
const maxBytes = 8192;
const fields = imageReceiptViewSchema.shape;
const receipt = z.object({
  request_id: fields.requestId,
  model: fields.model,
  status: fields.status,
  billing_status: fields.billingStatus,
  charged_cny: fields.chargedCny,
  error_code: z.string().regex(/^[a-z0-9_]{1,64}$/u).optional(),
}).strict();

async function readReceipt(response: Response) {
  const length = response.headers.get("content-length");
  if (response.status !== 200 || response.redirected || (response.url && response.url !== endpoint)
    || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    || (length !== null && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) || !response.body) {
    await response.body?.cancel();
    throw new Error("Invalid receipt response");
  }
  const reader = response.body.getReader();
  const buffer = Buffer.alloc(maxBytes);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      await reader.cancel();
      throw new Error("Oversized receipt response");
    }
    buffer.set(value, size);
    size += value.byteLength;
  }
  const json = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  return receipt.parse(JSON.parse(json));
}

/** Query an existing probe using the exact POST identity. Never fetch or replay an image. */
export async function readImageReceipt(row: StoredUsage, apiKey: string, fetchImpl: typeof fetch): Promise<ImageReceiptView> {
  if (!ffApiKeySchema.safeParse(apiKey).success || !row.taskId.startsWith("probe_")
    || !z.uuidv4().safeParse(row.taskId.slice(6)).success
    || (row.vendorRequestId !== row.taskId && !fields.requestId.safeParse(row.vendorRequestId).success)) {
    throw new Error("Invalid receipt reference");
  }
  const result = await readReceipt(await fetchImpl(endpoint, {
    method: "GET", cache: "no-store", redirect: "error", credentials: "omit",
    signal: AbortSignal.timeout(8_000),
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + apiKey,
      "Idempotency-Key": imageIdempotencyKey(row.taskId),
    },
  }));
  if (result.model !== row.model || (row.vendorRequestId !== row.taskId && result.request_id.toLowerCase() !== row.vendorRequestId.toLowerCase())
    || (result.error_code && result.status !== "failed")) {
    throw new Error("Mismatched receipt");
  }
  const failureHint = result.error_code && imageFailureHint(result.error_code);
  const view = imageReceiptViewSchema.parse({
    requestId: result.request_id, model: result.model, status: result.status, billingStatus: result.billing_status,
    ...(result.charged_cny !== undefined && { chargedCny: result.charged_cny }),
    ...(failureHint && { failureHint }),
  });
  if (JSON.stringify(view).toLowerCase().includes(apiKey.toLowerCase())) throw new Error("Invalid receipt content");
  return view;
}
