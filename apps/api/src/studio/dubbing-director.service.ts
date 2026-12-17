import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  BAILIAN_CAPABILITIES, BAILIAN_TTS_MODEL, KOKORO_CAPABILITIES, KOKORO_MODEL, KOKORO_VERIFIED_VOICES,
  dubbingCostSchema, dubbingStrategiesSchema, dubbingVoiceEditSchema,
  type DubbingEngineId, type DubbingVoiceOption,
} from "@ai-drama/contracts";
import { noteOperation } from "../admin/operation-log-store";
import { analyzeDubbing, type DubbingAnalysisInput } from "./dubbing-agent";
import { completeDubbingText } from "./dubbing-text";
import { DubbingDirectorStore, type DubbingDirectorFile } from "./dubbing-director-store";
import { DubbingLibrary, dubbingDurationMs, dubbingLineIdSchema, validDubbingUpload, type DubbingJobRecord } from "./dubbing-library";
import { DubbingReplies, type ReplyScope } from "./dubbing-replies";
import { DubbingArchive, type DubbingSqlStore } from "./dubbing-sql";
import type { KokoroSpeech } from "./kokoro-speech";
import type { SpeechResult } from "./speech.service";

type DubbingSynth = (body: unknown, signal: AbortSignal | undefined, key?: string) => Promise<SpeechResult>;

const BAILIAN_VOICES: DubbingVoiceOption[] = [
  { provider: "bailian", voiceId: "longanlingxin_v3.1", name: "龙安灵心", gender: "female", ageFeeling: "青年", traits: ["清亮", "温柔"], roles: ["女主角"], description: "年轻女声，清亮温柔", enabled: true, verified: true },
  { provider: "bailian", voiceId: "xunanchuan_v3.1", name: "许南川", gender: "male", ageFeeling: "中年", traits: ["浑厚", "沉稳"], roles: ["旁白", "父亲"], description: "成熟男声，浑厚沉稳", enabled: true, verified: true },
  { provider: "bailian", voiceId: "longanhuan_v3.1", name: "龙安欢", gender: "female", ageFeeling: "青年", traits: ["活泼"], roles: ["女主角"], description: "年轻女声，活泼", enabled: true, verified: true },
  { provider: "bailian", voiceId: "longanfengyue_v3.1", name: "龙安风悦", gender: "female", ageFeeling: "中年", traits: ["自然", "沉稳"], roles: ["母亲", "旁白"], description: "成熟女声，亲切自然", enabled: true, verified: true },
];

export interface BailianDirectorStatus {
  ready: boolean;
  reason: string | null;
  keyConfigured: boolean;
  maxCallsPerDay: number | null;
  revision: number | null;
}

export interface DubbingTextBinding {
  provider: "deepseek" | "ff-api";
  model: string;
  apiKey: string;
}

function failure(status: number, code: string, message: string): SpeechResult {
  return { status, body: { error: { code, message } } };
}

function kokoroOption(base: (typeof KOKORO_VERIFIED_VOICES)[number], saved?: z.infer<typeof dubbingVoiceEditSchema>): DubbingVoiceOption {
  return {
    provider: "kokoro", voiceId: base.voiceId, name: saved?.name || base.name, gender: saved?.gender || base.gender,
    ageFeeling: saved?.ageFeeling || base.ageFeeling, traits: saved?.traits.length ? [...saved.traits] : [...base.traits],
    roles: saved?.roles.length ? [...saved.roles] : [...base.roles],
    description: saved?.description || `${base.ageFeeling}，${base.traits.join("、")}`,
    enabled: saved?.enabled ?? true, verified: true,
  };
}

export class DubbingDirectorService {
  constructor(private readonly deps: {
    store: DubbingDirectorStore;
    kokoro: KokoroSpeech;
    bailian: () => Promise<BailianDirectorStatus>;
    textBinding: () => Promise<DubbingTextBinding | null>;
    fetchImpl?: typeof fetch;
    library?: DubbingLibrary;
    records?: DubbingSqlStore;
  }) {}
  private readonly replies = new DubbingReplies();
  private readonly owned = new DubbingLibrary(null);
  private library() {
    const file = this.deps.library ?? this.owned;
    return this.deps.records ? new DubbingArchive(file, this.deps.records) : file;
  }

  private catalog(file: DubbingDirectorFile): DubbingVoiceOption[] {
    const edits = new Map(file.voices.map(voice => [voice.voiceId, voice]));
    const kokoro = KOKORO_VERIFIED_VOICES.map(voice => kokoroOption(voice, edits.get(voice.voiceId)));
    const bailian = BAILIAN_VOICES.map(voice => {
      const saved = edits.get(voice.voiceId);
      return saved ? { ...voice, ...saved, provider: "bailian" as const, verified: true, voiceId: voice.voiceId } : voice;
    });
    return [...kokoro, ...bailian];
  }

