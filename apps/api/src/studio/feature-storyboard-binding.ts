import { storyboardProviderForVendor, type AutoStoryboardImageProviderKey } from "@ai-drama/contracts";
import { PersistenceError, type RealMediaStore } from "@ai-drama/database";
import type { AutoStoryboardImageProbe } from "@ai-drama/domain";
import type { ServerRealMediaRuntime } from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";

/**
 * Use the same live media credential, model and provider enablement for the creator's
 * options and quotes. A feature credential is a constraint, never a key for the worker.
 */
export function storyboardImageBinding(
  features: Pick<FeatureConfigService, "readBinding"> | null,
  runtime: Pick<ServerRealMediaRuntime, "configurationForImageProvider" | "mediaEnvironment" | "enabled">,
  store: Pick<RealMediaStore, "configurationStillEnabled" | "storageReady">,
) {
  async function readLock() {
    const binding = await features?.readBinding("storyboard");
    if (binding?.source !== "enabled") return null;
    const provider = storyboardProviderForVendor(binding.vendor);
    if (!provider) throw new PersistenceError("AUTO_STORYBOARD_IMAGE_UNAVAILABLE", "Unsupported storyboard provider");
    return { provider, binding };
  }

  async function resolve(
    provider: AutoStoryboardImageProviderKey,
    lock: Awaited<ReturnType<typeof readLock>>,
    client?: Parameters<RealMediaStore["configurationStillEnabled"]>[1],
  ) {
    if (lock && lock.provider !== provider) return null;
    const configuration = await runtime.configurationForImageProvider(provider);
    if (!configuration || configuration.providerKey !== provider) return null;
    if (lock) {
      const env = runtime.mediaEnvironment();
      const key = provider === "dashscope-media" ? env.DASHSCOPE_MEDIA_API_KEY : env.OPENAI_MEDIA_API_KEY;
      const { binding } = lock;
      if (binding.modelUnavailable || binding.model !== configuration.model || !key || binding.secret !== key) return null;
    }
    return await store.configurationStillEnabled(configuration, client) ? configuration : null;
  }

  return {
    featureImageProvider: async () => (await readLock())?.provider ?? null,
    configurationForImageProvider: async (
      provider: AutoStoryboardImageProviderKey,
      client?: Parameters<RealMediaStore["configurationStillEnabled"]>[1],
    ) => resolve(provider, await readLock(), client),
    mediaImageProbe: async (): Promise<AutoStoryboardImageProbe> => {
      // An unreadable feature vault or missing quote tables must not prevent writing.
      const lock = await readLock().catch(() => undefined);
      const env = runtime.mediaEnvironment();
      const ready = lock !== undefined && runtime.enabled && await store.storageReady().catch(() => false);
      const probe = async (provider: AutoStoryboardImageProviderKey) =>
        ready ? resolve(provider, lock, undefined).catch(() => null) : null;
      const [openai, dashscope] = await Promise.all([probe("openai-media"), probe("dashscope-media")]);
      return {
        processImageProvider: env.REAL_MEDIA_IMAGE_PROVIDER,
        lockedImageProvider: lock?.provider ?? null,
        openai: {
          providerKey: "openai-media",
          mediaApiKeyPresent: Boolean(env.OPENAI_MEDIA_API_KEY),
          unitPricePresent: Boolean(env.OPENAI_MEDIA_PRICE_IMAGE),
          priceVersionPresent: Boolean(env.REAL_MEDIA_PRICE_VERSION),
          configuration: openai,
        },
        dashscope: {
          providerKey: "dashscope-media",
          mediaApiKeyPresent: Boolean(env.DASHSCOPE_MEDIA_API_KEY),
          unitPricePresent: Boolean(env.DASHSCOPE_MEDIA_PRICE_IMAGE),
          priceVersionPresent: Boolean(env.REAL_MEDIA_PRICE_VERSION),
          configuration: dashscope,
        },
      };
    },
  };
}
