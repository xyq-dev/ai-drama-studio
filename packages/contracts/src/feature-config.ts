import { z } from "zod";
import { FF_API_IMAGE_CHANNEL, isFfImageChannel, type FfApiConnectionView, type FfApiModelOption, FF_API_WRITING_ADAPTER, FF_API_WRITING_PROVIDER_KEY, ffApiModelIdSchema } from "./ff-api";
import { realMediaAmountSchema } from "./real-media";
import { isActiveModelChannel, WRITING_MODEL_CHANNELS, writingModelOptions } from "./writing-model-catalog";
import {
  BAILIAN_AI_SDK_ADAPTER,
  DEEPSEEK_AI_SDK_ADAPTER,
  type FeatureWritingSdkAdapter,
} from "./title-writing";

/**
 * Per-feature vendor configuration. Model ids are the ones this repository can actually call.
 * Prototype short names (GPT Image, CosyVoice, DeepSeek Chat) are not an allowlist.
 *
 * Connected means an adapter exists in this repo:
 * - writing × ff-api: the directory for the saved FF API key.
 * - writing × bailian: the approved Beijing writing catalog through the AI SDK adapter (bailian.ai-sdk.v1). The retired qwen provider key is not reused.
 * - storyboard × ff-api-image or ff-api: only the explicit image capability in that key’s directory.
 * - storyboard × google: no image adapter.
 * - voice × openai: no speech adapter (reachable so the unconnected state is explicit).
 * Official voice stays MiniMax speech-2.8-hd. Bailian qwen3-tts-flash is only used when an operator enables it.
 * Video has no configurable binding. The console only lists feature keys returned by the API.
 */
export const FEATURE_KEYS = ["writing", "storyboard", "voice"] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export const FEATURE_VENDOR_KEYS = ["bailian", "openai", "deepseek", "google", "minimax", FF_API_WRITING_PROVIDER_KEY, FF_API_IMAGE_CHANNEL] as const;
export type FeatureVendor = (typeof FEATURE_VENDOR_KEYS)[number];

export function isActiveFeatureChannel(feature: FeatureKey, vendor: unknown): vendor is FeatureVendor {
  return feature === "writing" ? isActiveModelChannel(vendor) : feature === "storyboard" && isFfImageChannel(vendor);
}

export const FEATURE_LABELS: Record<FeatureKey, string> = {
  writing: "剧本编写",
  storyboard: "分镜生图",
  voice: "角色配音",
};

export const FEATURE_VENDOR_LABELS: Record<FeatureVendor, string> = {
  bailian: "阿里云",
  openai: "OpenAI",
  deepseek: "DeepSeek",
  google: "Google",
  minimax: "MiniMax",
  [FF_API_IMAGE_CHANNEL]: "FF API · 图片",
  [FF_API_WRITING_PROVIDER_KEY]: WRITING_MODEL_CHANNELS[FF_API_WRITING_PROVIDER_KEY].label,
};

export type FeatureModelOption = FfApiModelOption;

export interface FeatureVendorCapability {
  vendor: FeatureVendor;
  connected: boolean;
  /** Shown when connected is false. Never includes a credential. */
  gap: string | null;
  models: readonly FeatureModelOption[];
}

export const FEATURE_CAPABILITIES: Record<FeatureKey, readonly FeatureVendorCapability[]> = {
  writing: [
    { vendor: "bailian", connected: true, gap: null, models: WRITING_MODEL_CHANNELS.bailian.models },
    { vendor: "openai", connected: true, gap: null, models: WRITING_MODEL_CHANNELS.openai.models },
    { vendor: "deepseek", connected: true, gap: null, models: WRITING_MODEL_CHANNELS.deepseek.models },
    { vendor: FF_API_WRITING_PROVIDER_KEY, connected: true, gap: null, models: WRITING_MODEL_CHANNELS[FF_API_WRITING_PROVIDER_KEY].models },
  ],
  storyboard: [
    { vendor: FF_API_IMAGE_CHANNEL, connected: true, gap: null, models: [] },
    { vendor: FF_API_WRITING_PROVIDER_KEY, connected: true, gap: null, models: [] },
    { vendor: "bailian", connected: true, gap: null, models: [{ id: "qwen-image-3.0", label: "Qwen Image" }] },
    { vendor: "openai", connected: true, gap: null, models: [{ id: "gpt-image-2.5-sunburst", label: "GPT Image Sunburst" }] },
    {
      vendor: "google",
      connected: false,
      gap: "分镜生图目前没有 Google 生图适配器，无法保存、测试或启用。接入缺口：Google 图像生成适配器。",
      models: [],
    },
  ],
  voice: [
    { vendor: "bailian", connected: true, gap: null, models: [{ id: "qwen3-tts-flash", label: "qwen3-tts-flash" }] },
    { vendor: "minimax", connected: true, gap: null, models: [{ id: "speech-2.8-hd", label: "speech-2.8-hd" }] },
  ],
};

