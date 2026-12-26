/**
 * Isolated acceptance of the provider migration (20261016000100_writing_provider_anthropic). It runs only against a new,
 * empty, disposable database that a person named on purpose (title-writing-acceptance-guard.ts) and is never part of
 * `test` or `integration`.
 *
 * WRITING_PROVIDER_ACCEPTANCE_SCENARIO selects the starting schema:
 * - "base" (default): the seven base migrations a business database has today, without the script breakdown.
 * - "breakdown": the same plus the script breakdown migration.
 * Historical qwen, deepseek and openai runs and calls are written first. The guarded single-migration command then
 * applies the provider migration alone; nothing else is applied, history is unchanged, and the breakdown stays as it was.
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BAILIAN_AI_SDK_ADAPTER, FF_API_WRITING_ADAPTER, type TitleCallRecord, type TitleRunRecord, type TitleWritingStoredProviderKey } from "@ai-drama/contracts";
import {
  AUTO_CREATION_MIGRATION, AUTO_CREATION_FF_API_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION, BASE_MIGRATIONS, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, WRITING_CANDIDATE_MIGRATION, WRITING_PROVIDER_MIGRATION, runMigrations,
  SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, GUARDED_SINGLE_MIGRATIONS, type MigrationResult,
} from "./migrations";
import { PostgresAutoCreationStore } from "./auto-creation-store";
import { TextChainService } from "./text-chain";
import { checkTitleWritingAcceptanceEnv, verifyTitleWritingAcceptanceDatabase } from "./title-writing-acceptance-guard";
import { PostgresTitleWritingStore, SCRIPT_BREAKDOWN_MIGRATION } from "./title-writing-store";

const decision = checkTitleWritingAcceptanceEnv(process.env);
if (!decision.ok) throw new Error(`Writing provider acceptance refused: ${decision.reason}`);
const scenario = process.env.WRITING_PROVIDER_ACCEPTANCE_SCENARIO === "breakdown" ? "breakdown" : "base";

const pool = new Pool({ connectionString: decision.url, max: 4, application_name: "provider-migration-acceptance" });
const store = new PostgresTitleWritingStore(pool, new TextChainService(pool));
const only = { name: WRITING_PROVIDER_MIGRATION, requires: BASE_MIGRATIONS };
/** Identities, counts and outcomes only: never the connection URL, a password, a token or a key. */
const evidence: Record<string, unknown> = { scenario };

const now = () => new Date().toISOString();
async function one(sql: string, values: unknown[]): Promise<string> {
  return (await pool.query<{ id: string }>(sql, values)).rows[0]!.id;
}
async function ledgerNames(): Promise<string[]> {
  return (await pool.query<{ name: string }>("SELECT name FROM schema_migration ORDER BY name")).rows.map((row) => row.name);
}
async function providerChecks(): Promise<string[]> {
  return (await pool.query<{ def: string }>(
    `SELECT conrelid::regclass::text || ': ' || pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid IN ('title_writing_run'::regclass, 'title_writing_call'::regclass) AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%provider_key%' ORDER BY 1`)).rows.map((row) => row.def);
}
async function count(sql: string): Promise<number> {
  return Number((await pool.query<{ n: number }>(sql)).rows[0]!.n);
}
/** Every stored run and call, in a fixed order, as stored. Equal snapshots mean nothing was rewritten or relabelled. */
async function history(): Promise<string> {
  const runs = await pool.query("SELECT id, provider_key, model, input_hash, input_json, state, error_code, calls_used FROM title_writing_run ORDER BY id");
  const calls = await pool.query("SELECT id, run_id, provider_key, model, request_hash, state, provider_request_id, usage_json, billing_status, error_code FROM title_writing_call ORDER BY id");
  return JSON.stringify({ runs: runs.rows, calls: calls.rows });
}

function titleRun(workspaceId: string, projectId: string, providerKey: TitleWritingStoredProviderKey | "ff-api" | "bailian", model: string): TitleRunRecord {
  const at = now();
  return {
    id: randomUUID(), workspaceId, projectId, actorId: "server-owner", idempotencyKey: randomUUID(), inputHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
    input: { schema: "ads.title-writing.input.v1", promptVersion: "ads.title-writing.prompt.v1", title: "剧名",
      settings: { episodeCount: 3, episodeSeconds: 90, style: "" }, providerKey, model },
    state: "running", errorCode: null, cancelRequestedAt: null, executorId: null, leaseUntil: null, callCap: 8, callsUsed: 0,
    storySave: "pending", storyRevisionId: null, createdAt: at, updatedAt: at,
  } as TitleRunRecord;
}

