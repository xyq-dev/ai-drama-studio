import { isBailianPlanKey, isBailianWorkspaceId, type BailianTtsAdminView } from "@ai-drama/contracts";
import { z } from "zod";
import type { ApiEnv } from "../config/env";
import { BailianSpeech, type BailianSpeechRuntime } from "../studio/bailian-speech";
import { isBailianTtsConfig, renderBailianTts } from "../studio/bailian-tts-transport";
import type { SpeechReservation } from "../studio/bailian-speech-budget";
import { AdminHttpError } from "./admin-auth";
import type { BailianTtsRecord, BailianTtsVault } from "./bailian-tts-vault";

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const credentials = z.object({ revision, workspaceId: z.string().min(1).max(63), apiKey: z.string().min(8).max(512).optional() }).strict();
const settings = z.object({ revision, recommendationEnabled: z.boolean(), generationEnabled: z.boolean(),
  maxCallsPerDay: z.number().int().min(1).max(10000) }).strict();
const activation = z.object({ revision, enabled: z.boolean() }).strict();
const trial = z.object({ revision, confirmed: z.literal(true) }).strict();
const directory = z.object({ success: z.literal(true), output: z.object({ models: z.array(z.object({ model: z.string().min(1) })).min(1) }) });
const profile = (value: BailianTtsRecord) => ({ apiKey: value.apiKey ?? "", workspaceId: value.workspaceId });
const badInput = () => new AdminHttpError(400, "ADMIN_CONFIG_INVALID");

export class BailianAdminError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

interface Options {
  vault: Pick<BailianTtsVault, "read" | "write">;
  env: ApiEnv;
  loginEnabled: boolean;
  reserveFor: (limit: number) => SpeechReservation;
  request?: typeof fetch;
}

/** Read only a single directory entry. A successful listing does not authorize synthesis. */
async function checkDirectory(config: { workspaceId: string; apiKey: string }, request: typeof fetch) {
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await request(`https://${config.workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/models?page_no=1&page_size=1`, {
      method: "GET", headers: { Authorization: "Bearer " + config.apiKey, Accept: "application/json" },
      redirect: "error", cache: "no-store", signal,
    });
    try {
      if ([400, 401, 403, 404].includes(response.status)) {
        throw new BailianAdminError(422, "BAILIAN_DIRECTORY_REJECTED", "百炼拒绝访问模型目录，请检查业务空间、密钥和权限。");
      }
      if (response.status !== 200 || response.redirected || !response.body) throw new Error();
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 256 * 1024) throw new Error();
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      directory.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      return { connected: true };
    } finally { void response.body?.cancel().catch(() => {}); }
  } catch (error) {
    if (error instanceof BailianAdminError) throw error;
  }
  throw new BailianAdminError(502, "BAILIAN_DIRECTORY_UNAVAILABLE", "无法确认模型目录连接，请稍后再试。");
}

export class BailianTtsAdminService {
  private readonly allowed: boolean;
  private readonly fallback: BailianTtsRecord;
  private trying = false;
  constructor(private readonly options: Options) {
    const { env, loginEnabled } = options;
    this.allowed = loginEnabled && (env.NODE_ENV !== "production" || env.BAILIAN_TTS_ALLOW_PRODUCTION === true);
    const workspaceId = env.BAILIAN_TTS_WORKSPACE_ID ?? "";
    const legacy = { workspaceId, apiKey: env.BAILIAN_TTS_API_KEY };
    const configured = isBailianTtsConfig(legacy);
    // Only the dedicated TTS environment is eligible before a first console save.
    this.fallback = {
      revision: 0, workspaceId: isBailianWorkspaceId(workspaceId) && !workspaceId.startsWith("sk-")
        && !(legacy.apiKey && workspaceId.includes(legacy.apiKey.toLowerCase())) ? workspaceId : "",
      apiKey: configured ? legacy.apiKey : null,
      enabled: configured && env.BAILIAN_TTS_ENABLED === true && this.allowed,
      recommendationEnabled: true, generationEnabled: true, maxCallsPerDay: env.BAILIAN_TTS_MAX_CALLS_PER_DAY ?? 100,
      verification: "untested", verifiedAt: null,
    };
  }

  private async read(expected?: number): Promise<BailianTtsRecord> {
    const value = await this.options.vault.read() ?? this.fallback;
    if (expected !== undefined && value.revision !== expected) throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
    return value;
  }

  private present(v: BailianTtsRecord): BailianTtsAdminView {
    return {
      revision: v.revision, workspaceId: v.workspaceId, keyConfigured: Boolean(v.apiKey),
      enabled: this.allowed && v.enabled, recommendationEnabled: v.recommendationEnabled, generationEnabled: v.generationEnabled,
      maxCallsPerDay: v.maxCallsPerDay, verification: v.verification, verifiedAt: v.verifiedAt,
      source: v.revision ? "console" : v.apiKey ? "environment" : "none", productionAllowed: this.allowed,
    };
  }

