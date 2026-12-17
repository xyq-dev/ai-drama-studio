import { BAILIAN_TTS_MODEL, KOKORO_MODEL } from "@ai-drama/contracts";
import { inspectRecording, putRecording, type Cue, type DubbingDraft, type Recording } from "./dubbing-project";
import { withSession } from "./site-session";

type Take = {
  id: string; lineId: string; episodeId: string; adopted: boolean;
  engine: Recording["engine"]; voiceId: string; model: string;
};
const endpoint = (projectId: string) => "/api/v1/projects/" + encodeURIComponent(projectId) + "/dubbing-takes";

// MP3, M4A, stereo and non-24k imports stay untouched in the local A/B slots.
export async function importWav(blob: Blob) {
  const audio = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(await blob.arrayBuffer());
  if (!audio.length || audio.length > 120 * 24000) throw new Error("导入录音需在 120 秒以内。");
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const bytes = new ArrayBuffer(44 + audio.length * 2);
  const header = new DataView(bytes);
  const data = new Uint8Array(bytes);
  data.set(new TextEncoder().encode("RIFF"), 0);
  data.set(new TextEncoder().encode("WAVEfmt "), 8);
  data.set(new TextEncoder().encode("data"), 36);
  header.setUint32(4, bytes.byteLength - 8, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 24000, true);
  header.setUint32(28, 48000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, audio.length * 2, true);
  for (let i = 0; i < audio.length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i]!;
    const sample = Math.max(-1, Math.min(1, sum / channels.length));
    header.setInt16(44 + 2 * i, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export async function rememberTake(projectId: string, cue: Cue, recording: Recording): Promise<Recording> {
  const api = withSession(globalThis.fetch.bind(globalThis));
  const options = { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error" } as const;
  const engine = recording.voiceId && recording.engine ? recording.engine : "import";
  const meta = {
    episodeId: cue.shot.episodeId, shotId: cue.shot.shotId, lineId: cue.key,
    characterId: cue.speakerId || "narrator", voiceId: recording.voiceId || "imported", engine,
    model: recording.model ?? (engine === "kokoro" ? KOKORO_MODEL : engine === "bailian" ? BAILIAN_TTS_MODEL : "import"),
    adopted: true, durationMs: recording.durationMs,
  };
  const blob = !recording.takeId && engine === "import" ? await importWav(recording.blob) : recording.blob;
  const response = recording.takeId
    ? await api(endpoint(projectId), { ...options, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ takeId: recording.takeId, lineId: cue.key }) })
    : await api(endpoint(projectId) + "/audio", { ...options, headers: {
      "Content-Type": "application/octet-stream",
      "X-Dubbing-Metadata": btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(meta)))),
    }, body: blob });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.id !== "string" || (recording.takeId && body.id !== recording.takeId && (body.lineId !== cue.key || !body.adopted))) {
    throw new Error(body?.error?.message || "正式录音未保存。本机录音仍在，请重新采用。");
  }
  return { ...recording, blob, takeId: body.id, engine, model: meta.model, voiceId: meta.voiceId };
}

export async function syncRecordings(projectId: string, episode: string, draft: DubbingDraft, signal?: AbortSignal) {
  const get = withSession(globalThis.fetch.bind(globalThis));
  const options = { method: "GET", signal, credentials: "same-origin", cache: "no-store" } as const;
  const response = await get(endpoint(projectId), options);
  const body = response.ok ? await response.json() : null;
  if (!Array.isArray(body?.takes)) throw new Error("未能核对服务器已采用录音，请重试。");
  const selected = new Map<string, Take>();
  for (const take of body.takes as Take[]) {
    if (!take.id || !take.lineId || take.episodeId !== episode) continue;
    if (take.adopted || !selected.has(take.lineId)) selected.set(take.lineId, take);
  }
  const cues = { ...draft.cues };
  for (const [lineId, take] of selected) {
    const local = cues[lineId] ?? {};
    const { A, B } = local.takes ?? {};
    if (!take.adopted && (A || B || local.synced)) continue;
    const slot = A?.takeId === take.id ? "A" : B?.takeId === take.id ? "B" : undefined;
    if (slot) {
      cues[lineId] = { ...local, selected: slot, synced: undefined };
      continue;
    }
    if (local.synced?.takeId === take.id) continue;
    const audio = await get(endpoint(projectId) + "/" + encodeURIComponent(take.id), options);
    if (!audio.ok) throw new Error("正式录音读取失败，请刷新后重试。");
    const recording = {
      ...await inspectRecording(await audio.blob(), take.voiceId || "配音", 1),
      takeId: take.id, voiceId: take.voiceId, engine: take.engine, model: take.model,
    };
    // Keep both local candidates. An adopted third version is a distinct server choice.
    if (A && B) cues[lineId] = { ...local, selected: undefined, synced: recording };
    else cues[lineId] = { ...putRecording(local, recording), selected: take.adopted ? (A ? "B" : "A") : undefined, synced: undefined };
  }
  return { ...draft, cues };
}
