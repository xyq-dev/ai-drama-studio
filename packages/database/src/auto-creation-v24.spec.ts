import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { PostgresAutoCreationStore } from "./auto-creation-store";
import { AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION } from "./migrations";
import { TextChainService } from "./text-chain";

describe("V24/V25 call budget and correction persistence", () => {
  const now = "2026-12-26T08:00:00.000Z";
  const lease = "2026-12-26T08:01:00.000Z";
  const usage = { status: "unknown" as const, inputTokens: null, outputTokens: null, totalTokens: null };
  const run = { id: "run", workspace_id: "ws", project_id: "project", executor_id: "executor", lease_until: lease, state: "running",
    created_at: now, updated_at: now, calls_used: 12, revision_rounds_used: 0 };
  const stageKey = "revise:1:episode:1";
  const patch = { state: "rejected" as const, errorCode: "invalid_output", output: null, outputHash: null, retryCorrection: true,
    dependsOn: { __adsUserRevise: "brief" }, providerRequestId: null, responseModel: null, usage };
  const storeWith = (query: unknown) => {
    const pool = { connect: async () => ({ query, release: () => undefined }) as unknown as PoolClient };
    return new PostgresAutoCreationStore(pool, new TextChainService(pool));
  };

  it("requires the ledger, nullable cap, validated budget and usage checks, and rechecks live drift", async () => {
    const valid = [
      { conname: "auto_creation_run_call_cap_check", convalidated: true, predicate: `
        CASE
          WHEN ((input_json ->> 'promptVersion'::text) = ANY (ARRAY['ads.auto-creation.prompt.v24'::text, 'ads.auto-creation.prompt.v25'::text]))
          THEN (((call_cap IS NULL) OR (call_cap > 0)) AND (input_json @> jsonb_build_object('callBudget', call_cap)))
          ELSE ((call_cap IS NOT NULL) AND ((call_cap >= 1) AND (call_cap <= 60)))
        END` },
      { conname: "auto_creation_run_calls_used_check", convalidated: true, predicate: "((calls_used >= 0) AND ((call_cap IS NULL) OR (calls_used <= call_cap)))" },
    ];
    const query = vi.fn().mockResolvedValue({ rows: valid });
    const store = storeWith(query);
    vi.spyOn(store, "storageReady").mockResolvedValue(true);
    expect(await store.callBudgetStorageReady()).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("NOT a.attnotnull"), [AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION]);
    expect(query.mock.calls[0]?.[0]).toContain("EXISTS (SELECT 1 FROM schema_migration WHERE name = $2)");
    const v24Only = valid[0]!.predicate.replace(
      "ANY (ARRAY['ads.auto-creation.prompt.v24'::text, 'ads.auto-creation.prompt.v25'::text])", "'ads.auto-creation.prompt.v24'::text",
    );
    for (const rows of [[], [{ ...valid[0], predicate: v24Only }, valid[1]], [valid[0]], [valid[0], valid[0]], [...valid, valid[1]],
      [valid[0], { ...valid[1], convalidated: false }], [{ ...valid[0], predicate: "true" }, valid[1]]]) {
      query.mockResolvedValue({ rows });
      expect(await store.callBudgetStorageReady()).toBe(false);
    }
    query.mockRejectedValue(new Error("no storage"));
    expect(await store.callBudgetStorageReady()).toBe(false);
  });

  it.each([
    { cap: null, daily: 13, result: { kind: "reserved" } },
    { cap: 13, daily: 13, result: { kind: "reserved" } },
    { cap: 12, daily: 13, result: { kind: "blocked", code: "AUTO_CREATION_RUN_CAP" } },
    { cap: null, daily: 12, result: { kind: "blocked", code: "AUTO_CREATION_DAILY_CAP" } },
  ])("checks the next call against run cap $cap and workspace limit $daily under the workspace lock", async ({ cap, daily, result }) => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM auto_creation_run WHERE id = $1")) return { rows: [{ ...run, call_cap: cap }] };
      if (sql.includes("to_regclass('auto_creation_call')")) return { rows: [{ auto: true }] };
      if (sql.startsWith("SELECT count(*)::int AS recent")) return { rows: [{ recent: 12 }] };
      return { rows: [], rowCount: 1 };
    });
    const store = storeWith(query);
    expect((await store.getRun("ws", "project", "run"))?.run.callCap).toBe(cap);
    expect(await store.reserveCall({
      id: "call", workspaceId: "ws", runId: "run", stageKey, attemptNo: 2, executorId: "executor", state: "reserved",
      providerKey: "ff-api", model: "offline", usage, requestHash: "hash", createdAt: now, providerRequestId: null,
      responseModel: null, errorCode: null, finishedAt: null,
    }, { sinceIso: now, maxCallsPerDay: daily }, now, lease)).toEqual(result);
    const sql = query.mock.calls.map(([statement]) => statement);
    expect(sql.slice(sql.indexOf("BEGIN") + 1, -1)).toEqual(expect.arrayContaining([
      expect.stringContaining("pg_advisory_xact_lock"), expect.stringContaining("FOR UPDATE"),
    ]));
    if (result.kind === "reserved") expect(sql).toContainEqual(expect.stringContaining("AND attempt_no = $3::integer - 1"));
    expect(sql.filter(q => q.startsWith("INSERT INTO auto_creation_call"))).toHaveLength(result.kind === "reserved" ? 1 : 0);
    expect(sql.filter(q => q.includes("calls_used = calls_used + 1"))).toHaveLength(result.kind === "reserved" ? 1 : 0);
  });

  it.each([
    { stageKey, state: "rejected" as const, retryCorrection: true, expected: "pending" },
    { stageKey: "directions", state: "rejected" as const, retryCorrection: true, expected: "pending" },
    { stageKey, state: "rejected" as const, retryCorrection: false, expected: "rejected" },
    { stageKey, state: "unknown" as const, retryCorrection: true, expected: "unknown" },
  ])("writes $state into the ledger and $expected into $stageKey in one transaction", async ({ stageKey, state, retryCorrection, expected }) => {
    const dependsOn = stageKey === "directions" ? null : patch.dependsOn;
    const errorCode = stageKey === "directions"
      ? "unsourced_number@candidates[0].differentiation:digits+market_statistic+viewing_duration+not_pending"
      : patch.errorCode;
    const query = vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.startsWith("SELECT run_id, stage_key")) return { rows: [{ run_id: run.id, stage_key: stageKey }] };
      if (sql.startsWith("SELECT executor_id")) return { rows: [run] };
      return { rows: [], rowCount: 1 };
    });
    expect(await storeWith(query).finishCall("ws", "call", "executor", { ...patch, state, retryCorrection, dependsOn, errorCode }, now)).toBe(true);
    expect(query.mock.calls[0]?.[0]).toBe("BEGIN");
    expect(query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
    const call = query.mock.calls.find(([s]) => s.startsWith("UPDATE auto_creation_call"));
    expect(call?.[1]?.slice(2, 4)).toEqual([state, errorCode]);
    const stage = query.mock.calls.find(([s]) => s.startsWith("UPDATE auto_creation_stage"));
    expect(stage?.[0]).not.toContain("attempt_no =");
    expect(stage?.[1]).toEqual(["run", stageKey, expected, errorCode, null, null, dependsOn && JSON.stringify(dependsOn), now]);
  });

  it.each([
    { cap: null, resume: "ok", revise: "ok" },
    { cap: 12, resume: "budget_exhausted", revise: "budget_exhausted" },
    { cap: 13, resume: "ok", revise: "budget_exhausted" },
    { cap: 14, resume: "ok", revise: "ok" },
  ])("applies the frozen $cap cap to one resume call and to both revision and review", async ({ cap, resume, revise }) => {
    const stored = { ...run, state: "partial", call_cap: cap };
    const stage = { run_id: run.id, stage_key: stageKey, ordinal: 1, state: "rejected", attempt_no: 1, updated_at: now };
    const store = storeWith(async (sql: string) => {
      if (sql.includes("FROM auto_creation_run WHERE id = $1")) return { rows: [stored] };
      if (sql.includes("FROM auto_creation_stage WHERE run_id = $1")) return { rows: [stage] };
      if (sql.startsWith("UPDATE auto_creation_run SET state = 'running'")) return { rows: [{ ...stored, state: "running" }] };
      return { rows: [], rowCount: 1 };
    });
    const request = { resumeKey: "resume-key", requestHash: "hash", confirmedCallIds: [], maxActiveRuns: 1, providerReady: true };
    expect((await store.prepareResume("ws", "project", "run", { ...request, blocked: false }, now)).kind).toBe(resume);
    stage.state = "completed";
    expect((await store.prepareUserRevise("ws", "project", "run", {
      ...request, findingIds: [], instruction: "调整节奏", stageKeys: [stageKey, "review:2"], round: 1, briefDepends: patch.dependsOn,
    }, now)).kind).toBe(revise);
  });

  it("rolls the call update back if its stage is missing", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT run_id, stage_key")) return { rows: [{ run_id: run.id, stage_key: stageKey }] };
      if (sql.startsWith("SELECT executor_id")) return { rows: [run] };
      return { rows: [], rowCount: sql.startsWith("UPDATE auto_creation_stage") ? 0 : 1 };
    });
    await expect(storeWith(query).finishCall("ws", "call", "executor", patch, now)).rejects.toThrow("stage finish failed");
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  });
});
