import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KokoroGate } from "./kokoro-gate";

describe("Kokoro gate", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

  it("rejects an already cancelled request without entering the queue", async () => {
    let called = false;
    await expect(new KokoroGate().run(async () => { called = true; }, AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled" });
    expect(called).toBe(false);
  });

  it("runs one synthesis at a time across two gate instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kokoro-gate-"));
    dirs.push(dir);
    const lock = join(dir, "kokoro.lock");
    const first = new KokoroGate(lock);
    const second = new KokoroGate(lock);
    let active = 0;
    let peak = 0;
    const work = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 40));
      active -= 1;
      return "ok";
    };
    const results = await Promise.all([first.run(work), second.run(work)]);
    expect(results).toEqual(["ok", "ok"]);
    expect(peak).toBe(1);
  });

  it("cancels a queued turn before it starts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kokoro-gate-"));
    dirs.push(dir);
    const gate = new KokoroGate(join(dir, "kokoro.lock"));
    let started = 0;
    const running = gate.run(async () => {
      started += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    const controller = new AbortController();
    const queued = gate.run(async () => { started += 1; }, controller.signal);
    controller.abort();
    await running;
    await expect(queued).rejects.toMatchObject({ code: "cancelled" });
    expect(started).toBe(1);
  });
});