/** Vendors a caller may name even when they are not a button, so the unconnected state is explicit. */
const EXTRA_UNCONNECTED: Record<FeatureKey, readonly FeatureVendorCapability[]> = {
  writing: [],
  storyboard: [],
  voice: [
    {
      vendor: "openai",
      connected: false,
      gap: "角色配音目前只支持阿里云百炼和 MiniMax。OpenAI 配音适配器尚未接入，无法保存、测试或启用。接入缺口：OpenAI TTS / 语音合成适配器。",
      models: [],
    },
  ],
};

export function featureCapability(feature: FeatureKey, vendor: string): FeatureVendorCapability | null {
  const listed = FEATURE_CAPABILITIES[feature].find((item) => item.vendor === vendor);
  if (listed) return listed;
  return EXTRA_UNCONNECTED[feature].find((item) => item.vendor === vendor) ?? null;
}

export function featureModelLabel(model: string, vendor?: string): string {
  if (isFfImageChannel(vendor)) return model;
  for (const feature of FEATURE_KEYS) {
    for (const slot of [...FEATURE_CAPABILITIES[feature], ...EXTRA_UNCONNECTED[feature]]) {
      const found = slot.models.find((item) => item.id === model);
      if (found) return found.label;
    }
  }
  return WRITING_MODEL_CHANNELS.anthropic.models.find(({ id }) => id === model)?.label ?? model;
}

export const FEATURE_PROBE_SCALE = "1 次最小请求";
export const FEATURE_PROBE_COST_NOTE = "本次检测可能产生供应商费用。请确认后再检测。只有检测通过后才能确认启用。";

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const featureKeySchema = z.enum(FEATURE_KEYS);
const vendorSchema = z.enum(FEATURE_VENDOR_KEYS);

export const featureDraftSaveSchema = z.object({
  /** Only for an explicit new image draft after an unresolved paid attempt. */
  reviewedPreviousImage: z.literal(true).optional(),
  expectedRevision: revision,
  vendor: vendorSchema,
  model: ffApiModelIdSchema,
  secretAction: z.enum(["keep", "replace", "clear", "bind_vendor"]),
  apiKey: z.string().min(8).max(512).regex(/^\S+$/u).optional(),
}).strict().superRefine((value, ctx) => {
  if (!isFfImageChannel(value.vendor) && value.model.includes("/")) {
    ctx.addIssue({ code: "custom", path: ["model"], message: "模型 ID 无效" });
  }
  if (isFfImageChannel(value.vendor) && value.secretAction === "replace") {
    ctx.addIssue({ code: "custom", path: ["apiKey"], message: "请在渠道与密钥中保存 FF API 密钥" });
  }
  if ((value.secretAction === "replace") !== (value.apiKey !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["apiKey"], message: "Secret action and value do not match" });
  }
});
export type FeatureDraftSave = z.infer<typeof featureDraftSaveSchema>;

export const featureTestRequestSchema = z.object({
  expectedRevision: revision,
  vendor: vendorSchema,
  confirmCost: z.literal(true),
  /** The displayed price and version are required together, only for storyboard probes. */
  imagePriceCny: realMediaAmountSchema.refine((value) => /[1-9]/.test(value)).optional(),
  imagePriceVersion: revision.min(1).optional(),
}).strict();
export type FeatureTestRequest = z.infer<typeof featureTestRequestSchema>;

export const featureEnableRequestSchema = z.object({
  expectedRevision: revision,
  vendor: vendorSchema,
  testToken: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
}).strict();
export type FeatureEnableRequest = z.infer<typeof featureEnableRequestSchema>;

export const featureRollbackRequestSchema = z.object({
  expectedRevision: revision,
}).strict();
export type FeatureRollbackRequest = z.infer<typeof featureRollbackRequestSchema>;

export type FeatureDraftStatus = "blank" | "saved" | "testing" | "passed" | "failed" | "unknown" | "accepted" | "timeout";
export type FeatureProbeOutcome = "unknown" | "accepted" | "timeout" | "failed";

