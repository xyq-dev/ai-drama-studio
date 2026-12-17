import { createHash } from "node:crypto";
import type { DubbingEngineId } from "@ai-drama/contracts";
import type { SpeechResult } from "./speech.service";

type Entry = { digest: string; expires: number; bytes: number; result: SpeechResult };
export type ReplyScope = { accountId: string; projectId: string };

// A short-lived retry buffer. Billing deduplication remains in the provider ledger.
export class DubbingReplies {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<string>();
  private bytes = 0;

  constructor(private readonly maxBytes = 16 * 1024 * 1024, private readonly maxEntries = 32) {}

  private remove(key: string) {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  async run(scope: ReplyScope, engine: DubbingEngineId, id: string, input: unknown, generate: () => Promise<SpeechResult>): Promise<SpeechResult> {
    const key = JSON.stringify([scope.accountId, scope.projectId, engine, id]);
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const now = Date.now();
    for (const [k, value] of this.entries) if (value.expires <= now) this.remove(k);
    const previous = this.entries.get(key);
    if (previous?.digest === digest) return previous.result;
    if (previous || this.pending.has(key)) return { status: 409, body: { error: {
      code: "DUBBING_KEY_CONFLICT", message: "该请求编号正在处理或已用于不同内容，请核对任务状态。",
    } } };
    if (this.pending.size >= this.maxEntries) return { status: 429, body: { error: {
      code: "DUBBING_BUSY", message: "配音请求较多，请稍后再试。",
    } } };
    this.pending.add(key);
    try {
      const result = await generate();
      if (result.status === 200 && Buffer.isBuffer(result.body) && result.body.length <= this.maxBytes) {
        const bytes = result.body.length;
        while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
          this.remove(this.entries.keys().next().value!);
        }
        this.entries.set(key, { digest, expires: Date.now() + 120_000, bytes, result });
        this.bytes += bytes;
      }
      return result;
    } finally {
      this.pending.delete(key);
    }
  }
}
