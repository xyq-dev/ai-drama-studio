import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { isBailianPlanKey, isBailianWorkspaceId } from "@ai-drama/contracts";
import type { ComfyUiAvailability, RealMediaCapability, RealMediaConfiguration, SpeechCapabilities } from "@ai-drama/contracts";
import { realMediaInputHash } from "@ai-drama/domain";
import { canonicalComfyUiOrigin, ComfyUiImageAdapter } from "./comfyui-image-adapter";
import { comfyUiWorkflowDescriptors, isComfyUiCheckpoint } from "./comfyui-workflows";
import { ElevenLabsTtsAdapter } from "./elevenlabs-tts-adapter";
import { MiniMaxTtsAdapter, canonicalMiniMaxTtsBaseUrl } from "./minimax-tts-adapter";
import {
  DashScopeMediaAdapter, ElevenLabsMusicAdapter, OpenAiImageAdapter, canonicalOpenAiImageBaseUrl,
  OPENAI_IMAGE_MODEL_ID, OPENAI_IMAGE_QUALITY, OPENAI_IMAGE_SIZE, type RealMediaHttpTransport,
} from "./real-media-adapters";
import type { MediaProviderAdapter, MediaProviderOutput } from "./media-adapter";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const VERSION = /^[A-Za-z0-9_.-]{1,100}$/;
const AMOUNT = /^(0|[1-9]\d{0,7})(\.\d{1,8})?$/;
const LIMIT = 12 * 1024 * 1024;
export const REAL_MEDIA_ENV_KEYS = [
  "REAL_MEDIA_ENABLED", "REAL_MEDIA_ALLOW_PRODUCTION", "REAL_MEDIA_PRICE_VERSION",
  "REAL_MEDIA_RECEIPT_KEY", "REAL_MEDIA_RECEIPT_KEY_VERSION", "REAL_MEDIA_PREVIOUS_RECEIPT_KEY", "REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION",
  "REAL_MEDIA_VOICE_PROVIDER", "DASHSCOPE_TTS_WORKSPACE_ID", "DASHSCOPE_TTS_API_KEY", "DASHSCOPE_TTS_CREDENTIAL_VERSION",
  "DASHSCOPE_TTS_PREVIOUS_API_KEY", "DASHSCOPE_TTS_PREVIOUS_CREDENTIAL_VERSION",
  "DASHSCOPE_MEDIA_API_KEY", "DASHSCOPE_MEDIA_CREDENTIAL_VERSION", "DASHSCOPE_MEDIA_PREVIOUS_API_KEY", "DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION",
  "DASHSCOPE_IMAGE_WORKSPACE_ID", "DASHSCOPE_MEDIA_PRICE_IMAGE", "DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND", "DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER", "DASHSCOPE_MEDIA_VIDEO_SECONDS",
  "ELEVENLABS_MEDIA_API_KEY", "ELEVENLABS_MEDIA_CREDENTIAL_VERSION", "ELEVENLABS_MEDIA_PREVIOUS_API_KEY", "ELEVENLABS_MEDIA_PREVIOUS_CREDENTIAL_VERSION",
  "ELEVENLABS_MEDIA_PRICE_MUSIC_SECOND", "ELEVENLABS_MEDIA_MUSIC_SECONDS",
  "ELEVENLABS_TTS_API_KEY", "ELEVENLABS_TTS_CREDENTIAL_VERSION", "ELEVENLABS_TTS_PREVIOUS_API_KEY", "ELEVENLABS_TTS_PREVIOUS_CREDENTIAL_VERSION",
  "ELEVENLABS_TTS_PRICE_CHARACTER", "ELEVENLABS_TTS_OUTPUT_FORMAT",
  "OPENAI_MEDIA_API_KEY", "OPENAI_MEDIA_CREDENTIAL_VERSION", "OPENAI_MEDIA_PREVIOUS_API_KEY", "OPENAI_MEDIA_PREVIOUS_CREDENTIAL_VERSION",
  "OPENAI_MEDIA_PRICE_IMAGE", "OPENAI_BASE_URL", "OPENAI_API_BASE", "REAL_MEDIA_IMAGE_PROVIDER",
  "MINIMAX_API_KEY", "MINIMAX_TTS_CREDENTIAL_VERSION", "MINIMAX_PREVIOUS_API_KEY", "MINIMAX_TTS_PREVIOUS_CREDENTIAL_VERSION",
  "MINIMAX_TTS_PRICE_CHARACTER", "MINIMAX_TTS_MODEL", "MINIMAX_TTS_BASE_URL", "MINIMAX_TTS_OUTPUT_FORMAT", "MINIMAX_TTS_SAMPLE_RATE",
  "REAL_MEDIA_MAX_SINGLE_CNY", "REAL_MEDIA_MAX_SINGLE_USD",
  "COMFYUI_IMAGE_ENABLED", "COMFYUI_BASE_URL", "COMFYUI_ALLOWED_ORIGINS", "COMFYUI_API_KEY",
  "COMFYUI_CREDENTIAL_VERSION", "COMFYUI_PREVIOUS_API_KEY", "COMFYUI_PREVIOUS_CREDENTIAL_VERSION",
  "COMFYUI_CHECKPOINT", "COMFYUI_PRICE_IMAGE_ESTIMATE", "COMFYUI_TARGETED_CANCELLATION",
] as const;
export type RealMediaEnvironment = Partial<Record<(typeof REAL_MEDIA_ENV_KEYS)[number], string>>;
/** A workspace may be displayed or used as a DNS label. Never reflect a misplaced credential. */
export function safeBailianMediaWorkspace(env: RealMediaEnvironment, value: string | undefined): string | null {
  if (!value || !isBailianWorkspaceId(value) || value.startsWith("sk-")) return null;
  return Object.entries(env).some(([name, key]) => name.endsWith("API_KEY") && key && value.includes(key)) ? null : value;
}
export class RealMediaEnvironmentError extends Error {
  constructor(readonly fields: readonly string[]) { super("Invalid media configuration: " + fields.join(", ")); this.name = "RealMediaEnvironmentError"; }
}
function validKey(value: string | undefined): boolean { return value !== undefined && value.length >= 8 && value.length <= 512 && !/\s/.test(value); }
function decodedKey(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value ? bytes : null;
}
/** Process wins, including empty values. Production permission and secrets are process-only. */
export function loadRealMediaEnvironment(processEnv: Record<string, string | undefined>, fileEnv: Record<string, string> = {}): RealMediaEnvironment {
  const result: RealMediaEnvironment = {};
  const errors: string[] = [];
  for (const name of REAL_MEDIA_ENV_KEYS) {
    const processOnly = name === "REAL_MEDIA_VOICE_PROVIDER" || name.startsWith("DASHSCOPE_TTS_") || name.startsWith("COMFYUI_") || /API_KEY|RECEIPT_KEY/.test(name) || name === "REAL_MEDIA_ALLOW_PRODUCTION"
      || name === "OPENAI_BASE_URL" || name === "OPENAI_API_BASE" || name === "REAL_MEDIA_IMAGE_PROVIDER" || name === "DASHSCOPE_IMAGE_WORKSPACE_ID";
    const value = processEnv[name] !== undefined ? processEnv[name] : processOnly ? undefined : fileEnv[name];
    if (value !== undefined) result[name] = value;
  }
  for (const name of ["REAL_MEDIA_ENABLED", "REAL_MEDIA_ALLOW_PRODUCTION", "COMFYUI_IMAGE_ENABLED", "COMFYUI_TARGETED_CANCELLATION"] as const) {
    if (result[name] !== undefined && !["true", "false"].includes(result[name]!)) errors.push(name);
  }
  for (const name of REAL_MEDIA_ENV_KEYS) {
    const value = result[name]; if (value === undefined) continue;
    if (value === "") {
      if (/VERSION$|MAX_SINGLE/.test(name) || name === "OPENAI_BASE_URL" || name === "OPENAI_API_BASE" || name === "REAL_MEDIA_IMAGE_PROVIDER"
        || name === "MINIMAX_TTS_BASE_URL" || name === "MINIMAX_TTS_MODEL" || name === "MINIMAX_TTS_OUTPUT_FORMAT" || name === "MINIMAX_TTS_SAMPLE_RATE") errors.push(name);
      continue;
    }
    if (/API_KEY$/.test(name) && (name.startsWith("COMFYUI_") ? !/^[\x21-\x7e]{8,512}$/.test(value) : !validKey(value))) errors.push(name);
    if (/RECEIPT_KEY$/.test(name) && !decodedKey(value)) errors.push(name);
    if (/VERSION$/.test(name) && !VERSION.test(value)) errors.push(name);
    if ((/PRICE_/.test(name) && name !== "REAL_MEDIA_PRICE_VERSION" || /MAX_SINGLE/.test(name)) && (!AMOUNT.test(value) || Number(value) <= 0)) errors.push(name);
    if (name === "OPENAI_BASE_URL" || name === "OPENAI_API_BASE") {
      try { result[name] = canonicalOpenAiImageBaseUrl(value); }
      catch { errors.push(name); delete result[name]; }
    }
    if (name === "REAL_MEDIA_IMAGE_PROVIDER" && value !== "dashscope-media" && value !== "openai-media") errors.push(name);
  }
  if (result.REAL_MEDIA_VOICE_PROVIDER !== undefined && !["minimax-tts", "dashscope-media"].includes(result.REAL_MEDIA_VOICE_PROVIDER)) {
    errors.push("REAL_MEDIA_VOICE_PROVIDER");
  }
  for (const name of ["DASHSCOPE_TTS_WORKSPACE_ID", "DASHSCOPE_IMAGE_WORKSPACE_ID"] as const) {
    if (result[name] !== undefined && !isBailianWorkspaceId(result[name])) errors.push(name);
  }
  if (result.OPENAI_BASE_URL && result.OPENAI_API_BASE && result.OPENAI_BASE_URL !== result.OPENAI_API_BASE) {
    errors.push("OPENAI_BASE_URL", "OPENAI_API_BASE");
  }
  for (const [name, min, max] of [["DASHSCOPE_MEDIA_VIDEO_SECONDS", 2, 15], ["ELEVENLABS_MEDIA_MUSIC_SECONDS", 3, 90]] as const) {
    const value = result[name];
    if (value !== undefined && (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)) errors.push(name);
  }
  const speechFormat = result.ELEVENLABS_TTS_OUTPUT_FORMAT;
  if (speechFormat !== undefined && speechFormat !== "pcm_44100" && speechFormat !== "wav_44100") errors.push("ELEVENLABS_TTS_OUTPUT_FORMAT");
  if (result.MINIMAX_TTS_MODEL !== undefined && result.MINIMAX_TTS_MODEL !== "speech-2.8-hd") errors.push("MINIMAX_TTS_MODEL");
  if (result.MINIMAX_TTS_OUTPUT_FORMAT !== undefined && result.MINIMAX_TTS_OUTPUT_FORMAT !== "wav" && result.MINIMAX_TTS_OUTPUT_FORMAT !== "pcm") errors.push("MINIMAX_TTS_OUTPUT_FORMAT");
  if (result.MINIMAX_TTS_SAMPLE_RATE !== undefined && result.MINIMAX_TTS_SAMPLE_RATE !== "44100") errors.push("MINIMAX_TTS_SAMPLE_RATE");
  if (result.MINIMAX_TTS_BASE_URL !== undefined) {
    try { result.MINIMAX_TTS_BASE_URL = canonicalMiniMaxTtsBaseUrl(result.MINIMAX_TTS_BASE_URL); }
    catch { errors.push("MINIMAX_TTS_BASE_URL"); delete result.MINIMAX_TTS_BASE_URL; }
  }
  if (result.COMFYUI_BASE_URL) {
    try { result.COMFYUI_BASE_URL = canonicalComfyUiOrigin(result.COMFYUI_BASE_URL); }
    catch { errors.push("COMFYUI_BASE_URL"); }
  }
  if (result.COMFYUI_ALLOWED_ORIGINS) {
    try { result.COMFYUI_ALLOWED_ORIGINS = comfyUiOrigins(result.COMFYUI_ALLOWED_ORIGINS).join(","); }
    catch { errors.push("COMFYUI_ALLOWED_ORIGINS"); }
  }
  if (errors.length) throw new RealMediaEnvironmentError([...new Set(errors)]);
  return result;
}
/**
 * API and Worker can still read previously stored media after direct channels retire.
 * Never import model flags, provider secrets or endpoint overrides into the archive.
 */