export interface FeatureSlotView {
  vendor: FeatureVendor;
  /** Opaque handle for one bound image draft. It is neither a credential nor an activation token. */
  imageDraftId?: string;
  imageTestAt?: string;
  /** FF directory refresh uses the channel revision, not the feature configuration revision. */
  ffRevision?: number;
  ffStatus?: FfApiConnectionView["status"];
  ffSyncedAt?: string | null;
  ffMessage?: string | null;
  label: string;
  connected: boolean;
  gap: string | null;
  models: FeatureModelOption[];
  model: string | null;
  keyConfigured: boolean;
  draftStatus: FeatureDraftStatus;
  testToken: string | null;
  failureMessage: string | null;
  /** True when this slot's model and saved credential are exactly the enabled version. Never exposes the credential. */
  isLive?: boolean;
  /** Current prerequisite preventing activation of an otherwise tested draft. */
  enableBlockReason?: string | null;
  /** Missing prerequisite to send even a verification request. */
  probeBlockReason?: string | null;
  /**
   * True when「AI 大模型」already holds a key for this vendor. Never includes the secret.
   * The editor may bind that saved credential without asking the operator to paste it again.
   */
  vendorKeyConfigured?: boolean;
  /** The slot credential differs from the channel key and must be explicitly rebound. */
  vendorKeyChanged?: boolean;
}

export interface FeatureLiveView {
  /** Same-key catalog explicitly removed the enabled model. Existing tasks keep their binding. */
  modelUnavailable?: boolean;
  source: "enabled" | "legacy";
  vendor: string;
  vendorLabel: string;
  model: string;
  modelLabel: string;
  version: string | null;
}

export interface FeatureCardView {
  feature: FeatureKey;
  label: string;
  live: FeatureLiveView | null;
  /** No enabled version and no saved draft on any connected vendor. */
  firstTime: boolean;
  slots: FeatureSlotView[];
  probeScale: string;
  probeCostNote: string;
  /** True when this feature has a previous enabled version that can be restored. Locks are not part of this flag. */
  canRollback?: boolean;
}

/** Independent FF API text-to-image only. Neither secrets nor global media flags are client fields. */
export const frameSettingsModeSchema = z.enum(["off", "test", "live"]);
export const frameCapSchema = realMediaAmountSchema.refine(value => /[1-9]/.test(value));
export const frameSettingsSaveSchema = z.object({
  expectedRevision: revision,
  mode: frameSettingsModeSchema,
  maxSingleCny: frameCapSchema.nullable(),
  confirmCost: z.boolean(),
}).strict().refine(input => input.mode === "off" || (input.maxSingleCny !== null && input.confirmCost));
export type FrameSettingsSave = z.infer<typeof frameSettingsSaveSchema>;
export interface FrameSettingsView {
  mode: FrameSettingsSave["mode"];
  maxSingleCny: string | null;
  source: "environment" | "admin";
  version: number;
  production: boolean;
  receiptReady: boolean;
}

export interface FeatureConfigView {
  frameSettings?: FrameSettingsView;
  revision: number;
  features: FeatureCardView[];
  validation: "local_only";
}

export const imageReceiptQuerySchema = z.object({
  vendor: z.enum([FF_API_WRITING_PROVIDER_KEY, FF_API_IMAGE_CHANNEL]),
  draftId: z.string().regex(/^[0-9a-f]{32}$/u),
}).strict();

/** A receipt confirms settlement only. It never supplies an image or approves a draft. */
export const imageReceiptViewSchema = z.object({
  // Match the transport's versioned UUIDs. Nil and Max are not request identities.
  requestId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu),
  model: ffApiModelIdSchema,
  status: z.enum(["processing", "succeeded", "failed", "unknown"]),
  billingStatus: z.enum(["pending", "charged", "no_charge", "unknown"]),
  chargedCny: z.string().regex(/^(0|[1-9]\d{0,9})(\.\d{1,9})?$/u).optional(),
  failureHint: z.string().min(1).max(128).optional(),
}).strict().refine((receipt) => {
  const { status, billingStatus, chargedCny, failureHint } = receipt;
  if (status === "failed") return billingStatus === "no_charge" && chargedCny === "0";
  if (failureHint !== undefined) return false;
  if (status === "succeeded") return billingStatus === "charged" && /[1-9]/u.test(chargedCny ?? "");
  return chargedCny === undefined && billingStatus === (status === "processing" ? "pending" : "unknown");
});
export type ImageReceiptView = z.infer<typeof imageReceiptViewSchema>;

export interface FeatureMutationResult {
  view: FeatureConfigView;
  probe?: { ok: boolean; outcome?: FeatureProbeOutcome; message: string };
}

export type UsageStatus = "present" | "unknown" | "pending";
export type CostStatus = "present" | "pending" | "unknown" | "estimated";

