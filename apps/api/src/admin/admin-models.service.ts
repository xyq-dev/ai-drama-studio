import type { WritingQuota } from "./writing-quota";
import {
  WRITING_MODEL_CHANNELS, writingModelOptions, adminVendorSaveSchema, isActiveModelChannel,
  type AdminVendorKey, type AdminVendorSave, type AdminVendorCheck, type AdminVendorCheckResult, type AdminVendorView,
  TITLE_WRITING_DEFAULT_MODELS, deepseekKeyProblem,
  type AdminLimitsUpdate, type AdminModelsView, type AdminProviderUpdate, type AdminSettingsView, type TitleWritingProviderKey,
} from "@ai-drama/contracts";
import {
  ANTHROPIC_MESSAGES_URL, DEEPSEEK_CHAT_COMPLETIONS_URL, OPENAI_RESPONSES_URL, titleWritingProviderConfigs,
} from "@ai-drama/providers";
import { studioWritingProviders } from "../studio/writing-channels";
import type { ApiEnv } from "../config/env";
import type { AdminBootstrap } from "./admin-bootstrap";
import type { AdminModelsBackend } from "./admin-models.controller";
import { AdminHttpError } from "./admin-auth";
import { checkDeepSeekCatalog } from "./admin-vendor-probe";
import { ModelConfigVault, vendorRecord, type VendorRecord, type ManagedModelSettings } from "./model-config-vault";

// The encrypted file keeps its existing shape, but no disabled credential is seeded or exposed to runtime.
function inactiveProviders() {
  return {
    openai: { apiKey: null, models: [], baseUrl: OPENAI_RESPONSES_URL },
    anthropic: { apiKey: null, models: [], baseUrl: ANTHROPIC_MESSAGES_URL },
  };
}

export function initialModelSettings(env: ApiEnv): ManagedModelSettings {
  return {
    revision: 0, defaultProvider: null,
    maxCallsPerDay: env.TITLE_WRITING_MAX_CALLS_PER_DAY,
    maxActiveRuns: env.TITLE_WRITING_MAX_ACTIVE_RUNS,
    providers: {
      ...inactiveProviders(),
      deepseek: { apiKey: null, models: [], baseUrl: DEEPSEEK_CHAT_COMPLETIONS_URL },
    },
  };
}

function activeDefault(settings: ManagedModelSettings) {
  return isActiveModelChannel(settings.defaultProvider) ? settings.defaultProvider : null;
}

// A null default permits selection of the first ready provider. A retired default must
// never turn a standby key into a paid route. Explicit binding still reads vendorRecord.
function runtimeDeepSeek(settings: ManagedModelSettings) {
  const provider = settings.providers.deepseek;
  return settings.defaultProvider !== null && !isActiveModelChannel(settings.defaultProvider)
    ? { ...provider, apiKey: null, models: [] }
    : provider;
}

/** Explicit projection: managed clear never falls back to a stale environment secret. */
export function managedProviderConfigs(settings: ManagedModelSettings) {
  const provider = runtimeDeepSeek(settings);
  return studioWritingProviders(titleWritingProviderConfigs({
    DEEPSEEK_API_KEY: provider.apiKey ?? undefined,
    TITLE_WRITING_DEEPSEEK_MODELS: provider.models.join(","),
  }));
}

function settingsView(settings: ManagedModelSettings): AdminSettingsView {
  const provider = runtimeDeepSeek(settings);
  const config = managedProviderConfigs(settings).deepseek;
  return {
    defaultProvider: activeDefault(settings),
    maxCallsPerDay: settings.maxCallsPerDay,
    maxActiveRuns: settings.maxActiveRuns,
    providers: [{
      providerKey: "deepseek", label: "DeepSeek", models: [...provider.models], baseUrl: provider.baseUrl,
      keyConfigured: provider.apiKey !== null, ready: config.ok, missing: [...config.missing],
    }],
  };
}

