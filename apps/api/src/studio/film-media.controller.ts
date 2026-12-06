import { Body, Controller, Get, Headers, Inject, Param, Post, Put, Req, Res, StreamableFile } from "@nestjs/common";
import type { IncomingMessage } from "node:http";
import { PersistenceError } from "@ai-drama/database";
import type { FilmMediaService } from "./film-media.service";
export const FILM_MEDIA_SERVICE = Symbol.for("ai-drama.film-media-service");
const uuid = { transform(value: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) throw new PersistenceError("VALIDATION_ERROR", "路由身份无效。");
  return value.toLowerCase();
} };
const shot = { transform(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(value)) throw new PersistenceError("VALIDATION_ERROR", "镜头身份无效。"); return value;
} };
interface Response { status(code: number): void; setHeader(name: string, value: string): void }
@Controller("projects/:projectId/film-runs/:runId")
export class FilmMediaController {
  constructor(@Inject(FILM_MEDIA_SERVICE) private readonly media: FilmMediaService) {}
  private async send<T>(r: Response, work: () => Promise<T>): Promise<T> { r.setHeader("Cache-Control", "private, no-store"); return work(); }
  @Get("media") view(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.view(p, r)); }
  @Post("shots/:shotId/regenerate") regenerate(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("shotId", shot) s: string, @Body() b: unknown,
    @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.regenerate(p, r, s, b)); }
  @Put("shots/:shotId/prompt") prompt(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("shotId", shot) s: string, @Body() b: unknown,
    @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.editPrompt(p, r, s, b)); }
  @Post("shots/:shotId/frame") frame(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("shotId", shot) s: string, @Body() b: unknown,
    @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.replaceFrame(p, r, s, b)); }
  @Post("video-uploads") create(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Body() b: unknown, @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.createUpload(p, r, b, key)); }
  @Put("video-uploads/:uploadId/object") put(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("uploadId", uuid) u: string,
    @Req() request: IncomingMessage, @Headers("content-type") contentType: string | undefined, @Headers("content-length") contentLength: string | undefined,
    @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.putUpload(p, r, u, request, { contentType, contentLength })); }
  @Post("video-uploads/:uploadId/complete") complete(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("uploadId", uuid) u: string,
    @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) res: Response) { return this.send(res, () => this.media.completeUpload(p, r, u, key)); }
  @Get("media/:artifactId/content") content(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("artifactId", uuid) a: string,
    @Headers("range") range: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.send(res, async () => {
      const result = await this.media.content(p, r, a, range); res.status(result.status); res.setHeader("Content-Type", result.mimeType);
      res.setHeader("Content-Length", String(result.byteSize)); res.setHeader("Accept-Ranges", "bytes"); res.setHeader("X-Content-Type-Options", "nosniff");
      if (result.contentRange) res.setHeader("Content-Range", result.contentRange); return new StreamableFile(result.stream);
    });
  }
  @Get("packages/:artifactId/download") download(@Param("projectId", uuid) p: string, @Param("runId", uuid) r: string, @Param("artifactId", uuid) a: string,
    @Res({ passthrough: true }) res: Response) {
    return this.send(res, async () => {
      const result = await this.media.downloadPackage(p, r, a); res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`); res.setHeader("X-Content-Type-Options", "nosniff"); return new StreamableFile(result.stream);
    });
  }
}