/** A run of the given provider with one call that was sent and whose outcome stayed unknown (cost unknown). */
async function historicalRun(workspaceId: string, providerKey: TitleWritingStoredProviderKey, model: string) {
  const projectId = await one("INSERT INTO project (workspace_id, title) VALUES ($1, $2) RETURNING id", [workspaceId, `历史 ${providerKey}`]);
  const run = titleRun(workspaceId, projectId, providerKey, model);
  expect((await store.createRun(run, { maxActiveRuns: 10 })).kind).toBe("created");
  const lease = new Date(Date.now() + 60_000).toISOString();
  expect(await store.claimRun(workspaceId, run.id, "historical-executor", now(), lease)).toBe(true);
  const call: TitleCallRecord = { id: randomUUID(), runId: run.id, workspaceId, stepKey: "concept", attemptNo: 1, providerKey, model,
    requestHash: "cd".repeat(32), state: "reserved", executorId: "historical-executor", providerRequestId: null, responseModel: null,
    usage: { status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null }, errorCode: null, createdAt: now(), finishedAt: null };
  expect((await store.reserveCall(call, { sinceIso: "2000-01-01T00:00:00Z", maxCallsPerDay: 100 }, now(), lease)).kind).toBe("reserved");
  expect(await store.markCallSubmitted(workspaceId, call.id, "historical-executor", now(), lease)).toBe("submitted");
  expect(await store.finishCall(workspaceId, call.id, "historical-executor", { state: "unknown", errorCode: "timeout", output: null, outputHash: null,
    providerRequestId: `req-${providerKey}`, responseModel: null, usage: call.usage }, now())).toBe(true);
  expect(await store.finishRun(workspaceId, run.id, "historical-executor", "needs_attention", "timeout", now())).toBe(true);
  return run;
}

let workspaceId: string;
let historyBefore: string;
let applied: MigrationResult;

beforeAll(async () => {
  const verified = await verifyTitleWritingAcceptanceDatabase(pool, decision.databaseName);
  if (!verified.ok) {
    await pool.end();
    throw new Error(`Writing provider acceptance refused: ${verified.reason}`);
  }
  const base = await runMigrations(pool, undefined, { before: SCRIPT_BREAKDOWN_MIGRATION });
  expect(base.applied).toEqual([...BASE_MIGRATIONS]);
  if (scenario === "breakdown") {
    expect((await runMigrations(pool, undefined, { before: WRITING_PROVIDER_MIGRATION })).applied).toEqual([SCRIPT_BREAKDOWN_MIGRATION]);
  }
  evidence.startingLedger = await ledgerNames();
  workspaceId = await one("INSERT INTO workspace (name) VALUES ($1) RETURNING id", ["provider-migration"]);
  for (const [key, model] of [["qwen", "qwen3.7-plus-2026-05-26"], ["deepseek", "deepseek-flash"], ["openai", "gpt-6-luna"]] as const) {
    await historicalRun(workspaceId, key, model);
  }
  historyBefore = await history();
});

