import { isBailianWorkspaceId, type BailianTtsAdminView } from "@ai-drama/contracts";
import { withSession } from "./site-session";

type Credentials = { revision: number; workspaceId: string; apiKey?: string };
type Settings = Pick<BailianTtsAdminView, "revision" | "generationEnabled" | "recommendationEnabled" | "maxCallsPerDay">;
const endpoint = "/api/v1/admin/bailian-tts";

export class BailianAdminError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

async function request(path = "", method = "GET", body?: object) {
  const trial = path === "/trial";
  const response = await withSession(globalThis.fetch.bind(globalThis))(endpoint + path, {
    method, credentials: "same-origin", cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(trial ? 70_000 : 20_000),
    headers: {
      Accept: trial ? "audio/wav" : "application/json",
      ...(body && { "Content-Type": "application/json" }),
      ...(trial && { "Idempotency-Key": crypto.randomUUID() }),
    },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const reason = await response.json().catch(() => null);
    const code = reason?.error?.code;
    throw new BailianAdminError(response.status, typeof code === "string" && /^[A-Z0-9_]{1,100}$/.test(code) ? code : "UNKNOWN");
  }
  return response;
}

async function snapshot(response: Response): Promise<BailianTtsAdminView> {
  const data = await response.json() as BailianTtsAdminView;
  if (!data || typeof data !== "object" || "apiKey" in data
    || !Number.isSafeInteger(data.revision) || data.revision < 0
    || typeof data.workspaceId !== "string" || (data.workspaceId && (!isBailianWorkspaceId(data.workspaceId) || data.workspaceId.startsWith("sk-")))
    || !Number.isInteger(data.maxCallsPerDay) || data.maxCallsPerDay < 1 || data.maxCallsPerDay > 10_000
    || ![data.keyConfigured, data.enabled, data.recommendationEnabled, data.generationEnabled, data.productionAllowed].every(x => typeof x === "boolean")
    || !["untested", "passed", "failed", "unknown"].includes(data.verification)
    || !["none", "environment", "console"].includes(data.source))
    throw new BailianAdminError(502, "INVALID_RESPONSE");
  return data;
}

export const bailianAdmin = {
  read: () => request().then(snapshot),
  saveCredentials: (input: Credentials) => request("/credentials", "PUT", input).then(snapshot),
  async check(input: Credentials) {
    const response = await request("/check", "POST", input);
    if ((await response.json())?.connected !== true) throw new BailianAdminError(502, "INVALID_RESPONSE");
  },
  saveSettings: (input: Settings) => request("/settings", "PUT", input).then(snapshot),
  activate: (revision: number, enabled: boolean) => request("/activation", "POST", { revision, enabled }).then(snapshot),
  async trial(revision: number) {
    const response = await request("/trial", "POST", { revision, confirmed: true });
    if (response.headers.get("Content-Type")?.split(";")[0]?.trim() !== "audio/wav")
      throw new BailianAdminError(502, "INVALID_RESPONSE");
    const wav = await response.blob();
    if (wav.size <= 44 || await wav.slice(0, 4).text() !== "RIFF" || await wav.slice(8, 12).text() !== "WAVE")
      throw new BailianAdminError(502, "INVALID_RESPONSE");
    return wav;
  },
};
