import {
  BAILIAN_CAPABILITIES, BAILIAN_TTS_MODEL, FilmNotSentError, bailianBillableCharacters, filmMediaObjectSchema,
  type DubbingVoiceOption, type FilmBlocker, type FilmExecutionRequest, type FilmExecutionResult,
  type FilmProductionRun, type FilmShot,
} from "@ai-drama/contracts";
import {
  assertFilmDependencies, creatorAccountIdFromActor, filmAmountUnits, filmCallInputHash, filmCurrentArtifacts, filmHash,
  isOperatorPersonalOwnerId,
} from "@ai-drama/domain";
import {
  filmAllShots, filmFindArtifact, filmMaterialize, filmObjectKey, filmSha256, type FilmMediaTools, type FilmObjectStore,
} from "@ai-drama/providers";
import type { BailianTtsAdminService } from "../admin/bailian-tts-admin.service";
import { BailianSpeech } from "./bailian-speech";
import type { SpeechReservation } from "./bailian-speech-budget";
import { isBailianTtsConfig, type renderBailianTts } from "./bailian-tts-transport";
import { matchDubbingVoices } from "./dubbing-agent";
import type { DubbingDirectorService } from "./dubbing-director.service";
import { dubbingDurationMs, validDubbingUpload, type DubbingTakeRecord } from "./dubbing-library";
import type { DubbingSqlStore } from "./dubbing-sql";
import { filmMediaLock } from "./film-media-grants";

type Line = FilmShot["dialogue"][number];
interface Dependencies extends FilmMediaTools {
  workspaceId: string;
  objects: Pick<FilmObjectStore, "put">;
  admin: Pick<BailianTtsAdminService, "view" | "runtime"> | null;
  director: Pick<DubbingDirectorService, "studio">;
  records: Pick<DubbingSqlStore, "voices" | "adopt" | "reclaim" | "readTake">;
  archiveReady?: () => Promise<boolean>;
  reserveFor(limit: number): SpeechReservation;
  /** Operator-verified upper bound per billable character. The public preview price is never an authorization. */
  unitPrice?: string;
  render?: typeof renderBailianTts;
}
interface Profile {
  model: string; revision: number; unitPrice: string; currency: "CNY"; voices: DubbingVoiceOption[];
  perTaskLimit: number; lockEnabled: boolean;
}
interface Selection extends Profile {
  locks: { characterId: string; voiceId: string; speed: number }[];
}
interface Recording {
  episodeId: string; shotId: string; lineId: string; characterId: string; voiceId: string;
  voiceName: string; speed: number; checksum: string; durationMs: number;
}
function refuse(code: string, message: string): never { throw new FilmNotSentError(code, message); }
function unavailable(): never { return refuse("FILM_TTS_UNAVAILABLE", "请在配音后台启用通过试音的百炼配置、角色选声和一键配音。"); }
function account(run: FilmProductionRun, workspaceId: string) {
  const creator = creatorAccountIdFromActor(run.actorId);
  // Operators can act on personal works as well as use the unscoped owner view.
  const operator = run.actorId === "server-owner" && (run.ownerAccountId === null || isOperatorPersonalOwnerId(run.ownerAccountId));
  if (run.workspaceId !== workspaceId || !(operator || (creator && creator === run.ownerAccountId)))
    refuse("FILM_SPEECH_FORBIDDEN", "无法核实作品和配音账号。");
  if (!run.input.policy.autoVideo || run.input.policy.audioPolicy !== "replace-dialogue" || run.input.policy.currency !== "CNY")
    refuse("FILM_SPEECH_POLICY_INVALID", "本次任务没有授权自动配音。");
  return creator ?? "server-owner";
}
function selection(run: FilmProductionRun): Selection {
  const lock = filmFindArtifact(run, "configuration");
  const tts = filmMediaLock<Selection>(run, lock, "tts");
  if (lock?.kind !== "configuration" || lock.contentHash !== filmHash(lock.content) || !tts || tts.model !== BAILIAN_TTS_MODEL)
    refuse("FILM_TTS_LOCK_MISSING", "没有找到已锁定的百炼配音配置。");
  return tts;
}
function billable(text: unknown) {
  if (typeof text !== "string" || text.trim().length > BAILIAN_CAPABILITIES.maxTextCharacters
    || !/[\p{L}\p{N}]/u.test(text) || /[\p{Cc}\p{Cs}]/u.test(text))
    refuse("FILM_SPEECH_INVALID", "请按句拆分对白并去除控制字符，每句最多 160 字。");
  return bailianBillableCharacters(text);
}
function choose(run: FilmProductionRun, shot: FilmShot, line: Line, profile: Selection) {
  const change = run.rework?.targetKind === "speech" && run.rework.lineId === line.lineId ? run.rework : undefined;
  const adopted = filmCurrentArtifacts(run).filter(a => a.kind === "speech");
  const prior = adopted.find(a => a.content.lineId === line.lineId && a.content.characterId === line.characterId)
    ?? adopted.find(a => a.content.characterId === line.characterId);
  const locked = profile.locks.find(l => l.characterId === line.characterId);
  let voiceId = change?.voiceId ?? prior?.content.voiceId ?? locked?.voiceId;
  const speed = change?.speed ?? prior?.content.speed ?? locked?.speed ?? 1;
  if (!voiceId) {
    const characters = filmFindArtifact(run, "characters")?.content.characters;
    const role = Array.isArray(characters) ? characters.find(c => c?.id === line.characterId) : undefined;
    voiceId = matchDubbingVoices({
      characterId: line.characterId, characterName: role?.name ?? line.characterId,
      profile: [role?.speechStyle, role?.appearance, role?.background].join(" "), line: line.text,
      context: shot.action, scene: shot.environment, durationMs: shot.durationMs, videoEvidence: false,
      usedVoiceIds: adopted.map(a => String(a.content.voiceId)), exclude: [], disliked: [], voices: profile.voices,
    }).result.recommendations[0]?.voiceId;
  }
  const voice = profile.voices.find(v => v.voiceId === voiceId);
  if (!voice || typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.7 || speed > 1.4)
    refuse("FILM_VOICE_INVALID", "锁定的音色或语速不可用，请重新选择。");
  return { voiceId: voice.voiceId, voiceName: voice.name, speed };
}