afterAll(async () => {
  const dir = process.env.TITLE_WRITING_ACCEPTANCE_EVIDENCE_DIR;
  if (dir) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `writing-provider-migration-${scenario}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  }
  await pool.end();
});

describe(`provider migration on the ${scenario} schema`, () => {
  it("before it, a Claude run is refused by the database and reported not ready; nothing is written", async () => {
    expect(await store.providerStorageReady("openai")).toBe(true);
    expect(await store.providerStorageReady("anthropic")).toBe(false);
    const runs = await count("SELECT count(*)::int AS n FROM title_writing_run");
    const projectId = await one("INSERT INTO project (workspace_id, title) VALUES ($1, $2) RETURNING id", [workspaceId, "迁移前的 Claude"]);
    await expect(store.createRun(titleRun(workspaceId, projectId, "anthropic", "claude-opus-5-5"), { maxActiveRuns: 10 })).rejects.toThrow();
    expect(await count("SELECT count(*)::int AS n FROM title_writing_run")).toBe(runs);
    evidence.checksBefore = await providerChecks();
  });

  it("a failure inside the migration rolls everything back and records nothing", async () => {
    // A second CHECK of the same definition makes the migration refuse after it already dropped the run table's CHECK.
    await pool.query("ALTER TABLE title_writing_call ADD CONSTRAINT acceptance_duplicate_provider_check CHECK (provider_key IN ('qwen', 'openai', 'deepseek'))");
    await expect(runMigrations(pool, undefined, { only })).rejects.toThrow("expected exactly one provider_key CHECK on title_writing_call");
    expect(await ledgerNames()).toEqual(evidence.startingLedger);
    expect(await providerChecks()).toContain("title_writing_run: CHECK ((provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text])))");
    expect(await store.providerStorageReady("anthropic")).toBe(false);
    await pool.query("ALTER TABLE title_writing_call DROP CONSTRAINT acceptance_duplicate_provider_check");
    evidence.rollback = "refused and rolled back";
  });

  it("the guarded command applies the provider migration alone; the breakdown is not applied or enabled by it", async () => {
    applied = await runMigrations(pool, undefined, { only });
    expect(applied.applied).toEqual([WRITING_PROVIDER_MIGRATION]);
    // The independent candidate migration stays pending too: the guarded command applies exactly one migration.
    expect(applied.leftPending).toEqual(scenario === "base" ? [SCRIPT_BREAKDOWN_MIGRATION, WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]
      : [WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]);
    const ledger = await ledgerNames();
    expect(ledger).toEqual(scenario === "base" ? [...BASE_MIGRATIONS, WRITING_PROVIDER_MIGRATION]
      : [...BASE_MIGRATIONS, SCRIPT_BREAKDOWN_MIGRATION, WRITING_PROVIDER_MIGRATION]);
    const breakdownColumn = await count(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'title_writing_run' AND column_name = 'run_kind'`);
    expect(breakdownColumn).toBe(scenario === "base" ? 0 : 1);
    expect(await store.breakdownStorageReady()).toBe(scenario === "breakdown");
    expect(await providerChecks()).toEqual([
      "title_writing_call: CHECK ((provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text])))",
      "title_writing_run: CHECK ((provider_key = ANY (ARRAY['qwen'::text, 'openai'::text, 'deepseek'::text, 'anthropic'::text])))",
    ]);
    evidence.applied = applied;
    evidence.ledgerAfter = ledger;
  });

  it("history is exactly as it was: providers, models, hashes, call identities and unknown cost", async () => {
    expect(await history()).toBe(historyBefore);
    const rows = (await pool.query<{ provider_key: string; billing_status: string; state: string }>(
      "SELECT provider_key, billing_status, state FROM title_writing_call ORDER BY provider_key")).rows;
    expect(rows).toEqual([
      { provider_key: "deepseek", billing_status: "unknown", state: "unknown" },
      { provider_key: "openai", billing_status: "unknown", state: "unknown" },
      { provider_key: "qwen", billing_status: "unknown", state: "unknown" },
    ]);
  });

  it("after it, a Claude run and call are stored; any other provider value is still refused", async () => {
    expect(await store.providerStorageReady("anthropic")).toBe(true);
    // DeepSeek title runs need no migration: both CHECKs have named deepseek since the first title writing migration.
    expect(await store.providerStorageReady("deepseek")).toBe(true);
    const projectId = await one("INSERT INTO project (workspace_id, title) VALUES ($1, $2) RETURNING id", [workspaceId, "迁移后的 Claude"]);
    const run = titleRun(workspaceId, projectId, "anthropic", "claude-opus-5-5");
    expect((await store.createRun(run, { maxActiveRuns: 10 })).kind).toBe("created");
    const lease = new Date(Date.now() + 60_000).toISOString();
    expect(await store.claimRun(workspaceId, run.id, "claude-executor", now(), lease)).toBe(true);
    const reserved = await store.reserveCall({ id: randomUUID(), runId: run.id, workspaceId, stepKey: "concept", attemptNo: 1, providerKey: "anthropic",
      model: "claude-opus-5-5", requestHash: "ef".repeat(32), state: "reserved", executorId: "claude-executor", providerRequestId: null, responseModel: null,
      usage: { status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null }, errorCode: null, createdAt: now(), finishedAt: null },
    { sinceIso: "2000-01-01T00:00:00Z", maxCallsPerDay: 100 }, now(), lease);
    expect(reserved.kind).toBe("reserved");
    const read = (await store.getRun(workspaceId, projectId, run.id))!;
    expect(read.run.input.providerKey).toBe("anthropic");
    expect(read.calls.map((call) => call.providerKey)).toEqual(["anthropic"]);
    const other = await one("INSERT INTO project (workspace_id, title) VALUES ($1, $2) RETURNING id", [workspaceId, "未知供应商"]);
    await expect(store.createRun(titleRun(workspaceId, other, "gemini" as TitleWritingStoredProviderKey, "x"), { maxActiveRuns: 10 })).rejects.toThrow();
  });

  it("running it again changes nothing", async () => {
    const again = await runMigrations(pool, undefined, { only });
    expect(again).toEqual({ applied: [], alreadyApplied: [WRITING_PROVIDER_MIGRATION], leftPending: applied.leftPending });
    evidence.secondRun = again;
  });

  it("a later default migrate takes the remaining migrations without repeating this one, and Claude runs stay readable", async () => {
    const later = await runMigrations(pool);
    expect(later.applied).toEqual(scenario === "base" ? [SCRIPT_BREAKDOWN_MIGRATION, WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]
      : [WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]);
    expect(later.alreadyApplied).toContain(WRITING_PROVIDER_MIGRATION);
    expect(await store.breakdownStorageReady()).toBe(true);
    expect(await store.providerStorageReady("anthropic")).toBe(true);
    expect(await count("SELECT count(*)::int AS n FROM title_writing_run WHERE provider_key = 'anthropic'")).toBe(1);
    evidence.laterDefaultRun = later;
  });
});

