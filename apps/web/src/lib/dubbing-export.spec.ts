import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DUBBING_MAX_AUDIO_BYTES, DUBBING_MAX_LINES, exportDubbing, type DubbingExport } from "./dubbing-export";

type Line = DubbingExport["lines"][number];
const wav = new Blob(["RIFF\x00\x00\x00\x00WAVE", new Uint8Array(1024 * 1024)]);
const line: Line = {
  text: "爸？", speakerName: "阿满", shot: 12, startMs: 26930, voiceName: "女声", speed: 0.89,
  instruction: "气息很轻", selected: "A", takes: [{ label: "A", blob: wav, durationMs: 1080 }],
};
const make = (...lines: Line[]) => exportDubbing({ title: "../灯塔", episodeNo: 1, lines });

// Independently walk the central directory, dereference its local records and verify each payload.
async function unpack(archive: Blob) {
  expect(archive.type).toBe("application/zip");
  const bytes = Buffer.from(await archive.arrayBuffer());
  const end = bytes.length - 22;
  expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
  let cursor = bytes.readUInt32LE(end + 16);
  expect(cursor + bytes.readUInt32LE(end + 12)).toBe(end);
  const entries = new Map<string, Buffer>();
  while (cursor < end) {
    expect(bytes.readUInt32LE(cursor)).toBe(0x02014b50);
    expect(bytes.readUInt16LE(cursor + 8)).toBe(0x800);
    expect(bytes.readUInt16LE(cursor + 10)).toBe(0);
    const size = bytes.readUInt32LE(cursor + 24);
    const length = bytes.readUInt16LE(cursor + 28);
    const name = bytes.toString("utf8", cursor + 46, cursor + 46 + length);
    const local = bytes.readUInt32LE(cursor + 42);
    expect(bytes.readUInt32LE(local)).toBe(0x04034b50);
    expect(bytes.toString("utf8", local + 30, local + 30 + length)).toBe(name);
    const start = local + 30 + length;
    const data = bytes.subarray(start, start + size);
    expect(crc32(data)).toBe(bytes.readUInt32LE(cursor + 16));
    expect(crc32(data)).toBe(bytes.readUInt32LE(local + 14));
    entries.set(name, data);
    cursor += 46 + length;
  }
  expect(entries.size).toBe(bytes.readUInt16LE(end + 10));
  return entries;
}

describe("配音方案 ZIP", () => {
  it("keeps the original, adopted and alternative bytes, without exporting private fields", async () => {
    const source = { label: "原音" as const, durationMs: 1204, blob: new Blob(["OggS…"]), url: "https://private.invalid" };
    const alternative = { label: "B" as const, durationMs: 720, voiceName: "样音", speed: 1.1, blob: new Blob(["ID3…"]) };
    const first = { ...line, key: "private-id", takes: [...line.takes, alternative] };
    const second: Line = { ...line, selected: "原音", takes: [source], startMs: 3599999, text: "石湾灯塔，\n\n听得见吗？" };
    const entries = await unpack(await make(first, second, { ...line, selected: null, takes: [] }));
    expect([...entries.keys()]).toEqual(["配音方案.json", "已采用.srt", "已采用/001-A.wav", "备选/001-B.mp3", "已采用/002-原音.ogg"]);
    expect(entries.get("已采用/001-A.wav")!.equals(Buffer.from(await wav.arrayBuffer()))).toBe(true);
    expect(entries.get("备选/001-B.mp3")!.toString()).toBe("ID3…");
    const payload = entries.get("配音方案.json")!.toString();
    expect(payload).not.toContain("private");
    expect(JSON.parse(payload)).toMatchObject({
      title: "../灯塔", episodeNo: 1, lines: [
        { speakerName: "阿满", instruction: "气息很轻", speed: 0.89, selected: "A",
          takes: [{ path: "已采用/001-A.wav" }, { path: "备选/001-B.mp3", voiceName: "样音", speed: 1.1 }] },
        { selected: "原音" }, { selected: null, takes: [] },
      ],
    });
    expect(entries.get("已采用.srt")!.toString()).toBe(
      "1\r\n00:00:26,930 --> 00:00:28,010\r\n爸？\r\n\r\n" +
      "2\r\n00:59:59,999 --> 01:00:01,203\r\n石湾灯塔， 听得见吗？\r\n\r\n",
    );
  });

  it("does not invent cues when there are no selected versions with valid times", async () => {
    const entries = await unpack(await make({ ...line, selected: null }, { ...line, startMs: null }));
    expect(entries.has("已采用.srt")).toBe(false);
    expect(entries.has("备选/001-A.wav")).toBe(true);
    expect(entries.has("已采用/002-A.wav")).toBe(true);
  });

  it("identifies the container from the bytes, including imports with misleading MIME types", async () => {
    const inputs = ["fLaC", "1234ftyp", new Uint8Array([0xff, 0xf1]), new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])];
    const entries = await unpack(await make(...inputs.map(data => ({
      ...line, takes: [{ label: "A" as const, blob: new Blob([data], { type: "audio/mpeg" }), durationMs: 100 }],
    }))));
    expect([...entries.keys()].slice(-4)).toEqual(["已采用/001-A.flac", "已采用/002-A.m4a", "已采用/003-A.aac", "已采用/004-A.webm"]);
  });

  it("rejects invalid archives before producing a partial file", async () => {
    await expect(make(...Array<Line>(DUBBING_MAX_LINES + 1).fill(line))).rejects.toThrow(/1000/);
    const excessive = { size: DUBBING_MAX_AUDIO_BYTES + 1 } as Blob;
    await expect(make({ ...line, takes: [{ label: "A", blob: excessive, durationMs: 1 }] })).rejects.toThrow(/128/);
    await expect(make({ ...line, takes: [] })).rejects.toThrow(/缺失/);
    await expect(make({ ...line, takes: [...line.takes, ...line.takes] })).rejects.toThrow(/版本无效/);
    await expect(make({ ...line, takes: [{ label: "A", blob: new Blob(["oops"]), durationMs: 1 }] })).rejects.toThrow(/格式/);
  });
});