  async view() { return this.present(await this.read()); }

  async runtime(): Promise<BailianSpeechRuntime | null> {
    if (!this.allowed) return null;
    const v = await this.read();
    if (!v.enabled || !v.apiKey || (v.revision > 0 && v.verification !== "passed")) return null;
    return { ...profile(v), maxCallsPerDay: v.maxCallsPerDay, recommendationEnabled: v.recommendationEnabled,
      generationEnabled: v.generationEnabled };
  }

  private async candidate(raw: unknown) {
    const parsed = credentials.safeParse(raw);
    if (!parsed.success) throw badInput();
    const input = parsed.data;
    if (!isBailianWorkspaceId(input.workspaceId) || input.workspaceId.startsWith("sk-")) {
      throw new AdminHttpError(400, "ADMIN_CONFIG_BAILIAN_WORKSPACE_FORMAT");
    }
    if (input.apiKey && isBailianPlanKey(input.apiKey.toLowerCase())) throw new AdminHttpError(400, "ADMIN_CONFIG_BAILIAN_PLAN_KEY");
    const current = await this.read(input.revision);
    const next = { workspaceId: input.workspaceId, apiKey: input.apiKey ?? current.apiKey ?? "" };
    if (!isBailianTtsConfig(next) || /^\*+$/.test(next.apiKey)) throw badInput();
    return { current, next };
  }

  async check(raw: unknown) {
    const { next } = await this.candidate(raw);
    return checkDirectory(next, this.options.request ?? fetch);
  }

  private async commit(current: BailianTtsRecord, changes: Partial<BailianTtsRecord>) {
    const record = { ...current, ...changes, revision: current.revision + 1 };
    await this.options.vault.write(record);
    return record;
  }

  async save(raw: unknown) {
    const { current, next } = await this.candidate(raw);
    if (current.revision && current.workspaceId === next.workspaceId && current.apiKey === next.apiKey) return this.present(current);
    return this.present(await this.commit(current, { ...next, enabled: false, verification: "untested", verifiedAt: null }));
  }

  async settings(raw: unknown) {
    const parsed = settings.safeParse(raw);
    if (!parsed.success) throw badInput();
    const { revision, ...changes } = parsed.data;
    const current = await this.read(revision);
    if (!current.apiKey) throw badInput();
    if (!current.revision && current.enabled) throw new BailianAdminError(409, "BAILIAN_DISABLE_FIRST", "请先停用环境配置，再保存后台设置。");
    return this.present(await this.commit(current, changes));
  }

  private authorize() {
    if (!this.allowed) throw new BailianAdminError(403, "BAILIAN_PRODUCTION_BLOCKED", "服务器尚未授权百炼生产配音。");
  }

  async activate(raw: unknown) {
    const parsed = activation.safeParse(raw);
    if (!parsed.success) throw badInput();
    const { enabled, revision } = parsed.data;
    const current = await this.read(revision);
    if (enabled) {
      this.authorize();
      if (!current.apiKey || current.verification !== "passed") {
        throw new BailianAdminError(409, "BAILIAN_TRIAL_REQUIRED", "请先用当前密钥完成试音。");
      }
    }
    return this.present(await this.commit(current, { enabled }));
  }

  async trial(raw: unknown, key: string | undefined, signal?: AbortSignal): Promise<Buffer> {
    this.authorize();
    const parsed = trial.safeParse(raw);
    if (!parsed.success || !z.string().uuid().safeParse(key).success || signal?.aborted) throw badInput();
    if (this.trying) throw new BailianAdminError(409, "BAILIAN_SPEECH_BUSY", "正在试音，请勿重复提交。");
    this.trying = true;
    try {
      const current = await this.read(parsed.data.revision);
      if (!current.apiKey) throw badInput();
      if (current.enabled) throw new BailianAdminError(409, "BAILIAN_DISABLE_FIRST", "请先停用配音，再进行试音。");
      // CAS before dispatch fences concurrent clicks across processes. A crash leaves an unverified receipt.
      const pending = await this.commit(current, { verification: "unknown", verifiedAt: null });
      const engine = new BailianSpeech({
        reserve: this.options.reserveFor(current.maxCallsPerDay),
        render: (input, abort) => renderBailianTts(profile(current), input, abort, this.options.request ?? fetch),
      });
      const result = await engine.generate({ confirmed: true, sample: true, voiceId: "longanlingxin_v3.1" },
        { actorId: "server-owner", projectId: this.options.env.APP_WORKSPACE_ID, key }, signal);
      if (result.status === 200 && Buffer.isBuffer(result.body)) {
        await this.commit(pending, { verification: "passed", verifiedAt: new Date().toISOString() });
        return result.body;
      }
      const { error } = result.body as { error: { code: string; message: string } };
      if (error.code !== "BAILIAN_SPEECH_UNKNOWN") {
        await this.commit(pending, { verification: "failed" });
      }
      throw new BailianAdminError(result.status, error.code, error.message);
    } finally { this.trying = false; }
  }
}