// Stable, run-scoped aliases keep 120-character Film IDs distinct in 80-character archive columns.
function archiveIds(run: FilmProductionRun, shot: FilmShot, line: Line) {
  const alias = (kind: string, value: unknown) => "film-" + filmHash([kind, run.id, value]);
  return { episodeId: alias("episode", shot.episodeNo), shotId: alias("shot", [shot.episodeNo, shot.shotId]),
    lineId: alias("line", [shot.shotId, line.lineId, line.characterId, line.text]), characterId: alias("character", line.characterId) };
}
function identity(record: Recording) {
  return { episodeId: record.episodeId, shotId: record.shotId, lineId: record.lineId, characterId: record.characterId,
    engine: "bailian" as const, model: BAILIAN_TTS_MODEL, voiceId: record.voiceId, adopted: false, durationMs: record.durationMs };
}
function localReceipt(callId: string) { return "film-recording:" + callId; }
function archiveMismatch(record: Recording, take: DubbingTakeRecord, projectId: string) {
  return take.projectId !== projectId || take.episodeId !== record.episodeId || take.lineId !== record.lineId
    || take.shotId !== record.shotId || take.characterId !== record.characterId || take.voiceId !== record.voiceId
    || take.engine !== "bailian" || take.model !== BAILIAN_TTS_MODEL || take.durationMs !== record.durationMs || take.checksum !== record.checksum;
}

/** One Film ledger operation per utterance, one existing voice quota hold, at most one HTTP dispatch. */
export class FilmAutoSpeech {
  constructor(private readonly deps: Dependencies) {}

