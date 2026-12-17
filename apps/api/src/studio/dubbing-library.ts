import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { DubbingEngineId } from "@ai-drama/contracts";

const voiceSchema = z.object({
  characterId: z.string().min(1).max(80),
  engine: z.enum(["kokoro", "bailian"]),
  model: z.string().min(1).max(80),
  voiceId: z.string().min(1).max(64),
  speed: z.number().min(0.7).max(1.4),
  instruction: z.string().max(500).default(""),
  locked: z.boolean(),
  updatedAt: z.string(),
}).strict();
// Keep episodeCues keys intact, including the shot revision and escaped 160-character dialogue.
export const dubbingLineIdSchema = z.string().min(1).max(512);
const takeSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  episodeId: z.string().max(80),
  shotId: z.string().max(80),
  lineId: dubbingLineIdSchema,
  characterId: z.string().max(80),
  engine: z.enum(["kokoro", "bailian", "import"]),
  model: z.string().max(80),
  voiceId: z.string().max(64),
  adopted: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
}).strict();
export type DubbingVoiceRecord = z.infer<typeof voiceSchema>;
export type DubbingTakeRecord = z.infer<typeof takeSchema>;
export const DUBBING_MAX_WAV_BYTES = 44 + 48_000 * 120;

/** Browser imports are normalized to the same mono PCM16 WAV layout as the two synthesizers. */
export function validDubbingUpload(wav: Buffer) {
  return Buffer.isBuffer(wav) && wav.length > 44 && wav.length <= DUBBING_MAX_WAV_BYTES && wav.length % 2 === 0
    && wav.toString("latin1", 0, 4) === "RIFF" && wav.readUInt32LE(4) === wav.length - 8
    && wav.toString("latin1", 8, 16) === "WAVEfmt " && wav.readUInt32LE(16) === 16
    && wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 24_000
    && wav.readUInt32LE(28) === 48_000 && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16
    && wav.toString("latin1", 36, 40) === "data" && wav.readUInt32LE(40) === wav.length - 44;
}

export function dubbingDurationMs(wav: Buffer) {
  return Math.max(1, Math.round((wav.length - 44) / 48));
}

export interface DubbingJobLine {
  lineId: string;
  text: string;
  voiceId: string;
  speed: number;
  /** Frozen with the line. Older file-library batches may have no direction. */
  instruction?: string;
  characterId: string;
  episodeId?: string;
  shotId?: string;
  speechKey?: string;
  status: "pending" | "done" | "failed" | "skipped";
  /** open: safe to send. submitted: a paid call may exist. unarchived: do not send again. */
  billing?: "open" | "submitted" | "unarchived";
  error?: string;
  takeId?: string;
}
export interface DubbingJobRecord {
  id: string;
  projectId: string;
  engine: DubbingEngineId;
  model: string;
  idempotencyKey: string;
  status: "queued" | "running" | "done" | "partial" | "cancelled" | "failed";
  lines: DubbingJobLine[];
  createdAt: string;
  leaseExpiresAt?: string;
  /** True when queued or running and the execution lease has expired. */
  detached?: boolean;
}

interface Bucket {
  voices: DubbingVoiceRecord[];
  takes: DubbingTakeRecord[];
  audio: Map<string, Buffer>;
  jobs: DubbingJobRecord[];
}

