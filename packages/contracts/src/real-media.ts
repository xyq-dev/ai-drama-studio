import { z } from "zod";

export const REAL_MEDIA_SCHEMA = "real-media.v1" as const;
export const realMediaCapabilitySchema = z.enum(["image.generate", "video.generate", "audio.tts", "audio.music"]);
export type RealMediaCapability = z.infer<typeof realMediaCapabilitySchema>;
export const realMediaAmountSchema = z.string().regex(/^(0|[1-9]\d{0,7})(\.\d{1,8})?$/);
/** Website auto-storyboard image providers that already have adapters in this repo. */
export const autoStoryboardImageProviderSchema = z.enum(["openai-media", "dashscope-media"]);
export type AutoStoryboardImageProviderKey = z.infer<typeof autoStoryboardImageProviderSchema>;
/** Storyboard image origin on start/result/workbench pages. */
export const storyboardSourceSchema = z.enum(["model", "upload"]);
export type StoryboardSource = z.infer<typeof storyboardSourceSchema>;

export const realMediaQuoteRequestSchema = z.object({
  capability: realMediaCapabilitySchema,
  autoStoryboardRunId: z.string().uuid().optional(),
  /**
   * Frozen image provider for an auto-storyboard quote. Required when autoStoryboardRunId is set;
   * ignored otherwise. Page choice wins over process REAL_MEDIA_IMAGE_PROVIDER.
   */
  imageProvider: autoStoryboardImageProviderSchema.optional(),
  sourceImageAssetId: z.string().uuid().optional(),
  comfyui: z.object({
    workflowId: z.enum(["sd15-txt2img", "sd15-img2img"]),
    prompt: z.string().trim().min(1).max(2000),
    width: z.number().int().min(256).max(1536),
    height: z.number().int().min(256).max(1536),
    referenceAssetId: z.string().uuid().optional(),
  }).strict().optional(),
}).strict();
export const comfyUiShotSelectionSchema = z.object({
  assetId: z.string().uuid(),
  expectedSelectedAssetId: z.string().uuid().nullable(),
}).strict();
export const realMediaAuthorizationSchema = z.object({
  quoteId: z.string().uuid(), maximumAmount: realMediaAmountSchema,
  confirmSinglePaidOperation: z.literal(true),
  confirmedUncertainJobIds: z.array(z.string().uuid()).max(20).optional().default([]),
}).strict();
export const realMediaGenerateSchema = z.object({ quoteId: z.string().uuid(), budgetAuthorizationId: z.string().uuid() }).strict();

/** Server-owned, versioned configuration. It contains references, never credential values. */
export interface RealMediaConfiguration {
  id: string; version: string; providerKey: string; capability: RealMediaCapability;
  model: string; region: string; credentialRef: string; credentialVersion: string;
  enabled: boolean; queryAllowed: boolean; priceVersion: string;
  currency: "CNY" | "USD"; unitPrice: string; unitType: "image" | "second" | "character" | "request";
  parameters: Record<string, unknown>;
  maximumOperationAmount?: string;
}

/** OpenAI sunburst frozen profile used by auto storyboards. */
export function isAutoStoryboardOpenAiImageConfiguration(config: RealMediaConfiguration | null | undefined): config is RealMediaConfiguration {
  return !!config?.enabled && config.providerKey === "openai-media" && config.capability === "image.generate"
    && config.model === "gpt-image-2.5-sunburst" && config.unitType === "image" && config.currency === "USD"
    && config.parameters?.quality === "max" && config.parameters?.size === "1024x1536"
    && typeof config.parameters.baseUrl === "string" && Object.keys(config.parameters).sort().join(",") === "baseUrl,quality,size"
    && realMediaAmountSchema.safeParse(config.unitPrice).success && Number(config.unitPrice) > 0;
}

/** Bailian / DashScope qwen-image-3.0 frozen profile used by auto storyboards. */
export function isAutoStoryboardDashScopeImageConfiguration(config: RealMediaConfiguration | null | undefined): config is RealMediaConfiguration {
  return !!config?.enabled && config.providerKey === "dashscope-media" && config.capability === "image.generate"
    && config.model === "qwen-image-3.0" && config.unitType === "image" && config.currency === "CNY"
    && config.region === "beijing" && config.credentialRef === "env:dashscope-media"
    && realMediaAmountSchema.safeParse(config.unitPrice).success && Number(config.unitPrice) > 0;
}

/** True when config matches either already-adapted auto-storyboard image profile. */
export function isAutoStoryboardImageConfiguration(config: RealMediaConfiguration | null | undefined): config is RealMediaConfiguration {
  return isAutoStoryboardOpenAiImageConfiguration(config) || isAutoStoryboardDashScopeImageConfiguration(config);
}

