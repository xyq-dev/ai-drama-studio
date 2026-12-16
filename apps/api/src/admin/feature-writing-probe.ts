import { BAILIAN_PLAN_KEY_MESSAGE, matchesBailianWritingReply, isBailianPlanKey, isBailianWorkspaceId, type FeatureProbeOutcome, type UsageAmount } from "@ai-drama/contracts";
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
  // Bailian also rejects missing/cross-model receipts during normal writing. Keep the probe diagnostic explicit.
  if ((input.vendor === "bailian" && (answer.outcome === "answered" || answer.errorCode === "invalid_output")
    && !matchesBailianWritingReply(input.model, answer.responseModel))
    || (input.vendor === "ff-api" && answer.outcome === "answered" && answer.responseModel !== input.model)) {
    return { ok: false, message: "无法确认供应商返回了所选模型。", usage };
  }
  if (answer.outcome !== "answered" || !answer.content) {
    if (input.vendor === "ff-api" && answer.errorCode === "quota") {
      return { ok: false, message: "无法计费，请核对 FF API 的余额和模型价格。", usage };
    }
    const message = answer.errorCode === "auth" ? "认证失败，请检查密钥及访问权限。" : "未收到完整的编剧回复，请检查模型配置。";
    return { ok: false, message, usage };
  }
  try {
    if (titleReply.safeParse(JSON.parse(answer.content)).success) return { ok: true, message: "检测通过", usage };
  } catch { /* An incomplete or non-JSON reply cannot verify the draft. */ }
  return { ok: false, message: "模型回复未通过编剧格式检查。", usage };
}

function mediaOrigin(input: FeatureProbeInput): string {
  if (!input.mediaWorkspace) return "https://dashscope.aliyuncs.com";
  if (!isBailianWorkspaceId(input.mediaWorkspace) || input.mediaWorkspace.startsWith("sk-") || input.mediaWorkspace.includes(input.apiKey)) {
    throw new FeatureConfigError(400, "FEATURE_BAILIAN_MEDIA_CONFIG", "请检查业务空间 ID。");
  }
  return "https://" + input.mediaWorkspace + ".cn-beijing.maas.aliyuncs.com";
}
const MINIMAX_TTS = "https://api.minimaxi.com/v1/t2a_v2";

export interface MediaProbeTiming {
  intervalMs?: number;
  maxPolls?: number;
}

const DEFAULT_TIMING: Required<MediaProbeTiming> = { intervalMs: 2_000, maxPolls: 8 };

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

type TaskPhase = "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown" | "missing";

function taskPhase(output: Record<string, unknown>): TaskPhase {
  const raw = typeof output.task_status === "string" ? output.task_status.toUpperCase() : "";
  if (raw === "PENDING") return "pending";
  if (raw === "RUNNING") return "running";
  if (raw === "SUCCEEDED") return "succeeded";
  if (raw === "FAILED") return "failed";
  if (raw === "CANCELED" || raw === "CANCELLED") return "canceled";
  if (raw === "UNKNOWN") return "unknown";
  return "missing";
}

function taskIdOf(output: Record<string, unknown>): string | null {
  return typeof output.task_id === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(output.task_id) ? output.task_id : null;
}

function imageUrls(output: Record<string, unknown>): string[] {
  const urls: string[] = [];
  if (typeof output.image_url === "string") urls.push(output.image_url);
  if (Array.isArray(output.results)) {
    for (const row of output.results) {
      const url = recordOf(row).url;
      if (typeof url === "string") urls.push(url);
    }
  }
  if (Array.isArray(output.choices)) {
    for (const choice of output.choices) {
      const parts = recordOf(recordOf(choice).message).content;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          const image = recordOf(part).image;
          if (typeof image === "string") urls.push(image);
        }
      }
    }
  }
  return urls;
}

function vendorAssetUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host !== "dashscope.aliyuncs.com" && !host.endsWith(".aliyuncs.com")) return null;
    return url;
  } catch {
    return null;
  }
}

