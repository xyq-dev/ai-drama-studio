import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadApiEnv } from "../config/env";
import { adminBootstrap } from "./admin-bootstrap";
import { claudeSetupState, providerSetupState } from "@ai-drama/contracts";
import { AdminModelsService, managedProviderConfigs } from "./admin-models.service";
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
  it.each([
    ["storyboard", "qwen-image-3.0"],
    ["video", "wan2.6-i2v-flash"],
    ["voice", "qwen3-tts-flash"],
  ] as const)("checks only the %s credential and its exact model by metadata GET", async (kind, model) => {
    const { env, bootstrap } = await fixture();
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      success: true, output: { permissions: [{ model, permissions: { inference: true } }] },
    }));
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const apiKey = kind === "voice" ? "sk-synthetic-speech" : "sk-synthetic-media";
    const workspaceId = "llm-fixture";
    // Only a legacy, unscoped image/video profile may supply its workspace for this check alone.
    const read = vi.fn(async () => ({ revision: 4, apiKey, workspaceId: kind === "voice" ? workspaceId : null }));
    const result = await service.checkBailianMedia({ kind, expectedRevision: 4, workspaceId }, read);
    expect(read.mock.calls).toEqual([[kind], [kind]]);
    expect(result).toEqual({ revision: 4, model, status: "listed" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(network).toHaveBeenCalledWith(
      "https://llm-fixture.cn-beijing.maas.aliyuncs.com/api/v1/models/permissions?model=" + model + "&authorization_scope=AUTHORIZED&action=INFERENCE",
      expect.objectContaining({ method: "GET", redirect: "error", cache: "no-store",
        headers: expect.objectContaining({ authorization: "Bearer " + apiKey }) }),
    );
  });

  it("blocks stale, unconfigured or mismatched media checks and discards evidence after rotation", async () => {
    const { env, bootstrap } = await fixture();
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      success: true, output: { permissions: [{ model: "qwen3-tts-flash", permissions: { inference: true } }] },
    }));
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const input = { kind: "voice", expectedRevision: 1, workspaceId: "llm-voice" } as const;
    const saved = { revision: 1, apiKey: "sk-synthetic-speech", workspaceId: input.workspaceId };
    for (const patch of [{ revision: 2 }, { workspaceId: "llm-other" }]) {
      await expect(service.checkBailianMedia(input, async () => ({ ...saved, ...patch }))).rejects.toMatchObject({ status: 409 });
    }
    for (const patch of [{ apiKey: null }, { workspaceId: null }, { apiKey: input.workspaceId }]) {
      await expect(service.checkBailianMedia(input, async () => ({ ...saved, ...patch }))).rejects.toMatchObject({ status: 400 });
    }
    expect(network).not.toHaveBeenCalled();
    const rotated = vi.fn().mockResolvedValueOnce(saved).mockResolvedValue({ ...saved, apiKey: "sk-synthetic-rotated" });
    await expect(service.checkBailianMedia(input, rotated)).rejects.toMatchObject({ code: "ADMIN_CONFIG_CONFLICT" });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("makes only explicitly managed channel credentials available to other feature drafts and respects clear", async () => {
    const { env, bootstrap } = await fixture();
    const svc = await AdminModelsService.open(env, bootstrap, async () => true);
    expect(await svc.vendorSecret("openai")).toBeTruthy();
    expect(await svc.savedChannelSecret("openai")).toBeUndefined();
    const body = { channel: "openai-direct", model: null } as const;
    const apiKey = "fixture-shared-not-a-credential";
    const saved = await svc.saveVendor("openai", { ...body, expectedRevision: 0, secretAction: "replace", apiKey });
    expect(await svc.vendorSecret("openai")).toBe(apiKey);
    expect(await svc.savedChannelSecret("openai")).toBe(apiKey);
    expect(await svc.savedChannelSecret("bailian")).toBeUndefined();
    await svc.saveVendor("openai", { ...body, expectedRevision: saved.revision, secretAction: "clear" });
    expect(await svc.savedChannelSecret("openai")).toBeNull();
    expect(svc.runtimeSettings().providers.openai.apiKey).not.toBe(apiKey);
  });

  it("stores a MiniMax draft credential encrypted without changing active settings across restart", async () => {
    const { env, bootstrap } = await fixture();
    const fetchImpl = vi.fn<typeof fetch>();
    const open = () => AdminModelsService.open(env, bootstrap, async () => true, undefined, null, fetchImpl);
    const svc = await open();
    const original = svc.runtimeSettings();
    const apiKey = "fixture-minimax-not-a-credential";
    expect(await svc.minimax()).toEqual({ revision: 0, keyConfigured: false });
    expect(await svc.saveMinimax({ expectedRevision: 0, apiKey })).toEqual({ revision: 1, keyConfigured: true });
    await expect(svc.saveMinimax({ expectedRevision: 0, apiKey: "stale-edit" })).rejects.toMatchObject({ status: 409 });
    expect(await readFile(bootstrap.path, "utf8")).not.toContain(apiKey);
    const reopened = await open();
    expect(await reopened.savedChannelSecret("minimax")).toBe(apiKey);
    expect(await reopened.minimax()).toEqual({ revision: 1, keyConfigured: true });
    expect(reopened.runtimeSettings()).toEqual(original);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the current provider frozen until restart, then clears without environment fallback", async () => {
    const { env, bootstrap } = await fixture();
    const idle = vi.fn(async () => true);
    const first = await AdminModelsService.open(env, bootstrap, idle);
    const changed = await first.updateProvider("openai", { expectedRevision: 0, models: ["approved-model"], secretAction: "clear" });
    expect(changed.saved.providers.find((item) => item.providerKey === "openai")?.keyConfigured).toBe(false);
    expect(changed.active.providers.find((item) => item.providerKey === "openai")?.keyConfigured).toBe(true);
    expect(changed.pendingRestart).toBe(true);
    expect(managedProviderConfigs(first.runtimeSettings()).openai.ok).toBe(true);
    const restarted = await AdminModelsService.open(env, bootstrap, idle);
    expect(managedProviderConfigs(restarted.runtimeSettings()).openai.ok).toBe(false);
    expect((await restarted.view()).pendingRestart).toBe(false);
    expect((await restarted.view()).titleWriting.enabled).toBe(false);
    expect(JSON.stringify(changed)).not.toContain("sk-legacy-test-secret");
    expect(await readFile(bootstrap.path, "utf8")).not.toContain("sk-legacy-test-secret");
  });
  it("defers activation for running jobs, including limit changes; needs a later restart to apply", async () => {
    const { env, bootstrap } = await fixture();
    const first = await AdminModelsService.open(env, bootstrap, async () => true);
    await first.updateLimits({ expectedRevision: 0, defaultProvider: "openai", maxCallsPerDay: 8, maxActiveRuns: 2 });
    const busy = await AdminModelsService.open(env, bootstrap, async () => false);
    expect(busy.runtimeSettings().maxCallsPerDay).toBe(30);
    expect(busy.runtimeSettings().maxActiveRuns).toBe(1);
    expect((await busy.view()).activationDeferred).toBe(true);
    expect((await busy.view()).saved.maxCallsPerDay).toBe(8);
    const next = await AdminModelsService.open(env, bootstrap, async () => true);
    expect(next.runtimeSettings().maxCallsPerDay).toBe(8);
    expect(next.runtimeSettings().defaultProvider).toBe("openai");
  });
  it("does not apply a pending config if checking running tasks fails", async () => {
    const { env, bootstrap } = await fixture();
    const first = await AdminModelsService.open(env, bootstrap, async () => true);
    await first.updateLimits({ expectedRevision: 0, defaultProvider: null, maxCallsPerDay: 8, maxActiveRuns: 1 });
    await expect(AdminModelsService.open(env, bootstrap, async () => { throw new Error("database unavailable"); })).rejects.toThrow();
    expect((await first.view()).activeRevision).toBe(0);
  });
  it("a Claude key alone is a complete setup: default model, Claude as default, applied only after a restart", async () => {
    const { env, bootstrap } = await fixture({ TITLE_WRITING_ENABLED: "true" });
    const storage = vi.fn(async () => ({ titleWriting: true, claude: true, candidates: false }));
    const first = await AdminModelsService.open(env, bootstrap, async () => true, { enabled: true, productionBlocked: false, siteOperator: true }, storage);
    expect(claudeSetupState(await first.view()).state).toBe("key_missing");
    const saved = await first.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: CLAUDE_KEY });
    const claude = saved.saved.providers.find((item) => item.providerKey === "anthropic")!;
    expect(claude).toMatchObject({ keyConfigured: true, models: ["claude-opus-5-5"], ready: true });
    expect(saved.saved.defaultProvider).toBe("anthropic");
    // Saved is not applied: the running API still has no Claude, and the console says so.
    expect(saved.pendingRestart).toBe(true);
    expect(claudeSetupState(saved).state).toBe("pending_restart");
    expect(JSON.stringify(saved)).not.toContain(CLAUDE_KEY);
    expect(await readFile(bootstrap.path, "utf8")).not.toContain(CLAUDE_KEY);
    // OpenAI is untouched: its key and models stay as they were.
    expect(saved.saved.providers.find((item) => item.providerKey === "openai")).toMatchObject({ keyConfigured: true, models: ["approved-model"] });
    const restarted = await AdminModelsService.open(env, bootstrap, async () => true, { enabled: true, productionBlocked: false, siteOperator: true }, storage);
    const view = await restarted.view();
    expect(managedProviderConfigs(restarted.runtimeSettings()).anthropic).toMatchObject({ ok: true, models: ["claude-opus-5-5"] });
    expect(restarted.runtimeSettings().defaultProvider).toBe("anthropic");
    expect(view.storage).toEqual({ titleWriting: true, claude: true, candidates: false });
    expect(claudeSetupState(view)).toEqual({ state: "migration_missing", migrations: ["20261016000200_writing_candidate"] });
    storage.mockResolvedValue({ titleWriting: true, claude: true, candidates: true });
    expect(claudeSetupState(await restarted.view()).state).toBe("ready");
  });
  it("refuses anything but a Claude Console API key before saving, naming the wrong credential kind apart from a bad format", async () => {
    const { env, bootstrap } = await fixture();
    const service = await AdminModelsService.open(env, bootstrap, async () => true);
    for (const apiKey of ["sk-ant-oat01-claude-code-oauth-token-abcdef", "sk-ant-ort01-claude-code-refresh-token-abc", "sk-ant-admin01-admin-key-abcdefghij",
      "sk-ant-sid01-browser-session-abcdefgh", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2ln"]) {
      await expect(service.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey })).rejects.toMatchObject({ code: "ADMIN_CONFIG_KEY_KIND", status: 400 });
    }
    for (const apiKey of ["sk-proj-openai-like-key-abcdef", "sk-ant-unknownkind-abcdefghij", "stub-not-a-provider-key-0123"]) {
      await expect(service.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey })).rejects.toMatchObject({ code: "ADMIN_CONFIG_KEY_FORMAT", status: 400 });
    }
    expect((await service.view()).savedRevision).toBe(0);
    await service.updateLimits({ expectedRevision: 0, defaultProvider: "openai", maxCallsPerDay: 30, maxActiveRuns: 1 });
    const saved = await service.updateProvider("anthropic", { expectedRevision: 1, models: ["claude-sonnet-5-5"], secretAction: "replace", apiKey: CLAUDE_KEY });
    expect(saved.saved.defaultProvider).toBe("openai");
    expect(saved.saved.providers.find((item) => item.providerKey === "anthropic")?.models).toEqual(["claude-sonnet-5-5"]);
  });
  it("personal (sk-ant-usr) and service account (sk-ant-svc) keys go input → encrypted file → restart → runtime config unchanged", async () => {
    for (const apiKey of ["sk-ant-usr-fake-personal-key-for-tests-only", "sk-ant-svc-fake-service-key-for-tests-only"]) {
      const { env, bootstrap } = await fixture({ TITLE_WRITING_ENABLED: "true" });
      const first = await AdminModelsService.open(env, bootstrap, async () => true, { enabled: true, productionBlocked: false, siteOperator: true });
      const saved = await first.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey });
      expect(saved.saved.providers.find((item) => item.providerKey === "anthropic")).toMatchObject({ keyConfigured: true, models: ["claude-opus-5-5"], ready: true, workspaceId: null });
      expect(claudeSetupState(saved).state).toBe("pending_restart");
      expect(JSON.stringify(saved)).not.toContain(apiKey);
      expect(await readFile(bootstrap.path, "utf8")).not.toContain(apiKey);
      const restarted = await AdminModelsService.open(env, bootstrap, async () => true, { enabled: true, productionBlocked: false, siteOperator: true });
      // The key reaches the runtime byte for byte: never trimmed, rewritten or re-routed.
      expect(managedProviderConfigs(restarted.runtimeSettings()).anthropic).toEqual({ providerKey: "anthropic", ok: true,
        url: "https://api.anthropic.com/v1/messages", apiKey, models: ["claude-opus-5-5"], missing: [], workspaceId: null });
      expect((await restarted.view()).pendingRestart).toBe(false);
    }
  });
  it("an optional workspace id: saved with the key, applied on restart, kept with the key, dropped with a new key, cleared on request", async () => {
    const { env, bootstrap } = await fixture({ TITLE_WRITING_ENABLED: "true" });
    const usr = "sk-ant-usr-fake-personal-key-for-tests-only";
    const svc = "sk-ant-svc-fake-service-key-for-tests-only";
    const workspace = "wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ";
    const open = () => AdminModelsService.open(env, bootstrap, async () => true, { enabled: true, productionBlocked: false, siteOperator: true });
    const claudeOf = (view: Awaited<ReturnType<AdminModelsService["view"]>>, side: "saved" | "active") =>
      view[side].providers.find((item) => item.providerKey === "anthropic")!;
    let service = await open();
    await expect(service.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: usr,
      workspaceAction: "replace", workspaceId: "default" })).rejects.toMatchObject({ code: "ADMIN_CONFIG_WORKSPACE_FORMAT", status: 400 });
    await expect(service.updateProvider("openai", { expectedRevision: 0, models: ["approved-model"], secretAction: "keep",
      workspaceAction: "replace", workspaceId: workspace })).rejects.toMatchObject({ code: "ADMIN_CONFIG_INVALID" });
    expect((await service.view()).savedRevision).toBe(0);
    let view = await service.updateProvider("anthropic", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: usr,
      workspaceAction: "replace", workspaceId: workspace });
    expect(claudeOf(view, "saved").workspaceId).toBe(workspace);
    // Saved, not applied: the running configuration still sends no workspace.
    expect(claudeOf(view, "active").workspaceId).toBeNull();
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic.ok).toBe(false);
    service = await open();
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic).toMatchObject({ ok: true, apiKey: usr, workspaceId: workspace });
    // Models changed with the key kept: the workspace stays.
    view = await service.updateProvider("anthropic", { expectedRevision: 1, models: ["claude-opus-5-5", "claude-sonnet-5-5"], secretAction: "keep" });
    expect(claudeOf(view, "saved").workspaceId).toBe(workspace);
    // A new key without a workspace never inherits the previous key's one.
    view = await service.updateProvider("anthropic", { expectedRevision: 2, models: [], secretAction: "replace", apiKey: svc });
    expect(claudeOf(view, "saved").workspaceId).toBeNull();
    // Only the workspace, with the saved key kept; then cleared on request.
    view = await service.updateProvider("anthropic", { expectedRevision: 3, models: ["claude-opus-5-5"], secretAction: "keep", workspaceAction: "replace", workspaceId: workspace });
    expect(claudeOf(view, "saved")).toMatchObject({ keyConfigured: true, workspaceId: workspace });
    view = await service.updateProvider("anthropic", { expectedRevision: 4, models: ["claude-opus-5-5"], secretAction: "keep", workspaceAction: "clear" });
    expect(claudeOf(view, "saved").workspaceId).toBeNull();
    expect(JSON.stringify(view)).not.toContain(svc);
    service = await open();
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic).toMatchObject({ ok: true, apiKey: svc, workspaceId: null });
    // With no workspace the stored provider entry has exactly the fields an older release reads (rollback stays possible).
    const vault = await ModelConfigVault.open({ path: bootstrap.path, masterKey: bootstrap.masterKey, initial: { revision: 0, defaultProvider: null,
      maxCallsPerDay: 30, maxActiveRuns: 1, providers: { openai: { apiKey: null, baseUrl: "https://api.openai.com/v1/responses", models: [] },
        anthropic: { apiKey: null, baseUrl: "https://api.anthropic.com/v1/messages", models: [] },
        deepseek: { apiKey: null, baseUrl: "https://api.deepseek.com/chat/completions", models: [] } } } });
    const stored = await vault.read();
    for (const settings of [stored.saved, stored.active]) {
      expect(Object.keys(settings.providers.anthropic).sort()).toEqual(["apiKey", "baseUrl", "models"]);
      expect(Object.keys(settings.providers.openai).sort()).toEqual(["apiKey", "baseUrl", "models"]);
    }
  });
  it("a workspace id from the environment seeds a new vault; a malformed one seeds no Claude key rather than a key that fails", async () => {
    const good = await fixture({ ANTHROPIC_API_KEY: "sk-ant-usr-fake-personal-key-for-tests-only", ANTHROPIC_WORKSPACE_ID: "wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ" });
    const service = await AdminModelsService.open(good.env, good.bootstrap, async () => true);
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic).toMatchObject({ ok: true, workspaceId: "wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ" });
    const bad = await fixture({ ANTHROPIC_API_KEY: "sk-ant-usr-fake-personal-key-for-tests-only", ANTHROPIC_WORKSPACE_ID: "not-a-workspace" });
    const other = await AdminModelsService.open(bad.env, bad.bootstrap, async () => true);
    expect(managedProviderConfigs(other.runtimeSettings()).anthropic).toMatchObject({ ok: false, missing: ["ANTHROPIC_API_KEY"] });
    expect(claudeSetupState(await other.view()).state).toBe("key_missing");
  });
  it("DeepSeek key save: official models are filled in, the current default writing provider is left unchanged, and nothing else changes", async () => {
    const { env, bootstrap } = await fixture({ ANTHROPIC_API_KEY: CLAUDE_KEY, TITLE_WRITING_DEFAULT_PROVIDER: "anthropic" });
    const open = () => AdminModelsService.open(env, bootstrap, async () => true);
    let service = await open();
    const key = "fake-deepseek-service-key-0123456789";
    const before = await service.view();
    expect(before.saved.defaultProvider).toBe("anthropic");
    let view = await service.updateProvider("deepseek", { expectedRevision: 0, models: [], secretAction: "replace", apiKey: key });
    const deepseekOf = (which: "saved" | "active") => view[which].providers.find((item) => item.providerKey === "deepseek")!;
    expect(deepseekOf("saved")).toMatchObject({ keyConfigured: true, models: ["deepseek-flash", "deepseek-v4-pro"], baseUrl: "https://api.deepseek.com/chat/completions", ready: true });
    expect(deepseekOf("saved")).not.toHaveProperty("workspaceId");
    // Saving the vendor key must not switch the writing provider; 功能配置 → 编剧 is the enablement path.
    expect(view.saved.defaultProvider).toBe("anthropic");
    // Saved is not applied: the running configuration stays until the restart.
    expect(view).toMatchObject({ pendingRestart: true, savedRevision: 1, activeRevision: 0 });
    expect(view.active.defaultProvider).toBe("anthropic");
    expect(deepseekOf("active")).toMatchObject({ keyConfigured: false, ready: false });
    expect(providerSetupState(view, "deepseek").state).toBe("pending_restart");
    expect(JSON.stringify(view)).not.toContain(key);
    // Claude and OpenAI keep their keys and models.
    expect(view.saved.providers.find((item) => item.providerKey === "anthropic")).toMatchObject({ keyConfigured: true });
    expect(view.saved.providers.find((item) => item.providerKey === "openai")).toMatchObject({ keyConfigured: true, models: ["approved-model"] });
    service = await open();
    view = await service.view();
    expect(view).toMatchObject({ pendingRestart: false, activeRevision: 1 });
    expect(view.active.defaultProvider).toBe("anthropic");
    expect(managedProviderConfigs(service.runtimeSettings()).deepseek).toEqual({ providerKey: "deepseek", ok: true,
      url: "https://api.deepseek.com/chat/completions", apiKey: key, models: ["deepseek-flash", "deepseek-v4-pro"], missing: [], workspaceId: null });
    expect(managedProviderConfigs(service.runtimeSettings()).anthropic).toMatchObject({ ok: true, apiKey: CLAUDE_KEY });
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
  it("preserves retired IDs, filters the active allowlist, and persists changes without activating them on restart", async () => {
    const { env, bootstrap } = await fixture({ TITLE_WRITING_OPENAI_MODELS: "retired-model,gpt-6-astra", TITLE_WRITING_DEFAULT_PROVIDER: "openai" });
    const network = vi.fn<typeof fetch>();
    const open = () => AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const service = await open();
    expect(await service.vendor("openai")).toMatchObject({ model: "retired-model", models: [{ id: "gpt-6-astra" }] });
    const runtime = service.runtimeSettings();
    await expect(service.checkVendor("openai", { expectedRevision: 0, channel: "openai-direct", model: "retired-model" }))
      .rejects.toMatchObject({ status: 400 });
    const save = { expectedRevision: 0, channel: "openai-direct", secretAction: "keep" as const, model: "gpt-6-astra" };
    for (const patch of [{ channel: "bailian-cn" }, { model: "gpt-6-luna" }, { model: "qwen-plus" }]) {
      await expect(service.saveVendor("openai", { ...save, ...patch })).rejects.toMatchObject({ status: 400 });
    }
    const key = "synthetic-supplier-key";
    expect(await service.saveVendor("openai", { ...save, secretAction: "replace", apiKey: key }))
      .toMatchObject({ revision: 1, keyConfigured: true });
    await expect(service.saveVendor("openai", save)).rejects.toMatchObject({ status: 409 });
    const restarted = await open();
    expect(restarted.runtimeSettings()).toEqual(runtime);
    expect((await restarted.view()).pendingRestart).toBe(false);
    expect(await restarted.vendorSecret("openai")).toBe(key);
    const reloaded = await restarted.vendors();
    expect(reloaded.find(({ vendor }) => vendor === "openai")).toMatchObject({ model: "gpt-6-astra", revision: 1 });
    expect(JSON.stringify(reloaded)).not.toContain(key);
    expect(network).not.toHaveBeenCalled();
  });

  it.each(["qwen-plus", "qwen4-max", "qwen3.6-flash"])("saves a Beijing workspace for %s, rejects replacements atomically and never changes the active provider", async (model) => {
    const { env, bootstrap } = await fixture();
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      success: true, output: { permissions: [{ model, permissions: { inference: true } }] },
    }));
    const open = () => AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const service = await open();
    const active = service.runtimeSettings();
    expect(await service.vendor("bailian")).toMatchObject({ model: null, workspaceId: null });
    const selection = { channel: "bailian-cn", model };
    const update = { ...selection, expectedRevision: 0, secretAction: "replace" as const,
      apiKey: "sk-synthetic-regular", workspaceAction: "replace" as const, workspaceId: "llm-fixture" };
    await expect(service.saveVendor("bailian", { ...update, workspaceId: "other.example.com" }))
      .rejects.toMatchObject({ status: 400, code: "ADMIN_CONFIG_BAILIAN_WORKSPACE_FORMAT" });
    const saved = await service.saveVendor("bailian", update);
    expect(saved).toMatchObject({ revision: 1, model, workspaceId: "llm-fixture" });
    expect(JSON.stringify(saved)).not.toContain(update.apiKey);
    await expect(service.saveVendor("bailian", { ...update, expectedRevision: 1, apiKey: "sk-sp-refused-while-rotating" }))
      .rejects.toMatchObject({ status: 400, code: "ADMIN_CONFIG_BAILIAN_PLAN_KEY" });
    const restarted = await open();
    expect(await restarted.vendor("bailian")).toEqual(saved);
    expect(restarted.runtimeSettings()).toEqual(active);
    expect(await restarted.vendorSecret("bailian")).toBe(update.apiKey);
    expect(network).not.toHaveBeenCalled();
    expect(await restarted.checkVendor("bailian", { ...selection, expectedRevision: 1 })).toMatchObject({ status: "listed" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(await restarted.saveVendor("bailian", { ...selection, expectedRevision: 1, secretAction: "replace", apiKey: "sk-new-synthetic-key" }))
      .toMatchObject({ revision: 2, workspaceId: null });
    expect(await restarted.checkVendor("bailian", { ...selection, expectedRevision: 2 })).toMatchObject({ status: "failed" });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("offers the runtime’s approved Claude default without choosing it for a new supplier", async () => {
    const { env, bootstrap } = await fixture({ TITLE_WRITING_OPENAI_MODELS: "" });
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, vi.fn());
    expect(await service.vendor("anthropic")).toMatchObject({ model: null, models: [{ id: "claude-opus-5-5" }] });
    expect(await service.vendor("openai")).toMatchObject({ model: null, models: [] });
  });

  it("deduplicates a pending GET and discards its response when a key rotates", async () => {
    const { env, bootstrap } = await fixture({ TITLE_WRITING_OPENAI_MODELS: "gpt-6-astra" });
    let finish!: (response: Response) => void;
    const network = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const service = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, network);
    const check = { expectedRevision: 0, channel: "openai-direct", model: "gpt-6-astra" };
    const pair = Promise.allSettled([service.checkVendor("openai", check), service.checkVendor("openai", check)]);
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1));
    expect(network).toHaveBeenCalledWith("https://api.openai.com/v1/models", expect.objectContaining({
      method: "GET", redirect: "error", headers: { accept: "application/json", authorization: "Bearer sk-legacy-test-secret" },
    }));
    await service.saveVendor("openai", { ...check, secretAction: "replace", apiKey: "synthetic-rotated-key" });
    finish(Response.json({ data: [{ id: check.model }] }));
    for (const result of await pair) expect(result).toMatchObject({ status: "rejected", reason: { status: 409 } });
    await expect(service.checkVendor("openai", check)).rejects.toMatchObject({ status: 409 });
    expect(network).toHaveBeenCalledTimes(1);
    network.mockResolvedValueOnce(Response.json({ data: [{ id: check.model }] }));
    expect(await service.checkVendor("openai", { ...check, expectedRevision: 1 })).toEqual({
      vendor: "openai", revision: 1, channel: "openai-direct", model: "gpt-6-astra", status: "listed", message: "已读取模型列表",
    });
    expect(network.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization: "Bearer synthetic-rotated-key" });
  });
});
