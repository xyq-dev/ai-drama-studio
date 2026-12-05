import { z } from "zod";
import {
  FF_API_BASE_URL, ffApiConnectionSaveSchema, ffApiModelIdSchema, writingModelOptions,
  type FfApiConnectionSave, type FfApiConnectionView,
} from "@ai-drama/contracts";
import { FeatureVaultError, type FeatureConfigVault, type FfApiRecord, type FeatureVaultDocument } from "./feature-config-vault";

const blank: FfApiRecord = {
  apiKey: null, revision: 0, status: "not_synced", message: null, models: [], syncedAt: null,
};

function view(doc: FeatureVaultDocument): FfApiConnectionView {
  const { apiKey, revision, status, message, models, syncedAt } = doc.ffApi ?? blank;
  return { baseUrl: FF_API_BASE_URL, revision, keyConfigured: Boolean(apiKey),
    models: [...writingModelOptions("ff-api", "ff-api", models)], status, message, syncedAt };
}

type Directory = Pick<FfApiRecord, "status" | "message" | "models">;
const unknown: Directory = { status: "unknown", message: "结果未知，请稍后手动同步。", models: [] };
const invalid: Directory = { status: "failed", message: "模型目录格式不受支持，请核对 FF API。", models: [] };
const page = z.object({ data: z.array(z.object({ id: ffApiModelIdSchema })).max(256), has_more: z.literal(false).optional() });
const MAX_DIRECTORY_BYTES = 512 * 1024;

async function readModels(apiKey: string, fetchImpl: typeof fetch): Promise<Directory> {
  try {
    const response = await fetchImpl(FF_API_BASE_URL + "/models", {
      method: "GET", headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(10_000), cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { status: "failed", message: "无法读取模型列表，请检查通用密钥及权限。", models: [] };
      }
      if (response.status === 408 || response.status >= 500) return unknown;
      return { status: "failed", message: "模型目录请求被拒绝，请核对 FF API 配置。", models: [] };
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
    if (!parsed.success || parsed.data.data.some(({ id }) => id.includes(apiKey))) return invalid;
    const models = [...new Set(parsed.data.data.map(({ id }) => id))];
    return { status: "listed", message: models.length ? "已读取模型列表" : "已读取模型列表，当前密钥没有可用模型。", models };
  } catch (error) {
    return error instanceof SyntaxError ? invalid : unknown;
  }
}

// The saved connection and pending writing receipt share one write lock.
// Neither operation changes the model or credential assigned to a live version or task.
function invalidateDraft(doc: FeatureVaultDocument, rotated: boolean): void {
  const slot = doc.features.writing.slots["ff-api"];
  if (!slot || (!rotated && slot.model && doc.ffApi?.models.includes(slot.model))) return;
  if (rotated) slot.credentialRef = null;
  slot.testedFingerprint = slot.testToken = slot.failureMessage = null;
  slot.draftStatus = slot.credentialRef ? "saved" : "blank";
}

export class FfApiConnectionService {
  private readonly syncing = new Map<number, Promise<FfApiConnectionView>>();
  constructor(private readonly vault: FeatureConfigVault, private readonly fetchImpl?: typeof fetch) {}

  async view(): Promise<FfApiConnectionView> {
    return view(await this.vault.read());
  }

  async save(input: FfApiConnectionSave): Promise<FfApiConnectionView> {
    if (!ffApiConnectionSaveSchema.safeParse(input).success) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const doc = await this.vault.update((current) => {
      current.ffApi = { ...blank, revision: input.expectedRevision + 1,
        apiKey: input.secretAction === "replace" ? input.apiKey : null };
      invalidateDraft(current, true);
    }, { ffApiRevision: input.expectedRevision });
    return view(doc);
  }

  sync(expectedRevision: number): Promise<FfApiConnectionView> {
    const inflight = this.syncing.get(expectedRevision);
    if (inflight) return inflight;
    const promise = this.synchronize(expectedRevision).finally(() => this.syncing.delete(expectedRevision));
    this.syncing.set(expectedRevision, promise);
    return promise;
  }

  private async synchronize(expectedRevision: number): Promise<FfApiConnectionView> {
    const record = (await this.vault.read()).ffApi ?? blank;
    if (record.revision !== expectedRevision) throw new FeatureVaultError(409, "ADMIN_CONFIG_CONFLICT");
    if (!record.apiKey) throw new FeatureVaultError(400, "ADMIN_CONFIG_INVALID");
    const directory: Directory = this.fetchImpl
      ? await readModels(record.apiKey, this.fetchImpl)
      : { status: "failed", message: "当前环境未接通模型目录。", models: [] };
    const doc = await this.vault.update((current) => {
      current.ffApi = { ...record, ...directory, revision: expectedRevision + 1,
        syncedAt: directory.status === "listed" ? new Date().toISOString() : null };
      // Only a successful read with this exact credential can establish availability for its live versions.
      // A timeout or a new key says nothing about access to the existing credentials.
      if (directory.status === "listed") {
        const writing = current.features.writing;
        for (const version of [writing.live, writing.previousLive]) {
          if (version?.vendor !== "ff-api" || current.credentials[version.credentialRef] !== record.apiKey) continue;
          if (directory.models.includes(version.model)) delete version.modelUnavailable;
          else version.modelUnavailable = true;
        }
      }
      invalidateDraft(current, false);
    }, { ffApiRevision: expectedRevision });
    return view(doc);
  }
}
