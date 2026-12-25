import type { WritingQuotaSettings } from "@ai-drama/contracts";

export interface WritingQuotaOptions {
  writingLimits?: () => Promise<WritingQuotaSettings>;
}

/** Keep legacy numeric fields for older clients. Unlimited is an explicit mode, never a sentinel value. */
type Input = WritingQuotaOptions & { maxCallsPerDay: number };
type Fields = { maxCallsPerDay: number; writingQuotaMode?: WritingQuotaSettings["mode"] };
export function writingQuotaFields(deps: Input, maxActiveRuns: number): Promise<Fields & { maxActiveRuns: number }>;
export function writingQuotaFields(deps: Input): Promise<Fields>;
export async function writingQuotaFields(deps: Input, maxActiveRuns?: number) {
  const policy = await deps.writingLimits?.();
  return {
    maxCallsPerDay: policy?.maxCallsPerDay ?? deps.maxCallsPerDay,
    ...(policy && { writingQuotaMode: policy.mode }),
    ...(maxActiveRuns !== undefined && { maxActiveRuns: policy?.maxActiveRuns ?? maxActiveRuns }),
  };
}
