import { z } from "zod";

/** Both the directory and inference use this origin. No admin request accepts a URL override. */
export const FF_API_BASE_URL = "https://api.playhubs.cn/v1";
export const FF_API_WRITING_PROVIDER_KEY = "ff-api";
export const FF_API_WRITING_ADAPTER = "ff-api.chat-completions.v1";

/** Only IDs the writing snapshots and usage records can store unchanged are offered. */
export const ffApiModelIdSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/u);
export const ffApiKeySchema = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/u);

export const ffApiSyncSchema = z.object({
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();

export const ffApiConnectionSaveSchema = z.discriminatedUnion("secretAction", [
  ffApiSyncSchema.extend({ secretAction: z.literal("replace"), apiKey: ffApiKeySchema }),
  ffApiSyncSchema.extend({ secretAction: z.literal("clear") }),
]);

export type FfApiSync = z.infer<typeof ffApiSyncSchema>;
export type FfApiConnectionSave = z.infer<typeof ffApiConnectionSaveSchema>;

/** Receipt for the last explicit model-list request with the saved credential. */
export interface FfApiConnectionView {
  baseUrl: string;
  revision: number;
  keyConfigured: boolean;
  models: Array<{ id: string; label: string }>;
  status: "not_synced" | "listed" | "failed" | "unknown";
  message: string | null;
  syncedAt: string | null;
}