export function loadMediaArchiveEnvironment(processEnv: Record<string, string | undefined>): RealMediaEnvironment {
  return loadRealMediaEnvironment({
    REAL_MEDIA_ALLOW_PRODUCTION: processEnv.REAL_MEDIA_ALLOW_PRODUCTION,
    REAL_MEDIA_RECEIPT_KEY: processEnv.REAL_MEDIA_RECEIPT_KEY,
    REAL_MEDIA_PREVIOUS_RECEIPT_KEY: processEnv.REAL_MEDIA_PREVIOUS_RECEIPT_KEY,
    REAL_MEDIA_RECEIPT_KEY_VERSION: processEnv.REAL_MEDIA_RECEIPT_KEY_VERSION,
    REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION: processEnv.REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION,
  });
}
export interface RealMediaReceiptCipher { seal(value: unknown): string; open(ciphertext: string): unknown }
export function createRealMediaReceiptCipher(environment: RealMediaEnvironment): RealMediaReceiptCipher | undefined {
  const current = decodedKey(environment.REAL_MEDIA_RECEIPT_KEY);
  if (!current) return undefined;
  const currentVersion = environment.REAL_MEDIA_RECEIPT_KEY_VERSION ?? "v1";
  const keys = new Map<string, Buffer>([[currentVersion, current]]);
  const previous = decodedKey(environment.REAL_MEDIA_PREVIOUS_RECEIPT_KEY), previousVersion = environment.REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION;
  if (previous && previousVersion) {
    if (previousVersion === currentVersion) throw new RealMediaEnvironmentError(["REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION"]);
    keys.set(previousVersion, previous);
  }
  const failure = () => new Error("REAL_MEDIA_RECEIPT_UNAVAILABLE");
  return {
    seal(value) {
      const text = JSON.stringify(value);
      if (typeof text !== "string" || Buffer.byteLength(text) > LIMIT) throw failure();
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", current, iv);
      cipher.setAAD(Buffer.from("ads.real-media.receipt.v1:" + currentVersion));
      const payload = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return JSON.stringify({ schema: "ads.real-media.sealed.v1", keyVersion: currentVersion,
        iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), payload: payload.toString("base64") });
    },
    open(ciphertext) {
      try {
        if (typeof ciphertext !== "string" || Buffer.byteLength(ciphertext) > LIMIT * 1.5 + 1024) throw failure();
        const value = JSON.parse(ciphertext) as Record<string, unknown>;
        if (Object.keys(value).sort().join(",") !== "iv,keyVersion,payload,schema,tag"
          || value.schema !== "ads.real-media.sealed.v1" || typeof value.keyVersion !== "string"
          || typeof value.iv !== "string" || typeof value.tag !== "string" || typeof value.payload !== "string") throw failure();
        const key = keys.get(value.keyVersion); if (!key) throw failure();
        for (const field of ["iv", "tag", "payload"] as const) {
          const text = value[field] as string;
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || Buffer.from(text, "base64").toString("base64") !== text) throw failure();
        }
        const iv = Buffer.from(value.iv, "base64"), tag = Buffer.from(value.tag, "base64");
        if (iv.length !== 12 || tag.length !== 16) throw failure();
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from("ads.real-media.receipt.v1:" + value.keyVersion));
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(Buffer.from(value.payload, "base64")), decipher.final()]);
        if (plaintext.length > LIMIT) throw failure();
        return JSON.parse(plaintext.toString("utf8")) as unknown;
      } catch { throw failure(); }
    },
  };
}
/** Explicit image base. Conflicting aliases fail closed. An absent value does not invent api.openai.com. */
export function openAiImageBaseUrl(environment: Pick<RealMediaEnvironment, "OPENAI_BASE_URL" | "OPENAI_API_BASE">): string | undefined {
  const read = (name: "OPENAI_BASE_URL" | "OPENAI_API_BASE") => {
    const value = environment[name];
    if (!value) return undefined;
    try { return canonicalOpenAiImageBaseUrl(value); }
    catch { throw new RealMediaEnvironmentError([name]); }
  };
  const primary = read("OPENAI_BASE_URL"), alias = read("OPENAI_API_BASE");
  if (primary && alias && primary !== alias) throw new RealMediaEnvironmentError(["OPENAI_BASE_URL", "OPENAI_API_BASE"]);
  return primary || alias;
}
// Bind Beijing image requests to both the original endpoint and its credential without storing either in a quote.
function imageTargetIdentity(workspace: string, key: string): string {
  return createHmac("sha256", key).update("dashscope-image:" + workspace).digest("hex");
}
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function uuidFor(value: unknown): string {
  const hex = digest(value);
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-4" + hex.slice(13, 16) + "-8" + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}
function comfyUiOrigins(value: string | undefined): string[] {
  return value ? [...new Set(value.split(",").map(origin => canonicalComfyUiOrigin(origin.trim())))] : [];
}
/** Secrets are held only inside this server instance. Public capabilities/quotes never expose this object. */
export class ServerRealMediaRuntime {
  readonly enabled: boolean;
  readonly receiptCipher: RealMediaReceiptCipher | undefined;
  readonly #credentials = new Map<string, string>();
  readonly #environment: RealMediaEnvironment;
  constructor(private readonly workspaceId: string, environment: RealMediaEnvironment,
    allowed: boolean, private readonly transport?: RealMediaHttpTransport) {
    this.#environment = { ...environment };
    if (!UUID.test(workspaceId)) throw new RealMediaEnvironmentError(["APP_WORKSPACE_ID"]);
    this.receiptCipher = createRealMediaReceiptCipher(environment);
    this.enabled = allowed && environment.REAL_MEDIA_ENABLED === "true" && Boolean(this.receiptCipher);
    for (const [provider, prefix] of [["dashscope-tts", "DASHSCOPE_TTS"], ["dashscope-media", "DASHSCOPE_MEDIA"], ["elevenlabs-media", "ELEVENLABS_MEDIA"], ["elevenlabs-tts", "ELEVENLABS_TTS"], ["openai-media", "OPENAI_MEDIA"], ["comfyui", "COMFYUI"]] as const) {
      const read = (suffix: string) => environment[(prefix + suffix) as keyof RealMediaEnvironment];
      if (validKey(read("_API_KEY"))) this.#credentials.set(provider + ":" + (read("_CREDENTIAL_VERSION") ?? "v1"), read("_API_KEY")!);
      if (validKey(read("_PREVIOUS_API_KEY")) && read("_PREVIOUS_CREDENTIAL_VERSION")) {
        const previousVersion = read("_PREVIOUS_CREDENTIAL_VERSION")!;
        if (previousVersion === (read("_CREDENTIAL_VERSION") ?? "v1")) throw new RealMediaEnvironmentError([prefix + "_PREVIOUS_CREDENTIAL_VERSION"]);
        this.#credentials.set(provider + ":" + previousVersion, read("_PREVIOUS_API_KEY")!);
      }
    }
    const minimaxVersion = environment.MINIMAX_TTS_CREDENTIAL_VERSION ?? "v1";
    if (validKey(environment.MINIMAX_API_KEY)) this.#credentials.set("minimax-tts:" + minimaxVersion, environment.MINIMAX_API_KEY!);
    if (validKey(environment.MINIMAX_PREVIOUS_API_KEY) && environment.MINIMAX_TTS_PREVIOUS_CREDENTIAL_VERSION) {
      const previousVersion = environment.MINIMAX_TTS_PREVIOUS_CREDENTIAL_VERSION;
      if (previousVersion === minimaxVersion) throw new RealMediaEnvironmentError(["MINIMAX_TTS_PREVIOUS_CREDENTIAL_VERSION"]);
      this.#credentials.set("minimax-tts:" + previousVersion, environment.MINIMAX_PREVIOUS_API_KEY!);
    }
  }
  /**
   * Hot-reload media keys and the dedicated creator speech profile into this process.
   * Does not change prices, receipt cipher, enabled flags, or other env. Never logs the values.
   */
  reloadMediaApiKeys(environment: RealMediaEnvironment): void {
    const includeSpeech = "DASHSCOPE_TTS_API_KEY" in environment || "DASHSCOPE_TTS_WORKSPACE_ID" in environment;
    // A previously loaded key must not survive an explicit clear or a second rotation.
    this.#credentials.delete("dashscope-media:" + (this.#environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1"));
    if (this.#environment.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION) {
      this.#credentials.delete("dashscope-media:" + this.#environment.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION);
    }
    if (includeSpeech) this.#credentials.delete("dashscope-tts:" + (this.#environment.DASHSCOPE_TTS_CREDENTIAL_VERSION ?? "v1"));
    for (const slot of [
      "OPENAI_MEDIA_API_KEY", "DASHSCOPE_MEDIA_API_KEY", "MINIMAX_API_KEY",
      "DASHSCOPE_MEDIA_CREDENTIAL_VERSION", "DASHSCOPE_MEDIA_PREVIOUS_API_KEY", "DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION",
      ...(includeSpeech ? ["DASHSCOPE_TTS_API_KEY", "DASHSCOPE_TTS_WORKSPACE_ID", "DASHSCOPE_TTS_CREDENTIAL_VERSION"] as const : []),
    ] as const) {
      if (environment[slot] === undefined) delete this.#environment[slot];
      else this.#environment[slot] = environment[slot];
    }
    const openaiVersion = environment.OPENAI_MEDIA_CREDENTIAL_VERSION ?? this.#environment.OPENAI_MEDIA_CREDENTIAL_VERSION ?? "v1";
    const dashVersion = this.#environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1";
    const previousDashVersion = this.#environment.DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION;
    const previousDashKey = this.#environment.DASHSCOPE_MEDIA_PREVIOUS_API_KEY;
    if (previousDashVersion && previousDashVersion !== dashVersion && validKey(previousDashKey)) {
      this.#credentials.set("dashscope-media:" + previousDashVersion, previousDashKey!);
    }
    const minimaxVersion = environment.MINIMAX_TTS_CREDENTIAL_VERSION ?? this.#environment.MINIMAX_TTS_CREDENTIAL_VERSION ?? "v1";
    for (const [provider, version, value] of [
      ["openai-media", openaiVersion, this.#environment.OPENAI_MEDIA_API_KEY],
      ["dashscope-media", dashVersion, this.#environment.DASHSCOPE_MEDIA_API_KEY],
      ["dashscope-tts", this.#environment.DASHSCOPE_TTS_CREDENTIAL_VERSION ?? "v1", this.#environment.DASHSCOPE_TTS_API_KEY],
      ["minimax-tts", minimaxVersion, this.#environment.MINIMAX_API_KEY],
    ] as const) {
      const key = provider + ":" + version;
      if (validKey(value)) this.#credentials.set(key, value!);
      else this.#credentials.delete(key);
    }
  }
  /**
   * Fill a missing image key from the enabled storyboard config.
   * A different key already in this process is left untouched.
   */
  installMatchingMediaKey(provider: "dashscope-media" | "openai-media", secret: string): boolean {
    if (secret.length < 8 || secret.length > 512 || /\s/.test(secret)) return false;
    if (provider === "dashscope-media" && secret.trim().startsWith("sk-sp-")) return false;
    const slot = provider === "dashscope-media" ? "DASHSCOPE_MEDIA_API_KEY" : "OPENAI_MEDIA_API_KEY";
    const current = this.#environment[slot];
    if (current && current !== secret) return false;
    if (!current) {
      this.#environment[slot] = secret;
      const version = provider === "dashscope-media"
        ? this.#environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1"
        : this.#environment.OPENAI_MEDIA_CREDENTIAL_VERSION ?? "v1";
      this.#credentials.set(`${provider}:${version}`, secret);
    }
    return true;
  }
  /** Process-private snapshot of current media env (includes hot-reloaded keys). Never return over HTTP. */
  mediaEnvironment(): RealMediaEnvironment { return { ...this.#environment }; }
  comfyUiConfiguration(): RealMediaConfiguration | null {
    const environment = this.#environment;
    const price = environment.COMFYUI_PRICE_IMAGE_ESTIMATE;
    const checkpoint = environment.COMFYUI_CHECKPOINT;
    const origin = environment.COMFYUI_BASE_URL;
    if (!origin || !comfyUiOrigins(environment.COMFYUI_ALLOWED_ORIGINS).includes(origin) || !isComfyUiCheckpoint(checkpoint)
      || !price || !AMOUNT.test(price) || Number(price) <= 0 || !environment.REAL_MEDIA_PRICE_VERSION) return null;
    const workflows = comfyUiWorkflowDescriptors(checkpoint);
    const base = {
      providerKey: "comfyui", capability: "image.generate" as const, model: checkpoint, region: "self-hosted",
      credentialRef: "env:comfyui", credentialVersion: environment.COMFYUI_CREDENTIAL_VERSION ?? "v1",
      priceVersion: environment.REAL_MEDIA_PRICE_VERSION, currency: "CNY" as const,
      unitPrice: price, unitType: "image" as const, maximumOperationAmount: environment.REAL_MEDIA_MAX_SINGLE_CNY ?? "10",
      parameters: { checkpoint, workflows, targetIdentity: digest(origin), estimateBasis: "self-hosted-resource-estimate",
        targetedCancellation: environment.COMFYUI_TARGETED_CANCELLATION === "true" },
    };
    return { ...base, id: uuidFor([this.workspaceId, base.providerKey, base.capability]),
      version: "media-" + digest(base).slice(0, 24),
      enabled: this.enabled && environment.COMFYUI_IMAGE_ENABLED === "true", queryAllowed: true };
  }
  async checkComfyUi(): Promise<ComfyUiAvailability> {
    const config = this.comfyUiConfiguration();
    if (!config) return { status: "unconfigured", workflows: [] };
    if (!config.enabled) return { status: "disabled", workflows: [] };
    const health = await this.probeComfyUi();
    if (health.status !== "ready") return { status: health.status, workflows: [] };
    return {
      status: "available",
      workflows: comfyUiWorkflowDescriptors(config.model).map(workflow => ({
        id: workflow.id, label: workflow.requiresReference ? "参考图生成" : "文生图",
        requiresReference: workflow.requiresReference, dimensions: [...workflow.sizes],
      })),
    };
  }
  async probeComfyUi(): Promise<{
    status: "unconfigured" | "unreachable" | "missing_dependencies" | "ready";
    missingNodes: string[]; missingModels: string[];
  }> {
    const config = this.comfyUiConfiguration();
    if (!config) return { status: "unconfigured", missingNodes: [], missingModels: [] };
    const health = await this.comfyUiAdapter(config, "query").checkReadiness();
    const status = health.state === "READY" ? "ready" : health.state === "DEPENDENCY_MISSING" ? "missing_dependencies" : "unreachable";
    return { status, missingNodes: health.missingNodes, missingModels: health.missingModels };
  }
  private comfyUiAdapter(configuration: RealMediaConfiguration, mode: "submit" | "query"): ComfyUiImageAdapter {
    const baseUrl = this.#environment.COMFYUI_BASE_URL;
    const currentVersion = this.#environment.COMFYUI_CREDENTIAL_VERSION ?? "v1";
    const version = configuration.credentialVersion;
    const key = this.#credentials.get("comfyui:" + version);
    if (!baseUrl || configuration.parameters.targetIdentity !== digest(baseUrl)
      || (!key && (version !== currentVersion || Boolean(this.#environment.COMFYUI_API_KEY)))) {
      throw new Error("COMFYUI_CONFIGURATION_VERSION_UNAVAILABLE");
    }
    return new ComfyUiImageAdapter(mode === "query" ? { ...configuration, enabled: false } : configuration, {
      baseUrl, allowedOrigins: comfyUiOrigins(this.#environment.COMFYUI_ALLOWED_ORIGINS),
      ...(key ? { apiKey: key } : {}),
      targetedCancellation: configuration.parameters.targetedCancellation === true
        && this.#environment.COMFYUI_TARGETED_CANCELLATION === "true",
    });
  }
  /**
   * Resolve an image.generate configuration for a specific adapted Provider.
   * Independent of process REAL_MEDIA_IMAGE_PROVIDER so a frozen page choice can win.
   * Missing key/price/baseUrl closes that Provider only — never falls through to the other.
   */
  async configurationForImageProvider(providerKey: "openai-media" | "dashscope-media"): Promise<RealMediaConfiguration | null> {
    if (!this.enabled) return null;
    if (providerKey === "openai-media") {
      const credentialVersion = this.#environment.OPENAI_MEDIA_CREDENTIAL_VERSION ?? "v1";
      const price = this.#environment.OPENAI_MEDIA_PRICE_IMAGE;
      const baseUrl = openAiImageBaseUrl(this.#environment);
      if (!baseUrl || !this.#credentials.has(providerKey + ":" + credentialVersion) || !price || !AMOUNT.test(price)
        || Number(price) <= 0 || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
      const base = {
        providerKey, capability: "image.generate" as const, region: new URL(baseUrl).hostname, model: OPENAI_IMAGE_MODEL_ID,
        credentialRef: "env:openai-media", credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
        currency: "USD" as const, unitPrice: price,
        maximumOperationAmount: this.#environment.REAL_MEDIA_MAX_SINGLE_USD ?? "2",
        unitType: "image" as const, parameters: { baseUrl, quality: OPENAI_IMAGE_QUALITY, size: OPENAI_IMAGE_SIZE },
      };
      const version = "media-" + digest(base).slice(0, 24);
      return { ...base, id: uuidFor([this.workspaceId, providerKey, "image.generate"]), version, enabled: true, queryAllowed: true };
    }
    const credentialVersion = this.#environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION ?? "v1";
    const price = this.#environment.DASHSCOPE_MEDIA_PRICE_IMAGE;
    const key = this.#credentials.get(providerKey + ":" + credentialVersion);
    const workspace = this.#environment.DASHSCOPE_IMAGE_WORKSPACE_ID;
    if (workspace !== undefined && !safeBailianMediaWorkspace(this.#environment, workspace)) return null;
    if (!key || isBailianPlanKey(key) || !price || !AMOUNT.test(price)
      || Number(price) <= 0 || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
    const base = {
      providerKey, capability: "image.generate" as const, region: "beijing", model: "qwen-image-3.0",
      credentialRef: "env:dashscope-media", credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
      currency: "CNY" as const, unitPrice: price,
      maximumOperationAmount: this.#environment.REAL_MEDIA_MAX_SINGLE_CNY ?? "10",
      unitType: "image" as const, parameters: workspace ? { targetIdentity: imageTargetIdentity(workspace, key) } : {},
    };
    const version = "media-" + digest(base).slice(0, 24);
    return { ...base, id: uuidFor([this.workspaceId, providerKey, "image.generate"]), version, enabled: true, queryAllowed: true };
  }

  /** A creator line has its own explicit voice key. Film and legacy shot requests retain their own frozen credentials. */
  async configurationFor(capability: RealMediaCapability, scope: "legacy" | "creator" = "legacy"): Promise<RealMediaConfiguration | null> {
    if (!this.enabled) return null;
    if (capability === "audio.tts" && scope === "creator" && this.#environment.REAL_MEDIA_VOICE_PROVIDER === "dashscope-media") {
      const credentialVersion = this.#environment.DASHSCOPE_TTS_CREDENTIAL_VERSION ?? "v1";
      const key = this.#credentials.get("dashscope-tts:" + credentialVersion);
      const workspace = this.#environment.DASHSCOPE_TTS_WORKSPACE_ID;
      const price = this.#environment.DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER;
      if (!key || isBailianPlanKey(key) || !workspace || !safeBailianMediaWorkspace(this.#environment, workspace)
        || !price || !AMOUNT.test(price) || Number(price) <= 0 || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
      const base = { providerKey: "dashscope-media", capability, region: "beijing", model: "qwen3-tts-flash",
        credentialRef: "env:dashscope-media", credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
        currency: "CNY" as const, unitPrice: price, unitType: "character" as const,
        maximumOperationAmount: this.#environment.REAL_MEDIA_MAX_SINGLE_CNY ?? "10",
        parameters: { voice: "Cherry", creatorVoice: true, targetIdentity: digest(workspace) } };
      // Reject a changed credential even if the operator inadvertently reused its version label.
      const version = "media-" + createHmac("sha256", key).update(JSON.stringify(base)).digest("hex").slice(0, 24);
      return { ...base, id: uuidFor([this.workspaceId, base.providerKey, capability]), version, enabled: true, queryAllowed: true };
    }
    if (capability === "image.generate") {
      const imageProvider = this.#environment.REAL_MEDIA_IMAGE_PROVIDER ?? "dashscope-media";
      if (imageProvider !== "dashscope-media" && imageProvider !== "openai-media") {
        throw new RealMediaEnvironmentError(["REAL_MEDIA_IMAGE_PROVIDER"]);
      }
      // Process default only — auto-storyboard page choice uses configurationForImageProvider instead.
      return this.configurationForImageProvider(imageProvider);
    }
    const music = capability === "audio.music";
    const providerKey = music ? "elevenlabs-media" : "dashscope-media";
    const credentialVersion = (music ? this.#environment.ELEVENLABS_MEDIA_CREDENTIAL_VERSION
      : this.#environment.DASHSCOPE_MEDIA_CREDENTIAL_VERSION) ?? "v1";
    const price = ({
      "video.generate": this.#environment.DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND,
      "audio.tts": this.#environment.DASHSCOPE_MEDIA_PRICE_TTS_CHARACTER,
      "audio.music": this.#environment.ELEVENLABS_MEDIA_PRICE_MUSIC_SECOND,
    } as const)[capability as "video.generate" | "audio.tts" | "audio.music"];
    const key = this.#credentials.get(providerKey + ":" + credentialVersion);
    if (!key || (!music && isBailianPlanKey(key)) || !price || !AMOUNT.test(price) || Number(price) <= 0
      || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
    const usd = music;
    const base = { providerKey, capability, region: music ? "global" : "beijing",
      model: ({ "video.generate": "wan2.6-i2v-flash", "audio.tts": "qwen3-tts-flash", "audio.music": "music_v2" } as const)[capability as "video.generate" | "audio.tts" | "audio.music"],
      credentialRef: "env:" + providerKey, credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
      currency: usd ? "USD" as const : "CNY" as const, unitPrice: price,
      maximumOperationAmount: usd ? this.#environment.REAL_MEDIA_MAX_SINGLE_USD ?? "2" : this.#environment.REAL_MEDIA_MAX_SINGLE_CNY ?? "10",
      unitType: capability === "audio.tts" ? "character" as const : "second" as const,
      parameters: { duration: Number(music ? this.#environment.ELEVENLABS_MEDIA_MUSIC_SECONDS ?? 5 : this.#environment.DASHSCOPE_MEDIA_VIDEO_SECONDS ?? 5),
        ...(capability === "audio.tts" ? { voice: "Cherry" } : {}) },
    };
    const version = "media-" + digest(base).slice(0, 24);
    return { ...base, id: uuidFor([this.workspaceId, providerKey, capability]), version, enabled: true, queryAllowed: true };
  }
  /** Scene speech. Independent of dashscope `audio.tts` and of `elevenlabs-media` music price/key. */
  async elevenLabsTtsConfiguration(): Promise<RealMediaConfiguration | null> {
    if (!this.enabled) return null;
    const providerKey = "elevenlabs-tts";
    const credentialVersion = this.#environment.ELEVENLABS_TTS_CREDENTIAL_VERSION ?? "v1";
    const price = this.#environment.ELEVENLABS_TTS_PRICE_CHARACTER;
    const outputFormat = this.#environment.ELEVENLABS_TTS_OUTPUT_FORMAT ?? "pcm_44100";
    if ((outputFormat !== "pcm_44100" && outputFormat !== "wav_44100")
      || !this.#credentials.has(providerKey + ":" + credentialVersion) || !price || !AMOUNT.test(price) || Number(price) <= 0
      || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
    const base = { providerKey, capability: "audio.tts" as const, region: "global", model: "eleven_v4",
      credentialRef: "env:elevenlabs-tts", credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
      currency: "USD" as const, unitPrice: price, maximumOperationAmount: this.#environment.REAL_MEDIA_MAX_SINGLE_USD ?? "2",
      unitType: "character" as const, parameters: { outputFormat, languageCode: "zh", dryDialogue: true } };
    const version = "media-" + digest(base).slice(0, 24);
    return { ...base, id: uuidFor([this.workspaceId, providerKey, "audio.tts"]), version, enabled: true, queryAllowed: true };
  }
  /**
   * Domestic MiniMax speech-2.8-hd. Independent of dashscope `audio.tts`, ElevenLabs `eleven_v4`, and music credentials.
   * A missing key or price closes this configuration. It does not fall through to another TTS provider.
   */
  async minimaxTtsConfiguration(): Promise<RealMediaConfiguration | null> {
    if (!this.enabled) return null;
    const providerKey = "minimax-tts";
    const credentialVersion = this.#environment.MINIMAX_TTS_CREDENTIAL_VERSION ?? "v1";
    const price = this.#environment.MINIMAX_TTS_PRICE_CHARACTER;
    const model = this.#environment.MINIMAX_TTS_MODEL ?? "speech-2.8-hd";
    const outputFormat = this.#environment.MINIMAX_TTS_OUTPUT_FORMAT ?? "wav";
    const sampleRate = this.#environment.MINIMAX_TTS_SAMPLE_RATE ?? "44100";
    let baseUrl: string;
    try { baseUrl = canonicalMiniMaxTtsBaseUrl(this.#environment.MINIMAX_TTS_BASE_URL ?? "https://api.minimaxi.com"); }
    catch { return null; }
    if (model !== "speech-2.8-hd" || (outputFormat !== "wav" && outputFormat !== "pcm") || sampleRate !== "44100"
      || !this.#credentials.has(providerKey + ":" + credentialVersion) || !price || !AMOUNT.test(price) || Number(price) <= 0
      || !this.#environment.REAL_MEDIA_PRICE_VERSION) return null;
    const base = {
      providerKey, capability: "audio.tts" as const, region: new URL(baseUrl).hostname, model,
      credentialRef: "env:minimax-tts", credentialVersion, priceVersion: this.#environment.REAL_MEDIA_PRICE_VERSION,
      currency: "CNY" as const, unitPrice: price, maximumOperationAmount: this.#environment.REAL_MEDIA_MAX_SINGLE_CNY ?? "10",
      unitType: "character" as const, parameters: { outputFormat, sampleRate: 44100, baseUrl, drySpeech: true },
    };
    const version = "media-" + digest(base).slice(0, 24);
    return { ...base, id: uuidFor([this.workspaceId, providerKey, "audio.tts"]), version, enabled: true, queryAllowed: true };
  }
  async adapterFor(configuration: RealMediaConfiguration, mode: "submit" | "query"): Promise<MediaProviderAdapter> {
    if (configuration.credentialRef !== "env:" + configuration.providerKey) throw new Error("REAL_MEDIA_CREDENTIAL_REFERENCE_INVALID");
    if (configuration.providerKey === "comfyui") {
      const active = this.comfyUiConfiguration();
      if (mode === "submit" && (!active?.enabled || realMediaInputHash(active) !== realMediaInputHash(configuration))) {
        throw new Error("REAL_MEDIA_CONFIGURATION_CHANGED");
      }
      if (mode === "query" && !configuration.queryAllowed) throw new Error("REAL_MEDIA_QUERY_DISABLED");
      return this.comfyUiAdapter(configuration, mode);
    }
    const creatorVoice = configuration.providerKey === "dashscope-media" && configuration.capability === "audio.tts"
      && configuration.parameters.creatorVoice === true;
    const key = this.#credentials.get((creatorVoice ? "dashscope-tts" : configuration.providerKey) + ":" + configuration.credentialVersion);
    if (!key || (configuration.providerKey === "dashscope-media" && isBailianPlanKey(key))) {
      throw new Error("REAL_MEDIA_CREDENTIAL_VERSION_UNAVAILABLE");
    }
    if (mode === "submit") {
      const active = configuration.providerKey === "elevenlabs-tts"
        ? await this.elevenLabsTtsConfiguration()
        : configuration.providerKey === "minimax-tts"
          ? await this.minimaxTtsConfiguration()
          : configuration.capability === "image.generate"
            && (configuration.providerKey === "openai-media" || configuration.providerKey === "dashscope-media")
            ? await this.configurationForImageProvider(configuration.providerKey)
            : await this.configurationFor(configuration.capability, creatorVoice ? "creator" : "legacy");
      if (!active || realMediaInputHash(active) !== realMediaInputHash(configuration)) throw new Error("REAL_MEDIA_CONFIGURATION_CHANGED");
    } else if (!configuration.queryAllowed) throw new Error("REAL_MEDIA_QUERY_DISABLED");
    const adapterConfiguration = mode === "query" ? { ...configuration, enabled: false } : configuration;
    const speechWorkspace = this.#environment.DASHSCOPE_TTS_WORKSPACE_ID;
    if (creatorVoice && mode === "submit" && (!speechWorkspace || digest(speechWorkspace) !== configuration.parameters.targetIdentity)) {
      throw new Error("REAL_MEDIA_CONFIGURATION_CHANGED");
    }
    let workspace = creatorVoice && mode === "submit" ? speechWorkspace : undefined;
    // Jobs quoted before an image workspace was configured still poll the original legacy host.
    if (configuration.providerKey === "dashscope-media" && configuration.capability === "image.generate"
      && configuration.parameters.targetIdentity !== undefined) {
      workspace = this.#environment.DASHSCOPE_IMAGE_WORKSPACE_ID;
      if (!workspace || !safeBailianMediaWorkspace(this.#environment, workspace)
        || configuration.parameters.targetIdentity !== imageTargetIdentity(workspace, key)) {
        throw new Error("REAL_MEDIA_CONFIGURATION_CHANGED");
      }
    }
    const adapter = configuration.providerKey === "dashscope-media" ? new DashScopeMediaAdapter(adapterConfiguration, key, this.transport, workspace)
      : configuration.providerKey === "elevenlabs-media" ? new ElevenLabsMusicAdapter(adapterConfiguration, key, this.transport)
      : configuration.providerKey === "openai-media" ? new OpenAiImageAdapter(adapterConfiguration, key, this.transport)
      : configuration.providerKey === "elevenlabs-tts" ? new ElevenLabsTtsAdapter(adapterConfiguration, key, this.transport)
      : configuration.providerKey === "minimax-tts" ? new MiniMaxTtsAdapter(adapterConfiguration, key, this.transport) : null;
    if (!adapter) throw new Error("REAL_MEDIA_PROVIDER_UNSUPPORTED");
    if (mode === "submit") return adapter;
    // Recovery receives an observation capability. It cannot turn a mutable flag back on and submit another job.
    return Object.freeze({ providerKey: adapter.providerKey, capabilities: () => adapter.capabilities(),
      submit: async () => { throw new Error("MEDIA_SUBMIT_DISABLED"); },
      inspect: (id: string) => adapter.inspect(id), resolveOutput: (output: MediaProviderOutput) => adapter.resolveOutput(output) });
  }
  /** Caller selects the creator route explicitly. Film snapshots keep using the legacy credential profile. */
  async speechCatalog(scope: "legacy" | "creator" = "legacy"): Promise<SpeechCapabilities> {
    const configuration = await this.configurationFor("audio.tts", scope);
    if (!configuration) return { available: false, reasonCode: "SPEECH_PROVIDER_NOT_CONFIGURED", catalogVersion: "none", voices: [] };
    return { available: true, reasonCode: null, catalogVersion: "dashscope-voices.v1:" + configuration.version,
      voices: [["Cherry", "清亮女声"], ["Ethan", "清朗男声"], ["Serena", "活泼女声"]].map(([voiceId, name]) => ({
        catalogVoiceId: "dashscope:" + voiceId, name: name!, providerConfigurationId: configuration.id,
        providerConfigurationVersion: configuration.version, providerKey: configuration.providerKey, model: configuration.model,
        modelVersion: configuration.version, voiceId: voiceId!, locale: "zh-CN",
        rightsRef: "https://help.aliyun.com/zh/model-studio/multimodal-timbre-list",
        capabilities: { emotions: ["neutral"], speedMin: 1, speedMax: 1, maxTextCharacters: 600 },
      })) };
  }
  /**
   * Official website speech catalog: MiniMax speech-2.8-hd only.
   * Does not fall through to Bailian qwen3-tts-flash or ElevenLabs.
   */
  async minimaxSpeechCatalog(): Promise<SpeechCapabilities> {
    const configuration = await this.minimaxTtsConfiguration();
    if (!configuration) return { available: false, reasonCode: "SPEECH_PROVIDER_NOT_CONFIGURED", catalogVersion: "none", voices: [] };
    return {
      available: true,
      reasonCode: null,
      catalogVersion: "minimax-voices.v1:" + configuration.version,
      voices: [
        ["female-shaonv", "少女"],
        ["female-yujie", "御姐"],
        ["female-chengshu", "成熟女声"],
        ["male-qn-qingse", "青涩男声"],
        ["male-qn-jingying", "精英男声"],
      ].map(([voiceId, name]) => ({
        catalogVoiceId: "minimax:" + voiceId,
        name: name!,
        providerConfigurationId: configuration.id,
        providerConfigurationVersion: configuration.version,
        providerKey: configuration.providerKey,
        model: configuration.model,
        modelVersion: configuration.version,
        voiceId: voiceId!,
        locale: "zh-CN",
        rightsRef: "https://platform.minimaxi.com/",
        // speechVoiceSchema caps maxTextCharacters at 2000; keep the catalog inside that contract.
        capabilities: { emotions: ["neutral"], speedMin: 1, speedMax: 1, maxTextCharacters: 2_000 },
      })),
    };
  }
}
