import { z } from "zod";

/** Independent production contract; never reinterpret the historical auto_creation tables. */
export const FILM_PRODUCTION_SCHEMA = "ads.film-production.v1" as const;
/** Only raise before entering a supplier submission. A timeout after send must never use this type. */
export class FilmNotSentError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "FilmNotSentError"; }
}
export const FILM_SKILL_VERSION = "yangzi.9b26e52f222f7034b67dc160fd2a7eddf347b2a7.hg1" as const;
export const FILM_STAGES = ["synopsis", "characters", "worldbuilding", "treatment", "screenplay", "assets", "acting", "cinedance"] as const;
export type FilmStage = (typeof FILM_STAGES)[number];
export const FILM_STAGE_LABELS: Record<FilmStage, string> = {
  synopsis: "概念", characters: "角色", worldbuilding: "世界观", treatment: "分场",
  screenplay: "编剧", assets: "资产", acting: "表演", cinedance: "分镜与提示词",
};
export const FILM_ENTRY_MODES = ["idea", "script", "continue", "rework"] as const;
export type FilmEntryMode = (typeof FILM_ENTRY_MODES)[number];
export const FILM_RUN_STATES = ["READY", "RUNNING", "PAUSED", "NEEDS_ATTENTION", "WAITING_EXTERNAL_VIDEO", "POSTPROCESSING", "PREVIEW_READY", "CANCELED", "FAILED"] as const;
export type FilmRunState = (typeof FILM_RUN_STATES)[number];
export type FilmAcceptance = "generated" | "validated" | "policy_accepted" | "human_approved";
/** Byte-preserving sources safe to inherit; image objects remain immutable in the same owned project. */
export const FILM_REUSABLE_KINDS = ["synopsis", "characters", "worldbuilding", "treatment", "treatment_scene", "author_script",
  "screenplay_candidate", "screenplay_review", "screenplay", "screenplay_scene", "continuity_state", "asset_catalog", "asset_definition", "asset_image", "acting", "acting_scene", "shot_plan", "shot", "frame"] as const;
