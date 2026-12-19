import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  FILM_VIDEO_MAX_BYTES, filmMediaObjectSchema, type FilmArtifact, type FilmEditPreview,
  type FilmExecutionResult, type FilmMediaObject, type FilmProductionRun,
} from "@ai-drama/contracts";
import {
  filmAllShots, filmCurrentArtifacts, filmFrameMatchesAspectRatio, filmHashFile, filmReadObjectFile, type FilmObjectStore,
} from "@ai-drama/providers";

const execute = promisify(execFile);
const reject = (code: string, message: string): Extract<FilmExecutionResult, { outcome: "rejected" }> =>
  ({ outcome: "rejected", code, message, retryable: false });
const changed = () => reject("FILM_SOURCE_CHANGED", "原片或镜头已更新，请刷新后再剪辑。");

/** Resolve adopted inputs once for both original production and local edits. No client-supplied file names. */
export function filmLocalPlan(run: FilmProductionRun, episodeNo: number, edit?: FilmEditPreview) {
  const artifacts = filmCurrentArtifacts(run), shots = filmAllShots(run).filter(s => s.shot.episodeNo === episodeNo);
  if (!shots.length) return reject("FILM_COMPOSE_SHOTS_REQUIRED", "当前集没有已采用的镜头。");
  if (edit && edit.shots.length !== shots.length) return changed();
  const files = new Map<string, { object: FilmMediaObject; file: string }>(), dependencies = new Map<string, FilmArtifact>();
  const source = (artifact: FilmArtifact): string => {
    dependencies.set(artifact.id, artifact);
    const object = filmMediaObjectSchema.parse(artifact.content.object), existing = files.get(object.objectKey);
    if (existing) return existing.file;
    const ext = object.mimeType === "audio/wav" ? "wav" : object.mimeType === "video/webm" ? "webm" : "mp4";
    const file = `input-${files.size}.${ext}`;
    files.set(object.objectKey, { object, file });
    return file;
  };
  const auto = run.input.policy.autoVideo === true, planShots: Record<string, unknown>[] = [];
  const byKey = new Map(artifacts.map(a => [a.key, a]));
  for (const [index, { shot, artifact: planning }] of shots.entries()) {
    dependencies.set(planning.id, planning);
    const video = artifacts.find(a => a.kind === (auto ? "generated_video" : "external_video") && Array.isArray(a.content.shots)
      && a.content.shots.some((s: { shotId?: string; shotRevisionId?: string }) => s.shotId === shot.shotId && s.shotRevisionId === planning.id));
    if (!video) return reject("FILM_COMPOSE_VIDEO_MISSING", "镜头视频缺失或版本已变化。");
    const segment = (video.content.shots as Array<{ shotId: string; shotRevisionId: string; startMs: number; endMs: number }>)
      .find(s => s.shotId === shot.shotId && s.shotRevisionId === planning.id)!;
    const { startMs, endMs } = segment;
    const settings = edit?.shots[index];
    let controls;
    if (settings) {
      const { shotId, ...effects } = settings;
      if (shotId !== shot.shotId || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || startMs >= endMs
        || !["video/mp4", "video/webm"].includes(filmMediaObjectSchema.parse(video.content.object).mimeType)) return changed();
      const length = endMs - startMs;
      if (Math.max(effects.voiceDelayMs, effects.musicDelayMs, effects.sfxDelayMs, Math.abs(effects.subtitleOffsetMs)) >= length
        || effects.sfxEndMs > length) return reject("FILM_EDIT_TIMING_INVALID", "音轨或字幕时间超出了镜头范围。");
      controls = effects;
    }
    const speech: Record<string, unknown>[] = [];
    if (run.input.policy.audioPolicy === "replace-dialogue") for (const line of shot.dialogue) {
      const a = byKey.get(`speech:${line.lineId}`);
      if (!a || a.content.text !== line.text || a.content.shotId !== shot.shotId
        || edit && (a.kind !== "speech" || a.content.lineId !== line.lineId || a.content.characterId !== line.characterId
          || filmMediaObjectSchema.parse(a.content.object).mimeType !== "audio/wav"))
        return reject("FILM_COMPOSE_SPEECH_MISSING", "配音缺失或台词版本已变化。");
      speech.push({ file: source(a), lineId: line.lineId, text: line.text, durationMs: a.content.durationMs });
    }
    planShots.push({ shotId: shot.shotId, videoFile: source(video), startMs, endMs, speech,
      ...(auto ? { soundHint: shot.environment + " " + shot.action, expectedLineIds: shot.dialogue.map(line => line.lineId) } : {}),
      ...(controls ? { edit: controls } : {}) });
  }
  if (edit && [...files.values()].reduce((total, file) => total + file.object.byteSize, 0) > FILM_VIDEO_MAX_BYTES)
    return reject("FILM_EDIT_TOO_LARGE", "本集预览源文件合计不能超过 512 MiB。");
  const plan = { aspectRatio: edit?.aspectRatio ?? run.input.settings.aspectRatio, audioPolicy: run.input.policy.audioPolicy,
    shots: planShots, ...(auto ? { autoSoundtrack: true } : {}) };
  return { plan, files, dependencies: [...dependencies.values()], shotIds: shots.map(s => s.shot.shotId) };
}