const onlyProvider = (name: string) => ({ only: { name, requires: GUARDED_SINGLE_MIGRATIONS[name]! } });
const migrate = (pool: Pool) => runMigrations(pool, undefined, onlyProvider(FF_API_WRITING_MIGRATION));

async function isolated(test: (pool: Pool, store: PostgresTitleWritingStore) => Promise<void>) {
  if (!decision.ok) throw new Error("Missing guarded acceptance database");
  const connectionString = decision.url;
  const schema = `ff_writing_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
    await pool.query("CREATE FUNCTION digest(text,text) RETURNS bytea LANGUAGE SQL IMMUTABLE AS 'SELECT public.digest($1,$2)'");
    await runMigrations(pool, undefined, { before: SCRIPT_BREAKDOWN_MIGRATION });
    await runMigrations(pool, undefined, onlyProvider(WRITING_PROVIDER_MIGRATION));
    await test(pool, new PostgresTitleWritingStore(pool, new TextChainService(pool)));
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await admin.end(); }
  }
}

async function recorded(pool: Pool, store: PostgresTitleWritingStore, providerKey: "ff-api" | "anthropic" | "bailian") {
  const workspaceId = (await pool.query("INSERT INTO workspace (name) VALUES ('编剧验收') RETURNING id")).rows[0].id;
  const title = "末班车";
  const projectId = (await pool.query("INSERT INTO project (workspace_id,title) VALUES ($1,$2) RETURNING id", [workspaceId, title])).rows[0].id;
  const now = new Date().toISOString();
  const model = providerKey === "bailian" ? "qwen-plus" : "synthetic/Model:1";
  const run = titleRun(workspaceId, projectId, providerKey, model);
  if (providerKey === "bailian") Object.assign(run.input, { providerAdapter: BAILIAN_AI_SDK_ADAPTER });
  if (providerKey === "ff-api") Object.assign(run.input, { providerAdapter: FF_API_WRITING_ADAPTER });
  expect((await store.createRun(run, { maxActiveRuns: 1 })).kind).toBe("created");
  const lease = new Date(Date.now() + 60_000).toISOString();
  expect(await store.claimRun(workspaceId, run.id, "test", now, lease)).toBe(true);
  expect((await store.reserveCall({ id: randomUUID(), workspaceId, runId: run.id, stepKey: "concept", attemptNo: 1,
    providerKey, model, state: "reserved", requestHash: "bb".repeat(32), executorId: "test", providerRequestId: null,
    responseModel: null, usage: {status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null},
    errorCode: null, createdAt: now, finishedAt: null,
  }, {sinceIso: now, maxCallsPerDay: 4}, now, lease)).kind).toBe("reserved");
  return () => store.getRun(workspaceId, projectId, run.id);
}

async function oldBailianChecks(pool: Pool) {
  for (const table of ["title_writing_run", "title_writing_call"]) {
    await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_provider_key_check,
      ADD CHECK (provider_key IN ('qwen','openai','deepseek','anthropic','bailian'))`);
  }
}

it.each([true, false])("stores FF API runs and calls without changing existing records or Bailian state (%s)", async (bailian) => {
  await isolated(async (pool, store) => {
    if (bailian) await oldBailianChecks(pool);
    const read = await recorded(pool, store, "anthropic");
    const before = await read();
    expect(await store.ffApiStorageReady()).toBe(false);
    expect(await store.bailianStorageReady()).toBe(bailian);
    const first = await migrate(pool);
    expect(first.applied).toEqual([FF_API_WRITING_MIGRATION]);
    expect(first.leftPending).toContain(SCRIPT_BREAKDOWN_MIGRATION);
    expect(await read()).toEqual(before);
    expect(await store.ffApiStorageReady()).toBe(true);
    expect(await store.bailianStorageReady()).toBe(bailian);
    const second = await migrate(pool);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual([FF_API_WRITING_MIGRATION]);
    const ff = await (await recorded(pool, store, "ff-api"))();
    expect(ff?.run.input).toMatchObject({ providerKey: "ff-api", providerAdapter: FF_API_WRITING_ADAPTER, model: "synthetic/Model:1" });
    expect(ff?.calls[0]).toMatchObject({ providerKey: "ff-api", model: "synthetic/Model:1" });
    await pool.query("ALTER TABLE title_writing_call ADD CHECK (provider_key <> 'ff-api') NOT VALID");
    expect(await store.ffApiStorageReady()).toBe(false);
  });
});

