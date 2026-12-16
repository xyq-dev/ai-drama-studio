import {
  MEDIA_KEY_SLOT_HINTS,
  MEDIA_KEY_SLOT_LABELS,
  MEDIA_KEY_SLOTS,
  isBailianPlanKey,
  type AdminBailianSpeechUpdate,
  type AdminMediaKeySlotView,
  type AdminMediaKeyUpdate,
  type AdminMediaKeysView,
  type MediaKeyServiceState,
  type MediaKeySlot,
} from "@ai-drama/contracts";
import {
  MediaKeyVault,
  applyManagedMediaKeys,
  createRealMediaReceiptCipher,
  mediaKeyPresent,
  mediaKeyVaultPath,
  safeBailianMediaWorkspace,
  type ManagedMediaKeys,
  type ManagedMediaKeyDocument,
  type RealMediaEnvironment,
  type ServerRealMediaRuntime,
} from "@ai-drama/providers";
import type { AdminBootstrap } from "./admin-bootstrap";
import { AdminHttpError } from "./admin-auth";

const NOTICES = [
  "填写密钥不等于自动发起付费生成；正式出图、配音、成片仍须先报价并经用户确认。",
  "单价仍可空即「尚未计价」；填写密钥不会锁定或承诺售价，也不会接入支付或开启公开自助注册。",
  "不得把写作 OPENAI_API_KEY、ELEVENLABS_TTS_API_KEY、百炼 TTS 或其他非对应密钥当成上述槽位的替补。",
  "保存只做本地格式校验，不会调用真实供应商，也不会产生费用。",
  "「密钥已保存」不等于「服务可用」。请先配置单价后再启用对应能力。",
];

const POSITIVE_AMOUNT = /^(0|[1-9]\d{0,7})(\.\d{1,8})?$/;
function priced(env: RealMediaEnvironment, value: string | undefined): boolean {
  return Boolean(env.REAL_MEDIA_PRICE_VERSION && value && POSITIVE_AMOUNT.test(value) && Number(value) > 0);
}

function bailianKey(value: string | undefined) {
  return value && /^\S{8,512}$/u.test(value) && !isBailianPlanKey(value) ? value : null;
}

/** Local-only price readiness from process/env snapshots. Never calls vendors. */
export function mediaKeyPriceConfigured(slot: MediaKeySlot, env: RealMediaEnvironment): boolean {
  if (slot === "OPENAI_MEDIA_API_KEY") return priced(env, env.OPENAI_MEDIA_PRICE_IMAGE);
  if (slot === "DASHSCOPE_MEDIA_API_KEY") {
    return priced(env, env.DASHSCOPE_MEDIA_PRICE_IMAGE) || priced(env, env.DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND);
  }
  return priced(env, env.MINIMAX_TTS_PRICE_CHARACTER);
}

/**
 * Local enablement gate matching ServerRealMediaRuntime (REAL_MEDIA_ENABLED + receipt cipher).
 * Never calls vendors; used so 「服务可用」 does not appear when generation cannot start.
 */
export function mediaKeyRuntimeReady(env: RealMediaEnvironment, runtime?: ServerRealMediaRuntime | null): boolean {
  if (runtime) return runtime.enabled;
  return env.REAL_MEDIA_ENABLED === "true" && Boolean(createRealMediaReceiptCipher(env));
}

export function mediaKeyServiceState(input: {
  keyConfigured: boolean;
  priceConfigured: boolean;
  /** Local runtime enablement (flag + receipt cipher). Defaults true for unit fixtures that only test key/price. */
  runtimeReady?: boolean;
  /** Optional overlay: a one-off generation failed while the service remains available. */
  singleFailure?: boolean;
}): MediaKeyServiceState {
  if (!input.keyConfigured) return "unconfigured";
  if (!input.priceConfigured || input.runtimeReady === false) return "saved_not_ready";
  if (input.singleFailure) return "single_failure";
  return "ready";
}

export interface AdminMediaKeysBackend {
  view(): Promise<AdminMediaKeysView>;
  updateSlot(body: AdminMediaKeyUpdate): Promise<AdminMediaKeysView>;
  updateBailianSpeech(body: AdminBailianSpeechUpdate): Promise<AdminMediaKeysView>;
  bailianCredential?(kind: "storyboard" | "voice" | "video"): Promise<{ revision: number; apiKey: string | null; workspaceId: string | null }>;
}

