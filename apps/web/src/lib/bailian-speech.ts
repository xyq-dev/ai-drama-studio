import { BAILIAN_PRICE_FEN_PER_TEN_THOUSAND, BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL, bailianBillableCharacters, bailianPriceLabel,
  speechVoiceSchema, type SpeechVoice } from "@ai-drama/contracts";
import type { CatalogVoiceChoice } from "./creator-board";
import { withSession } from "./site-session";
import { ApiError } from "./studio-client";

export interface BailianVoice extends CatalogVoiceChoice, SpeechVoice {
  description: string;
}
export interface BailianVoiceCatalog {
  accountId: string;
  available: boolean;
  recommendationEnabled: boolean;
  generationEnabled: boolean;
  reasonCode: string | null;
  catalogVersion: string;
  voices: BailianVoice[];
}
type BailianSpeechRequest = { voiceId: string; confirmed: true } & (
  { sample: true } | { text: string; speed: number; instruction?: string }
);

export const BAILIAN_PRICE_NOTE = "¥" + (BAILIAN_PRICE_FEN_PER_TEN_THOUSAND / 100).toFixed(2) + "/万字符，汉字计 2 个字符。实际费用以百炼账单为准。";

export function bailianSpeechIssue(text: string, speed: number, instruction = ""): string | null {
  if (!/[\p{L}\p{N}]/u.test(text)) return "请先填写台词。";
  if (/[\p{Cc}\p{Cs}]/u.test(text.trim())) return "台词含换行或无效字符，请先拆句。";
  if (text.trim().length > 160) return "台词超过 160 字，请先拆句。";
  if (instruction.length > 500 || /[\p{Cc}\p{Cs}]/u.test(instruction.replace(/[\r\n\t]/g, ""))) return "表演指令请控制在 500 字内，并移除无效字符。";
  if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.4) return "请将语速调到 0.70–1.40 倍。";
  return null;
}