  private async current(accountId: string) {
    const admin = this.deps.admin ?? unavailable();
    const unitPrice = this.deps.unitPrice;
    if (!unitPrice || !/^\d{1,7}(?:\.\d{1,8})?$/.test(unitPrice) || filmAmountUnits(unitPrice) === 0n)
      refuse("FILM_TTS_PRICE_REQUIRED", "请设置百炼配音的单个计费字符费用上限。");
    const view = await admin.view();
    if (!view.enabled || !view.productionAllowed || !view.keyConfigured || view.verification !== "passed"
      || !view.recommendationEnabled || !view.generationEnabled) unavailable();
    if (this.deps.archiveReady && !await this.deps.archiveReady())
      refuse("FILM_TTS_ARCHIVE_REQUIRED", "配音归档尚未就绪，未发送配音。");
    const studio = await this.deps.director.studio(accountId);
    const catalog = studio.body as { engine?: string; available?: boolean; generationEnabled?: boolean; recommendationEnabled?: boolean;
      lockEnabled?: boolean; perTaskLimit: number; voices: DubbingVoiceOption[] };
    if (studio.status !== 200 || !catalog.available || catalog.engine !== "bailian" || !catalog.generationEnabled
      || !catalog.recommendationEnabled || !Number.isInteger(catalog.perTaskLimit) || catalog.perTaskLimit < 1 || catalog.perTaskLimit > 40) unavailable();
    const voices = catalog.voices.filter(v => v.provider === "bailian" && v.enabled && v.verified)
      .map(({ provider, voiceId, name, gender, ageFeeling, traits, roles, description, enabled, verified }) =>
        ({ provider, voiceId, name, gender, ageFeeling, traits, roles, description, enabled, verified }));
    const runtime = await admin.runtime();
    if (!voices.length || !runtime || !isBailianTtsConfig(runtime) || !runtime.generationEnabled || !runtime.recommendationEnabled
      || runtime.workspaceId !== view.workspaceId || runtime.maxCallsPerDay !== view.maxCallsPerDay
      || !Number.isInteger(runtime.maxCallsPerDay) || runtime.maxCallsPerDay < 1 || runtime.maxCallsPerDay > 10_000
      || (await admin.view()).revision !== view.revision) unavailable();
    const profile: Profile = { model: BAILIAN_TTS_MODEL, revision: view.revision, unitPrice, currency: "CNY", voices,
      perTaskLimit: catalog.perTaskLimit, lockEnabled: catalog.lockEnabled === true };
    return { profile, runtime };
  }

  async ready() {
    const blockers: FilmBlocker[] = [];
    try { await this.current("film-preflight"); }
    catch (e) {
      blockers.push(e instanceof FilmNotSentError ? { code: e.code, message: e.message }
        : { code: "FILM_TTS_UNAVAILABLE", message: "暂时无法确认配音后台配置。" });
    }
    return { ready: !blockers.length, blockers };
  }

  async freeze(run: FilmProductionRun): Promise<Selection> {
    const { profile } = await this.current(account(run, this.deps.workspaceId));
    const locks = (await this.deps.records.voices(run.projectId))
      .filter(v => profile.lockEnabled && v.locked && v.engine === "bailian" && v.model === profile.model)
      .map(({ characterId, voiceId, speed }) => ({ characterId, voiceId, speed }));
    return { ...profile, locks };
  }

  async quote(run: FilmProductionRun, metadata: Record<string, unknown>) {
    account(run, this.deps.workspaceId);
    const profile = selection(run);
    const cost = filmAmountUnits(profile.unitPrice) * BigInt(billable(metadata.text));
    if (cost <= 0n || cost >= 100000000000000000n) refuse("FILM_TTS_PRICE_INVALID", "配音报价无效。");
    return { maximumAmount: String(cost / 100000000n) + "." + String(cost % 100000000n).padStart(8, "0"), currency: profile.currency };
  }

  private bound(request: FilmExecutionRequest, shot: FilmShot, line: Line) {
    const { run, operation, call } = request;
    const actor = account(run, this.deps.workspaceId);
    const current = filmAllShots(run);
    const source = current.find(s => s.shot.shotId === shot.shotId);
    const refs = operation.dependencies ?? [];
    assertFilmDependencies(run, refs);
    if (operation.metadata?.mediaGrantHash !== run.mediaGrants?.find(g => g.media.tts)?.hash
      || request.signal?.aborted || call.stage !== request.stage || !["postprocess", "cinedance"].includes(request.stage)
      || call.runId !== run.id || call.kind !== "tts" || operation.kind !== "tts" || call.generation !== run.generation
      || call.operationKey !== operation.operationKey || filmHash(call.operation) !== filmHash(operation)
      || call.inputHash !== filmCallInputHash(run, request.stage, operation) || operation.operationKey !== "speech:" + line.lineId
      || operation.metadata?.shotId !== shot.shotId || operation.metadata.lineId !== line.lineId
      || !source || filmHash(source.shot) !== filmHash(shot) || !shot.dialogue.some(l => filmHash(l) === filmHash(line))
      || !refs.some(ref => ref.artifactId === source.artifact.id)
      || !refs.some(ref => ref.artifactId === filmFindArtifact(run, "configuration")?.id))
      refuse("FILM_TTS_SOURCE_CHANGED", "对白、镜头或授权已变化，未发送配音。");
    return { actor, current };
  }