/**
 * Media-key console service. Reuses MODEL_ADMIN_MASTER_KEY and a sibling private file next to models.enc.
 * After each save, hot-reloads the in-process ServerRealMediaRuntime so probes and generation see the new keys
 * without pretending a deploy happened.
 */
export class AdminMediaKeysService implements AdminMediaKeysBackend {
  private constructor(
    private readonly vault: MediaKeyVault,
    private readonly processMediaEnv: RealMediaEnvironment,
    private readonly apply: (managed: ManagedMediaKeys) => void,
    private appliedRevision: number,
    private readonly runtime: ServerRealMediaRuntime | null,
  ) {}

  static async open(
    bootstrap: AdminBootstrap,
    processMediaEnv: RealMediaEnvironment,
    runtime: ServerRealMediaRuntime | null,
  ): Promise<AdminMediaKeysService> {
    const vault = await MediaKeyVault.open({
      path: mediaKeyVaultPath(bootstrap.path),
      masterKey: bootstrap.masterKey,
    });
    const doc = await vault.read();
    const apply = (managed: ManagedMediaKeys) => {
      const effective = applyManagedMediaKeys(processMediaEnv, managed);
      runtime?.reloadMediaApiKeys(effective);
    };
    apply(doc.saved);
    return new AdminMediaKeysService(vault, processMediaEnv, apply, doc.saved.revision, runtime);
  }

  /** Server-only; never returned by the controller. */
  async runtimeSettings(): Promise<ManagedMediaKeys> {
    return structuredClone((await this.vault.read()).saved);
  }

  /** Server only. No implicit reuse of writing credentials or cross-binding of media and speech. */
  async bailianCredential(kind: "storyboard" | "voice" | "video") {
    const saved = (await this.vault.read()).saved;
    const env = applyManagedMediaKeys(this.processMediaEnv, saved);
    const voice = kind === "voice";
    const raw = voice ? env.DASHSCOPE_TTS_WORKSPACE_ID : env.DASHSCOPE_IMAGE_WORKSPACE_ID;
    const workspaceId = safeBailianMediaWorkspace(env, raw);
    return {
      revision: saved.revision,
      apiKey: saved.revision !== this.appliedRevision || (raw !== undefined && !workspaceId) ? null
        : bailianKey(voice ? env.DASHSCOPE_TTS_API_KEY : env.DASHSCOPE_MEDIA_API_KEY),
      workspaceId,
    };
  }

  async view(): Promise<AdminMediaKeysView> {
    const doc = await this.vault.read();
    return this.toView(doc.saved);
  }

  /**
   * Put an enabled feature secret into its own media slot.
   * Historical Bailian bindings can only fill a missing unmanaged slot.
   */
  async classifyFeatureKey(slot: MediaKeySlot, apiKey: string): Promise<"apply" | "unchanged" | "conflict"> {
    return this.classify((await this.vault.read()).saved, slot, apiKey);
  }

  private classify(saved: ManagedMediaKeys, slot: MediaKeySlot, apiKey: string) {
    const entry = saved.slots[slot];
    if (slot === "DASHSCOPE_MEDIA_API_KEY") {
      if (!bailianKey(apiKey)) return "conflict";
      const active = entry.managed ? entry.apiKey : this.processMediaEnv.DASHSCOPE_MEDIA_API_KEY;
      if (entry.managed || active) return active === apiKey ? "unchanged" : "conflict";
    }
    if (entry.managed && entry.apiKey && entry.apiKey !== apiKey) return "conflict";
    if (entry.managed && entry.apiKey === apiKey) return "unchanged";
    return "apply";
  }

  async publishFromFeature(slot: MediaKeySlot, apiKey: string): Promise<"applied" | "unchanged" | "conflict"> {
    const current = await this.vault.read();
    if (current.saved.revision < this.appliedRevision) return "conflict";
    const plan = this.classify(current.saved, slot, apiKey);
    if (plan === "conflict") return "conflict";
    if (plan === "unchanged") {
      this.apply(current.saved);
      this.appliedRevision = current.saved.revision;
      return "unchanged";
    }
    const doc = await this.vault.updateSlot({
      expectedRevision: current.saved.revision,
      slot,
      secretAction: "replace",
      apiKey,
    }, this.processMediaEnv);
    this.apply(doc.saved);
    this.appliedRevision = doc.saved.revision;
    return "applied";
  }

