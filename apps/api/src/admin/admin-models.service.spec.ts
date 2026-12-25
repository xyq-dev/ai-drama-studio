import { WritingQuota } from "./writing-quota";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadApiEnv } from "../config/env";
import { adminBootstrap } from "./admin-bootstrap";
import { providerSetupState } from "@ai-drama/contracts";
import { AdminModelsService, initialModelSettings, managedProviderConfigs } from "./admin-models.service";
import { ModelConfigVault } from "./model-config-vault";

const CLAUDE_KEY = "sk-ant-api03-test-only-not-a-real-key-0123456789";

const base = {
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:55432/unused",
  REDIS_URL: "redis://127.0.0.1:56379", S3_ENDPOINT: "http://127.0.0.1:59000", S3_REGION: "us-east-1",
  S3_BUCKET: "test", S3_ACCESS_KEY_ID: "unused", S3_SECRET_ACCESS_KEY: "unused",
  APP_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
};
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture(extra: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "admin-runtime-"));
  await chmod(directory, 0o700);
  directories.push(directory);
  const env = loadApiEnv({ ...base, MODEL_ADMIN_ENABLED: "true",
    MODEL_ADMIN_MASTER_KEY: randomBytes(32).toString("hex"), MODEL_ADMIN_CONFIG_PATH: join(directory, "models.enc"),
    OPENAI_API_KEY: "sk-legacy-test-secret",
    TITLE_WRITING_OPENAI_MODELS: "approved-model", ...extra });
  const bootstrap = adminBootstrap(env)!;
  return { env, bootstrap };
}

describe("admin bootstrap boundary", () => {
  it("stays unconfigured by default and ignores .env bootstrap secrets", () => {
    const env = loadApiEnv(base, { MODEL_ADMIN_ENABLED: "true", MODEL_ADMIN_MASTER_KEY: "a".repeat(64), SITE_AUTH_PASSWORD_HASH: "file-hash" });
    expect(env.MODEL_ADMIN_MASTER_KEY).toBeUndefined();
    expect(env.SITE_AUTH_PASSWORD_HASH).toBeUndefined();
    expect(adminBootstrap(env)).toBeNull();
  });
  it("rejects incomplete, relative, repository-local and insecure production configurations without values", async () => {
    const { env } = await fixture();
    const cases = [
      { MODEL_ADMIN_MASTER_KEY: "secret-invalid" }, { MODEL_ADMIN_CONFIG_PATH: "relative.enc" },
      { MODEL_ADMIN_CONFIG_PATH: "/repo/source/key.enc" }, { MODEL_ADMIN_ENABLED: "yes" },
      { MODEL_ADMIN_CONFIG_PATH: "/repo/source/..private/key.enc" },
    ];
    for (const change of cases) {
      expect(() => adminBootstrap({ ...env, ...change }, "/repo/source")).toThrow("管理员配置尚未就绪。");
    }
  });
  it("no longer needs or reads the old administrator token: access is the site login", async () => {
    const { env } = await fixture();
    expect(adminBootstrap(env)?.enabled).toBe(true);
    const legacy = adminBootstrap({ ...env, MODEL_ADMIN_TOKEN: "admin-test-".repeat(5), MODEL_ADMIN_PUBLIC_ORIGIN: "https://drama.example.test" });
    expect(legacy).toEqual(adminBootstrap(env));
    expect(Object.keys(legacy!).sort()).toEqual(["enabled", "masterKey", "path"]);
  });
  it("does not silently discard vault settings when the admin UI is disabled", async () => {
    const { env } = await fixture();
    const config = adminBootstrap({ ...env, MODEL_ADMIN_ENABLED: "false" });
    expect(config?.enabled).toBe(false);
    expect(config?.path).toBe(env.MODEL_ADMIN_CONFIG_PATH);
    expect(() => adminBootstrap({ ...env, MODEL_ADMIN_ENABLED: "false", MODEL_ADMIN_MASTER_KEY: undefined })).toThrow();
  });
});