  private async engines(file: DubbingDirectorFile) {
    const kokoro = await this.deps.kokoro.status();
    const bailian = await this.deps.bailian();
    const saved = file.defaultEngine;
    // An existing Bailian deployment stays the engine until an administrator saves another default.
    const effective: DubbingEngineId | null = saved ?? (bailian.ready ? "bailian" : null);
    return {
      kokoro, bailian, effective,
      list: [
        { id: "kokoro" as const, label: "Kokoro", detail: "本地合成 · 无第三方 API 费用", ready: kokoro.ready, reason: kokoro.reason,
          voiceCount: kokoro.ready ? KOKORO_VERIFIED_VOICES.length : 0, local: true, priced: false, suggested: file.revision === 0 && kokoro.ready },
        { id: "bailian" as const, label: "阿里云百炼", detail: "云端合成 · 按量计费", ready: bailian.ready, reason: bailian.reason,
          voiceCount: BAILIAN_VOICES.length, local: false, priced: true, suggested: false,
          keyConfigured: bailian.keyConfigured, maxCallsPerDay: bailian.maxCallsPerDay },
      ],
    };
  }

  async adminView(): Promise<SpeechResult> {
    const file = await this.deps.store.read();
    const engines = await this.engines(file);
    const text = await this.deps.textBinding().catch(() => null);
    return { status: 200, body: {
      revision: file.revision,
      defaultEngine: engines.effective,
      savedEngine: file.defaultEngine,
      engines: engines.list.map(item => ({ ...item, current: item.id === engines.effective })),
      strategies: file.strategies,
      cost: file.cost,
      sampleText: file.sampleText,
      videoUnderstanding: false,
      textModel: text ? { provider: text.provider, model: text.model, priced: true, configured: true } : { provider: null, model: null, priced: false, configured: false },
      voices: this.catalog(file).map(voice => ({
        ...voice,
        model: voice.provider === "kokoro" ? KOKORO_MODEL : BAILIAN_TTS_MODEL,
        capabilities: voice.provider === "kokoro" ? KOKORO_CAPABILITIES : BAILIAN_CAPABILITIES,
        verifiedLabel: "已验证音色。年龄和特点是创作标签，不是模型官方属性。",
      })),
    } };
  }

  async save(raw: unknown, actor: string): Promise<SpeechResult> {
    const parsed = z.object({
      revision: z.number().int().nonnegative(),
      strategies: dubbingStrategiesSchema,
      cost: dubbingCostSchema,
      sampleText: z.string().trim().min(1).max(80),
    }).strict().safeParse(raw);
    if (!parsed.success) return failure(400, "DUBBING_DIRECTOR_INVALID", "请检查策略、费用保护和试听文本。");
    if (parsed.data.strategies.visual) {
      // The switch is stored, but no video model is called.
    }
    try {
      const next = await this.deps.store.update(parsed.data.revision, current => ({
        ...current, strategies: parsed.data.strategies, cost: parsed.data.cost, sampleText: parsed.data.sampleText,
      }));
      await noteOperation({ actor, action: "保存配音导演策略", target: "AI 配音导演", result: "success", source: "admin/dubbing-director",
        detail: "已保存策略。未记录密钥，也未切换付费调用。" });
      return { status: 200, body: { revision: next.revision, saved: true } };
    } catch (error) {
      const coded = error as { status?: number; code?: string; message?: string };
      return failure(coded.status ?? 503, coded.code ?? "DUBBING_DIRECTOR_STORAGE", coded.message ?? "策略没有保存。");
    }
  }

  async setDefault(raw: unknown, actor: string): Promise<SpeechResult> {
    const parsed = z.object({ revision: z.number().int().nonnegative(), engine: z.enum(["kokoro", "bailian"]) }).strict().safeParse(raw);
    if (!parsed.success) return failure(400, "DUBBING_DIRECTOR_INVALID", "请选择 Kokoro 或阿里云百炼。");
    const file = await this.deps.store.read();
    const engines = await this.engines(file);
    const target = engines.list.find(item => item.id === parsed.data.engine);
    if (!target?.ready) return failure(409, "DUBBING_ENGINE_UNAVAILABLE", target?.reason ?? "这个配音引擎当前不可用，没有切换。");
    try {
      const next = await this.deps.store.update(parsed.data.revision, current => ({ ...current, defaultEngine: parsed.data.engine }));
      await noteOperation({ actor, action: "切换默认配音引擎", target: parsed.data.engine === "kokoro" ? "Kokoro" : "阿里云百炼",
        result: "success", source: "admin/dubbing-director", detail: "只影响之后新建的配音任务。已有录音和已绑定音色保持不变。" });
      return { status: 200, body: { revision: next.revision, defaultEngine: next.defaultEngine } };
    } catch (error) {
      const coded = error as { status?: number; code?: string; message?: string };
      return failure(coded.status ?? 503, coded.code ?? "DUBBING_DIRECTOR_STORAGE", coded.message ?? "默认引擎没有切换。");
    }
  }

