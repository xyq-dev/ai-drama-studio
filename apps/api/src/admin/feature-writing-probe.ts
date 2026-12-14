import { BAILIAN_PLAN_KEY_MESSAGE, QWEN_PLUS_MODEL, isBailianPlanKey, type UsageAmount } from "@ai-drama/contracts";
import { probeDeepseekWriting, sendAiSdkWriting, sendFfApiWriting } from "@ai-drama/providers";
import { z } from "zod";
import { FeatureConfigError, networkRefusingFeatureProbe, type FeatureProbe, type FeatureProbeInput, type FeatureProbeResult } from "./feature-config.service";

const titleReply = z.object({ title: z.string().trim().max(40).regex(/\p{Script=Han}/u) }).strict();

async function probeWritingTitle(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  const options = {
    apiKey: input.apiKey,
    fetchImpl,
    timeoutMs: 30_000,
    request: {
      model: input.model,
      system: "你是短剧编剧。只返回规定的 JSON 对象。",
      user: '为一部讲述雨夜重逢的短剧拟一个简短的中文剧名，按 {"title":"剧名"} 格式返回。',
      schemaName: "writing_probe_title",
      jsonSchema: z.toJSONSchema(titleReply),
      maxOutputTokens: 128,
    },
  };
  const answer = input.vendor === "ff-api"
    ? await sendFfApiWriting(options)
    : await sendAiSdkWriting({ ...options, kind: "bailian" });
  const total = answer.usage.totalTokens;
  const usage: UsageAmount = total === null ? { status: "unknown" } : { status: "present", amount: total, unit: "token" };
  if (answer.outcome === "unknown") return { ok: false, outcome: "unknown", message: "结果未知，请核对供应商调用记录。", usage };
  if (answer.outcome !== "answered" || !answer.content) {
    if (input.vendor === "ff-api" && answer.errorCode === "quota") {
      return { ok: false, message: "无法计费，请核对 FF API 的余额和模型价格。", usage };
    }
    const message = answer.errorCode === "auth" ? "认证失败，请检查密钥及访问权限。" : "未收到完整的编剧回复，请检查模型配置。";
    return { ok: false, message, usage };
  }
  // The Beijing qwen-plus alias currently maps to this documented snapshot (2026-11-23).
  const expected = input.vendor === "ff-api"
    ? answer.responseModel === input.model
    : answer.responseModel === QWEN_PLUS_MODEL || answer.responseModel === "qwen-plus-2025-12-01";
  if (!expected) {
    return { ok: false, message: "无法确认供应商返回了所选模型。", usage };
  }
  try {
    if (titleReply.safeParse(JSON.parse(answer.content)).success) return { ok: true, message: "检测通过", usage };
  } catch { /* An incomplete or non-JSON reply cannot verify the draft. */ }
  return { ok: false, message: "模型回复未通过编剧格式检查。", usage };
}

const DASH_IMAGE = "https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation";
const DASH_TTS = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
const MINIMAX_TTS = "https://api.minimaxi.com/v1/t2a_v2";

function withoutSecret(message: string, secret: string): string {
  return secret ? message.split(secret).join("密钥") : message;
}

async function readObject(response: Response, secret: string): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (secret && text.includes(secret)) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function probeBailianImage(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "qwen-image-3.0") return { ok: false, message: "所选模型不是百炼生图 qwen-image-3.0，检测没有发出。" };
  if (isBailianPlanKey(input.apiKey)) return { ok: false, message: `${BAILIAN_PLAN_KEY_MESSAGE}。检测没有发出。` };
  const response = await fetchImpl(DASH_IMAGE, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json", "X-DashScope-Async": "enable" },
    body: JSON.stringify({
      model: "qwen-image-3.0",
      input: { messages: [{ role: "user", content: [{ text: "雨夜车厢，一封红色信封放在座位上。" }] }] },
      parameters: { n: 1, size: "720*1280", watermark: true, seed: 20261101 },
    }),
  });
  const body = await readObject(response, input.apiKey);
  if (response.status === 401 || response.status === 403) return { ok: false, message: "凭据无效，检测没有启用生图。" };
  const output = recordOf(body.output);
  const image = typeof output.image_url === "string" && output.image_url.startsWith("https://");
  const taskId = typeof output.task_id === "string" && output.task_id.length > 0;
  if (response.status === 200 && image) return { ok: true, message: "真实生成已返回图片。凭据有效，模型可用。这还不是已启用。" };
  if (response.status === 200 && taskId && !body.code) {
    return { ok: true, message: "凭据有效，模型已受理。检测没有把成图当作成功，图片还在供应商侧生成。" };
  }
  return { ok: false, message: withoutSecret("供应商没有确认所选模型。", input.apiKey) };
}

