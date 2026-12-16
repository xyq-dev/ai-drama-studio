import type { RealMediaConfiguration } from "@ai-drama/contracts";
import { ServerRealMediaRuntime } from "@ai-drama/providers";
import { provisionMediaEnvironment } from "./real-media-provision";
async function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    console.error("旧媒体渠道已停用，仅可无参数预览。未连接数据库，未发起供应商请求。");
    process.exitCode = 1;
    return;
  }
  const workspaceId = process.env.APP_WORKSPACE_ID;
  if (!workspaceId) throw new Error("APP_WORKSPACE_ID_REQUIRED");
  const environment = await provisionMediaEnvironment(process.env);
  const allowed = process.env.NODE_ENV !== "production" || environment.REAL_MEDIA_ALLOW_PRODUCTION === "true";
  const runtime = new ServerRealMediaRuntime(workspaceId, environment, allowed);
  const configurations = [...(await Promise.all((["image.generate", "video.generate", "audio.tts", "audio.music"] as const)
    .map(c => runtime.configurationFor(c, "creator")))), runtime.comfyUiConfiguration()]
    .filter((c): c is RealMediaConfiguration => c?.enabled === true);
  if (!configurations.length) throw new Error("REAL_MEDIA_NO_CONFIGURED_CAPABILITY");
  process.stdout.write(JSON.stringify({ mode: "plan", workspaceId, executionAllowed: false,
    capabilities: configurations.map(c => ({ id: c.id, provider: c.providerKey, capability: c.capability, model: c.model, region: c.region,
      configurationVersion: c.version, currency: c.currency, priceVersion: c.priceVersion })),
    databaseWrites: 0, providerCalls: 0 }) + "\n");
}
void main().catch(() => { console.error("Real-media provisioning failed; no credential or connection details are logged."); process.exitCode = 1; });
