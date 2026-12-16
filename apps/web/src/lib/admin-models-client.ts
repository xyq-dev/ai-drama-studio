import { FF_API_BASE_URL, WRITING_MODEL_CHANNELS, ffApiModelIdSchema } from "@ai-drama/contracts";
import type {
  FfApiConnectionView,
  FfApiConnectionSave,
  AdminVendorCheck,
  AdminVendorCheckResult,
  AdminVendorSave,
  AdminVendorView,
} from "@ai-drama/contracts";
import { withSession } from "./site-session";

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

function ffView(view: FfApiConnectionView) {
  checkRevision(view);
  if (
    view.baseUrl !== FF_API_BASE_URL ||
    !["listed", "not_synced", "failed", "unknown"].includes(view.status) ||
    (!view.keyConfigured && view.status === "listed") ||
    !Array.isArray(view.models) ||
    !view.models.every(
      (row) => row && typeof row.label === "string" && ffApiModelIdSchema.safeParse(row.id).success,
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
    ffApi: () => request<FfApiConnectionView>("/models/ff-api", "GET").then(ffView),
    saveFfApi: (update: FfApiConnectionSave) =>
      request<FfApiConnectionView>("/models/ff-api", "PUT", update).then(ffView),
    syncFfApi: (expectedRevision: number) =>
      request<FfApiConnectionView>("/models/ff-api/sync", "POST", { expectedRevision }).then(
        ffView,
      ),
    deepseek: () => request<AdminVendorView>("/models/vendors/deepseek", "GET").then(deepseekView),
    saveDeepseek: (update: AdminVendorSave) =>
      request<AdminVendorView>("/models/vendors/deepseek", "PUT", update).then(deepseekView),
    checkDeepseek: (snapshot: AdminVendorCheck) =>
      request<AdminVendorCheckResult>("/models/vendors/deepseek/check", "POST", snapshot),
  };
}