  async updateVoice(raw: unknown, actor: string): Promise<SpeechResult> {
    const record = raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : {};
    const revision = z.object({ revision: z.number().int().nonnegative() }).safeParse(record);
    delete record.revision;
    const parsed = dubbingVoiceEditSchema.safeParse(record);
    const known = parsed.success && (KOKORO_VERIFIED_VOICES.some(voice => voice.voiceId === parsed.data.voiceId) || BAILIAN_VOICES.some(voice => voice.voiceId === parsed.data.voiceId));
    if (!parsed.success || !known || !revision.success) return failure(400, "DUBBING_VOICE_UNKNOWN", "只能编辑已经核对过的音色，不能新增或修改音色编号。");
    try {
      const next = await this.deps.store.update(revision.data.revision, current => ({
        ...current,
        voices: [...current.voices.filter(voice => voice.voiceId !== parsed.data.voiceId), parsed.data],
      }));
      await noteOperation({ actor, action: "更新音色资料", target: parsed.data.voiceId, result: "success", source: "admin/dubbing-director",
        detail: "只改了显示名称和创作标签，Voice ID 未变。" });
      return { status: 200, body: { revision: next.revision } };
    } catch (error) {
      const coded = error as { status?: number; code?: string; message?: string };
      return failure(coded.status ?? 503, coded.code ?? "DUBBING_DIRECTOR_STORAGE", coded.message ?? "音色资料没有保存。");
    }
  }

  async synthesize(raw: unknown, signal?: AbortSignal): Promise<SpeechResult> {
    const file = await this.deps.store.read();
    const engines = await this.engines(file);
    if (engines.effective !== "kokoro") {
      return failure(409, "DUBBING_ENGINE_MISMATCH", "当前默认引擎不是 Kokoro。本地合成失败时不会改用阿里云百炼。");
    }
    if (!file.strategies.oneClick && !(raw && typeof raw === "object" && "sample" in raw && raw.sample === true)) {
      return failure(403, "DUBBING_GENERATION_DISABLED", "管理员已关闭一键配音。");
    }
    const instruction = raw && typeof raw === "object" && "instruction" in raw ? raw.instruction : undefined;
    if (typeof instruction === "string" && instruction.trim()) {
      return failure(400, "DUBBING_INSTRUCTION_UNSUPPORTED", "Kokoro 当前不能按表演指令合成。指令只保存在导演建议里，没有传给合成器。");
    }
    return this.deps.kokoro.generate(raw, signal);
  }

  async preview(raw: unknown, signal?: AbortSignal): Promise<SpeechResult> {
    const parsed = z.object({ voiceId: z.string().min(1).max(64) }).strict().safeParse(raw);
    if (!parsed.success || !parsed.data.voiceId.startsWith("kokoro:")) {
      return failure(400, "DUBBING_PREVIEW_PAID", "百炼试听会产生费用，请到密钥页使用原有的确认试音。这里不会代发。");
    }
    return this.deps.kokoro.generate({ voiceId: parsed.data.voiceId, sample: true }, signal);
  }

  async studio(accountId: string): Promise<SpeechResult> {
    const view = await this.adminView();
    const body = view.body as {
      defaultEngine: DubbingEngineId | null; strategies: DubbingDirectorFile["strategies"]; voices: Array<DubbingVoiceOption & { model: string }>;
      engines: Array<{ id: DubbingEngineId; ready: boolean; reason: string | null; label: string }>; textModel: { configured: boolean; priced: boolean; provider: string | null };
      cost: DubbingDirectorFile["cost"]; videoUnderstanding: false;
    };
    const engine = body.defaultEngine;
    const current = body.engines.find(item => item.id === engine);
    const voices = body.voices.filter(voice => voice.provider === engine && voice.enabled);
    return { status: 200, body: {
      accountId, engine, engineLabel: engine === "kokoro" ? "Kokoro · 本地" : engine === "bailian" ? "阿里云百炼 · 云端" : "未选择配音引擎",
      available: Boolean(current?.ready && voices.length),
      reason: current?.reason ?? (engine ? null : "尚未设置默认配音引擎。"),
      recommendationEnabled: body.strategies.recommend,
      generationEnabled: body.strategies.oneClick,
      lockEnabled: body.strategies.lockVoice,
      perTaskLimit: body.cost.perTaskLimit,
      showBatchPreview: body.cost.showBatchPreview,
      performanceEnabled: body.strategies.performance,
      videoUnderstanding: false,
      textModel: body.textModel,
      voices,
    } };
  }

