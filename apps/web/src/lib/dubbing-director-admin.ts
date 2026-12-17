import { DUBBING_SAMPLE_TEXT, dubbingVoiceEditSchema, type DubbingStrategies, type DubbingVoiceEdit } from "@ai-drama/contracts";
import { withSession } from "./site-session";

export interface DirectorEngineCard {
  id: "kokoro" | "bailian";
  label: string;
  detail: string;
  ready: boolean;
  reason: string | null;
  voiceCount: number;
  current: boolean;
  local: boolean;
  priced: boolean;
  keyConfigured?: boolean;
  maxCallsPerDay?: number | null;
}
export interface DirectorVoiceRow extends DubbingVoiceEdit {
  provider: "kokoro" | "bailian";
  model: string;
  verified: boolean;
}
export interface DirectorAdminView {
  revision: number;
  defaultEngine: "kokoro" | "bailian" | null;
  engines: DirectorEngineCard[];
  strategies: DubbingStrategies;
  cost: { confirmBeforePaid: true; showBatchPreview: boolean; unavailable: "pause"; perTaskLimit: number };
  sampleText: string;
  videoUnderstanding: false;
  textModel: { configured: boolean; priced: boolean; provider: string | null; model: string | null };
  voices: DirectorVoiceRow[];
}

export class DirectorAdminError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request(path: string, method: string, body?: object) {
  const response = await withSession(globalThis.fetch.bind(globalThis))("/api/v1/admin/dubbing-director" + path, {
    method, credentials: "same-origin", cache: "no-store", redirect: "error",
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new DirectorAdminError(response.status, data?.error?.message || "操作没有完成。");
  return data;
}

export const dubbingDirectorAdmin = {
  read: () => request("", "GET") as Promise<DirectorAdminView>,
  save: (body: object) => request("/settings", "PUT", body) as Promise<{ revision: number }>,
  setDefault: (revision: number, engine: "kokoro" | "bailian") => request("/default", "POST", { revision, engine }) as Promise<{ revision: number }>,
  async saveVoice(revision: number, voice: DubbingVoiceEdit): Promise<{ revision: number }> {
    // adminView includes read-only provider, model and verification metadata.
    const { voiceId, name, gender, ageFeeling, traits, roles, description, enabled } = voice;
    const edit = dubbingVoiceEditSchema.safeParse({ voiceId, name, gender, ageFeeling, traits, roles, description, enabled });
    if (!edit.success) throw new DirectorAdminError(400, "请检查音色名称、描述和角色标签。");
    return request("/voices", "PUT", { revision, ...edit.data });
  },
  async preview(voiceId: string) {
    const response = await withSession(globalThis.fetch.bind(globalThis))("/api/v1/admin/dubbing-director/preview", {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { Accept: "audio/wav", "Content-Type": "application/json" },
      body: JSON.stringify({ voiceId }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new DirectorAdminError(response.status, data?.error?.message || "试听没有生成。");
    }
    return response.blob();
  },
};

export const EMPTY_STRATEGIES: DubbingStrategies = {
  recommend: true, visual: false, lockVoice: true, performance: true, oneClick: true,
};
export { DUBBING_SAMPLE_TEXT };
