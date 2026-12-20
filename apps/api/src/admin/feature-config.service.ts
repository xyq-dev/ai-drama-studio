import { ffImageProbeBlockReason, frameSettingsView, type FrameAccess } from "../studio/frame-provider";
import { FfApiConnectionService } from "./ff-api-connection";
import { readImageReceipt } from "./ff-image-receipt";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  CREATOR_SKILL_RELEASES,
  creatorSkillIdSchema,
  type CreatorSkillId,
  type SkillRunView,
  isActiveModelChannel, isActiveFeatureChannel, isFfImageChannel,
  type FfImageChannel,
  type ImageReceiptView,
  FEATURE_CAPABILITIES,
  FEATURE_KEYS,
  FEATURE_LABELS,
  FEATURE_PROBE_COST_NOTE,
  FEATURE_PROBE_SCALE,
  FEATURE_VENDOR_LABELS,
  deepseekKeyProblem,
  featureChoiceBlock,
  featureModelLabel,
  formatCost,
  formatUsage,
  sumPresentCost,
  sumPresentUsage,
  usageRecordMatches,
  USAGE_FOOTNOTE,
  frameSettingsSaveSchema,
  type FrameSettingsSave,
  type FeatureCardView,
  type FeatureConfigView,
  type FeatureDraftSave,
  type FeatureEnableRequest,
  type FeatureProbeOutcome,
  type FeatureRollbackRequest,
  type FeatureKey,
  type FeatureLiveView,
  type FeatureModelOption,
  type FeatureMutationResult,
  type FeatureSlotView,
  type FeatureTestRequest,
  type FeatureVendor,
  type UsageAmount,
  type UsageCost,
  type UsageRecordView,
  type UsageSummaryView,
} from "@ai-drama/contracts";
import {
  FeatureConfigVault,
  type FeatureSlotRecord,
  type FrameSettingsRecord,
  type FeatureVaultDocument,
} from "./feature-config-vault";
import {
  FeatureUsageStore,
  normalizeCost,
  normalizeUsage,
  type StoredLock,
  type StoredUsage,
} from "./feature-usage-store";

export interface FeatureServerBinding {
  modelUnavailable?: boolean;
  source: "enabled" | "legacy";
  feature: FeatureKey;
  vendor: string;
  model: string;
  configVersion: string;
  credentialRef: string;
  /** Server only. Never copy this onto a view, log, trace, or usage row. */
  secret: string;
  /** Server-only policy from the same vault snapshot as the FF credential. */
  frameSettings?: FrameSettingsRecord;
}

export interface FeatureProbeInput {
  /** Resolve immediately before a paid trial. Never supplied by the browser. */
  checkFrameSettings?: () => Promise<FrameSettingsRecord | undefined>;
  imagePriceCny?: string;
  imagePriceVersion?: number;
  feature: FeatureKey;
  vendor: string;
  model: string;
  apiKey: string;
  vendorRequestId: string;
  kind: "admin_test" | "production";
}

export interface FeatureProbeResult {
  providerRequestId?: string;
  ok: boolean;
  staleBeforeDispatch?: boolean;
  outcome?: FeatureProbeOutcome;
  message?: string;
  usage?: UsageAmount;
  cost?: UsageCost;
}

export type FeatureProbe = (input: FeatureProbeInput) => Promise<FeatureProbeResult>;

export interface LegacyFeatureHint {
  vendor: string;
  model: string;
  vendorLabel: string;
  modelLabel: string;
}

export interface LegacyFeatureSource {
  live(): Promise<Record<FeatureKey, LegacyFeatureHint | null>>;
  /** Must answer only for this feature's own historical slot. A media key is not a writing key. */
  secret(feature: FeatureKey, vendor: string): Promise<string | null>;
  /** Saved supplier settings available for an explicit draft binding. */
  vendorSecret?(feature: FeatureKey, vendor: string): Promise<string | null>;
}

export interface FeaturePolicy {
  frameContext?: FrameAccess;
  ffApiWritingStorageReady?: () => Promise<boolean>;
  probeBlockReason?: (feature: FeatureKey, vendor: string, model?: string, imagePriceCny?: string) => string | null;
  readSkillRuns?: () => Promise<SkillRunView[]>;
  writingAllowlist?: (vendor: string) => Promise<readonly string[] | null>;
  writingCallsRemaining?: () => Promise<number | null>;
}

export class FeatureConfigError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "FeatureConfigError";
  }
}

