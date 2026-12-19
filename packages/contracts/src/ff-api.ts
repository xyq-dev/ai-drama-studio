import { z } from "zod";
import { realMediaAmountSchema } from "./real-media";

/** Both the directory and inference use this origin. No admin request accepts a URL override. */
export const FF_API_BASE_URL = "https://api.playhubs.cn/v1";
export const FF_API_WRITING_PROVIDER_KEY = "ff-api";
export const FF_API_IMAGE_CHANNEL = "ff-api-image";
export const FF_API_AUTH_ERROR = "无法读取模型列表，请检查密钥及权限。";
/** Only for directory display. Paid operations require a new quote. */
export const FF_API_CATALOG_TTL_MS = 60_000;
export type FfImageChannel = typeof FF_API_IMAGE_CHANNEL | typeof FF_API_WRITING_PROVIDER_KEY;

/** A shared credential is selected explicitly. The dedicated image key never enables chat. */
export function isFfImageChannel(channel: unknown): channel is FfImageChannel {
  return channel === FF_API_IMAGE_CHANNEL || channel === FF_API_WRITING_PROVIDER_KEY;
}

const priceVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** FF API returns customer prices as decimal strings. Token rates already include time discounts. */
export const ffApiPricingSchema = z.discriminatedUnion("unit", [
  z.object({
    unit: z.literal("image"), currency: z.literal("CNY"), version: priceVersion,
    unit_price: realMediaAmountSchema.refine((value) => /[1-9]/.test(value)),
  }),
  z.object({
    unit: z.literal("million_tokens"), currency: z.literal("CNY"), version: priceVersion,
    rates: z.object({
      input: realMediaAmountSchema, output: realMediaAmountSchema,
      cache_read: realMediaAmountSchema, cache_write: realMediaAmountSchema,
    }),
    time_policy: z.literal("beijing_half_v1").optional(),
    time_band: z.enum(["peak", "off_peak", "calendar_missing"]).optional(),
  }).refine((p) => Boolean(p.time_policy) === Boolean(p.time_band)),
]);
export type FfApiPricing = z.infer<typeof ffApiPricingSchema>;

export interface FfApiModelOption {
  id: string;
  label: string;
  capability?: "image";
  /** Quoted price for one 1024 × 1536 PNG. Absent when the model has no usable quote. */
  imagePriceCny?: string;
  pricing?: FfApiPricing;
  syncedAt?: string;
}

export const FF_API_WRITING_ADAPTER = "ff-api.chat-completions.v1";

/** Only IDs the writing snapshots and usage records can store unchanged are offered. */
export const ffApiModelIdSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/u);
export const ffApiKeySchema = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/u);

const ffApiRevisionSchema = z.object({
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();

export const ffApiSyncSchema = ffApiRevisionSchema.extend({ ifStale: z.literal(true).optional() });
export const ffApiCheckSchema = ffApiRevisionSchema.extend({ secretAction: z.literal("replace"), apiKey: ffApiKeySchema });
export type FfApiCheck = z.infer<typeof ffApiCheckSchema>;

export const ffApiConnectionSaveSchema = z.discriminatedUnion("secretAction", [
  ffApiCheckSchema.extend({ requireCheck: z.literal(true).optional() }),
  ffApiRevisionSchema.extend({ secretAction: z.literal("clear") }),
]);

export type FfApiSync = z.infer<typeof ffApiSyncSchema>;
export type FfApiConnectionSave = z.infer<typeof ffApiConnectionSaveSchema>;

/** Receipt for the last model-list request with the saved credential. */
export interface FfApiConnectionView {
  baseUrl: string;
  revision: number;
  keyConfigured: boolean;
  models: FfApiModelOption[];
  status: "not_synced" | "listed" | "failed" | "unknown";
  message: string | null;
  syncedAt: string | null;
}