describe.skipIf(process.platform === "win32")("managed models runtime (real encrypted file, no DB/model calls)", () => {
  it("preserves existing encrypted profiles while removing them from configuration, runtime and all writes", async () => {
    const { env, bootstrap } = await fixture({ ANTHROPIC_API_KEY: CLAUDE_KEY, TITLE_WRITING_DEFAULT_PROVIDER: "anthropic" });
    const initial = initialModelSettings(env);
    initial.providers.anthropic = { ...initial.providers.anthropic, apiKey: CLAUDE_KEY, models: ["claude-opus-5-5"] };
    initial.providers.openai = { ...initial.providers.openai, apiKey: "old-openai-test-key", models: ["gpt-6-astra"] };
    initial.defaultProvider = "anthropic";
    const vault = await ModelConfigVault.open({ ...bootstrap, initial });
    await vault.saveVendor("bailian", { secretAction: "replace", model: "qwen4-max", expectedRevision: 0, channel: "bailian-cn", apiKey: "old-bailian-test-key" });
    await vault.saveMinimax({ expectedRevision: 0, apiKey: "old-minimax-test-key" });
    const saved = await readFile(bootstrap.path);
    const network = vi.fn<typeof fetch>();
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    expect((await service.vendors()).map(x => x.vendor)).toEqual(["deepseek"]);
    for (const view of [(await service.view()).saved, (await service.view()).active]) {
      expect(view.defaultProvider).toBeNull();
      expect(view.providers.map(p => p.providerKey)).toEqual(["deepseek"]);
    }
    const runtime = service.runtimeSettings();
    const providers = managedProviderConfigs(initial);
    for (const v of ["anthropic", "openai"] as const) {
      expect(runtime.providers[v]).toMatchObject({ apiKey: null, models: [] });
      expect(providers[v]).toEqual({ providerKey: v, ok: false, retired: true, models: [], missing: [] });
      await expect(service.updateProvider(v, { expectedRevision: 0, models: [], secretAction: "clear" })).rejects.toMatchObject({ status: 400 });
      await expect(service.updateLimits({ expectedRevision: 0, defaultProvider: v, maxCallsPerDay: 10, maxActiveRuns: 1 })).rejects.toMatchObject({ status: 400 });
    }
    for (const v of ["anthropic", "openai", "bailian"] as const) {
      const details = { expectedRevision: 0, model: "qwen4-max", channel: "bailian-cn" };
      await expect(service.vendor(v)).rejects.toMatchObject({ status: 400 });
      await expect(service.vendorSecret(v)).resolves.toBeNull();
      await expect(service.checkVendor(v, details)).rejects.toMatchObject({ status: 400 });
      await expect(service.saveVendor(v, { ...details, secretAction: "clear" })).rejects.toMatchObject({ status: 400 });
    }
    expect(network).not.toHaveBeenCalled();
    expect(await readFile(bootstrap.path)).toEqual(saved);
    await service.saveVendor("deepseek", { expectedRevision: 0, channel: "deepseek-direct", secretAction: "replace",
      model: "deepseek-v4-pro", apiKey: "synthetic-deepseek-key" });
    const stored = await vault.read();
    expect(stored.saved).toEqual(initial);
    expect(stored.vendors?.bailian?.apiKey).toBe("old-bailian-test-key");
    expect(stored.minimax?.apiKey).toBe("old-minimax-test-key");
    expect(JSON.stringify(await service.view())).not.toContain("old-");
  });

  it.each(["anthropic", "openai"] as const)("never promotes a standby DeepSeek key when the old default was %s", async (defaultProvider) => {
    const { env, bootstrap } = await fixture();
    const initial = initialModelSettings(env);
    initial.defaultProvider = defaultProvider;
    initial.providers[defaultProvider].apiKey = "old-default-provider-key";
    const standby = "synthetic-standby-deepseek-key";
    initial.providers.deepseek = { ...initial.providers.deepseek, apiKey: standby, models: ["deepseek-v4-pro"] };
    const vault = await ModelConfigVault.open({ ...bootstrap, initial });
    const before = await readFile(bootstrap.path);
    const open = () => AdminModelsService.open(env, bootstrap, async () => true);
    const service = await open();
    expect(service.runtimeSettings().providers.deepseek).toMatchObject({ apiKey: null, models: [] });
    expect(managedProviderConfigs(service.runtimeSettings()).deepseek.ok).toBe(false);
    expect(managedProviderConfigs(initial).deepseek.ok).toBe(false);
    const view = await service.view();
    for (const settings of [view.saved, view.active]) {
      expect(settings.defaultProvider).toBeNull();
      expect(settings.providers).toMatchObject([{ providerKey: "deepseek", ready: false }]);
    }
    expect(await service.vendor("deepseek")).toMatchObject({ keyConfigured: true, model: "deepseek-v4-pro" });
    expect(await service.vendorSecret("deepseek")).toBe(standby);
    expect(await readFile(bootstrap.path)).toEqual(before);
    expect((await vault.read()).active).toEqual(initial);
    await service.updateLimits({ expectedRevision: 0, defaultProvider: "deepseek", maxCallsPerDay: 30, maxActiveRuns: 1 });
    expect(managedProviderConfigs(service.runtimeSettings()).deepseek.ok).toBe(false);
    const restarted = await open();
    expect(restarted.runtimeSettings().defaultProvider).toBe("deepseek");
    expect(managedProviderConfigs(restarted.runtimeSettings()).deepseek.ok).toBe(true);
  });

  it("keeps the current provider frozen until restart, then clears without environment fallback", async () => {
    const { env, bootstrap } = await fixture();
    const idle = vi.fn(async () => true);
    const first = await AdminModelsService.open(env, bootstrap, idle);
    await first.updateProvider("deepseek", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: "synthetic-deepseek-key" });
    const applied = await AdminModelsService.open(env, bootstrap, idle);
    const changed = await applied.updateProvider("deepseek", { expectedRevision: 1, models: [], secretAction: "clear" });
    expect(changed.saved.providers[0]?.keyConfigured).toBe(false);
    expect(changed.active.providers[0]?.keyConfigured).toBe(true);
    expect(changed.pendingRestart).toBe(true);
    expect(managedProviderConfigs(applied.runtimeSettings()).deepseek.ok).toBe(true);
    const restarted = await AdminModelsService.open(env, bootstrap, idle);
    expect(managedProviderConfigs(restarted.runtimeSettings()).deepseek.ok).toBe(false);
    expect((await restarted.view()).pendingRestart).toBe(false);
    expect((await restarted.view()).titleWriting.enabled).toBe(false);
    expect(JSON.stringify(changed)).not.toContain("synthetic-deepseek-key");
    expect(await readFile(bootstrap.path, "utf8")).not.toContain("synthetic-deepseek-key");
  });
  it("applies the rolling rule independently of a pending provider revision", async () => {
    const { env, bootstrap } = await fixture();
    const service = await AdminModelsService.open(env, bootstrap, async () => true);
    const staged = { expectedRevision: 0, defaultProvider: null, maxCallsPerDay: 8, maxActiveRuns: 2 };
    await service.updateLimits(staged);
    const original = await readFile(bootstrap.path);
    const initial = { mode: "fixed" as const, maxCallsPerDay: 30, maxActiveRuns: 1, warningPercent: 80 as const };
    service.writingQuota = new WritingQuota(bootstrap, base.APP_WORKSPACE_ID, initial,
      async () => ({ asOf: new Date().toISOString(), used: 27, activeRuns: 1, nextReleaseAt: null, nextReleaseCount: 0,
        readyAt: null, breakdown: [{ kind: "auto_creation", count: 27 }] }), async () => null);
    expect((await service.view()).saved.maxCallsPerDay).toBe(8);
    await service.writingQuota.save({ ...initial, expectedRevision: 0, mode: "unlimited", maxActiveRuns: 3 }, "admin");
    expect(await service.view()).toMatchObject({ savedRevision: 1, activeRevision: 0, pendingRestart: true,
      active: { maxActiveRuns: 3, writingQuotaMode: "unlimited" } });
    await expect(service.updateLimits({ ...staged, expectedRevision: 1 })).rejects.toMatchObject({ status: 409 });
    expect(await readFile(bootstrap.path)).toEqual(original);
  });

  it("defers activation for running jobs, including limit changes; needs a later restart to apply", async () => {
    const { env, bootstrap } = await fixture();
    const first = await AdminModelsService.open(env, bootstrap, async () => true);
    await first.updateLimits({ expectedRevision: 0, defaultProvider: null, maxCallsPerDay: 8, maxActiveRuns: 2 });
    const busy = await AdminModelsService.open(env, bootstrap, async () => false);
    expect(busy.runtimeSettings().maxCallsPerDay).toBe(30);
    expect(busy.runtimeSettings().maxActiveRuns).toBe(1);
    expect((await busy.view()).activationDeferred).toBe(true);
    expect((await busy.view()).saved.maxCallsPerDay).toBe(8);
    const next = await AdminModelsService.open(env, bootstrap, async () => true);
    expect(next.runtimeSettings().maxCallsPerDay).toBe(8);
    expect(next.runtimeSettings().defaultProvider).toBeNull();
  });
  it("does not apply a pending config if checking running tasks fails", async () => {
    const { env, bootstrap } = await fixture();
    const first = await AdminModelsService.open(env, bootstrap, async () => true);
    await first.updateLimits({ expectedRevision: 0, defaultProvider: null, maxCallsPerDay: 8, maxActiveRuns: 1 });
    await expect(AdminModelsService.open(env, bootstrap, async () => { throw new Error("database unavailable"); })).rejects.toThrow();
    expect((await first.view()).activeRevision).toBe(0);
  });
  it("DeepSeek key save: official models are filled in, the current default writing provider is left unchanged, and nothing else changes", async () => {
    const { env, bootstrap } = await fixture({ ANTHROPIC_API_KEY: CLAUDE_KEY, TITLE_WRITING_DEFAULT_PROVIDER: "anthropic" });
    const open = () => AdminModelsService.open(env, bootstrap, async () => true);
    let service = await open();
    const key = "fake-deepseek-service-key-0123456789";
    const before = await service.view();
    expect(before.saved.defaultProvider).toBeNull();
    let view = await service.updateProvider("deepseek", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: key });
    const deepseekOf = (which: "saved" | "active") => view[which].providers.find((item) => item.providerKey === "deepseek")!;
    expect(deepseekOf("saved")).toMatchObject({ keyConfigured: true, models: ["deepseek-flash", "deepseek-v4-pro"], baseUrl: "https://api.deepseek.com/chat/completions", ready: true });
    expect(deepseekOf("saved")).not.toHaveProperty("workspaceId");
    // Saving the vendor key must not switch the writing provider; 功能配置 → 编剧 is the enablement path.
    expect(view.saved.defaultProvider).toBeNull();
    // Saved is not applied: the running configuration stays until the restart.
    expect(view).toMatchObject({ pendingRestart: true, savedRevision: 1, activeRevision: 0 });
    expect(view.active.defaultProvider).toBeNull();
    expect(deepseekOf("active")).toMatchObject({ keyConfigured: false, ready: false });
    expect(providerSetupState(view, "deepseek").state).toBe("pending_restart");
    expect(JSON.stringify(view)).not.toContain(key);
    expect(view.saved.providers.map(p => p.providerKey)).toEqual(["deepseek"]);
    service = await open();
    view = await service.view();
    expect(view).toMatchObject({ pendingRestart: false, activeRevision: 1 });
    expect(view.active.defaultProvider).toBeNull();
    expect(managedProviderConfigs(service.runtimeSettings()).deepseek).toEqual({ providerKey: "deepseek", ok: true,
      url: "https://api.deepseek.com/chat/completions", apiKey: key, models: ["deepseek-flash", "deepseek-v4-pro"], missing: [], workspaceId: null });
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic).toMatchObject({ ok: false, retired: true });
  });

  it("refuses a DeepSeek key that cannot be one before anything is written, and a DeepSeek default without a key", async () => {
    const { env, bootstrap } = await fixture();
    const service = await AdminModelsService.open(env, bootstrap, async () => true);
    const before = await readFile(bootstrap.path);
    for (const apiKey of ["short-key", "fake-deepseek-key-with-\u5bc6-0123", `${"x".repeat(257)}`]) {
      await expect(service.updateProvider("deepseek", { expectedRevision: 0, models: [], secretAction: "replace", apiKey }))
        .rejects.toMatchObject({ status: 400, code: "ADMIN_CONFIG_DEEPSEEK_KEY_FORMAT" });
    }
    await expect(service.updateLimits({ expectedRevision: 0, defaultProvider: "deepseek", maxCallsPerDay: 30, maxActiveRuns: 1 }))
      .rejects.toMatchObject({ status: 400 });
    expect(await readFile(bootstrap.path)).toEqual(before);
  });

  it("never seeds DeepSeek from the environment: a key left from before the retirement is not read, and a DeepSeek default waits for a key", async () => {
    const { env, bootstrap } = await fixture({ DEEPSEEK_API_KEY: "fake-old-deepseek-env-key-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "deepseek-chat",
      TITLE_WRITING_DEFAULT_PROVIDER: "deepseek" });
    const service = await AdminModelsService.open(env, bootstrap, async () => true);
    const view = await service.view();
    expect(view.saved.defaultProvider).toBeNull();
    expect(view.saved.providers.find((item) => item.providerKey === "deepseek")).toMatchObject({ keyConfigured: false, models: [], ready: false });
    expect(managedProviderConfigs(service.runtimeSettings()).deepseek).toMatchObject({ ok: false, missing: ["DEEPSEEK_API_KEY"] });
    expect(providerSetupState(view, "deepseek").state).toBe("key_missing");
  });

  it("cannot enable production calls by configuring a valid provider", async () => {
    const { env, bootstrap } = await fixture({ NODE_ENV: "production", TITLE_WRITING_ENABLED: "true" });
    const service = await AdminModelsService.open(env, bootstrap, async () => true);
    expect((await service.view()).titleWriting).toMatchObject({ enabled: false, productionBlocked: true });
  });
});

