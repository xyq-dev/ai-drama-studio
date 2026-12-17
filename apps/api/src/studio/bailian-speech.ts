import { createHash } from "node:crypto";
import { z } from "zod";
import { BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL, bailianBillableCharacters, type SpeechVoice } from "@ai-drama/contracts";
import type { ApiEnv } from "../config/env";
import { BailianTtsRejected, isBailianTtsConfig, renderBailianTts } from "./bailian-tts-transport";
import { SpeechRefusal, type SpeechReservation } from "./bailian-speech-budget";
import type { SpeechResult } from "./speech.service";

const speedMin = 0.7, speedMax = 1.4;
const voices = [
  ["longanlingxin_v3.1", "龙安灵心", "年轻女声，清亮温柔"],
  ["xunanchuan_v3.1", "许南川", "成熟男声，浑厚沉稳，适合旁白"],
  ["longanhuan_v3.1", "龙安欢", "年轻女声，活泼有力"],
  ["longanfengyue_v3.1", "龙安风悦", "成熟女声，亲切自然，适合叙述"],
] as const;
const catalog = voices.map(([voiceId, name, description]) => ({
  catalogVoiceId: voiceId, voiceId, name, description, speedMin, speedMax,
  providerKey: "bailian-tts", model: BAILIAN_TTS_MODEL, modelVersion: BAILIAN_TTS_MODEL, locale: "zh-CN",
  // Stable profile of the director, never a credential or a legacy media job configuration.
  providerConfigurationId: "c1a7d350-cead-4794-85ff-431542441074", providerConfigurationVersion: BAILIAN_TTS_MODEL,
  rightsRef: "https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list",
  capabilities: { emotions: ["neutral"], speedMin, speedMax, maxTextCharacters: 160 },
} satisfies SpeechVoice & { description: string; speedMin: number; speedMax: number }));
const common = { confirmed: z.literal(true), voiceId: z.string().max(64).refine(value => voices.some(([id]) => id === value)) };
const validText = (s: string) => !/[\p{Cc}\p{Cs}]/u.test(s);
const request = z.union([
  z.object({ ...common, sample: z.literal(true) }).strict(),
  z.object({ ...common, speed: z.number().min(speedMin).max(speedMax),
    text: z.string().trim().min(1).max(160).refine(value => /[\p{L}\p{N}]/u.test(value) && validText(value)),
    instruction: z.string().trim().max(500).refine(value => validText(value.replace(/[\r\n\t]/g, ""))).optional(),
  }).strict(),
]);
type Render = (input: Parameters<typeof renderBailianTts>[1], signal?: AbortSignal) => Promise<Buffer>;
type Features = { recommendationEnabled: boolean; generationEnabled: boolean };
export type BailianSpeechRuntime = Features & { apiKey: string; workspaceId: string; maxCallsPerDay: number };
type Options = { render: Render; reserve: SpeechReservation } & Partial<Features>;
type Caller = { actorId: string; projectId: string; key?: string };
function error(status: number, code: string, message: string): SpeechResult {
  return { status, body: { error: { code, message } } };
}

export class BailianSpeech {
  private readonly busy = new Set<string>();
  constructor(private readonly options?: Options | (() => Promise<Options | null>)) {}

  /** Resolve once per request. A failed read must never reuse credentials from a previous request. */
  static dynamic(resolve: () => Promise<BailianSpeechRuntime | null>, reserveFor: (limit: number) => SpeechReservation,
    render: typeof renderBailianTts = renderBailianTts): BailianSpeech {
    return new BailianSpeech(async () => {
      try {
        const settings = await resolve();
        if (!settings) return null;
        const { apiKey, workspaceId, maxCallsPerDay, recommendationEnabled, generationEnabled } = settings;
        const config = { apiKey, workspaceId };
        if (!isBailianTtsConfig(config) || !Number.isInteger(maxCallsPerDay) || maxCallsPerDay < 1 || maxCallsPerDay > 10_000
          || typeof recommendationEnabled !== "boolean" || typeof generationEnabled !== "boolean") return null;
        return {
          recommendationEnabled, generationEnabled,
          render: (input, signal) => render(config, input, signal),
          reserve: request => reserveFor(maxCallsPerDay)(request),
        };
      } catch {
        return null;
      }
    });
  }

