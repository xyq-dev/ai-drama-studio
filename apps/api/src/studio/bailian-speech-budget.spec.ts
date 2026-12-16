import { randomUUID } from "node:crypto";
import { JobPersistenceService, PersistenceError } from "@ai-drama/database";
import { describe, expect, it, vi } from "vitest";
import type { MembershipStore } from "../membership/membership-store";
import { reserveBailianSpeech } from "./bailian-speech-budget";

const workspace = randomUUID(), accountId = randomUUID();
const input = { actorId: "creator:" + accountId, projectId: randomUUID(), key: randomUUID(),
  requestHash: "a".repeat(64), sample: false, characters: 56 };
function setup(used = 0) {
  const query = vi.fn(async () => ({ rows: [{ used }] }));
  const jobs = {
    runIdempotent: vi.fn(async (_scope: object, status: number, run: (client: unknown) => Promise<unknown>) =>
      ({ replayed: false, status, body: await run({ query }) })),
  };
  const reserve = vi.fn<MembershipStore["reserve"]>().mockResolvedValue({ ok: true, holdId: "hold", replay: false });
  const noteRun = vi.fn<MembershipStore["noteRun"]>().mockResolvedValue();
  const authorize = reserveBailianSpeech(workspace, jobs as unknown as Pick<JobPersistenceService, "runIdempotent">,
    { reserve, noteRun }, 2);
  return { authorize, reserve, noteRun, jobs, query };
}

describe("Bailian request and creator quota reservation", () => {
  it("locks a workspace window before reserving voice under the same transaction, then settles by task", async () => {
    const { authorize, reserve, noteRun, query, jobs } = setup(1);
    const settle = await authorize(input);
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("pg_advisory_xact_lock"), [expect.stringContaining(workspace)]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining("INTERVAL '24 hours'"), [workspace, "studio.bailian-speech.v1"]);
    expect(jobs.runIdempotent).toHaveBeenCalledWith(expect.objectContaining({
      actorId: input.actorId, workspaceId: workspace, key: input.key, requestHash: input.requestHash,
    }), 202, expect.any(Function));
    expect(reserve).toHaveBeenCalledWith(workspace, expect.objectContaining({
      accountId, feature: "voice", projectId: input.projectId, idempotencyKey: input.key, operation: "studio.bailian-speech.v1",
    }), { query });
    await settle("unknown");
    expect(noteRun).toHaveBeenCalledWith({ runId: reserve.mock.calls[0]?.[1].taskKey, outcome: "unknown" });
  });
  it("enforces the cap also for samples by the owner and rejects actors without a login", async () => {
    const { authorize, reserve, jobs } = setup(2);
    await expect(authorize({ ...input, actorId: "open" })).rejects.toMatchObject({ status: 403 });
    expect(jobs.runIdempotent).not.toHaveBeenCalled();
    await expect(authorize({ ...input, actorId: "server-owner", sample: true })).rejects.toMatchObject({ status: 429 });
    await expect(authorize(input)).rejects.toMatchObject({ status: 429 });
    expect(reserve).not.toHaveBeenCalled();
  });
  it("refuses a missing membership subsystem, exhausted quota and replayed holds", async () => {
    const { authorize, reserve } = setup();
    reserve.mockResolvedValueOnce({ ok: true, skipped: true })
      .mockResolvedValueOnce({ ok: false, code: "MEMBERSHIP_REQUIRED", message: "请先开通会员" })
      .mockResolvedValueOnce({ ok: true, holdId: "hold", replay: true });
    for (const status of [503, 403, 409]) await expect(authorize(input)).rejects.toMatchObject({ status });
  });
  it("rejects a prior dispatch even on a changed body or an in-progress request", async () => {
    const { authorize, jobs, reserve } = setup();
    jobs.runIdempotent.mockResolvedValueOnce({ status: 202, body: {}, replayed: true })
      .mockRejectedValueOnce(new PersistenceError("IDEMPOTENCY_KEY_REUSED", "private"))
      .mockRejectedValueOnce(new PersistenceError("IDEMPOTENCY_IN_PROGRESS", "private"));
    for (let index = 0; index < 3; index++)
      await expect(authorize(input)).rejects.toMatchObject({ status: 409, code: "BAILIAN_SPEECH_DUPLICATE" });
    expect(reserve).not.toHaveBeenCalled();
  });
});
