import { z } from "zod";
import { isBailianWorkspaceId } from "./writing-model-catalog";
import { TITLE_WRITING_PROVIDER_KEYS, type TitleWritingProviderKey, type TitleWritingStoredProviderKey } from "./title-writing";

/** Only the active providers can be edited or made the default. Retired providers have no console entry. */
export const adminProviderKeySchema = z.enum(TITLE_WRITING_PROVIDER_KEYS);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const credentialFields = z.object({
  secretAction: z.enum(["keep", "replace", "clear"]),
  apiKey: z.string().min(8).max(256).regex(/^\S+$/u).optional(),
  /**
   * Claude workspace header or Bailian Beijing workspace for permission queries. Replacing or clearing the key drops
   * its workspace unless a new ID is supplied. The service and vault validate the format for the selected vendor.
   */
  workspaceAction: z.enum(["keep", "replace", "clear"]).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
});
type CredentialUpdate = z.infer<typeof credentialFields>;
function validateCredential(value: CredentialUpdate, ctx: z.RefinementCtx) {
  if ((value.secretAction === "replace") !== (value.apiKey !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["apiKey"], message: "Secret action and value do not match" });
  }
  if ((value.workspaceAction === "replace") !== (value.workspaceId !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["workspaceId"], message: "Workspace action and value do not match" });
  }
  if (value.secretAction !== "keep" && value.workspaceAction === "keep") {
    ctx.addIssue({ code: "custom", path: ["workspaceAction"], message: "A new key does not keep the previous workspace" });
  }
}
const modelId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
export const adminProviderUpdateSchema = credentialFields.extend({
  expectedRevision: revision,
  models: z.array(modelId).max(10),
  baseUrl: z.string().max(512).optional(),
}).strict().superRefine(validateCredential);

export const adminVendorKeySchema = z.enum(["deepseek", "openai", "bailian", "anthropic"]);
export type AdminVendorKey = z.infer<typeof adminVendorKeySchema>;
const channelId = z.string().min(1).max(64);
export const adminVendorSaveSchema = credentialFields.extend({
  expectedRevision: revision, channel: channelId, model: modelId.nullable(),
}).strict().superRefine(validateCredential);
export const adminVendorCheckSchema = z.object({
  expectedRevision: revision, channel: channelId, model: modelId,
}).strict();
/** The client cannot supply a model, URL, or credential to a media permission check. */
export const BAILIAN_MEDIA_MODELS = {
  storyboard: "qwen-image-3.0", video: "wan2.6-i2v-flash", voice: "qwen3-tts-flash",
} as const;
export const bailianMediaPermissionSchema = z.object({
  expectedRevision: revision,
  kind: z.enum(["storyboard", "video", "voice"]),
  workspaceId: z.string().refine((id) => isBailianWorkspaceId(id) && !id.startsWith("sk-")),
}).strict();
export type BailianMediaPermission = z.infer<typeof bailianMediaPermissionSchema>;
export type BailianPermissionReceipt = Pick<AdminVendorCheckResult, "revision" | "model" | "status">;

export type AdminVendorSave = z.infer<typeof adminVendorSaveSchema>;
export type AdminVendorCheck = z.infer<typeof adminVendorCheckSchema>;
export interface AdminVendorView {
  vendor: AdminVendorKey;
  channel: string;
  model: string | null;
  models: readonly { id: string; label: string }[];
  revision: number;
  keyConfigured: boolean;
  workspaceId?: string | null;
}
export interface AdminVendorCheckResult {
  vendor: AdminVendorKey;
  revision: number;
  channel: string;
  model: string;
  status: "listed" | "unavailable" | "failed" | "unknown";
  message: string;
}

/** What a provider update does to the saved workspace id: "keep" leaves it, null clears it, a string replaces it. */
export function workspaceUpdateOf(body: CredentialUpdate): "keep" | null | string {
  if (body.workspaceAction === "replace") return body.workspaceId!;
  if (body.workspaceAction === "clear") return null;
  if (body.workspaceAction === "keep") return "keep";
  return body.secretAction === "keep" ? "keep" : null;
}
export const adminLimitsUpdateSchema = z.object({
  expectedRevision: revision,
  defaultProvider: adminProviderKeySchema.nullable(),
  maxCallsPerDay: z.number().int().min(1).max(500),
  maxActiveRuns: z.number().int().min(1).max(10),
}).strict();
export type AdminProviderUpdate = z.infer<typeof adminProviderUpdateSchema>;
export type AdminLimitsUpdate = z.infer<typeof adminLimitsUpdateSchema>;

