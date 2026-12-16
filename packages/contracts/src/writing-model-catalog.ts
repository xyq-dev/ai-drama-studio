import { FF_API_BASE_URL, FF_API_WRITING_PROVIDER_KEY, ffApiModelIdSchema } from "./ff-api";

/** A channel identifies the billable connection. Model IDs from the FF API directory remain opaque. */
export const ACTIVE_MODEL_CHANNELS = [FF_API_WRITING_PROVIDER_KEY, "deepseek"] as const;
export type ActiveModelChannel = (typeof ACTIVE_MODEL_CHANNELS)[number];

export function isActiveModelChannel(value: unknown): value is ActiveModelChannel {
  return ACTIVE_MODEL_CHANNELS.some(channel => channel === value);
}

// This registry also decodes encrypted configurations and historical IDs. It does not grant access to a channel.
export const WRITING_MODEL_CHANNELS = {
  [FF_API_WRITING_PROVIDER_KEY]: {
    id: FF_API_WRITING_PROVIDER_KEY,
    label: "FF API",
    endpoint: FF_API_BASE_URL,
    // The credential-bound GET /models result supplies the exact IDs available for writing.
    models: [],
  },
  deepseek: {
    id: "deepseek-direct",
    label: "DeepSeek 官方直连",
    endpoint: "https://api.deepseek.com/chat/completions",
    // The API accepts the alias (id); the pricing table gives the official version name (label).
    // https://api-docs.deepseek.com/quick_start/pricing/
    models: [
      { id: "deepseek-flash", label: "DeepSeek-V4.1-Flash-1017" },
      { id: "deepseek-v4-pro", label: "DeepSeek-V4-Pro-0813" },
    ],
  },
  openai: {
    id: "openai-direct",
    label: "OpenAI 官方直连",
    endpoint: "https://api.openai.com/v1/responses",
    // https://developers.openai.com/api/docs/models/gpt-6-astra
    // https://developers.openai.com/api/docs/models/gpt-6.1-sol
    // https://developers.openai.com/api/docs/models/gpt-6-luna
    models: [
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
    ],
  },
  anthropic: {
    id: "anthropic-direct",
    label: "Anthropic 官方直连",
    endpoint: "https://api.anthropic.com/v1/messages",
    // https://platform.claude.com/docs/en/models/overview
    // https://platform.claude.com/docs/en/models/fable-5-1/overview
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
    ],
  },
  bailian: {
    id: "bailian-cn",
    label: "阿里云百炼（北京 · 按量付费）",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    // Beijing, non-thinking JSON Object. The original Beijing compatible-mode endpoint remains supported.
    // https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-structured-output
    // https://help.aliyun.com/en/model-studio/compatibility-of-openai-with-dashscope
    models: [
      { id: "qwen-plus", label: "通义千问-Plus" },
      { id: "qwen4-max", label: "Qwen4-Max" },
      { id: "qwen3.6-flash", label: "Qwen3.6-Flash" },
    ],
  },
} as const;

export function isBailianWritingModel(model: unknown): model is (typeof WRITING_MODEL_CHANNELS.bailian.models)[number]["id"] {
  return WRITING_MODEL_CHANNELS.bailian.models.some(({ id }) => id === model);
}

/** Snapshot IDs are accepted only on replies to their own public alias. Never offer them for new requests. */
export function matchesBailianWritingReply(requested: string, received: string | null): boolean {
  return isBailianWritingModel(requested) && (received === requested
    || (requested === "qwen-plus" && received === "qwen-plus-2025-12-01")
    || (requested === "qwen3.6-flash" && received === "qwen3.6-flash-2026-04-16"));
}

export const BAILIAN_PLAN_KEY_MESSAGE = "这是套餐密钥，请使用百炼按量付费 API Key";

export function isBailianPlanKey(key: string): boolean {
  return key.trim().startsWith("sk-sp-");
}

/** Same preflight as the SDK, before reserving a call or holding a creator's quota. */
export function isBailianWritingKey(key: unknown): key is string {
  return typeof key === "string" && key.length >= 8 && !/\s/u.test(key) && !isBailianPlanKey(key);
}

/** The workspace ID is a single DNS label of the Beijing permissions endpoint. */
export function isBailianWorkspaceId(id: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(id);
}

export type WritingModelVendor = keyof typeof WRITING_MODEL_CHANNELS;
export type WritingModelChannelId = (typeof WRITING_MODEL_CHANNELS)[WritingModelVendor]["id"];

export function writingModelOptions(
  vendor: string,
  channel: string,
  allowlist?: readonly string[] | null,
): readonly { id: string; label: string }[] {
  if (!Object.hasOwn(WRITING_MODEL_CHANNELS, vendor)) return [];
  const catalog = WRITING_MODEL_CHANNELS[vendor as WritingModelVendor];
  if (catalog.id !== channel) return [];
  if (vendor === FF_API_WRITING_PROVIDER_KEY) {
    return [...new Set(allowlist ?? [])]
      .filter((id) => ffApiModelIdSchema.safeParse(id).success)
      .map((id) => ({ id, label: id }));
  }
  return allowlist == null ? catalog.models : catalog.models.filter(({ id }) => allowlist.includes(id));
}