  private async prepare(request: FilmExecutionRequest, shot: FilmShot, line: Line) {
    const { run, operation, call } = request;
    const { actor, current } = this.bound(request, shot, line);
    if (call.state !== "submitted")
      refuse("FILM_TTS_SOURCE_CHANGED", "本句已经提交或不允许再次发送。");
    const { locks, ...frozen } = selection(run);
    const { profile, runtime } = await this.current(actor);
    if (filmHash(frozen) !== filmHash(profile))
      refuse("FILM_TTS_CONFIG_CHANGED", "百炼配置、价格或音色已变化，未发送配音。");
    const quote = await this.quote(run, { text: line.text });
    if (call.currency !== quote.currency || call.maximumAmount !== quote.maximumAmount
      || operation.currency !== quote.currency || operation.maximumAmount !== quote.maximumAmount)
      refuse("FILM_TTS_QUOTE_CHANGED", "本句配音报价已变化，请重新核对。");
    const lines = current.flatMap(s => s.shot.dialogue);
    if (lines.length > profile.perTaskLimit) refuse("FILM_TTS_TASK_LIMIT", "本集对白数超过配音后台设置的单次上限。");
    // Catch any unsplittable text before the first request. Never hide extra calls inside one reservation.
    for (const item of lines) billable(item.text);
    const chosen = choose(run, shot, line, { ...profile, locks });
    const service = BailianSpeech.dynamic(async () => runtime, this.deps.reserveFor, this.deps.render);
    return { chosen, service };
  }

  async speech(request: FilmExecutionRequest, shot: FilmShot, line: Line): Promise<FilmExecutionResult> {
    const { run, call } = request;
    if (call.providerRequestId || call.checkpoint) return this.poll(request);
    const { chosen, service } = await this.prepare(request, shot, line).catch(error => {
      if (error instanceof FilmNotSentError) throw error;
      return unavailable();
    });
    const result = await service.generate({ text: line.text, confirmed: true, voiceId: chosen.voiceId, speed: chosen.speed },
      { actorId: run.actorId, projectId: run.projectId, key: call.id }, request.signal);
    if (result.status !== 200 || !Buffer.isBuffer(result.body)) {
      const error = (result.body as { error?: { code: string; message: string } }).error;
      if (!error || ["BAILIAN_SPEECH_UNKNOWN", "BAILIAN_SPEECH_DUPLICATE"].includes(error.code))
        return { outcome: "unknown", code: "FILM_TTS_UNKNOWN", message: "百炼可能已收取配音费用，请核实原请求，不会重复发送。" };
      if (error.code === "BAILIAN_SPEECH_REJECTED")
        return { outcome: "rejected", code: error.code, message: error.message, retryable: false };
      refuse(error.code, error.message);
    }
    const wav = result.body;
    if (!validDubbingUpload(wav)) return { outcome: "unknown", code: "FILM_TTS_AUDIO_INVALID", message: "已收到配音响应，但录音无法验证，请核对原请求。" };
    const record: Recording = { ...archiveIds(run, shot, line), ...chosen, durationMs: dubbingDurationMs(wav), checksum: filmSha256(wav) };
    try {
      // A candidate becomes current only through Film adoption. Never displace a user's existing dubbing-library selection.
      const take = await this.deps.records.adopt(run.projectId, { ...identity(record), speechKey: call.id }, wav);
      return await this.finish(request, shot, line, record, take, wav);
    } catch {
      // Use a local checkpoint, not a fabricated vendor receipt. It can only read the archive, never dispatch.
      return { outcome: "pending", providerRequestId: localReceipt(call.id),
        checkpoint: { schema: "ads.film-provider-receipt.v1", kind: "tts", record } };
    }
  }

