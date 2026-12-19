import { z } from "zod";
import type { FilmArtifactRef, FilmProductionRun } from "./film-production";

export const FILM_MEDIA_SCHEMA = "ads.film-media.v1" as const;
export const FILM_PACKAGE_SCHEMA = "ads.external-video-package.v1" as const;
export const FILM_VIDEO_MAX_BYTES = 512 * 1024 * 1024;
export const FILM_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const FILM_MEDIA_ID_MAX_LENGTH = 120;
const id = z.string().min(1).max(FILM_MEDIA_ID_MAX_LENGTH).regex(/^[A-Za-z0-9_-]+$/);
const uuid = z.string().uuid();
const sha = z.string().regex(/^[a-f0-9]{64}$/);

export const filmMediaObjectSchema = z.object({
  objectKey: z.string().min(1).max(600), checksumSha256: sha,
  byteSize: z.number().int().positive().max(FILM_VIDEO_MAX_BYTES),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm", "audio/wav", "text/vtt"]),
  width: z.number().int().positive().max(8192).optional(), height: z.number().int().positive().max(8192).optional(),
  durationMs: z.number().int().positive().max(3_600_000).optional(),
}).strict();
export type FilmMediaObject = z.infer<typeof filmMediaObjectSchema>;

export const filmShotPlanSchema = z.object({
  shots: z.array(z.object({
    shotId: id, sceneId: id, episodeNo: z.number().int().min(1).max(60), shotNo: z.number().int().positive(),
    title: z.string().min(1).max(200), purpose: z.string().min(1).max(2000),
    durationMs: z.number().int().min(1000).max(90_000),
    imagePrompt: z.string().min(1).max(2000), action: z.string().min(1).max(4000),
    camera: z.string().min(1).max(1000), environment: z.string().min(1).max(2000),
    characterIds: z.array(id).max(30),
    dialogue: z.array(z.object({ lineId: id, characterId: id, text: z.string().min(1).max(2000) }).strict()).max(50),
  }).strict()).min(1).max(500),
}).strict();
export type FilmShotPlan = z.infer<typeof filmShotPlanSchema>;
export type FilmShot = FilmShotPlan["shots"][number];

export const FILM_EDIT_IMPORT_MAX_BYTES = 7 * 1024 * 1024;
const gain = z.number().int().min(0).max(200);
const delay = z.number().int().min(0).max(90_000);
export const filmEditShotSchema = z.object({
  shotId: id, voiceGain: gain, musicGain: gain, sfxGain: gain,
  music: z.enum(["auto", "night", "day", "import"]),
  sfx: z.enum(["auto", "rain", "traffic", "wind", "water", "room", "steps", "brake", "knock", "import"]),
  ducking: z.boolean(), subtitle: z.enum(["none", "white", "yellow"]),
  transition: z.enum(["cut", "fade", "dissolve"]), pushIn: z.boolean(),
  voiceDelayMs: delay, musicDelayMs: delay, sfxDelayMs: delay, sfxEndMs: delay,
  subtitleOffsetMs: z.number().int().min(-90_000).max(90_000),
}).strict().refine(edit => edit.sfxEndMs === 0 || edit.sfxEndMs > edit.sfxDelayMs, {
  path: ["sfxEndMs"], message: "音效结束时间须晚于开始时间。",
});
export type FilmEditShot = z.infer<typeof filmEditShotSchema>;

// Strict standard base64, including zero padding bits. Avoid decoding large payloads in the browser.
function pcm16(maxSeconds: number) {
  const maxBytes = maxSeconds * 16_000 * 2;
  return z.string().max(Math.ceil(maxBytes / 3) * 4).refine(value => {
    const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    const bytes = value.length / 4 * 3 - pad;
    if (value.length % 4 || bytes % 2 || bytes < 3200 || bytes > maxBytes) return false;
    const encoded = value.slice(0, value.length - pad);
    if (/[^A-Za-z0-9+/]/.test(encoded)) return false;
    return pad === 0 || (pad === 1 ? /[AEIMQUYcgkosw048]$/ : /[AQgw]$/).test(encoded);
  }, "请提供符合时长限制的 16 kHz 单声道 PCM 音频。");
}
export const filmEditPreviewSchema = z.object({
  runVersion: z.number().int().positive(), episodeNo: z.number().int().min(1).max(60), deliveryId: uuid,
  aspectRatio: z.enum(["9:16", "16:9", "1:1"]), shots: z.array(filmEditShotSchema).min(1).max(500),
  audio: z.object({ rightsConfirmed: z.literal(true), music: pcm16(120).optional(), sfx: pcm16(30).optional() }).strict().optional(),
}).strict().superRefine(({ shots, audio }, context) => {
  if (new Set(shots.map(s => s.shotId)).size !== shots.length)
    context.addIssue({ code: "custom", path: ["shots"], message: "镜头不能重复。" });
  if (audio && !audio.music && !audio.sfx || (["music", "sfx"] as const).some(key =>
    shots.some(shot => shot[key] === "import") !== !!audio?.[key]))
    context.addIssue({ code: "custom", path: ["audio"], message: "仅可提交当前剪辑使用的已授权音频。" });
});
export type FilmEditPreview = z.infer<typeof filmEditPreviewSchema>;

