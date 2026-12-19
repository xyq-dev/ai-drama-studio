import { z } from "zod";
import { ffApiModelIdSchema, realMediaAmountSchema } from "@ai-drama/contracts";
import { loadRealMediaEnvironment, loadMediaArchiveEnvironment, RealMediaEnvironmentError, type RealMediaEnvironment } from "@ai-drama/providers";

const apiEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  BAILIAN_TTS_ENABLED: z.enum(["true", "false"]).default("false"),
  BAILIAN_TTS_ALLOW_PRODUCTION: z.enum(["true", "false"]).default("false"),
  LOCAL_SPEECH_ENABLED: z.enum(["true", "false"]).default("false"),
  BAILIAN_TTS_MAX_CALLS_PER_DAY: z.coerce.number().int().min(1).max(10000).default(100),
  BIND_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  S3_ENDPOINT: z.string().min(1),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("true"),
  HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2000),
  APP_WORKSPACE_ID: z.string().uuid(),
  PRODUCTION_STATE_ROOT: z.string().trim().min(1).default("/workspace/drama-studio/projects"),
  M3_MOCK_IMAGE_ENABLED: z.enum(["true", "false"]).default("false"),
  M3_MOCK_AV_ENABLED: z.enum(["true", "false"]).default("false"),
  M4_MOCK_SAMPLE_VIDEO_ENABLED: z.enum(["true", "false"]).default("false"),
  M3_MOCK_SUBTITLE_MUSIC_ENABLED: z.enum(["true", "false"]).default("false"),
  MOCK_OBJECT_DIR: z.string().min(1).optional(),
  M4_LOCAL_COMPOSE_ENABLED: z.enum(["true", "false"]).default("false"),
  M4_LOCAL_EPISODE_COMPOSE_ENABLED: z.enum(["true", "false"]).default("false"),
  M4_COMPOSE_OBJECT_DIR: z.string().min(1).optional(),
  M3_CHARACTER_REFERENCE_GATE: z.enum(["legacy", "strict"]).default("legacy"),
  TITLE_WRITING_ENABLED: z.enum(["true", "false"]).default("false"),
  TITLE_WRITING_OPERATOR_TOKEN: z.string().min(16).max(200).optional(),
  // A retired default (qwen) is still parsed so an existing deployment starts; it is never used as a default.
  TITLE_WRITING_DEFAULT_PROVIDER: z.enum(["openai", "anthropic", "qwen", "deepseek"]).optional(),
  TITLE_WRITING_MAX_CALLS_PER_DAY: z.coerce.number().int().min(1).max(500).default(30),
  TITLE_WRITING_MAX_ACTIVE_RUNS: z.coerce.number().int().min(1).max(10).default(1),
  TITLE_WRITING_ALLOW_PRODUCTION: z.enum(["true", "false"]).default("false"),
  SCRIPT_BREAKDOWN_ENABLED: z.enum(["true", "false"]).default("false"),
  AUTO_CREATION_ENABLED: z.enum(["true", "false"]).default("false"),
  AUTO_CREATION_RESEARCH_FETCH: z.enum(["true", "false"]).default("false"),
  SERIES_WRITING_ENABLED: z.enum(["true", "false"]).default("false"),
  FRAME_GENERATION_ENABLED: z.enum(["true", "false"]).default("false"),
  FRAME_GENERATION_ALLOW_PRODUCTION: z.enum(["true", "false"]).default("false"),
  FILM_AUTO_VIDEO_ENABLED: z.enum(["true", "false"]).default("false"),
  FILM_AUTO_MAX_CALLS: z.coerce.number().int().min(1).max(1000).default(100),
  FILM_PRODUCTION_ENABLED: z.enum(["true", "false"]).default("false"),
  FILM_PRODUCTION_ALLOW_PRODUCTION: z.enum(["true", "false"]).default("false"),
  FILM_PRODUCTION_MAX_CALLS_PER_DAY: z.coerce.number().int().min(1).max(5000).default(200),
  FILM_PRODUCTION_MAX_ACTIVE_RUNS: z.coerce.number().int().min(1).max(10).default(1),
  VIMAX_PLANNING_ENABLED: z.enum(["true", "false"]).default("false"),
  VIMAX_ALLOW_PRODUCTION: z.enum(["true", "false"]).default("false"),
  AUTO_CREATION_RESEARCH_HOSTS: z.string().max(500)
    .regex(/^[a-z0-9.-]+(,[a-z0-9.-]+)*$/u, "comma-separated lower-case host names").optional(),
});

