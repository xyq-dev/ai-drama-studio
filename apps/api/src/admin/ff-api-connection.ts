import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  FF_API_BASE_URL, ffApiCheckSchema, ffApiConnectionSaveSchema, ffApiModelIdSchema, realMediaAmountSchema,
  writingModelOptions, type FfApiCheck, type FfApiConnectionSave, type FfApiConnectionView, type FfImageChannel,
} from "@ai-drama/contracts";
import { FeatureVaultError, type FeatureConfigVault, type FfApiRecord, type FeatureVaultDocument } from "./feature-config-vault";

const blank: FfApiRecord = {
  apiKey: null, revision: 0, status: "not_synced", message: null, models: [], imageModels: [], syncedAt: null,
};

type Directory = Pick<FfApiRecord, "status" | "message" | "models" | "imageModels">;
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

async function readModels(apiKey: string, fetchImpl: typeof fetch): Promise<Directory> {
  try {
    const response = await fetchImpl(FF_API_BASE_URL + "/models", {
      method: "GET", headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(10_000), cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { ...invalid, message: "无法读取模型列表，请检查密钥及权限。" };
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
    const text = new Set<string>(), images = new Set<string>();
    for (const item of parsed.data.data) {
      if (image.safeParse(item).success) images.add(item.id);
      else if (item.api_type === undefined && item.billing_unit !== "image" && item.endpoint === undefined) text.add(item.id);
    }
    if ([...images].some((id) => text.has(id))) return invalid;
    return { status: "listed", message: "已读取模型列表", models: [...text], imageModels: [...images] };
  } catch (error) {
    return error instanceof SyntaxError ? invalid : unknown;
  }
}

export function ffImagePrice(prices: Readonly<Record<string, string>>, model: string): string | undefined {
  const price = Object.hasOwn(prices, model) ? prices[model] : undefined;
  return price && realMediaAmountSchema.safeParse(price).success && Number(price) > 0 ? price : undefined;
}

// Directory updates and test receipts share one write lock. Key changes invalidate drafts,
// but never rebind existing versions or silently use the other channel's secret.
function reconcile(doc: FeatureVaultDocument, vendor: FfImageChannel, record: FfApiRecord, rotated: boolean): void {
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
    slot.testedFingerprint = slot.testToken = slot.failureMessage = null;
    slot.draftStatus = slot.credentialRef ? "saved" : "blank";
  }
}

export class FfApiConnectionService {
  private readonly syncing = new Map<number, Promise<FfApiConnectionView>>();
  private readonly checkKey = randomBytes(32);
  // Only the successful candidate's directory and keyed digest survive the request, never the candidate key.
  private checked?: { tag: string; directory: Directory; at: number };
  private readonly field: "ffApi" | "ffApiImage";

  constructor(
    private readonly vault: FeatureConfigVault,
    private readonly fetchImpl?: typeof fetch,
    private readonly channel: FfImageChannel = "ff-api",
    private readonly prices: Readonly<Record<string, string>> = {},
  ) {
    this.field = channel === "ff-api" ? "ffApi" : "ffApiImage";
  }

  private render(record: FfApiRecord = blank): FfApiConnectionView {
    const { apiKey, revision, status, message, models, syncedAt } = record;
    const options = this.channel === "ff-api" ? writingModelOptions("ff-api", "ff-api", models) : [];
    const images = this.imageOptions(record);
    return { baseUrl: FF_API_BASE_URL, revision, keyConfigured: Boolean(apiKey), status, syncedAt,
      models: [...options, ...images], message: status === "listed" && !options.length && !images.length
        ? "已读取模型列表，当前密钥没有适用于此渠道的模型。" : message };
  }

  imageOptions(record?: FfApiRecord) {
    return (record?.status === "listed" ? record.imageModels ?? [] : []).map((id) => ({
      id, label: id, capability: "image" as const, imagePriceCny: ffImagePrice(this.prices, id),
    }));
  }

  async view(): Promise<FfApiConnectionView> {
    return this.render((await this.vault.read())[this.field]);
  }

  private async readDirectory(apiKey: string): Promise<Directory> {
    if (!this.fetchImpl) return { ...invalid, message: "当前环境未接通模型目录。" };
    const directory = await readModels(apiKey, this.fetchImpl);
    return this.channel === "ff-api-image" ? { ...directory, models: [] } : directory;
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
    return this.render({ ...record, ...directory, syncedAt: this.checked ? new Date(at).toISOString() : null });
  }

  async save(input: FfApiConnectionSave): Promise<FfApiConnectionView> {
    if (!ffApiConnectionSaveSchema.safeParse(input).success) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const doc = await this.vault.update((current) => {
      const record = { ...blank, revision: input.expectedRevision + 1,
        apiKey: input.secretAction === "replace" ? input.apiKey : null };
      if (input.secretAction === "replace") {
        const checked = this.checked;
        if (checked && Date.now() - checked.at < CHECK_VALID_MS && this.tag(input) === checked.tag) {
          Object.assign(record, checked.directory, { syncedAt: new Date(checked.at).toISOString() });
        } else if (this.channel === "ff-api-image" || input.requireCheck) {
          throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
        }
      }
      current[this.field] = record;
      reconcile(current, this.channel, record, true);
    }, { connection: this.field, ffApiRevision: input.expectedRevision });
    this.checked = undefined;
    return this.render(doc[this.field]);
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
      const next = { ...record, ...directory, revision: expectedRevision + 1,
        syncedAt: directory.status === "listed" ? new Date().toISOString() : null };
      current[this.field] = next;
      reconcile(current, this.channel, next, false);
    }, { connection: this.field, ffApiRevision: expectedRevision });
    return this.render(doc[this.field]);
  }
}
