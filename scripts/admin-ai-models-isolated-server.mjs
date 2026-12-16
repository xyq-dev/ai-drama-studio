// Isolated admin fixture for T-ENG-ADMIN-AI-MODELS-AND-WRITING.
// Real site login + admin HTTP + encrypted temporary vaults. No application DB.
// DeepSeek and FF API use the writing probe with an in-process transport.
import { createRequire } from "node:module";
import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.ADMIN_AI_MODELS_ISOLATED !== "local-temporary-storage") {
  console.error("Explicit local-temporary-storage isolated flag required.");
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
const { AdminModelsController, ADMIN_MODELS_SERVICE } = require(
  join(root, "apps/api/dist/admin/admin-models.controller.js"),
);
const { FeatureConfigVault, featureVaultPath } = require(
  join(root, "apps/api/dist/admin/feature-config-vault.js"),
);
const { FeatureUsageStore } = require(join(root, "apps/api/dist/admin/feature-usage-store.js"));
const { FeatureConfigService } = require(
  join(root, "apps/api/dist/admin/feature-config.service.js"),
);
const { FeatureConfigController, FEATURE_CONFIG_SERVICE } = require(
  join(root, "apps/api/dist/admin/feature-config.controller.js"),
);
const { setAdminResponseHeaders } = require(join(root, "apps/api/dist/admin/admin-auth.js"));
const { AuthModule } = require(join(root, "apps/api/dist/auth/auth.module.js"));
const { SiteAuth } = require(join(root, "apps/api/dist/auth/site-auth.js"));
const { hashPassword } = require(join(root, "apps/api/dist/auth/password-hash.js"));
const { featureWritingProbe } = require(join(root, "apps/api/dist/admin/feature-writing-probe.js"));
const { legacyLiveFor, legacySecretFor } = require(join(root, "apps/api/dist/admin/feature-config.legacy.js"));
const { FF_API_BASE_URL, WRITING_MODEL_CHANNELS } = require("@ai-drama/contracts");
const { DEEPSEEK_CHAT_COMPLETIONS_URL } = require("@ai-drama/providers");

const password = process.env.ADMIN_MODELS_TEST_PASSWORD;
if (!password || password.length < 16) {
  console.error("ADMIN_MODELS_TEST_PASSWORD (test-only, 16+ characters) is required.");
  process.exit(1);
}
const directory = process.env.ADMIN_AI_MODELS_RUNTIME_DIR;
if (!directory) {
  console.error("ADMIN_AI_MODELS_RUNTIME_DIR is required.");
  process.exit(1);
}
const origin = process.env.SITE_AUTH_PUBLIC_ORIGIN || "http://127.0.0.1:3822";
const port = Number(process.env.ADMIN_AI_MODELS_API_PORT || "3843");
await mkdir(directory, { recursive: true });
await chmod(directory, 0o700);

globalThis.fetch = async () => {
  throw new Error("Isolated fixture forbids all outbound fetches.");
};

/** Both writing probes exercise the production parser against synthetic responses. */
function isolatedFeatureProbe() {
  const writing = featureWritingProbe(async (url, init) => {
    const ff = String(url) === `${FF_API_BASE_URL}/chat/completions`;
    if (!ff && String(url) !== DEEPSEEK_CHAT_COMPLETIONS_URL) {
      throw new Error("Isolated fixture forbids unexpected outbound URLs.");
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (/FAILPROBE/i.test(auth)) {
      return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-isolated",
        model: JSON.parse(init.body).model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: ff ? '{"title":"雨夜重逢"}' : '{"ok":true}' },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  return writing;
}

const passwordHash = await hashPassword(password, {
  log2N: 15,
  r: 8,
  p: 1,
  saltBytes: 16,
  keyBytes: 32,
});
const env = loadApiEnv({
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/no_database",
  REDIS_URL: "redis://127.0.0.1:1",
  S3_ENDPOINT: "http://127.0.0.1:1",
  S3_REGION: "test",
  S3_BUCKET: "unused",
  S3_ACCESS_KEY_ID: "unused",
  S3_SECRET_ACCESS_KEY: "unused",
  APP_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
  MODEL_ADMIN_ENABLED: "true",
  MODEL_ADMIN_MASTER_KEY: process.env.MODEL_ADMIN_MASTER_KEY,
  MODEL_ADMIN_CONFIG_PATH: join(directory, "models.enc"),
  SITE_AUTH_ENABLED: "true",
  SITE_AUTH_USERNAME: process.env.SITE_AUTH_USERNAME || "admin",
  SITE_AUTH_PUBLIC_ORIGIN: origin,
  SITE_AUTH_PASSWORD_HASH: passwordHash,
});
const bootstrap = adminBootstrap(env);
const modelLists = new Map([
  ["https://api.deepseek.com/models", WRITING_MODEL_CHANNELS.deepseek.models],
  [FF_API_BASE_URL + "/models", [{ id: "fixture-writer" }]],
]);
async function isolatedModelList(input, init) {
  const url = new URL(input);
  const endpoint = url.origin + url.pathname;
  if ((init?.method ?? "GET") !== "GET") throw new Error("Unexpected directory request.");
  const models = modelLists.get(endpoint);
  if (!models) throw new Error("Unexpected directory request.");
  return Response.json({ data: models.map(({ id }) => ({ id })) });
}
const backend = await AdminModelsService.open(env, bootstrap, async () => true, undefined, null, isolatedModelList);
const featureVault = await FeatureConfigVault.open({
  path: featureVaultPath(bootstrap.path),
  masterKey: bootstrap.masterKey,
});
const featureConfig = await FeatureConfigService.open({
  vault: featureVault,
  usage: new FeatureUsageStore(join(directory, "feature-usage.json")),
  homeWorkspaceId: env.APP_WORKSPACE_ID,
  probe: isolatedFeatureProbe(),
  directoryFetch: isolatedModelList,
  legacy: {
    live: async () => ({ writing: legacyLiveFor("writing", backend.runtimeSettings()), storyboard: null, voice: null }),
    secret: async (feature, vendor) => legacySecretFor(feature, vendor, backend.runtimeSettings()),
    vendorSecret: async (feature, vendor) => feature === "writing" && vendor === "deepseek" ? backend.vendorSecret(vendor) : null,
  },
  policy: { ffApiWritingStorageReady: async () => true },
});
const siteAuth = {
  kind: "enabled",
  auth: new SiteAuth(
    { username: process.env.SITE_AUTH_USERNAME || "admin", passwordHash, publicOrigin: origin },
    { allowHttpLoopback: true, publicRegistrationEnabled: false },
  ),
};
class IsolatedModule {}
Module({
  imports: [AuthModule.register(env, siteAuth)],
  controllers: [AdminModelsController, FeatureConfigController],
  providers: [
    { provide: ADMIN_MODELS_SERVICE, useValue: backend },
    { provide: FEATURE_CONFIG_SERVICE, useValue: featureConfig },
  ],
})(IsolatedModule);
const app = await NestFactory.create(IsolatedModule, { logger: false });
app.use("/api/v1/admin", (_req, response, next) => {
  setAdminResponseHeaders(response);
  response.setHeader("X-Isolated-Models", "local-temporary-storage");
  next();
});
app.useBodyParser("json", { limit: "300kb" });
app.setGlobalPrefix("api/v1");
await app.listen(port, "127.0.0.1");
console.log(
  `Isolated admin API ready on loopback:${port}. In-process probe stub only. No DB or paid outbound.`,
);
process.once("SIGTERM", () => {
  void app.close().then(() => process.exit(0));
});
process.once("SIGINT", () => {
  void app.close().then(() => process.exit(0));
});
