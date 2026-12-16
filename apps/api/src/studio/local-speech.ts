import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { SpeechVoice } from "@ai-drama/contracts";
import type { ApiEnv } from "../config/env";
import type { SpeechResult } from "./speech.service";

const MODEL = "kokoro-zh-v1.1";
const MAX_WAV = 44 + 24_000 * 2 * 96;
const SAMPLE = "风停了，你听，远处传来了海浪的声音。";
const speedMin = 0.7, speedMax = 1.4;
const voices = [
  [5, "清亮女声", "自然明快"], [64, "浑厚男声", "沉稳亲切"],
  [45, "温柔女声", "轻柔叙述"], [3, "活泼女声", "轻快高音"],
  [80, "清朗男声", "明亮有力"], [72, "低沉男声", "低音舒缓"],
] as const;
type LocalVoice = SpeechVoice & { speedMin: number; speedMax: number; description: string };
const catalog = voices.map(([sid, name, description]): LocalVoice => {
  const voiceId = `kokoro:${sid < 58 ? "zf" : "zm"}_${String(sid).padStart(3, "0")}`;
  return {
    catalogVoiceId: voiceId, voiceId, name, description, speedMin, speedMax,
    providerKey: "local-kokoro", model: MODEL, modelVersion: MODEL, locale: "zh-CN",
    // Stable local catalog identity. Not registered with, or accepted by, the paid generation port.
    providerConfigurationId: "2c2adc25-c68d-4693-91d9-16d7192db400", providerConfigurationVersion: MODEL,
    rightsRef: "https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh",
    capabilities: { emotions: ["neutral"], speedMin, speedMax, maxTextCharacters: 160 },
  };
});
const voiceId = z.string().max(32);
const request = z.union([
  z.object({ voiceId, sample: z.literal(true) }).strict(),
  z.object({ voiceId, speed: z.number().min(speedMin).max(speedMax),
    text: z.string().trim().min(1).max(160).refine((value) => /[\p{L}\p{N}]/u.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value)),
  }).strict(),
]);

type Job = { probe: true } | { sid: number; text: string; speed: number };
type Runner = (job: Job, signal?: AbortSignal) => Promise<Buffer>;
function error(status: number, code: string, message: string): SpeechResult {
  return { status, body: { error: { code, message } } };
}

// The helper emits a canonical PCM header, never file names, redirects or externally hosted content.
function isWav(data: Buffer) {
  return data.length > 44 && data.length <= MAX_WAV && data.length % 2 === 0
    && data.toString("latin1", 0, 4) === "RIFF" && data.readUInt32LE(4) === data.length - 8
    && data.toString("latin1", 8, 16) === "WAVEfmt " && data.readUInt32LE(16) === 16
    && data.readUInt16LE(20) === 1 && data.readUInt16LE(22) === 1 && data.readUInt32LE(24) === 24_000
    && data.readUInt32LE(28) === 48_000 && data.readUInt16LE(32) === 2 && data.readUInt16LE(34) === 16
    && data.toString("latin1", 36, 40) === "data" && data.readUInt32LE(40) === data.length - 44;
}

/** Each API process runs at most one isolated CPU inference. No queue, network provider, ledger or automatic retry. */
export class LocalSpeech {
  private busy = false;
  private probe?: Promise<boolean>;
  private validUntil = 0;

  constructor(private readonly run?: Runner) {}

  static fromEnv(env: ApiEnv, loginEnabled: boolean): LocalSpeech {
    const python = env.LOCAL_SPEECH_PYTHON, modelDir = env.LOCAL_SPEECH_MODEL_DIR;
    if (!loginEnabled || !env.LOCAL_SPEECH_ENABLED || !python || !modelDir || !isAbsolute(python) || !isAbsolute(modelDir)) {
      return new LocalSpeech();
    }
    const script = resolve(__dirname, "../../scripts/local-speech.py");
    return new LocalSpeech((job, signal) => new Promise((accept, reject) => {
      const child = execFile(python, ["-I", "-B", "-X", "utf8", script, modelDir], {
        timeout: 60_000, killSignal: "SIGKILL", maxBuffer: MAX_WAV, encoding: "buffer", signal,
        env: { LANG: "C.UTF-8", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1" },
      }, (err, output) => err ? reject(new Error("LOCAL_SPEECH_FAILED")) : accept(output));
      // Never put the script text in argv or inherit database credentials in the child.
      child.stdin?.on("error", () => child.kill("SIGKILL"));
      child.stdin?.end(JSON.stringify(job));
    }));
  }

  private ready(): Promise<boolean> {
    if (!this.run) return Promise.resolve(false);
    if (this.probe && (this.busy || this.validUntil > Date.now())) return this.probe;
    this.validUntil = Infinity; // Concurrent catalog requests share one in-flight check.
    this.probe = this.run({ probe: true }).then((value) => value.equals(Buffer.from("ready")), () => false)
      .then((ready) => { this.validUntil = Date.now() + (ready ? 300_000 : 15_000); return ready; });
    return this.probe;
  }

  async catalog(accountId: string): Promise<SpeechResult> {
    const available = await this.ready();
    return { status: 200, body: { accountId, available, reasonCode: available ? null : "LOCAL_SPEECH_UNAVAILABLE",
      catalogVersion: MODEL, voices: available ? catalog : [] } };
  }

  async generate(input: unknown, signal?: AbortSignal): Promise<SpeechResult> {
    const parsed = request.safeParse(input);
    const voice = parsed.success ? voices[catalog.findIndex((v) => v.voiceId === parsed.data.voiceId)] : undefined;
    if (!parsed.success || !voice) return error(400, "LOCAL_SPEECH_INVALID", "请选择可用音色，语速为 0.7 至 1.4 倍，单句限 160 字。");
    if (!this.run || !await this.ready()) return error(503, "LOCAL_SPEECH_UNAVAILABLE", "本地配音暂未启用，请检查模型和运行环境。");
    if (this.busy) return error(429, "LOCAL_SPEECH_BUSY", "正在合成其他台词，请稍后再试。");
    this.busy = true;
    try {
      const { text, speed } = "sample" in parsed.data ? { text: SAMPLE, speed: 1 } : parsed.data;
      signal?.throwIfAborted();
      const wav = await this.run({ sid: voice[0], text, speed }, signal);
      if (!isWav(wav)) throw new Error("Invalid local audio");
      return { status: 200, body: wav };
    } catch {
      if (!signal?.aborted) this.validUntil = 0;
      return error(503, "LOCAL_SPEECH_FAILED", "本句未生成有效录音，请核对台词或联系管理员。");
    } finally {
      this.busy = false;
    }
  }
}
