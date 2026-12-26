/** Real PostgreSQL, a new dedicated loopback database, stub data only; no provider, secrets or production URL. */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filmProductionStartSchema, type FilmProductionRun } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmClone, filmHash, filmInheritArtifacts, filmMakeArtifact, filmNewCall, filmRecoverExpired, newFilmRun } from "@ai-drama/domain";
import { PostgresFilmProductionStore, type FilmRunScope } from "./film-production-store";
import { filmAcceptanceTarget, verifyEmptyFilmAcceptanceDatabase } from "./film-production-acceptance-guard";
import { FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, GUARDED_SINGLE_MIGRATIONS, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, runMigrations } from "./migrations";
import { runWithStoreCreatorAccess } from "./creator-access-context";

const target = filmAcceptanceTarget(process.env); // Refuse before opening a connection.
const pool = new Pool({ connectionString: target.url, max: 8, application_name: "film-acceptance" });
const now = "2026-12-07T00:00:00.000Z";
const store = new PostgresFilmProductionStore(pool, () => now);
const valid = { status: "passed" as const, checks: [{ code: "STRUCTURE", passed: true, message: "fixture validated" }] };
const scope = (run: FilmProductionRun, extra: Partial<FilmRunScope> = {}): FilmRunScope => ({ workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id, ...extra });
function record(workspaceId: string, projectId: string, owner: string, extra: Record<string, unknown> = {}) {
  return newFilmRun({ workspaceId, projectId, ownerAccountId: owner, actorId: "film-test-actor", now,
    input: filmProductionStartSchema.parse({ idea: "雨夜便利店", policy: { allowUnpricedCalls: true }, ...extra }) });
}
async function project(workspaceId: string, label: string) {
  return (await pool.query<{ id: string; owner_account_id: string }>("INSERT INTO project(workspace_id,title) VALUES($1,$2) RETURNING id,owner_account_id", [workspaceId, label])).rows[0]!;
}
async function seed(label: string) {
  const workspaceId = (await pool.query<{ id: string }>("INSERT INTO workspace(name) VALUES($1) RETURNING id", [`film-${label}`])).rows[0]!.id;
  const p = await project(workspaceId, label);
  return record(workspaceId, p.id, p.owner_account_id);
}
let oldProject: Record<string, unknown>;
let oldProjectAfter: Record<string, unknown>;
let priorConstraints: unknown;
let afterConstraints: unknown;
let migrationApplied: string[] = [];
let mediaApplied: string[] = [];
let replayApplied: string[] = [];
beforeAll(async () => {
  await verifyEmptyFilmAcceptanceDatabase(pool, target.name);
  await runMigrations(pool, undefined, { before: FILM_PRODUCTION_MIGRATION });
  expect(await store.storageReady()).toBe(false);
  const old = await seed("existing-before-upgrade");
  oldProject = (await pool.query("SELECT to_jsonb(p) AS row FROM project p WHERE id=$1", [old.projectId])).rows[0]!;
  const sql = "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid IN ('script_revision'::regclass,'auto_creation_stage'::regclass) ORDER BY conname";
  priorConstraints = (await pool.query(sql)).rows;
  migrationApplied = (await runMigrations(pool, undefined, { only: { name: FILM_PRODUCTION_MIGRATION, requires: GUARDED_SINGLE_MIGRATIONS[FILM_PRODUCTION_MIGRATION]! } })).applied;
  oldProjectAfter = (await pool.query("SELECT to_jsonb(p) AS row FROM project p WHERE id=$1", [old.projectId])).rows[0]!;
  afterConstraints = (await pool.query(sql)).rows;
  mediaApplied = (await runMigrations(pool, undefined, { only: { name: FILM_MEDIA_UPLOAD_MIGRATION, requires: GUARDED_SINGLE_MIGRATIONS[FILM_MEDIA_UPLOAD_MIGRATION]! } })).applied;
  replayApplied = (await runMigrations(pool)).applied;
});
afterAll(async () => { await pool.end(); });