export const filmVideoPromptSchema = z.object({
  shotId: id, frameArtifactId: uuid, frameSha256: sha, scriptArtifactId: uuid,
  planningArtifactId: uuid, actingArtifactId: uuid, templateVersion: z.literal("generic.image-to-video.v1"),
  referenceRole: z.literal("first-frame"), aspectRatio: z.enum(["9:16", "16:9", "1:1"]),
  durationMs: z.number().int().min(1000).max(90_000),
  audioPolicy: z.enum(["replace-dialogue", "preserve-original"]),
  observedImage: z.string().min(1).max(4000), continuityEvidence: z.array(z.string().min(1).max(1000)).min(1).max(30),
  conflicts: z.array(z.string().min(1).max(1000)).max(30),
  text: z.string().min(1).max(12000), inputMode: z.literal("verified-image-bytes"),
}).strict();
export type FilmVideoPrompt = z.infer<typeof filmVideoPromptSchema>;

export const filmGenerationUnitSchema = z.object({
  unitId: id,
  shots: z.array(z.object({ shotId: id, shotRevisionId: uuid, startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }).strict()).min(1).max(100),
  durationMs: z.number().int().min(1000).max(600_000),
}).strict().superRefine((value, context) => {
  const seen = new Set<string>(); let end = 0;
  for (const [index, shot] of value.shots.entries()) {
    if (seen.has(shot.shotId) || shot.startMs < end || shot.endMs <= shot.startMs || shot.endMs > value.durationMs)
      context.addIssue({ code: "custom", path: ["shots", index], message: "镜头区间须按顺序、不重叠且不超过视频长度。" });
    seen.add(shot.shotId); end = shot.endMs;
  }
});
export type FilmGenerationUnit = z.infer<typeof filmGenerationUnitSchema>;
export interface FilmPackageManifest {
  schema: typeof FILM_PACKAGE_SCHEMA; packageId: string; runId: string; projectId: string;
  runGeneration: number; createdAt: string; manifestHash: string;
  aspectRatio: "9:16" | "16:9" | "1:1"; audioPolicy: "replace-dialogue" | "preserve-original";
  units: FilmGenerationUnit[]; dependencies: FilmArtifactRef[];
  shots: Array<{
    shot: FilmShot; shotRevisionId: string; frameArtifactId: string; frameSha256: string;
    promptArtifactId: string; promptContentHash: string; imageFile: string; promptFile: string;
  }>;
}
export const filmVideoUploadStartSchema = z.object({
  expectedVersion: z.number().int().positive(), packageArtifactId: uuid, manifestHash: sha, unitId: id,
  fileName: z.string().min(1).max(240).refine(v => ![...v].some(c => c.charCodeAt(0) < 32 || c === "/" || c === "\\"), "文件名无效。"),
  byteSize: z.number().int().positive().max(FILM_VIDEO_MAX_BYTES),
  contentType: z.enum(["video/mp4", "video/webm"]), checksumSha256: sha.optional(),
}).strict();
export type FilmVideoUploadStart = z.infer<typeof filmVideoUploadStartSchema>;
export interface FilmVideoProbe {
  width: number; height: number; durationMs: number; frameRate: number; videoCodec: string;
  audioCodec: string | null; hasAudio: boolean; decoded: true; checksumSha256: string; byteSize: number;
}
export interface FilmVideoUpload {
  id: string; runId: string; packageArtifactId: string; unitId: string; fileName: string;
  byteSize: number; receivedBytes: number; contentType: "video/mp4" | "video/webm";
  state: "CREATED" | "UPLOADING" | "UPLOADED" | "VALIDATING" | "READY" | "STALE" | "FAILED";
  error: { code: string; message: string } | null; probe: FilmVideoProbe | null;
  videoArtifactId: string | null; createdAt: string; expiresAt: string;
}
export const filmPromptEditSchema = z.object({
  expectedVersion: z.number().int().positive(), frameArtifactId: uuid, frameSha256: sha,
  text: z.string().min(1).max(12000),
}).strict();
export const filmShotRegenerateSchema = z.object({
  expectedVersion: z.number().int().positive(), kind: z.enum(["image", "prompt"]),
  instruction: z.string().max(4000).default(""),
}).strict();
export interface FilmMediaShotView {
  shot: FilmShot; planningArtifactId: string; scriptArtifactId: string;
  frame: { artifactId: string; object: FilmMediaObject; contentUrl: string; acceptance: string } | null;
  prompt: { artifactId: string; value: FilmVideoPrompt; stale: boolean; manual: boolean } | null;
  video: { artifactId: string; contentUrl: string; startMs: number; endMs: number } | null;
  state: "waiting_frame" | "checking_frame" | "ready" | "stale" | "needs_attention";
}
export interface FilmMediaView {
  schema: typeof FILM_MEDIA_SCHEMA; runVersion: number; runState: FilmProductionRun["state"];
  shots: FilmMediaShotView[]; packages: Array<{ artifactId: string; manifest: FilmPackageManifest; stale: boolean; downloadUrl: string }>;
  uploads: FilmVideoUpload[];
  deliveries: Array<{ artifactId: string; episodeNo: number; contentUrl: string; object: FilmMediaObject; quality: Record<string, unknown> }>;
}