  async analyze(raw: unknown, signal?: AbortSignal): Promise<SpeechResult> {
    const parsed = z.object({
      confirmTextCost: z.boolean().optional(),
      characterId: z.string().max(80),
      characterName: z.string().min(1).max(40),
      profile: z.string().max(800).default(""),
      line: z.string().min(1).max(160),
      context: z.string().max(400).default(""),
      scene: z.string().max(400).default(""),
      durationMs: z.number().int().nonnegative().nullable().default(null),
      lockedVoiceId: z.string().max(64).optional(),
      usedVoiceIds: z.array(z.string().max(64)).max(12).default([]),
      exclude: z.array(z.string().max(64)).max(12).default([]),
      disliked: z.array(z.string().max(64)).max(12).default([]),
    }).strict().safeParse(raw);
    if (!parsed.success) return failure(400, "DUBBING_AGENT_INVALID", "请提供角色和对白后再分析。");
    const file = await this.deps.store.read();
    if (!file.strategies.recommend && file.revision > 0) return failure(403, "DUBBING_RECOMMEND_DISABLED", "管理员已关闭智能推荐，可以手动选择音色。");
    const engines = await this.engines(file);
    if (!engines.effective) return failure(409, "DUBBING_ENGINE_UNAVAILABLE", "尚未设置可用的默认配音引擎。");
    const voices = this.catalog(file).filter(voice => voice.provider === engines.effective && voice.enabled);
    const binding = await this.deps.textBinding().catch(() => null);
    if (binding && parsed.data.confirmTextCost !== true) {
      return failure(409, "DUBBING_TEXT_CONFIRMATION", "这次分析会调用文本模型并可能计费。确认后才会发送，不会自动改用另一个模型。");
    }
    const input: DubbingAnalysisInput = { ...parsed.data, videoEvidence: false, voices };
    try {
      const analysis = binding && parsed.data.confirmTextCost
        ? await analyzeDubbing(input, (system, user) => completeDubbingText({
          provider: binding.provider, model: binding.model, apiKey: binding.apiKey, system, user,
          fetchImpl: this.deps.fetchImpl ?? fetch, signal,
        }), { priced: true, provider: binding.provider })
        : await analyzeDubbing(input, null);
      if (!file.strategies.performance) {
        analysis.result.sceneEmotion = "";
        analysis.result.recommendations = analysis.result.recommendations.map(item => ({
          ...item, speed: 1, performanceGuide: "", emotion: "",
        }));
      }
      if (file.strategies.visual) analysis.result.warnings.unshift("已打开结合画面，但当前没有视频理解模型，本次没有观看视频。");
      return { status: 200, body: analysis };
    } catch (error) {
      const coded = error as { code?: string; message?: string };
      return failure(502, coded.code ?? "DUBBING_AGENT_FAILED", coded.message ?? "这次没有得到可用的音色推荐。");
    }
  }

  async routeSpeech(raw: unknown, signal: AbortSignal | undefined, bailian: (body: unknown, signal?: AbortSignal) => Promise<SpeechResult>, frozen?: DubbingEngineId, scope?: ReplyScope): Promise<SpeechResult> {
    const parsed = z.object({
      voiceId: z.string().min(1).max(64),
      confirmed: z.boolean().optional(),
      sample: z.literal(true).optional(),
      text: z.string().max(160).optional(),
      speed: z.number().min(0.7).max(1.4).optional(),
      instruction: z.string().max(500).optional(),
      idempotencyKey: z.string().uuid().optional(),
    }).strict().safeParse(raw);
    if (!parsed.success || (parsed.data.sample !== true && !parsed.data.text?.trim())) {
      return failure(400, "DUBBING_SPEECH_INVALID", "请选择音色，并提供试听或一句台词。");
    }
    const file = await this.deps.store.read();
    const engines = await this.engines(file);
    const engine = frozen ?? engines.effective;
    if (!engine) return failure(409, "DUBBING_ENGINE_UNAVAILABLE", "尚未设置可用的默认配音引擎。");
    const current = engine === "kokoro" ? engines.kokoro : engines.bailian;
    if (!current.ready) return failure(503, "DUBBING_ENGINE_UNAVAILABLE", (current.reason ?? "当前配音引擎不可用。") + "没有自动改用另一个引擎。");
    const voice = this.catalog(file).find(item => item.voiceId === parsed.data.voiceId && item.enabled);
    if (!voice || voice.provider !== engine) {
      return failure(409, "DUBBING_VOICE_MISMATCH", "这个音色不属于当前配音引擎，请重新匹配。没有自动改用另一个引擎。");
    }
    if (!file.strategies.oneClick && !parsed.data.sample) {
      return failure(403, "DUBBING_GENERATION_DISABLED", "管理员已关闭一键配音。");
    }
    if (engine === "bailian" && parsed.data.confirmed !== true) {
      return failure(409, "DUBBING_COST_CONFIRMATION", "百炼配音会产生费用。确认后才会发送。");
    }
    const model = engine === "kokoro" ? KOKORO_MODEL : BAILIAN_TTS_MODEL;
    const input = parsed.data.sample ? { voiceId: voice.voiceId, sample: true } : {
      voiceId: voice.voiceId, text: parsed.data.text!.trim(), speed: parsed.data.speed ?? 1,
      ...(engine === "bailian" ? { instruction: parsed.data.instruction?.trim() || undefined } : {}),
    };
    const generate = async () => {
      const result = engine === "kokoro"
        ? await this.deps.kokoro.generate(input, signal)
        : await bailian({ ...input, confirmed: true }, signal);
      return { ...result, headers: { "X-Dubbing-Engine": engine, "X-Dubbing-Model": model, ...result.headers } };
    };
    return scope && parsed.data.idempotencyKey
      ? this.replies.run(scope, engine, parsed.data.idempotencyKey, [model, input], generate)
      : generate();
  }