it("rolls back both lists and the ledger when the call constraint differs", async () => {
  await isolated(async (pool, store) => {
    await pool.query("ALTER TABLE title_writing_call ADD CHECK (provider_key <> 'ff-api')");
    const snapshot = async () => (await pool.query(`SELECT oid, pg_get_constraintdef(oid) AS predicate
      FROM pg_constraint WHERE conrelid IN ('title_writing_run'::regclass, 'title_writing_call'::regclass) ORDER BY oid`)).rows;
    const before = await snapshot();
    await expect(migrate(pool)).rejects.toThrow("unexpected provider_key CHECK on title_writing_call");
    expect(await snapshot()).toEqual(before);
    expect(await store.ffApiStorageReady()).toBe(false);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [FF_API_WRITING_MIGRATION])).rows).toEqual([]);
  });
});

async function recordedAuto(pool: Pool, auto: PostgresAutoCreationStore, provider: "bailian" | "deepseek" | "ff-api") {
  const workspace = (await pool.query("INSERT INTO workspace (name) VALUES ('自动创作验收') RETURNING id")).rows[0].id;
  const project = (await pool.query("INSERT INTO project (workspace_id,title) VALUES ($1,'旧剧本') RETURNING id", [workspace])).rows[0].id;
  const run = randomUUID();
  const model = { bailian: "qwen4-max", deepseek: "deepseek-flash", "ff-api": "synthetic/Model:1" }[provider];
  await pool.query(`INSERT INTO auto_creation_run
    (id,workspace_id,project_id,actor_id,idempotency_key,input_hash,input_json,provider_key,model,state,call_cap,calls_used,created_at,updated_at)
    VALUES ($1,$2,$3,'owner','test',repeat('a',64),$4,$5,$6,'needs_attention',10,1,now(),now())`,
  [run, workspace, project, { providerKey: provider, model }, provider, model]);
  await pool.query(`INSERT INTO auto_creation_stage (run_id,workspace_id,stage_key,ordinal,state,attempt_no,updated_at)
    VALUES ($1,$2,'research',1,'unknown',1,now())`, [run, workspace]);
  await pool.query(`INSERT INTO auto_creation_call
    (id,run_id,workspace_id,stage_key,attempt_no,provider_key,model,request_hash,state,executor_id,usage_json,created_at,finished_at)
    VALUES ($1,$2,$3,'research',1,$4,$5,repeat('b',64),'unknown','test','{"status":"unknown"}',now(),now())`,
  [randomUUID(), run, workspace, provider, model]);
  return () => auto.getRun(workspace, project, run);
}

it.each([true, false])("admits Bailian on both writing paths and preserves prior runs, including old Bailian (%s)", async (legacy) => {
  await isolated(async (pool, store) => {
    if (legacy) await oldBailianChecks(pool);
    await migrate(pool);
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    const auto = new PostgresAutoCreationStore(pool, new TextChainService(pool));
    expect(await auto.providerStorageReady("bailian")).toBe(false);
    expect(await store.bailianStorageReady()).toBe(legacy);
    const ff = await recorded(pool, store, "ff-api");
    const previous = await recorded(pool, store, legacy ? "bailian" : "anthropic");
    const originalAuto = await recordedAuto(pool, auto, "deepseek");
    const history = async () => Promise.all([ff(), previous(), originalAuto()]);
    const before = await history();
    const first = await runMigrations(pool, undefined, onlyProvider(BAILIAN_WRITING_MIGRATION));
    expect(first.applied).toEqual([BAILIAN_WRITING_MIGRATION]);
    expect(first.leftPending).toContain(SCRIPT_BREAKDOWN_MIGRATION);
    expect(await history()).toEqual(before);
    expect(await store.ffApiStorageReady()).toBe(true);
    expect(await store.bailianStorageReady()).toBe(true);
    expect(await auto.providerStorageReady("bailian")).toBe(true);
    const title = await (await recorded(pool, store, "bailian"))();
    expect(title?.calls[0]).toMatchObject({ providerKey: "bailian", model: "qwen-plus" });
    const created = await (await recordedAuto(pool, auto, "bailian"))();
    expect(created?.calls[0]).toMatchObject({ providerKey: "bailian", model: "qwen4-max" });
    const second = await runMigrations(pool, undefined, onlyProvider(BAILIAN_WRITING_MIGRATION));
    expect(second).toMatchObject({ applied: [], alreadyApplied: [BAILIAN_WRITING_MIGRATION] });
    expect(await history()).toEqual(before);
    await pool.query("ALTER TABLE auto_creation_call ADD CHECK (provider_key <> 'bailian') NOT VALID");
    expect(await auto.providerStorageReady("bailian")).toBe(false);
    expect(await auto.providerStorageReady("deepseek")).toBe(true);
  });
});

