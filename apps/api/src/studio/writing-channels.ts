import { isActiveModelChannel, TITLE_WRITING_PROVIDER_KEYS, type TitleWritingProviderKey } from "@ai-drama/contracts";
import type { WritingProviderConfig } from "@ai-drama/providers";

type Providers = Record<TitleWritingProviderKey, WritingProviderConfig>;

/**
 * Project the generic adapters onto the studio's paid channels BEFORE creating services and recovery engines.
 * Keep inert records for historical lookups. Never keep the credentials or endpoint for a removed provider.
 * FF API is credential-bound via writingFeatureBinding, never a process-level fallback.
 */
export function studioWritingProviders(configured: Providers): Providers {
  const providers = { ...configured };
  for (const providerKey of TITLE_WRITING_PROVIDER_KEYS) {
    if (!isActiveModelChannel(providerKey)) {
      providers[providerKey] = { providerKey, ok: false, retired: true, models: [], missing: [] };
    }
  }
  return providers;
}

export function offeredWritingProviders(providers: Providers) {
  return TITLE_WRITING_PROVIDER_KEYS.filter(key => !providers[key].retired);
}

export function retiredChannel(providers: Providers, key: string | undefined): boolean {
  if (!key || isActiveModelChannel(key)) return false;
  return !offeredWritingProviders(providers).some(provider => provider === key);
}
