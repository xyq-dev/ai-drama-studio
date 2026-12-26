// Isolated browser fixture: real site login, admin HTTP and encrypted storage; no application DB, model or paid transport.
// The test password comes from ADMIN_MODELS_TEST_PASSWORD (generated per run by the acceptance script).
import { ttsFixture } from "./admin-bailian-tts-browser.mjs";
import { ffFixture } from "./admin-models-ff-browser.mjs";
import { createRequire } from "node:module";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

if (process.env.ADMIN_MODELS_BROWSER_ACCEPTANCE !== "local-temporary-storage") {
  console.error("Explicit local-temporary-storage acceptance flag required.");
  process.exit(1);
}
const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(join(root, "apps/api/package.json"));
require("reflect-metadata");
const { Module } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const { loadApiEnv } = require(join(root, "apps/api/dist/config/env.js"));
const { adminBootstrap } = require(join(root, "apps/api/dist/admin/admin-bootstrap.js"));
const { AdminModelsService } = require(join(root, "apps/api/dist/admin/admin-models.service.js"));
const { AdminModelsController, ADMIN_MODELS_SERVICE } = require(join(root, "apps/api/dist/admin/admin-models.controller.js"));
const { FeatureConfigVault, featureVaultPath } = require(join(root, "apps/api/dist/admin/feature-config-vault.js"));
const { FeatureUsageStore } = require(join(root, "apps/api/dist/admin/feature-usage-store.js"));
const { FeatureConfigService } = require(join(root, "apps/api/dist/admin/feature-config.service.js"));
const { FeatureConfigController, FEATURE_CONFIG_SERVICE } = require(join(root, "apps/api/dist/admin/feature-config.controller.js"));
const { setAdminResponseHeaders } = require(join(root, "apps/api/dist/admin/admin-auth.js"));
const { AuthModule } = require(join(root, "apps/api/dist/auth/auth.module.js"));
const { SiteAuth } = require(join(root, "apps/api/dist/auth/site-auth.js"));
const { hashPassword } = require(join(root, "apps/api/dist/auth/password-hash.js"));
const password = process.env.ADMIN_MODELS_TEST_PASSWORD;
if (!password || password.length < 16) { console.error("ADMIN_MODELS_TEST_PASSWORD (test-only, 16+ characters) is required."); process.exit(1); }
const directory = await mkdtemp(join(tmpdir(), "admin-browser-"));
await chmod(directory, 0o700);
// Defense in depth: this fixture has no provider transport, and any accidental fetch fails.
globalThis.fetch = async () => { throw new Error("Browser fixture forbids all outbound fetches."); };
const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
const env = loadApiEnv({
  NODE_ENV: "test", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/no_database",
  REDIS_URL: "redis://127.0.0.1:1", S3_ENDPOINT: "http://127.0.0.1:1", S3_REGION: "test", S3_BUCKET: "unused",
  S3_ACCESS_KEY_ID: "unused", S3_SECRET_ACCESS_KEY: "unused", APP_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
  // Match a fresh site. FF storyboard access must come entirely from the admin UI.
  MODEL_ADMIN_ENABLED: "true",
  MODEL_ADMIN_MASTER_KEY: randomBytes(32).toString("hex"), MODEL_ADMIN_CONFIG_PATH: join(directory, "models.enc"),
  SITE_AUTH_ENABLED: "true", SITE_AUTH_USERNAME: "admin", SITE_AUTH_PUBLIC_ORIGIN: "http://127.0.0.1:3820",
  SITE_AUTH_PASSWORD_HASH: passwordHash,
});
const bootstrap = adminBootstrap(env);
const backend = await AdminModelsService.open(env, bootstrap, async () => true);
const featureVault = await FeatureConfigVault.open({ path: featureVaultPath(bootstrap.path), masterKey: bootstrap.masterKey });
const fixture = ffFixture();
const frameGate = { env, siteLoginValid: true, imageTransport: fixture.imageTransport };
const { featureWritingProbe, featureProbeBlockReason } = require(join(root, "apps/api/dist/admin/feature-writing-probe.js"));
const featureConfig = await FeatureConfigService.open({
  vault: featureVault,
  directoryFetch: fixture.fetchMock,
  probe: featureWritingProbe(fixture.fetchMock, frameGate),
  legacy: {
    live: async () => ({ writing: null, storyboard: null, voice: null }),
    secret: async () => null,
    vendorSecret: async (feature, vendor) =>
      feature === "writing" && vendor === "deepseek" ? backend.vendorSecret(vendor) : null,
  },
  policy: { frameContext: frameGate, ffApiWritingStorageReady: async () => true,
    probeBlockReason: (feature, vendor, model, imagePriceCny) => featureProbeBlockReason(feature, vendor, frameGate, model, imagePriceCny) },
  usage: new FeatureUsageStore(join(directory, "feature-usage.json")),
  homeWorkspaceId: env.APP_WORKSPACE_ID,
});
// Explicit SiteAuthState: skip AuthModule's DATABASE_URL creator pool (this fixture has no application DB).
const siteAuth = {
  kind: "enabled",
  auth: new SiteAuth(
    { username: "admin", passwordHash, publicOrigin: "http://127.0.0.1:3820" },
    { allowHttpLoopback: true, publicRegistrationEnabled: false },
  ),
};
// Exercise the same preflight as the home page using the real saved binding.
// Provide only the read method to the controller. No generation engine or database is connected.
const { AutoCreationController } = require(join(root, "apps/api/dist/studio/auto-creation.controller.js"));
const { AutoCreationService } = require(join(root, "apps/api/dist/studio/auto-creation.service.js"));
const { AUTO_CREATION_SERVICE } = require(join(root, "apps/api/dist/studio/tokens.js"));
const { writingFeatureBinding } = require(join(root, "apps/api/dist/studio/feature-writing-binding.js"));
const { managedProviderConfigs } = require(join(root, "apps/api/dist/admin/admin-models.service.js"));
const binding = writingFeatureBinding(featureConfig, env.APP_WORKSPACE_ID);
const auto = new AutoCreationService({
  workspaceId: env.APP_WORKSPACE_ID, engine: { workspaceId: env.APP_WORKSPACE_ID },
  enabled: true, siteOperator: true, maxCallsPerDay: 12, maxActiveRuns: 1, research: { fetchEnabled: false },
  projects: { episodePlanReady: async () => true },
  store: {
    storageReady: async () => true,
    revisionStorageReady: async () => true,
    callBudgetStorageReady: async () => true,
    providerStorageReady: async key => key === "ff-api",
  },
  providers: managedProviderConfigs(backend.runtimeSettings()),
  ...binding.service, ...binding.engine,
});
const { BailianTtsVault } = require(join(root, "apps/api/dist/admin/bailian-tts-vault.js"));
const { BailianTtsAdminService } = require(join(root, "apps/api/dist/admin/bailian-tts-admin.service.js"));
const { BailianTtsAdminController, BAILIAN_TTS_ADMIN } = require(join(root, "apps/api/dist/admin/bailian-tts-admin.controller.js"));
const tts = new BailianTtsAdminService({ env, loginEnabled: true, vault: new BailianTtsVault(bootstrap), ...ttsFixture() });
class AcceptanceModule {}
Module({ imports: [AuthModule.register(env, siteAuth)], controllers: [BailianTtsAdminController, AdminModelsController, FeatureConfigController, AutoCreationController], providers: [
  { provide: AUTO_CREATION_SERVICE, useValue: { options: auto.options.bind(auto) } },
  { provide: BAILIAN_TTS_ADMIN, useValue: tts },
  { provide: ADMIN_MODELS_SERVICE, useValue: backend },
  { provide: FEATURE_CONFIG_SERVICE, useValue: featureConfig },
] })(AcceptanceModule);
const app = await NestFactory.create(AcceptanceModule, { logger: false });
fixture.register(app, featureVault);
// The acceptance server is loopback-only. Consume the same activated vault as the real storyboard
// provider, without a database, creator data or outbound transport. Never echo keys or image bytes.
const { StudioFrameProvider } = require(join(root, "apps/api/dist/studio/frame-provider.js"));
const frames = new StudioFrameProvider({
  env, workspaceId: env.APP_WORKSPACE_ID, siteLoginValid: true, featureConfig, transport: fixture.imageTransport,
});
app.use("/__fixture/activated-frame", async (req, res) => {
  if (req.method !== "POST" || req.headers["x-fixture-run"] !== password) return res.sendStatus(403);
  const quoteOnly = req.headers["x-fixture-mode"] === "quote";
  try {
    const q = await frames.quote("image", 0);
    if (quoteOnly) return res.json({ price: q.price });
    let authorized = false;
    const image = await frames.image("一座安静的图书馆", [], randomBytes(16).toString("hex"),
      q.version, async () => { authorized = true; });
    res.json({ model: q.model, provider: q.provider, price: q.price, authorized, mime: image.mimeType,
      width: image.bytes.readUInt32BE(16), height: image.bytes.readUInt32BE(20) });
  } catch (error) {
    if (quoteOnly && ["FRAME_GENERATION_DISABLED", "FRAME_PRICE_EXCEEDED"].includes(error?.code)) {
      return res.status(409).json({ code: error.code });
    }
    res.sendStatus(500);
  }
});
app.use("/api/v1/admin", (_req, response, next) => { setAdminResponseHeaders(response); next(); });
app.useBodyParser("json", { limit: "300kb" });
app.setGlobalPrefix("api/v1");
await app.listen(3841, "127.0.0.1");
console.log("Real admin HTTP browser fixture ready on loopback:3841. No DB or provider connections.");
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
}
process.once("SIGTERM", () => { void close().then(() => process.exit(0)); });
process.once("SIGINT", () => { void close().then(() => process.exit(0)); });