it("rolls back all four provider lists and the ledger when the last constraint differs", async () => {
  await isolated(async (pool, store) => {
    await migrate(pool);
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await pool.query("ALTER TABLE auto_creation_call ADD CHECK (provider_key <> 'bailian') NOT VALID");
    const snapshot = async () => (await pool.query(`SELECT oid, pg_get_constraintdef(oid) AS predicate FROM pg_constraint
      WHERE conrelid IN ('title_writing_run'::regclass, 'title_writing_call'::regclass,
        'auto_creation_run'::regclass, 'auto_creation_call'::regclass) ORDER BY oid`)).rows;
    const before = await snapshot();
    await expect(runMigrations(pool, undefined, onlyProvider(BAILIAN_WRITING_MIGRATION)))
      .rejects.toThrow("unexpected provider_key CHECK on auto_creation_call");
    expect(await snapshot()).toEqual(before);
    expect(await store.bailianStorageReady()).toBe(false);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [BAILIAN_WRITING_MIGRATION])).rows).toEqual([]);
  });
});

it("enables automatic FF API runs and calls without relabelling history or changing title writing", async () => {
  await isolated(async (pool, store) => {
    await migrate(pool);
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await runMigrations(pool, undefined, onlyProvider(BAILIAN_WRITING_MIGRATION));
    const auto = new PostgresAutoCreationStore(pool, new TextChainService(pool));
    expect(await store.ffApiStorageReady()).toBe(true);
    expect(await auto.providerStorageReady("ff-api")).toBe(false);
    expect(await auto.providerStorageReady("bailian")).toBe(true);
    const deepseek = await recordedAuto(pool, auto, "deepseek");
    const bailian = await recordedAuto(pool, auto, "bailian");
    const title = await recorded(pool, store, "ff-api");
    const history = () => Promise.all([deepseek(), bailian(), title()]);
    const before = await history();
    const options = onlyProvider(AUTO_CREATION_FF_API_MIGRATION);
    expect((await runMigrations(pool, undefined, options)).applied).toEqual([AUTO_CREATION_FF_API_MIGRATION]);
    expect(await auto.providerStorageReady("ff-api")).toBe(true);
    expect(await auto.providerStorageReady("bailian")).toBe(true);
    expect(await store.ffApiStorageReady()).toBe(true);
    expect(await store.bailianStorageReady()).toBe(true);
    const created = await (await recordedAuto(pool, auto, "ff-api"))();
    const expected = { providerKey: "ff-api", model: "synthetic/Model:1" };
    expect(created?.run.input).toMatchObject(expected);
    expect(created?.calls[0]).toMatchObject(expected);
    expect(await runMigrations(pool, undefined, options)).toMatchObject({ applied: [], alreadyApplied: [AUTO_CREATION_FF_API_MIGRATION] });
    expect(await history()).toEqual(before);
    await pool.query("ALTER TABLE auto_creation_call ADD CHECK (provider_key <> 'ff-api') NOT VALID");
    expect(await auto.providerStorageReady("ff-api")).toBe(false);
    expect(await auto.providerStorageReady("deepseek")).toBe(true);
  });
});

it("rolls back the automatic FF API run constraint and ledger if the call constraint drifted", async () => {
  await isolated(async (pool) => {
    await migrate(pool);
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await runMigrations(pool, undefined, onlyProvider(BAILIAN_WRITING_MIGRATION));
    await pool.query("ALTER TABLE auto_creation_call ADD CHECK (provider_key <> 'ff-api') NOT VALID");
    const snapshot = async () => (await pool.query(`SELECT oid, pg_get_constraintdef(oid) AS predicate FROM pg_constraint
      WHERE conrelid IN ('auto_creation_run'::regclass, 'auto_creation_call'::regclass) ORDER BY oid`)).rows;
    const before = await snapshot();
    await expect(runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_FF_API_MIGRATION)))
      .rejects.toThrow("unexpected provider_key CHECK on auto_creation_call");
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [AUTO_CREATION_FF_API_MIGRATION])).rows).toEqual([]);
  });
});