async function probeOpenAiImage(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "gpt-image-2.5-sunburst") return { ok: false, message: "所选模型不是当前 OpenAI 生图型号，检测没有发出。" };
  const raw = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || "";
  if (!raw) return { ok: false, message: "还没有配置 OpenAI 生图服务地址，检测没有发出。" };
  let base: string;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return { ok: false, message: "OpenAI 生图服务地址必须是 https，检测没有发出。" };
    base = url.origin;
  } catch {
    return { ok: false, message: "OpenAI 生图服务地址无效，检测没有发出。" };
  }
  const response = await fetchImpl(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-image-2.5-sunburst", prompt: "雨夜车厢，一封红色信封。", n: 1,
      size: "1024x1536", quality: "max", output_format: "png",
    }),
  });
  const body = await readObject(response, input.apiKey);
  if (response.status === 401 || response.status === 403) return { ok: false, message: "凭据无效，检测没有启用生图。" };
  const row = Array.isArray(body.data) ? recordOf(body.data[0]) : {};
  const png = typeof row.b64_json === "string" && row.b64_json.startsWith("iVBOR");
  if (response.status === 200 && png) return { ok: true, message: "真实生成已返回图片。凭据有效，模型可用。这还不是已启用。" };
  return { ok: false, message: withoutSecret("供应商没有确认所选模型。", input.apiKey) };
}

async function probeMiniMaxVoice(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "speech-2.8-hd") return { ok: false, message: "所选模型不是 MiniMax speech-2.8-hd，检测没有发出。" };
  const response = await fetchImpl(MINIMAX_TTS, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "speech-2.8-hd", text: "试听。", stream: false,
      voice_setting: { voice_id: "male-qn-qingse", speed: 1, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 44100, bitrate: 128000, format: "wav", channel: 1 },
    }),
  });
  const body = await readObject(response, input.apiKey);
  const status = recordOf(body.base_resp).status_code;
  if (response.status === 401 || response.status === 403 || status === 2049) return { ok: false, message: "凭据无效，检测没有启用配音。" };
  if (status === 1008) return { ok: false, message: "余额不足，这次检测没有生成录音，也没有启用配音。" };
  const audioValue = recordOf(body.data).audio;
  const audio = typeof audioValue === "string" && audioValue.length >= 8;
  if (response.status === 200 && status === 0 && audio) return { ok: true, message: "真实合成已返回录音。凭据有效，模型可用。这还不是已启用。" };
  return { ok: false, message: withoutSecret("供应商没有确认所选模型。", input.apiKey) };
}

async function probeBailianVoice(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "qwen3-tts-flash") return { ok: false, message: "所选模型不是百炼配音 qwen3-tts-flash，检测没有发出。" };
  if (isBailianPlanKey(input.apiKey)) return { ok: false, message: `${BAILIAN_PLAN_KEY_MESSAGE}。检测没有发出。` };
  const response = await fetchImpl(DASH_TTS, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts-flash", input: { text: "试听。", voice: "Cherry", language_type: "Chinese" } }),
  });
  const body = await readObject(response, input.apiKey);
  if (response.status === 401 || response.status === 403) return { ok: false, message: "凭据无效，检测没有启用配音。" };
  const output = recordOf(body.output);
  const audio = bailianSpeechAudio(output);
  if (response.status === 200 && audio && output.finish_reason === "stop") {
    return { ok: true, message: "真实合成已返回录音。凭据有效，模型可用。这还不是已启用。" };
  }
  return { ok: false, message: withoutSecret("供应商没有确认所选模型。", input.apiKey) };
}

/** A usable recording is an https URL. null, an empty object, and an array are not audio. */
function bailianSpeechAudio(output: Record<string, unknown>): boolean {
  if (typeof output.audio_url === "string" && output.audio_url.startsWith("https://")) return true;
  const audio = output.audio;
  if (!audio || typeof audio !== "object" || Array.isArray(audio)) return false;
  const url = Reflect.get(audio, "url");
  return typeof url === "string" && url.startsWith("https://");
}

export function featureProbeBlockReason(feature: string, vendor: string): string | null {
  if (feature === "writing" && (vendor === "deepseek" || vendor === "bailian" || vendor === "ff-api")) return null;
  if (feature === "storyboard" && (vendor === "bailian" || vendor === "openai")) return null;
  if (feature === "voice" && (vendor === "bailian" || vendor === "minimax")) return null;
  return "此渠道尚未开放草稿验证。";
}

/** Enabled writing, image and voice probes use the injected transport. A missing transport never pretends success. */
export function featureWritingProbe(fetchImpl: typeof fetch | undefined): FeatureProbe {
  const refused = networkRefusingFeatureProbe();
  return async (input) => {
    if (featureProbeBlockReason(input.feature, input.vendor)) return refused(input);
    if (!fetchImpl) {
      throw new FeatureConfigError(503, "FEATURE_PROBE_REFUSED", "当前环境未接通供应商检测，测试没有发出。");
    }
    if (input.feature === "storyboard" && input.vendor === "bailian") return probeBailianImage(input, fetchImpl);
    if (input.feature === "storyboard" && input.vendor === "openai") return probeOpenAiImage(input, fetchImpl);
    if (input.feature === "voice" && input.vendor === "minimax") return probeMiniMaxVoice(input, fetchImpl);
    if (input.feature === "voice" && input.vendor === "bailian") return probeBailianVoice(input, fetchImpl);
    if (input.vendor === "bailian" || input.vendor === "ff-api") {
      return input.kind === "admin_test" ? probeWritingTitle(input, fetchImpl) : refused(input);
    }
    return probeDeepseekWriting({ apiKey: input.apiKey, model: input.model, fetchImpl });
  };
}
