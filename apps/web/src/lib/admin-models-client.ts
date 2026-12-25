import { FF_API_BASE_URL, FF_API_CATALOG_TTL_MS, WRITING_MODEL_CHANNELS, ffApiModelIdSchema, writingQuotaViewSchema } from "@ai-drama/contracts";
import type {
  FfImageChannel,
  FfApiConnectionView,
  FfApiConnectionSave,
  AdminVendorCheck,
  AdminVendorCheckResult,
  AdminVendorSave,
  AdminVendorView,
  WritingQuotaUpdate,
} from "@ai-drama/contracts";
import { withSession } from "./site-session";

export type Gateway = FfImageChannel;

export function needsCatalogRefresh(syncedAt: string | null | undefined, models: FfApiConnectionView["models"]) {
  const age = Date.now() - Date.parse(syncedAt ?? "");
  return !Number.isFinite(age) || age < 0 || age >= FF_API_CATALOG_TTL_MS
    || (models.length > 0 && !models.some(row => row.pricing));
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    // Response messages are intentionally not rendered: provider secrets must never be reflected.
    super("Administrator request failed");
  }
}

function checkRevision(view: Pick<AdminVendorView, "keyConfigured" | "revision">) {
  if (
    !view ||
    typeof view.keyConfigured !== "boolean" ||
    !Number.isSafeInteger(view.revision) ||
    view.revision < 0
  ) {
    throw new AdminApiError(0, "INVALID_RESPONSE");
  }
}

function writingQuotaView(payload: unknown) {
  const result = writingQuotaViewSchema.safeParse(payload);
  if (!result.success) throw new AdminApiError(0, "INVALID_RESPONSE");
  return result.data;
}

function deepseekView(view: AdminVendorView) {
  checkRevision(view);
  if (
    view.vendor !== "deepseek" ||
    view.channel !== WRITING_MODEL_CHANNELS.deepseek.id ||
    !Array.isArray(view.models)
  ) {
    throw new AdminApiError(0, "INVALID_RESPONSE");
  }
  return view;
}

function ffView(view: FfApiConnectionView, checking = false) {
  checkRevision(view);
  if (
    view.baseUrl !== FF_API_BASE_URL ||
    !["listed", "not_synced", "failed", "unknown"].includes(view.status) ||
    (!checking && !view.keyConfigured && view.status === "listed") ||
    !Array.isArray(view.models) ||
    !view.models.every(
      (row) => row && typeof row.label === "string" && ffApiModelIdSchema.safeParse(row.id).success
        && (row.capability === undefined || row.capability === "image"),
    )
  ) {
    throw new AdminApiError(0, "INVALID_RESPONSE");
  }
  return view;
}

/**
 * The model console's API. Signing in and out is the site login (lib/site-session.ts); writes carry the site session's
 * CSRF token through withSession. There is no administrator token any more.
 */
export function createAdminModelsClient(fetchImpl?: FetchLike) {
  const send = withSession(fetchImpl ?? globalThis.fetch.bind(globalThis));
  async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await send(`/api/v1/admin${path}`, {
        method,
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new AdminApiError(0, "NETWORK_ERROR");
    }
    let payload: unknown = null;
    if (response.status !== 204) {
      try {
        payload = await response.json();
      } catch {
        /* A broken receipt is not success. */
      }
    }
    if (!response.ok) {
      const value = payload as { error?: { code?: unknown } } | null;
      const code = value?.error?.code;
      throw new AdminApiError(
        response.status,
        typeof code === "string" && /^[A-Z0-9_]{1,100}$/.test(code) ? code : "REQUEST_FAILED",
      );
    }
    if (response.status !== 204 && (!payload || typeof payload !== "object"))
      throw new AdminApiError(0, "INVALID_RESPONSE");
    return payload as T;
  }
  return {
    writingQuota: () => request("/models/writing-quota", "GET").then(writingQuotaView),
    saveWritingQuota: (update: WritingQuotaUpdate) =>
      request("/models/writing-quota", "PUT", update).then(writingQuotaView),
    ffApi: (channel: Gateway = "ff-api") =>
      request<FfApiConnectionView>(`/models/${channel}`, "GET").then(ffView),
    checkFfApi: (channel: Gateway, expectedRevision: number, apiKey: string) =>
      request<FfApiConnectionView>(`/models/${channel}/check`, "POST", {
        expectedRevision, secretAction: "replace", apiKey,
      }).then((view) => ffView(view, true)),
    saveFfApi: (update: FfApiConnectionSave, channel: Gateway = "ff-api") =>
      request<FfApiConnectionView>(`/models/${channel}`, "PUT", update).then(ffView),
    syncFfApi: (expectedRevision: number, channel: Gateway = "ff-api", ifStale = false) =>
      request<FfApiConnectionView>(`/models/${channel}/sync`, "POST", {
        expectedRevision, ...(ifStale && { ifStale: true }),
      }).then(ffView),
    deepseek: () => request<AdminVendorView>("/models/vendors/deepseek", "GET").then(deepseekView),
    saveDeepseek: (update: AdminVendorSave) =>
      request<AdminVendorView>("/models/vendors/deepseek", "PUT", update).then(deepseekView),
    checkDeepseek: (snapshot: AdminVendorCheck) =>
      request<AdminVendorCheckResult>("/models/vendors/deepseek/check", "POST", snapshot),
  };
}