export class EnvValidationError extends Error {
  readonly fields: readonly string[];

  constructor(fields: readonly string[]) {
    super(`Invalid environment: ${fields.join(", ")}`);
    this.name = "EnvValidationError";
    this.fields = fields;
  }
}

export interface ApiEnv {
  /** Independently gated, process-only cloud dubbing. No legacy media or writing key fallback. */
  BAILIAN_TTS_ENABLED?: boolean;
  BAILIAN_TTS_ALLOW_PRODUCTION?: boolean;
  BAILIAN_TTS_API_KEY?: string;
  BAILIAN_TTS_WORKSPACE_ID?: string;
  BAILIAN_TTS_MAX_CALLS_PER_DAY?: number;
  /** Process-only local Kokoro. A release file cannot enable it or choose its paths. */
  LOCAL_SPEECH_ENABLED?: boolean;
  LOCAL_SPEECH_PYTHON?: string;
  LOCAL_SPEECH_MODEL_DIR?: string;
  STORAGE_SETTINGS_ENABLED?: string;
  STORAGE_SETTINGS_KEY?: string;
  STORAGE_SETTINGS_ALLOWED_ENDPOINTS?: string;
  REAL_MEDIA_ENV?: RealMediaEnvironment;
  VIMAX_PLANNING_ENABLED?: boolean;
  VIMAX_ALLOW_PRODUCTION?: boolean;
  NODE_ENV: "development" | "test" | "production";
  BIND_HOST: string;
  API_PORT: number;
  DATABASE_URL: string;
  REDIS_URL: string;
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  S3_FORCE_PATH_STYLE: boolean;
  HEALTH_CHECK_TIMEOUT_MS: number;
  APP_WORKSPACE_ID: string;
  /** Read-only root containing <projectId>/production-state.json files. */
  PRODUCTION_STATE_ROOT?: string;
  M3_MOCK_IMAGE_ENABLED: boolean;
  M3_MOCK_AV_ENABLED: boolean;
  M4_MOCK_SAMPLE_VIDEO_ENABLED: boolean;
  M3_MOCK_SUBTITLE_MUSIC_ENABLED: boolean;
  MOCK_OBJECT_DIR?: string;
  M4_LOCAL_COMPOSE_ENABLED: boolean;
  M4_LOCAL_EPISODE_COMPOSE_ENABLED: boolean;
  M4_COMPOSE_OBJECT_DIR?: string;
  /** legacy keeps the existing Mock video gate; strict requires selected, approved character reference images. */
  M3_CHARACTER_REFERENCE_GATE: "legacy" | "strict";
  /** Title-driven writing. Default off; production also needs explicit authorization and a valid site login. */
  TITLE_WRITING_ENABLED: boolean;
  TITLE_WRITING_OPERATOR_TOKEN?: string;
  /** Only an active provider. A retired value leaves this unset (no default, to be chosen) and is named below. */
  TITLE_WRITING_DEFAULT_PROVIDER?: "openai" | "anthropic" | "deepseek";
  /** The retired provider the environment still names as default; reported, never used. */
  TITLE_WRITING_RETIRED_DEFAULT_PROVIDER?: "qwen";
  TITLE_WRITING_MAX_CALLS_PER_DAY: number;
  TITLE_WRITING_MAX_ACTIVE_RUNS: number;
  /** Process-only production authorization for title writing only. Defaults false and rejects invalid values. */
  TITLE_WRITING_ALLOW_PRODUCTION: boolean;
  /** Script breakdown switch. Default off; also needs TITLE_WRITING_ENABLED and stays off in production. */
  SCRIPT_BREAKDOWN_ENABLED: boolean;
  /** AI automatic creation; also needs title writing to be on (same production gate, providers and operator). */
  AUTO_CREATION_ENABLED: boolean;
  /** Whether runs read public pages of the allowed hosts for their research snapshot. Off by default. */
  AUTO_CREATION_RESEARCH_FETCH: boolean;
  AUTO_CREATION_RESEARCH_HOSTS?: string;
  /** Series writing (1–60 episodes); also needs title writing to be on (same production gate, providers and operator). Off by default. */
  SERIES_WRITING_ENABLED: boolean;
  /** Standalone storyboards are independent of video and full-film production. Process only. */
  FRAME_GENERATION_ENABLED?: boolean;
  FRAME_GENERATION_ALLOW_PRODUCTION?: boolean;
  FRAME_REFERENCE_PRICE_CNY?: string;
  /** Verified price per FF API 1024×1536 image, by exact model id. Process only. */
  FRAME_FF_IMAGE_PRICES_CNY?: Record<string, string>;
  FRAME_MEDIA_ENV?: RealMediaEnvironment;
  /** Independent professional workflow. Production authorization is process-only; default off. */
  FILM_AUTO_VIDEO_ENABLED?: boolean;
  FILM_AUTO_MAX_CALLS?: number;
  FILM_AUTO_BUDGET_CNY?: string;
  FILM_TEXT_MAX_CNY?: string;
  FILM_VISION_MAX_CNY?: string;
  FILM_TTS_PRICE_PER_CHARACTER_CNY?: string;
  FILM_AUTO_MEDIA_ENV?: RealMediaEnvironment;
  FILM_PRODUCTION_ENABLED?: boolean;
  FILM_PRODUCTION_ALLOW_PRODUCTION?: boolean;
  FILM_PRODUCTION_MAX_CALLS_PER_DAY?: number;
  FILM_PRODUCTION_MAX_ACTIVE_RUNS?: number;
  /** Comma-separated administrator-verified vendor:model image-input capabilities; no implicit models. */
  FILM_VISION_MODELS?: string;
  FILM_MEDIA_WORK_DIR?: string;
  FILM_MEDIA_WORKER_ROOT?: string;
  /** Process environment only, never the .env file. Server-side secrets and model allowlists. */
  OPENAI_API_KEY?: string;
  TITLE_WRITING_OPENAI_MODELS?: string;
  /** Claude through the official Anthropic API. A real API key only; never a Claude Code or subscription credential. */
  ANTHROPIC_API_KEY?: string;
  TITLE_WRITING_ANTHROPIC_MODELS?: string;
  /** Optional anthropic-workspace-id (wrkspc_…) for a Claude key not scoped to one workspace. Same name as the SDKs use. */
  ANTHROPIC_WORKSPACE_ID?: string;
  /** Administrator bootstrap is process-only. Saved model secrets live in the encrypted configuration vault. */
  MODEL_ADMIN_ENABLED?: string;
  /** No longer used (replaced by the site login); read only to warn that it can be removed. */
  MODEL_ADMIN_TOKEN?: string;
  MODEL_ADMIN_MASTER_KEY?: string;
  MODEL_ADMIN_CONFIG_PATH?: string;
  /** No longer used; read only to warn that it can be removed. */
  MODEL_ADMIN_PUBLIC_ORIGIN?: string;
  /** Site login (src/auth). Process environment only, never the .env file or NEXT_PUBLIC_*. */
  SITE_AUTH_ENABLED?: string;
  SITE_AUTH_USERNAME?: string;
  SITE_AUTH_PASSWORD_HASH?: string;
  SITE_AUTH_PUBLIC_ORIGIN?: string;
  /**
   * Public creator self-service registration. Process environment only; default off.
   * Set CREATOR_PUBLIC_REGISTRATION_ENABLED=true to allow POST /auth/register on the official web path.
   */
  CREATOR_PUBLIC_REGISTRATION_ENABLED?: string;
}

