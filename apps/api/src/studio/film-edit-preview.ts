import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  FILM_EDIT_IMPORT_MAX_BYTES, filmEditPreviewSchema, filmMediaObjectSchema, type FilmArtifact, type FilmEditPreview,
} from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { assertFilmDependencies, filmHash } from "@ai-drama/domain";
import { assertFilmObject, filmFindArtifact } from "@ai-drama/providers";
import { filmLocalPlan, renderFilmPlan } from "./film-local-compose";
import type { FilmMediaServiceDependencies } from "./film-media.service";

function fail(code: string, message: string): never { throw new PersistenceError(code, message); }
function changed(): never { return fail("FILM_SOURCE_CHANGED", "原片、配音或镜头已变化，请刷新后再剪辑。"); }
function reviewed(artifact: FilmArtifact, runId: string) {
  return artifact.runId === runId && artifact.adoption?.contentHash === artifact.contentHash
    && artifact.adoption.dependenciesHash === filmHash(artifact.dependencies)
    && artifact.validation.status === "passed" && artifact.validation.checks.length > 0
    && artifact.validation.checks.every(check => check.passed);
}

function decodeEdit(body: unknown, contentType: string) {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase(), binary = mime === "application/octet-stream";
  if (binary) {
    if (!Buffer.isBuffer(body) || body.length > FILM_EDIT_IMPORT_MAX_BYTES)
      fail("FILM_EDIT_AUDIO_INVALID", "音频导入请求不能超过 7 MiB。");
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
    catch { fail("FILM_EDIT_AUDIO_INVALID", "无法读取导入音频。"); }
  } else if (mime !== "application/json") fail("FILM_EDIT_INVALID", "剪辑请求类型无效。");
  const parsed = filmEditPreviewSchema.safeParse(body);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.path[0] === "audio"))
      fail("FILM_EDIT_AUDIO_INVALID", "请确认导入音频的授权、格式和时长。");
    fail("FILM_EDIT_INVALID", "剪辑参数无效，请检查后重试。");
  }
  if (!!parsed.data.audio !== binary) fail("FILM_EDIT_AUDIO_INVALID", "导入音频和请求类型不匹配。");
  return parsed.data;
}

/** One private rendering slot per API runtime, including source download and response streaming. */
export class FilmEditRenderer {
  private busy = false;
  constructor(private readonly deps: FilmMediaServiceDependencies) {}

  private async source(projectId: string, runId: string, edit: FilmEditPreview) {
    const { authorizeEditPreview, checkPortraitUsage, workspaceId } = this.deps;
    if (!authorizeEditPreview || !checkPortraitUsage) fail("FILM_DISABLED", "暂不能重新合成，仍可查看原片。");
    await authorizeEditPreview(projectId);
    const { run } = await this.deps.core.get(projectId, runId);
    if (run.workspaceId !== workspaceId || run.projectId !== projectId || run.id !== runId
      || run.state !== "PREVIEW_READY" || !run.input.policy.autoVideo || run.input.policy.audioPolicy !== "replace-dialogue"
      || run.rowVersion !== edit.runVersion || edit.episodeNo > run.input.settings.episodeCount) changed();
    const delivery = filmFindArtifact(run, `delivery:${edit.episodeNo}`);
    const object = filmMediaObjectSchema.safeParse(delivery?.content.object);
    if (!delivery || delivery.id !== edit.deliveryId || !reviewed(delivery, runId) || delivery.kind !== "delivery"
      || delivery.stage !== "postprocess" || delivery.content.episodeNo !== edit.episodeNo
      || (delivery.content.quality as { status?: string } | undefined)?.status !== "PASS"
      || !object.success || object.data.mimeType !== "video/mp4" || !object.data.durationMs
      || Math.abs(object.data.durationMs - run.input.settings.episodeSeconds * 1000) > 200) changed();
    let input: ReturnType<typeof filmLocalPlan>;
    try {
      assertFilmObject({ workspaceId, projectId, runId }, object.data);
      assertFilmDependencies(run, [{ artifactId: delivery.id, contentHash: delivery.contentHash }, ...delivery.dependencies]);
      input = filmLocalPlan(run, edit.episodeNo, edit);
    } catch { changed(); }
    if ("outcome" in input) fail(input.code, input.message);
    const expected = new Map(delivery.dependencies.map(ref => [ref.artifactId, ref.contentHash]));
    if (expected.size !== input.dependencies.length || input.dependencies.some(a =>
      !reviewed(a, runId) || expected.get(a.id) !== a.contentHash)) changed();
    await checkPortraitUsage(projectId, run.ownerAccountId, "video");
    await checkPortraitUsage(projectId, run.ownerAccountId, "commercial");
    return { run, input, deliveryHash: delivery.contentHash };
  }

  async validate(projectId: string, runId: string, body: unknown, contentType: string) {
    await this.source(projectId, runId, decodeEdit(body, contentType));
  }

  async preview(projectId: string, runId: string, body: unknown, contentType: string, connection: AbortSignal) {
    if (this.busy) fail("FILM_EDIT_BUSY", "已有剪辑正在合成，请稍后重试。");
    const edit = decodeEdit(body, contentType);
    const signal = AbortSignal.any([connection, AbortSignal.timeout(15 * 60_000)]);
    let directory: string | undefined;
    const release = async () => {
      try { if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 2 }); }
      finally { this.busy = false; }
    };
    this.busy = true;
    try {
      signal.throwIfAborted();
      const before = await this.source(projectId, runId, edit);
      await mkdir(this.deps.workDir, { recursive: true });
      directory = await mkdtemp(join(this.deps.workDir, "film-edit-"));
      const rendered = await renderFilmPlan(this.deps, before.run, before.input, directory, signal, edit.audio);
      signal.throwIfAborted();
      if ("outcome" in rendered) fail(rendered.code, rendered.message);
      const after = await this.source(projectId, runId, edit);
      if (before.deliveryHash !== after.deliveryHash || before.run.ownerAccountId !== after.run.ownerAccountId) changed();
      signal.throwIfAborted();
      const stream = createReadStream(rendered.path);
      const cancel = () => stream.destroy();
      signal.addEventListener("abort", cancel, { once: true });
      stream.once("close", () => {
        signal.removeEventListener("abort", cancel);
        void release().catch(() => console.error("FILM_EDIT_CLEANUP_FAILED"));
      });
      return { stream, ...rendered.hash };
    } catch (error) {
      await release();
      if (signal.aborted) fail("FILM_EDIT_TIMEOUT", "剪辑预览已取消或超时，请重试。");
      if (error instanceof PersistenceError) throw error;
      fail("FILM_COMPOSE_FAILED", "合成或原始素材校验失败，请核对后重试。");
    }
  }
}