function safe(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Account-scoped server copies of character voices, adopted takes and batch jobs. */
export class DubbingLibrary {
  private readonly memory = new Map<string, Bucket>();

  constructor(private readonly root: string | null) {}

  async voices(accountId: string, projectId: string) {
    return [...(await this.bucket(accountId, projectId)).voices];
  }

  async saveVoice(accountId: string, projectId: string, input: Omit<DubbingVoiceRecord, "updatedAt">) {
    const voice = voiceSchema.parse({ ...input, updatedAt: new Date().toISOString() });
    const bucket = await this.bucket(accountId, projectId);
    bucket.voices = [...bucket.voices.filter(item => item.characterId !== voice.characterId), voice];
    await this.persist(accountId, projectId, bucket);
    return voice;
  }

  async takes(accountId: string, projectId: string) {
    return (await this.bucket(accountId, projectId)).takes.map(item => ({ ...item }));
  }

  async adopt(accountId: string, projectId: string, input: Omit<DubbingTakeRecord, "id" | "projectId" | "checksum" | "createdAt"> & { speechKey?: string }, wav: Buffer) {
    if (wav.length <= 44 || wav.length > DUBBING_MAX_WAV_BYTES) throw Object.assign(new Error("录音文件无效。"), { status: 400, code: "DUBBING_TAKE_INVALID" });
    const bucket = await this.bucket(accountId, projectId);
    const take = { ...input };
    delete take.speechKey;
    const record = takeSchema.parse({
      ...take, id: randomUUID(), projectId, durationMs: dubbingDurationMs(wav),
      checksum: createHash("sha256").update(wav).digest("hex"), createdAt: new Date().toISOString(),
    });
    if (record.adopted) {
      for (const prior of bucket.takes) if (prior.lineId === record.lineId) prior.adopted = false;
    }
    bucket.takes.push(record);
    bucket.audio.set(record.id, Buffer.from(wav));
    await this.persist(accountId, projectId, bucket);
    return record;
  }

  async selectTake(accountId: string, projectId: string, id: string, lineId: string) {
    const bucket = await this.bucket(accountId, projectId);
    const record = bucket.takes.find(item => item.id === id && item.lineId === lineId && item.projectId === projectId);
    if (!record || !bucket.audio.has(id)) return null;
    for (const item of bucket.takes) if (item.lineId === lineId) item.adopted = item.id === id;
    await this.persist(accountId, projectId, bucket);
    return { ...record };
  }

  async readTake(accountId: string, projectId: string, id: string) {
    const bucket = await this.bucket(accountId, projectId);
    const record = bucket.takes.find(item => item.id === id);
    const wav = record && bucket.audio.get(id);
    return record && wav ? { record, wav } : null;
  }

  async jobs(accountId: string, projectId: string) {
    return (await this.bucket(accountId, projectId)).jobs.map(cloneJob);
  }

  async findJob(accountId: string, projectId: string, key: string) {
    const job = (await this.bucket(accountId, projectId)).jobs.find(item => item.idempotencyKey === key || item.id === key);
    return job ? cloneJob(job) : null;
  }

  private readonly activeProjects = new Set<string>();

  async tryLock(projectId: string) {
    const key = projectId.toLowerCase();
    if (this.activeProjects.has(key)) return null;
    this.activeProjects.add(key);
    return async () => { this.activeProjects.delete(key); };
  }

  async cancelJob(accountId: string, projectId: string, jobId: string) {
    const bucket = await this.bucket(accountId, projectId);
    const job = bucket.jobs.find(item => item.id === jobId);
    if (!job) return null;
    if (job.status === "queued" || job.status === "running") {
      job.status = "cancelled";
      job.leaseExpiresAt = undefined;
      await this.persist(accountId, projectId, bucket);
    }
    return cloneJob(job);
  }

  async touchLease(accountId: string, projectId: string, jobId: string) {
    const bucket = await this.bucket(accountId, projectId);
    const job = bucket.jobs.find(item => item.id === jobId);
    if (job?.status !== "running") return;
    job.leaseExpiresAt = new Date(Date.now() + 20_000).toISOString();
    await this.persist(accountId, projectId, bucket);
  }

  async putJob(accountId: string, projectId: string, job: DubbingJobRecord, reopenCancelled = false) {
    const bucket = await this.bucket(accountId, projectId);
    const index = bucket.jobs.findIndex(item => item.id === job.id);
    const saved = cloneJob(job);
    if (bucket.jobs[index]?.status === "cancelled" && !reopenCancelled) {
      saved.status = "cancelled";
      saved.leaseExpiresAt = undefined;
    }
    if (index >= 0) bucket.jobs[index] = saved;
    else bucket.jobs.push(saved);
    await this.persist(accountId, projectId, bucket);
    return cloneJob(saved);
  }

  private async bucket(accountId: string, projectId: string): Promise<Bucket> {
    const key = safe(accountId) + ":" + safe(projectId);
    const cached = this.memory.get(key);
    if (cached) return cached;
    const loaded = await this.read(accountId, projectId);
    this.memory.set(key, loaded);
    return loaded;
  }

  private async read(accountId: string, projectId: string): Promise<Bucket> {
    const empty = (): Bucket => ({ voices: [], takes: [], audio: new Map(), jobs: [] });
    if (!this.root) return empty();
    try {
      const file = this.file(accountId, projectId);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const parsed = JSON.parse(await handle.readFile("utf8")) as { voices?: unknown; takes?: unknown; jobs?: unknown; audio?: Record<string, string> };
        const bucket = empty();
        bucket.voices = z.array(voiceSchema).parse(parsed.voices ?? []);
        bucket.takes = z.array(takeSchema).parse(parsed.takes ?? []);
        bucket.jobs = z.array(z.custom<DubbingJobRecord>()).parse(parsed.jobs ?? []) as DubbingJobRecord[];
        for (const [id, value] of Object.entries(parsed.audio ?? {})) bucket.audio.set(id, Buffer.from(value, "base64"));
        return bucket;
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw Object.assign(new Error("配音资料无法读取。"), { status: 503, code: "DUBBING_LIBRARY_STORAGE" });
    }
  }

  private async persist(accountId: string, projectId: string, bucket: Bucket) {
    if (!this.root) return;
    const file = this.file(accountId, projectId);
    await fs.mkdir(join(this.root, safe(accountId)), { recursive: true, mode: 0o700 });
    const audio: Record<string, string> = {};
    for (const [id, wav] of bucket.audio) audio[id] = wav.toString("base64");
    const temporary = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(temporary, JSON.stringify({ voices: bucket.voices, takes: bucket.takes, jobs: bucket.jobs, audio }), { mode: 0o600 });
    await fs.rename(temporary, file);
  }

  private file(accountId: string, projectId: string) {
    return join(this.root ?? "", safe(accountId), safe(projectId) + ".json");
  }
}

function cloneJob(job: DubbingJobRecord): DubbingJobRecord {
  return { ...job, lines: job.lines.map(line => ({ ...line })) };
}