/** Provider secrets and endpoints are accepted only from the process environment. */
/**
 * Retired writing variables (DASHSCOPE_*, legacy BAILIAN_*, QWEN_*) are not read at all, and neither are DEEPSEEK_*:
 * DeepSeek is configured in the model console only, so a key left in an environment file from before the retirement is
 * never used again.
 */
const PROCESS_ONLY_KEYS = [
  "FRAME_REFERENCE_PRICE_CNY",
  "BAILIAN_TTS_API_KEY", "BAILIAN_TTS_WORKSPACE_ID",
  "LOCAL_SPEECH_PYTHON", "LOCAL_SPEECH_MODEL_DIR",
  "FILM_AUTO_BUDGET_CNY", "FILM_TEXT_MAX_CNY", "FILM_VISION_MAX_CNY", "FILM_TTS_PRICE_PER_CHARACTER_CNY",
  "FILM_VISION_MODELS", "FILM_MEDIA_WORK_DIR", "FILM_MEDIA_WORKER_ROOT",
  "STORAGE_SETTINGS_ENABLED", "STORAGE_SETTINGS_KEY", "STORAGE_SETTINGS_ALLOWED_ENDPOINTS",
  "OPENAI_API_KEY",
  "TITLE_WRITING_OPENAI_MODELS",
  "ANTHROPIC_API_KEY",
  "TITLE_WRITING_ANTHROPIC_MODELS",
  "ANTHROPIC_WORKSPACE_ID",
  "MODEL_ADMIN_ENABLED",
  "MODEL_ADMIN_TOKEN",
  "MODEL_ADMIN_MASTER_KEY",
  "MODEL_ADMIN_CONFIG_PATH",
  "MODEL_ADMIN_PUBLIC_ORIGIN",
  "SITE_AUTH_ENABLED",
  "SITE_AUTH_USERNAME",
  "SITE_AUTH_PASSWORD_HASH",
  "SITE_AUTH_PUBLIC_ORIGIN",
  "CREATOR_PUBLIC_REGISTRATION_ENABLED",
] as const;