describe("film production real PostgreSQL acceptance", () => {
  it("upgrades additively, retains released data/approval constraints and replays without applying migrations", async () => {
    expect(migrationApplied).toEqual([FILM_PRODUCTION_MIGRATION]); expect(mediaApplied).toEqual([FILM_MEDIA_UPLOAD_MIGRATION]);
    expect(replayApplied).toEqual([OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]);
    expect((await runMigrations(pool)).applied).toEqual([]);
    expect(oldProjectAfter).toEqual(oldProject); expect(afterConstraints).toEqual(priorConstraints);
    expect(await store.storageReady()).toBe(true);
    expect((await pool.query("SELECT obj_description('film_media_upload'::regclass) AS version")).rows[0]?.version).toBe("ads.film-media-upload.v1");
  });
  it("replays one idempotency key and rejects a changed input without creating another row", async () => {
    const run = await seed("idempotency"); const key = randomUUID();
    const [one, two] = await Promise.all([store.create(run, key), store.create({ ...filmClone(run), id: randomUUID() }, key)]);
    expect([one.created, two.created].filter(Boolean)).toHaveLength(1); expect(one.run.id).toBe(two.run.id);
    const changed = record(run.workspaceId, run.projectId, run.ownerAccountId!, { idea: "different" });
    await expect(store.create(changed, key)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await pool.query("SELECT count(*)::int AS n FROM film_production_run WHERE workspace_id=$1", [run.workspaceId])).rows[0]?.n).toBe(1);
  });
  it("serializes the active-run cap across different project rows", async () => {
    const first = await seed("active-race"); const secondProject = await project(first.workspaceId, "second");
    const second = record(first.workspaceId, secondProject.id, secondProject.owner_account_id);
    const attempts = await Promise.allSettled([store.create(first, randomUUID()), store.create(second, randomUUID())]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((a) => a.status === "rejected")).toMatchObject({ reason: { code: "FILM_RUN_ACTIVE" } });
  });
  it("includes resumed work in the active cap and allows only one active run per project", async () => {
    const first = await seed("active-resume"); await store.create(first, randomUUID(), { maxActiveRuns: 2 });
    await store.change(scope(first), 1, (r) => { r.state = "PAUSED"; });
    const second = record(first.workspaceId, first.projectId, first.ownerAccountId!); await store.create(second, randomUUID(), { maxActiveRuns: 2 });
    await expect(store.change(scope(first, { limits: { maxActiveRuns: 2 } }), 2, (r) => { r.state = "RUNNING"; })).rejects.toMatchObject({ code: "FILM_RUN_ACTIVE" });
  });
  it("reserves a global daily supplier slot atomically and keeps UNKNOWN against the budget", async () => {
    const first = await seed("daily-race"), p = await project(first.workspaceId, "second");
    const second = record(first.workspaceId, p.id, p.owner_account_id);
    await store.create(first, randomUUID(), { maxActiveRuns: 2 }); await store.create(second, randomUUID(), { maxActiveRuns: 2 });
    const reserve = (run: FilmProductionRun) => store.change(scope(run, { limits: { maxCallsPerDay: 1, maxActiveRuns: 2 } }), 1,
      (r) => { r.calls.push(filmNewCall(r, "synopsis", { operationKey: "text", kind: "text" }, now)); });
    const results = await Promise.allSettled([reserve(first), reserve(second)]);
    expect(results.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(results.find((a) => a.status === "rejected")).toMatchObject({ reason: { code: "FILM_DAILY_CALL_LIMIT" } });
    const winning = results.find((a): a is PromiseFulfilledResult<FilmProductionRun> => a.status === "fulfilled")!.value;
    await store.change(scope(winning), winning.rowVersion, (r) => { r.calls[0]!.state = "unknown"; r.calls[0]!.providerRequestId = "uncertain-1"; r.state = "NEEDS_ATTENTION"; });
    const losing = winning.id === first.id ? second : first;
    await expect(reserve(losing)).rejects.toMatchObject({ code: "FILM_DAILY_CALL_LIMIT" });
    const tomorrow = new PostgresFilmProductionStore(pool, () => "2026-12-08T00:00:01.000Z");
    await expect(tomorrow.change(scope(losing, { limits: { maxCallsPerDay: 1 } }), 1, (r) => {
      r.calls.push(filmNewCall(r, "synopsis", { operationKey: "tomorrow", kind: "text" }, "2026-12-08T00:00:01.000Z"));
    })).resolves.toMatchObject({ calls: [expect.objectContaining({ operationKey: "tomorrow" })] });
  });
  it("does not count local packaging or composition as supplier calls", async () => {
    const run = await seed("local-quota"); await store.create(run, randomUUID());
    const result = await store.change(scope(run, { limits: { maxCallsPerDay: 1 } }), 1, (r) => {
      r.calls.push(filmNewCall(r, "synopsis", { operationKey: "first", kind: "text" }, now));
      r.calls.push(filmNewCall(r, "cinedance", { operationKey: "package", kind: "local" }, now));
      r.calls.push(filmNewCall(r, "postprocess", { operationKey: "compose", kind: "compose" }, now));
    });
    expect(result.calls).toHaveLength(3);
  });
  it("uses row-version compare-and-swap for simultaneous writers", async () => {
    const run = await seed("cas"); await store.create(run, randomUUID());
    const edits = await Promise.allSettled([store.change(scope(run), 1, (r) => { r.state = "PAUSED"; }), store.change(scope(run), 1, (r) => { r.state = "CANCELED"; })]);
    expect(edits.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect(edits.find((e) => e.status === "rejected")).toMatchObject({ reason: { code: "VERSION_CONFLICT" } });
    expect((await store.get(scope(run)))?.rowVersion).toBe(2);
  });
  it("preserves immutable input, artifact versions, adoption evidence and provider identities at SQL level", async () => {
    const run = await seed("immutable"); await store.create(run, randomUUID());
    const saved = await store.change(scope(run), 1, (r) => {
      const a = filmMakeArtifact(r, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "fixed" }, validation: valid }, now);
      r.artifacts.push(a); filmAdoptArtifact(r, a.id, null, "policy_accepted", a.contentHash, r.actorId, now);
      const call = filmNewCall(r, "synopsis", { operationKey: "one", kind: "text" }, now); call.state = "answered"; call.providerRequestId = "provider-one"; call.artifactIds = [a.id]; r.calls.push(call);
    });
    await expect(store.change(scope(run), saved.rowVersion, (r) => { r.artifacts[0]!.content.body = "edited"; })).rejects.toThrow(/immutable/);
    await expect(store.change(scope(run), saved.rowVersion, (r) => { r.artifacts[0]!.adoption!.actorId = "someone-else"; })).rejects.toThrow(/immutable/);
    await expect(store.change(scope(run), saved.rowVersion, (r) => { r.calls[0]!.providerRequestId = "different-provider-id"; })).rejects.toThrow(/immutable/);
    await expect(store.change(scope(run), saved.rowVersion, (r) => { r.input.idea = "tampered"; })).rejects.toThrow(/immutable/);
    await expect(store.change(scope(run), saved.rowVersion, (r) => { r.artifacts.push(filmClone(r.artifacts[0]!)); })).rejects.toThrow(/unique/);
    await expect(pool.query("DELETE FROM film_production_run WHERE id=$1", [run.id])).rejects.toThrow(/cannot be deleted/);
    expect(await store.get(scope(run))).toEqual(saved);
  });
  it("invalidates exact downstream references only when a replacement is adopted", async () => {
    const run = await seed("dependencies"); await store.create(run, randomUUID());
    const initial = await store.change(scope(run), 1, (r) => {
      const frame = filmMakeArtifact(r, "cinedance", { key: "frame:a", kind: "frame", content: { body: "frame1" }, validation: valid }, now);
      r.artifacts.push(frame); filmAdoptArtifact(r, frame.id, null, "policy_accepted");
      const prompt = filmMakeArtifact(r, "cinedance", { key: "prompt:a", kind: "video_prompt", content: { body: "prompt1" }, dependencies: [{ artifactId: frame.id, contentHash: frame.contentHash }], validation: valid }, now);
      r.artifacts.push(prompt); filmAdoptArtifact(r, prompt.id, null, "policy_accepted");
      const other = filmMakeArtifact(r, "cinedance", { key: "frame:b", kind: "frame", content: { body: "other" }, validation: valid }, now);
      r.artifacts.push(other); filmAdoptArtifact(r, other.id, null, "policy_accepted");
    });
    const candidate = await store.change(scope(run), initial.rowVersion, (r) => {
      r.artifacts.push(filmMakeArtifact(r, "cinedance", { key: "frame:a", kind: "frame", content: { body: "frame2" }, validation: valid }, now));
    });
    expect(candidate.artifacts[1]?.current).toBe(true);
    const adopted = await store.change(scope(run), candidate.rowVersion, (r) => { filmAdoptArtifact(r, r.artifacts[3]!.id, r.artifacts[0]!.id, "policy_accepted"); });
    expect(adopted.artifacts[1]?.stale).toBe(true); expect(adopted.artifacts[2]?.current).toBe(true);
  });
  it("scopes API readers while retaining late receipts after the original owner loses authority", async () => {
    const run = await seed("ownership"); await store.create(run, randomUUID());
    await store.change(scope(run), 1, (r) => { const c = filmNewCall(r, "synopsis", { operationKey: "one", kind: "text" }, now); c.state = "submitted"; r.calls.push(c); });
    const newOwner = randomUUID();
    await pool.query("INSERT INTO creator_account(id,workspace_id,username,password_hash,status) VALUES($1,$2,$3,'fixture','ACTIVE')", [newOwner, run.workspaceId, `owner-${newOwner}`]);
    await pool.query("UPDATE project SET owner_account_id=$2 WHERE id=$1", [run.projectId, newOwner]);
    await expect(runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: run.ownerAccountId, actorId: "original" }, () => store.get(scope(run)))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(store.change(scope(run), null, () => undefined, { background: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const historical = await store.change(scope(run), null, (r, ctx) => {
      expect(ctx.projectActive).toBe(false); r.calls[0]!.state = "answered"; r.calls[0]!.providerRequestId = "late-receipt";
      const a = filmMakeArtifact(r, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "late" }, validation: valid }, now);
      r.artifacts.push(a); r.calls[0]!.artifactIds.push(a.id); r.state = "NEEDS_ATTENTION";
    }, { background: true, allowInactive: true });
    expect(historical.artifacts[0]?.current).toBe(false); expect(historical.calls[0]?.providerRequestId).toBe("late-receipt");
  });
  it("refuses archived projects for new work but recovers leases without resending submitted requests", async () => {
    const run = await seed("archive"); await store.create(run, randomUUID());
    const sent = await store.change(scope(run), 1, (r) => {
      const c = filmNewCall(r, "synopsis", { operationKey: "one", kind: "text" }, now); c.state = "submitted"; r.calls.push(c);
      r.leaseOwner = "dead-worker"; r.leaseUntil = "2026-12-06T23:59:00.000Z"; r.state = "RUNNING";
    });
    await pool.query("UPDATE project SET status='ARCHIVED',archived_at=clock_timestamp() WHERE id=$1", [run.projectId]);
    await expect(store.change(scope(run), sent.rowVersion, () => undefined, { background: true })).rejects.toMatchObject({ code: "FILM_PROJECT_INACTIVE" });
    const recovered = await store.change(scope(run), sent.rowVersion, (r, ctx) => { expect(ctx.projectActive).toBe(false); filmRecoverExpired(r, now); }, { background: true, allowInactive: true });
    expect(recovered.calls[0]?.state).toBe("unknown"); expect(recovered.state).toBe("NEEDS_ATTENTION"); expect(recovered.leaseOwner).toBeNull();
    expect((await store.get(scope(run)))?.id).toBe(run.id);
  });
  it("discovers canceled pending receipts for read-only recovery without making the run active", async () => {
    const run = await seed("receipt-discovery"); await store.create(run, randomUUID());
    await store.change(scope(run), 1, (r) => {
      const call = filmNewCall(r, "synopsis", { operationKey: "one", kind: "text" }, now);
      call.state = "pending"; call.providerRequestId = "existing-provider-request"; call.checkpoint = { receipt: "persisted" };
      r.calls.push(call); r.state = "CANCELED";
    });
    expect((await store.runnable(now, 50)).map(s => s.runId)).toContain(run.id);
    expect((await store.get(scope(run)))?.state).toBe("CANCELED");
  });
  it("enforces the separate media journal foreign key and immutable upload source", async () => {
    const run = await seed("upload"); await store.create(run, randomUUID());
    const id = randomUUID(), hash = filmHash({ file: "one" });
    const upload = { id, workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id, actorId: run.actorId, inputHash: hash, rowVersion: 1,
      byteSize: 1024, state: "CREATED", packageArtifactId: randomUUID(), manifestHash: "1".repeat(64), unitId: "unit-1" };
    await pool.query("INSERT INTO film_media_upload(id,workspace_id,project_id,run_id,actor_id,idempotency_key,input_hash,row_version,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,1,$8::jsonb)",
      [id, run.workspaceId, run.projectId, run.id, run.actorId, randomUUID(), hash, JSON.stringify(upload)]);
    const changed = { ...upload, rowVersion: 2, unitId: "other-unit" };
    await expect(pool.query("UPDATE film_media_upload SET row_version=2,snapshot=$2::jsonb WHERE id=$1", [id, JSON.stringify(changed)])).rejects.toThrow(/immutable/);
    const progress = { ...upload, rowVersion: 2, state: "UPLOADING", receivedBytes: 512 };
    await expect(pool.query("UPDATE film_media_upload SET row_version=2,snapshot=$2::jsonb WHERE id=$1", [id, JSON.stringify(progress)])).resolves.toMatchObject({ rowCount: 1 });
  });
  it("rechecks continuation provenance under the workspace/project transaction after an intervening adoption", async () => {
    const source = await seed("inheritance-race"); await store.create(source, randomUUID());
    const ready = await store.change(scope(source), 1, (r) => {
      const a = filmMakeArtifact(r, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "original" }, validation: valid }, now);
      r.artifacts.push(a); filmAdoptArtifact(r, a.id, null, "policy_accepted"); r.state = "PAUSED";
    });
    const original = ready.artifacts[0]!, refs = [{ artifactId: original.id, contentHash: original.contentHash }];
    const next = record(source.workspaceId, source.projectId, source.ownerAccountId!, { entry: "continue", sourceRunId: source.id, sourceArtifacts: refs });
    filmInheritArtifacts(next, ready, refs, now);
    await store.change(scope(source), ready.rowVersion, (r) => {
      const a = filmMakeArtifact(r, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "replacement" }, validation: valid }, now);
      r.artifacts.push(a); filmAdoptArtifact(r, a.id, original.id, "policy_accepted");
    });
    await expect(store.create(next, randomUUID())).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    expect(await store.get(scope(next))).toBeNull();
  });
});
