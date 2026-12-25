import { FEATURE_KEYS, featureCapability } from "@ai-drama/contracts";

/** Only configured channels have a management page. Archived providers still appear in history. */
export const DEEPSEEK_CHANNEL = {
  id: "deepseek",
  label: "DeepSeek",
  shortLabel: "DeepSeek",
  mark: "D",
  href: "/admin/ai-models/deepseek",
} as const;

export const FF_CHANNEL = {
  id: "ff-api",
  label: "FF API",
  shortLabel: "FF API",
  mark: "FF",
  href: "/admin/ai-models/ff-api",
} as const;
export const AI_MODEL_CHANNELS = [FF_CHANNEL, DEEPSEEK_CHANNEL] as const;
export type AiModelChannel = (typeof AI_MODEL_CHANNELS)[number];

export function channelFeatures(vendor: AiModelChannel["id"]) {
  return FEATURE_KEYS.filter((feature) => featureCapability(feature, vendor)?.connected);
}

export const AI_MODELS_HOME_HREF = "/admin/features";
export const AI_MODELS_CATALOG_HREF = "/admin/ai-models";
export const AI_MODELS_QUOTA_HREF = "/admin/ai-models/quota";

export function isAiModelsPath(pathname: string): boolean {
  return pathname === AI_MODELS_CATALOG_HREF || pathname.startsWith(`${AI_MODELS_CATALOG_HREF}/`);
}

export function isFeatureConfigPath(pathname: string): boolean {
  return (
    pathname === "/admin" ||
    pathname.startsWith(AI_MODELS_HOME_HREF) ||
    pathname.startsWith("/admin/models") ||
    pathname.startsWith("/admin/media-keys")
  );
}

/** Generic on-page mask. Public views must not include secret suffixes, prefixes, or fingerprints. */
export const SAVED_SECRET_MASK = "••••••••";
