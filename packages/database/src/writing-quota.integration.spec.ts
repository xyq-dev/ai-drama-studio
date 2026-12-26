import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SERIES_NEVER_SENT_ERROR_CODES, SHORT_SEQUEL_AI_SCHEMA, type AutoCallRecord, type AutoRunRecord } from "@ai-drama/contracts";
import { PostgresAutoCreationStore } from "./auto-creation-store";
import { TextChainService } from "./text-chain";
import { readWritingQuotaUsage, recentWritingCalls } from "./writing-candidate-store";
import { registerWritingQuota } from "./writing-quota";

if (!process.env.DATABASE_URL) throw new Error("An isolated integration DATABASE_URL is required");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const store = new PostgresAutoCreationStore(pool, new TextChainService(pool));
const now = new Date("2026-12-25T08:00:00.000Z");
const sinceIso = "2026-12-24T08:00:00.000Z";
const fixed = { mode: "fixed", maxCallsPerDay: 30, maxActiveRuns: 1 } as const;
const unlimited = { ...fixed, mode: "unlimited" } as const;

beforeAll(async () => {
  // Fixtures are private to this connection. No schema migrations or pre-existing workspace are needed.
  await pool.query(`SET search_path TO pg_temp;
    CREATE TEMP TABLE project (id text, workspace_id text, current_story_revision_id text);
    CREATE TEMP TABLE title_writing_run (id text, workspace_id text, project_id text, state text);
    CREATE TEMP TABLE series_writing_run (LIKE title_writing_run);
    CREATE TEMP TABLE title_writing_call (workspace_id text, created_at timestamptz);
    CREATE TEMP TABLE series_writing_call (LIKE title_writing_call, state text, error_code text);
    CREATE TEMP TABLE writing_candidate_request (LIKE title_writing_run, created_at timestamptz, input_json jsonb);
    CREATE TEMP TABLE vimax_planning_request (LIKE title_writing_run, created_at timestamptz);
    CREATE TEMP TABLE auto_creation_run (LIKE title_writing_run, actor_id text, idempotency_key text, input_hash text, input_json jsonb,
      provider_key text, model text, error_code text, cancel_requested_at timestamptz, executor_id text, lease_until timestamptz,
      call_cap int, calls_used int, revision_rounds_used int, quality text, story_save text, story_revision_id text,
      created_at timestamptz, updated_at timestamptz);
    CREATE TEMP TABLE auto_creation_call (LIKE title_writing_call, id text, run_id text, stage_key text, attempt_no int,
      provider_key text, model text, request_hash text, state text, executor_id text, provider_request_id text, response_model text,
      usage_json jsonb, billing_status text, error_code text, finished_at timestamptz);
    CREATE TEMP TABLE auto_creation_stage (run_id text, workspace_id text, stage_key text, ordinal int, state text, attempt_no int,
      error_code text, output_json jsonb, output_hash text, depends_on_json jsonb, script_save text, script_revision_id text, updated_at timestamptz);
    INSERT INTO title_writing_call VALUES ('usage', '2026-12-24 08:00:00+00'), ('usage','2026-12-24 07:59:59.999+00');
    INSERT INTO title_writing_run VALUES ('t','usage','a','running');
    INSERT INTO series_writing_run VALUES ('s','usage','b','running');
    INSERT INTO auto_creation_run (id, workspace_id, project_id, state) VALUES ('a','usage','c','running');
    INSERT INTO auto_creation_call(workspace_id, created_at)
      SELECT 'usage', '2026-12-24 11:00:00+00'::timestamptz FROM generate_series(1,23);
    INSERT INTO series_writing_call VALUES ('usage','2026-12-24 10:00:00+00','submitted',NULL);
    INSERT INTO vimax_planning_request VALUES ('v','usage','d','reserved','2026-12-24 08:00:00+00');
    INSERT INTO title_writing_call SELECT 'hot','2026-12-25 07:00:00+00'::timestamptz FROM generate_series(1,30);
    INSERT INTO project VALUES ('film','hot',NULL), ('another','hot',NULL);`);
  await pool.query("INSERT INTO writing_candidate_request VALUES ('w','usage','e','submitted','2026-12-24 12:00:00+00',$1)", [{schema: SHORT_SEQUEL_AI_SCHEMA}]);
  await pool.query("INSERT INTO series_writing_call VALUES ('usage','2026-12-24 08:00:00+00','rejected',$1)", [SERIES_NEVER_SENT_ERROR_CODES[0]]);
});
afterAll(() => pool.end());

