import { Body, Controller, Get, Headers, Inject, Param, Post, Put, Query, Res, StreamableFile } from "@nestjs/common";
import { PersistenceError, storeActorId } from "@ai-drama/database";
import { createTraceId, type StudioContext } from "./studio.service";
import type { SpeechResult, SpeechService } from "./speech.service";

export const SPEECH_SERVICE = Symbol.for("ai-drama.speech-service");
const UUID_PIPE = { transform(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new PersistenceError("VALIDATION_ERROR", "Route parameter must be a UUID");
  return value.toLowerCase();
} };
const SPEAKER_PIPE = { transform(value: string): string { return value === "narrator" ? value : UUID_PIPE.transform(value); } };
interface Response { status(code: number): void; setHeader(name: string, value: string): void }
/** Existing app-wide site authentication, Origin and CSRF guards apply to every write. */
@Controller()
export class SpeechController {
  constructor(@Inject(SPEECH_SERVICE) private readonly speech: SpeechService) {}
  @Get("projects/:projectId/episodes/:episodeId/speech-batch-plan")
  batchInventory(@Param("projectId", UUID_PIPE) p: string, @Param("episodeId", UUID_PIPE) e: string, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.batchInventory(p, e)); }
  @Get("projects/:projectId/episodes/:episodeId/speech-batches")
  batches(@Param("projectId", UUID_PIPE) p: string, @Param("episodeId", UUID_PIPE) e: string, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.batchList(p, e)); }
  @Post("projects/:projectId/episodes/:episodeId/speech-batches")
  preflightBatch(@Param("projectId", UUID_PIPE) p: string, @Param("episodeId", UUID_PIPE) e: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response, @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) { return this.send(res, this.speech.batchPreflight(p, e, body, this.context(key, trace))); }
  @Get("speech-batches/:batchId")
  batchRead(@Param("batchId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.batchRead(id)); }
  @Post("speech-batches/:batchId/confirm")
  confirmBatch(@Param("batchId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) { return this.send(res, this.speech.batchConfirm(id, body, this.context(key, trace))); }
  @Post("speech-batches/:batchId/resume")
  resumeBatch(@Param("batchId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) { return this.send(res, this.speech.batchResume(id, body, this.context(key, trace))); }
  @Post("speech-batches/:batchId/cancel")
  cancelBatch(@Param("batchId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) { return this.send(res, this.speech.batchCancel(id, body, this.context(key, trace))); }
  @Get("projects/:projectId/dubbing-studio")
  dubbingStudio(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.dubbingStudio(id));
  }
  @Post("projects/:projectId/dubbing-director/analyze")
  dubbingAnalyze(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response & { once(event: "close", cb: () => void): void }) {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    return this.send(res, this.speech.dubbingAnalyze(id, body, controller.signal));
  }
  @Post("projects/:projectId/dubbing-speech")
  async dubbingSpeak(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response & { once(event: "close", cb: () => void): void },
    @Headers("idempotency-key") key?: string) {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const output = await this.send(res, this.speech.dubbingSpeak(id, body, key, controller.signal));
    if (!Buffer.isBuffer(output)) return output;
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", String(output.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    return new StreamableFile(output);
  }
  @Get("projects/:projectId/dubbing-voices")
  dubbingVoices(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.dubbingVoices(id));
  }
  @Put("projects/:projectId/dubbing-voices")
  saveDubbingVoice(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.saveDubbingVoice(id, body));
  }
  @Get("projects/:projectId/dubbing-takes")
  dubbingTakes(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.dubbingTakes(id));
  }
  @Get("projects/:projectId/dubbing-jobs")
  dubbingJobs(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.dubbingJobs(id));
  }
  @Get("projects/:projectId/dubbing-export")
  async dubbingExport(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response, @Query("episodeId") episodeId?: string) {
    const output = await this.send(res, this.speech.dubbingExport(id, episodeId));
    if (!Buffer.isBuffer(output)) return output;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", "attachment; filename=\"dubbing.zip\"");
    return new StreamableFile(output);
  }
  @Post("projects/:projectId/dubbing-takes")
  adoptDubbingTake(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.adoptDubbingTake(id, body));
  }
  // Reuse the bounded binary parser. Metadata travels in a small header, never in the URL.
  @Post("projects/:projectId/dubbing-takes/audio")
  uploadDubbingTake(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown,
    @Headers("x-dubbing-metadata") meta: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (!Buffer.isBuffer(body) || body.length > 44 + 48_000 * 120 || !meta || meta.length > 6144) {
      throw new PersistenceError("VALIDATION_ERROR", "录音格式或长度不正确。");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(meta, "base64").toString("utf8")); }
    catch { throw new PersistenceError("VALIDATION_ERROR", "录音资料不完整。"); }
    return this.send(res, this.speech.adoptDubbingTake(id, parsed, body));
  }
  @Get("projects/:projectId/dubbing-takes/:takeId")
  async dubbingTake(@Param("projectId", UUID_PIPE) id: string, @Param("takeId", UUID_PIPE) takeId: string, @Res({ passthrough: true }) res: Response) {
    const output = await this.send(res, this.speech.dubbingTake(id, takeId));
    if (!Buffer.isBuffer(output)) return output;
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", String(output.length));
    return new StreamableFile(output);
  }
  @Post("projects/:projectId/dubbing-jobs")
  dubbingJob(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.dubbingJob(id, body));
  }
  @Get("projects/:projectId/dubbing-jobs/:jobId")
  readDubbingJob(@Param("projectId", UUID_PIPE) id: string, @Param("jobId", UUID_PIPE) jobId: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.readDubbingJob(id, jobId));
  }
  @Post("projects/:projectId/dubbing-jobs/:jobId/cancel")
  cancelDubbingJob(@Param("projectId", UUID_PIPE) id: string, @Param("jobId", UUID_PIPE) jobId: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.cancelDubbingJob(id, jobId));
  }
  @Post("projects/:projectId/dubbing-jobs/:jobId/resume")
  resumeDubbingJob(@Param("projectId", UUID_PIPE) id: string, @Param("jobId", UUID_PIPE) jobId: string, @Res({ passthrough: true }) res: Response, @Body() body?: unknown) {
    const confirmed = Boolean(body && typeof body === "object" && "confirmed" in body && body.confirmed === true);
    return this.send(res, this.speech.resumeDubbingJob(id, jobId, undefined, confirmed));
  }
  @Post("projects/:projectId/kokoro-speech")
  async kokoroGenerate(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response & { once(event: "close", cb: () => void): void }) {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const output = await this.send(res, this.speech.kokoroGenerate(id, body, controller.signal));
    if (!Buffer.isBuffer(output)) return output;
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", String(output.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    return new StreamableFile(output);
  }
  @Get("projects/:projectId/bailian-speech")
  bailianCatalog(@Param("projectId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.bailianCatalog(id));
  }
  @Post("projects/:projectId/bailian-speech")
  async bailianGenerate(@Param("projectId", UUID_PIPE) id: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response & { once(event: "close", cb: () => void): void },
    @Headers("idempotency-key") key?: string) {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const output = await this.send(res, this.speech.bailianGenerate(id, body, key, controller.signal));
    if (!Buffer.isBuffer(output)) return output;
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Content-Length", String(output.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    return new StreamableFile(output);
  }
  @Get("projects/:projectId/speech-capabilities")
  capabilities(@Param("projectId", UUID_PIPE) projectId: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.capabilities(projectId));
  }
  @Get("projects/:projectId/voice-bindings")
  bindings(@Param("projectId", UUID_PIPE) projectId: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.bindings(projectId));
  }
  @Get("projects/:projectId/voice-bindings/:speakerId/impact")
  impact(@Param("projectId", UUID_PIPE) projectId: string, @Param("speakerId", SPEAKER_PIPE) speakerId: string, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.bindingImpact(projectId, speakerId));
  }
  @Put("projects/:projectId/voice-bindings/:speakerId")
  putBinding(@Param("projectId", UUID_PIPE) projectId: string, @Param("speakerId", SPEAKER_PIPE) speakerId: string, @Body() body: unknown,
    @Res({ passthrough: true }) res: Response, @Headers("if-match") ifMatch?: string, @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) {
    return this.send(res, this.speech.putBinding(projectId, speakerId, body, ifMatch, this.context(key, trace)));
  }
  @Get("shot-revisions/:revisionId/speech-plan")
  plan(@Param("revisionId", UUID_PIPE) id: string, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.plan(id)); }
  @Put("shot-revisions/:revisionId/speech-plan")
  putPlan(@Param("revisionId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("if-match") ifMatch?: string, @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) {
    return this.send(res, this.speech.putPlan(id, body, ifMatch, this.context(key, trace)));
  }
  @Get("speech-plans/:revisionId/takes")
  takes(@Param("revisionId", UUID_PIPE) id: string, @Query() query: unknown, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.takes(id, query)); }
  @Post("speech-plans/:revisionId/lines/:lineId/quote")
  quote(@Param("revisionId", UUID_PIPE) id: string, @Param("lineId", UUID_PIPE) lineId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(res, this.speech.quote(id, lineId, body));
  }
  @Post("speech-plans/:revisionId/lines/:lineId/generate")
  generate(@Param("revisionId", UUID_PIPE) id: string, @Param("lineId", UUID_PIPE) lineId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) {
    return this.send(res, this.speech.generate(id, lineId, body, this.context(key, trace)));
  }
  @Put("speech-plans/:revisionId/selections/:lineId")
  select(@Param("revisionId", UUID_PIPE) id: string, @Param("lineId", UUID_PIPE) lineId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("if-match") ifMatch?: string, @Headers("idempotency-key") key?: string, @Headers("x-trace-id") trace?: string) {
    return this.send(res, this.speech.select(id, lineId, body, ifMatch, this.context(key, trace)));
  }
  @Post("speech-plans/:revisionId/mix-preflight")
  mix(@Param("revisionId", UUID_PIPE) id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) { return this.send(res, this.speech.mixPreflight(id, body)); }
  private context(idempotencyKey?: string, trace?: string): StudioContext {
    return { actorId: storeActorId(), traceId: createTraceId(trace), idempotencyKey };
  }
  private async send(res: Response, work: Promise<SpeechResult>): Promise<unknown> {
    res.setHeader("Cache-Control", "private, no-store");
    const result = await work;
    for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
    res.status(result.status);
    return result.body;
  }
}
