import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  DEFAULT_DUBBING_STRATEGIES, DUBBING_SAMPLE_TEXT, dubbingCostSchema, dubbingStrategiesSchema, dubbingVoiceEditSchema,
  type DubbingEngineId,
} from "@ai-drama/contracts";

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const fileSchema = z.object({
  revision: z.number().int().nonnegative(),
  defaultEngine: z.enum(["kokoro", "bailian"]).nullable(),
  strategies: dubbingStrategiesSchema,
  // Old settings allowed up to 100. The task store supports at most 40 lines.
  cost: dubbingCostSchema.extend({ perTaskLimit: z.number().int().min(1).max(100).transform(n => Math.min(n, 40)) }),
  voices: z.array(dubbingVoiceEditSchema).max(80),
  sampleText: z.string().trim().min(1).max(80),
}).strict();
export type DubbingDirectorFile = z.infer<typeof fileSchema>;

export const EMPTY_DIRECTOR_FILE: DubbingDirectorFile = {
  revision: 0,
  defaultEngine: null,
  strategies: DEFAULT_DUBBING_STRATEGIES,
  cost: { confirmBeforePaid: true, showBatchPreview: true, unavailable: "pause", perTaskLimit: 20 },
  voices: [],
  sampleText: DUBBING_SAMPLE_TEXT,
};

export class DubbingDirectorStore {
  private chain: Promise<unknown> = Promise.resolve();
  private memory: DubbingDirectorFile | null = null;

  constructor(private readonly file: string | null) {}

  static beside(modelAdminConfigPath: string | null): DubbingDirectorStore {
    if (!modelAdminConfigPath) return new DubbingDirectorStore(null);
    return new DubbingDirectorStore(join(dirname(modelAdminConfigPath), "dubbing-director.json"));
  }

  read(): Promise<DubbingDirectorFile> {
    return this.enqueue(() => this.load());
  }

  async update(expected: number, change: (current: DubbingDirectorFile) => DubbingDirectorFile): Promise<DubbingDirectorFile> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (current.revision !== expected) {
        throw Object.assign(new Error("配置已更新，请重新读取后再保存。"), { status: 409, code: "DUBBING_DIRECTOR_CONFLICT" });
      }
      const next = fileSchema.parse({ ...change(current), revision: current.revision + 1 });
      await this.persist(next);
      return next;
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.chain.then(work, work);
    this.chain = turn.then(() => undefined, () => undefined);
    return turn;
  }

  private async load(): Promise<DubbingDirectorFile> {
    if (!this.file) return this.memory ?? EMPTY_DIRECTOR_FILE;
    try {
      const handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const parsed = fileSchema.parse(JSON.parse(await handle.readFile("utf8")));
        return parsed;
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_DIRECTOR_FILE;
      throw Object.assign(new Error("配音导演配置无法读取。"), { status: 503, code: "DUBBING_DIRECTOR_STORAGE" });
    }
  }

  private async persist(next: DubbingDirectorFile) {
    if (!this.file) {
      this.memory = next;
      return;
    }
    await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.file + ".lock";
    const handle = await fs.open(lock, CREATE, 0o600).catch(error => {
      if (error.code !== "EEXIST") throw error;
      throw Object.assign(new Error("其他管理员正在保存，请重新读取后再保存。"), { status: 409, code: "DUBBING_DIRECTOR_CONFLICT" });
    });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      // A different API process may have committed since update() read its snapshot.
      if ((await this.load()).revision !== next.revision - 1) {
        throw Object.assign(new Error("配置已更新，请重新读取后再保存。"), { status: 409, code: "DUBBING_DIRECTOR_CONFLICT" });
      }
      await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
      await fs.rename(temporary, this.file);
    } catch (error) {
      await fs.unlink(temporary).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
      await fs.unlink(lock).catch(() => undefined);
    }
  }
}

export type { DubbingEngineId };