it("matches the live counter, reports ties separately from the next six-call opening and shares the same active cohort", async () => {
  const usage = await readWritingQuotaUsage(pool, "usage", now, fixed, 6);
  expect(usage).toMatchObject({
    used: 27, activeRuns: 5, asOf: now.toISOString(), nextReleaseAt: "2026-12-25T08:00:00.001Z",
    nextReleaseCount: 2, readyAt: "2026-12-25T10:00:00.001Z",
  });
  expect(Object.fromEntries(usage.breakdown.map(row => [row.kind, row.count]))).toEqual({
    title_writing: 1, writing_candidate: 1, series_writing: 1, auto_creation: 23, vimax_planning: 1,
  });
  const client = await pool.connect();
  try { expect(await recentWritingCalls(client, "usage", sinceIso)).toBe(usage.used); }
  finally { client.release(); }
  expect(await readWritingQuotaUsage(pool, "usage", new Date(usage.readyAt!), fixed, 6)).toMatchObject({used: 24, readyAt: null});
});

it("counts usage while unlimited and never invents a recovery time when the chosen limit is too small", async () => {
  expect(await readWritingQuotaUsage(pool, "usage", now, unlimited, 6)).toMatchObject({ used: 27, readyAt: null });
  expect(await readWritingQuotaUsage(pool, "usage", now, { ...fixed, maxCallsPerDay: 5 }, 6)).toMatchObject({ used: 27, readyAt: null });
  expect(await readWritingQuotaUsage(pool, "usage", now, { ...fixed, maxCallsPerDay: 6 }, 6)).toMatchObject({ readyAt: "2026-12-25T12:00:00.001Z" });
  expect(await readWritingQuotaUsage(pool, "unused", now, fixed, 6)).toMatchObject({ used: 0, activeRuns: 0, readyAt: null, nextReleaseAt: null, nextReleaseCount: 0 });
});

it("reloads caps at admission and each reservation, preserving concurrency, replay and the legacy 12-call task ceiling", async () => {
  let policy: typeof fixed | typeof unlimited = fixed;
  registerWritingQuota(pool, "hot", async () => policy);
  const run = {
    id: "r", workspaceId: "hot", projectId: "film", actorId: "a", idempotencyKey: "key", inputHash: "hash",
    input: { providerKey: "ff-api", model: "offline" }, callCap: 12, createdAt: now.toISOString(),
  } as AutoRunRecord;
  const fallback = { sinceIso, maxCallsPerDay: 500, maxActiveRuns: 10, requiredCalls: 6 };
  const start = (item = run) => store.createRun(item, ["research", "directions"], fallback);
  expect(await start()).toMatchObject({ kind: "blocked", code: "AUTO_CREATION_DAILY_QUOTA_LOW", remainingCalls: 0, requiredCalls: 6 });
  policy = unlimited;
  expect((await start()).kind).toBe("created");
  expect(await start({ ...run, projectId: "another", idempotencyKey: "another" })).toMatchObject({ code: "AUTO_CREATION_ACTIVE_RUN_CAP" });
  policy = fixed;
  expect((await start()).kind).toBe("existing");
  const until = new Date(now.getTime() + 60_000).toISOString();
  await pool.query("UPDATE auto_creation_run SET lease_until = $1, executor_id = 'test' WHERE id = 'r'", [until]);
  const reserve = () => store.reserveCall({
    id: "c", workspaceId: "hot", runId: run.id, stageKey: "research", attemptNo: 1, executorId: "test",
    providerKey: "ff-api", model: "offline", usage: {}, createdAt: now.toISOString(),
  } as AutoCallRecord, fallback, now.toISOString(), until);
  expect(await reserve()).toMatchObject({ code: "AUTO_CREATION_DAILY_CAP" });
  policy = unlimited;
  expect(await reserve()).toEqual({ kind: "reserved" });
  expect(await readWritingQuotaUsage(pool, "hot", now, unlimited, 6)).toMatchObject({ used: 31, activeRuns: 1 });
  await pool.query("UPDATE auto_creation_run SET calls_used = 12 WHERE id = 'r'");
  expect(await reserve()).toMatchObject({ code: "AUTO_CREATION_RUN_CAP" });
});

