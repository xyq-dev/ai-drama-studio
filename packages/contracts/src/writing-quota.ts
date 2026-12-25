import { z } from "zod";

// A fixed limit is remembered even when the rolling call count is not enforced.
// Unlimited never implicitly disables concurrency, per-run budgets or membership.
export const writingQuotaSettingsSchema = z.object({
  mode: z.enum(["fixed", "unlimited"]),
  maxCallsPerDay: z.number().int().min(1).max(500),
  maxActiveRuns: z.number().int().min(1).max(10),
  warningPercent: z.union([z.literal(70), z.literal(80), z.literal(90), z.literal(95)]).nullable(),
}).strict();
const count = z.number().int().nonnegative();
const instant = z.string().datetime();
export const writingQuotaUpdateSchema = writingQuotaSettingsSchema.extend({ expectedRevision: count }).strict();
export const writingQuotaChangeSchema = z.object({
  revision: count.positive(), at: instant, actor: z.string().min(1).max(256),
  before: writingQuotaSettingsSchema, after: writingQuotaSettingsSchema,
}).strict();
export const writingQuotaUsageSchema = z.object({
  asOf: instant, used: count, activeRuns: count,
  nextReleaseAt: instant.nullable(), nextReleaseCount: count, readyAt: instant.nullable(),
  breakdown: z.array(z.object({ kind: z.string(), count }).strict()),
}).strict();
export const writingQuotaViewSchema = z.object({
  revision: count, settings: writingQuotaSettingsSchema, usage: writingQuotaUsageSchema,
  history: z.array(writingQuotaChangeSchema).max(30),
  writer: z.object({ provider: z.string(), model: z.string() }).strict().nullable(),
}).strict();
export const writingAvailabilitySchema = z.object({
  mode: writingQuotaSettingsSchema.shape.mode, remainingCalls: count.nullable(),
  activeRuns: count, requiredCalls: count.positive(), readyAt: instant.nullable(),
}).strict().refine(value => (value.mode === "unlimited") === (value.remainingCalls === null));
export type WritingQuotaSettings = z.infer<typeof writingQuotaSettingsSchema>;
export type WritingQuotaUpdate = z.infer<typeof writingQuotaUpdateSchema>;
export type WritingQuotaView = z.infer<typeof writingQuotaViewSchema>;
export type WritingAvailability = z.infer<typeof writingAvailabilitySchema>;
