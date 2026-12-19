import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  FF_API_AUTH_ERROR, FF_API_BASE_URL, FF_API_CATALOG_TTL_MS, ffApiCheckSchema, ffApiConnectionSaveSchema,
  ffApiModelIdSchema, ffApiPricingSchema, writingModelOptions, type FfApiCheck, type FfApiConnectionSave,
  type FfApiConnectionView, type FfApiPricing, type FfImageChannel,
} from "@ai-drama/contracts";
import { FeatureVaultError, type FeatureConfigVault, type FfApiRecord, type FeatureVaultDocument } from "./feature-config-vault";

const blank: FfApiRecord = {
  apiKey: null, revision: 0, status: "not_synced", message: null, models: [], imageModels: [], syncedAt: null,
};

type Directory = Pick<FfApiRecord, "status" | "message" | "models" | "imageModels" | "pricing">;
const unknown: Directory = { status: "unknown", message: "结果未知，请稍后手动同步。", models: [], imageModels: [] };
const invalid: Directory = { status: "failed", message: "模型目录格式不受支持，请核对 FF API。", models: [], imageModels: [] };
const model = z.object({ id: ffApiModelIdSchema }).passthrough();
const page = z.object({ data: z.array(model).max(256), has_more: z.literal(false).optional() });
// FF API publishes image metadata separately from bare text IDs. Only accept the adapter's exact protocol.
const image = z.object({
  api_type: z.literal("image"), endpoint: z.literal("/v1/images/generations"), billing_unit: z.literal("image"),
  size: z.literal("1024x1536"), quality: z.literal("max"), output_format: z.literal("png"),
});
const MAX_DIRECTORY_BYTES = 512 * 1024;
const CHECK_VALID_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 10_000;

async function readModels(apiKey: string, fetchImpl: typeof fetch): Promise<Directory> {
  try {
    const response = await fetchImpl(FF_API_BASE_URL + "/models", {
      method: "GET", headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(10_000), cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { ...invalid, message: FF_API_AUTH_ERROR };
      }
      if (response.status === 408 || response.status >= 500) return unknown;
      return { ...invalid, message: "模型目录请求被拒绝，请核对 FF API 配置。" };
    }
    if (!response.body) return invalid;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_DIRECTORY_BYTES) {
        await reader.cancel();
        return invalid;
      }
      chunks.push(value);
    }
    const parsed = page.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!parsed.success || parsed.data.data.some(({ id }) => id.includes(apiKey) || /^sk-/i.test(id))) return invalid;
    const text = new Map<string, FfApiPricing | null>(), images = new Map<string, FfApiPricing | null>();
    for (const item of parsed.data.data) {
      const quote = ffApiPricingSchema.safeParse(item.pricing);
      const pricing = quote.success && !JSON.stringify(quote.data).includes(apiKey) ? quote.data : null;
      if (image.safeParse(item).success) {
        if (images.has(item.id)) return invalid;
        images.set(item.id, pricing?.unit === "image" ? pricing : null);
      } else if (item.api_type === undefined && item.billing_unit === undefined && item.endpoint === undefined
        && (item.pricing === undefined || (item.pricing as { unit?: unknown } | null)?.unit === "million_tokens")) {
        // Older accounts may repeat bare text IDs. A duplicate cannot provide an unambiguous rate.
        text.set(item.id, !text.has(item.id) && pricing?.unit === "million_tokens" ? pricing : null);
      }
    }
    if ([...images.keys()].some((id) => text.has(id))) return invalid;
    return {
      status: "listed", message: "已读取模型列表", models: [...text.keys()], imageModels: [...images.keys()],
      pricing: { text: [...text.values()], images: [...images.values()] },
    };
  } catch (error) {
    return error instanceof SyntaxError ? invalid : unknown;
  }
}

