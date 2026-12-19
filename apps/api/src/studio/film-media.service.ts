import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  FILM_MEDIA_SCHEMA, filmMediaObjectSchema, filmPromptEditSchema, filmShotRegenerateSchema, filmVideoPromptSchema,
  filmVideoUploadStartSchema, type FilmArtifact, type FilmMediaObject, type FilmMediaView, type FilmPackageManifest,
  type FilmProductionRun, type FilmVideoUpload,
} from "@ai-drama/contracts";
import { PersistenceError, storeActorId } from "@ai-drama/database";
import { filmHash } from "@ai-drama/domain";
import {
  FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION, filmAllShots, filmCurrentArtifacts, filmFindArtifact, filmFrameMatchesAspectRatio, filmMaterialize, filmObjectKey, filmReadImage, filmReadObjectFile, filmValidateVideo,
  filmWriteStream, type FilmMediaTools, type FilmObjectStore,
} from "@ai-drama/providers";
import type { CheckPortraitUsage } from "./portrait-access";
import { FilmEditRenderer } from "./film-edit-preview";
import type { FilmProductionService } from "./film-production.service";
import type { FilmMediaMutationOptions, FilmMediaStore, FilmMediaUploadRecord, FilmUploadScope } from "./film-media-store";

export interface FilmMediaServiceDependencies extends FilmMediaTools {
  authorizeEditPreview?: (projectId: string) => Promise<void>;
  mediaWorkerRoot?: string;
  checkPortraitUsage?: CheckPortraitUsage;
  workspaceId: string; core: FilmProductionService; store: FilmMediaStore; objects: FilmObjectStore;
  /** Returns only an original READY IMAGE with source UPLOAD, owned by this project. */
  uploadedAsset?: (projectId: string, assetId: string) => Promise<FilmMediaObject>;
  clock?: () => Date;
}
function fail(code: string, message: string): never { throw new PersistenceError(code, message); }
const UPLOAD_LEASE_MS = 12 * 60000;
const activeUploadPaths = new Set<string>();
type UploadMutation = (mutate: (upload: FilmMediaUploadRecord) => void | Promise<void>, options?: FilmMediaMutationOptions) => Promise<FilmMediaUploadRecord>;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const ref = (a: FilmArtifact) => ({ artifactId: a.id, contentHash: a.contentHash });
const passed = (code: string, message: string) => ({ status: "passed" as const, checks: [{ code, passed: true, message }] });
function publicUpload(u: FilmMediaUploadRecord): FilmVideoUpload {
  const { id, runId, packageArtifactId, unitId, fileName, byteSize, receivedBytes, contentType, state, error, probe, videoArtifactId, createdAt, expiresAt } = u;
  return { id, runId, packageArtifactId, unitId, fileName, byteSize, receivedBytes, contentType, state, error, probe, videoArtifactId, createdAt, expiresAt };
}
function objectOf(a: FilmArtifact | undefined): FilmMediaObject | null {
  const parsed = filmMediaObjectSchema.safeParse(a?.content.object); return parsed.success ? parsed.data : null;
}
function manifestOf(artifact: FilmArtifact | undefined): FilmPackageManifest {
  const value = artifact?.content as unknown as FilmPackageManifest | undefined;
  if (!artifact || artifact.kind !== "video_package" || !value || value.schema !== "ads.external-video-package.v1"
    || !Array.isArray(value.units) || !value.units.length || !Array.isArray(value.shots) || !value.shots.length
    || !/^[a-f0-9]{64}$/.test(value.manifestHash)) return fail("FILM_PACKAGE_INVALID", "制作包内容无效。");
  const { manifestHash, ...body } = value;
  if (filmHash(body) !== manifestHash) return fail("FILM_PACKAGE_INVALID", "制作包校验值不匹配。");
  return value;
}
export class FilmMediaService {
  private maintaining = false;
  readonly edits: FilmEditRenderer;
  constructor(private readonly deps: FilmMediaServiceDependencies) { this.edits = new FilmEditRenderer(deps); }
  private now(): string { return (this.deps.clock?.() ?? new Date()).toISOString(); }
  private scope(projectId: string, runId: string): FilmUploadScope { return { workspaceId: this.deps.workspaceId, projectId, runId }; }
  private async run(projectId: string, runId: string): Promise<FilmProductionRun> { return (await this.deps.core.get(projectId, runId)).run; }
  private url(projectId: string, runId: string, artifactId: string): string { return `/api/v1/projects/${projectId}/film-runs/${runId}/media/${artifactId}/content`; }
  private key(key: string | undefined): string { if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) fail("VALIDATION_ERROR", "需要固定的上传请求身份。"); return key; }
  private async upload(s: FilmUploadScope, id: string): Promise<FilmMediaUploadRecord> {
    return await this.deps.store.get(s, id) ?? fail("NOT_FOUND", "未找到上传会话。");
  }
  private assertPath(path: string): void {
    const root = resolve(this.deps.workDir), file = resolve(path);
    if (file !== path || dirname(dirname(file)) !== root || !/^film-upload-[A-Za-z0-9]+$/.test(basename(dirname(file)))
      || basename(file) !== "source") fail("FILM_UPLOAD_FILE_INVALID", "上传暂存文件无效。");
  }
  private async stagedFile(path: string): Promise<boolean> {
    this.assertPath(path);
    const directory = await lstat(dirname(path)).catch(error => { if (missing(error)) return null; throw error; });
    if (!directory) return false;
    if (!directory.isDirectory() || directory.isSymbolicLink()
      || await realpath(dirname(path)) !== join(await realpath(this.deps.workDir), basename(dirname(path)))) fail("FILM_UPLOAD_FILE_INVALID", "上传暂存目录无效。");
    const file = await lstat(path).catch(error => { if (missing(error)) return null; throw error; });
    if (file && (!file.isFile() || file.isSymbolicLink())) fail("FILM_UPLOAD_FILE_INVALID", "上传暂存文件无效。");
    return file !== null;
  }
  /** Only the exact regular source file is removed; unrelated directory contents are never traversed. */
  private async discardStaged(path: string): Promise<void> {
    if (await this.stagedFile(path)) await unlink(path).catch(error => { if (!missing(error)) throw error; });
    await rmdir(dirname(path)).catch(error => { if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; });
  }
  private async withUploadLease<T>(scope: FilmUploadScope, claim: FilmMediaUploadRecord, work: (change: UploadMutation) => Promise<T>): Promise<T> {
    const path = claim.uploadPath!; let lease = claim.leaseUntil, sequence = Promise.resolve();
    const change: UploadMutation = (mutate, options) => {
      const result = sequence.then(async () => {
        const updated = await this.deps.store.change(scope, claim.id, async current => {
          if (current.uploadPath !== path || current.state !== claim.state || current.leaseUntil !== lease) fail("FILM_UPLOAD_BUSY", "原上传尝试已结束或被接替。");
          await mutate(current);
        }, options);
        // A rolled-back or uncertain commit must not replace this attempt's last acknowledged lease token.
        lease = updated.leaseUntil; return updated;
      });
      sequence = result.then(() => undefined, () => undefined); return result;
    };
    activeUploadPaths.add(path);
    const heartbeat = setInterval(() => {
      void change(current => { current.leaseUntil = new Date(Date.parse(this.now()) + UPLOAD_LEASE_MS).toISOString(); }).catch(() => undefined);
    }, 60000);
    heartbeat.unref();
    try { return await work(change); }
    finally { clearInterval(heartbeat); await sequence; activeUploadPaths.delete(path); }
  }
  /** Runtime maintenance calls this even with generation disabled; no owner-visible data or immutable object is deleted. */
  async maintain(): Promise<void> {
    if (this.maintaining) return;
    this.maintaining = true;
    try {
      if (!await this.deps.store.ready()) return;
      const now = this.now(), candidates = await this.deps.store.cleanupCandidates(this.deps.workspaceId, now, 20);
      for (const candidate of candidates.slice(0, 20)) {
        if (candidate.workspaceId !== this.deps.workspaceId) continue;
        await this.deps.store.change(candidate, candidate.id, async current => {
          const path = current.uploadPath, terminal = ["READY", "STALE"].includes(current.state);
          if (!path || path !== candidate.uploadPath || activeUploadPaths.has(path) || current.leaseUntil && current.leaseUntil > this.now()
            || !terminal && current.expiresAt > this.now()) return;
          let invalidPath = false;
          try { await this.discardStaged(path); }
          catch (error) { if (!(error instanceof PersistenceError) || error.code !== "FILM_UPLOAD_FILE_INVALID") throw error; invalidPath = true; }
          current.uploadPath = null; current.leaseUntil = null;
          if (!terminal) {
            current.state = "FAILED"; current.receivedBytes = 0;
            current.error = invalidPath ? { code: "FILM_UPLOAD_FILE_INVALID", message: "上传暂存路径无效，已解除引用；请重新选择文件。" }
              : { code: "FILM_UPLOAD_EXPIRED", message: "上传会话已过期，暂存文件已回收，请重新选择文件。" };
          }
        }).catch(() => undefined);
      }
    } finally { this.maintaining = false; }
  }
  private async notifyReady(projectId: string, run: FilmProductionRun, upload: FilmMediaUploadRecord): Promise<FilmProductionRun> {
    if (upload.state !== "READY" || !upload.videoArtifactId) return run;
    return this.deps.core.reconcilePublishedVideo(projectId, run.id, { expectedGeneration: upload.generation, videoArtifactId: upload.videoArtifactId });
  }
  async view(projectId: string, runId: string): Promise<FilmMediaView> {
    const run = await this.run(projectId, runId), artifacts = filmCurrentArtifacts(run), all = filmAllShots(run);
    const uploads = await this.deps.store.ready() ? await this.deps.store.list(this.scope(projectId, runId)) : [];
    return { schema: FILM_MEDIA_SCHEMA, runVersion: run.rowVersion, runState: run.state,
      shots: all.map(({ shot, artifact: planning }) => {
        const frame = filmFindArtifact(run, `frame:${shot.shotId}`), object = objectOf(frame);
        const prompt = run.artifacts.filter(a => a.key === `video_prompt:${shot.shotId}` && a.current).at(-1);
        const parsed = filmVideoPromptSchema.safeParse(prompt?.content);
        const stale = Boolean(prompt?.stale || !parsed.success || !frame || parsed.data.frameArtifactId !== frame.id || parsed.data.frameSha256 !== object?.checksumSha256
          || parsed.data.aspectRatio !== run.input.settings.aspectRatio || !filmFrameMatchesAspectRatio(object, run.input.settings.aspectRatio));
        const video = artifacts.find(a => a.kind === (run.input.policy.autoVideo ? "generated_video" : "external_video") && Array.isArray(a.content.shots)
          && a.content.shots.some((s: { shotId?: string; shotRevisionId?: string }) => s.shotId === shot.shotId && (!run.input.policy.autoVideo || s.shotRevisionId === planning.id)));
        const segment = (video?.content.shots as Array<{shotId: string; startMs: number; endMs: number}> | undefined)?.find(s => s.shotId === shot.shotId);
        return { shot, planningArtifactId: planning.id, scriptArtifactId: (filmFindArtifact(run, `screenplay_scene:${shot.sceneId}`) ?? filmFindArtifact(run, `screenplay:${shot.episodeNo}`))?.id ?? "",
          frame: frame && object ? { artifactId: frame.id, object, contentUrl: this.url(projectId, runId, frame.id), acceptance: frame.acceptance } : null,
          prompt: prompt && parsed.success ? { artifactId: prompt.id, value: parsed.data, stale, manual: prompt.source === "external" } : null,
          video: video && segment ? { artifactId: video.id, contentUrl: this.url(projectId, runId, video.id), startMs: segment.startMs, endMs: segment.endMs } : null,
          state: !frame ? "waiting_frame" as const : stale ? "stale" as const : "ready" as const };
      }),
      packages: run.artifacts.filter(a => a.kind === "video_package" && a.current).map(a => ({ artifactId: a.id, manifest: manifestOf(a), stale: a.stale,
        downloadUrl: `/api/v1/projects/${projectId}/film-runs/${runId}/packages/${a.id}/download` })),
      uploads: uploads.map(publicUpload), deliveries: artifacts.filter(a => a.kind === "delivery").flatMap(a => {
        const object = objectOf(a); return object ? [{ artifactId: a.id, episodeNo: Number(a.content.episodeNo), contentUrl: this.url(projectId, runId, a.id), object,
          quality: a.content.quality as Record<string, unknown> }] : [];
      }) };
  }
  async regenerate(projectId: string, runId: string, shotId: string, raw: unknown) {
    const body = filmShotRegenerateSchema.safeParse(raw); if (!body.success) fail("VALIDATION_ERROR", "镜头重做参数无效。");
    const run = await this.run(projectId, runId), found = filmAllShots(run).find(s => s.shot.shotId === shotId);
    if (!found) fail("NOT_FOUND", "未找到当前镜头。");
    return this.deps.core.rework(projectId, runId, { expectedVersion: body.data.expectedVersion, stage: "cinedance",
      targetKind: body.data.kind === "image" ? "frame" : "video_prompt",
      scope: { episodeNos: [], sceneIds: [], shotIds: [shotId] }, instruction: body.data.instruction || (body.data.kind === "image" ? FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION : "根据当前真实分镜图重新生成视频提示词。") });
  }
  async editPrompt(projectId: string, runId: string, shotId: string, raw: unknown) {
    const p = filmPromptEditSchema.safeParse(raw); if (!p.success) fail("VALIDATION_ERROR", "提示词修改参数无效。");
    const run = await this.run(projectId, runId), frame = filmFindArtifact(run, `frame:${shotId}`), old = filmFindArtifact(run, `video_prompt:${shotId}`);
    const object = objectOf(frame), value = filmVideoPromptSchema.safeParse(old?.content);
    if (!frame || !object || !value.success || frame.id !== p.data.frameArtifactId || object.checksumSha256 !== p.data.frameSha256
      || value.data.frameArtifactId !== frame.id || value.data.frameSha256 !== object.checksumSha256) fail("FILM_SOURCE_CHANGED", "分镜图版本已变化，请先更新提示词来源。");
    if (value.data.aspectRatio !== run.input.settings.aspectRatio || !filmFrameMatchesAspectRatio(object, run.input.settings.aspectRatio))
      fail("FILM_FRAME_ASPECT_RATIO_INVALID", "当前分镜图或提示词画幅与创作设置不一致，请先上传符合画幅的原图。");
    if (run.input.policy.autoVideo && p.data.text.length > 800) fail("VALIDATION_ERROR", "请把视频提示词缩短至800字符以内。");
    const content = { ...value.data, text: p.data.text };
    return { run: await this.deps.core.appendExternalArtifacts(projectId, runId, { expectedVersion: p.data.expectedVersion, expectedGeneration: run.generation,
      artifacts: [{ key: `video_prompt:${shotId}`, kind: "video_prompt", content, dependencies: old!.dependencies, scope: old!.scope,
        validation: passed("EXACT_FRAME_REFERENCE", "已核对当前分镜图版本及摘要；文字由用户编辑。") }] }) };
  }
  async replaceFrame(projectId: string, runId: string, shotId: string, raw: unknown) {
    const b = raw as { expectedVersion?: unknown; assetId?: unknown };
    if (!b || !Number.isSafeInteger(b.expectedVersion) || Number(b.expectedVersion) < 1 || typeof b.assetId !== "string"
      || !/^[a-f0-9-]{36}$/.test(b.assetId) || Object.keys(b).some(k => !["expectedVersion", "assetId"].includes(k))) fail("VALIDATION_ERROR", "图片绑定参数无效。");
    const run = await this.run(projectId, runId), found = filmAllShots(run).find(s => s.shot.shotId === shotId);
    if (!found || !this.deps.uploadedAsset) fail("FILM_IMAGE_UPLOAD_UNAVAILABLE", "图片上传尚未接通或镜头已更新。");
    const object = await this.deps.uploadedAsset(projectId, b.assetId);
    const read = await filmReadImage(this.deps.objects, this.scope(projectId, runId), object);
    const measured = await filmMaterialize(Buffer.from(read.base64, "base64"), "IMAGE", this.deps);
    if (!filmFrameMatchesAspectRatio(measured, run.input.settings.aspectRatio))
      fail("FILM_FRAME_ASPECT_RATIO_INVALID", `实际图片画幅与 ${run.input.settings.aspectRatio} 创作设置不一致，请选择符合画幅的原图。`);
    object.width = measured.width; object.height = measured.height;
    return { run: await this.deps.core.appendExternalArtifacts(projectId, runId, { expectedVersion: Number(b.expectedVersion), expectedGeneration: run.generation,
      artifacts: [{ key: `frame:${shotId}`, kind: "frame", content: { shotId, object, uploadedAssetId: b.assetId }, dependencies: [ref(found.artifact)],
        scope: { episodeNos: [found.shot.episodeNo], sceneIds: [found.shot.sceneId], shotIds: [shotId] }, validation: passed("VERIFIED_UPLOADED_IMAGE", "采用本作品中已完成校验的原始上传图片。") }] }) };
  }
  async createUpload(projectId: string, runId: string, raw: unknown, key: string | undefined) {
    const p = filmVideoUploadStartSchema.safeParse(raw); if (!p.success) fail("VALIDATION_ERROR", "视频上传参数无效。");
    const requestKey = this.key(key), run = await this.run(projectId, runId), scope = this.scope(projectId, runId), actorId = storeActorId();
    if (!await this.deps.store.ready()) fail("FILM_STORAGE_UNAVAILABLE", "视频上传的数据结构尚未安装。");
    await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
    const inputHash = filmHash(p.data), previous = await this.deps.store.byKey(scope, actorId, requestKey);
    if (previous) { if (previous.inputHash !== inputHash) fail("IDEMPOTENCY_KEY_REUSED", "该上传请求已用于不同文件。"); return { upload: publicUpload(previous) }; }
    if (run.rowVersion !== p.data.expectedVersion) fail("VERSION_CONFLICT", "任务已更新，请刷新后上传。");
    if (run.state !== "WAITING_EXTERNAL_VIDEO") fail("FILM_UPLOAD_STATE_INVALID", "当前任务尚未等待外部视频。");
    const pack = filmCurrentArtifacts(run).find(a => a.id === p.data.packageArtifactId), manifest = manifestOf(pack);
    if (manifest.manifestHash !== p.data.manifestHash || !manifest.units.some(u => u.unitId === p.data.unitId)) fail("FILM_SOURCE_CHANGED", "制作包或生成单元已变化。");
    const u: FilmMediaUploadRecord = { ...scope, id: randomUUID(), actorId, generation: run.generation, manifestHash: manifest.manifestHash,
      inputHash, idempotencyKey: requestKey, checksumSha256: p.data.checksumSha256 ?? null, uploadPath: null, leaseUntil: null, rowVersion: 1,
      packageArtifactId: pack!.id, unitId: p.data.unitId, fileName: p.data.fileName, byteSize: p.data.byteSize, contentType: p.data.contentType,
      receivedBytes: 0, state: "CREATED", error: null, probe: null, videoArtifactId: null, createdAt: this.now(), expiresAt: new Date(Date.parse(this.now()) + 24 * 3600000).toISOString() };
    return { upload: publicUpload(await this.deps.store.create(u)) };
  }
  async putUpload(projectId: string, runId: string, id: string, stream: AsyncIterable<Uint8Array>, headers: { contentType?: string; contentLength?: string }) {
    const run = await this.run(projectId, runId);
    await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
    const s = this.scope(projectId, runId), before = await this.upload(s, id);
    if (headers.contentType !== before.contentType || headers.contentLength && Number(headers.contentLength) !== before.byteSize) fail("FILM_UPLOAD_HEADERS_INVALID", "上传格式或大小与会话不一致。");
    if (["UPLOADED", "VALIDATING", "READY", "STALE"].includes(before.state)) return { upload: publicUpload(before) };
    const now = this.now();
    await mkdir(this.deps.workDir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(resolve(this.deps.workDir), "film-upload-")), path = join(dir, "source");
    let claim: FilmMediaUploadRecord;
    try {
      claim = await this.deps.store.change(s, id, async u => {
        if (u.expiresAt <= now) fail("FILM_UPLOAD_EXPIRED", "上传会话已过期，请重新选择文件。");
        if (!["CREATED", "FAILED", "UPLOADING"].includes(u.state) || u.leaseUntil && u.leaseUntil > now
          || u.uploadPath && activeUploadPaths.has(u.uploadPath)) fail("FILM_UPLOAD_BUSY", "文件正在上传，请等待原请求。");
        if (u.uploadPath) await this.discardStaged(u.uploadPath);
        u.uploadPath = path; u.receivedBytes = 0; u.probe = null; u.state = "UPLOADING"; u.error = null;
        u.leaseUntil = new Date(Date.parse(now) + UPLOAD_LEASE_MS).toISOString();
      });
    } catch (error) { await this.discardStaged(path); throw error; }
    return this.withUploadLease(s, claim, async change => {
      let hash: { byteSize: number; checksumSha256: string };
      try { hash = await filmWriteStream(stream, path, claim.byteSize, claim.checksumSha256 ?? undefined); }
      catch {
        await change(async u => {
          await this.discardStaged(path); u.uploadPath = null; u.receivedBytes = 0; u.state = "FAILED"; u.leaseUntil = null;
          u.error = { code: "FILM_UPLOAD_TRANSFER_FAILED", message: "文件未完整送达或校验值不一致，可重试同一会话。" };
        }).catch(() => undefined);
        fail("FILM_UPLOAD_TRANSFER_FAILED", "文件上传失败，请重试同一会话。");
      }
      // An uncertain database acknowledgement must retain the complete bytes for the original session's recovery.
      const updated = await change(u => { u.receivedBytes = hash.byteSize; u.checksumSha256 = hash.checksumSha256; u.state = "UPLOADED"; u.leaseUntil = null; });
      return { upload: publicUpload(updated) };
    });
  }
  async completeUpload(projectId: string, runId: string, id: string, key: string | undefined) {
    this.key(key); let run = await this.run(projectId, runId); const s = this.scope(projectId, runId), now = this.now();
    await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
    let u = await this.upload(s, id);
    if (u.state === "READY" || u.state === "STALE") return { upload: publicUpload(u), run: await this.notifyReady(projectId, run, u) };
    const replay = run.artifacts.find(a => a.kind === "external_video" && a.content.uploadId === id);
    if (replay) {
      u = await this.deps.store.change(s, id, async value => {
        if (value.leaseUntil && value.leaseUntil > now || value.uploadPath && activeUploadPaths.has(value.uploadPath)) fail("FILM_UPLOAD_BUSY", "原视频校验仍在进行，请稍后刷新。");
        if (value.uploadPath) await this.discardStaged(value.uploadPath);
        value.state = replay.stale ? "STALE" : "READY"; value.videoArtifactId = replay.id; value.leaseUntil = null; value.uploadPath = null;
      });
      return { upload: publicUpload(u), run: await this.notifyReady(projectId, run, u) };
    }
    u = await this.deps.store.change(s, id, value => {
      if (value.leaseUntil && value.leaseUntil > now || value.uploadPath && activeUploadPaths.has(value.uploadPath)) fail("FILM_UPLOAD_BUSY", "原视频校验仍在进行，请稍后刷新。");
      if (value.expiresAt <= now || !value.uploadPath) fail("FILM_UPLOAD_EXPIRED", "上传文件已过期或尚未完整送达。");
      if (!["UPLOADED", "VALIDATING", "FAILED", "UPLOADING"].includes(value.state)) fail("FILM_UPLOAD_INCOMPLETE", "请先上传完整视频。");
      value.state = "VALIDATING"; value.error = null; value.leaseUntil = new Date(Date.parse(now) + UPLOAD_LEASE_MS).toISOString();
    });
    const path = u.uploadPath!;
    return this.withUploadLease(s, u, async change => {
      let verified = false;
      try {
        if (!await this.stagedFile(path)) fail("FILM_UPLOAD_EXPIRED", "上传暂存文件已不存在，请重新上传。");
        const pack = run.artifacts.find(a => a.id === u.packageArtifactId), manifest = manifestOf(pack), unit = manifest.units.find(x => x.unitId === u.unitId);
        if (!unit || manifest.manifestHash !== u.manifestHash) fail("FILM_SOURCE_CHANGED", "上传绑定的制作包不匹配。");
        const probe = await filmValidateVideo(path, this.deps, { contentType: u.contentType, durationMs: unit.durationMs, aspectRatio: manifest.aspectRatio });
        if (probe.byteSize !== u.byteSize || u.checksumSha256 && probe.checksumSha256 !== u.checksumSha256
          || unit.shots.some(x => x.endMs > probe.durationMs + 50)) fail("FILM_VIDEO_DURATION_INVALID", "视频没有覆盖完整镜头区间。");
        verified = true;
        await change(value => { value.probe = probe; value.checksumSha256 = probe.checksumSha256; value.receivedBytes = probe.byteSize; });
        const object: FilmMediaObject = { objectKey: filmObjectKey(s, u.id, probe.checksumSha256, u.contentType === "video/mp4" ? "mp4" : "webm"),
          checksumSha256: probe.checksumSha256, byteSize: probe.byteSize, mimeType: u.contentType, width: probe.width, height: probe.height, durationMs: probe.durationMs };
        await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
        await this.deps.objects.putFile({ key: object.objectKey, path, byteSize: object.byteSize, checksumSha256: object.checksumSha256, contentType: object.mimeType, ifNoneMatch: "*" });
        const artifact = { key: `external_video:${unit.unitId}`, kind: "external_video", content: { unitId: unit.unitId, uploadId: id, object, probe, shots: unit.shots },
          dependencies: [ref(pack!)], scope: { episodeNos: [...new Set(manifest.shots.filter(x => unit.shots.some(y => y.shotId === x.shot.shotId)).map(x => x.shot.episodeNo))], sceneIds: [], shotIds: unit.shots.map(x => x.shotId) },
          validation: passed("DECODE_HASH_PROFILE_AND_SOURCE", "文件完整解码、大小、SHA-256、画幅、时长、镜头区间与确切制作包均已核对。") };
        u = await change(async value => {
          // Fence after object I/O and hold this upload row through publication; a replaced attempt must never publish again.
          // The publication transaction shares one connection with core and takes workspace before upload/project/run locks.
          value.leaseUntil = new Date(Date.parse(this.now()) + UPLOAD_LEASE_MS).toISOString();
          run = await this.run(projectId, runId);
          run = await this.deps.core.appendExternalArtifacts(projectId, runId, { expectedVersion: run.rowVersion, expectedGeneration: value.generation, artifacts: [artifact] });
          const saved = run.artifacts.find(a => a.content.uploadId === id)!;
          value.videoArtifactId = saved.id; value.state = saved.stale ? "STALE" : "READY"; value.leaseUntil = null;
        }, { publishRun: true });
        // Keep the journal path until the joint commit is acknowledged; rollback or unknown COMMIT retains recoverable bytes.
        u = await this.deps.store.change(s, id, async value => {
          if (value.uploadPath !== path || !["READY", "STALE"].includes(value.state) || value.videoArtifactId !== u.videoArtifactId) return;
          await this.discardStaged(path); value.uploadPath = null;
        }).catch(() => u);
        run = await this.notifyReady(projectId, run, u);
        return { upload: publicUpload(u), run };
      } catch (error) {
        const code = error instanceof PersistenceError ? error.code : error instanceof Error && /^FILM_[A-Z_]+$/.test(error.message) ? error.message : "FILM_VIDEO_VALIDATION_FAILED";
        await change(async value => {
          // Storage/core acknowledgement failures keep validated bytes; only definite validation failures discard them.
          if (!verified) {
            if (code !== "FILM_UPLOAD_FILE_INVALID") await this.discardStaged(path);
            value.uploadPath = null; value.receivedBytes = 0; value.probe = null;
          }
          value.state = "FAILED"; value.leaseUntil = null;
          value.error = { code, message: "视频校验或保存未完成，请检查格式、画幅、时长及来源版本后重试。" };
        }).catch(() => undefined);
        throw new PersistenceError(code, "视频未通过完整校验或保存，请查看回传状态。");
      }
    });
  }
  async content(projectId: string, runId: string, artifactId: string, range?: string) {
    const run = await this.run(projectId, runId), artifact = run.artifacts.find(a => a.id === artifactId), object = objectOf(artifact);
    if (!object) fail("NOT_FOUND", "未找到媒体对象。");
    // Video content streams double as download URLs, including range requests.
    if (object.mimeType.startsWith("video/")) {
      await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
      await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "commercial");
    }
    await mkdir(this.deps.workDir, { recursive: true }); const dir = await mkdtemp(join(this.deps.workDir, "film-preview-")), path = join(dir, "source");
    try {
      await filmReadObjectFile(this.deps.objects, this.scope(projectId, runId), object, path);
      let start = 0, end = object.byteSize - 1;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m || (!m[1] && !m[2])) fail("FILM_RANGE_INVALID", "请求的媒体区间无效。");
        if (!m[1]) start = Math.max(0, object.byteSize - Number(m[2])); else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= object.byteSize) fail("FILM_RANGE_INVALID", "请求的媒体区间无效。");
      }
      const stream = createReadStream(path, { start, end }); stream.on("close", () => { void rm(dir, { recursive: true, force: true }); });
      return { stream, mimeType: object.mimeType, byteSize: end - start + 1, status: range ? 206 : 200, contentRange: range ? `bytes ${start}-${end}/${object.byteSize}` : null };
    } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  }
  async downloadPackage(projectId: string, runId: string, artifactId: string) {
    const run = await this.run(projectId, runId), pack = filmCurrentArtifacts(run).find(a => a.id === artifactId), manifest = manifestOf(pack);
    await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "video");
    await this.deps.checkPortraitUsage?.(projectId, run.ownerAccountId, "commercial");
    if (manifest.aspectRatio !== run.input.settings.aspectRatio) fail("FILM_FRAME_ASPECT_RATIO_INVALID", "制作包画幅与创作设置不一致，请重新准备制作包。");
    await mkdir(this.deps.workDir, { recursive: true }); const dir = await mkdtemp(join(this.deps.workDir, "film-package-"));
    const files: Array<{ name: string; path: string }> = [];
    let totalBytes = 0;
    try {
      for (const [index, shot] of manifest.shots.entries()) {
        const frame = filmCurrentArtifacts(run).find(a => a.id === shot.frameArtifactId), object = objectOf(frame);
        const prompt = filmCurrentArtifacts(run).find(a => a.id === shot.promptArtifactId), p = filmVideoPromptSchema.safeParse(prompt?.content);
        if (!object || object.checksumSha256 !== shot.frameSha256 || !prompt || prompt.contentHash !== shot.promptContentHash || !p.success || p.data.frameArtifactId !== frame!.id) fail("FILM_SOURCE_CHANGED", "制作包的原图或提示词已更新，请重新准备制作包。");
        if (p.data.aspectRatio !== manifest.aspectRatio || !filmFrameMatchesAspectRatio(object, manifest.aspectRatio))
          fail("FILM_FRAME_ASPECT_RATIO_INVALID", "制作包原图或提示词画幅不一致，请先上传符合画幅的原图。");
        totalBytes += object.byteSize + Buffer.byteLength(p.data.text);
        if (totalBytes > 512 * 1024 * 1024) fail("FILM_PACKAGE_TOO_LARGE", "当前制作包超过 512 MiB，请分场准备制作包。");
        const imagePath = join(dir, `image-${index}`); await filmReadObjectFile(this.deps.objects, this.scope(projectId, runId), object, imagePath);
        const promptPath = join(dir, `prompt-${index}`); await writeFile(promptPath, p.data.text, { flag: "wx", mode: 0o600 });
        files.push({ name: shot.imageFile, path: imagePath }, { name: shot.promptFile, path: promptPath });
      }
      const path = join(dir, "manifest.json"); await writeFile(path, JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 }); files.push({ name: "manifest.json", path });
      const stream = Readable.from(zipFiles(files)); stream.on("close", () => { void rm(dir, { recursive: true, force: true }); });
      return { stream, fileName: `hongguo-${runId}-${manifest.packageId}.zip` };
    } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1; return c >>> 0; });
