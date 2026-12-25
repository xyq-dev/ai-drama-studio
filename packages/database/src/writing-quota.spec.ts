import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { readWritingQuotaUsage } from "./writing-candidate-store";
import { registerWritingQuota, writingQuotaFor } from "./writing-quota";

const limits = { sinceIso: "2026-12-23T08:00:00.000Z", maxCallsPerDay: 30 };
const fixed = { mode: "fixed", maxCallsPerDay: 28, maxActiveRuns: 2 } as const;

function fixture() {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("to_regclass('title_writing_call')")) return { rows: [{ auto: true }] };
    if (sql.includes("count(*)::int AS recent")) return { rows: [{ recent: 27 }] };
    return { rows: [] };
  });
  const release = vi.fn();
  const client = { query, release } as unknown as PoolClient;
  return { pool: { connect: async () => client }, client, query, release };
}

describe("managed writing quotas", () => {
  it("applies the policy only to its own pool and workspace, keeping legacy settings elsewhere", async () => {
    const one = fixture();
    const two = fixture();
    registerWritingQuota(one.pool, "w", () => fixed);
    const managed = await writingQuotaFor(one.pool, one.client, "w");
    expect(managed.maxActiveRuns(1)).toBe(2);
    expect(await managed.remaining(limits)).toBe(1);
    for (const fallback of [await writingQuotaFor(one.pool, one.client, "other"), await writingQuotaFor(two.pool, two.client, "w")]) {
      expect(fallback.maxActiveRuns(1)).toBe(1);
      expect(await fallback.remaining(limits)).toBe(3);
    }
  });

  it("reads once per decision, skips the rolling check only in unlimited mode and counts prior use after switching back", async () => {
    const { pool, client, query } = fixture();
    const reader = vi.fn(async () => ({ ...fixed, mode: "unlimited" as const }));
    registerWritingQuota(pool, "w", reader);
    const quota = await writingQuotaFor(pool, client, "w");
    expect(quota.maxActiveRuns(1)).toBe(2);
    expect(await quota.remaining(limits)).toBeNull();
    expect(query).not.toHaveBeenCalled();
    expect(reader).toHaveBeenCalledOnce();
    registerWritingQuota(pool, "w", () => ({ ...fixed, maxCallsPerDay: 1 }));
    expect(await (await writingQuotaFor(pool, client, "w")).remaining(limits)).toBe(0);
  });

  it("aborts on unreadable or invalid managed policy instead of falling back", async () => {
    const { pool, client, query } = fixture();
    registerWritingQuota(pool, "w", async () => { throw new Error("read failed"); });
    await expect(writingQuotaFor(pool, client, "w")).rejects.toThrow("read failed");
    registerWritingQuota(pool, "w", () => ({ ...fixed, maxActiveRuns: 0 }));
    await expect(writingQuotaFor(pool, client, "w")).rejects.toThrow("Invalid writing quota policy");
    expect(query).not.toHaveBeenCalled();
  });

  it("does not convert a failed read into zero usage or leave a transaction open", async () => {
    const { pool, query, release } = fixture();
    query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error("offline"));
    await expect(readWritingQuotaUsage(pool, "w", new Date(), fixed, 6)).rejects.toThrow("offline");
    expect(query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledOnce();
  });
});