async function request(projectId: string, init: RequestInit, route = "bailian-speech") {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/${route}`,
    { ...init, credentials: "same-origin", cache: "no-store", redirect: "error" },
  );
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error;
    throw new ApiError(response.status, error?.code ?? "BAILIAN_SPEECH_FAILED",
      typeof error?.message === "string" ? error.message : "未收到百炼配音结果，请先核对账单。");
  }
  return response;
}

function validVoice(item: BailianVoice) {
  if (!item || typeof item !== "object") return false;
  const { description, speedMin, speedMax, ...voice } = item;
  return typeof description === "string" && speechVoiceSchema.safeParse(voice).success
    && voice.providerKey === "bailian-tts" && voice.model === BAILIAN_TTS_MODEL
    && voice.voiceId === voice.catalogVoiceId && speedMin === voice.capabilities.speedMin && speedMax === voice.capabilities.speedMax;
}

export async function fetchBailianVoices(projectId: string, signal?: AbortSignal): Promise<BailianVoiceCatalog> {
  const response = await request(projectId, { method: "GET", signal, headers: { Accept: "application/json" } });
  const result = await response.json().catch(() => null) as BailianVoiceCatalog | null;
  if (!result || typeof result.accountId !== "string" || !result.accountId.trim() || typeof result.available !== "boolean"
    || (result.recommendationEnabled !== undefined && typeof result.recommendationEnabled !== "boolean")
    || (result.generationEnabled !== undefined && typeof result.generationEnabled !== "boolean")
    || result.catalogVersion !== BAILIAN_TTS_MODEL || !Array.isArray(result.voices)
    || !result.voices.every(validVoice) || result.available !== (result.voices.length > 0)
    || new Set(result.voices.map(v => v.voiceId)).size !== result.voices.length) {
    throw new ApiError(502, "INVALID_RESPONSE", "百炼音色目录无法核对，请刷新页面。");
  }
  // Earlier deployments exposed only the master switch.
  return { ...result, recommendationEnabled: result.available && result.recommendationEnabled !== false,
    generationEnabled: result.available && result.generationEnabled !== false };
}

/** Send the selected line or a fixed sample request. Never send the script, project draft or provider credentials. */
export async function synthesizeBailian(projectId: string, body: BailianSpeechRequest, signal?: AbortSignal): Promise<Blob> {
  return speak(projectId, body, signal, "bailian-speech");
}

/** One synthesis entry. The server chooses Kokoro or Bailian from the saved default. */
export async function synthesizeDubbing(projectId: string, body: BailianSpeechRequest, signal?: AbortSignal): Promise<Blob> {
  return speak(projectId, body, signal, "dubbing-speech");
}

async function speak(projectId: string, body: BailianSpeechRequest, signal: AbortSignal | undefined, route: string): Promise<Blob> {
  if (body.confirmed !== true) throw new ApiError(400, "BAILIAN_SPEECH_INVALID", "请先确认百炼配音费用。");
  const issue = "sample" in body ? null : bailianSpeechIssue(body.text, body.speed, body.instruction);
  if (!body.voiceId?.trim() || issue) throw new ApiError(400, "BAILIAN_SPEECH_INVALID", issue ?? "请先分配音色。");
  const response = await request(projectId, {
    method: "POST", signal,
    headers: { Accept: "audio/wav", "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify("sample" in body ? { voiceId: body.voiceId, sample: true, confirmed: true }
      : { voiceId: body.voiceId, text: body.text.trim(), speed: body.speed, confirmed: true, instruction: body.instruction?.trim() || undefined }),
  }, route);
  const invalid = () => new ApiError(502, "INVALID_RESPONSE", "未收到有效录音，百炼可能已计费，请先核对账单。");
  if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "audio/wav") throw invalid();
  const wav = await response.blob();
  const view = new DataView(await wav.slice(0, 44).arrayBuffer());
  // The API returns a canonical 44-byte WAV header and mono PCM16 at 24 kHz.
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
  if (wav.size <= 44 || wav.size > 44 + 48_000 * 96 || wav.size % 2 !== 0 || tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(12) !== "fmt " || tag(36) !== "data"
    || view.getUint32(4, true) + 8 !== wav.size || view.getUint32(40, true) + 44 !== wav.size
    || view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1
    || view.getUint32(24, true) !== 24_000 || view.getUint32(28, true) !== 48_000
    || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16) throw invalid();
  return wav;
}

// Only explicit pre-dispatch rejections are safe to resubmit without a duplicate-charge warning.
export function bailianChargeUncertain(error: unknown) {
  if (!(error instanceof ApiError)) return true;
  if (["BAILIAN_SPEECH_REJECTED", "BAILIAN_SPEECH_UNAVAILABLE", "BAILIAN_QUOTA_UNAVAILABLE", "BAILIAN_SPEECH_CANCELLED"].includes(error.code)) return false;
  return ![400, 401, 403, 404, 429].includes(error.status);
}

// Only cache fixed samples for this episode. Null records an ambiguous attempt to warn before any new charge.
export async function previewDubbingVoice(projectId: string, voice: BailianVoice, cache: Map<string, Blob | null>, signal: AbortSignal) {
  return previewSample(projectId, voice, cache, signal, synthesizeDubbing);
}

export async function previewBailianVoice(projectId: string, voice: BailianVoice, cache: Map<string, Blob | null>, signal: AbortSignal) {
  return previewSample(projectId, voice, cache, signal, synthesizeBailian);
}

async function previewSample(projectId: string, voice: BailianVoice, cache: Map<string, Blob | null>, signal: AbortSignal, speak: typeof synthesizeBailian) {
  const cached = cache.get(voice.voiceId);
  if (cached) return cached;
  const count = bailianBillableCharacters(BAILIAN_SAMPLE_TEXT);
  const warning = cached === null ? "上次样音请求可能已计费。请先核对账单，重新生成可能重复收费。\n" : "";
  if (signal.aborted || !window.confirm(`${warning}向阿里云百炼发送固定示范句，生成「${voice.name}」样音？\n${count} 个计费字符，预计 ${bailianPriceLabel(count)}。\n会员生成样音使用 1 次配音额度。\n${BAILIAN_PRICE_NOTE}`)) return null;
  try {
    const audio = await speak(projectId, { voiceId: voice.voiceId, sample: true, confirmed: true }, signal);
    cache.set(voice.voiceId, audio);
    return audio;
  } catch (error) {
    if (bailianChargeUncertain(error) && !cache.has(voice.voiceId)) cache.set(voice.voiceId, null);
    throw error;
  }
}