type Plan = Exclude<ReturnType<typeof filmLocalPlan>, { outcome: "rejected" }>;
type Tools = { objects: FilmObjectStore; mediaWorkerRoot?: string; pythonBin?: string };
const messages: Record<string, string> = {
  FILM_DIALOGUE_TOO_LONG: "对白加上延时超过镜头时长，请调整时间或台词，未截断对白。",
  FILM_EDIT_TIMING_INVALID: "音轨或字幕时间超出了镜头范围。",
  FILM_EDIT_INVALID: "剪辑参数无效，请检查后重试。",
  FILM_EDIT_AUDIO_INVALID: "导入音频无效，请重新选择。",
};

/** Only production uploads the verified result. Temporary edit files stay in this request's private directory. */
export async function renderFilmPlan(deps: Tools, run: FilmProductionRun, input: Plan, dir: string, signal?: AbortSignal,
  audio?: FilmEditPreview["audio"]) {
  const scope = { workspaceId: run.workspaceId, projectId: run.projectId, runId: run.id };
  for (const { object, file } of input.files.values()) {
    signal?.throwIfAborted();
    await filmReadObjectFile(deps.objects, scope, object, join(dir, file));
  }
  signal?.throwIfAborted();
  for (const key of ["music", "sfx"] as const) {
    const value = audio?.[key];
    if (value) await writeFile(join(dir, `import-${key}.pcm`), Buffer.from(value, "base64"), { flag: "wx", mode: 0o600 });
  }
  await writeFile(join(dir, "plan.json"), JSON.stringify(input.plan), { flag: "wx", mode: 0o600 });
  const path = join(dir, "delivery.mp4"), root = deps.mediaWorkerRoot ?? resolve(__dirname, "../../../../services/media-worker/src");
  let measurement: Record<string, unknown>;
  try {
    const result = await execute(deps.pythonBin ?? "python3", ["-m", "media_worker.film_compose", "--input-dir", dir, "--output", path],
      { env: { PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", PYTHONPATH: root },
        signal, timeout: 15 * 60000, maxBuffer: 2 * 1024 * 1024 });
    measurement = JSON.parse(result.stdout);
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout) : "";
    let code = "FILM_COMPOSE_FAILED";
    try { const parsed = JSON.parse(stdout); if (typeof parsed.code === "string" && /^FILM_[A-Z_]+$/.test(parsed.code)) code = parsed.code; }
    catch { /* Fixed public error, never expose paths or process output. */ }
    return reject(code, messages[code] ?? "本地合成或媒体质检未完成。");
  }
  if (measurement?.ok !== true || measurement.decoded !== true) return reject("FILM_COMPOSE_UNVERIFIED", "合成结果尚未通过完整解码。");
  if (input.plan.autoSoundtrack && ((measurement.quality as { status?: string } | undefined)?.status !== "PASS"
    || typeof measurement.durationMs !== "number" || !Number.isSafeInteger(measurement.durationMs)
    || Math.abs(measurement.durationMs - run.input.settings.episodeSeconds * 1000) > 200
    || !filmFrameMatchesAspectRatio(measurement, input.plan.aspectRatio)))
    return reject("FILM_COMPOSE_QUALITY_FAILED", "成片质检、画幅或时长校验未通过，已保留各镜头和对白。");
  const hash = await filmHashFile(path);
  if (hash.checksumSha256 !== measurement.checksumSha256 || hash.byteSize !== measurement.byteSize)
    return reject("FILM_COMPOSE_CHECKSUM_INVALID", "合成文件校验不一致。");
  return { path, hash, measurement };
}