export const filmScopeSchema = z.object({
  episodeNos: z.array(z.number().int().min(1).max(60)).max(60).default([]),
  sceneIds: z.array(z.string().min(1).max(120)).max(200).default([]),
  shotIds: z.array(z.string().min(1).max(120)).max(500).default([]),
}).strict();
export type FilmScope = z.infer<typeof filmScopeSchema>;
/** New production capabilities in this release; historical settings keep their original aspect-ratio enum. */
export const FILM_SUPPORTED_ASPECT_RATIOS = ["9:16"] as const;
export const filmSettingsSchema = z.object({
  episodeCount: z.number().int().min(1).max(60).default(1),
  episodeSeconds: z.number().int().min(15).max(600).default(60),
  aspectRatio: z.enum(["9:16", "16:9", "1:1"]).default("9:16"),
  style: z.string().max(1000).default("写实电影"),
  language: z.string().min(1).max(40).default("zh-CN"),
  imageProvider: z.string().max(100).optional(),
  visionModel: z.string().max(160).optional(),
  textModel: z.string().max(160).optional(),
  maxCharacters: z.number().int().min(1).max(30).default(8),
  maxScenes: z.number().int().min(1).max(200).default(24),
  maxShots: z.number().int().min(1).max(500).default(100),
}).strict();
export type FilmSettings = z.infer<typeof filmSettingsSchema>;
export const filmPolicySchema = z.object({
  maxCalls: z.number().int().min(1).max(1000).default(100),
  maxRevisionRounds: z.number().int().min(0).max(2).default(2),
  autoAccept: z.boolean().default(true),
  includeWorldbuilding: z.boolean().default(false),
  autoVideo: z.boolean().optional(),
  autoConfigVersion: z.string().min(1).max(128).optional(),
  autoPostprocess: z.boolean().default(true),
  audioPolicy: z.enum(["replace-dialogue", "preserve-original"]).default("replace-dialogue"),
  maximumAmount: z.string().regex(/^\d{1,9}(?:\.\d{1,8})?$/).optional(),
  currency: z.enum(["CNY", "USD"]).default("CNY"),
  allowUnpricedCalls: z.boolean().default(false),
  knowledgeEnabled: z.boolean().default(false),
  expertMethods: z.array(z.string().min(1).max(120)).max(20).default([]),
}).strict();
export type FilmPolicy = z.infer<typeof filmPolicySchema>;
export const filmArtifactRefSchema = z.object({ artifactId: z.string().uuid(), contentHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type FilmArtifactRef = z.infer<typeof filmArtifactRefSchema>;
export const filmProductionStartSchema = z.object({
  entry: z.enum(FILM_ENTRY_MODES).default("idea"),
  idea: z.string().max(12000).default(""),
  authorScript: z.string().max(120000).optional(),
  sourceRunId: z.string().uuid().optional(),
  sourceArtifacts: z.array(filmArtifactRefSchema).max(500).default([]),
  scope: filmScopeSchema.default({ episodeNos: [], sceneIds: [], shotIds: [] }),
  settings: filmSettingsSchema.prefault({}),
  policy: filmPolicySchema.prefault({}),
  expectedProjectVersion: z.number().int().positive().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.policy.autoVideo) {
    const { settings, policy } = value;
    if (!["idea", "script"].includes(value.entry) || settings.episodeCount !== 1 || settings.aspectRatio !== "9:16"
      || ![60, 90].includes(settings.episodeSeconds) || settings.imageProvider || settings.textModel || settings.visionModel
      || value.scope.sceneIds.length || value.scope.episodeNos.length || value.scope.shotIds.length
      || !policy.autoConfigVersion || !policy.autoPostprocess || !policy.autoAccept || policy.audioPolicy !== "replace-dialogue"
      || policy.allowUnpricedCalls || policy.currency !== "CNY" || !policy.maximumAmount || !/[1-9]/.test(policy.maximumAmount))
      ctx.addIssue({ code: "custom", path: ["policy"], message: "自动成片须确认单集竖屏、完整配音和本次费用上限。" });
  }
  if (value.entry === "idea" && !value.idea.trim() && !value.policy.autoVideo) ctx.addIssue({ code: "custom", path: ["idea"], message: "请输入创作想法。" });
  if (value.entry === "script" && !value.authorScript?.trim()) ctx.addIssue({ code: "custom", path: ["authorScript"], message: "请提供完整作者剧本。" });
  if ((value.entry === "continue" || value.entry === "rework") && (!value.sourceRunId || !value.sourceArtifacts.length)) ctx.addIssue({ code: "custom", path: ["sourceArtifacts"], message: "请选择有确切版本的已有成果。" });
  if (value.entry === "rework" && !value.scope.episodeNos.length && !value.scope.sceneIds.length && !value.scope.shotIds.length) ctx.addIssue({ code: "custom", path: ["scope"], message: "局部修改需要指定集、场或镜头。" });
  if (value.authorScript?.includes("\u0000") || value.idea.includes("\u0000")) ctx.addIssue({ code: "custom", message: "输入包含无效字符。" });
});
export type FilmProductionStart = z.infer<typeof filmProductionStartSchema>;
export const filmRunActionSchema = z.object({ expectedVersion: z.number().int().positive() }).strict();
export const filmResumeSchema = filmRunActionSchema.extend({ autoConfigVersion: filmPolicySchema.shape.autoConfigVersion }).strict();
export const filmReworkSchema = z.object({
  expectedVersion: z.number().int().positive(), stage: z.enum(FILM_STAGES),
  instruction: z.string().min(1).max(12000), scope: filmScopeSchema,
  targetKind: z.enum(["frame", "video_prompt", "speech"]).optional(),
  lineId: z.string().trim().min(1).max(120).optional(), voiceId: z.string().trim().min(1).max(120).optional(),
  speed: z.number().min(0.7).max(1.4).optional(),
}).strict().refine(v => v.targetKind === "speech" ? Boolean(v.lineId) : !v.lineId && !v.voiceId && v.speed === undefined);
export const filmBudgetSchema = filmRunActionSchema.extend({
  maximumAmount: z.string().regex(/^\d{1,9}(?:\.\d{1,8})?$/), maxCalls: z.number().int().positive().max(1000),
}).strict();
export type FilmReworkRequest = z.infer<typeof filmReworkSchema>;
export const filmAcceptArtifactSchema = z.object({
  expectedVersion: z.number().int().positive(), expectedCurrentArtifactId: z.string().uuid().nullable(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const filmReviseArtifactSchema = z.object({
  expectedVersion: z.number().int().positive(), content: z.record(z.string(), z.unknown()),
}).strict();

export interface FilmCheck { code: string; passed: boolean; message: string; path?: string }
export interface FilmValidation { status: "passed" | "failed" | "not_checked"; checks: FilmCheck[] }
export interface FilmBlocker { code: string; message: string; stage?: FilmStage | "postprocess"; artifactId?: string }
export interface FilmArtifact {
  id: string; runId: string; stage: FilmStage | "postprocess"; key: string; kind: string; scope: FilmScope;
  revisionNo: number; generation: number; content: Record<string, unknown>; contentHash: string; dependencies: FilmArtifactRef[];
  validation: FilmValidation; acceptance: FilmAcceptance; current: boolean; stale: boolean;
  source: "generated" | "author" | "inherited" | "external"; skillVersion: string; createdAt: string;
  adoption: { mode: "policy" | "human" | "author-input" | "inheritance" | "configuration-lock"; actorId: string; policyHash: string; generation: number; contentHash: string; dependenciesHash: string; at: string } | null;
  humanApproval?: { actorId: string; contentHash: string; at: string };
}
export interface FilmArtifactDraft {
  key: string; kind: string; content: Record<string, unknown>; scope?: FilmScope; dependencies?: FilmArtifactRef[];
  validation: FilmValidation; source?: FilmArtifact["source"]; preserveAuthorText?: boolean;
}
export interface FilmCall {
  id: string; runId: string; generation: number; stage: FilmStage | "postprocess"; operationKey: string;
  kind: "local" | "text" | "image" | "vision" | "tts" | "video" | "compose";
  state: "reserved" | "submitted" | "pending" | "answered" | "rejected" | "unknown";
  clientRequestKey: string; providerRequestId: string | null; inputHash: string;
  maximumAmount: string | null; currency: "CNY" | "USD" | null;
  operation: FilmOperationPlan;
  artifactIds: string[];
  checkpoint: Record<string, unknown> | null; errorCode: string | null; createdAt: string; finishedAt: string | null;
}
export interface FilmStageView { key: FilmStage; label: string; state: "pending" | "running" | "complete" | "skipped" | "blocked"; artifactIds: string[]; revisionRounds: number }
export type FilmDeferredStage = "tts" | "video";
export type FilmDeferredMedia = Partial<Record<FilmDeferredStage, unknown>>;
/** Only the server may append newly authorized locks, without rewriting the first configuration or its dependants. */
export interface FilmMediaGrant {
  at: string; actorId: string; configVersion: string; pauseBefore?: "video";
  media: FilmDeferredMedia; hash: string;
}
export interface FilmProductionRun {
  schema: typeof FILM_PRODUCTION_SCHEMA; id: string; workspaceId: string; projectId: string; actorId: string; ownerAccountId: string | null;
  input: FilmProductionStart; inputHash: string; skillVersion: string; state: FilmRunState; rowVersion: number; generation: number;
  currentStage: FilmStage | "postprocess" | null; stages: FilmStageView[]; artifacts: FilmArtifact[]; calls: FilmCall[];
  budgetRevisions?: Array<{ maximumAmount: string; maxCalls: number; at: string; actorId: string }>;
  initialPauseBefore?: FilmDeferredStage; mediaGrants?: FilmMediaGrant[];
  callsUsed: number; blockers: FilmBlocker[]; createdAt: string; updatedAt: string; canceledAt: string | null;
  leaseOwner: string | null; leaseUntil: string | null; rework: FilmReworkRequest | null;
}
export interface FilmProductionOptions {
  schema: typeof FILM_PRODUCTION_SCHEMA; enabled: boolean; storageReady: boolean; executorReady: boolean;
  stages: Array<{ key: FilmStage; label: string }>; entryModes: readonly FilmEntryMode[]; blockers: FilmBlocker[];
  supportedAspectRatios: readonly FilmSettings["aspectRatio"][];
  skillVersion: string; videoGenerationEnabled: boolean;
  autoVideo?: { maximumAmount: string; maxCalls: number; currency: "CNY"; configVersion: string; pauseBefore?: FilmDeferredStage };
}
export function filmPauseBefore(run: FilmProductionRun): FilmDeferredStage | undefined {
  const last = run.mediaGrants?.at(-1);
  return last ? last.pauseBefore : run.initialPauseBefore;
}
export interface FilmRunResponse { run: FilmProductionRun | null }

/** plan() is pure: no supplier calls. Each execute() performs at most one supplier send. */
export interface FilmOperationPlan {
  operationKey: string; kind: FilmCall["kind"]; dependencies?: FilmArtifactRef[];
  maximumAmount?: string; currency?: "CNY" | "USD"; metadata?: Record<string, unknown>;
}
export interface FilmExecutionContext {
  run: FilmProductionRun; stage: FilmStage | "postprocess"; artifacts: FilmArtifact[];
  instruction: string | null;
}
export interface FilmExecutionRequest extends FilmExecutionContext { operation: FilmOperationPlan; call: FilmCall; signal?: AbortSignal }
export type FilmExecutionResult =
  | { outcome: "answered"; artifacts: FilmArtifactDraft[]; completeStage: boolean; providerRequestId?: string; checkpoint?: Record<string, unknown>; nextState?: "WAITING_EXTERNAL_VIDEO" | "POSTPROCESSING" | "PREVIEW_READY" }
  | { outcome: "pending"; providerRequestId: string; checkpoint: Record<string, unknown> }
  | { outcome: "rejected"; code: string; message: string; retryable?: boolean; providerRequestId?: string; checkpoint?: Record<string, unknown> }
  | { outcome: "unknown"; code: string; message: string; providerRequestId?: string };
export interface FilmProductionExecutor {
  ready(): Promise<{ ready: boolean; blockers: FilmBlocker[]; pauseBefore?: FilmDeferredStage }>;
  /** Read-only checks only. Called after the owner explicitly confirms the next stage and current price profile. */
  freezeDeferred?(run: FilmProductionRun, pauseBefore?: "video"): Promise<FilmDeferredMedia>;
  plan(context: FilmExecutionContext): Promise<FilmOperationPlan>;
  execute(request: FilmExecutionRequest): Promise<FilmExecutionResult>;
  /** Poll only the saved provider identity/checkpoint. It must never send a new generation. */
  poll?(request: FilmExecutionRequest): Promise<FilmExecutionResult>;
  /** Local structural/business checks only; editing never implicitly calls a paid model. */
  validateArtifact?(context: FilmExecutionContext, draft: FilmArtifactDraft): Promise<FilmValidation>;
}