it("preserves history, admits a third revision and fourth review, and rejects later rounds and invalid episode numbers", async () => {
  await isolated(async (pool) => {
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    const auto = new PostgresAutoCreationStore(pool, new TextChainService(pool));
    const readHistory = await recordedAuto(pool, auto, "deepseek");
    const before = await readHistory();
    expect(await auto.revisionStorageReady()).toBe(false);
    const options = onlyProvider(AUTO_CREATION_V22_MIGRATION);
    const first = await runMigrations(pool, undefined, options);
    expect(first.applied).toEqual([AUTO_CREATION_V22_MIGRATION]);
    expect(first.leftPending).toContain(AUTO_CREATION_FF_API_MIGRATION);
    expect(await readHistory()).toEqual(before);
    expect(await auto.revisionStorageReady()).toBe(true);
    expect(await runMigrations(pool, undefined, options)).toEqual({
      applied: [], alreadyApplied: [AUTO_CREATION_V22_MIGRATION], leftPending: first.leftPending,
    });

    const workspace = (await pool.query("INSERT INTO workspace (name) VALUES ('V22') RETURNING id")).rows[0].id;
    const project = (await pool.query("INSERT INTO project (workspace_id,title) VALUES ($1,'新剧本') RETURNING id", [workspace])).rows[0].id;
    const id = randomUUID();
    await pool.query(`INSERT INTO auto_creation_run
      (id,workspace_id,project_id,actor_id,idempotency_key,input_hash,input_json,provider_key,model,state,executor_id,lease_until,
       call_cap,calls_used,revision_rounds_used,created_at,updated_at)
      VALUES ($1,$2,$3,'owner','test',repeat('a',64),$4,'deepseek','synthetic','running','test',now()+interval '1 minute',12,10,2,now(),now())`,
    [id, workspace, project, { promptVersion: "ads.auto-creation.prompt.v22", revisionRounds: 3 }]);
    const keys = ["revise:3:episode:1", "review:4"];
    expect(await auto.appendRound(workspace, id, "test", keys, 3, now())).toBe(true);
    expect(await auto.appendRound(workspace, id, "test", keys, 3, now())).toBe(false);
    const saved = await auto.getRun(workspace, project, id);
    expect(saved?.run).toMatchObject({ revisionRoundsUsed: 3, callsUsed: 10, callCap: 12 });
    expect(saved?.stages.map(stage => stage.stageKey)).toEqual(keys);
    for (const key of ["revise:4:episode:1", "revise:3:episode:7", "review:5"]) {
      await expect(pool.query(`INSERT INTO auto_creation_stage (run_id,workspace_id,stage_key,ordinal,state,updated_at)
        VALUES ($1,$2,$3,9,'pending',now())`, [id, workspace, key])).rejects.toMatchObject({ code: "23514" });
    }
    await expect(pool.query("UPDATE auto_creation_run SET revision_rounds_used=4 WHERE id=$1", [id]))
      .rejects.toMatchObject({ code: "23514" });
    await pool.query("ALTER TABLE auto_creation_stage ADD CHECK (stage_key <> 'review:4') NOT VALID");
    expect(await auto.revisionStorageReady()).toBe(false);
  });
});

it("rejects drifted stage constraints without changing the revision counter or migration ledger", async () => {
  await isolated(async (pool) => {
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await pool.query("ALTER TABLE auto_creation_stage ADD CHECK (stage_key <> 'review:4') NOT VALID");
    const snapshot = async () => (await pool.query(`SELECT oid, pg_get_constraintdef(oid) AS predicate FROM pg_constraint
      WHERE conrelid IN ('auto_creation_run'::regclass, 'auto_creation_stage'::regclass) ORDER BY oid`)).rows;
    const before = await snapshot();
    await expect(runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_V22_MIGRATION)))
      .rejects.toThrow("unexpected automatic creation revision checks");
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [AUTO_CREATION_V22_MIGRATION])).rows).toEqual([]);
  });
});