  async poll(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { run, call } = request;
    const unavailable: FilmExecutionResult = { outcome: "unknown", code: "FILM_TTS_ARCHIVE_UNCONFIRMED",
      message: "原录音暂时无法读取，恢复时只核验已保存的录音，不会重新配音。", ...(call.providerRequestId ? { providerRequestId: call.providerRequestId } : {}) };
    try {
      const record = call.checkpoint?.record as Recording | undefined;
      const shot = filmAllShots(run).find(s => s.shot.shotId === call.operation.metadata?.shotId)?.shot;
      const line = shot?.dialogue.find(l => l.lineId === call.operation.metadata?.lineId);
      if (!record || !shot || !line || call.state !== "pending" || call.providerRequestId !== localReceipt(call.id)
        || call.checkpoint?.schema !== "ads.film-provider-receipt.v1" || call.checkpoint.kind !== "tts") return unavailable;
      this.bound(request, shot, line);
      const chosen = choose(run, shot, line, selection(run));
      if (record.voiceId !== chosen.voiceId || record.speed !== chosen.speed || record.voiceName !== chosen.voiceName) return unavailable;
      const ids = archiveIds(run, shot, line);
      if (record.episodeId !== ids.episodeId || record.shotId !== ids.shotId || record.characterId !== ids.characterId || record.lineId !== ids.lineId)
        return unavailable;
      const take = await this.deps.records.reclaim(run.projectId, call.id, identity(record));
      if (!take || archiveMismatch(record, take, run.projectId)) return unavailable;
      const audio = await this.deps.records.readTake(run.projectId, take.id);
      if (!audio || audio.record.id !== take.id) return unavailable;
      return await this.finish(request, shot, line, record, audio.record, audio.wav);
    } catch { return unavailable; }
  }

  private async finish(request: FilmExecutionRequest, shot: FilmShot, line: Line, record: Recording, take: DubbingTakeRecord,
    wav: Buffer): Promise<FilmExecutionResult> {
    const { run, call } = request;
    if (archiveMismatch(record, take, run.projectId) || !validDubbingUpload(wav) || filmSha256(wav) !== record.checksum)
      throw new Error("FILM_RECORDING_MISMATCH");
    const measured = await filmMaterialize(wav, "AUDIO", this.deps);
    if (!measured.durationMs || Math.abs(measured.durationMs - record.durationMs) > 1) throw new Error("FILM_RECORDING_DURATION_INVALID");
    const current = filmCurrentArtifacts(run);
    const spokenMs = shot.dialogue.reduce((sum, item) => sum + (item.lineId === line.lineId ? measured.durationMs!
      : Number(current.find(a => a.key === "speech:" + item.lineId)?.content.durationMs ?? 0)), 0);
    const fits = spokenMs <= shot.durationMs;
    const checksumSha256 = filmSha256(measured.bytes);
    const object = filmMediaObjectSchema.parse({ mimeType: "audio/wav", checksumSha256, byteSize: measured.bytes.length,
      durationMs: measured.durationMs, objectKey: filmObjectKey({ workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id },
        call.id, checksumSha256, "wav") });
    await this.deps.objects.put({ key: object.objectKey, checksumSha256, bytes: measured.bytes, contentType: object.mimeType, ifNoneMatch: "*" });
    return { outcome: "answered", completeStage: false, ...(call.providerRequestId ? { providerRequestId: call.providerRequestId } : {}),
      artifacts: [{ key: "speech:" + line.lineId, kind: "speech", dependencies: request.operation.dependencies ?? [],
        scope: { shotIds: [shot.shotId], sceneIds: [shot.sceneId], episodeNos: [shot.episodeNo] },
        content: { shotId: shot.shotId, lineId: line.lineId, characterId: line.characterId, text: line.text,
          voiceId: record.voiceId, voiceName: record.voiceName, speed: record.speed, model: BAILIAN_TTS_MODEL,
          recordingId: take.id, recordingLineId: record.lineId, durationMs: measured.durationMs, object },
        validation: fits
          ? { status: "passed", checks: [{ code: "FILM_TTS_RECORDING_VERIFIED", passed: true, message: "已核验配音归档、录音时长和文件摘要。" }] }
          : { status: "failed", checks: [{ code: "FILM_DIALOGUE_TOO_LONG", passed: false, message: "对白总时长超过镜头，已保留原成果。请提高语速或缩短对白。" }] } }],
      checkpoint: { schema: "ads.film-provider-receipt.v1", kind: "tts", recordingId: take.id, object } };
  }
}
