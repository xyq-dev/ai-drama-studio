import { z } from "zod";

/** Prompt and schema version. A model reply from another version is rejected. */
export const DUBBING_DIRECTOR_PROMPT_VERSION = "dubbing-director.v1";

/** Shared comparison line. It is not a claim that a sample has already been synthesized. */
export const DUBBING_SAMPLE_TEXT = "有些事情，小时候我们不明白，等到自己当了父母，才知道当年的他们有多不容易。";

export const DUBBING_ENGINES = ["kokoro", "bailian"] as const;
export type DubbingEngineId = (typeof DUBBING_ENGINES)[number];

export interface DubbingEngineCapabilities {
  emotion: boolean;
  speed: boolean;
  pitch: boolean;
  instruction: boolean;
  streaming: boolean;
  multilingual: boolean;
  batch: boolean;
  speedMin: number;
  speedMax: number;
  maxTextCharacters: number;
}

/** Kokoro accepts speed only. Emotion, pitch and free-text direction stay as director notes. */
export const KOKORO_CAPABILITIES: DubbingEngineCapabilities = {
  emotion: false, speed: true, pitch: false, instruction: false, streaming: false, multilingual: false, batch: false,
  speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160,
};

/** Bailian accepts speed and a natural-language instruction. Pitch is not a verified control. */
export const BAILIAN_CAPABILITIES: DubbingEngineCapabilities = {
  emotion: false, speed: true, pitch: false, instruction: true, streaming: true, multilingual: false, batch: false,
  speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160,
};

export const DUBBING_AGE_FEELINGS = ["少年", "青年", "中年", "老年"] as const;
export const DUBBING_TRAITS = ["清亮", "温柔", "活泼", "成熟", "低沉", "浑厚", "沙哑", "磁性", "自然", "沉稳"] as const;
export const DUBBING_ROLE_TAGS = ["父亲", "母亲", "男主角", "女主角", "反派", "老人", "老师", "医生", "商人", "旁白", "解说"] as const;

/**
 * Six voices synthesized on the verified Kokoro pack.
 * Gender, age and traits are editorial labels for these known ids, not a guess from the speaker index.
 */
export const KOKORO_VERIFIED_VOICES = [
  { voiceId: "kokoro:zf_005", sid: 5, name: "清亮女声", gender: "female", ageFeeling: "青年", traits: ["清亮", "自然"], roles: ["女主角", "旁白"], language: "zh-CN", speed: 1 },
  { voiceId: "kokoro:zf_045", sid: 45, name: "温柔女声", gender: "female", ageFeeling: "青年", traits: ["温柔"], roles: ["母亲", "女主角"], language: "zh-CN", speed: 1 },
  { voiceId: "kokoro:zf_003", sid: 3, name: "活泼女声", gender: "female", ageFeeling: "少年", traits: ["活泼"], roles: ["女主角"], language: "zh-CN", speed: 1.05 },
  { voiceId: "kokoro:zm_064", sid: 64, name: "浑厚男声", gender: "male", ageFeeling: "中年", traits: ["浑厚", "沉稳"], roles: ["父亲", "旁白"], language: "zh-CN", speed: 0.95 },
  { voiceId: "kokoro:zm_080", sid: 80, name: "清朗男声", gender: "male", ageFeeling: "青年", traits: ["清亮", "自然"], roles: ["男主角"], language: "zh-CN", speed: 1 },
  { voiceId: "kokoro:zm_072", sid: 72, name: "低沉男声", gender: "male", ageFeeling: "中年", traits: ["低沉"], roles: ["父亲", "反派"], language: "zh-CN", speed: 0.95 },
] as const;

export const KOKORO_MODEL = "kokoro-multi-lang-v1_1";

const tag = z.string().trim().min(1).max(12);
export const dubbingVoiceEditSchema = z.object({
  voiceId: z.string().trim().min(3).max(64),
  name: z.string().trim().min(1).max(24),
  gender: z.enum(["female", "male", "unknown"]),
  ageFeeling: z.enum(DUBBING_AGE_FEELINGS),
  traits: z.array(tag).max(6),
  roles: z.array(tag).max(6),
  description: z.string().trim().max(80),
  enabled: z.boolean(),
}).strict();
export type DubbingVoiceEdit = z.infer<typeof dubbingVoiceEditSchema>;

export const dubbingStrategiesSchema = z.object({
  recommend: z.boolean(),
  visual: z.boolean(),
  lockVoice: z.boolean(),
  performance: z.boolean(),
  oneClick: z.boolean(),
}).strict();
export type DubbingStrategies = z.infer<typeof dubbingStrategiesSchema>;

export const DEFAULT_DUBBING_STRATEGIES: DubbingStrategies = {
  recommend: true, visual: false, lockVoice: true, performance: true, oneClick: true,
};

export const dubbingCostSchema = z.object({
  confirmBeforePaid: z.literal(true),
  showBatchPreview: z.boolean(),
  unavailable: z.literal("pause"),
  perTaskLimit: z.number().int().min(1).max(100),
}).strict();

export const agentRecommendationSchema = z.object({
  provider: z.enum(DUBBING_ENGINES),
  voiceId: z.string().min(1).max(64),
  reason: z.string().min(1).max(80),
  speed: z.number().min(0.7).max(1.4),
  emotion: z.string().max(24),
  performanceGuide: z.string().max(160),
}).strict();

export const agentResultSchema = z.object({
  characterId: z.string().max(80),
  characterName: z.string().max(40),
  analysisBasis: z.array(z.enum(["角色与台词", "分镜描述", "视频画面"])).max(3),
  voiceProfile: z.object({
    ageFeeling: z.string().max(12),
    timbre: z.array(z.string().max(12)).max(6),
    personality: z.array(z.string().max(12)).max(6),
    speakingStyle: z.string().max(40),
  }).strict(),
  sceneEmotion: z.string().max(40),
  directorAdvice: z.string().max(160),
  recommendations: z.array(agentRecommendationSchema).max(3),
  warnings: z.array(z.string().max(120)).max(6),
}).strict();
export type DubbingAgentResult = z.infer<typeof agentResultSchema>;

export interface DubbingVoiceOption {
  provider: DubbingEngineId;
  voiceId: string;
  name: string;
  gender: "female" | "male" | "unknown";
  ageFeeling: string;
  traits: readonly string[];
  roles: readonly string[];
  description: string;
  enabled: boolean;
  verified: boolean;
}