  async listVoices(accountId: string, projectId: string): Promise<SpeechResult> {
    return { status: 200, body: { voices: await this.library().voices(accountId, projectId) } };
  }

  async saveVoice(accountId: string, projectId: string, raw: unknown): Promise<SpeechResult> {
    const parsed = z.object({
      characterId: z.string().min(1).max(80),
      voiceId: z.string().min(1).max(64),
      speed: z.number().min(0.7).max(1.4),
      instruction: z.string().max(500).default(""),
      locked: z.boolean(),
    }).strict().safeParse(raw);
    if (!parsed.success) return failure(400, "DUBBING_VOICE_INVALID", "角色音色资料不完整。");
    const file = await this.deps.store.read();
    if (parsed.data.locked && !file.strategies.lockVoice) {
      return failure(403, "DUBBING_LOCK_DISABLED", "管理员已关闭跨集锁定。");
    }
    const engines = await this.engines(file);
    const voice = this.catalog(file).find(item => item.voiceId === parsed.data.voiceId && item.enabled);
    if (!engines.effective || !voice || voice.provider !== engines.effective) {
      return failure(409, "DUBBING_VOICE_MISMATCH", "只能绑定当前默认引擎里已启用的音色。");
    }
    const saved = await this.library().saveVoice(accountId, projectId, {
      ...parsed.data, engine: engines.effective, model: engines.effective === "kokoro" ? KOKORO_MODEL : BAILIAN_TTS_MODEL,
    });
    return { status: 200, body: saved };
  }

  async listTakes(accountId: string, projectId: string): Promise<SpeechResult> {
    return { status: 200, body: { takes: await this.library().takes(accountId, projectId) } };
  }

  async listJobs(accountId: string, projectId: string): Promise<SpeechResult> {
    return { status: 200, body: { jobs: (await this.library().jobs(accountId, projectId)).map(job => this.present(job)) } };
  }

