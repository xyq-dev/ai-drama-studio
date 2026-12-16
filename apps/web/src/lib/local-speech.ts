import { speechVoiceSchema, type SpeechVoice } from "@ai-drama/contracts";
import type { CatalogVoiceChoice } from "./creator-board";
import { withSession } from "./site-session";
import { ApiError } from "./studio-client";

export interface LocalVoice extends CatalogVoiceChoice, SpeechVoice {
  description: string;
}
export interface LocalVoiceCatalog {
  accountId: string;
  available: boolean;
  reasonCode: string | null;
  catalogVersion: string;
  voices: LocalVoice[];
}
type LocalSpeechRequest = { voiceId: string; sample: true } | { voiceId: string; text: string; speed: number };

export function localSpeechIssue(text: string, speed: number): string | null {
  if (!/[\p{L}\p{N}]/u.test(text)) return "请先填写台词。";
  if (/[\p{Cc}\p{Cs}]/u.test(text.trim())) return "台词含换行或无效字符，请先拆句。";
  if (text.trim().length > 160) return "台词超过 160 字，请先拆句。";
  if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.4) return "请将语速调到 0.70–1.40 倍。";
  return null;
}

async function request(projectId: string, init: RequestInit) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/local-speech`,
    { ...init, credentials: "same-origin", cache: "no-store", redirect: "error" },
  );
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error;
    throw new ApiError(response.status, error?.code ?? "LOCAL_SPEECH_FAILED",
      typeof error?.message === "string" ? error.message : "本地配音暂不可用，请稍后重试。");
  }
  return response;
}

function validVoice(item: LocalVoice) {
  if (!item || typeof item !== "object") return false;
  const { description, speedMin, speedMax, ...voice } = item;
  return typeof description === "string" && speechVoiceSchema.safeParse(voice).success
    && voice.voiceId === voice.catalogVoiceId && speedMin === voice.capabilities.speedMin && speedMax === voice.capabilities.speedMax;
}

export async function fetchLocalVoices(projectId: string, signal?: AbortSignal): Promise<LocalVoiceCatalog> {
  const response = await request(projectId, { method: "GET", signal, headers: { Accept: "application/json" } });
  const result = await response.json().catch(() => null) as LocalVoiceCatalog | null;
  if (!result || typeof result.accountId !== "string" || !result.accountId.trim() || typeof result.available !== "boolean"
    || typeof result.catalogVersion !== "string" || !Array.isArray(result.voices)
    || !result.voices.every(validVoice) || (result.available && !result.voices.length)
    || new Set(result.voices.map(v => v.voiceId)).size !== result.voices.length) {
    throw new ApiError(502, "INVALID_RESPONSE", "本地音色目录无法核对，请刷新页面。");
  }
  return result;
}

/** Send the selected line or a fixed sample request. Never send the script, project draft or provider credentials. */
export async function synthesizeLocal(projectId: string, body: LocalSpeechRequest, signal?: AbortSignal): Promise<Blob> {
  const issue = "sample" in body ? null : localSpeechIssue(body.text, body.speed);
  if (!body.voiceId?.trim() || issue) throw new ApiError(400, "LOCAL_SPEECH_INVALID", issue ?? "请先分配音色。");
  const response = await request(projectId, {
    method: "POST", signal, headers: { Accept: "audio/wav", "Content-Type": "application/json" },
    body: JSON.stringify("sample" in body ? { voiceId: body.voiceId, sample: true }
      : { voiceId: body.voiceId, text: body.text, speed: body.speed }),
  });
  const invalid = () => new ApiError(502, "INVALID_RESPONSE", "没有收到有效的 WAV 录音，请重试。");
  if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "audio/wav") throw invalid();
  const wav = await response.blob();
  const view = new DataView(await wav.slice(0, 44).arrayBuffer());
  // The local engine returns a canonical 44-byte WAV header and mono PCM16 at 24 kHz.
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
  if (wav.size <= 44 || wav.size > 44 + 48_000 * 96 || wav.size % 2 !== 0 || tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(12) !== "fmt " || tag(36) !== "data"
    || view.getUint32(4, true) + 8 !== wav.size || view.getUint32(40, true) + 44 !== wav.size
    || view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1
    || view.getUint32(24, true) !== 24_000 || view.getUint32(28, true) !== 48_000
    || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16) throw invalid();
  return wav;
}
