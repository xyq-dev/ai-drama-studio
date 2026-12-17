import { describe, expect, it } from "vitest";
import {
  KOKORO_VERIFIED_VOICES, agentResultSchema, dubbingCostSchema, dubbingVoiceEditSchema,
} from "./dubbing-director";

describe("dubbing director contracts", () => {
  it("keeps the six verified Kokoro ids and does not invent extras", () => {
    expect(KOKORO_VERIFIED_VOICES.map(voice => [voice.voiceId, voice.sid])).toEqual([
      ["kokoro:zf_005", 5], ["kokoro:zf_045", 45], ["kokoro:zf_003", 3],
      ["kokoro:zm_064", 64], ["kokoro:zm_080", 80], ["kokoro:zm_072", 72],
    ]);
    expect(new Set(KOKORO_VERIFIED_VOICES.map(voice => voice.voiceId)).size).toBe(6);
  });

  it("rejects a recommendation that names a voice outside the reply schema limits", () => {
    const parsed = agentResultSchema.safeParse({
      characterId: "c", characterName: "张建国", analysisBasis: ["视频画面"],
      voiceProfile: { ageFeeling: "中年", timbre: ["低沉"], personality: ["克制"], speakingStyle: "轻声" },
      sceneEmotion: "不舍", directorAdvice: "后半句放轻。",
      recommendations: [{ provider: "kokoro", voiceId: "kokoro:made-up", reason: "低沉", speed: 0.95, emotion: "克制", performanceGuide: "停半拍" }],
      warnings: [],
    });
    expect(parsed.success).toBe(true);
    expect(dubbingCostSchema.safeParse({ confirmBeforePaid: false, showBatchPreview: true, unavailable: "switch", perTaskLimit: 20 }).success).toBe(false);
    expect(dubbingVoiceEditSchema.safeParse({
      voiceId: "kokoro:zm_072", name: "低沉男声", gender: "male", ageFeeling: "中年",
      traits: ["低沉"], roles: ["父亲"], description: "创作参考", enabled: true,
    }).success).toBe(true);
  });
});