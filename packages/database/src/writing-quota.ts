import { SERIES_NEVER_SENT_ERROR_CODES, writingQuotaSettingsSchema, type WritingQuotaSettings } from "@ai-drama/contracts";
import type { PoolClient } from "pg";
import type { DatabasePool } from "./job-service";

type WritingPolicy = Pick<WritingQuotaSettings, "mode" | "maxCallsPerDay" | "maxActiveRuns">;
const policySchema = writingQuotaSettingsSchema.pick({ mode: true, maxCallsPerDay: true, maxActiveRuns: true }).strip();
type PolicyReader = () => WritingPolicy | Promise<WritingPolicy>;
const readers = new WeakMap<DatabasePool, Map<string, PolicyReader>>();

/** A pool may serve multiple workspaces. Only an explicitly registered workspace uses the managed policy. */
export function registerWritingQuota(pool: DatabasePool, workspaceId: string, read: PolicyReader): void {
  const byWorkspace = readers.get(pool) ?? new Map<string, PolicyReader>();
  byWorkspace.set(workspaceId, read);
  readers.set(pool, byWorkspace);
}

/** Resolve once under the existing workspace lock, after idempotency checks. A read error must abort the transaction. */
export async function writingQuotaFor(pool: DatabasePool, client: PoolClient, workspaceId: string) {
  const read = readers.get(pool)?.get(workspaceId);
  const parsed = read ? policySchema.safeParse(await read()) : null;
  if (parsed && !parsed.success) throw new Error("Invalid writing quota policy");
  const settings = parsed?.data;
  return {
    maxActiveRuns: (fallback: number) => settings?.maxActiveRuns ?? fallback,
    async remaining(limits: { sinceIso: string; maxCallsPerDay: number }): Promise<number | null> {
      if (settings?.mode === "unlimited") return null;
      const used = await recentWritingCalls(client, workspaceId, limits.sinceIso);
      return Math.max(0, (settings?.maxCallsPerDay ?? limits.maxCallsPerDay) - used);
    },
  };
}

// Only these static fragments enter SQL. A series send given back before dispatch does not count.
// Every planning reservation, including canceled/unsent ones, occupies quota. This is not a billing ledger.
const sources = [
  { key: "title", kind: "title_writing", table: "title_writing_call" },
  { key: "candidate", kind: "writing_candidate", table: "writing_candidate_request" },
  { key: "auto", kind: "auto_creation", table: "auto_creation_call" },
  { key: "series", kind: "series_writing", table: "series_writing_call" },
  { key: "vimax", kind: "vimax_planning", table: "vimax_planning_request" },
] as const;

async function presentSources(client: PoolClient) {
  const result = await client.query(`SELECT ${sources.map(s => `to_regclass('${s.table}') IS NOT NULL AS ${s.key}`).join(", ")}`);
  return sources.filter(s => result.rows[0]?.[s.key] === true);
}

function fromCalls(source: (typeof sources)[number]) {
  const sent = source.key === "series" ? " AND NOT (state = 'rejected' AND error_code = ANY($3::text[]))" : "";
  return `FROM ${source.table} WHERE workspace_id = $1 AND created_at >= $2${sent}`;
}

function windowArgs(workspaceId: string, sinceIso: string, series: boolean) {
  return series ? [workspaceId, sinceIso, [...SERIES_NEVER_SENT_ERROR_CODES]] : [workspaceId, sinceIso];
}

/** Count and reserve under the workspace call lock; unmigrated optional tables count zero. */
export async function recentWritingCalls(client: PoolClient, workspaceId: string, sinceIso: string): Promise<number> {
  let total = 0;
  for (const source of await presentSources(client)) {
    const result = await client.query(`SELECT count(*)::int AS recent ${fromCalls(source)}`,
      windowArgs(workspaceId, sinceIso, source.key === "series"));
    total += Number(result.rows[0].recent);
  }
  return total;
}

const DAY = 86_400_000;
function releaseAt(createdMs: string | null): string | null {
  // The existing lower bound is inclusive, so a call stops counting on the next millisecond.
  return createdMs === null ? null : new Date(Number(createdMs) + DAY + 1).toISOString();
}

/** Return aggregates only, even in unlimited mode. The client never receives call IDs or a growing timestamp array. */
export async function writingWindow(client: PoolClient, workspaceId: string, now: Date,
  settings: Pick<WritingPolicy, "mode" | "maxCallsPerDay">, requiredCalls: number) {
  const present = await presentSources(client);
  const breakdown = sources.map(({ kind }) => ({ kind, count: 0 }));
  if (!present.length) return { used: 0, nextReleaseAt: null, nextReleaseCount: 0, readyAt: null, breakdown };
  const args: unknown[] = windowArgs(workspaceId, new Date(now.getTime() - DAY).toISOString(), present.some(s => s.key === "series"));
  // For a six-call start with a cap of 30, the 25th newest call must expire. This also works after lowering the cap.
  const canRecover = settings.mode === "fixed" && requiredCalls <= settings.maxCallsPerDay;
  if (canRecover) args.push(settings.maxCallsPerDay - requiredCalls);
  const ready = canRecover
    ? `(SELECT ms FROM calls ORDER BY ms DESC OFFSET $${args.length} LIMIT 1)`
    : "NULL";
  const calls = present.map(s => `SELECT '${s.kind}' AS kind, floor(extract(epoch FROM created_at) * 1000)::bigint AS ms ${fromCalls(s)}`);
  const result = await client.query(
    `WITH calls AS (${calls.join(" UNION ALL ")}),
          first_release AS (SELECT ms, count(*) AS releases FROM calls GROUP BY ms ORDER BY ms LIMIT 1)
     SELECT kind, count(*) AS used, (SELECT ms FROM first_release) AS oldest,
            (SELECT releases FROM first_release) AS releases, ${ready} AS ready
       FROM calls GROUP BY kind`, args);
  for (const item of breakdown) item.count = Number(result.rows.find(row => row.kind === item.kind)?.used ?? 0);
  const first = result.rows[0];
  return {
    used: breakdown.reduce((sum, item) => sum + item.count, 0),
    nextReleaseAt: releaseAt(first?.oldest ?? null),
    nextReleaseCount: Number(first?.releases ?? 0),
    readyAt: releaseAt(first?.ready ?? null),
    breakdown,
  };
}
