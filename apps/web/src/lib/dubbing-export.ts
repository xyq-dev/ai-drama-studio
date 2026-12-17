export const DUBBING_MAX_AUDIO_BYTES = 128 * 1024 * 1024;
export const DUBBING_MAX_LINES = 1_000;
type Version = "A" | "B" | "同步版" | "原音";

export interface DubbingExport {
  title: string;
  episodeNo: number;
  lines: Array<{
    text: string;
    speakerName: string;
    shot: number;
    startMs: number | null;
    voiceName: string;
    speed: number;
    instruction: string;
    selected: Version | null;
    takes: Array<{ label: Version; blob: Blob; durationMs: number; voiceName?: string; speed?: number }>;
  }>;
}

interface Entry { path: string; data: Blob }

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

// Only read one chunk at a time. The final Blob references the original audio directly.
async function crc32(data: Blob) {
  let crc = 0xffffffff;
  const chunk = 1024 * 1024;
  for (let at = 0; at < data.size; at += chunk) {
    const bytes = new Uint8Array(await data.slice(at, at + chunk).arrayBuffer());
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** ZIP32 STORE. The caller bounds the entry count and total size and supplies only generated paths. */
async function archive(entries: Entry[]): Promise<Blob> {
  const body: BlobPart[] = [];
  const directory: BlobPart[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const { path, data } of entries) {
    const name = new TextEncoder().encode(path);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x800, true); // UTF-8 filenames
    local.setUint16(12, 0x21, true); // 1980-01-01, deterministic DOS date
    local.setUint32(14, await crc32(data), true);
    local.setUint32(18, data.size, true);
    local.setUint32(22, data.size, true);
    local.setUint16(26, name.length, true);
    body.push(local, name, data);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(local.buffer, 4, 26));
    central.setUint32(42, offset, true);
    directory.push(central, name);
    offset += local.byteLength + name.length + data.size;
    directorySize += central.byteLength + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...body, ...directory, end], { type: "application/zip" });
}

// File.type can be empty for imports, or application/octet-stream for historical assets.
async function audioExtension(blob: Blob) {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const head = String.fromCharCode(...bytes);
  if (head.startsWith("RIFF") && head.endsWith("WAVE")) return "wav";
  if (head.startsWith("OggS")) return "ogg";
  if (head.startsWith("fLaC")) return "flac";
  if (head.slice(4, 8) === "ftyp") return "m4a";
  if (head.startsWith("\x1a\x45\xdf\xa3")) return "webm";
  if (bytes[0] === 255 && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "aac";
  if (head.startsWith("ID3") || (bytes[0] === 255 && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "mp3";
  throw new Error("有一条录音格式无法识别，请重新导入录音。");
}

function timestamp(ms: number) {
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${two(ms / 3600000)}:${two(ms / 60000 % 60)}:${two(ms / 1000 % 60)},${String(ms % 1000).padStart(3, "0")}`;
}

export async function exportDubbing(input: DubbingExport): Promise<Blob> {
  if (!input.lines.length || input.lines.length > DUBBING_MAX_LINES) {
    throw new Error("每次可导出 1 至 1000 句对白。");
  }
  const audio: Entry[] = [];
  const lines = [];
  const cues: string[] = [];
  let bytes = 0;
  const digits = Math.max(3, String(input.lines.length).length);
  for (const [index, line] of input.lines.entries()) {
    const number = index + 1;
    const versions = new Set<Version>();
    const takes = [];
    for (const take of line.takes) {
      const { label, blob, durationMs, voiceName, speed } = take;
      if (!["A", "B", "同步版", "原音"].includes(label) || versions.has(label) || !blob.size) {
        throw new Error(`第 ${number} 句的录音版本无效，请重新载入。`);
      }
      versions.add(label);
      bytes += blob.size;
      if (bytes > DUBBING_MAX_AUDIO_BYTES) throw new Error("录音总量超过 128 MiB，请减少备选录音再导出。");
      const selected = line.selected === label;
      const path = `${selected ? "已采用" : "备选"}/${String(number).padStart(digits, "0")}-${label}.${await audioExtension(blob)}`;
      audio.push({ path, data: blob });
      takes.push({ version: label, path, durationMs, voiceName, speed });
      // Never invent a time for an unplaced line or a take whose duration is unknown.
      const text = line.text.replace(/[\r\n]+/g, " ").trim();
      if (selected && text && line.startMs !== null && Number.isFinite(line.startMs) && line.startMs >= 0
        && Number.isFinite(durationMs) && Math.round(durationMs) > 0) {
        const start = Math.round(line.startMs);
        cues.push(`${cues.length + 1}\r\n${timestamp(start)} --> ${timestamp(start + Math.round(durationMs))}\r\n${text}\r\n\r\n`);
      }
    }
    if (line.selected !== null && !versions.has(line.selected)) {
      throw new Error(`第 ${number} 句已采用的录音缺失，请重新载入后导出。`);
    }
    // Allowlist the portable fields. Do not serialize internal ids, Blob URLs, or signed asset URLs.
    lines.push({ number, shot: line.shot, startMs: line.startMs, speakerName: line.speakerName,
      text: line.text, voiceName: line.voiceName, speed: line.speed, instruction: line.instruction,
      selected: line.selected, takes });
  }
  const plan = { schema: "hongguo.dubbing.v1", title: input.title, episodeNo: input.episodeNo, lines };
  const manifest = new Blob([JSON.stringify(plan, null, 2)]);
  const subtitles = new Blob(cues);
  if (manifest.size + subtitles.size > 8 * 1024 * 1024) throw new Error("配音方案过大，请精简文字后再导出。");
  const entries = [{ path: "配音方案.json", data: manifest }];
  if (cues.length) entries.push({ path: "已采用.srt", data: subtitles });
  return archive([...entries, ...audio]);
}