it("supports a workspace where optional writing tables have not yet been installed", async () => {
  const subset = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    await subset.query("SET search_path TO pg_temp");
    expect(await readWritingQuotaUsage(subset, "one", now, fixed, 6)).toMatchObject({ used: 0, activeRuns: 0, readyAt: null });
    await subset.query("CREATE TEMP TABLE title_writing_call (workspace_id text, created_at timestamptz)");
    await subset.query("INSERT INTO title_writing_call VALUES ('one', $1)", [now]);
    expect(await readWritingQuotaUsage(subset, "one", now, { ...fixed, maxCallsPerDay: 6 }, 6))
      .toMatchObject({ used: 1, readyAt: "2026-12-26T08:00:00.001Z", nextReleaseCount: 1 });
  } finally {
    await subset.end();
  }
});

it.each([
  { projectId: "v24", stageKey: "revise:1:episode:1", errorCode: "invalid_output" },
  { projectId: "v25", stageKey: "directions",
    errorCode: "unsourced_number@candidates[0].differentiation:digits+market_statistic+viewing_duration+not_pending" },
])("counts the thirteenth $projectId call and keeps the rejected $stageKey attempt under quota", async ({ projectId, stageKey, errorCode }) => {
  const workspaceId = `corrective-${projectId}`;
  const runId = `corrective-run-${projectId}`;
  const at = now.toISOString();
  const until = new Date(now.getTime() + 60_000).toISOString();
  const limits = { sinceIso, maxCallsPerDay: 500, maxActiveRuns: 10, requiredCalls: 6 };
  let policy = { ...fixed, maxCallsPerDay: 1 };
  registerWritingQuota(pool, workspaceId, () => policy);
  await pool.query("INSERT INTO project VALUES ($1,$2,NULL)", [projectId, workspaceId]);
  const run = {
    id: runId, workspaceId, projectId, actorId: "author", idempotencyKey: "start", inputHash: "hash",
    input: { promptVersion: `ads.auto-creation.prompt.${projectId}`, callBudget: null, providerKey: "ff-api", model: "offline" },
    callCap: null, createdAt: at,
  } as AutoRunRecord;
  expect(await store.createRun(run, [stageKey], limits)).toMatchObject({ kind: "blocked", code: "AUTO_CREATION_DAILY_QUOTA_LOW" });
  policy = fixed;
  expect(await store.createRun(run, [stageKey], limits)).toMatchObject({ kind: "created", bundle: { run: { callCap: null } } });
  await pool.query("UPDATE auto_creation_run SET calls_used=11, lease_until=$1, executor_id='test' WHERE id=$2", [until, runId]);
  const usage = { status: "unknown" as const, inputTokens: null, outputTokens: null, totalTokens: null };
  const reserve = (attemptNo: number) => store.reserveCall({
    id: `${runId}-attempt-${attemptNo}`, workspaceId, runId, stageKey, attemptNo, executorId: "test", providerKey: "ff-api", model: "offline",
    state: "reserved", usage, createdAt: at, requestHash: "hash", providerRequestId: null, responseModel: null, finishedAt: null, errorCode: null,
  }, limits, at, until);
  expect(await reserve(1)).toEqual({ kind: "reserved" });
  expect(await store.markCallSubmitted(workspaceId, `${runId}-attempt-1`, "test", at, until)).toBe("submitted");
  const dependsOn = stageKey === "directions" ? null : { __adsUserRevise: "brief" };
  expect(await store.finishCall(workspaceId, `${runId}-attempt-1`, "test", {
    state: "rejected", retryCorrection: true, errorCode, output: null, outputHash: null,
    dependsOn, providerRequestId: null, responseModel: null, usage,
  }, at)).toBe(true);
  expect(await store.getRun(workspaceId, projectId, runId)).toMatchObject({
    run: { callsUsed: 12, callCap: null },
    stages: [{ state: "pending", errorCode, attemptNo: 1, dependsOn }],
    calls: [{ state: "rejected", errorCode, attemptNo: 1 }],
  });
  policy = { ...fixed, maxCallsPerDay: 1 };
  expect(await reserve(2)).toMatchObject({ code: "AUTO_CREATION_DAILY_CAP" });
  policy = fixed;
  expect(await reserve(1)).toEqual({ kind: "lost" });
  expect(await reserve(3)).toEqual({ kind: "lost" });
  expect(await reserve(2)).toEqual({ kind: "reserved" });
  expect(await reserve(2)).toEqual({ kind: "lost" });
  expect(await store.getRun(workspaceId, projectId, runId)).toMatchObject({
    run: { callsUsed: 13, callCap: null },
    stages: [{ state: "reserved", attemptNo: 2 }],
    calls: [{ state: "rejected", attemptNo: 1 }, { state: "reserved", attemptNo: 2 }],
  });
});