  async updateSlot(body: AdminMediaKeyUpdate): Promise<AdminMediaKeysView> {
    return this.commit(() => this.vault.updateSlot(body, this.processMediaEnv));
  }

  async updateBailianSpeech(body: AdminBailianSpeechUpdate): Promise<AdminMediaKeysView> {
    return this.commit(() => this.vault.updateBailianSpeech(body, this.processMediaEnv));
  }

  private async commit(save: () => Promise<ManagedMediaKeyDocument>): Promise<AdminMediaKeysView> {
    try {
      const doc = await save();
      // Hot reload into this API process immediately. Worker re-reads the same file before submit.
      this.apply(doc.saved);
      this.appliedRevision = doc.saved.revision;
      return this.toView(doc.saved);
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && "code" in error) {
        const status = Number((error as { status: unknown }).status);
        const code = String((error as { code: unknown }).code);
        if (status === 409 && code === "ADMIN_CONFIG_CONFLICT") throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
        if (status === 409 && code === "ADMIN_CONFIG_BUSY") throw new AdminHttpError(409, "ADMIN_CONFIG_BUSY");
        if (status === 400) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
        if (status === 503) throw new AdminHttpError(503, "ADMIN_CONFIG_STORAGE_UNAVAILABLE");
      }
      throw new AdminHttpError(503, "ADMIN_CONFIG_STORAGE_UNAVAILABLE");
    }
  }

  private toView(saved: ManagedMediaKeys): AdminMediaKeysView {
    const anyManaged = Boolean(saved.bailianSpeech) || MEDIA_KEY_SLOTS.some((slot) => saved.slots[slot].managed);
    const pendingRestart = saved.revision !== this.appliedRevision;
    const env = applyManagedMediaKeys(this.processMediaEnv, saved);
    return {
      savedRevision: saved.revision,
      pendingRestart,
      source: anyManaged ? "managed" : "environment",
      slots: MEDIA_KEY_SLOTS.map((slot) => this.slotView(slot, saved, pendingRestart)),
      bailian: {
        imagePriceConfigured: priced(env, env.DASHSCOPE_MEDIA_PRICE_IMAGE),
        videoPriceConfigured: priced(env, env.DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND),
        speechPriceConfigured: priced(env, env.DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER),
        runtimeReady: !pendingRestart && mediaKeyRuntimeReady(env, this.runtime),
        speechKeyConfigured: !pendingRestart && Boolean(bailianKey(env.DASHSCOPE_TTS_API_KEY)),
        speechSelected: env.REAL_MEDIA_VOICE_PROVIDER === "dashscope-media",
        speechWorkspaceId: safeBailianMediaWorkspace(env, env.DASHSCOPE_TTS_WORKSPACE_ID),
        imageWorkspaceId: safeBailianMediaWorkspace(env, env.DASHSCOPE_IMAGE_WORKSPACE_ID),
      },
      validation: "local_only",
      notices: [...NOTICES],
    };
  }

  private slotView(slot: MediaKeySlot, saved: ManagedMediaKeys, pendingRestart: boolean): AdminMediaKeySlotView {
    const entry = saved.slots[slot];
    const configured = mediaKeyPresent(saved, slot, this.processMediaEnv);
    let source: AdminMediaKeySlotView["source"] = "none";
    if (entry.managed) source = entry.apiKey !== null ? "managed" : "none";
    else if (configured) source = "environment";
    let status: AdminMediaKeySlotView["status"] = configured ? "saved" : "empty";
    // A managed key that this process has not loaded yet must not pretend the provider is connected.
    if (entry.managed && entry.apiKey !== null && pendingRestart) status = "pending_restart";
    const keyConfigured = configured && status !== "pending_restart";
    const priceConfigured = mediaKeyPriceConfigured(slot, this.processMediaEnv);
    const runtimeReady = mediaKeyRuntimeReady(this.processMediaEnv, this.runtime);
    return {
      slot,
      label: MEDIA_KEY_SLOT_LABELS[slot],
      hint: MEDIA_KEY_SLOT_HINTS[slot],
      keyConfigured,
      status,
      managed: entry.managed,
      source,
      priceConfigured,
      serviceState: mediaKeyServiceState({ keyConfigured, priceConfigured, runtimeReady }),
    };
  }
}
