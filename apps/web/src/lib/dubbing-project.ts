import { assetContentUrl, playable, type BoardLine, type BoardShot } from "./creator-board";
import { DUBBING_MAX_AUDIO_BYTES, exportDubbing, type DubbingExport } from "./dubbing-export";

export type Slot = "A" | "B";
export interface Recording {
  takeId?: string;
  engine?: "kokoro" | "bailian" | "import";
  model?: string;
  voiceId?: string;
  blob: Blob;
  durationMs: number;
  voiceName: string;
  speed: number;
  peaks: number[];
  /** Loudest sample before normalization. Missing on recordings saved before this field existed. */
  peak?: number;
}
export interface Direction {
  instruction?: string;
  speed?: number;
  assigned?: { id: string; name: string };
  takes?: Partial<Record<Slot, Recording>>;
  selected?: Slot;
  synced?: Recording;
}
export interface DubbingDraft {
  revision: number;
  voices: Record<string, { id: string; name: string; locked?: boolean }>;
  cues: Record<string, Direction>;
}
export interface Cue extends BoardLine { startMs: number | null; shot: BoardShot; number: number }
export function emptyDraft(): DubbingDraft { return { revision: 0, voices: {}, cues: {} }; }

export function timecode(ms: number) {
  const ticks = Math.round(ms / 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(Math.floor(ticks / 6000)) + ":" + pad(Math.floor(ticks / 100) % 60) + "." + pad(ticks % 100);
}

// Keep the plan's audio bound to its input revision. Only split a raw, unplanned dialogue on explicit line breaks.
function splitRaw(line: BoardLine, shot: BoardShot): BoardLine[] {
  if (line.status !== "unassigned") return [line];
  return line.text.split(/\r?\n/).map(text => text.trim()).filter(Boolean).map((text, index) => {
    const prefix = /^([^：:\n]{1,30})[：:]\s*(.+)$/u.exec(text);
    const name = prefix?.[1]?.trim();
    const people = shot.characterOptions ?? [];
    const matches = name ? people.filter(person => person.name === name) : [];
    const actor = matches.length === 1 ? matches[0] : undefined;
    const narrator = name === "旁白";
    return { ...line, key: line.key + ":" + index, speakerId: actor?.id ?? (narrator ? "narrator" : ""),
      speakerName: actor?.name ?? (narrator ? "旁白" : "待分配"), text: actor || narrator ? prefix?.[2] ?? text : text };
  });
}
export function episodeCues(shots: BoardShot[], draft: DubbingDraft) {
  const cues: Cue[] = [];
  let cursor: number | null = 0;
  for (const shot of shots) {
    let offset: number | null = cursor;
    for (const line of shot.lines.flatMap(item => splitRaw(item, shot))) {
      // Unplanned lines may have no server revision. Never reuse a recording after the underlying text changes.
      const key = JSON.stringify([shot.shotRevisionId, line.key, line.lineInputRevisionId || line.text]);
      const saved = draft.cues[key];
      const speakerId = saved?.assigned?.id || line.speakerId;
      const speakerName = saved?.assigned?.name || line.speakerName;
      const prefix = line.text.match(/^([^：:]{1,30})[：:]\s*(.+)$/u);
      const text = saved?.assigned && prefix?.[1]?.trim() === speakerName ? prefix?.[2] ?? line.text : line.text;
      const cue: Cue = { ...line, text, key, speakerId, speakerName,
        startMs: offset, number: cues.length + 1, shot };
      cues.push(cue);
      const duration = chosen(saved)?.durationMs ?? (playable(cue) ? cue.durationMs : null);
      offset = offset != null && duration != null ? offset + duration : null;
    }
    cursor = cursor != null && shot.plannedDurationMs != null ? cursor + shot.plannedDurationMs : null;
  }
  return { cues, durationMs: cursor };
}

export function chosen(direction?: Direction) {
  return direction?.synced ?? (direction?.selected ? direction.takes?.[direction.selected] : undefined);
}
export function putRecording(direction: Direction, recording: Recording): Direction {
  const takes = direction.takes ?? {};
  if (takes.A && takes.B) throw new Error("已保留两版录音，请先移除一版。");
  return { ...direction, takes: { ...takes, [takes.A ? "B" : "A"]: recording } };
}

export async function inspectRecording(blob: Blob, voiceName: string, speed: number): Promise<Recording> {
  if (!blob.size || blob.size > 12 * 1024 * 1024 || !/^audio\/(x-wav|wav|wave|mpeg|mp3|mp4|x-m4a|aac|ogg|webm|flac|x-flac)$/i.test(blob.type)) {
    throw new Error("请选择 12 MB 以内的 WAV、MP3、M4A、AAC、OGG、WebM 或 FLAC 音频。");
  }
  const context = new OfflineAudioContext(1, 1, 16000);
  const audio = await context.decodeAudioData(await blob.arrayBuffer()).catch(() => null);
  if (!audio || !audio.length || !(audio.duration > 0 && audio.duration <= 120)) {
    throw new Error("无法解码录音或时长超过 120 秒，请换用较短的 WAV 文件。");
  }
  const samples = audio.getChannelData(0);
  const peaks = Array.from({ length: 56 }, (_, index) => {
    let peak = 0;
    for (let i = Math.floor(samples.length * index / 56); i < Math.floor(samples.length * (index + 1) / 56); i++) {
      peak = Math.max(peak, Math.abs(samples[i] ?? 0));
    }
    return peak;
  });
  const peak = Math.max(0, ...peaks);
  const scale = Math.max(0.0001, peak);
  return { blob, voiceName, speed, durationMs: Math.round(audio.duration * 1000), peak, peaks: peaks.map(value => value / scale) };
}

export function assessRecording(recording: Pick<Recording, "durationMs" | "peak">, plannedMs: number | null) {
  const notes: string[] = [];
  if (recording.peak != null && recording.peak < 0.01) notes.push("这段录音几乎没有声音，请重试或更换音色。");
  if (recording.peak != null && recording.peak > 0.98) notes.push("这段录音可能已经削波，可以降低音量后重试。");
  if (plannedMs != null && recording.durationMs > plannedMs + 800) {
    notes.push("这句配音比镜头长 " + ((recording.durationMs - plannedMs) / 1000).toFixed(1) + " 秒，可以提高语速或调整台词。");
  }
  return notes;
}

export async function buildDubbingArchive(title: string, episodeNo: number, cues: Cue[], draft: DubbingDraft) {
  const lines: DubbingExport["lines"] = [];
  let size = 0;
  for (const cue of cues) {
    const data = draft.cues[cue.key];
    const takes: DubbingExport["lines"][number]["takes"] = [];
    for (const label of ["A", "B"] as const) {
      const take = data?.takes?.[label];
      if (take) takes.push({ label, blob: take.blob, durationMs: take.durationMs, voiceName: take.voiceName, speed: take.speed });
    }
    let selected: DubbingExport["lines"][number]["selected"] = data?.selected ?? null;
    if (data?.synced) {
      const { blob, durationMs, voiceName, speed } = data.synced;
      takes.push({ label: "同步版", blob, durationMs, voiceName, speed });
      selected = "同步版";
    }
    if (!selected && playable(cue) && cue.assetId) {
      const response = await fetch(assetContentUrl(cue.assetId), { cache: "no-store" });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("audio/")) {
        throw new Error("第 " + cue.number + " 句原音读取失败，请重新载入。");
      }
      const blob = await response.blob();
      takes.push({ label: "原音", blob, durationMs: cue.durationMs ?? (await inspectRecording(blob, "原音", 1)).durationMs });
      selected = "原音";
    }
    size += takes.reduce((sum, take) => sum + take.blob.size, 0);
    if (size > DUBBING_MAX_AUDIO_BYTES) throw new Error("本集录音总量超过 128 MB，请先下载并移除多余的备选。");
    lines.push({ text: cue.text, speakerName: cue.speakerName, shot: cue.shot.ordinal, startMs: cue.startMs,
      instruction: data?.instruction ?? cue.delivery, voiceName: draft.voices[cue.speakerId]?.name ?? "", speed: data?.speed ?? 1,
      selected, takes });
  }
  return exportDubbing({ title, episodeNo, lines });
}