function requireDirectChannel(vendor: string): asserts vendor is "deepseek" {
  if (vendor !== "deepseek") throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
}

function validateKey(body: AdminProviderUpdate | AdminVendorSave): void {
  if (body.secretAction === "replace" && (body.apiKey === undefined || deepseekKeyProblem(body.apiKey) !== null)) {
    throw new AdminHttpError(400, "ADMIN_CONFIG_DEEPSEEK_KEY_FORMAT");
  }
  if (body.workspaceAction && body.workspaceAction !== "keep") throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
}

export class AdminModelsService implements AdminModelsBackend {
  writingQuota?: WritingQuota;
  private readonly catalogChecks = new Map<string, Promise<AdminVendorCheckResult>>();
  private constructor(
    private readonly vault: ModelConfigVault,
    private readonly effective: ManagedModelSettings,
    private readonly deferred: boolean,
    private readonly state: AdminModelsView["titleWriting"],
    private readonly fetchImpl: typeof fetch,
    private readonly storage: (() => Promise<NonNullable<AdminModelsView["storage"]>>) | null = null,
  ) {}

  static async open(env: ApiEnv, bootstrap: AdminBootstrap, isIdle: () => Promise<boolean>,
    titleWritingState: Pick<AdminModelsView["titleWriting"], "enabled" | "productionBlocked" | "siteOperator"> = {
      enabled: env.NODE_ENV !== "production" && env.TITLE_WRITING_ENABLED,
      productionBlocked: env.NODE_ENV === "production",
    },
    /** Reads whether the database can store title runs, Claude runs and online candidates. Never writes. */
    storage: (() => Promise<NonNullable<AdminModelsView["storage"]>>) | null = null,
    fetchImpl: typeof fetch = globalThis.fetch): Promise<AdminModelsService> {
    const vault = await ModelConfigVault.open({ path: bootstrap.path, masterKey: bootstrap.masterKey, initial: initialModelSettings(env) });
    // This runs before the API accepts requests or starts recovery. No live hot swap.
    const result = await vault.activateIfIdle(isIdle);
    return new AdminModelsService(vault, result.active, result.deferred, {
      // The runtime passes the same computed authorization used by the service and recovery engine.
      ...titleWritingState,
      operatorConfigured: Boolean(env.TITLE_WRITING_OPERATOR_TOKEN),
    }, fetchImpl, storage);
  }

  /** Server-only startup copy; never returned by the controller. */
  runtimeSettings(): ManagedModelSettings {
    return {
      ...this.effective,
      defaultProvider: activeDefault(this.effective),
      providers: { ...inactiveProviders(), deepseek: structuredClone(runtimeDeepSeek(this.effective)) },
    };
  }

  private vendorView(record: VendorRecord): AdminVendorView {
    return {
      vendor: "deepseek", channel: record.channel, model: record.model, revision: record.revision,
      models: writingModelOptions("deepseek", record.channel, null),
      keyConfigured: record.apiKey !== null,
    };
  }

  async vendors(): Promise<AdminVendorView[]> {
    return [await this.vendor("deepseek")];
  }

  async vendor(vendor: AdminVendorKey): Promise<AdminVendorView> {
    requireDirectChannel(vendor);
    return this.vendorView(vendorRecord(await this.vault.read(), vendor));
  }

  /** Only used for explicit binding of a new feature draft. Running jobs read their own locked credential. */
  async vendorSecret(vendor: AdminVendorKey): Promise<string | null> {
    if (vendor !== "deepseek") return null;
    return vendorRecord(await this.vault.read(), vendor).apiKey;
  }

  async saveVendor(vendor: AdminVendorKey, input: AdminVendorSave): Promise<AdminVendorView> {
    requireDirectChannel(vendor);
    if (!adminVendorSaveSchema.safeParse(input).success || input.channel !== WRITING_MODEL_CHANNELS[vendor].id) {
      throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
    }
    validateKey(input);
    const current = await this.vendor(vendor);
    if (input.model !== null && !current.models.some(({ id }) => id === input.model) && input.model !== current.model) {
      throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
    }
    return this.vendorView(await this.vault.saveVendor(vendor, input));
  }