export interface UsageAmount {
  status: UsageStatus;
  amount?: number;
  unit?: string;
}

export interface UsageCost {
  status: CostStatus;
  amount?: string;
  currency?: "CNY" | "USD";
  source?: string;
  rule?: string;
}

export interface UsageRecordView {
  id: string;
  taskId: string;
  attempt: number;
  feature: FeatureKey;
  featureLabel: string;
  vendorLabel: string;
  modelLabel: string;
  configVersion: string | null;
  result: "succeeded" | "failed" | "unknown";
  startedAt: string;
  usageText: string;
  costText: string;
  projectId: string | null;
  projectLabel: string;
  episodeId: string | null;
  episodeLabel: string;
  kind: "production" | "admin_test";
  credentialRef: string | null;
  vendor: string;
  model: string;
}

export interface UsageSummaryView {
  scope: "episode_production";
  projectId: string | null;
  episodeId: string | null;
  projects: Array<{ id: string; label: string }>;
  episodes: Array<{ id: string; label: string; projectId: string }>;
  totals: Array<{ feature: FeatureKey; featureLabel: string; usageText: string; costText: string }>;
  records: UsageRecordView[];
  footnote: string;
}

export const USAGE_FOOTNOTE = "仅汇总已确认金额；部分费用待回传。未知用量按原样保留，不会显示为 0。不同单位分别汇总。管理员测试不计入本集生产汇总。";

const UNIT_LABEL: Record<string, string> = {
  token: "tokens",
  image: "张",
  character: "字符",
  request: "次",
};

/** Never renders an unknown or pending amount as zero. */
export function formatUsage(usage: UsageAmount): string {
  if (usage.status !== "present" || usage.amount === undefined || !usage.unit) return "未知";
  if (!Number.isFinite(usage.amount) || usage.amount < 0) return "未知";
  const unit = UNIT_LABEL[usage.unit] ?? usage.unit;
  return `${usage.amount.toLocaleString("zh-CN")} ${unit}`;
}

export function formatCost(cost: UsageCost): string {
  if (cost.status === "pending") return "待回传费用";
  if (cost.status === "estimated") return cost.rule ? `估算 · ${cost.rule}` : "估算";
  if (cost.status !== "present" || !cost.amount || !cost.currency) return "未知";
  if (!/^(0|[1-9]\d{0,7})(\.\d{1,8})?$/.test(cost.amount)) return "未知";
  const symbol = cost.currency === "CNY" ? "¥" : "US$";
  return `${symbol}${cost.amount}`;
}

export function sumPresentUsage(records: Array<{ feature: FeatureKey; usage: UsageAmount }>, feature: FeatureKey): string {
  const rows = records.filter((item) => item.feature === feature);
  const present = rows.filter((item) => item.usage.status === "present" && item.usage.unit && item.usage.amount !== undefined);
  if (present.length === 0) return "未知";
  const units = new Set(present.map((item) => item.usage.unit));
  if (units.size !== 1) return "未知";
  const amount = present.reduce((total, item) => total + (item.usage.amount ?? 0), 0);
  return formatUsage({ status: "present", amount, unit: present[0]!.usage.unit });
}

export function sumPresentCost(records: Array<{ feature: FeatureKey; cost: UsageCost }>, feature: FeatureKey): string {
  const rows = records.filter((item) => item.feature === feature);
  const present = rows.filter((item) => item.cost.status === "present" && item.cost.amount && item.cost.currency);
  if (present.length === 0) {
    if (rows.some((item) => item.cost.status === "pending")) return "待回传费用";
    return "未知";
  }
  const currencies = new Set(present.map((item) => item.cost.currency));
  if (currencies.size !== 1) return "未知";
  const currency = present[0]!.cost.currency!;
  const scale = 100_000_000n;
  let total = 0n;
  for (const item of present) {
    const [whole = "0", fraction = ""] = item.cost.amount!.split(".");
    total += BigInt(whole) * scale + BigInt(fraction.padEnd(8, "0"));
  }
  const whole = total / scale;
  const fraction = (total % scale).toString().padStart(8, "0").replace(/0+$/, "");
  const amount = fraction ? `${whole.toString()}.${fraction}` : whole.toString();
  return formatCost({ status: "present", amount, currency });
}

export interface FeatureChoiceInput {
  feature: FeatureKey;
  vendor: string;
  model: string;
  /** FF API requires its synced directory. Direct channels also have a static catalog. */
  writingAllowlist?: readonly string[] | null;
  /** Synced, capability-filtered image IDs for the selected credential. Never use the text allowlist here. */
  imageAllowlist?: readonly string[];
  /** Remaining writing calls. Null skips the budget gate. Zero blocks a writing test or enable. */
  writingCallsRemaining?: number | null;
}

