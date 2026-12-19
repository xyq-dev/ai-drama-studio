import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Res, StreamableFile } from "@nestjs/common";
import { z } from "zod";
import { parse } from "./frame-board";
import type { FrameBoardService } from "./frame-board.service";

export const FRAME_BOARD_SERVICE = Symbol.for("ai-drama.frame-board");
interface Response { setHeader(name: string, value: string): void }
const route = z.object({ projectId: z.string().uuid(), runId: z.string().uuid(), episodeNo: z.string().regex(/^[1-6]$/) });

function scope(params: unknown, res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  const { projectId, runId, episodeNo } = parse(route, params);
  return { projectId: projectId.toLowerCase(), runId: runId.toLowerCase(), episodeNo: Number(episodeNo) };
}

@Controller("projects/:projectId/auto-runs/:runId/frames/:episodeNo")
export class FrameBoardController {
  constructor(@Inject(FRAME_BOARD_SERVICE) private readonly frames: FrameBoardService) {}

  @Get() read(@Param() params: unknown, @Res({ passthrough: true }) res: Response) {
    return this.frames.read(scope(params, res));
  }
  @Post("quote") quote(@Param() params: unknown, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
    return this.frames.quote(scope(params, res), input);
  }
  @Post("generate") generate(@Param() params: unknown, @Body() input: unknown, @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    return this.frames.generate(scope(params, res), input, key);
  }
  @Post("adopt") adopt(@Param() params: unknown, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
    return this.frames.adopt(scope(params, res), input);
  }
  @Post("edit") edit(@Param() params: unknown, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
    return this.frames.edit(scope(params, res), input);
  }
  @Post("add") add(@Param() params: unknown, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
    return this.frames.add(scope(params, res), input);
  }
  @Post("upload/:targetId/:version") upload(@Param() params: { targetId: string; version: string }, @Body() bytes: unknown,
    @Headers("x-confirm-image-rights") consent: string | undefined, @Headers("content-type") type: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    return this.frames.upload(scope(params, res), params.version, params.targetId, bytes, type, consent === "yes");
  }
  @Get("images/:id/content") async content(@Param() params: { id: string }, @Query("download") download: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    const ref = await this.frames.content(scope(params, res), parse(z.string().uuid(), params.id), download === "1");
    res.setHeader("Content-Type", ref.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Length", String(ref.bytes.length));
    if (download === "1") res.setHeader("Content-Disposition", "attachment; filename=frame-" + params.id + (ref.mimeType === "image/png" ? ".png" : ".jpg"));
    return new StreamableFile(ref.bytes);
  }
}
