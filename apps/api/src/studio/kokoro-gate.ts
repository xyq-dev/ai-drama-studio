import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const STALE_MS = 90_000;

export class KokoroGateError extends Error {
  constructor(readonly code: "cancelled" | "timeout" | "busy") {
    super(code);
    this.name = "KokoroGateError";
  }
}

/**
 * One Kokoro synthesis for the whole machine. The lock file is shared by every API process.
 * An in-process counter is not enough when more than one process is running.
 */
export class KokoroGate {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly lockPath = join(tmpdir(), "ai-drama-kokoro.lock"), private readonly staleMs = STALE_MS) {}

  async run<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, timeoutMs = 60_000): Promise<T> {
    if (signal?.aborted) throw new KokoroGateError("cancelled");
    const controller = new AbortController();
    let reason: "cancelled" | "timeout" | null = null;
    const onAbort = () => { reason = reason ?? "cancelled"; controller.abort(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const turn = this.chain.then(() => this.exclusive(work, controller, timeoutMs, () => { reason = reason ?? "timeout"; controller.abort(); }, () => reason));
    this.chain = turn.then(() => undefined, () => undefined);
    try {
      return await turn;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async exclusive<T>(
    work: (signal: AbortSignal) => Promise<T>, controller: AbortController, timeoutMs: number,
    timeOut: () => void, reason: () => "cancelled" | "timeout" | null,
  ): Promise<T> {
    if (controller.signal.aborted) throw new KokoroGateError(reason() ?? "cancelled");
    const handle = await this.acquire(controller.signal);
    const timer = setTimeout(timeOut, timeoutMs);
    try {
      return await work(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw new KokoroGateError(reason() ?? "cancelled");
      throw error;
    } finally {
      clearTimeout(timer);
      await handle.close();
      await fs.unlink(this.lockPath).catch(() => undefined);
    }
  }

  private async acquire(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const handle = await fs.open(this.lockPath, CREATE, 0o600);
        await handle.writeFile(String(process.pid));
        return handle;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const stat = await fs.stat(this.lockPath).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > this.staleMs) {
          await fs.unlink(this.lockPath).catch(() => undefined);
          continue;
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    }
    throw new KokoroGateError("cancelled");
  }
}