  async exportArchive(projectId: string, episodeId?: string): Promise<SpeechResult> {
    const library = this.library();
    if (!(library instanceof DubbingArchive)) return failure(404, "DUBBING_EXPORT_UNAVAILABLE", "正式录音导出需要已迁移的数据库。");
    if (episodeId !== undefined && !z.string().min(1).max(80).safeParse(episodeId).success) {
      return failure(400, "DUBBING_EPISODE_INVALID", "分集编号无效。");
    }
    try {
      return { status: 200, body: await library.exportZip(projectId, episodeId), headers: { "Content-Type": "application/zip", "Content-Disposition": "attachment; filename=\"dubbing.zip\"" } };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "DUBBING_EXPORT_TOO_LARGE") {
        return failure(413, "DUBBING_EXPORT_TOO_LARGE", "导出录音过多，请分集下载。");
      }
      return failure(503, "DUBBING_EXPORT_UNAVAILABLE", "正式录音读取失败，请稍后重新导出。");
    }
  }

  async adoptTake(accountId: string, projectId: string, raw: unknown, wav?: Buffer): Promise<SpeechResult> {
    // Never allow a client to replace the binary or attribution of an existing take.
    const selection = z.object({ takeId: z.string().uuid(), lineId: dubbingLineIdSchema }).strict().safeParse(raw);
    if (selection.success && wav === undefined) {
      const selected = await this.library().selectTake(accountId, projectId, selection.data.takeId, selection.data.lineId);
      if (!selected) return failure(404, "DUBBING_TAKE_NOT_FOUND", "这句台词没有对应的录音版本。");
      return { status: 200, body: selected };
    }
    const parsed = z.object({
      episodeId: z.string().min(1).max(80), shotId: z.string().min(1).max(80), lineId: dubbingLineIdSchema,
      characterId: z.string().min(1).max(80), voiceId: z.string().min(1).max(64), engine: z.enum(["kokoro", "bailian", "import"]),
      model: z.string().min(1).max(80), adopted: z.boolean(), durationMs: z.number().int().nonnegative(),
      wavBase64: z.string().min(16).max(2_000_000).optional(),
    }).strict().safeParse(raw);
    if (!parsed.success || (wav === undefined) === (parsed.data.wavBase64 === undefined)) {
      return failure(400, "DUBBING_TAKE_INVALID", "请提供一份录音和对应的台词信息。");
    }
    const { wavBase64, ...meta } = parsed.data;
    const bytes = wav ?? Buffer.from(wavBase64!, "base64");
    if (!validDubbingUpload(bytes)) return failure(400, "DUBBING_TAKE_INVALID", "请上传 120 秒以内的 24 kHz 单声道 PCM16 WAV。");
    if (meta.engine === "import" || meta.voiceId === "imported") {
      meta.engine = "import";
      meta.model = "import";
      meta.voiceId = "imported";
    } else if (meta.engine === "kokoro"
      ? meta.model !== KOKORO_MODEL || !KOKORO_VERIFIED_VOICES.some(item => item.voiceId === meta.voiceId)
      : meta.model !== BAILIAN_TTS_MODEL || !BAILIAN_VOICES.some(item => item.voiceId === meta.voiceId)) {
      return failure(400, "DUBBING_VOICE_MISMATCH", "请核对录音原本使用的引擎和音色，或选择导入录音。");
    }
    try {
      const record = await this.library().adopt(accountId, projectId, { ...meta, durationMs: dubbingDurationMs(bytes) }, bytes);
      return { status: 201, body: record };
    } catch {
      return failure(503, "DUBBING_ARCHIVE_UNAVAILABLE", "录音未能保存到服务器，请稍后重试。");
    }
  }

  async readTake(accountId: string, projectId: string, takeId: string): Promise<SpeechResult> {
    const found = await this.library().readTake(accountId, projectId, takeId);
    if (!found) return failure(404, "DUBBING_TAKE_NOT_FOUND", "没有找到这版录音。");
    return { status: 200, body: found.wav, headers: { "X-Dubbing-Engine": found.record.engine } };
  }

  async readJob(accountId: string, projectId: string, jobId: string): Promise<SpeechResult> {
    const job = await this.library().findJob(accountId, projectId, jobId);
    return job ? { status: 200, body: this.present(job) } : failure(404, "DUBBING_JOB_NOT_FOUND", "没有找到这个配音任务。");
  }

  async cancelJob(accountId: string, projectId: string, jobId: string): Promise<SpeechResult> {
    const job = await this.library().cancelJob(accountId, projectId, jobId);
    if (!job) return failure(404, "DUBBING_JOB_NOT_FOUND", "没有找到这个配音任务。");
    if (job.status !== "cancelled") return failure(409, "DUBBING_JOB_FINISHED", "任务已结束，无需取消。");
    return { status: 200, body: this.present(job) };
  }

  // A second tab may use a different idempotency key. Serialize admission and
  // execution per project, but let cancellation update the task independently.
  private async withProjectRunner(projectId: string, work: () => Promise<SpeechResult>): Promise<SpeechResult> {
    const unlock = await this.library().tryLock(projectId);
    if (!unlock) return failure(409, "DUBBING_JOB_BUSY", "作品已有任务在执行，没有再次开始。");
    try { return await work(); }
    finally { await unlock(); }
  }

  async createJob(accountId: string, projectId: string, raw: unknown, signal: AbortSignal | undefined, bailian: DubbingSynth): Promise<SpeechResult> {
    const parsed = jobSchema.safeParse(raw);
    if (!parsed.success) return failure(400, "DUBBING_JOB_INVALID", "请在同一集内选择不重复的台词，每次最多 40 句。");
    const library = this.library();
    const request = parsed.data;
    const existing = await library.findJob(accountId, projectId, request.idempotencyKey);
    if (existing) return { status: 200, body: this.present(existing) };
    return this.withProjectRunner(projectId, async () => {
      const jobs = await library.jobs(accountId, projectId);
      const replay = jobs.find(job => job.idempotencyKey === request.idempotencyKey);
      if (replay) return { status: 200, body: this.present(replay) };
      const open = jobs.find(job => job.status === "queued" || job.status === "running");
      if (open) {
        return failure(409, "DUBBING_JOB_ACTIVE", this.present(open).detached
          ? "上一次配音任务的执行已经中断。可以继续或取消，没有再创建一个。"
          : "已有配音任务在执行。可以恢复该任务，没有再创建一个。");
      }
      const file = await this.deps.store.read();
      if (!file.strategies.oneClick) return failure(403, "DUBBING_GENERATION_DISABLED", "管理员已关闭一键配音。");
      const limit = Math.min(40, file.cost.perTaskLimit);
      if (request.lines.length > limit) return failure(400, "DUBBING_TASK_LIMIT", `每次最多生成 ${limit} 句，请减少台词数量。`);
      const engines = await this.engines(file);
      if (!engines.effective) return failure(409, "DUBBING_ENGINE_UNAVAILABLE", "尚未设置可用的默认配音引擎。");
      if (engines.effective === "bailian" && request.confirmed !== true) {
        return failure(409, "DUBBING_COST_CONFIRMATION", "百炼配音会产生费用。确认后才会创建任务。");
      }
      const voices = new Set(this.catalog(file).filter(v => v.enabled && v.provider === engines.effective).map(v => v.voiceId));
      if (request.lines.some(line => !voices.has(line.voiceId))) {
        return failure(409, "DUBBING_VOICE_MISMATCH", "任务包含当前引擎不可用的音色，请重新匹配。");
      }
      const adopted = new Set((await library.takes(accountId, projectId)).filter(item => item.adopted).map(item => item.lineId));
      const job: DubbingJobRecord = {
        id: request.idempotencyKey, projectId, engine: engines.effective,
        model: engines.effective === "kokoro" ? KOKORO_MODEL : BAILIAN_TTS_MODEL,
        idempotencyKey: request.idempotencyKey, status: "queued", createdAt: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + 20_000).toISOString(),
        lines: request.lines.map(line => ({
          ...line, speechKey: randomUUID(),
          status: !request.regenerate && adopted.has(line.lineId) ? "skipped" : "pending",
        })),
      };
      await library.putJob(accountId, projectId, job);
      return this.runJob(accountId, projectId, job, signal, bailian);
    });
  }

  async resumeJob(accountId: string, projectId: string, jobId: string, signal: AbortSignal | undefined, bailian: DubbingSynth, confirmed = false): Promise<SpeechResult> {
    return this.withProjectRunner(projectId, async () => {
      const library = this.library();
      const job = await library.findJob(accountId, projectId, jobId);
      if (!job) return failure(404, "DUBBING_JOB_NOT_FOUND", "没有找到这个配音任务。");
      if (job.status === "done") return { status: 200, body: this.present(job) };
      const jobs = await library.jobs(accountId, projectId);
      if (jobs.some(other => other.id !== job.id && (other.status === "running" || other.status === "queued"))) {
        return failure(409, "DUBBING_JOB_ACTIVE", "请先处理当前作品中尚未完成的配音任务。");
      }
      const outgoing = job.lines.filter(line => (line.status === "pending" || line.status === "failed")
        && line.billing !== "submitted" && line.billing !== "unarchived");
      if (outgoing.length) {
        const file = await this.deps.store.read();
        if (!file.strategies.oneClick) return failure(403, "DUBBING_GENERATION_DISABLED", "管理员已关闭一键配音。");
        if (outgoing.length > Math.min(40, file.cost.perTaskLimit)) return failure(400, "DUBBING_TASK_LIMIT", "剩余台词超过当前单次任务上限。");
        if (job.engine === "bailian" && confirmed !== true) {
          return failure(409, "DUBBING_COST_CONFIRMATION", "原任务使用百炼，继续生成可能产生费用。请确认后再继续。");
        }
      }
      // Persist failed → pending before reclaiming an orphan, including paid lines.
      // Keep the billing marker and speech key intact so reclaim never resubmits.
      for (const line of job.lines) {
        if (line.status === "failed") line.status = "pending";
      }
      return this.runJob(accountId, projectId, job, signal, bailian, job.status === "cancelled");
    });
  }

  private async runJob(accountId: string, projectId: string, job: DubbingJobRecord, signal: AbortSignal | undefined, bailian: DubbingSynth, reopenCancelled = false): Promise<SpeechResult> {
    const library = this.library();
    const beat = setInterval(() => { void library.touchLease(accountId, projectId, job.id).catch(() => undefined); }, 5_000);
    const cancelled = async () => {
      const latest = await library.findJob(accountId, projectId, job.id);
      return !latest || latest.status === "cancelled" || signal?.aborted;
    };
    const save = async (reopen = false) => {
      job.leaseExpiresAt = job.status === "running" ? new Date(Date.now() + 20_000).toISOString() : undefined;
      return this.present(await library.putJob(accountId, projectId, job, reopen));
    };
    try {
      job.status = "running";
      const started = await save(reopenCancelled);
      if (started.status === "cancelled") return { status: 200, body: started };
      for (const line of job.lines) {
        if (line.status === "done" || line.status === "skipped") continue;
        if (await cancelled()) {
          job.status = "cancelled";
          break;
        }
        if (line.billing === "submitted" || line.billing === "unarchived") {
          await this.recoverChargedLine(library, projectId, job, line);
        } else {
          const spoken = await this.routeSpeech({
            voiceId: line.voiceId, text: line.text, speed: line.speed, confirmed: true, idempotencyKey: line.speechKey,
            ...(job.engine === "bailian" && line.instruction ? { instruction: line.instruction } : {}),
          }, signal, async (body, next) => await cancelled()
            ? failure(409, "DUBBING_JOB_CANCELLED", "任务已取消，没有发送到百炼。")
            : bailian(body, next, line.speechKey), job.engine, { accountId, projectId });
          const code = speechCode(spoken);
          if (code === "DUBBING_JOB_CANCELLED") {
            job.status = "cancelled";
            break;
          }
          if (spoken.status === 200 && Buffer.isBuffer(spoken.body)) {
            try {
              const take = await library.adopt(accountId, projectId, {
                episodeId: line.episodeId || "episode", shotId: line.shotId || line.lineId, lineId: line.lineId,
                characterId: line.characterId, engine: job.engine, model: job.model, voiceId: line.voiceId,
                adopted: false, durationMs: 1, speechKey: line.speechKey,
              }, spoken.body);
              line.status = "done";
              line.takeId = take.id;
              line.error = undefined;
            } catch (error) {
              const failed = error as { code?: string; message?: string };
              line.status = "failed";
              if (job.engine === "bailian" && failed.code === "DUBBING_ARCHIVE_INCOMPLETE") line.billing = "submitted";
              else if (job.engine === "bailian") line.billing = "unarchived";
              line.error = failed.code === "DUBBING_ARCHIVE_INCOMPLETE"
                ? failed.message
                : job.engine === "bailian"
                  ? "百炼已返回录音，但没有写入对象存储。没有再次扣费。重新生成需要再次确认费用。"
                  : (failed.message ?? "这句没有归档。");
            }
          } else if (job.engine === "bailian" && code && CHARGED_SPEECH.has(code)) {
            line.billing = "submitted";
            await this.recoverChargedLine(library, projectId, job, line);
          } else {
            line.status = "failed";
            // Only these responses prove that the provider did not accept the request.
            // Persist a fresh reservation key before a user-confirmed retry.
            if (job.engine === "bailian" && (code === "BAILIAN_SPEECH_REJECTED" || code === "BAILIAN_SPEECH_CANCELLED")) {
              line.speechKey = randomUUID();
            }
            line.error = speechMessage(spoken) ?? "这句没有生成。";
          }
        }
        const saved = await save();
        if (saved.status === "cancelled") return { status: 200, body: saved };
      }
      if (job.status !== "cancelled") job.status = job.lines.some(line => line.status === "failed") ? "partial" : "done";
      return { status: 200, body: await save() };
    } finally { clearInterval(beat); }
  }

  private async recoverChargedLine(library: ReturnType<DubbingDirectorService["library"]>, projectId: string, job: DubbingJobRecord, line: DubbingJobRecord["lines"][number]) {
    if ("reclaim" in library && line.speechKey) {
      const taken = await library.reclaim(projectId, line.speechKey, {
        episodeId: line.episodeId || "episode", shotId: line.shotId || line.lineId, lineId: line.lineId,
        characterId: line.characterId, engine: job.engine, model: job.model, voiceId: line.voiceId,
        adopted: false, durationMs: 1,
      }).catch(() => null);
      if (taken) {
        line.status = "done";
        line.takeId = taken.id;
        line.error = undefined;
        return;
      }
    }
    line.status = "failed";
    line.billing = "unarchived";
    line.error = "这句已经向百炼提交，音频没有归档。没有再次扣费。重新生成需要再次确认费用。";
  }

  private present(job: DubbingJobRecord): DubbingJobRecord {
    const active = job.status === "queued" || job.status === "running";
    const fresh = Boolean(job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) > Date.now());
    return { ...job, detached: active && !fresh };
  }
}