export interface AdminSessionView {
  authenticated: true;
  csrfToken: string;
  expiresAt: string;
}
export interface AdminProviderView {
  providerKey: TitleWritingProviderKey;
  label: string;
  models: string[];
  baseUrl: string;
  keyConfigured: boolean;
  /** Claude only: the configured workspace id (an identifier, not a secret), or null when requests send none. */
  workspaceId?: string | null;
  ready: boolean;
  missing: string[];
}
export interface AdminSettingsView {
  writingQuotaMode?: "fixed" | "unlimited";
  defaultProvider: TitleWritingProviderKey | null;
  maxCallsPerDay: number;
  maxActiveRuns: number;
  providers: AdminProviderView[];
}
export interface AdminAuditView {
  at: string;
  /** format_upgraded: the stored configuration was converted to the two-provider format; the original was kept. */
  action: "provider_updated" | "limits_updated" | "activated" | "format_upgraded";
  /** Entries written before the retirement may name a retired provider; they are history and stay as recorded. */
  providerKey?: TitleWritingStoredProviderKey;
  revision: number;
}
/** Secret values, prefixes and fingerprints must never be added to this public view. */
export interface AdminModelsView {
  savedRevision: number;
  activeRevision: number;
  pendingRestart: boolean;
  activationDeferred: boolean;
  source: "environment" | "managed";
  /**
   * operatorConfigured: TITLE_WRITING_OPERATOR_TOKEN is set (needed only without the site login). siteOperator: the site
   * login is on, so the signed-in administrator may start paid calls without any token.
   */
  titleWriting: { enabled: boolean; productionBlocked: boolean; operatorConfigured: boolean; siteOperator?: boolean };
  /**
   * Whether the database can store what the features need, read when the view is built: the title writing tables, Claude
   * runs (20261016000100_writing_provider_anthropic), online candidates (20261016000200_writing_candidate) and DeepSeek
   * candidates (20261017000100_writing_candidate_deepseek; DeepSeek title runs need no migration). Null when it could not
   * be read. deepseek is absent in views of an API that predates it.
   */
  storage?: { titleWriting: boolean; claude: boolean; candidates: boolean; deepseek?: boolean } | null;
  saved: AdminSettingsView;
  active: AdminSettingsView;
  audit: AdminAuditView[];
  validation: "local_only";
  /**
   * Present after a configuration of the retired three-provider format was read: what the conversion left out. Names
   * only; no secret, prefix or fingerprint. retiredDefault is the retired provider that was the default (the default
   * is now unset and must be chosen again).
   */
  retired?: { providers: TitleWritingStoredProviderKey[]; retiredDefault: TitleWritingStoredProviderKey | null; backupKept: boolean };
}

/**
 * What stands between the administrator and writing with Claude, in the order it has to be resolved. Each state is
 * distinct: a saved key is not an applied key, an applied key is not a migrated database, and none of them is a
 * verified model call.
 */
export type ClaudeSetupState =
  | "key_missing"
  | "pending_restart"
  | "activation_deferred"
  | "incomplete"
  | "feature_off"
  | "operator_missing"
  | "storage_unknown"
  | "migration_missing"
  | "ready";

export function claudeSetupState(view: AdminModelsView): { state: ClaudeSetupState; migrations: string[] } {
  return providerSetupState(view, "anthropic");
}

/** The same states for any active provider. Only the migrations a provider's runs and candidates need are named. */
export function providerSetupState(view: AdminModelsView, providerKey: TitleWritingProviderKey): { state: ClaudeSetupState; migrations: string[] } {
  const saved = view.saved.providers.find((provider) => provider.providerKey === providerKey);
  const active = view.active.providers.find((provider) => provider.providerKey === providerKey);
  const none = { migrations: [] as string[] };
  if (!saved?.keyConfigured) return { state: "key_missing", ...none };
  if (!active?.ready) {
    if (view.activationDeferred) return { state: "activation_deferred", ...none };
    if (view.pendingRestart) return { state: "pending_restart", ...none };
    return { state: "incomplete", ...none };
  }
  // A saved change (a replaced key, other models) is not in use until the restart applies it: never "ready" meanwhile.
  if (view.activationDeferred) return { state: "activation_deferred", ...none };
  if (view.pendingRestart) return { state: "pending_restart", ...none };
  if (!view.titleWriting.enabled) return { state: "feature_off", ...none };
  if (!view.titleWriting.siteOperator && !view.titleWriting.operatorConfigured) return { state: "operator_missing", ...none };
  if (!view.storage) return { state: "storage_unknown", ...none };
  const migrations = [
    ...(providerKey !== "anthropic" || view.storage.claude ? [] : ["20261016000100_writing_provider_anthropic"]),
    ...(view.storage.candidates ? [] : ["20261016000200_writing_candidate"]),
    ...(providerKey !== "deepseek" || view.storage.deepseek === true ? [] : ["20261017000100_writing_candidate_deepseek"]),
  ];
  if (!view.storage.titleWriting || migrations.length > 0) return { state: "migration_missing", migrations };
  return { state: "ready", migrations };
}

/** A credential available to a voice draft. This operation never changes the active media configuration. */
export const minimaxChannelSaveSchema = z.object({
  expectedRevision: revision,
  apiKey: z.string().min(8).max(512).regex(/^[!-~]+$/),
}).strict();

export interface MinimaxChannelView {
  revision: number;
  keyConfigured: boolean;
}