const API_KEYS = [
  "NODE_ENV",
  "BIND_HOST",
  "API_PORT",
  "DATABASE_URL",
  "REDIS_URL",
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_FORCE_PATH_STYLE",
  "HEALTH_CHECK_TIMEOUT_MS",
  "APP_WORKSPACE_ID",
  "PRODUCTION_STATE_ROOT",
  "M3_MOCK_IMAGE_ENABLED",
  "M3_MOCK_AV_ENABLED",
  "M4_MOCK_SAMPLE_VIDEO_ENABLED",
  "M3_MOCK_SUBTITLE_MUSIC_ENABLED",
  "MOCK_OBJECT_DIR",
  "M4_LOCAL_COMPOSE_ENABLED",
  "M4_LOCAL_EPISODE_COMPOSE_ENABLED",
  "M4_COMPOSE_OBJECT_DIR",
  "M3_CHARACTER_REFERENCE_GATE",
  "TITLE_WRITING_ENABLED",
  "TITLE_WRITING_OPERATOR_TOKEN",
  "TITLE_WRITING_DEFAULT_PROVIDER",
  "TITLE_WRITING_MAX_CALLS_PER_DAY",
  "TITLE_WRITING_MAX_ACTIVE_RUNS",
  "SCRIPT_BREAKDOWN_ENABLED",
  "AUTO_CREATION_ENABLED",
  "AUTO_CREATION_RESEARCH_FETCH",
  "AUTO_CREATION_RESEARCH_HOSTS",
  "SERIES_WRITING_ENABLED",
  "FILM_PRODUCTION_ENABLED",
  "FILM_PRODUCTION_MAX_CALLS_PER_DAY",
  "FILM_PRODUCTION_MAX_ACTIVE_RUNS",
  "VIMAX_PLANNING_ENABLED",
] as const;

function ffImagePrices(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const invalid = () => new EnvValidationError(["FRAME_FF_IMAGE_PRICES_CNY"]);
  if (raw.length > 65_536) throw invalid();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const prices: Record<string, string> = Object.create(null);
  for (const [id, amount] of Object.entries(value)) {
    if (!ffApiModelIdSchema.safeParse(id).success || /^(?:__proto__|constructor|prototype|sk-.*)$/iu.test(id)
      || typeof amount !== "string" || !realMediaAmountSchema.safeParse(amount).success || !/[1-9]/.test(amount)) throw invalid();
    prices[id] = amount;
  }
  return prices;
}

function pickEnv(
  processEnv: Record<string, string | undefined>,
  fileEnv: Record<string, string>,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of API_KEYS) {
    const fromProcess = processEnv[key];
    const value = fromProcess !== undefined ? fromProcess : fileEnv[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  return picked;
}

function assertProtocol(field: string, value: string, protocols: readonly string[]): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new EnvValidationError([field]);
  }
  if (!protocols.includes(url.protocol)) {
    throw new EnvValidationError([field]);
  }
}