/** ZIP store entries + data descriptors: large media stays streamed, and only the central directory is buffered. */
async function* zipFiles(files: Array<{ name: string; path: string }>): AsyncIterable<Buffer> {
  const central: Buffer[] = []; let offset = 0;
  for (const file of files) {
    if (!/^[A-Za-z0-9_./-]+$/.test(file.name) || file.name.startsWith("/") || file.name.split("/").some(x => x === ".." || x === ".")) fail("FILM_PACKAGE_PATH_INVALID", "制作包路径无效。");
    const name = Buffer.from(file.name), local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x808, 6); local.writeUInt16LE(name.length, 26);
    const base = offset; yield local; yield name; offset += local.length + name.length;
    let crc = 0xffffffff, size = 0;
    for await (const chunk of createReadStream(file.path)) {
      size += chunk.length; for (const byte of chunk) crc = crcTable[(crc ^ byte) & 0xff]! ^ crc >>> 8;
      offset += chunk.length; if (offset > 0xffffffff || size > 0xffffffff) fail("FILM_PACKAGE_TOO_LARGE", "制作包过大，请分批下载。"); yield chunk;
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = Buffer.alloc(16); descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(size, 8); descriptor.writeUInt32LE(size, 12); yield descriptor; offset += 16;
    const header = Buffer.alloc(46); header.writeUInt32LE(0x02014b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(0x808, 8);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(size, 20); header.writeUInt32LE(size, 24); header.writeUInt16LE(name.length, 28); header.writeUInt32LE(base, 42); central.push(Buffer.concat([header, name]));
  }
  const directoryOffset = offset, directory = Buffer.concat(central); yield directory;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(directoryOffset, 16); yield end;
}
