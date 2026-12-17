import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { DUBBING_SAMPLE_TEXT, KOKORO_CAPABILITIES, KOKORO_MODEL, KOKORO_VERIFIED_VOICES } from "@ai-drama/contracts";
import type { ApiEnv } from "../config/env";
import type { SpeechResult } from "./speech.service";
import { KokoroGate, KokoroGateError } from "./kokoro-gate";

const MAX_WAV = 44 + 24_000 * 2 * 96;
const speedMin = KOKORO_CAPABILITIES.speedMin;
const speedMax = KOKORO_CAPABILITIES.speedMax;
type Job = { probe: true } | { sid: number; text: string; speed: number };
export type KokoroRunner = (job: Job, signal?: AbortSignal) => Promise<Buffer>;

const verified = KOKORO_VERIFIED_VOICES.map(voice => ({
  ...voice,
  catalogVoiceId: voice.voiceId,
  description: `${voice.ageFeeling}${voice.gender === "female" ? "女声" : "男声"}，${voice.traits.join("、")}`,
  speedMin, speedMax,
  providerKey: "local-kokoro",
  model: KOKORO_MODEL,
  modelVersion: KOKORO_MODEL,
  locale: voice.language,
  providerConfigurationId: "2c2adc25-c68d-4693-91d9-16d7192db400",
  providerConfigurationVersion: KOKORO_MODEL,
  rightsRef: "https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh",
  capabilities: { emotions: ["neutral"], speedMin, speedMax, maxTextCharacters: KOKORO_CAPABILITIES.maxTextCharacters },
}));

const request = z.union([
  z.object({ voiceId: z.string().max(64), sample: z.literal(true) }).strict(),
  z.object({
    voiceId: z.string().max(64),
    speed: z.number().min(speedMin).max(speedMax),
    text: z.string().trim().min(1).max(160).refine(value => /[\p{L}\p{N}]/u.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value)),
  }).strict(),
]);

function error(status: number, code: string, message: string): SpeechResult {
  return { status, body: { error: { code, message } } };
}

export function isKokoroWav(data: Buffer) {
  return data.length > 44 && data.length <= MAX_WAV && data.length % 2 === 0
    && data.toString("latin1", 0, 4) === "RIFF" && data.readUInt32LE(4) === data.length - 8
    && data.toString("latin1", 8, 16) === "WAVEfmt " && data.readUInt32LE(16) === 16
    && data.readUInt16LE(20) === 1 && data.readUInt16LE(22) === 1 && data.readUInt32LE(24) === 24_000
    && data.readUInt32LE(28) === 48_000 && data.readUInt16LE(32) === 2 && data.readUInt16LE(34) === 16
    && data.toString("latin1", 36, 40) === "data" && data.readUInt32LE(40) === data.length - 44;
}

interface Probe { speakers: number; sampleRate: number }

/** Local Kokoro. A failure stays local and never starts a paid engine. */
export class KokoroSpeech {
  private probe?: Promise<Probe | null>;
  private validUntil = 0;
  private readonly cache = new Map<string, Buffer>();
  private readonly inflight = new Map<string, Promise<Buffer>>();
  readonly voices = verified;

  constructor(
    private readonly run?: KokoroRunner,
    private readonly gate = new KokoroGate(),
    private readonly cacheDir = join(tmpdir(), "ai-drama-kokoro-cache"),
  ) {}