/** Expected pixel size for a frozen auto-storyboard image provider. */
export function autoStoryboardImageDimensions(providerKey: AutoStoryboardImageProviderKey): { width: number; height: number; size: string } {
  if (providerKey === "openai-media") return { width: 1024, height: 1536, size: "1024x1536" };
  return { width: 720, height: 1280, size: "720x1280" };
}
export interface RealMediaQuote {
  quoteId: string; inputHash: string; capability: RealMediaCapability;
  /** Model frozen in a single-shot image quote, shown before authorizing the spend. */
  imageModel?: string;
  currency: "CNY" | "USD"; estimatedAmount: string; maximumAmount: string; expiresAt: string;
  providerConfigurationId: string; providerConfigurationVersion: string; priceVersion: string;
  actualCost: "unknown"; singleOperation: true;
  uncertainJobIds: string[];
  estimateBasis?: "self-hosted-resource-estimate";
}
export interface ComfyUiFrozenImageInput {
  workflowId: string;
  workflowVersion: string;
  workflowHash: string;
  width: number;
  height: number;
  seed: number;
  sourceShotPromptHash: string;
}
export interface ComfyUiWorkflowOption {
  id: string;
  label: string;
  requiresReference: boolean;
  dimensions: { width: number; height: number }[];
}
export interface ComfyUiAvailability {
  status: "available" | "disabled" | "unconfigured" | "unreachable" | "missing_dependencies" | "unavailable";
  workflows: ComfyUiWorkflowOption[];
}
export interface ComfyUiAdminCheck {
  status: "unconfigured" | "unreachable" | "missing_dependencies" | "ready";
  generationEnabled: boolean;
  missingNodeCount: number;
  missingModelCount: number;
}
/** One text-to-dialogue turn. Spoken `text` is sent as-is; performance notes stay outside this field. */
export interface ElevenLabsDialogueInput {
  speaker: string; text: string; voiceId: string;
}
/**
 * Frozen scene dialogue for ElevenLabs `eleven_v4`.
 * `previousText` / `futureText` map to the dialogue API's `previous_text` / `future_text` (not TTS `next_text`).
 */
export interface ElevenLabsDialogueBlock {
  schema: "elevenlabs-tts.dialogue.v1";
  languageCode: string;
  inputs: ElevenLabsDialogueInput[];
  previousText?: string;
  futureText?: string;
}
/**
 * One MiniMax `t2a_v2` utterance for `speech-2.8-hd`.
 * Spoken `text` is sent as-is. This is not an ElevenLabs dialogue block and not a qwen line.
 */
export interface MiniMaxSpeechBlock {
  schema: "minimax-tts.speech.v1";
  text: string;
  voiceId: string;
}
export interface RealMediaSnapshot {
  schema: typeof REAL_MEDIA_SCHEMA; shotRevisionId: string; capability: RealMediaCapability;
  sourceText: string; sourceHash: string; configuration: RealMediaConfiguration;
  sourceImage?: { assetId: string; checksumSha256: string; rowVersion?: number };
  comfyui?: ComfyUiFrozenImageInput;
  /** Server-proven scope and stable shot identity for an automatic creation storyboard. */
  autoStoryboard?: { runId: string; shotId: string };
  speech?: import("./speech").SpeechGenerationInput;
  /** Scene-level ElevenLabs speech. Absent on image, video, music, and per-line qwen snapshots. */
  dialogue?: ElevenLabsDialogueBlock;
  /** Single MiniMax `t2a_v2` utterance. Absent unless the provider is `minimax-tts`. */
  minimaxSpeech?: MiniMaxSpeechBlock;
  characterReferenceGate?:"legacy"|"strict";
  budget: { authorizationId: string; quoteId: string; currency: "CNY" | "USD"; estimatedAmount: string;
    maximumAmount: string; priceVersion: string; authorizedBy: string; authorizedAt: string; expiresAt: string;
    confirmedUncertainJobIds?: string[] };
}

export interface AutoEpisodeStoryboardShotView {
  shotRevisionId: string;
  shotId: string;
  caption: string;
  jobId: string | null;
  quoteId: string | null;
  state: "ready" | "queued" | "failed" | "unknown" | "generated" | "kept";
  previewAssetId: string | null;
  keptAssetId: string | null;
}
export interface RealMediaAvailability { readAvailable?:boolean; available: boolean; reasonCode: string | null; capabilities: RealMediaCapability[] }