it("extends explicit V24 budgets to V25, preserves history and keeps all other versions capped", async () => {
  await isolated(async (pool) => {
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_V22_MIGRATION));
    const auto = new PostgresAutoCreationStore(pool, new TextChainService(pool));
    const readHistory = await recordedAuto(pool, auto, "deepseek");
    const before = await readHistory();
    expect(await auto.callBudgetStorageReady()).toBe(false);
    const options = onlyProvider(AUTO_CREATION_V24_MIGRATION);
    const first = await runMigrations(pool, undefined, options);
    expect(first.applied).toEqual([AUTO_CREATION_V24_MIGRATION]);
    expect(await readHistory()).toEqual(before);
    expect(await auto.callBudgetStorageReady()).toBe(false);
    expect(await auto.revisionStorageReady()).toBe(true);
    expect(await runMigrations(pool, undefined, options)).toEqual({
      applied: [], alreadyApplied: [AUTO_CREATION_V24_MIGRATION], leftPending: first.leftPending,
    });

    const write = (input: object, cap: number | null, used: number) =>
      pool.query("UPDATE auto_creation_run SET input_json=$2, call_cap=$3, calls_used=$4 WHERE id=$1",
        [before!.run.id, input, cap, used]);
    const legacy = { promptVersion: "ads.auto-creation.prompt.v23", callBudget: null };
    const v24 = { promptVersion: "ads.auto-creation.prompt.v24" };
    const v25 = { promptVersion: "ads.auto-creation.prompt.v25" };
    const future = { promptVersion: "ads.auto-creation.prompt.v26", callBudget: null };
    await expect(write({ ...v25, callBudget: null }, null, 1)).rejects.toMatchObject({ code: "23514" });
    await write({ ...v24, callBudget: null }, null, 62);
    const uncappedHistory = await readHistory();
    expect(uncappedHistory?.run).toMatchObject({ callCap: null, callsUsed: 62 });
    const next = onlyProvider(AUTO_CREATION_V25_MIGRATION);
    const applied = await runMigrations(pool, undefined, next);
    expect(applied.applied).toEqual([AUTO_CREATION_V25_MIGRATION]);
    expect(await auto.callBudgetStorageReady()).toBe(true);
    expect(await auto.revisionStorageReady()).toBe(true);
    expect(await runMigrations(pool, undefined, next)).toEqual({
      applied: [], alreadyApplied: [AUTO_CREATION_V25_MIGRATION], leftPending: applied.leftPending,
    });
    expect(await readHistory()).toEqual(uncappedHistory);

    for (const input of [{}, legacy, future]) {
      await write(input, 60, 60);
      await expect(write(input, null, 1)).rejects.toMatchObject({ code: "23514" });
      await expect(write(input, 61, 1)).rejects.toMatchObject({ code: "23514" });
    }
    for (const version of [v24, v25]) {
      for (const input of [version, { ...version, callBudget: 12 }, { ...version, callBudget: "null" }]) {
        await expect(write(input, null, 1)).rejects.toMatchObject({ code: "23514" });
      }
      await expect(write({ ...version, callBudget: 12 }, 13, 2)).rejects.toMatchObject({ code: "23514" });
      await expect(write({ ...version, callBudget: 0 }, 0, 0)).rejects.toMatchObject({ code: "23514" });
      await expect(write({ ...version, callBudget: 12 }, 12, 13)).rejects.toMatchObject({ code: "23514" });
      await expect(write({ ...version, callBudget: null }, null, -1)).rejects.toMatchObject({ code: "23514" });
      await write({ ...version, callBudget: 2_147_483_647 }, 2_147_483_647, 61);
      expect((await readHistory())?.run).toMatchObject({ callCap: 2_147_483_647, callsUsed: 61 });
      await write({ ...version, callBudget: null }, null, 62);
      expect((await readHistory())?.run).toMatchObject({ callCap: null, callsUsed: 62 });
    }
    await pool.query("ALTER TABLE auto_creation_run ADD CHECK (call_cap IS NOT NULL) NOT VALID");
    expect(await auto.callBudgetStorageReady()).toBe(false);
  });
});

it("refuses pre-existing call budget drift before making call_cap nullable or updating the ledger", async () => {
  await isolated(async (pool) => {
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_MIGRATION));
    await runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_V22_MIGRATION));
    await pool.query("ALTER TABLE auto_creation_run ADD CHECK (calls_used <= 60)");
    await expect(runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_V24_MIGRATION)))
      .rejects.toThrow("unexpected automatic creation call budget checks");
    expect((await pool.query(`SELECT attnotnull FROM pg_attribute
      WHERE attrelid = 'auto_creation_run'::regclass AND attname = 'call_cap'`)).rows).toEqual([{ attnotnull: true }]);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [AUTO_CREATION_V24_MIGRATION])).rows).toEqual([]);
  });
});

it("refuses V24 constraint drift without changing the budget checks or V25 ledger", async () => {
  await isolated(async (pool) => {
    for (const migration of [AUTO_CREATION_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION]) {
      await runMigrations(pool, undefined, onlyProvider(migration));
    }
    await pool.query("ALTER TABLE auto_creation_run ADD CHECK (calls_used <= 60) NOT VALID");
    const snapshot = async () => (await pool.query(`SELECT oid, pg_get_constraintdef(oid) AS predicate FROM pg_constraint
      WHERE conrelid = 'auto_creation_run'::regclass ORDER BY oid`)).rows;
    const before = await snapshot();
    await expect(runMigrations(pool, undefined, onlyProvider(AUTO_CREATION_V25_MIGRATION)))
      .rejects.toThrow("unexpected V24 automatic creation call budget checks");
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("SELECT 1 FROM schema_migration WHERE name = $1", [AUTO_CREATION_V25_MIGRATION])).rows).toEqual([]);
  });
});