function readU32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

/** A complete PNG: signature, one IHDR, at least one IDAT, and a closing IEND. A prefix is not enough. */
export function validPng(bytes: Uint8Array): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33) return false;
  for (let index = 0; index < signature.length; index += 1) if (bytes[index] !== signature[index]) return false;
  let offset = 8;
  let ihdr = false;
  let idat = false;
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset);
    if (length > 8_000_000) return false;
    const type = ascii(bytes, offset + 4, 4);
    const next = offset + 12 + length;
    if (next > bytes.length) return false;
    if (type === "IHDR") {
      if (ihdr || length !== 13) return false;
      const width = readU32(bytes, offset + 8);
      const height = readU32(bytes, offset + 12);
      if (width < 1 || height < 1 || width > 8192 || height > 8192) return false;
      ihdr = true;
    } else if (type === "IDAT") {
      if (!ihdr || length < 1) return false;
      idat = true;
    } else if (type === "IEND") {
      return length === 0 && ihdr && idat && next === bytes.length;
    }
    offset = next;
  }
  return false;
}

export function validJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 64 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
  return bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
}

export function validImageBytes(bytes: Uint8Array): boolean {
  return validPng(bytes) || validJpeg(bytes);
}

export function validWav(bytes: Uint8Array): boolean {
  if (bytes.length < 60 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const size = (bytes[offset + 4]! | (bytes[offset + 5]! << 8) | (bytes[offset + 6]! << 16) | (bytes[offset + 7]! << 24)) >>> 0;
    const end = offset + 8 + size;
    if (!Number.isSafeInteger(end) || end > bytes.length) return false;
    if (id === "data") return size >= 16;
    offset = end + (size % 2);
  }
  return false;
}

export function validAudioBytes(bytes: Uint8Array): boolean {
  if (validWav(bytes)) return true;
  if (bytes.length < 128) return false;
  const id3 = ascii(bytes, 0, 3) === "ID3";
  const frame = bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  return id3 || frame;
}