export function featureChoiceBlock(input: FeatureChoiceInput): { ok: true } | { ok: false; code: string; message: string } {
  if (!featureKeySchema.safeParse(input.feature).success) {
    return { ok: false, code: "FEATURE_CONFIG_INVALID", message: "功能配置无效。" };
  }
  const capability = featureCapability(input.feature, input.vendor);
  if (!capability) return { ok: false, code: "FEATURE_VENDOR_UNCONNECTED", message: "该服务商尚未接入。" };
  if (!capability.connected) {
    return { ok: false, code: "FEATURE_VENDOR_UNCONNECTED", message: capability.gap ?? "该服务商尚未接入。" };
  }
  const models = input.feature === "storyboard" && isFfImageChannel(input.vendor)
    ? (input.imageAllowlist ?? []).map((id) => ({ id }))
    : input.vendor === FF_API_WRITING_PROVIDER_KEY
      ? writingModelOptions(input.vendor, FF_API_WRITING_PROVIDER_KEY, input.writingAllowlist)
      : capability.models;
  if (!models.some((item) => item.id === input.model)) {
    return { ok: false, code: "FEATURE_MODEL_NOT_APPROVED", message: "该模型不在获准列表中，已阻止这次操作。" };
  }
  // Bailian and official DeepSeek writing models are approved by this catalog. The older admin-model
  // allowlist may omit deepseek-v4-pro after a key was saved when only deepseek-flash was default.
  if (input.feature === "writing" && input.vendor === "openai" && input.writingAllowlist && !input.writingAllowlist.includes(input.model)) {
    return { ok: false, code: "FEATURE_MODEL_NOT_APPROVED", message: "该模型不在当前写作白名单中，已阻止这次操作。" };
  }
  if (input.feature === "writing" && input.writingCallsRemaining !== null && input.writingCallsRemaining !== undefined && input.writingCallsRemaining < 1) {
    return { ok: false, code: "FEATURE_BUDGET_BLOCKED", message: "今日写作调用次数已用完，已阻止测试和启用。" };
  }
  return { ok: true };
}

/** Explicit enable of Bailian voice is not a fallback. Missing or MiniMax stays on MiniMax. */
export function officialVoiceRoute(enabled: "minimax" | "bailian" | null | undefined): "minimax" | "bailian" {
  return enabled === "bailian" ? "bailian" : "minimax";
}

export function storyboardProviderForVendor(vendor: string): "openai-media" | "dashscope-media" | null {
  if (vendor === "openai") return "openai-media";
  if (vendor === "bailian") return "dashscope-media";
  return null;
}

export function writingProviderForVendor(vendor: string): "openai" | "deepseek" | "anthropic" | "bailian" | typeof FF_API_WRITING_PROVIDER_KEY | null {
  if (vendor === FF_API_WRITING_PROVIDER_KEY) return FF_API_WRITING_PROVIDER_KEY;
  if (vendor === "openai" || vendor === "deepseek" || vendor === "anthropic" || vendor === "bailian") return vendor;
  return null;
}

/** New feature-config writing tasks for FF API, Bailian and DeepSeek. OpenAI and Claude keep their existing adapters. */
export function featureWritingAdapter(vendor: string): FeatureWritingSdkAdapter | typeof FF_API_WRITING_ADAPTER | null {
  if (vendor === FF_API_WRITING_PROVIDER_KEY) return FF_API_WRITING_ADAPTER;
  return featureWritingSdkAdapter(vendor);
}

export function featureWritingSdkAdapter(vendor: string): FeatureWritingSdkAdapter | null {
  if (vendor === "bailian") return BAILIAN_AI_SDK_ADAPTER;
  if (vendor === "deepseek") return DEEPSEEK_AI_SDK_ADAPTER;
  return null;
}

export interface UsageListFilter {
  feature?: string | null;
  vendor?: string | null;
  model?: string | null;
}

/** Narrows a call-record list. Empty and "all" leave that dimension unfiltered. */
export function usageRecordMatches(
  record: { feature: string; vendor: string; model: string; vendorLabel?: string; modelLabel?: string },
  filter: UsageListFilter,
): boolean {
  if (filter.feature && filter.feature !== "all" && record.feature !== filter.feature) return false;
  if (filter.vendor && filter.vendor !== "all" && record.vendor !== filter.vendor && record.vendorLabel !== filter.vendor) return false;
  if (filter.model && filter.model !== "all" && record.model !== filter.model && record.modelLabel !== filter.model) return false;
  return true;
}
