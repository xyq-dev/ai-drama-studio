import {
  AUTO_CREATION_PROMPT_V23, AUTO_CREATION_PROMPT_V24, autoCreationHardCap, autoCreationNormalCalls, autoCreationWorstCalls, writingAvailabilitySchema, type AutoCreationOptionsView,
} from "@ai-drama/contracts";
import { TitleWritingError } from "./title-writing-client";

/** A gateway 429 is ambiguous. Only the writing service can reject admission definitively. */
export function refusedWritingStart(error: unknown) {
  return error instanceof TitleWritingError && error.status === 429
    && (error.code === "AUTO_CREATION_DAILY_QUOTA_LOW" || error.code === "AUTO_CREATION_ACTIVE_RUN_CAP");
}

function beijingTime(iso: string) {
  // Round up to avoid advertising a minute when a counted call hasn't expired yet.
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric", day: "numeric", timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(Math.ceil(Date.parse(iso) / 60000) * 60000);
}

// Older servers do not advertise unlimited budgets and must keep their own ceiling.
export function writingTaskCap(episodes: number, rounds: number, unlimitedCalls?: boolean) {
  return unlimitedCalls === true ? null : autoCreationHardCap(episodes, rounds, AUTO_CREATION_PROMPT_V23);
}

export function writingFullCalls(episodes: number, rounds: number, unlimitedCalls?: boolean, directionRetry?: boolean) {
  return autoCreationWorstCalls(episodes, rounds, unlimitedCalls !== true ? AUTO_CREATION_PROMPT_V23
    : directionRetry === true ? undefined : AUTO_CREATION_PROMPT_V24);
}

export function writingQuotaNotice(options: AutoCreationOptionsView, episodes: number, rounds: number) {
  if (options.writingAvailability === undefined) return null; // Older server
  const parsed = writingAvailabilitySchema.safeParse(options.writingAvailability);
  if (!parsed.success || !Number.isSafeInteger(options.maxActiveRuns) || options.maxActiveRuns < 1 ||
    !Number.isSafeInteger(options.maxCallsPerDay) || options.maxCallsPerDay < 1) {
    return { blocked: true, text: "暂时无法核实编剧额度，请重新检查。" };
  }
  const { activeRuns, remainingCalls, readyAt, requiredCalls } = parsed.data;
  const need = autoCreationNormalCalls(episodes);
  if (remainingCalls !== null && remainingCalls < need) {
    const retry = options.maxCallsPerDay < need ? "请联系管理员调整上限。"
      : readyAt && requiredCalls === need ? `预计 ${beijingTime(readyAt)}（北京时间）可重试。` : "请等待额度恢复或联系管理员。";
    return { blocked: true, text: `最近 24 小时剩余 ${remainingCalls} 次，启动至少需要 ${need} 次，还差 ${need - remainingCalls} 次。${retry}` };
  }
  if (activeRuns >= options.maxActiveRuns) {
    return { blocked: true, text: `已有 ${activeRuns} 个编剧任务在运行，并发上限为 ${options.maxActiveRuns} 个。请等待任务结束后再试。` };
  }
  const allowed = Math.min(rounds, options.revisionRounds.max);
  const full = writingFullCalls(episodes, allowed, options.unlimitedCalls, options.directionRetry);
  const cap = writingTaskCap(episodes, allowed, options.unlimitedCalls);
  if (remainingCalls !== null && remainingCalls < Math.min(full, cap ?? full)) {
    if (cap !== null && full > cap) {
      return { blocked: false, text: `剩余 ${remainingCalls} 次，可以启动。多集任务最多调用 ${cap} 次，剩余预算不足以完成整轮修改和复审时停止。` };
    }
    return { blocked: false, text: `剩余 ${remainingCalls} 次，可以启动。完成全部修订和复审预计需要 ${full} 次，额度不足时会暂停。` };
  }
  return { blocked: false, text: remainingCalls === null
    ? cap === null ? "工作区不限调用次数。" : "工作区不限调用次数，单次任务仍受调用上限约束。"
    : `最近 24 小时剩余 ${remainingCalls} 次，启动至少需要 ${need} 次。` };
}