function decodeBase64(value: string): Uint8Array | null {
  if (value.length < 32 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.length > 0 ? new Uint8Array(bytes) : null;
}

function decodeHexAudio(value: string): Uint8Array | null {
  if (value.length < 120 || value.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(value)) return null;
  return new Uint8Array(Buffer.from(value, "hex"));
}

async function wait(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function refused(outcome: FeatureProbeOutcome, message: string): FeatureProbeResult {
  return { ok: false, outcome, message };
}

async function readMediaBytes(fetchImpl: typeof fetch, rawUrl: string, secret: string): Promise<Uint8Array | null> {
  const url = vendorAssetUrl(rawUrl);
  if (!url) return null;
  const response = await fetchImpl(url.toString(), { method: "GET", redirect: "error" });
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (secret && Buffer.from(bytes).toString("utf8").includes(secret)) return null;
  return bytes.byteLength > 0 && bytes.byteLength <= 2_000_000 ? bytes : null;
}

async function probeBailianImage(input: FeatureProbeInput, fetchImpl: typeof fetch, timing: Required<MediaProbeTiming>): Promise<FeatureProbeResult> {
  if (input.model !== "qwen-image-3.0") return { ok: false, outcome: "failed", message: "所选模型不是百炼生图 qwen-image-3.0，检测没有发出。" };
  if (isBailianPlanKey(input.apiKey)) return { ok: false, outcome: "failed", message: `${BAILIAN_PLAN_KEY_MESSAGE}。检测没有发出。` };
  const response = await fetchImpl(mediaOrigin(input) + "/api/v1/services/aigc/image-generation/generation", {
    method: "POST", redirect: "error",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json", "X-DashScope-Async": "enable" },
    body: JSON.stringify({
      model: "qwen-image-3.0",
      input: { messages: [{ role: "user", content: [{ text: "雨夜车厢，一封红色信封放在座位上。" }] }] },
      parameters: { n: 1, size: "720*1280", watermark: true, seed: 20261101 },
    }),
  });
  const created = await readObject(response, input.apiKey);
  if (response.status === 401 || response.status === 403) return refused("failed", "凭据无效，检测没有启用生图。");
  if (response.status !== 200) return refused("failed", "供应商没有受理这次生图，没有启用。");
  let output = recordOf(created.output);
  let phase = taskPhase(output);
  const taskId = taskIdOf(output);
  const finish = async (current: Record<string, unknown>, state: TaskPhase): Promise<FeatureProbeResult> => {
    if (state === "failed" || state === "canceled") return refused("failed", "检测失败。供应商返回失败或取消，没有启用。");
    if (state === "unknown") return refused("unknown", "检测结果未知，没有启用。");
    if (state === "succeeded") {
      for (const raw of imageUrls(current)) {
        const bytes = await readMediaBytes(fetchImpl, raw, input.apiKey);
        if (bytes && validImageBytes(bytes)) return { ok: true, message: "检测通过。真实图片已核验。这还不是已启用。" };
      }
      return refused("failed", "检测失败。任务已结束，但没有可用图片，没有启用。");
    }
    return state === "running"
      ? refused("timeout", "检测超时。任务仍在处理，没有重新发起生成，也不能确认启用。")
      : refused("accepted", "已受理。图片尚未生成，不能确认启用。");
  };
  if (phase === "succeeded" || phase === "failed" || phase === "canceled" || phase === "unknown") return finish(output, phase);
  if (!taskId) return refused("failed", withoutSecret("供应商没有确认所选模型。", input.apiKey));
  for (let attempt = 0; attempt < timing.maxPolls; attempt += 1) {
    await wait(timing.intervalMs);
    const polled = await fetchImpl(mediaOrigin(input) + "/api/v1/tasks/" + taskId, { method: "GET", redirect: "error", headers: { Authorization: `Bearer ${input.apiKey}` } });
    const body = await readObject(polled, input.apiKey);
    output = recordOf(body.output);
    phase = taskPhase(output);
    if (phase === "pending" || phase === "running" || phase === "missing") continue;
    return finish(output, phase);
  }
  return finish(output, phase === "running" ? "running" : "pending");
}

async function probeOpenAiImage(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "gpt-image-2.5-sunburst") return refused("failed", "所选模型不是当前 OpenAI 生图型号，检测没有发出。");
  const raw = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || "";
  if (!raw) return refused("failed", "还没有配置 OpenAI 生图服务地址，检测没有发出。");
  let base: string;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return refused("failed", "OpenAI 生图服务地址必须是 https，检测没有发出。");
    base = url.origin;
  } catch {
    return refused("failed", "OpenAI 生图服务地址无效，检测没有发出。");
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
  if (response.status === 401 || response.status === 403) return refused("failed", "凭据无效，检测没有启用生图。");
  const row = Array.isArray(body.data) ? recordOf(body.data[0]) : {};
  const encoded = typeof row.b64_json === "string" ? decodeBase64(row.b64_json) : null;
  if (response.status === 200 && encoded && validImageBytes(encoded)) {
    return { ok: true, message: "检测通过。真实图片已核验。这还不是已启用。" };
  }
  return refused("failed", withoutSecret("检测失败。返回的图片不完整，没有启用。", input.apiKey));
}

async function probeMiniMaxVoice(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "speech-2.8-hd") return refused("failed", "所选模型不是 MiniMax speech-2.8-hd，检测没有发出。");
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
  if (response.status === 401 || response.status === 403 || status === 2049) return refused("failed", "凭据无效，检测没有启用配音。");
  if (status === 1008) return refused("failed", "余额不足，这次检测没有生成录音，也没有启用配音。");
  const data = recordOf(body.data);
  const audioValue = data.audio;
  const bytes = typeof audioValue === "string" ? decodeHexAudio(audioValue) : null;
  const finished = data.status === undefined || data.status === 2;
  if (response.status === 200 && status === 0 && finished && bytes && validAudioBytes(bytes)) {
    return { ok: true, message: "检测通过。真实录音已核验。这还不是已启用。" };
  }
  if (response.status === 200 && status === 0 && data.status === 1) return refused("accepted", "已受理。录音尚未完成，不能确认启用。");
  return refused("failed", withoutSecret("检测失败。返回的录音无效，没有启用。", input.apiKey));
}