/** Production default: no outbound vendor call. Tests inject a mock probe. */
export function networkRefusingFeatureProbe(): FeatureProbe {
  return async () => {
    throw new FeatureConfigError(503, "FEATURE_PROBE_REFUSED", "当前环境未接通供应商检测，测试没有发出。");
  };
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

function imageDraftId(credentialRef: string): string {
  return createHash("sha256").update("image-draft/" + credentialRef).digest("hex").slice(0, 32);
}

function publicMessage(message: string | undefined, secret: string, ok: boolean): string {
  const fallback = ok ? "测试通过。可以启用这一份草稿。" : "测试没有通过，草稿已保留，可以重试。";
  if (!message || message.includes(secret) || message.length > 200) return fallback;
  return message;
}

function requireFeatureChannel(feature: FeatureKey, vendor: string): void {
  if (!isActiveFeatureChannel(feature, vendor)) {
    throw new FeatureConfigError(400, "FEATURE_VENDOR_UNCONNECTED", "该功能不支持所选渠道，请重新选择。");
  }
}

const KEY_CHANGED = "渠道密钥已变更，请重新绑定并验证草稿。";
const IMAGE_PRICE_MISSING = "未获取到有效的分镜报价，请刷新报价并检查模型权限。";
const IMAGE_PRICE_CHANGED = "分镜报价已变更，请刷新报价并重新确认。";
const WRITING_STORAGE_UNAVAILABLE = "编剧存储尚未就绪，请联系运维";

function emptySlot(): FeatureSlotRecord {
  return {
    model: null, credentialRef: null, draftStatus: "blank", testToken: null,
    testedFingerprint: null, failureMessage: null, updatedAt: null,
  };
}

export class FeatureConfigService {
  readonly ffApi: FfApiConnectionService;
  readonly ffApiImage: FfApiConnectionService;
  private readonly inflight = new Map<string, { request: FeatureTestRequest; promise: Promise<FeatureMutationResult> }>();
  // Includes the FF time limit plus local decoding. A restarted process cannot
  // infer billing from an interrupted probe, even after this deadline.
  private abandoned(slot: FeatureSlotRecord, vendor: FeatureVendor): boolean {
    return slot.draftStatus === "testing" && !this.inflight.has("storyboard:" + vendor)
      && (!slot.updatedAt || this.now().getTime() - Date.parse(slot.updatedAt) >= 10 * 60_000);
  }

  private readonly productionFlights = new Map<string, Promise<{ ok: boolean; message: string; configVersion: string; vendor: string; model: string; credentialRef: string }>>();

  constructor(
    private readonly vault: FeatureConfigVault,
    private readonly usage: FeatureUsageStore,
    private readonly probe: FeatureProbe,
    private readonly legacy: LegacyFeatureSource | null,
    private readonly policy: FeaturePolicy,
    private readonly now: () => Date,
    private readonly homeWorkspaceId: string,
    private readonly directoryFetch?: typeof fetch,
  ) {
    this.ffApi = new FfApiConnectionService(vault, directoryFetch, "ff-api");
    this.ffApiImage = new FfApiConnectionService(vault, directoryFetch, "ff-api-image");
  }

  static async open(options: {
    vault: FeatureConfigVault;
    usage: FeatureUsageStore;
    probe?: FeatureProbe;
    directoryFetch?: typeof fetch;
    legacy?: LegacyFeatureSource | null;
    policy?: FeaturePolicy;
    now?: () => Date;
    homeWorkspaceId?: string;
  }): Promise<FeatureConfigService> {
    return new FeatureConfigService(
      options.vault,
      options.usage,
      options.probe ?? networkRefusingFeatureProbe(),
      options.legacy ?? null,
      options.policy ?? {},
      options.now ?? (() => new Date()),
      options.homeWorkspaceId ?? "",
      options.directoryFetch,
    );
  }

  operatorUsage(projectId?: string | null, episodeId?: string | null, filter?: { feature?: string | null; vendor?: string | null; model?: string | null }): Promise<UsageSummaryView> {
    if (!this.homeWorkspaceId) throw new FeatureConfigError(503, "ADMIN_NOT_CONFIGURED", "管理员配置尚未就绪。");
    return this.usageSummary({ workspaceId: this.homeWorkspaceId, projectId, episodeId, ...filter });
  }

  operatorUsageDetail(recordId: string): Promise<UsageRecordView> {
    if (!this.homeWorkspaceId) throw new FeatureConfigError(503, "ADMIN_NOT_CONFIGURED", "管理员配置尚未就绪。");
    return this.usageDetail(this.homeWorkspaceId, recordId);
  }

  async imageReceipt(vendor: FfImageChannel, draftId: string): Promise<ImageReceiptView> {
    const unavailable = new FeatureConfigError(503, "FEATURE_IMAGE_RECEIPT_UNAVAILABLE",
      "暂时无法核实 FF API 账单，请核对调用记录，勿重复提交。");
    try {
      if (!this.directoryFetch || !isFfImageChannel(vendor)) throw unavailable;
      const doc = await this.vault.read();
      const slot = doc.features.storyboard.slots[vendor];
      if (!slot?.boundVendor || !slot.model || !slot.credentialRef || imageDraftId(slot.credentialRef) !== draftId
        || ["blank", "saved"].includes(slot.draftStatus)
        || (slot.draftStatus === "testing" && !this.abandoned(slot, vendor))) throw unavailable;
      const key = doc.credentials[slot.credentialRef];
      if (!key || key !== await this.vendorSecret("storyboard", vendor, doc)) throw unavailable;

      // Older probes only stored the local task ID. Never guess between multiple matching records.
      const { records } = await this.usage.read();
      const matches = records.filter((item) => item.kind === "admin_test" && item.feature === "storyboard"
        && item.vendor === vendor && item.model === slot.model && item.credentialRef === slot.credentialRef);
      const row = matches[0];
      if (!row || matches.length !== 1 || !row.finishedAt || row.workspaceId !== "admin-test" || row.actorId !== "operator"
        || row.projectId !== null || row.episodeId !== null || row.configVersion !== null
        || (slot.draftStatus === "testing" && row.taskId !== slot.testToken)
        || records.some((item) => item !== row && item.taskId === row.taskId)
        || (await this.vault.read()).revision !== doc.revision) throw unavailable;
      const view = await readImageReceipt(row, key, this.directoryFetch);
      if ((await this.vault.read()).revision !== doc.revision) throw unavailable;
      return view;
    } catch {
      // No key, local task ID, raw upstream error or inference about billing crosses this boundary.
      throw unavailable;
    }
  }

  async skillEnabled(id: CreatorSkillId): Promise<boolean> {
    const doc = await this.vault.read();
    return doc.skillSwitches?.[id] ?? true;
  }

  private skillSnapshot(doc: FeatureVaultDocument) {
    return {
      revision: doc.revision,
      skills: creatorSkillIdSchema.options.map((id) => ({
        id, ...CREATOR_SKILL_RELEASES[id], enabled: doc.skillSwitches?.[id] ?? true,
      })),
    };
  }

  async skillRuns(): Promise<SkillRunView[]> {
    if (!this.policy.readSkillRuns) throw new FeatureConfigError(503, "ADMIN_NOT_CONFIGURED", "技能执行记录暂不可用。");
    return this.policy.readSkillRuns();
  }

  async skills() {
    return this.skillSnapshot(await this.vault.read());
  }

  async setSkill(id: CreatorSkillId, enabled: boolean, expectedRevision: number) {
    return this.skillSnapshot(await this.vault.update((doc) => {
      doc.skillSwitches = { ...doc.skillSwitches, [id]: enabled };
    }, expectedRevision));
  }

  async view(): Promise<FeatureConfigView> {
    const doc = await this.vault.read();
    return this.toView(doc);
  }

  async setFrameSettings(body: FrameSettingsSave): Promise<FeatureConfigView> {
    const context = this.policy.frameContext;
    if (!context?.siteLoginValid) throw new FeatureConfigError(403, "FRAME_SETTINGS_FORBIDDEN", "请先启用站点登录。");
    const parsed = frameSettingsSaveSchema.safeParse(body);
    if (!parsed.success) throw new FeatureConfigError(400, "ADMIN_CONFIG_INVALID", "请核对生图权限和每张费用上限。");
    const { mode, maxSingleCny, expectedRevision } = parsed.data;
    const next = await this.vault.update(doc => {
      doc.frameSettings = {
        mode, maxSingleCny, version: doc.revision + 1, production: context.env.NODE_ENV === "production",
        receiptKey: doc.frameSettings?.receiptKey ?? randomBytes(32).toString("base64"),
      };
    }, expectedRevision);
    return this.toView(next);
  }

  private blockReason(doc: FeatureVaultDocument, feature: FeatureKey, vendor: string, model?: string,
    imagePriceCny?: string, activation = false) {
    if (feature === "storyboard" && doc.frameSettings) {
      if (!this.policy.frameContext || !isFfImageChannel(vendor)) return "当前环境未接通分镜生图。";
      return ffImageProbeBlockReason(this.policy.frameContext, model ? { imagePriceCny } : undefined,
        doc.frameSettings, activation);
    }
    return this.policy.probeBlockReason?.(feature, vendor, model, imagePriceCny) ?? null;
  }

  async saveDraft(feature: FeatureKey, body: FeatureDraftSave): Promise<FeatureConfigView> {
    requireFeatureChannel(feature, body.vendor);
    if (isFfImageChannel(body.vendor) && body.secretAction === "replace") {
      throw new FeatureConfigError(400, "FEATURE_VENDOR_KEY_REQUIRED", "请先在「渠道与密钥」保存所选渠道的密钥。");
    }
    const before = await this.vault.read();
    await this.assertChoice(feature, body.vendor, body.model, before);
    let boundSecret: string | null = null;
    if (body.secretAction === "bind_vendor") {
      boundSecret = await this.vendorSecret(feature, body.vendor, before);
      if (!boundSecret) {
        throw new FeatureConfigError(400, "FEATURE_VENDOR_KEY_MISSING", "请先在「AI 大模型」保存此渠道的密钥。");
      }
      if (feature === "writing" && body.vendor === "deepseek" && deepseekKeyProblem(boundSecret) !== null) {
        throw new FeatureConfigError(400, "FEATURE_VENDOR_KEY_FORMAT", "已保存的 DeepSeek 密钥格式无法使用，请重新填写。");
      }
    }
    const retained = new Set((await this.usage.read()).locks.map((item) => item.credentialRef));
    const doc = await this.vault.update((current) => {
      const slot = this.slot(current, feature, body.vendor);
      if (feature === "storyboard") {
        const abandoned = this.abandoned(slot, body.vendor);
        if (slot.draftStatus === "testing" && !abandoned) {
          throw new FeatureConfigError(409, "FEATURE_IMAGE_RUNNING", "已有生图测试正在处理，请先查询原结果。");
        }
        if ((abandoned || ["unknown", "timeout", "accepted"].includes(slot.draftStatus))
          && !(body.reviewedPreviousImage && body.secretAction === "bind_vendor")) {
          throw new FeatureConfigError(409, "FEATURE_IMAGE_REVIEW_REQUIRED", "上次生图费用待核实，请先核对 FF API 调用记录。");
        }
      }
      // Reusing a credential on a different image model must not reuse the old draft identity.
      const rebind = feature === "storyboard" && body.secretAction === "keep" && slot.model !== body.model
        && slot.credentialRef ? current.credentials[slot.credentialRef] : undefined;
      const secret = body.secretAction === "replace" ? body.apiKey : rebind ?? boundSecret;
      if (body.secretAction === "replace" || body.secretAction === "bind_vendor" || rebind) {
        const ref = id("fc");
        current.credentials[ref] = secret!;
        slot.credentialRef = ref;
        this.pruneCredentials(current, retained);
      } else if (body.secretAction === "clear") {
        slot.credentialRef = null;
      }
      if (body.secretAction === "bind_vendor") slot.boundVendor = true;
      if (body.secretAction === "replace" || body.secretAction === "clear") delete slot.boundVendor;
      const changed = slot.model !== body.model || body.secretAction !== "keep";
      slot.model = body.model;
      if (!slot.credentialRef || changed || slot.draftStatus === "blank" || slot.draftStatus === "testing") {
        slot.draftStatus = slot.credentialRef ? "saved" : "blank";
        slot.testToken = null;
        slot.testedFingerprint = null;
        slot.failureMessage = null;
      }
      slot.updatedAt = this.now().toISOString();
    }, body.expectedRevision);
    return this.toView(doc);
  }

  async testDraft(feature: FeatureKey, body: FeatureTestRequest,
    onStarted?: (view: FeatureConfigView) => void): Promise<FeatureMutationResult> {
    requireFeatureChannel(feature, body.vendor);
    if (body.confirmCost !== true) throw new FeatureConfigError(400, "FEATURE_TEST_UNCONFIRMED", "还没有确认测试费用，没有发起调用。");
    const key = `${feature}:${body.vendor}`;
    const current = this.inflight.get(key);
    if (current) {
      if (current.request.expectedRevision !== body.expectedRevision
        || current.request.imagePriceCny !== body.imagePriceCny || current.request.imagePriceVersion !== body.imagePriceVersion) {
        throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "配置已更新，这次测试没有发出。请重新读取。");
      }
      return current.promise;
    }
    const promise = this.runTest(feature, body, onStarted).finally(() => {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, { request: body, promise });
    return promise;
  }

  async enable(feature: FeatureKey, body: FeatureEnableRequest): Promise<FeatureConfigView> {
    requireFeatureChannel(feature, body.vendor);
    const doc = await this.vault.read();
    if (doc.revision !== body.expectedRevision) throw new FeatureConfigError(409, "ADMIN_CONFIG_CONFLICT", "配置已更新，请重新读取。");
    const slot = doc.features[feature].slots[body.vendor] ?? emptySlot();
    if (!slot.model || !slot.credentialRef || !slot.testedFingerprint || slot.testToken !== body.testToken || slot.draftStatus !== "passed") {
      throw new FeatureConfigError(409, "FEATURE_TEST_REQUIRED", "只能启用刚刚测试通过的这一份草稿。");
    }
    if (slot.testedFingerprint !== this.fingerprint(feature, body.vendor, slot.model, slot.credentialRef)) {
      throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "草稿在测试之后有变动，请重新测试。");
    }
    await this.assertChoice(feature, body.vendor, slot.model, doc);
    await this.assertBoundKey(feature, body.vendor, slot, doc);
    const secret = doc.credentials[slot.credentialRef];
    await this.assertCanActivate(feature, body.vendor, secret, slot.model, doc, true);
    const next = await this.vault.update((current) => {
      const fresh = current.features[feature].slots[body.vendor];
      if (!fresh?.model || !fresh.credentialRef || !fresh.testedFingerprint || fresh.testToken !== body.testToken || fresh.draftStatus !== "passed" || fresh.model !== slot.model || fresh.credentialRef !== slot.credentialRef) {
        throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "草稿在测试之后有变动，请重新测试。");
      }
      const record = current.features[feature];
      if (record.live) record.previousLive = record.live;
      record.live = {
        versionId: id("ver"),
        vendor: body.vendor,
        model: fresh.model,
        credentialRef: fresh.credentialRef,
        fingerprint: fresh.testedFingerprint,
      };
      // A newly enabled version invalidates other vendors' test receipts; they must retest before enable.
      for (const [vendor, other] of Object.entries(record.slots)) {
        if (vendor === body.vendor || !other || !isActiveFeatureChannel(feature, vendor)) continue;
        if (other.draftStatus === "passed") {
          // Keep the key and model, but drop the leftover receipt so this is not a pending change.
          other.draftStatus = "blank";
          other.testToken = null;
          other.testedFingerprint = null;
        }
      }
    }, body.expectedRevision);
    return this.toView(next);
  }

  /**
   * Restores the previous enabled version. One step only: the restored version does not become the next rollback target.
   * Usage locks are not rewritten.
   */
  async rollback(feature: FeatureKey, body: FeatureRollbackRequest): Promise<FeatureConfigView> {
    const before = await this.vault.read();
    if (before.revision !== body.expectedRevision) throw new FeatureConfigError(409, "ADMIN_CONFIG_CONFLICT", "配置已更新，请重新读取。");
    const previous = before.features[feature].previousLive;
    if (!previous || !isActiveFeatureChannel(feature, previous.vendor)) {
      throw new FeatureConfigError(409, "FEATURE_ROLLBACK_UNAVAILABLE", "没有可回退的上一配置版本。");
    }
    await this.assertChoice(feature, previous.vendor, previous.model, before);
    if (isFfImageChannel(previous.vendor) && before.credentials[previous.credentialRef] !== await this.vendorSecret(feature, previous.vendor, before)) {
      throw new FeatureConfigError(409, "FEATURE_VENDOR_KEY_CHANGED", KEY_CHANGED);
    }
    await this.assertCanActivate(feature, previous.vendor, before.credentials[previous.credentialRef], previous.model, before, true);
    const next = await this.vault.update((current) => {
      const record = current.features[feature];
      if (!record.previousLive || !isActiveFeatureChannel(feature, record.previousLive.vendor)) {
        throw new FeatureConfigError(409, "FEATURE_ROLLBACK_UNAVAILABLE", "没有可回退的上一配置版本。");
      }
      record.live = record.previousLive;
      record.previousLive = null;
    }, body.expectedRevision);
    return this.toView(next);
  }

  /** Real business entry: the enabled version, or that feature's own legacy slot. Never another feature's key. */
  async readBinding(feature: FeatureKey): Promise<FeatureServerBinding | null> {
    if (feature === "voice") return null;
    const doc = await this.vault.read();
    const live = doc.features[feature].live;
    if (feature === "storyboard") {
      // The legacy direct media slots remain retired. Only this explicit FF binding can reach the frame provider.
      if (!live || !isFfImageChannel(live.vendor)) return null;
      const secret = doc.credentials[live.credentialRef];
      // Enabled legacy records held an obsolete manual-price fingerprint. Preserve the pinned
      // model/key, but never its price: the frame provider obtains a new quote before every use.
      const blocked = !secret || live.modelUnavailable || secret !== await this.vendorSecret(feature, live.vendor, doc);
      return {
        ...(doc.frameSettings && { frameSettings: doc.frameSettings }),
        source: "enabled", feature, vendor: live.vendor, model: live.model, configVersion: live.versionId,
        credentialRef: live.credentialRef, secret: blocked ? "" : secret, ...(blocked ? { modelUnavailable: true } : {}),
      };
    }
    if (live) {
      // An explicit retired binding must block submission, even with a working legacy DeepSeek key.
      // Keep the identity for the internal unavailable response but never release its secret.
      if (!isActiveModelChannel(live.vendor)) {
        return {
          source: "enabled", feature, vendor: live.vendor, model: live.model, modelUnavailable: true,
          configVersion: live.versionId, credentialRef: live.credentialRef, secret: "",
        };
      }
      const secret = doc.credentials[live.credentialRef];
      if (!secret) return null;
      return {
        source: "enabled", feature, vendor: live.vendor, model: live.model,
        ...(live.modelUnavailable ? { modelUnavailable: true } : {}),
        configVersion: live.versionId, credentialRef: live.credentialRef, secret,
      };
    }
    const hint = this.legacy ? (await this.legacy.live())[feature] : null;
    if (!hint || hint.vendor !== "deepseek") return null;
    const secret = await this.legacy!.secret(feature, hint.vendor);
    if (!secret) return null;
    return {
      source: "legacy", feature, vendor: hint.vendor, model: hint.model,
      configVersion: `legacy:${feature}:${hint.vendor}`, credentialRef: `legacy:${feature}:${hint.vendor}`, secret,
    };
  }

  /**
   * Creator submission from an existing work. Locks the enabled version and calls only the injected probe.
   * The vendor request id is reserved before the probe, so a second concurrent submission does not call again.
   * A new id on the same task is a separate attempt.
   */
  async submitProduction(input: {
    feature: FeatureKey;
    workspaceId: string;
    projectId: string;
    episodeId: string;
    taskId: string;
    actorId: string;
    projectLabel: string;
    episodeLabel: string;
    vendorRequestId: string;
  }): Promise<{ ok: boolean; message: string; configVersion: string; vendor: string; model: string; credentialRef: string }> {
    const inflight = this.productionFlights.get(input.vendorRequestId);
    if (inflight) return inflight;
    const flight = this.executeProduction(input);
    this.productionFlights.set(input.vendorRequestId, flight);
    try {
      return await flight;
    } finally {
      if (this.productionFlights.get(input.vendorRequestId) === flight) this.productionFlights.delete(input.vendorRequestId);
    }
  }

  /** Keeps the credential a new writing or media task locked, including after later key rotation. */
  async rememberLock(lock: StoredLock): Promise<void> {
    await this.usage.update((doc) => {
      const again = doc.locks.find((item) => item.workspaceId === lock.workspaceId && item.taskId === lock.taskId && item.feature === lock.feature);
      if (!again) doc.locks.push(lock);
    });
  }

  async credentialForTask(feature: FeatureKey, workspaceId: string, taskId: string): Promise<{
    apiKey: string; model: string; vendor: string; versionId: string; credentialRef: string;
  } | null> {
    const lock = (await this.usage.read()).locks.find((item) => item.feature === feature && item.workspaceId === workspaceId && item.taskId === taskId);
    if (!lock) return null;
    const apiKey = await this.secretFor(lock);
    if (!apiKey) return null;
    return { apiKey, model: lock.model, vendor: lock.vendor, versionId: lock.versionId, credentialRef: lock.credentialRef };
  }

  /**
   * Records one real provider exchange. Duplicate vendorRequestId does not add a second row.
   * The secret is never accepted here.
   */
  async recordExecution(input: {
    feature: FeatureKey;
    workspaceId: string;
    projectId: string;
    projectLabel: string;
    episodeId: string | null;
    episodeLabel: string;
    taskId: string;
    actorId: string;
    vendor: string;
    model: string;
    configVersion: string | null;
    credentialRef: string | null;
    vendorRequestId: string;
    result: "succeeded" | "failed" | "unknown";
    usage?: UsageAmount;
    cost?: UsageCost;
  }): Promise<void> {
    await this.writeUsage({
      kind: "production",
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      projectLabel: input.projectLabel,
      episodeId: input.episodeId,
      episodeLabel: input.episodeLabel,
      taskId: input.taskId,
      actorId: input.actorId,
      feature: input.feature,
      vendor: input.vendor,
      model: input.model,
      configVersion: input.configVersion,
      credentialRef: input.credentialRef,
      result: input.result,
      usage: normalizeUsage(input.usage),
      cost: normalizeCost(input.cost),
      vendorRequestId: input.vendorRequestId,
    }, []);
  }

  async recordCallback(input: {
    vendorRequestId: string;
    workspaceId: string;
    usage?: UsageAmount;
    cost?: UsageCost;
    result?: "succeeded" | "failed" | "unknown";
  }): Promise<"duplicate" | "updated" | "missing"> {
    let outcome: "duplicate" | "updated" | "missing" = "missing";
    await this.usage.update((doc) => {
      const row = doc.records.find((item) => item.vendorRequestId === input.vendorRequestId && item.workspaceId === input.workspaceId);
      if (!row) return;
      const nextUsage = normalizeUsage(input.usage);
      const nextCost = normalizeCost(input.cost);
      const fillUsage = row.usage.status !== "present" && nextUsage.status === "present";
      const fillCost = row.cost.status !== "present" && nextCost.status === "present";
      if (!fillUsage && !fillCost) {
        outcome = "duplicate";
        return;
      }
      if (fillUsage) row.usage = nextUsage;
      if (fillCost) row.cost = nextCost;
      if (input.result && row.result === "unknown") row.result = input.result;
      outcome = "updated";
    });
    return outcome;
  }

  async usageSummary(input: { workspaceId: string; projectId?: string | null; episodeId?: string | null; feature?: string | null; vendor?: string | null; model?: string | null }): Promise<UsageSummaryView> {
    const records = (await this.usage.read()).records.filter((item) => item.workspaceId === input.workspaceId && item.kind === "production");
    const projects = unique(records.filter((item) => item.projectId).map((item) => ({ id: item.projectId!, label: item.projectLabel })));
    const projectId = input.projectId ?? projects[0]?.id ?? null;
    const episodes = unique(records.filter((item) => item.projectId === projectId && item.episodeId).map((item) => ({
      id: item.episodeId!, label: item.episodeLabel, projectId: item.projectId!,
    })));
    const episodeId = input.episodeId ?? episodes[0]?.id ?? null;
    const scoped = records.filter((item) => item.projectId === projectId && item.episodeId === episodeId);
    const visible = records.filter((item) => item.projectId === projectId && (item.episodeId === episodeId || item.episodeId === null));
    return {
      scope: "episode_production",
      projectId,
      episodeId,
      projects,
      episodes,
      totals: FEATURE_KEYS.map((feature) => ({
        feature,
        featureLabel: FEATURE_LABELS[feature],
        usageText: sumPresentUsage(scoped, feature),
        costText: sumPresentCost(scoped, feature),
      })),
      records: visible.map(toUsageView).filter((row) => usageRecordMatches(row, input)),
      footnote: USAGE_FOOTNOTE,
    };
  }

  async usageDetail(workspaceId: string, recordId: string): Promise<UsageRecordView> {
    const row = (await this.usage.read()).records.find((item) => item.id === recordId && item.workspaceId === workspaceId);
    if (!row || row.kind !== "production") throw new FeatureConfigError(404, "FEATURE_USAGE_NOT_FOUND", "没有这条调用记录。");
    return toUsageView(row);
  }

  private async runTest(feature: FeatureKey, body: FeatureTestRequest,
    onStarted?: (view: FeatureConfigView) => void): Promise<FeatureMutationResult> {
    const before = await this.vault.read();
    if (before.revision !== body.expectedRevision) throw new FeatureConfigError(409, "ADMIN_CONFIG_CONFLICT", "配置已更新，请重新读取后再测试。");
    const slot = before.features[feature].slots[body.vendor] ?? emptySlot();
    if (!slot.model || !slot.credentialRef) throw new FeatureConfigError(400, "FEATURE_DRAFT_INCOMPLETE", "请先保存草稿，再测试这一份配置。");
    await this.assertChoice(feature, body.vendor, slot.model, before);
    await this.assertBoundKey(feature, body.vendor, slot, before);
    const secret = before.credentials[slot.credentialRef];
    if (!secret) throw new FeatureConfigError(409, "FEATURE_DRAFT_INCOMPLETE", "草稿密钥不可用，没有发起调用。");
    if (slot.draftStatus === "testing") throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "已发起检测，请核对原检测结果。");
    if (feature === "storyboard" && ["unknown", "timeout", "accepted"].includes(slot.draftStatus))
      throw new FeatureConfigError(409, "FEATURE_IMAGE_REVIEW_REQUIRED", "上次生图费用待核实，请先核对 FF API 调用记录。");
    if (feature === "storyboard" && slot.draftStatus !== "saved")
      throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "请先核对原测试结果。");
    const imagePriceCny = feature === "storyboard"
      ? await this.verifyImagePrice(body.vendor, slot.model, secret, before, body)
      : undefined;
    const blocked = this.blockReason(before, feature, body.vendor, slot.model, imagePriceCny);
    if (blocked) throw new FeatureConfigError(feature === "storyboard" ? 409 : 503, "FEATURE_PROBE_REFUSED", blocked);
    const vendorRequestId = `probe_${randomUUID()}`;
    const started = await this.vault.update((current) => {
      const fresh = this.slot(current, feature, body.vendor);
      fresh.draftStatus = "testing";
      fresh.testToken = vendorRequestId;
      fresh.testedFingerprint = null;
      fresh.failureMessage = null;
      fresh.updatedAt = this.now().toISOString();
    }, body.expectedRevision);
    // Only acknowledge the POST once the compare-and-swap and all preflight checks have passed.
    // A lost HTTP response must not abort this one in-process call or start a second one.
    if (feature === "storyboard" && onStarted) onStarted(await this.toView(started));
    const finger = this.fingerprint(feature, body.vendor, slot.model, slot.credentialRef);
    let result = await this.callProbe({
      ...(imagePriceCny && { imagePriceCny, imagePriceVersion: body.imagePriceVersion, checkFrameSettings: async () => {
        const current = await this.vault.read();
        const pending = current.features.storyboard.slots[body.vendor];
        if (pending?.testToken !== vendorRequestId || pending.draftStatus !== "testing"
          || current.frameSettings?.version !== before.frameSettings?.version) {
          throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "生图设置已改变，未发送测试，请重新确认。");
        }
        return current.frameSettings;
      } }),
      feature, vendor: body.vendor, model: slot.model, apiKey: secret, vendorRequestId, kind: "admin_test",
    }, secret);
    // The provider has answered even if a later save makes its receipt stale.
    try {
      await this.writeUsage({
        kind: "admin_test",
        workspaceId: "admin-test",
        projectId: null,
        projectLabel: "管理员测试",
        episodeId: null,
        episodeLabel: "不计入分集",
        taskId: vendorRequestId,
        actorId: "operator",
        feature,
        vendor: body.vendor,
        model: slot.model,
        configVersion: null,
        credentialRef: slot.credentialRef,
        result: result.ok ? "succeeded" : result.outcome === "unknown" ? "unknown" : "failed",
        usage: normalizeUsage(result.usage),
        cost: normalizeCost(result.cost),
        vendorRequestId: result.providerRequestId ?? vendorRequestId,
      }, [secret], started.features[feature].slots[body.vendor]?.updatedAt ?? undefined);
    } catch (error) {
      if (feature !== "storyboard") throw error;
      // Never leave a successful-but-unrecorded paid test enabled, or unlock an automatic retry.
      result = { ok: false, outcome: "unknown", providerRequestId: result.providerRequestId,
        message: "测试记录保存失败，费用待核实。请核对 FF API 调用记录，勿重复提交。" };
    }
    const detail = result.providerRequestId && !result.ok ? result.message + " 请求号 " + result.providerRequestId : result.message;
    const message = publicMessage(detail, secret, result.ok);
    let view: FeatureConfigView;
    try {
      const keyChanged = slot.boundVendor && secret !== await this.vendorSecret(feature, body.vendor, before);
      const finished = await this.vault.update((current) => {
        const fresh = current.features[feature].slots[body.vendor];
        if (!fresh || fresh.credentialRef !== slot.credentialRef || fresh.model !== slot.model || fresh.draftStatus !== "testing") {
          throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "草稿在测试期间有变动，这次结果不能启用。");
        }
        if (keyChanged) {
          fresh.testToken = null;
          fresh.draftStatus = "saved";
          return;
        }
        fresh.testedFingerprint = finger;
        fresh.updatedAt = this.now().toISOString();
        if (result.staleBeforeDispatch) {
          fresh.testedFingerprint = fresh.testToken = null;
          fresh.draftStatus = "saved";
          fresh.failureMessage = message;
        } else if (result.ok) {
          fresh.draftStatus = "passed";
          fresh.testToken = id("tt");
          fresh.failureMessage = null;
        } else {
          fresh.draftStatus = result.outcome === "accepted" || result.outcome === "timeout" || result.outcome === "unknown"
            ? result.outcome
            : "failed";
          fresh.testToken = null;
          fresh.failureMessage = message;
        }
      }, { feature, vendor: body.vendor, probeId: vendorRequestId });
      if (keyChanged) throw new FeatureConfigError(409, "FEATURE_TEST_STALE", KEY_CHANGED);
      view = await this.toView(finished);
    } catch (error) {
      if (error instanceof FeatureConfigError && error.code === "FEATURE_TEST_STALE") throw error;
      throw new FeatureConfigError(409, "FEATURE_TEST_STALE", "草稿在测试期间有变动，这次结果不能启用。");
    }
    if (result.staleBeforeDispatch)
      throw new FeatureConfigError(409, "FEATURE_PROBE_REFUSED", "生图设置已改变，未发送测试，请重新确认。");
    return { view, probe: { ok: result.ok, ...(result.outcome && { outcome: result.outcome }), message } };
  }

  private async callProbe(input: FeatureProbeInput, secret: string): Promise<FeatureProbeResult> {
    try {
      return await this.probe(input);
    } catch (error) {
      if (error instanceof FeatureConfigError && error.code === "FEATURE_TEST_STALE" && input.checkFrameSettings)
        return { ok: false, outcome: "failed", staleBeforeDispatch: true, message: "生图设置已改变，未发送测试。" };
      if (error instanceof FeatureConfigError) {
        return { ok: false, message: publicMessage(error.message, secret, false), usage: { status: "unknown" }, cost: { status: "unknown" } };
      }
      if (input.feature === "storyboard") return { ok: false, outcome: "unknown",
        message: "试生成结果待核实，请核对 FF API 调用记录，勿重复提交。" };
      return { ok: false, message: publicMessage(undefined, secret, false), usage: { status: "unknown" }, cost: { status: "unknown" } };
    }
  }

  private async lockTask(input: {
    feature: FeatureKey; workspaceId: string; projectId: string; episodeId: string; taskId: string;
  }): Promise<StoredLock> {
    const found = (await this.usage.read()).locks.find((item) =>
      item.workspaceId === input.workspaceId && item.taskId === input.taskId && item.feature === input.feature);
    if (found) return found;
    const binding = await this.readBinding(input.feature);
    if (!binding) throw new FeatureConfigError(409, "FEATURE_NOT_CONFIGURED", "这项功能还没有可启用的配置，没有发起调用。");
    if (binding.modelUnavailable) throw new FeatureConfigError(409, "FEATURE_MODEL_NOT_APPROVED", "当前模型不可用，请联系管理员更换。");
    const lock: StoredLock = {
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      feature: input.feature,
      versionId: binding.configVersion,
      credentialRef: binding.credentialRef,
      vendor: binding.vendor,
      model: binding.model,
      projectId: input.projectId,
      episodeId: input.episodeId,
    };
    await this.usage.update((doc) => {
      const again = doc.locks.find((item) => item.workspaceId === lock.workspaceId && item.taskId === lock.taskId && item.feature === lock.feature);
      if (!again) doc.locks.push(lock);
    });
    return (await this.usage.read()).locks.find((item) =>
      item.workspaceId === input.workspaceId && item.taskId === input.taskId && item.feature === input.feature) ?? lock;
  }

  private async secretFor(lock: StoredLock): Promise<string | null> {
    if (lock.feature !== "writing" || !isActiveModelChannel(lock.vendor)) return null;
    if (lock.credentialRef.startsWith("legacy:")) {
      const [, feature, vendor] = lock.credentialRef.split(":");
      if (feature !== lock.feature || vendor !== lock.vendor || vendor !== "deepseek" || !this.legacy) return null;
      return this.legacy.secret(lock.feature, vendor);
    }
    const doc = await this.vault.read();
    return doc.credentials[lock.credentialRef] ?? null;
  }

  private async writeUsage(input: Omit<StoredUsage, "id" | "attempt" | "startedAt" | "finishedAt" | "vendorLabel" | "modelLabel">, secrets: string[], began?: string): Promise<void> {
    const finishedAt = this.now().toISOString();
    await this.usage.update((doc) => {
      if (doc.records.some((item) => item.vendorRequestId === input.vendorRequestId)) return;
      const attempt = doc.records.filter((item) => item.workspaceId === input.workspaceId && item.taskId === input.taskId && item.feature === input.feature).length + 1;
      doc.records.push({
        ...input,
        vendorLabel: FEATURE_VENDOR_LABELS[input.vendor as FeatureVendor] ?? input.vendor,
        modelLabel: featureModelLabel(input.model, input.vendor),
        id: randomUUID(),
        attempt,
        startedAt: began ?? finishedAt,
        finishedAt,
      });
    }, secrets);
  }

  private async vendorSecret(feature: FeatureKey, vendor: string, doc: FeatureVaultDocument): Promise<string | null> {
    if (vendor === "ff-api") return doc.ffApi?.apiKey ?? null;
    if (vendor === "ff-api-image") return feature === "storyboard" ? doc.ffApiImage?.apiKey ?? null : null;
    if (!this.legacy) return null;
    return this.legacy.vendorSecret ? this.legacy.vendorSecret(feature, vendor) : this.legacy.secret(feature, vendor);
  }

  private async assertBoundKey(feature: FeatureKey, vendor: string, slot: FeatureSlotRecord, doc: FeatureVaultDocument): Promise<void> {
    if ((!slot.boundVendor && !isFfImageChannel(vendor)) || !slot.credentialRef) return;
    const key = await this.vendorSecret(feature, vendor, doc);
    if (!key || doc.credentials[slot.credentialRef] !== key) {
      throw new FeatureConfigError(409, "FEATURE_VENDOR_KEY_CHANGED", KEY_CHANGED);
    }
  }

  currentImageQuote(vendor: FfImageChannel, apiKey: string, model: string) {
    if (!isFfImageChannel(vendor)) return Promise.resolve(null);
    return (vendor === "ff-api-image" ? this.ffApiImage : this.ffApi).currentImageQuote(apiKey, model);
  }

  private async verifyImagePrice(
    vendor: string, model: string, secret: string, doc: FeatureVaultDocument, confirmation?: FeatureTestRequest,
  ) {
    if (!isFfImageChannel(vendor)) throw new FeatureConfigError(409, "FEATURE_PROBE_REFUSED", IMAGE_PRICE_MISSING);
    const cached = this.imageOptions(vendor, doc).find((option) => option.id === model)?.pricing;
    if (cached?.unit !== "image") throw new FeatureConfigError(409, "FEATURE_PROBE_REFUSED", IMAGE_PRICE_MISSING);
    if (confirmation && (confirmation.imagePriceCny !== cached.unit_price || confirmation.imagePriceVersion !== cached.version)) {
      throw new FeatureConfigError(409, "FEATURE_IMAGE_PRICE_CHANGED", IMAGE_PRICE_CHANGED);
    }
    const latest = await this.currentImageQuote(vendor, secret, model);
    if (!latest) throw new FeatureConfigError(409, "FEATURE_PROBE_REFUSED", IMAGE_PRICE_MISSING);
    if (latest.unitPrice !== cached.unit_price || latest.version !== cached.version) {
      throw new FeatureConfigError(409, "FEATURE_IMAGE_PRICE_CHANGED", IMAGE_PRICE_CHANGED);
    }
    return latest.unitPrice;
  }

  private fingerprint(feature: FeatureKey, vendor: string, model: string, credentialRef: string) {
    // A successful probe verifies the credential's capability. Each paid operation
    // independently confirms the exact price version, so a rate update needs no new paid probe.
    return createHash("sha256").update([feature, vendor, model, credentialRef].join("\n")).digest("hex");
  }

  private imageOptions(vendor: string, doc: FeatureVaultDocument) {
    return vendor === "ff-api-image" ? this.ffApiImage.imageOptions(doc.ffApiImage) : this.ffApi.imageOptions(doc.ffApi);
  }

  private writingAllowlist(feature: FeatureKey, vendor: string, doc: FeatureVaultDocument) {
    if (feature !== "writing") return null;
    if (vendor === "ff-api") return doc.ffApi?.status === "listed" ? doc.ffApi.models : [];
    return this.policy.writingAllowlist?.(vendor);
  }

  private async assertChoice(feature: FeatureKey, vendor: string, model: string, doc: FeatureVaultDocument): Promise<void> {
    const block = featureChoiceBlock({
      feature,
      vendor,
      model,
      writingAllowlist: await this.writingAllowlist(feature, vendor, doc),
      imageAllowlist: feature === "storyboard" ? this.imageOptions(vendor, doc).map((item) => item.id) : undefined,
      writingCallsRemaining: feature === "writing" && this.policy.writingCallsRemaining ? await this.policy.writingCallsRemaining() : null,
    });
    if (!block.ok) throw new FeatureConfigError(400, block.code, block.message);
  }

  private slot(doc: FeatureVaultDocument, feature: FeatureKey, vendor: FeatureVendor): FeatureSlotRecord {
    const featureRecord = doc.features[feature];
    const existing = featureRecord.slots[vendor];
    if (existing) return existing;
    const created = emptySlot();
    featureRecord.slots[vendor] = created;
    return created;
  }

  private productionResult(row: StoredUsage): { ok: boolean; message: string; configVersion: string; vendor: string; model: string; credentialRef: string } {
    return {
      ok: row.result === "succeeded",
      message: row.result === "succeeded" ? "供应商已回传过这一笔，没有重复调用。" : "这一笔已经记录，没有重复调用。",
      configVersion: row.configVersion ?? "unknown",
      vendor: row.vendor,
      model: row.model,
      credentialRef: row.credentialRef ?? "unknown",
    };
  }

  private async executeProduction(input: {
    feature: FeatureKey;
    workspaceId: string;
    projectId: string;
    episodeId: string;
    taskId: string;
    actorId: string;
    projectLabel: string;
    episodeLabel: string;
    vendorRequestId: string;
  }): Promise<{ ok: boolean; message: string; configVersion: string; vendor: string; model: string; credentialRef: string }> {
    const existing = (await this.usage.read()).records.find((item) => item.vendorRequestId === input.vendorRequestId);
    if (existing) {
      if (existing.workspaceId !== input.workspaceId) throw new FeatureConfigError(404, "FEATURE_USAGE_NOT_FOUND", "没有这条调用记录。");
      return this.productionResult(existing);
    }
    const locked = await this.lockTask(input);
    const secret = await this.secretFor(locked);
    if (!secret) throw new FeatureConfigError(409, "FEATURE_NOT_CONFIGURED", "提交时锁定的配置已经不可用，没有改用其他服务商。");
    let reserved = false;
    await this.usage.update((doc) => {
      const again = doc.records.find((item) => item.vendorRequestId === input.vendorRequestId);
      if (again) return;
      reserved = true;
      const attempt = doc.records.filter((item) => item.workspaceId === input.workspaceId && item.taskId === input.taskId && item.feature === input.feature).length + 1;
      const startedAt = this.now().toISOString();
      doc.records.push({
        id: randomUUID(),
        kind: "production",
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        projectLabel: input.projectLabel,
        episodeId: input.episodeId,
        episodeLabel: input.episodeLabel,
        taskId: input.taskId,
        attempt,
        actorId: input.actorId,
        feature: input.feature,
        vendor: locked.vendor,
        vendorLabel: FEATURE_VENDOR_LABELS[locked.vendor as FeatureVendor] ?? locked.vendor,
        model: locked.model,
        modelLabel: featureModelLabel(locked.model, locked.vendor),
        configVersion: locked.versionId,
        credentialRef: locked.credentialRef,
        result: "unknown",
        startedAt,
        finishedAt: null,
        usage: { status: "unknown" },
        cost: { status: "unknown" },
        vendorRequestId: input.vendorRequestId,
      });
    }, [secret]);
    if (!reserved) {
      const raced = (await this.usage.read()).records.find((item) => item.vendorRequestId === input.vendorRequestId);
      if (!raced || raced.workspaceId !== input.workspaceId) throw new FeatureConfigError(404, "FEATURE_USAGE_NOT_FOUND", "没有这条调用记录。");
      return this.productionResult(raced);
    }
    const result = await this.callProbe({
      feature: input.feature,
      vendor: locked.vendor,
      model: locked.model,
      apiKey: secret,
      vendorRequestId: input.vendorRequestId,
      kind: "production",
    }, secret);
    await this.usage.update((doc) => {
      const row = doc.records.find((item) => item.vendorRequestId === input.vendorRequestId && item.workspaceId === input.workspaceId);
      if (!row) return;
      row.result = result.ok ? "succeeded" : "failed";
      row.usage = normalizeUsage(result.usage);
      row.cost = normalizeCost(result.cost);
      row.finishedAt = this.now().toISOString();
    }, [secret]);
    return {
      ok: result.ok,
      message: publicMessage(result.message, secret, result.ok),
      configVersion: locked.versionId,
      vendor: locked.vendor,
      model: locked.model,
      credentialRef: locked.credentialRef,
    };
  }

  private pruneCredentials(doc: FeatureVaultDocument, retained: ReadonlySet<string>): void {
    const used = new Set<string>(retained);
    for (const feature of FEATURE_KEYS) {
      const record = doc.features[feature];
      if (record.live) used.add(record.live.credentialRef);
      if (record.previousLive) used.add(record.previousLive.credentialRef);
      for (const slot of Object.values(doc.features[feature].slots)) {
        if (slot?.credentialRef) used.add(slot.credentialRef);
      }
    }
    const refs = Object.keys(doc.credentials);
    if (refs.length <= 40) return;
    for (const ref of refs) {
      if (Object.keys(doc.credentials).length <= 40) break;
      if (!used.has(ref)) delete doc.credentials[ref];
    }
  }

  private async assertCanActivate(
    feature: FeatureKey, vendor: string, secret: string | undefined, model: string, doc: FeatureVaultDocument, revalidate: boolean,
  ): Promise<void> {
    requireFeatureChannel(feature, vendor);
    if (!secret) throw new FeatureConfigError(409, "FEATURE_DRAFT_INCOMPLETE", "草稿密钥不可用。");
    if (feature === "storyboard") {
      const price = revalidate
        ? await this.verifyImagePrice(vendor, model, secret, doc)
        : this.imageOptions(vendor, doc).find((option) => option.id === model)?.imagePriceCny;
      const blocked = this.blockReason(doc, feature, vendor, model, price, true);
      if (blocked || !price) throw new FeatureConfigError(409, "FEATURE_PROBE_REFUSED", blocked ?? IMAGE_PRICE_MISSING);
    }
    if (feature === "writing" && vendor === "ff-api" && !await this.policy.ffApiWritingStorageReady?.()) {
      throw new FeatureConfigError(503, "FEATURE_WRITING_STORAGE_UNAVAILABLE", WRITING_STORAGE_UNAVAILABLE);
    }
  }

  private async toView(doc: FeatureVaultDocument): Promise<FeatureConfigView> {
    const legacy = this.legacy ? (await this.legacy.live()).writing : null;
    const features = [await this.card("writing", doc, legacy), await this.card("storyboard", doc, null)];
    return { revision: doc.revision, validation: "local_only", features,
      ...(this.policy.frameContext && { frameSettings: frameSettingsView(this.policy.frameContext, doc.frameSettings) }) };
  }

  private async card(feature: FeatureKey, doc: FeatureVaultDocument, legacy: LegacyFeatureHint | null): Promise<FeatureCardView> {
    const record = doc.features[feature];
    const live = record.live && isActiveFeatureChannel(feature, record.live.vendor)
      ? {
        source: "enabled" as const,
        vendor: record.live.vendor,
        vendorLabel: FEATURE_VENDOR_LABELS[record.live.vendor],
        model: record.live.model,
        modelLabel: featureModelLabel(record.live.model, record.live.vendor),
        ...(record.live.modelUnavailable ? { modelUnavailable: true } : {}),
        version: record.live.versionId,
      }
      : legacyView(!record.live && legacy?.vendor === "deepseek" ? legacy : null);
    if (live && record.live && feature === "storyboard" && (!doc.credentials[record.live.credentialRef]
      || doc.credentials[record.live.credentialRef] !== await this.vendorSecret(feature, record.live.vendor, doc))) {
      live.modelUnavailable = true;
    }
    const channels = FEATURE_CAPABILITIES[feature].filter(({ vendor }) => isActiveFeatureChannel(feature, vendor));
    const slots = await Promise.all(channels.map(async (capability) => {
      const writingAllowlist = await this.writingAllowlist(feature, capability.vendor, doc);
      const models = feature === "storyboard" ? this.imageOptions(capability.vendor, doc) : capability.vendor === "ff-api"
        ? this.ffApi.textOptions(doc.ffApi)
        : capability.models.filter(({ id: model }) => featureChoiceBlock({
          feature, vendor: capability.vendor, model, writingAllowlist,
        }).ok);
      const shared = await this.vendorSecret(feature, capability.vendor, doc);
      const saved = record.slots[capability.vendor] ?? emptySlot();
      const slot = this.slotView({ ...capability, models }, saved, record.live ?? null, Boolean(shared));
      if (isFfImageChannel(capability.vendor)) {
        const connection = capability.vendor === "ff-api-image" ? doc.ffApiImage : doc.ffApi;
        slot.ffRevision = connection?.revision ?? 0;
        slot.ffStatus = connection?.status ?? "not_synced";
        slot.ffSyncedAt = connection?.syncedAt ?? null;
        slot.ffMessage = connection?.message ?? null;
      }
      if (feature === "storyboard" && saved.credentialRef) {
        // A fresh bind always gets a new random credential reference. Never expose that reference.
        slot.imageDraftId = imageDraftId(saved.credentialRef);
        if (saved.updatedAt && !["blank", "saved"].includes(saved.draftStatus)) slot.imageTestAt = saved.updatedAt;
        if (this.abandoned(saved, capability.vendor)) {
          slot.draftStatus = "unknown";
          slot.failureMessage = "测试中断，费用待核实。请核对 FF API 调用记录，勿重复提交。";
        }
      }
      slot.probeBlockReason = this.blockReason(doc, feature, capability.vendor);
      const key = saved.credentialRef ? doc.credentials[saved.credentialRef] : null;
      const pinned = feature === "storyboard" && record.live?.vendor === capability.vendor
        ? doc.credentials[record.live.credentialRef] : undefined;
      const comparedKey = key ?? pinned;
      slot.vendorKeyChanged = Boolean(shared && comparedKey && shared !== comparedKey);
      if (saved.boundVendor && key && shared !== key) {
        slot.draftStatus = "saved";
        // The storyboard confirmation explicitly rebinds the current channel key.
        if (feature !== "storyboard") slot.probeBlockReason = KEY_CHANGED;
        slot.testToken = slot.failureMessage = null;
      }
      if (feature === "storyboard" && !slot.isLive && saved.model && saved.credentialRef && slot.draftStatus === "passed"
        && saved.testedFingerprint !== this.fingerprint(feature, capability.vendor, saved.model, saved.credentialRef)) {
        slot.draftStatus = "saved";
        slot.testToken = null;
        slot.isLive = false;
        slot.failureMessage = "生图草稿已变更，请重新测试。";
      }
      if (slot.draftStatus === "passed" && !slot.isLive && saved.model) {
        try {
          await this.assertCanActivate(feature, capability.vendor, key ?? undefined, saved.model, doc, false);
        } catch (error) {
          if (!(error instanceof FeatureConfigError)) throw error;
          slot.enableBlockReason = error.message;
        }
      }
      return slot;
    }));
    const drafted = slots.some((slot) => slot.draftStatus !== "blank");
    return {
      feature,
      label: FEATURE_LABELS[feature],
      live,
      firstTime: !live && !drafted,
      slots,
      probeScale: FEATURE_PROBE_SCALE,
      probeCostNote: FEATURE_PROBE_COST_NOTE,
      canRollback: isActiveFeatureChannel(feature, record.previousLive?.vendor),
    };
  }

  private slotView(capability: { vendor: FeatureVendor; connected: boolean; gap: string | null; models: readonly FeatureModelOption[] }, slot: FeatureSlotRecord, live: { vendor: string; model: string; credentialRef: string } | null, vendorKeyConfigured: boolean): FeatureSlotView {
    return {
      vendor: capability.vendor,
      label: FEATURE_VENDOR_LABELS[capability.vendor],
      connected: capability.connected,
      gap: capability.gap,
      models: capability.models.map((item) => ({ ...item })),
      model: slot.model,
      keyConfigured: Boolean(slot.credentialRef),
      draftStatus: slot.draftStatus,
      testToken: slot.draftStatus === "passed" ? slot.testToken : null,
      failureMessage: slot.failureMessage,
      isLive: Boolean(live && live.vendor === capability.vendor && live.model === slot.model && slot.credentialRef && live.credentialRef === slot.credentialRef),
      vendorKeyConfigured,
    };
  }
}