export function loadApiEnv(
  processEnv: Record<string, string | undefined>,
  fileEnv: Record<string, string> = {},
): ApiEnv {
  const parsed = apiEnvSchema.safeParse({
    ...pickEnv(processEnv, fileEnv),
    BAILIAN_TTS_ENABLED: processEnv.BAILIAN_TTS_ENABLED,
    BAILIAN_TTS_ALLOW_PRODUCTION: processEnv.BAILIAN_TTS_ALLOW_PRODUCTION,
    LOCAL_SPEECH_ENABLED: processEnv.LOCAL_SPEECH_ENABLED,
    BAILIAN_TTS_MAX_CALLS_PER_DAY: processEnv.BAILIAN_TTS_MAX_CALLS_PER_DAY,
    // A release directory's .env must never authorize paid production execution.
    TITLE_WRITING_ALLOW_PRODUCTION: processEnv.TITLE_WRITING_ALLOW_PRODUCTION,
    VIMAX_ALLOW_PRODUCTION: processEnv.VIMAX_ALLOW_PRODUCTION,
    FRAME_GENERATION_ENABLED: processEnv.FRAME_GENERATION_ENABLED,
    FRAME_GENERATION_ALLOW_PRODUCTION: processEnv.FRAME_GENERATION_ALLOW_PRODUCTION,
    FILM_AUTO_VIDEO_ENABLED: processEnv.FILM_AUTO_VIDEO_ENABLED,
    FILM_AUTO_MAX_CALLS: processEnv.FILM_AUTO_MAX_CALLS,
    FILM_PRODUCTION_ALLOW_PRODUCTION: processEnv.FILM_PRODUCTION_ALLOW_PRODUCTION,
  });
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "environment");
    throw new EnvValidationError(fields);
  }
  assertProtocol("DATABASE_URL", parsed.data.DATABASE_URL, ["postgresql:", "postgres:"]);
  assertProtocol("REDIS_URL", parsed.data.REDIS_URL, ["redis:", "rediss:"]);
  assertProtocol("S3_ENDPOINT", parsed.data.S3_ENDPOINT, ["http:", "https:"]);
  const processOnly: Partial<Record<(typeof PROCESS_ONLY_KEYS)[number], string>> = {};
  for (const key of PROCESS_ONLY_KEYS) {
    const value = processEnv[key];
    if (value !== undefined && value.length > 0) processOnly[key] = value;
  }
  // The login switch keeps an explicitly empty value: "SITE_AUTH_ENABLED=" is a broken setting, not "unset", and the
  // site login refuses access for it instead of treating it as switched off. Other variables keep dropping "".
  if (processEnv.SITE_AUTH_ENABLED === "") processOnly.SITE_AUTH_ENABLED = "";
  let mediaEnvironment: RealMediaEnvironment;
  let frameMedia: RealMediaEnvironment | undefined;
  const framePrices = ffImagePrices(processEnv.FRAME_FF_IMAGE_PRICES_CNY);
  let autoMedia: RealMediaEnvironment | undefined;
  try {
    mediaEnvironment = loadMediaArchiveEnvironment(processEnv);
    if (parsed.data.FRAME_GENERATION_ENABLED === "true") {
      const fields = ["DASHSCOPE_MEDIA_API_KEY", "DASHSCOPE_MEDIA_CREDENTIAL_VERSION", "DASHSCOPE_IMAGE_WORKSPACE_ID",
        "DASHSCOPE_MEDIA_PRICE_IMAGE", "REAL_MEDIA_ENABLED", "REAL_MEDIA_PRICE_VERSION", "REAL_MEDIA_MAX_SINGLE_CNY"];
      frameMedia = loadRealMediaEnvironment({ ...mediaEnvironment, ...Object.fromEntries(fields.map(k => [k, processEnv[k]])) });
    }
    // Old channel credentials and arbitrary endpoints cannot enable a film run.
    const submit = parsed.data.FILM_AUTO_VIDEO_ENABLED === "true" && parsed.data.FILM_PRODUCTION_ENABLED === "true";
    // An explicit film installation can still collect outstanding receipts while submissions are disabled.
    if (submit || (mediaEnvironment.REAL_MEDIA_RECEIPT_KEY && (parsed.data.FILM_PRODUCTION_ENABLED === "true" || processEnv.FILM_AUTO_VIDEO_ENABLED !== undefined))) {
      const fields = ["DASHSCOPE_MEDIA_API_KEY", "DASHSCOPE_MEDIA_CREDENTIAL_VERSION", "DASHSCOPE_MEDIA_PREVIOUS_API_KEY",
        "DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION", "DASHSCOPE_IMAGE_WORKSPACE_ID"];
      if (submit) fields.push("REAL_MEDIA_ENABLED", "REAL_MEDIA_PRICE_VERSION", "REAL_MEDIA_MAX_SINGLE_CNY",
        "DASHSCOPE_MEDIA_PRICE_IMAGE", "DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND");
      autoMedia = loadRealMediaEnvironment({ ...mediaEnvironment, ...Object.fromEntries(fields.map(k => [k, processEnv[k]])) });
    }
  }
  catch (error) {
    if (error instanceof RealMediaEnvironmentError) throw new EnvValidationError(error.fields.slice());
    throw error;
  }
  const { TITLE_WRITING_DEFAULT_PROVIDER: defaultProvider, ...rest } = parsed.data;
  return {
    ...rest,
    ...(defaultProvider === "openai" || defaultProvider === "anthropic" || defaultProvider === "deepseek" ? { TITLE_WRITING_DEFAULT_PROVIDER: defaultProvider } : {}),
    ...(defaultProvider === "qwen" ? { TITLE_WRITING_RETIRED_DEFAULT_PROVIDER: defaultProvider } : {}),
    ...processOnly,
    BAILIAN_TTS_ENABLED: parsed.data.BAILIAN_TTS_ENABLED === "true",
    BAILIAN_TTS_ALLOW_PRODUCTION: parsed.data.BAILIAN_TTS_ALLOW_PRODUCTION === "true",
    LOCAL_SPEECH_ENABLED: parsed.data.LOCAL_SPEECH_ENABLED === "true",
    S3_FORCE_PATH_STYLE: parsed.data.S3_FORCE_PATH_STYLE === "true",
    M3_MOCK_IMAGE_ENABLED: parsed.data.M3_MOCK_IMAGE_ENABLED === "true",
    M3_MOCK_AV_ENABLED: parsed.data.M3_MOCK_AV_ENABLED === "true",
    M4_MOCK_SAMPLE_VIDEO_ENABLED: parsed.data.M4_MOCK_SAMPLE_VIDEO_ENABLED === "true",
    M3_MOCK_SUBTITLE_MUSIC_ENABLED: parsed.data.M3_MOCK_SUBTITLE_MUSIC_ENABLED === "true",
    M4_LOCAL_COMPOSE_ENABLED: parsed.data.M4_LOCAL_COMPOSE_ENABLED === "true",
    M4_LOCAL_EPISODE_COMPOSE_ENABLED: parsed.data.M4_LOCAL_EPISODE_COMPOSE_ENABLED === "true",
    TITLE_WRITING_ENABLED: parsed.data.TITLE_WRITING_ENABLED === "true",
    TITLE_WRITING_ALLOW_PRODUCTION: parsed.data.TITLE_WRITING_ALLOW_PRODUCTION === "true",
    SCRIPT_BREAKDOWN_ENABLED: parsed.data.SCRIPT_BREAKDOWN_ENABLED === "true",
    AUTO_CREATION_ENABLED: parsed.data.AUTO_CREATION_ENABLED === "true",
    AUTO_CREATION_RESEARCH_FETCH: parsed.data.AUTO_CREATION_RESEARCH_FETCH === "true",
    SERIES_WRITING_ENABLED: parsed.data.SERIES_WRITING_ENABLED === "true",
    FRAME_GENERATION_ENABLED: parsed.data.FRAME_GENERATION_ENABLED === "true",
    FRAME_GENERATION_ALLOW_PRODUCTION: parsed.data.FRAME_GENERATION_ALLOW_PRODUCTION === "true",
    ...(frameMedia ? { FRAME_MEDIA_ENV: frameMedia } : {}),
    ...(framePrices ? { FRAME_FF_IMAGE_PRICES_CNY: framePrices } : {}),
    FILM_AUTO_VIDEO_ENABLED: parsed.data.FILM_AUTO_VIDEO_ENABLED === "true",
    ...(autoMedia ? { FILM_AUTO_MEDIA_ENV: autoMedia } : {}),
    FILM_PRODUCTION_ENABLED: parsed.data.FILM_PRODUCTION_ENABLED === "true",
    FILM_PRODUCTION_ALLOW_PRODUCTION: parsed.data.FILM_PRODUCTION_ALLOW_PRODUCTION === "true",
    VIMAX_PLANNING_ENABLED: parsed.data.VIMAX_PLANNING_ENABLED === "true",
    VIMAX_ALLOW_PRODUCTION: parsed.data.VIMAX_ALLOW_PRODUCTION === "true",
    ...(Object.keys(mediaEnvironment).length ? { REAL_MEDIA_ENV: mediaEnvironment } : {}),
  };
}
