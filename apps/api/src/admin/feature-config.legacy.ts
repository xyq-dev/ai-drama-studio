import { featureModelLabel, type FeatureKey } from "@ai-drama/contracts";
import type { LegacyFeatureHint } from "./feature-config.service";

export interface LegacyModelSnapshot {
  defaultProvider: string | null;
  providers: Record<string, { apiKey: string | null; models: string[] } | undefined>;
}

/** Legacy credentials can only supply their original active channel. FF API uses its own bound directory. */
export function legacyLiveFor(feature: FeatureKey, models: LegacyModelSnapshot | null): LegacyFeatureHint | null {
  if (feature !== "writing" || models?.defaultProvider !== "deepseek") return null;
  const entry = models.providers.deepseek;
  const model = entry?.models[0];
  if (!entry?.apiKey || !model) return null;
  return { vendor: "deepseek", model, vendorLabel: "DeepSeek", modelLabel: featureModelLabel(model) };
}

export function legacySecretFor(feature: FeatureKey, vendor: string, models: LegacyModelSnapshot | null): string | null {
  return feature === "writing" && vendor === "deepseek" ? models?.providers.deepseek?.apiKey ?? null : null;
}