  static fromEnv(env: ApiEnv, loginEnabled: boolean): KokoroSpeech {
    const python = env.LOCAL_SPEECH_PYTHON;
    const modelDir = env.LOCAL_SPEECH_MODEL_DIR;
    if (!loginEnabled || !env.LOCAL_SPEECH_ENABLED || !python || !modelDir || !isAbsolute(python) || !isAbsolute(modelDir)) {
      return new KokoroSpeech();
    }
    const script = resolve(__dirname, "../../scripts/local-speech.py");
    return new KokoroSpeech((job, signal) => new Promise((accept, reject) => {
      const child = execFile(python, ["-I", "-B", "-X", "utf8", script, modelDir], {
        timeout: 60_000, killSignal: "SIGKILL", maxBuffer: MAX_WAV, encoding: "buffer", signal,
        env: { LANG: "C.UTF-8", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1" },
      }, (err, output) => err ? reject(new Error("LOCAL_SPEECH_FAILED")) : accept(output));
      child.stdin?.on("error", () => child.kill("SIGKILL"));
      child.stdin?.end(JSON.stringify(job));
    }));
  }

  private async ready(): Promise<Probe | null> {
    if (!this.run) return null;
    if (this.probe && this.validUntil > Date.now()) return this.probe;
    this.validUntil = Infinity;
    this.probe = this.run({ probe: true }).then(value => {
      try {
        const parsed = JSON.parse(value.toString("utf8")) as Partial<Probe> & { ok?: boolean };
        if (parsed.ok === true && parsed.sampleRate === 24_000 && typeof parsed.speakers === "number" && parsed.speakers > 80) {
          return { speakers: parsed.speakers, sampleRate: parsed.sampleRate };
        }
      } catch { /* The helper must return the probe JSON. A mismatch stays unavailable. */ }
      return null;
    }, () => null).then(result => {
      this.validUntil = Date.now() + (result ? 300_000 : 15_000);
      return result;
    });
    return this.probe;
  }

  async status(): Promise<{ ready: boolean; reason: string | null; speakers: number | null }> {
    if (!this.run) return { ready: false, reason: "本地配音未安装或未启用。", speakers: null };
    const probe = await this.ready();
    if (!probe) return { ready: false, reason: "Kokoro 模型无法加载，请核对模型文件。", speakers: null };
    return { ready: true, reason: null, speakers: probe.speakers };
  }

  async catalog(accountId: string): Promise<SpeechResult> {
    const current = await this.status();
    const voices = current.ready ? this.voices.filter(voice => voice.sid < (current.speakers ?? 0)) : [];
    return { status: 200, body: {
      accountId, available: voices.length > 0, reasonCode: current.ready ? null : "LOCAL_SPEECH_UNAVAILABLE",
      reason: current.reason, catalogVersion: KOKORO_MODEL, speakers: current.speakers, voices,
    } };
  }

  async generate(input: unknown, signal?: AbortSignal): Promise<SpeechResult> {
    const parsed = request.safeParse(input);
    const voice = parsed.success ? this.voices.find(item => item.voiceId === parsed.data.voiceId) : undefined;
    if (!parsed.success || !voice) return error(400, "LOCAL_SPEECH_INVALID", "请选择已验证的本地音色，语速为 0.70 至 1.40 倍，单句限 160 字。");
    const current = await this.status();
    if (!current.ready || voice.sid >= (current.speakers ?? 0)) {
      return error(503, "LOCAL_SPEECH_UNAVAILABLE", current.reason ?? "本地配音暂未启用。");
    }
    const text = "sample" in parsed.data ? DUBBING_SAMPLE_TEXT : parsed.data.text;
    const speed = "sample" in parsed.data ? 1 : parsed.data.speed;
    if (text.length > KOKORO_CAPABILITIES.maxTextCharacters) {
      return error(400, "LOCAL_SPEECH_INVALID", "这句超过本地配音的 160 字限制，请先拆句。");
    }
    try {
      const wav = await this.synthesize({ sid: voice.sid, text, speed }, signal);
      if (!isKokoroWav(wav)) throw new Error("Invalid local audio");
      return { status: 200, body: wav };
    } catch (reason) {
      if (signal?.aborted || (reason instanceof KokoroGateError && reason.code === "cancelled")) {
        return error(409, "LOCAL_SPEECH_CANCELLED", "已取消排队，没有开始这次本地合成。");
      }
      if (reason instanceof KokoroGateError && reason.code === "timeout") {
        return error(504, "LOCAL_SPEECH_TIMEOUT", "本地合成超时，可以稍后重试。没有改用云端配音。");
      }
      this.validUntil = 0;
      return error(503, "LOCAL_SPEECH_FAILED", "本句没有生成有效录音。可以重试本句，系统不会自动改用阿里云百炼。");
    }
  }

  private async synthesize(job: { sid: number; text: string; speed: number }, signal?: AbortSignal) {
    const key = createHash("sha256").update(JSON.stringify([KOKORO_MODEL, job])).digest("hex");
    const cached = this.cache.get(key) ?? await this.readCache(key);
    if (cached) {
      this.cache.set(key, cached);
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const task = this.gate.run(async current => {
      if (!this.run) throw new Error("LOCAL_SPEECH_UNAVAILABLE");
      if (current.aborted) throw new KokoroGateError("cancelled");
      const wav = await this.run(job, current);
      if (!isKokoroWav(wav)) throw new Error("Invalid local audio");
      this.remember(key, wav);
      await this.writeCache(key, wav);
      return wav;
    }, signal);
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }

  private remember(key: string, wav: Buffer) {
    this.cache.set(key, wav);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
  }

  private async readCache(key: string) {
    try {
      const file = join(this.cacheDir, key);
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_WAV) return null;
        return Buffer.from(await handle.readFile());
      } finally { await handle.close(); }
    } catch {
      return null;
    }
  }

  private async writeCache(key: string, wav: Buffer) {
    await fs.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    const file = join(this.cacheDir, key);
    await fs.writeFile(file, wav, { mode: 0o600 });
  }
}