// Directory updates and test receipts share one write lock. Key changes invalidate drafts,
// but never rebind existing versions or silently use the other channel's secret.
function reconcile(doc: FeatureVaultDocument, vendor: FfImageChannel, record: FfApiRecord, rotated: boolean): void {
  // A transport failure clears the catalog and its prices but is not proof that a model
  // was removed. In particular it must not erase the receipt of an in-flight paid test.
  if (!rotated && record.status !== "listed") return;
  for (const feature of ["writing", "storyboard"] as const) {
    if (vendor === "ff-api-image" && feature === "writing") continue;
    const models = (feature === "writing" ? record.models : record.imageModels) ?? [];
    const state = doc.features[feature];
    if (record.status === "listed") {
      for (const version of [state.live, state.previousLive]) {
        if (version?.vendor !== vendor || doc.credentials[version.credentialRef] !== record.apiKey) continue;
        if (models.includes(version.model)) delete version.modelUnavailable;
        else version.modelUnavailable = true;
      }
    }
    const slot = state.slots[vendor];
    if (!slot || (!rotated && slot.model && models.includes(slot.model))) continue;
    if (rotated) slot.credentialRef = null;
    if (feature === "storyboard" && ["testing", "unknown", "timeout", "accepted"].includes(slot.draftStatus)) {
      // Losing a model or rotating a key invalidates activation, not a potential charge.
      slot.testedFingerprint = slot.testToken = null;
      slot.draftStatus = "unknown";
      slot.failureMessage ??= "测试期间渠道有变更，费用待核实。请核对 FF API 调用记录。";
      continue;
    }
    slot.testedFingerprint = slot.testToken = slot.failureMessage = null;
    slot.draftStatus = slot.credentialRef ? "saved" : "blank";
  }
}

export class FfApiConnectionService {
  private readonly syncing = new Map<number, Promise<FfApiConnectionView>>();
  private readonly checkingPrices = new Map<string, Promise<Directory | null>>();
  private retryAfter?: { revision: number; at: number };
  private readonly checkKey = randomBytes(32);
  // Only the successful candidate's directory and keyed digest survive the request, never the candidate key.
  private checked?: { tag: string; directory: Directory; at: number };
  private readonly field: "ffApi" | "ffApiImage";

  constructor(
    private readonly vault: FeatureConfigVault,
    private readonly fetchImpl?: typeof fetch,
    private readonly channel: FfImageChannel = "ff-api",
  ) {
    this.field = channel === "ff-api" ? "ffApi" : "ffApiImage";
  }

  private render(record: FfApiRecord = blank): FfApiConnectionView {
    const { apiKey, revision, status, message, syncedAt } = record;
    const options = this.textOptions(record);
    const images = this.imageOptions(record);
    return { baseUrl: FF_API_BASE_URL, revision, keyConfigured: Boolean(apiKey), status, syncedAt,
      models: [...options, ...images], message: status === "listed" && !options.length && !images.length
        ? "已读取模型列表，当前密钥没有适用于此渠道的模型。" : message };
  }

  textOptions(record?: FfApiRecord) {
    if (this.channel !== "ff-api" || record?.status !== "listed") return [];
    return writingModelOptions("ff-api", "ff-api", record.models).map((option, index) => {
      const pricing = record.pricing?.text[index];
      return pricing?.unit === "million_tokens" && record.syncedAt
        ? { ...option, pricing, syncedAt: record.syncedAt } : option;
    });
  }

  imageOptions(record?: FfApiRecord) {
    if (record?.status !== "listed") return [];
    return (record.imageModels ?? []).map((id, index) => {
      const pricing = record.pricing?.images[index];
      return {
        id, label: id, capability: "image" as const,
        ...(pricing?.unit === "image" && record.syncedAt && { pricing, imagePriceCny: pricing.unit_price, syncedAt: record.syncedAt }),
      };
    });
  }

  async view(): Promise<FfApiConnectionView> {
    return this.render((await this.vault.read())[this.field]);
  }

  /** A TTL applies only to the admin display. Pre-pricing vaults must refresh even on a recent sync. */
  async ensureFresh(expectedRevision?: number): Promise<FfApiConnectionView> {
    const record = (await this.vault.read())[this.field] ?? blank;
    if (expectedRevision !== undefined && record.revision !== expectedRevision) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
    const age = record.syncedAt ? Date.now() - Date.parse(record.syncedAt) : Infinity;
    if (!record.apiKey || (record.pricing && age >= 0 && age < FF_API_CATALOG_TTL_MS)
      || (this.retryAfter?.revision === record.revision && this.retryAfter.at > Date.now())) return this.render(record);
    return this.sync(record.revision);
  }

  /** Share only concurrent GETs for the same credential. Do not write the vault or reuse a saved quote. */
  async currentImageQuote(apiKey: string, modelId: string): Promise<{ unitPrice: string; version: number } | null> {
    const tag = createHmac("sha256", this.checkKey).update(apiKey).digest("hex");
    let request = this.checkingPrices.get(tag);
    if (!request) {
      request = this.liveDirectory(apiKey).catch(() => null).finally(() => this.checkingPrices.delete(tag));
      this.checkingPrices.set(tag, request);
    }
    const directory = await request;
    if (!directory?.imageModels) return null;
    const quote = directory.pricing?.images[directory.imageModels.indexOf(modelId)];
    return quote?.unit === "image" ? { unitPrice: quote.unit_price, version: quote.version } : null;
  }

