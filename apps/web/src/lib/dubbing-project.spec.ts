import { describe, expect, it } from "vitest";
import { assembleShot, type BoardLine, type BoardShot } from "./creator-board";
import { chosen, emptyDraft, episodeCues, inspectRecording, putRecording, timecode, type Recording } from "./dubbing-project";
import { draftKey } from "./dubbing-storage";

function shot(id: string, text: string, duration: number | null = 1000): BoardShot {
  const base = assembleShot({ id: "episode", episodeNo: 1 }, { entityId: id }, [], null, null);
  const line: BoardLine = { key: id, lineId: "", lineInputRevisionId: "", text, speakerName: "", speakerId: "",
    shotRevisionId: id, episodeId: "episode", status: "unassigned", assetId: null, durationMs: null, delivery: "" };
  return { ...base, plannedDurationMs: duration, characterOptions: [{ id: "a", name: "阿满" }], lines: text ? [line] : [] };
}
const take: Recording = { blob: new Blob(["audio"]), durationMs: 511, speed: 1.12, voiceName: "测试", peaks: [] };

describe("dubbing project", () => {
  it("binds explicit role prefixes only, retains all other dialogue, and separates identical lines", () => {
    const source = shot("s", "阿满：爸？\n旁白: 第二天。\n10:00 见。\n阿满：爸？");
    const { cues } = episodeCues([source], emptyDraft());
    expect(cues.map(c => [c.speakerId, c.text])).toEqual([["a","爸？"],["narrator","第二天。"],["","10:00 见。"],["a","爸？"]]);
    expect(new Set(cues.map(c => c.key)).size).toBe(4);
    source.characterOptions?.push({id: "b", name: "阿满"});
    expect(episodeCues([source], emptyDraft()).cues[0]?.speakerId).toBe("");
  });
  it("counts silent shots and computes offsets only from adopted recordings and known durations", () => {
    const shots = [shot("start", "", 29610), shot("s", "阿满：爸？\n旁白：天亮了。", null), shot("t", "等待")];
    const draft = emptyDraft();
    const { cues } = episodeCues(shots, draft);
    expect(cues.map(c => c.startMs)).toEqual([29610, null, null]);
    draft.cues[cues[0]!.key] = putRecording({}, take);
    expect(episodeCues(shots, draft).cues[1]?.startMs).toBeNull();
    draft.cues[cues[0]!.key]!.selected = "A";
    expect(episodeCues(shots, draft).cues.map(c => c.startMs)).toEqual([29610, 30121, null]);
    expect(timecode(29610)).toBe("00:29.61");
    expect(timecode(59999)).toBe("01:00.00");
  });
  it("does not replace a full A/B pair or transfer a decision to edited dialogue", () => {
    const a = putRecording({}, take);
    const both = putRecording({ ...a, selected: "A" }, { ...take, speed: 0.78 });
    expect(chosen(both)?.speed).toBe(1.12);
    expect(() => putRecording(both, take)).toThrow("请先移除");
    const draft = emptyDraft();
    const key = episodeCues([shot("s", "第一版")], draft).cues[0]!.key;
    draft.cues[key] = both;
    expect(episodeCues([shot("s", "第二版")], draft).cues[0]?.key).not.toBe(key);
    expect(episodeCues([shot("v2", "第一版")], draft).cues[0]?.key).not.toBe(key);
  });
  it("keeps an old audio sample tied to the actual voice even after a new local choice", () => {
    const source = shot("s", "你好");
    Object.assign(source.lines[0]!, { status: "ready", speakerId: "a", catalogVoiceId: "original", assetId: "sample", lineInputRevisionId: "v1" });
    const draft = emptyDraft();
    draft.voices.a = { id: "new", name: "新音色" };
    const before = episodeCues([source], draft).cues[0]!;
    expect(before.catalogVoiceId).toBe("original");
    source.lines[0]!.lineInputRevisionId = "v2";
    expect(episodeCues([source], draft).cues[0]!.key).not.toBe(before.key);
  });
  it("separates accounts, episodes, and projects even with delimiters", () => {
    expect(new Set([draftKey("a:b","c","d"), draftKey("a","b:c","d"), draftKey("a","b","c:d")]).size).toBe(3);
    expect(() => draftKey("","p","e")).toThrow();
  });
  it("rejects empty and non-audio files before invoking the decoder", async () => {
    await expect(inspectRecording(new Blob([], { type: "audio/wav" }), "导入", 1)).rejects.toThrow("12 MB");
    await expect(inspectRecording(new Blob(["html"], { type: "text/html" }), "导入", 1)).rejects.toThrow("12 MB");
  });
});