async function probeBailianVoice(input: FeatureProbeInput, fetchImpl: typeof fetch): Promise<FeatureProbeResult> {
  if (input.model !== "qwen3-tts-flash") return refused("failed", "所选模型不是百炼配音 qwen3-tts-flash，检测没有发出。");
  if (isBailianPlanKey(input.apiKey)) return refused("failed", `${BAILIAN_PLAN_KEY_MESSAGE}。检测没有发出。`);
  const response = await fetchImpl(mediaOrigin(input) + "/api/v1/services/aigc/multimodal-generation/generation", {
    method: "POST", redirect: "error",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts-flash", input: { text: "试听。", voice: "Cherry", language_type: "Chinese" } }),
  });
  const body = await readObject(response, input.apiKey);
  if (response.status === 401 || response.status === 403) return refused("failed", "凭据无效，检测没有启用配音。");
  const output = recordOf(body.output);
  const audio = output.audio;
  const nested = audio && typeof audio === "object" && !Array.isArray(audio) ? Reflect.get(audio, "url") : undefined;
  const rawUrl = typeof output.audio_url === "string" ? output.audio_url : typeof nested === "string" ? nested : "";
  if (response.status === 200 && output.finish_reason === "stop" && rawUrl) {
    const bytes = await readMediaBytes(fetchImpl, rawUrl, input.apiKey);
    if (bytes && validAudioBytes(bytes)) return { ok: true, message: "检测通过。真实录音已核验。这还不是已启用。" };
    return refused("failed", "检测失败。录音地址没有返回可用音频，没有启用。");
  }
  return refused("failed", withoutSecret("供应商没有确认所选模型。", input.apiKey));
}

export function featureProbeBlockReason(feature: string, vendor: string): string | null {
  if (feature === "writing" && (vendor === "deepseek" || vendor === "bailian" || vendor === "ff-api")) return null;
  if (feature === "storyboard" && (vendor === "bailian" || vendor === "openai")) return null;
  if (feature === "voice" && (vendor === "bailian" || vendor === "minimax")) return null;
  return "此渠道尚未开放草稿验证。";
}

/** Enabled writing, image and voice probes use the injected transport. A missing transport never pretends success. */
export function featureWritingProbe(fetchImpl: typeof fetch | undefined, timing?: MediaProbeTiming): FeatureProbe {
  const refusedProbe = networkRefusingFeatureProbe();
  const limits = { ...DEFAULT_TIMING, ...timing };
  return async (input) => {
    if (featureProbeBlockReason(input.feature, input.vendor)) return refusedProbe(input);
    if (!fetchImpl) {
      throw new FeatureConfigError(503, "FEATURE_PROBE_REFUSED", "当前环境未接通供应商检测，测试没有发出。");
    }
    if (input.feature === "storyboard" && input.vendor === "bailian") return probeBailianImage(input, fetchImpl, limits);
    if (input.feature === "storyboard" && input.vendor === "openai") return probeOpenAiImage(input, fetchImpl);
    if (input.feature === "voice" && input.vendor === "minimax") return probeMiniMaxVoice(input, fetchImpl);
    if (input.feature === "voice" && input.vendor === "bailian") return probeBailianVoice(input, fetchImpl);
    if (input.vendor === "bailian" || input.vendor === "ff-api") {
      return input.kind === "admin_test" ? probeWritingTitle(input, fetchImpl) : refusedProbe(input);
    }
    return probeDeepseekWriting({ apiKey: input.apiKey, model: input.model, fetchImpl });
  };
}
