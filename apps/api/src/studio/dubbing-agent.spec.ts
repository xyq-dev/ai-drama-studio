import { describe, expect, it, vi } from "vitest";
import { KOKORO_VERIFIED_VOICES, type DubbingVoiceOption } from "@ai-drama/contracts";
import { analyzeDubbing, matchDubbingVoices, type DubbingAnalysisInput } from "./dubbing-agent";

const voices: DubbingVoiceOption[] = KOKORO_VERIFIED_VOICES.map(voice => ({
  provider: "kokoro", voiceId: voice.voiceId, name: voice.name, gender: voice.gender, ageFeeling: voice.ageFeeling,
  traits: [...voice.traits], roles: [...voice.roles], description: voice.traits.join("、"), enabled: true, verified: true,
}));

function input(over: Partial<DubbingAnalysisInput> = {}): DubbingAnalysisInput {
  return {
    characterId: "zhang", characterName: "张建国", profile: "45岁农村父亲，沉默寡言", line: "饭还热着，先吃两口吧。",
    context: "女儿要离开。", scene: "灶台前，把碗递过去。", durationMs: 4000, videoEvidence: false,
    usedVoiceIds: [], exclude: [], disliked: [], voices, ...over,
  };
}

describe("dubbing director agent", () => {
  it("keeps a locked voice and does not claim to have watched the video", () => {
    const analysis = matchDubbingVoices(input({ lockedVoiceId: "kokoro:zm_072", scene: "灶台" }));
    expect(analysis.result.recommendations.map(item => item.voiceId)).toEqual(["kokoro:zm_072"]);
    expect(analysis.result.analysisBasis).not.toContain("视频画面");
    expect(analysis.source).toBe("local-match");
    expect(analysis.priced).toBe(false);
  });

  it("separates a father from a young woman", () => {
    const father = matchDubbingVoices(input());
    const daughter = matchDubbingVoices(input({
      characterId: "yu", characterName: "小雨", profile: "18岁女儿，声音清亮", line: "爸，我不饿。", scene: "",
    }));
    expect(father.result.recommendations[0]?.voiceId).not.toBe(daughter.result.recommendations[0]?.voiceId);
    expect(father.result.recommendations.length).toBeLessThanOrEqual(3);
  });

  it("drops invented voice ids and a false video claim without retrying", async () => {
    const complete = vi.fn(async () => JSON.stringify({
      characterId: "zhang", characterName: "张建国", analysisBasis: ["角色与台词", "视频画面"],
      voiceProfile: { ageFeeling: "中年", timbre: ["低沉"], personality: ["克制"], speakingStyle: "轻声" },
      sceneEmotion: "不舍", directorAdvice: "后半句放轻。",
      recommendations: [
        { provider: "kokoro", voiceId: "kokoro:not-a-voice", reason: "编造", speed: 1, emotion: "", performanceGuide: "" },
        { provider: "kokoro", voiceId: "kokoro:zm_072", reason: "低沉，像压着话。", speed: 0.95, emotion: "克制", performanceGuide: "饭还热着后停半拍。" },
      ],
      warnings: [],
    }));
    const analysis = await analyzeDubbing(input(), complete, { priced: true, provider: "deepseek" });
    expect(complete).toHaveBeenCalledOnce();
    expect(analysis.result.recommendations.map(item => item.voiceId)).toEqual(["kokoro:zm_072"]);
    expect(analysis.result.analysisBasis).not.toContain("视频画面");
    expect(analysis.result.warnings.some(item => item.includes("视频"))).toBe(true);
    expect(analysis.priced).toBe(true);
  });

  it("does not replace a failed model response with a local guess", async () => {
    const complete = vi.fn(async () => "not json");
    await expect(analyzeDubbing(input(), complete, { priced: true, provider: "deepseek" })).rejects.toMatchObject({ code: "DUBBING_AGENT_INVALID" });
    expect(complete).toHaveBeenCalledOnce();
  });
});