  private async liveDirectory(apiKey: string): Promise<Directory | null> {
    const record = (await this.vault.read())[this.field];
    if (!record?.apiKey || record.apiKey !== apiKey) return null;
    const directory = await this.readDirectory(apiKey);
    if (directory.status !== "listed") return null;
    const current = (await this.vault.read())[this.field];
    return current?.apiKey === apiKey && current.revision === record.revision ? directory : null;
  }

  private async readDirectory(apiKey: string): Promise<Directory> {
    if (!this.fetchImpl) return { ...invalid, message: "当前环境未接通模型目录。" };
    const directory = await readModels(apiKey, this.fetchImpl);
    return this.channel === "ff-api-image" ? { ...directory, models: [],
      pricing: directory.pricing && { text: [], images: directory.pricing.images } } : directory;
  }

  private tag(input: FfApiCheck) {
    return createHmac("sha256", this.checkKey).update(String(input.expectedRevision) + ":" + input.apiKey).digest("hex");
  }

  async check(input: FfApiCheck): Promise<FfApiConnectionView> {
    if (!ffApiCheckSchema.safeParse(input).success) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const record = (await this.vault.read())[this.field] ?? blank;
    if (record.revision !== input.expectedRevision) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
    const directory = await this.readDirectory(input.apiKey);
    const at = Date.now();
    this.checked = directory.status === "listed" ? { tag: this.tag(input), directory, at } : undefined;
    return this.render({ ...blank, ...directory, apiKey: record.apiKey, revision: record.revision,
      syncedAt: this.checked ? new Date(at).toISOString() : null });
  }

  async save(input: FfApiConnectionSave, allowAutoSync = true): Promise<FfApiConnectionView> {
    if (!ffApiConnectionSaveSchema.safeParse(input).success) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const record: FfApiRecord = { ...blank, revision: input.expectedRevision + 1,
      apiKey: input.secretAction === "replace" ? input.apiKey : null };
    if (input.secretAction === "replace") {
      const checked = this.checked;
      const age = checked && this.tag(input) === checked.tag ? Date.now() - checked.at : Infinity;
      const requireCheck = this.channel === "ff-api-image" || input.requireCheck;
      if (requireCheck && (age < 0 || age >= CHECK_VALID_MS)) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
      if (checked && age >= 0 && age < FF_API_CATALOG_TTL_MS) {
        Object.assign(record, checked.directory, { syncedAt: new Date(checked.at).toISOString() });
      } else if (allowAutoSync) {
        const current = (await this.vault.read())[this.field] ?? blank;
        if (current.revision !== input.expectedRevision) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
        const directory = await this.readDirectory(input.apiKey);
        if (requireCheck && directory.status !== "listed") throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
        Object.assign(record, directory);
        if (directory.status === "listed") record.syncedAt = new Date().toISOString();
      }
    }
    const doc = await this.vault.update((current) => {
      current[this.field] = record;
      reconcile(current, this.channel, record, true);
    }, { connection: this.field, ffApiRevision: input.expectedRevision });
    this.checked = undefined;
    return this.afterSync(doc[this.field]!);
  }

  sync(expectedRevision: number): Promise<FfApiConnectionView> {
    const inflight = this.syncing.get(expectedRevision);
    if (inflight) return inflight;
    const promise = this.synchronize(expectedRevision).finally(() => this.syncing.delete(expectedRevision));
    this.syncing.set(expectedRevision, promise);
    return promise;
  }

  private async synchronize(expectedRevision: number): Promise<FfApiConnectionView> {
    const record = (await this.vault.read())[this.field] ?? blank;
    if (record.revision !== expectedRevision) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
    if (!record.apiKey) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const directory = await this.readDirectory(record.apiKey);
    const doc = await this.vault.update((current) => {
      const next = { ...blank, ...directory, apiKey: record.apiKey, revision: expectedRevision + 1,
        syncedAt: directory.status === "listed" ? new Date().toISOString() : null };
      current[this.field] = next;
      reconcile(current, this.channel, next, false);
    }, { connection: this.field, ffApiRevision: expectedRevision });
    return this.afterSync(doc[this.field]!);
  }

  private afterSync(record: FfApiRecord): FfApiConnectionView {
    this.retryAfter = record.status === "failed" || record.status === "unknown"
      ? { revision: record.revision, at: Date.now() + FAILURE_BACKOFF_MS } : undefined;
    return this.render(record);
  }
}
