import { describe, expect, it } from "vitest";
import type { BoardLine } from "./creator-board";
import { recommendVoices } from "./voice-recommendation";

const line: BoardLine = {
  key: "line-13", lineId: "13", lineInputRevisionId: "rev", shotRevisionId: "shot", episodeId: "episode",
  speakerId: "aman", speakerName: "阿满", text: "爸？", delivery: "", assetId: null, durationMs: null, status: "missing",
};
const voices = ["温柔女声", "清亮女声", "低沉男声", "活泼女声"].map((name, i) => ({
  name, catalogVoiceId: "v" + i, speedMin: 0.7, speedMax: i === 0 ? 1 : 1.4,
}));
const input = { line, voices, lines: [] };

describe("catalog-constrained voice recommendation", () => {
  it("uses role identity, metadata, and direction but does not infer identity from addressees", () => {
    const profile = "年轻女孩，说话清脆。";
    const ranked = recommendVoices({ ...input, profile, instruction: "不要温柔，吐字清晰。" });
    expect(ranked[0]?.reason).toBe("匹配清亮、女声");
    expect(ranked.at(-1)?.voice.name).toBe("低沉男声");
    expect(recommendVoices({ ...input, line: { ...line, speakerName: "父亲", text: "小姑娘，你好！" } })[0]?.voice.name).toBe("低沉男声");
    expect(recommendVoices({ ...input, instruction: "轻声", voices: [
      { ...voices[1]!, name: "甲" }, { ...voices[2]!, name: "乙", description: "温暖亲切" },
    ] })[0]?.voice.name).toBe("乙");
  });

  it("infers delivery from held-out dialogue without direct style labels and abstains on short or unknown cues", () => {
    const catalog = [...voices, ...["沉稳", "有力"].map(name => ({ ...voices[0]!, catalogVoiceId: name, name }))];
    for (const [text, style] of [
      ["睡吧，我陪着你，别怕。", "温柔"],
      ["快看，有惊喜呀！", "活泼"],
      ["大家坐下，我们还有时间。", "沉稳"],
      ["停下！马上离开码头！", "有力"],
      ["早上好，欢迎收听。", "清亮"],
      ["让我一个人待一会儿。", "低沉"],
    ] as const) {
      expect(recommendVoices({ ...input, voices: catalog, line: { ...line, text } })[0]?.reason).toBe("语气偏" + style);
    }
    expect(recommendVoices(input).every(item => item.score === 0)).toBe(true);
    expect(recommendVoices({ ...input, line: { ...line, text: "天气变化" } }).every(item => item.score === 0)).toBe(true);
  });

  it("filters by the active speed range and never creates voices for an unavailable catalog", () => {
    expect(recommendVoices({ ...input, voices: [] })).toEqual([]);
    expect(recommendVoices({ ...input, speed: 1.12, profile: "温柔" }).map(item => item.voice.catalogVoiceId)).not.toContain("v0");
    expect(recommendVoices({ ...input, speed: 1.41 })).toEqual([]);
    expect(recommendVoices({ ...input, speed: 0.7 })).toHaveLength(4);
  });

  it("uses only current, playable takes for continuity, never pools names or unassigned roles", () => {
    const used: BoardLine = { ...line, key: "prior", lineId: "1", status: "ready", catalogVoiceId: "v1", assetId: "take" };
    const ranked = recommendVoices({ ...input, lines: [used] });
    expect(ranked[0]).toMatchObject({ used: true, sample: used });
    for (const other of [{ ...used, episodeId: "other" }, { ...used, status: "stale" as const }]) {
      expect(recommendVoices({ ...input, lines: [other] }).some(item => item.sample || item.used)).toBe(false);
    }
    expect(recommendVoices({ ...input, lines: [{ ...used, speakerId: "other" }] }).some(item => item.used)).toBe(false);
    expect(recommendVoices({ ...input, line: { ...line, speakerId: "" }, lines: [{ ...used, speakerId: "" }] }).some(item => item.used)).toBe(false);
  });
});