  async checkVendor(vendor: AdminVendorKey, input: AdminVendorCheck): Promise<AdminVendorCheckResult> {
    requireDirectChannel(vendor);
    const record = vendorRecord(await this.vault.read(), vendor);
    if (record.revision !== input.expectedRevision || record.model !== input.model || record.channel !== input.channel) {
      throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
    }
    if (!record.apiKey || !this.vendorView(record).models.some(({ id }) => id === input.model)) {
      throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
    }
    const flight = `${vendor}:${record.revision}`;
    const existing = this.catalogChecks.get(flight);
    if (existing) return existing;
    const check = checkDeepSeekCatalog(input.model, record.apiKey, this.fetchImpl)
      .then(async (evidence) => {
        if ((await this.vendor(vendor)).revision !== record.revision) throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
        return { ...evidence, vendor, channel: record.channel, model: input.model, revision: record.revision };
      }).finally(() => this.catalogChecks.delete(flight));
    this.catalogChecks.set(flight, check);
    return check;
  }

  /** Whether saved settings wait for the restart. Reads only the revision numbers; never a secret. */
  async pendingRestart(): Promise<boolean> {
    return (await this.vault.read()).saved.revision !== this.effective.revision;
  }

  async view(): Promise<AdminModelsView> {
    const doc = await this.vault.read();
    const retired = await this.vault.retiredNote();
    const quota = await this.writingQuota?.override();
    const limits = quota && {
      maxCallsPerDay: quota.maxCallsPerDay, maxActiveRuns: quota.maxActiveRuns, writingQuotaMode: quota.mode,
    };
    return {
      savedRevision: doc.saved.revision, activeRevision: this.effective.revision,
      pendingRestart: doc.saved.revision !== this.effective.revision, activationDeferred: this.deferred,
      source: doc.saved.revision === 0 ? "environment" : "managed",
      saved: { ...settingsView(doc.saved), ...limits }, active: { ...settingsView(this.effective), ...limits },
      titleWriting: { ...this.state },
      audit: doc.audit, validation: "local_only", storage: await this.readStorage(),
      ...(retired ? { retired: { providers: retired.providers as NonNullable<AdminModelsView["retired"]>["providers"],
        retiredDefault: retired.retiredDefault as NonNullable<AdminModelsView["retired"]>["retiredDefault"], backupKept: retired.backupKept } } : {}),
    };
  }

  private async readStorage(): Promise<AdminModelsView["storage"]> {
    if (!this.storage) return null;
    try {
      return await this.storage();
    } catch {
      return null;
    }
  }

  async updateProvider(providerKey: TitleWritingProviderKey, body: AdminProviderUpdate): Promise<AdminModelsView> {
    requireDirectChannel(providerKey);
    validateKey(body);
    const defaults = TITLE_WRITING_DEFAULT_MODELS[providerKey];
    // Only when a key is entered: saving an empty list with the key kept is how the list is emptied (not ready).
    const update = body.secretAction === "replace" && body.models.length === 0 && defaults.length > 0
      ? { ...body, models: [...defaults] } : body;
    // Saving a vendor key must not switch the current writing provider. 功能配置 → 编剧 is the enablement path.
    await this.vault.updateProvider(providerKey, update);
    return this.view();
  }

  async updateLimits(body: AdminLimitsUpdate): Promise<AdminModelsView> {
    if (body.defaultProvider !== null) requireDirectChannel(body.defaultProvider);
    // A staged legacy limits request cannot silently override the hot workspace rule.
    if (await this.writingQuota?.override()) throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
    await this.vault.updateLimits(body);
    return this.view();
  }
}