function legacyView(hint: LegacyFeatureHint | null): FeatureLiveView | null {
  if (!hint) return null;
  return {
    source: "legacy",
    vendor: hint.vendor,
    vendorLabel: hint.vendorLabel,
    model: hint.model,
    modelLabel: hint.modelLabel,
    version: null,
  };
}

function toUsageView(row: StoredUsage): UsageRecordView {
  return {
    id: row.id,
    taskId: row.taskId,
    attempt: row.attempt,
    feature: row.feature,
    featureLabel: FEATURE_LABELS[row.feature],
    vendor: row.vendor,
    model: row.model,
    vendorLabel: row.vendorLabel || (FEATURE_VENDOR_LABELS[row.vendor as FeatureVendor] ?? row.vendor),
    modelLabel: row.modelLabel || featureModelLabel(row.model, row.vendor),
    configVersion: row.configVersion,
    result: row.result,
    startedAt: row.startedAt,
    usageText: formatUsage(row.usage),
    costText: formatCost(row.cost),
    projectId: row.projectId,
    projectLabel: row.projectLabel,
    episodeId: row.episodeId,
    episodeLabel: row.episodeLabel,
    kind: row.kind,
    credentialRef: row.credentialRef,
  };
}

function unique<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)));
}

// Re-export the binding name used by studio services. The interface above is the value.
export type { FeatureKey };
