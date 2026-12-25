import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writingQuotaUpdateSchema, type WritingQuotaSettings } from "@ai-drama/contracts";
import { WritingQuota, writingAvailability } from "./writing-quota";

const dirs: string[] = [];
const initial: WritingQuotaSettings = { mode: "fixed", maxCallsPerDay: 30, maxActiveRuns: 1, warningPercent: 80 };
const update = { ...initial, mode: "unlimited" as const, expectedRevision: 0, maxActiveRuns: 2 };
const snapshot = { asOf: "2026-12-25T07:10:00.000Z", used: 27, activeRuns: 0, nextReleaseCount: 2,
  nextReleaseAt: "2026-12-25T09:00:00.001Z", readyAt: "2026-12-25T12:42:00.001Z", breakdown: [{ kind: "auto_creation", count: 27 }] };

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "ads-quota-"));
  dirs.push(dir);
  await chmod(dir, 0o700);
  const path = join(dir, "models.enc");
  const masterKey = randomBytes(32);
  const usage = vi.fn(async (settings: WritingQuotaSettings, required: number) => ({
    ...snapshot, readyAt: settings.mode === "fixed" && required > 3 ? snapshot.readyAt : null,
  }));
  const writer = async () => ({ provider: "ff-api", model: "example-model", secret: "test-never-visible" });
  const open = (workspace = "studio") => new WritingQuota({ path, masterKey }, workspace, initial, usage, writer);
  return { open, usage, dir };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe.skipIf(process.platform === "win32")("workspace writing quota", () => {
  it("inherits the existing limits without initializing files or exposing keys and history to creators", async () => {
    const { open, dir, usage } = await fixture();
    const view = await open().view();
    expect(view).toMatchObject({ revision: 0, settings: initial, usage: snapshot, history: [] });
    expect(JSON.stringify(view)).not.toContain("test-never-visible");
    expect(await readdir(dir)).toEqual([]);
    expect(await writingAvailability(initial, 6, usage)).toEqual({
      mode: "fixed", remainingCalls: 3, requiredCalls: 6, activeRuns: 0, readyAt: snapshot.readyAt,
    });
  });
  it("changes mode immediately across readers and preserves the rolling counter and last fixed value", async () => {
    const { open, dir, usage } = await fixture();
    const a = open(), b = open();
    const view = await a.save(update, "operator-a");
    expect(view.history[0]).toMatchObject({ actor: "operator-a", revision: 1, before: initial, after: view.settings });
    expect(await b.settings()).toEqual(view.settings);
    expect(await writingAvailability(view.settings, 6, usage)).toMatchObject({ remainingCalls: null, mode: "unlimited" });
    expect((await open("other").view()).revision).toBe(0);
    const restored = await b.save({ ...initial, expectedRevision: 1, warningPercent: null }, "operator-b");
    expect(restored.usage.used).toBe(27);
    expect(restored.history.map(x => x.revision)).toEqual([2, 1]);
    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    const saved = join(dir, files.find(file => file.endsWith(".enc"))!);
    expect(await readFile(saved, "utf8")).not.toContain("operator-a");
    await unlink(saved);
    await expect(open().settings()).rejects.toMatchObject({ status: 503 });
  });
  it("refuses stale and concurrent writes, with no new audit on usage read failure", async () => {
    const { open, dir, usage } = await fixture();
    usage.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(open().save(update, "first")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
    const results = await Promise.allSettled(["first", "second"].map(who => open().save(update, who)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    await expect(open().save(update, "stale")).rejects.toMatchObject({ status: 409 });
    expect((await open().view()).history).toHaveLength(1);
  });
  it("rejects hidden sentinels and invalid parameters even in unlimited mode", () => {
    for (const field of [{ maxCallsPerDay: 0 }, { maxCallsPerDay: 501 }, { maxActiveRuns: 0 }, { maxActiveRuns: 11 },
      { maxActiveRuns: 2.5 }, { warningPercent: 35 }, { defaultProvider: "ff-api" }, { mode: "other" }, { expectedRevision: -1 }]) {
      expect(writingQuotaUpdateSchema.safeParse({ ...update, ...field }).success).toBe(false);
    }
  });
});