describe("supplier model selections and catalog checks", () => {
  it("rejects cross-channel models and workspace fields before any network calls or writes", async () => {
    const { env, bootstrap } = await fixture();
    const network = vi.fn<typeof fetch>();
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const save = { expectedRevision: 0, channel: "deepseek-direct", secretAction: "keep" as const, model: "deepseek-v4-pro" };
    for (const patch of [{ channel: "bailian-cn" }, { model: "gpt-6-luna" }, { model: "qwen-plus" },
      { workspaceAction: "replace" as const, workspaceId: "test" }]) {
      await expect(service.saveVendor("deepseek", { ...save, ...patch })).rejects.toMatchObject({ status: 400 });
    }
    expect((await service.vendor("deepseek")).revision).toBe(0);
    expect(network).not.toHaveBeenCalled();
  });

  it("deduplicates a pending GET and discards its response when a key rotates", async () => {
    const { env, bootstrap } = await fixture();
    let finish!: (response: Response) => void;
    const network = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const selection = { channel: "deepseek-direct", model: "deepseek-v4-pro" };
    await service.saveVendor("deepseek", { ...selection, secretAction: "replace", apiKey: "synthetic-initial-key", expectedRevision: 0 });
    const check = { ...selection, expectedRevision: 1 };
    const pair = Promise.allSettled([service.checkVendor("deepseek", check), service.checkVendor("deepseek", check)]);
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1));
    expect(network).toHaveBeenCalledWith("https://api.deepseek.com/models", expect.objectContaining({
      method: "GET", redirect: "error", headers: { accept: "application/json", authorization: "Bearer synthetic-initial-key" },
    }));
    await service.saveVendor("deepseek", { ...check, secretAction: "replace", apiKey: "synthetic-rotated-key" });
    finish(Response.json({ data: [{ id: check.model }] }));
    for (const result of await pair) expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    await expect(service.checkVendor("deepseek", check)).rejects.toMatchObject({ status: 409 });
    expect(network).toHaveBeenCalledTimes(1);
    network.mockResolvedValueOnce(Response.json({ data: [{ id: check.model }] }));
    expect(await service.checkVendor("deepseek", { ...check, expectedRevision: 2 })).toEqual({
      vendor: "deepseek", revision: 2, ...selection, status: "listed", message: "已读取模型列表",
    });
    expect(network.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization: "Bearer synthetic-rotated-key" });
  });
});
