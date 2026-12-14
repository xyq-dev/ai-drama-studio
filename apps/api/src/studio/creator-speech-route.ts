import { isBailianPlanKey, isBailianWorkspaceId, type RealMediaConfiguration, type SpeechCapabilities } from "@ai-drama/contracts";
import type { RealMediaStore, PostgresSpeechStore } from "@ai-drama/database";
import { isAutoOfficialVoiceConnected, type AutoOfficialVoiceProbe } from "@ai-drama/domain";
import { canonicalMiniMaxTtsBaseUrl, type ServerRealMediaRuntime } from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";

type MediaClient = Parameters<RealMediaStore["configurationStillEnabled"]>[1];

/** The creator status, catalog, quote and paid dispatch use the same enabled profile. */
export class CreatorSpeechRoute {
  constructor(
    private readonly runtime: ServerRealMediaRuntime,
    private readonly features: Pick<FeatureConfigService, "readBinding"> | null,
    private readonly media: Pick<RealMediaStore, "configurationStillEnabled" | "storageReady" | "receiptReady">,
    private readonly speech: Pick<PostgresSpeechStore, "storageReady">,
  ) {}

  async probe(client?: MediaClient): Promise<AutoOfficialVoiceProbe> {
    const env = this.runtime.mediaEnvironment();
    // An unreadable vault disables speech while leaving unrelated writing available.
    const binding = this.features ? await this.features.readBinding("voice").catch(() => undefined) : null;
    const lock = binding?.source === "enabled" ? binding : null;
    const dedicated = env.REAL_MEDIA_VOICE_PROVIDER === "dashscope-media";
    const bailian = lock ? lock.vendor === "bailian" : dedicated;
    // Preserve an existing, explicitly enabled legacy binding only when its exact secret matches.
    const key = bailian ? dedicated ? env.DASHSCOPE_TTS_API_KEY : env.DASHSCOPE_MEDIA_API_KEY : env.MINIMAX_API_KEY;
    const keyValid = Boolean(key && (!bailian || (!isBailianPlanKey(key)
      && (!dedicated || isBailianWorkspaceId(env.DASHSCOPE_TTS_WORKSPACE_ID ?? "")))));
    let baseUrlCompliant = true;
    if (!bailian) {
      try { canonicalMiniMaxTtsBaseUrl(env.MINIMAX_TTS_BASE_URL ?? "https://api.minimaxi.com"); }
      catch { baseUrlCompliant = false; }
    }
    const vendor = bailian ? "bailian" : "minimax";
    let configuration: RealMediaConfiguration | null = null;
    try {
      if (binding !== undefined && keyValid && baseUrlCompliant && this.runtime.enabled && this.media.receiptReady()
        && (!lock || (!lock.modelUnavailable && lock.vendor === vendor && lock.secret === key))
        && (client || (await this.media.storageReady() && await this.speech.storageReady()))) {
        const profile = bailian ? await this.runtime.configurationFor("audio.tts", "creator")
          : await this.runtime.minimaxTtsConfiguration();
        if (profile && (!lock || lock.model === profile.model) && await this.media.configurationStillEnabled(profile, client)) {
          configuration = profile;
        }
      }
    } catch {
      configuration = null;
    }
    return {
      vendor, configuration, baseUrlCompliant,
      bailianApiKeyPresent: bailian && keyValid,
      minimaxApiKeyPresent: !bailian && keyValid,
      unitPricePresent: Boolean(bailian ? env.DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER : env.MINIMAX_TTS_PRICE_CHARACTER),
      priceVersionPresent: Boolean(env.REAL_MEDIA_PRICE_VERSION),
      webPathAcceptsMinimax: !bailian,
    };
  }

  /** Prevent an ordinary shot quote from bypassing an explicit creator profile with the image key. */
  async legacyShotConfiguration(client?: MediaClient) {
    if (this.runtime.mediaEnvironment().REAL_MEDIA_VOICE_PROVIDER) return null;
    const binding = this.features ? await this.features.readBinding("voice").catch(() => undefined) : null;
    if (binding === undefined || binding?.source === "enabled") return null;
    const configuration = await this.runtime.configurationFor("audio.tts");
    return configuration && await this.media.configurationStillEnabled(configuration, client) ? configuration : null;
  }

  async configuration(client?: MediaClient) {
    const probe = await this.probe(client);
    return isAutoOfficialVoiceConnected(probe) ? probe.configuration : null;
  }

  async catalog(): Promise<SpeechCapabilities> {
    const configuration = await this.configuration();
    if (configuration) {
      const catalog = configuration.providerKey === "dashscope-media"
        ? await this.runtime.speechCatalog("creator") : await this.runtime.minimaxSpeechCatalog();
      if (catalog.available && catalog.voices.length && catalog.voices.every((voice) =>
        voice.providerKey === configuration.providerKey && voice.model === configuration.model
        && voice.providerConfigurationId === configuration.id && voice.providerConfigurationVersion === configuration.version)) {
        return catalog;
      }
    }
    return { available: false, reasonCode: "SPEECH_PROVIDER_NOT_CONFIGURED", catalogVersion: "none", voices: [] };
  }
}