  static fromEnv(env: ApiEnv, loginEnabled: boolean, reserve: SpeechReservation): BailianSpeech {
    const config = { apiKey: env.BAILIAN_TTS_API_KEY, workspaceId: env.BAILIAN_TTS_WORKSPACE_ID };
    if (!env.BAILIAN_TTS_ENABLED || !loginEnabled || (env.NODE_ENV === "production" && !env.BAILIAN_TTS_ALLOW_PRODUCTION)
      || !isBailianTtsConfig(config)) return new BailianSpeech();
    return new BailianSpeech({ render: (input, signal) => renderBailianTts(config, input, signal), reserve });
  }

  async catalog(accountId: string): Promise<SpeechResult> {
    const current = typeof this.options === "function" ? await this.options() : this.options;
    const available = Boolean(current);
    return { status: 200, body: { accountId, available, reasonCode: available ? null : "BAILIAN_SPEECH_UNAVAILABLE",
      recommendationEnabled: available && current?.recommendationEnabled !== false,
      generationEnabled: available && current?.generationEnabled !== false,
      catalogVersion: BAILIAN_TTS_MODEL, voices: available ? catalog : [] } };
  }

  async generate(raw: unknown, caller: Caller, signal?: AbortSignal): Promise<SpeechResult> {
    const parsed = request.safeParse(raw);
    const id = z.string().uuid().safeParse(caller.key);
    if (!parsed.success || !id.success) {
      return error(400, "BAILIAN_SPEECH_INVALID", "请核对音色、台词、表演指令和语速，并确认百炼配音费用。");
    }
    const { actorId, projectId } = caller;
    if (this.busy.has(actorId)) return error(429, "BAILIAN_SPEECH_BUSY", "正在生成其他录音，本次未提交。");
    const cancelled = () => error(409, "BAILIAN_SPEECH_CANCELLED", "操作已取消，未发送到百炼。");
    if (signal?.aborted) return cancelled();
    const data = parsed.data;
    const input = "sample" in data ? { voiceId: data.voiceId, text: BAILIAN_SAMPLE_TEXT, speed: 1 }
      : { voiceId: data.voiceId, text: data.text, speed: data.speed, instruction: data.instruction || undefined };
    const requestHash = createHash("sha256").update(JSON.stringify([BAILIAN_TTS_MODEL, projectId, data])).digest("hex");
    this.busy.add(actorId);
    try {
      const current = typeof this.options === "function" ? await this.options() : this.options;
      if (!current) return error(503, "BAILIAN_SPEECH_UNAVAILABLE", "阿里云百炼配音未启用，可导入录音。");
      if (!("sample" in data) && current.generationEnabled === false) {
        return error(403, "BAILIAN_GENERATION_DISABLED", "管理员已关闭一键配音，可试听样音或导入录音。");
      }
      if (signal?.aborted) return cancelled();
      let settle: Awaited<ReturnType<SpeechReservation>>;
      try {
        settle = await current.reserve({ actorId, projectId, key: id.data.toLowerCase(), requestHash,
          characters: bailianBillableCharacters(input.text), sample: "sample" in data });
      } catch (reason) {
        if (reason instanceof SpeechRefusal) return error(reason.status, reason.code, reason.message);
        return error(503, "BAILIAN_QUOTA_UNAVAILABLE", "无法核验配音额度，未发送到百炼。");
      }
      if (signal?.aborted) {
        await settle("unsent");
        return cancelled();
      }
      let wav: Buffer;
      try {
        wav = await current.render(input, signal);
      } catch (reason) {
        if (reason instanceof BailianTtsRejected) {
          await settle("unsent");
          return error(503, "BAILIAN_SPEECH_REJECTED", "百炼拒绝本次配音，请检查业务空间、密钥、模型权限或限流。");
        }
        await settle("unknown").catch(() => { /* A held quota is safer than a speculative refund. */ });
        return error(502, "BAILIAN_SPEECH_UNKNOWN", "未收到完整录音，百炼可能已计费。请先核对账单，再决定是否重新生成。");
      }
      // A dispatch is never repeated if the quota receipt fails after the audio has arrived.
      await settle("sent").catch(() => { /* Keep the durable reservation and return the actual audio. */ });
      return { status: 200, body: wav };
    } finally {
      this.busy.delete(actorId);
    }
  }
}