const CHARGED_SPEECH = new Set(["BAILIAN_SPEECH_DUPLICATE", "BAILIAN_SPEECH_UNKNOWN"]);

function speechCode(result: SpeechResult) {
  const body = result.body as { error?: { code?: string } } | undefined;
  return body?.error?.code;
}

function speechMessage(result: SpeechResult) {
  const body = result.body as { error?: { message?: string } } | undefined;
  return body?.error?.message;
}

const jobSchema = z.object({
  idempotencyKey: z.string().uuid(),
  regenerate: z.boolean().default(false),
  confirmed: z.boolean().optional(),
  lines: z.array(z.object({
    lineId: dubbingLineIdSchema,
    text: z.string().min(1).max(160),
    voiceId: z.string().min(1).max(64),
    speed: z.number().min(0.7).max(1.4),
    instruction: z.string().max(500).trim().refine(value => !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\r\n\t]/g, ""))).optional(),
    characterId: z.string().min(1).max(80),
    episodeId: z.string().min(1).max(80).default("episode"),
    shotId: z.string().min(1).max(80).default("shot"),
  }).strict()).min(1).max(40),
}).strict().refine(({ lines }) => new Set(lines.map(line => line.episodeId)).size === 1
  && new Set(lines.map(line => line.lineId)).size === lines.length);
