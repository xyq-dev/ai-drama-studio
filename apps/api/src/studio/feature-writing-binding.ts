import { WRITING_MODEL_CHANNELS, isActiveModelChannel, featureWritingAdapter, writingProviderForVendor } from "@ai-drama/contracts";
import type { TitleWritingEngineDeps } from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";
import type { TitleWritingDependencies } from "./title-writing.service";

export function writingFeatureBinding(config: FeatureConfigService | null, workspaceId: string): {
  engine: Pick<TitleWritingEngineDeps, "featureCredential">;
  service: Pick<TitleWritingDependencies, "featureWritingLock" | "featureWritingCommit">;
} {
  if (!config) return { engine: {}, service: {} };
  return {
    service: {
      featureWritingLock: async () => {
        const binding = await config.readBinding("writing");
        if (!binding || binding.source !== "enabled") return null;
        const providerKey = writingProviderForVendor(binding.vendor);
        if (!providerKey) throw new Error("Unsupported writing feature binding");
        const providerAdapter = featureWritingAdapter(binding.vendor);
        return {
          providerKey, model: binding.model, configVersion: binding.configVersion,
          credentialRef: binding.credentialRef, apiKey: binding.secret,
          ...(providerAdapter ? { providerAdapter } : {}),
          ...(binding.modelUnavailable ? { modelUnavailable: true } : {}),
        };
      },
      featureWritingCommit: async (input) => {
        // Keep the submission's selection even if an administrator enabled another version since.
        await config.rememberLock({
          workspaceId, taskId: input.runId, feature: "writing", versionId: input.configVersion,
          credentialRef: input.credentialRef, vendor: input.providerKey, model: input.model,
          projectId: input.projectId, episodeId: null,
        });
      },
    },
    engine: {
      featureCredential: async (run) => {
        if (!isActiveModelChannel(run.providerKey)) return null;
        const locked = await config.credentialForTask("writing", workspaceId, run.id);
        const providerKey = writingProviderForVendor(locked?.vendor ?? "");
        if (!locked || !providerKey || providerKey !== run.providerKey || locked.model !== run.model) return null;
        const endpoint = WRITING_MODEL_CHANNELS[providerKey].endpoint;
        const url = providerKey === "ff-api" ? endpoint + "/chat/completions" : endpoint;
        return { apiKey: locked.apiKey, url, models: [locked.model] };
      },
    },
  };
}
