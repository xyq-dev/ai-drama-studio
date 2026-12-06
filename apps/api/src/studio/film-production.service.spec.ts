import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FilmNotSentError, type FilmExecutionRequest, type FilmExecutionResult, type FilmProductionExecutor } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore, runWithStoreCreatorAccess } from "@ai-drama/database";
import { filmAdoptArtifact, filmMakeArtifact } from "@ai-drama/domain";
import { FilmProductionService } from "./film-production.service";

const now = new Date("2026-12-07T00:00:00.000Z");
const valid = { status: "passed" as const, checks: [{ code: "SOURCE", passed: true, message: "来源检查通过" }] };
const result = (request: FilmExecutionRequest): FilmExecutionResult => {
  const kind = request.stage === "cinedance" ? "shot_plan" : request.stage;
  return { outcome: "answered", completeStage: true,
    artifacts: [{ key: ["screenplay", "acting", "shot_plan"].includes(kind) ? `${kind}:1` : kind, kind,
      scope: { episodeNos: [1], sceneIds: [], shotIds: [] }, content: { body: request.stage }, validation: valid,
      dependencies: request.artifacts.map((a) => ({ artifactId: a.id, contentHash: a.contentHash })) }] };
};
function setup(execute: (r: FilmExecutionRequest) => Promise<FilmExecutionResult> = async (r) => result(r), options: { maxCallsPerDay?: number; maxActiveRuns?: number } = {}) {
  const workspaceId = randomUUID(), projectId = randomUUID(); const store = new InMemoryFilmProductionStore(() => now.toISOString());
  const executor: FilmProductionExecutor = { ready: async () => ({ ready: true, blockers: [] }),
    plan: async (r) => ({ operationKey: `${r.stage}:generate`, kind: "text" }), execute: vi.fn(execute) };
  const deps = { workspaceId, store, executor, enabled: true, authorizeStart: vi.fn(async () => undefined), clock: () => now, schedule: () => undefined, limits: options };
  const service = new FilmProductionService(deps);
  const start = (extra: Record<string, unknown> = {}, target = projectId) => service.start(target, { idea: "雨夜便利店", policy: { allowUnpricedCalls: true }, ...extra }, { actorId: "creator", traceId: "test", idempotencyKey: randomUUID() });
  return { workspaceId, projectId, store, executor, service, deps, start };
}
describe("durable film orchestration", () => {
  it("runs all eight stages, skips optional worldbuilding and stops at external video without claiming human approval", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(final.callsUsed).toBe(7);
    expect(final.stages.find((s) => s.key === "worldbuilding")?.state).toBe("skipped");
    expect(final.artifacts.every((a) => a.acceptance === "policy_accepted" && a.adoption?.mode === "policy")).toBe(true);
    expect(final.calls.every((c) => c.artifactIds.length === 1)).toBe(true);
  });
  it("makes only one send when two services race to claim the same run", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { if (r.stage === "synopsis") { started(); await gate; } return result(r); });
    const second = new FilmProductionService(h.deps); const { run } = await h.start();
    const firstDrive = h.service.drive(h.projectId, run.id); await entered;
    await second.drive(h.projectId, run.id); expect(h.executor.execute).toHaveBeenCalledTimes(1);
    release(); await firstDrive; expect(h.executor.execute).toHaveBeenCalledTimes(7);
  });
  it("records an unknown request and refuses resume/rework without sending again", async () => {
    const h = setup(async () => ({ outcome: "unknown", code: "timeout", message: "回执未知" })); const { run } = await h.start();
    await h.service.drive(h.projectId, run.id); await h.service.maintain();
    const state = (await h.service.get(h.projectId, run.id)).run;
    expect(state.state).toBe("NEEDS_ATTENTION"); expect(state.calls[0]?.state).toBe("unknown");
    await expect(h.service.resume(h.projectId, run.id, { expectedVersion: state.rowVersion })).rejects.toMatchObject({ code: "FILM_REQUEST_UNKNOWN" });
    expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("polls a saved receipt without counting or sending the provider call twice", async () => {
    const h = setup(async (r) => r.stage === "synopsis" ? { outcome: "pending", providerRequestId: "request-1", checkpoint: { id: "request-1" } } : result(r));
    h.executor.poll = vi.fn(async (r) => { expect(r.call.providerRequestId).toBe("request-1"); return { ...result(r), providerRequestId: "request-1" }; });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id); await h.service.maintain();
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(final.callsUsed).toBe(7); expect(h.executor.execute).toHaveBeenCalledTimes(7); expect(h.executor.poll).toHaveBeenCalledTimes(1);
  });
  it("keeps a cancellation's late result as history and starts no downstream call", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { started(); await gate; return result(r); }); const { run } = await h.start();
    const drive = h.service.drive(h.projectId, run.id); await entered;
    const current = (await h.service.get(h.projectId, run.id)).run;
    await h.service.cancel(h.projectId, run.id, { expectedVersion: current.rowVersion }); release(); await drive;
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("CANCELED"); expect(final.calls[0]?.state).toBe("answered");
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false); expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("replays a start before invoking authorization or providers again", async () => {
    const h = setup(); const context = { actorId: "creator", traceId: "test", idempotencyKey: "same-start" }, body = { idea: "story" };
    const first = await h.service.start(h.projectId, body, context), second = await h.service.start(h.projectId, body, context);
    expect(second.created).toBe(false); expect(second.run.id).toBe(first.run.id); expect(h.deps.authorizeStart).toHaveBeenCalledTimes(1);
    await expect(h.service.start(h.projectId, { idea: "other" }, context)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
  it("checks workspace daily quota atomically across different projects", async () => {
    const h = setup(async (r) => result(r), { maxActiveRuns: 2, maxCallsPerDay: 1 });
    const first = await h.start(), secondProject = randomUUID(), second = await h.start({}, secondProject);
    const other = new FilmProductionService(h.deps);
    await Promise.all([h.service.drive(h.projectId, first.run.id), other.drive(secondProject, second.run.id)]);
    expect(h.executor.execute).toHaveBeenCalledTimes(1);
    expect([...h.store.runs.values()].flatMap((r) => r.calls).filter((c) => c.state === "answered")).toHaveLength(1);
    expect([...h.store.runs.values()].every((r) => r.state === "NEEDS_ATTENTION")).toBe(true);
  });
  it("serializes simultaneous adoption edits by row version", async () => {
    const h = setup(); const { run } = await h.start(); const scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
    const edits = await Promise.allSettled([h.store.change(scope, 1, (r) => { r.state = "PAUSED"; }), h.store.change(scope, 1, (r) => { r.state = "CANCELED"; })]);
    expect(edits.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect(edits.find((e) => e.status === "rejected")).toMatchObject({ reason: { code: "VERSION_CONFLICT" } });
  });
  it("bounds failed structure retries and retains the actual provider receipts", async () => {
    const h = setup(async (r) => ({ outcome: "answered", completeStage: true, artifacts: [{ key: r.stage, kind: r.stage, content: {}, validation: { status: "failed", checks: [{ code: "BAD", passed: false, message: "bad" }] } }] }));
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("NEEDS_ATTENTION"); expect(final.calls).toHaveLength(3); expect(final.calls.every((c) => c.state === "answered")).toBe(true);
    expect(final.artifacts.every((a) => !a.current)).toBe(true);
  });
  it("resumes a saved paused response without resending its provider operation", async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { if (r.stage === "synopsis") { started(); await gate; } return result(r); });
    const { run } = await h.start(), driving = h.service.drive(h.projectId, run.id); await entered;
    const latest = (await h.service.get(h.projectId, run.id)).run;
    await h.service.pause(h.projectId, run.id, { expectedVersion: latest.rowVersion }); release(); await driving;
    const paused = (await h.service.get(h.projectId, run.id)).run;
    expect(paused.artifacts[0]?.current).toBe(false);
    await h.service.resume(h.projectId, run.id, { expectedVersion: paused.rowVersion }); await h.service.drive(h.projectId, run.id);
    expect((await h.service.get(h.projectId, run.id)).run.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(h.executor.execute).toHaveBeenCalledTimes(7);
  });
  it("does not send an unpriced request without explicit one-run permission", async () => {
    const h = setup(); const { run } = await h.start({ policy: { allowUnpricedCalls: false } });
    await h.service.drive(h.projectId, run.id);
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect((await h.service.get(h.projectId, run.id)).run.blockers[0]?.code).toBe("FILM_BUDGET_REQUIRED");
  });
  it("counts resumed work against the active run cap", async () => {
    const h = setup(); const first = await h.start();
    await h.service.pause(h.projectId, first.run.id, { expectedVersion: first.run.rowVersion });
    await h.start({}, randomUUID());
    const paused = (await h.service.get(h.projectId, first.run.id)).run;
    await expect(h.service.resume(h.projectId, first.run.id, { expectedVersion: paused.rowVersion })).rejects.toMatchObject({ code: "FILM_RUN_ACTIVE" });
  });
  it("retains a receipt after ownership revocation but never adopts it or sends downstream", async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { started(); await gate; return { ...result(r), providerRequestId: "late-owned-call" }; });
    const owner = randomUUID(); h.store.projectOwners.set(h.projectId, owner);
    const { run } = await runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: owner, actorId: "creator" }, () => h.start());
    const driving = h.service.drive(h.projectId, run.id); await entered;
    h.store.projectOwners.set(h.projectId, randomUUID()); release(); await driving;
    const final = h.store.runs.get(run.id)!;
    expect(final.calls[0]).toMatchObject({ state: "answered", providerRequestId: "late-owned-call" });
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false);
    expect(final.state).toBe("NEEDS_ATTENTION"); expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("preserves malformed returned receipts and stops after the bounded correction budget", async () => {
    const h = setup(async () => ({ outcome: "answered", completeStage: true, providerRequestId: `receipt-${randomUUID()}`,
      artifacts: [{ key: "bad", kind: "synopsis", content: {}, validation: { status: "passed", checks: [] } }] }));
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.calls).toHaveLength(3); expect(final.calls.every((call) => call.state === "answered" && !!call.providerRequestId)).toBe(true);
    expect(final.artifacts).toEqual([]); expect(final.state).toBe("NEEDS_ATTENTION");
  });
  it("keeps history readable with the feature flag off and issues no new calls", async () => {
    const h = setup(); const { run } = await h.start(); h.deps.enabled = false;
    await h.service.drive(h.projectId, run.id); await h.service.maintain();
    expect((await h.service.get(h.projectId, run.id)).run.id).toBe(run.id);
    await expect(h.start()).rejects.toMatchObject({ code: "FILM_DISABLED" }); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it("unfreezes a definitely-unsent preflight without spending quota or pretending an unknown send was rejected", async () => {
    const h = setup(async () => { throw new FilmNotSentError("FILM_MODEL_LOCK_MISSING", "配置未锁定，未调用供应商。"); });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const blocked = (await h.service.get(h.projectId, run.id)).run;
    expect(blocked.callsUsed).toBe(0); expect(blocked.calls[0]).toMatchObject({ state: "rejected", errorCode: "FILM_NOT_SENT", checkpoint: { reasonCode: "FILM_MODEL_LOCK_MISSING" } });
    h.executor.execute = vi.fn(async (r) => result(r));
    await h.service.resume(h.projectId, run.id, { expectedVersion: blocked.rowVersion }); await h.service.drive(h.projectId, run.id);
    expect((await h.service.get(h.projectId, run.id)).run.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect((await h.service.get(h.projectId, run.id)).run.callsUsed).toBe(7);
  });
  it("creates a fresh rework generation distinct from the inherited source generation", async () => {
    const h = setup(); const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const source = (await h.service.get(h.projectId, run.id)).run.artifacts.find((a) => a.kind === "treatment")!;
    const next = await h.start({ entry: "rework", idea: "只改第一集", sourceRunId: run.id,
      sourceArtifacts: [{ artifactId: source.id, contentHash: source.contentHash }], scope: { episodeNos: [1] } });
    expect(next.run.generation).toBe(2); expect(next.run.currentStage).toBe("treatment");
    expect(next.run.artifacts.every((a) => a.generation === 1)).toBe(true);
  });
  it.each(["disabled", "paused", "canceled"] as const)("collects only an existing receipt while %s, saving history without any new send/adoption", async (mode) => {
    const h = setup(async () => ({ outcome: "pending", providerRequestId: "original-request", checkpoint: { receipt: "saved" } }));
    h.executor.poll = vi.fn(async (request) => { expect(request.call.providerRequestId).toBe("original-request"); return { ...result(request), providerRequestId: "original-request" }; });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const submitted = (await h.service.get(h.projectId, run.id)).run;
    if (mode === "disabled") h.deps.enabled = false;
    else if (mode === "paused") await h.service.pause(h.projectId, run.id, { expectedVersion: submitted.rowVersion });
    else await h.service.cancel(h.projectId, run.id, { expectedVersion: submitted.rowVersion });
    await h.service.maintain(); await h.service.maintain();
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(h.executor.execute).toHaveBeenCalledTimes(1); expect(h.executor.poll).toHaveBeenCalledTimes(1); expect(final.callsUsed).toBe(1);
    expect(final.calls[0]).toMatchObject({ state: "answered", providerRequestId: "original-request" });
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false); expect(final.artifacts[0]?.adoption).toBeNull();
    expect(final.currentStage).toBe("synopsis"); expect(final.state).toBe(mode === "disabled" ? "NEEDS_ATTENTION" : mode === "paused" ? "PAUSED" : "CANCELED");
  });
  it("rechecks inherited source versions atomically at creation, after the service prepared a snapshot", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, source = before.artifacts.find(a => a.kind === "synopsis")!;
    const create = h.store.create.bind(h.store);
    vi.spyOn(h.store, "create").mockImplementationOnce(async (...args) => {
      await h.store.change({ workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id }, null, (r) => {
        const a = filmMakeArtifact(r, "synopsis", { key: source.key, kind: source.kind, content: { body: "newest" }, scope: source.scope, validation: valid }, now.toISOString());
        r.artifacts.push(a); filmAdoptArtifact(r, a.id, source.id, "policy_accepted");
      });
      return create(...args);
    });
    await expect(h.start({ entry: "continue", sourceRunId: run.id, sourceArtifacts: [{ artifactId: source.id, contentHash: source.contentHash }] })).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    expect(h.store.runs.size).toBe(1);
  });
  it("continues only a newly adopted external frame/prompt, keeping duplicate and canceled receipts out of new work", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, source = before.artifacts.find(a => a.kind === "shot_plan")!;
    const draft = { key: "frame:shot1", kind: "frame", content: { shotId: "shot1", fixture: "frame1" }, validation: valid,
      scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] }, dependencies: [{ artifactId: source.id, contentHash: source.contentHash }] };
    const replaced = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation, artifacts: [draft] });
    expect(replaced.state).toBe("RUNNING"); expect(replaced.currentStage).toBe("cinedance");
    const replay = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: replaced.rowVersion, expectedGeneration: replaced.generation, artifacts: [draft] });
    expect(replay.artifacts.filter(a => a.key === draft.key)).toHaveLength(1);
    const canceled = (await h.service.cancel(h.projectId, run.id, { expectedVersion: replay.rowVersion })).run;
    const late = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: canceled.rowVersion, expectedGeneration: canceled.generation,
      artifacts: [{ ...draft, content: { shotId: "shot1", fixture: "late-frame" } }] });
    expect(late.state).toBe("CANCELED"); expect(late.artifacts.at(-1)).toMatchObject({ current: false, stale: true });
  });
});
