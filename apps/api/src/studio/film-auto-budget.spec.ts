import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type FilmProductionExecutor } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { filmNewCall } from "@ai-drama/domain";
import { FilmProductionService } from "./film-production.service";

function setup() {
  const workspaceId = randomUUID(), projectId = randomUUID(), store = new InMemoryFilmProductionStore();
  const sent = vi.fn(), settle = vi.fn(async () => undefined);
  const profile = { configVersion: "provider-lock-1", maximumAmount: "20.00", maxCalls: 100, currency: "CNY" as const };
  const executor: FilmProductionExecutor = {
    ready: async () => ({ ready: true, blockers: [] }),
    plan: async () => ({ operationKey: "video:s1", kind: "video", maximumAmount: "1.00000001", currency: "CNY" }),
    execute: async () => { sent(); return { outcome: "unknown", code: "TIMEOUT", message: "未收到回执" }; },
  };
  const service = new FilmProductionService({ workspaceId, store, executor, enabled: true, autoVideo: profile, settleOperation: settle,
    authorizeStart: async () => undefined, schedule: () => undefined });
  const context = { actorId: "server-owner", traceId: "auto", idempotencyKey: randomUUID() };
  const policy = { autoVideo: true, autoConfigVersion: profile.configVersion, maximumAmount: "1", maxCalls: 100 };
  const start = () => service.start(projectId, { policy }, context);
  return { service, projectId, sent, policy, start, settle };
}
describe("automatic episode budget", () => {
  it("supports original stories, pins a stable seed and rejects stale preflight or unpriced starts", async () => {
    const { service, policy, start, sent } = setup();
    expect(await service.preflight({ policy })).toEqual({ ready: true });
    await expect(service.preflight({ policy: { ...policy, autoConfigVersion: "old" } })).rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    await expect(service.preflight({ policy: { ...policy, allowUnpricedCalls: true } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const { run } = await start();
    expect(run.input.idea).toContain("创意种子");
    expect((await start()).run.id).toBe(run.id);
    expect(sent).not.toHaveBeenCalled();
    expect(() => filmNewCall(run, "postprocess", { operationKey: "video:1", kind: "video", maximumAmount: "0", currency: "CNY" }, run.createdAt)).toThrow();
  });
  it("stops before overspend, retains the original policy and refuses replay of a lost receipt", async () => {
    const { service, projectId, start, sent, settle } = setup();
    const { run } = await start();
    await service.drive(projectId, run.id);
    const frozen = (await service.get(projectId, run.id)).run;
    expect(frozen.blockers[0]?.code).toBe("FILM_MONEY_BUDGET_EXCEEDED");
    expect(sent).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    const update = { maximumAmount: "1.00000001", maxCalls: 100, expectedVersion: frozen.rowVersion };
    const { run: revised } = await service.budget(projectId, run.id, update);
    expect(revised.input).toEqual(run.input);
    expect(revised.budgetRevisions).toHaveLength(1);
    await expect(service.budget(projectId, run.id, update)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await service.resume(projectId, run.id, { expectedVersion: revised.rowVersion });
    await Promise.all([service.drive(projectId, run.id), service.drive(projectId, run.id)]);
    const { run: stopped } = await service.get(projectId, run.id);
    expect(stopped.callsUsed).toBe(1);
    expect(settle).toHaveBeenCalledExactlyOnceWith(stopped.calls.at(-1)!.clientRequestKey, "unknown");
    expect(sent).toHaveBeenCalledTimes(1);
    await expect(service.resume(projectId, run.id, { expectedVersion: stopped.rowVersion })).rejects.toMatchObject({ code: "FILM_REQUEST_UNKNOWN" });
    await expect(service.budget(projectId, run.id, { ...update, expectedVersion: stopped.rowVersion })).rejects.toMatchObject({ code: "FILM_BUDGET_LOCKED" });
  });
});
