import { Body, Controller, Get, Headers, Inject, Param, Post, Res } from "@nestjs/common";
import { PersistenceError, storeActorId } from "@ai-drama/database";
import { DomainError } from "@ai-drama/domain";
import type { FilmProductionService } from "./film-production.service";
import { createTraceId } from "./studio.service";

export const FILM_PRODUCTION_SERVICE = Symbol.for("ai-drama.film-production-service");
const routeId = { transform(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new PersistenceError("VALIDATION_ERROR", "路由身份无效。");
  return value.toLowerCase();
} };
interface Response { setHeader(name: string, value: string): void; status(code: number): void }

/** Shared site/creator authentication, ownership, Origin and CSRF middleware protect these routes. */
@Controller()
export class FilmProductionController {
  constructor(@Inject(FILM_PRODUCTION_SERVICE) private readonly film: FilmProductionService) {}
  private async send<T>(response: Response, work: () => Promise<T>): Promise<T> {
    response.setHeader("Cache-Control", "private, no-store");
    try { return await work(); } catch (error) {
      if (error instanceof DomainError) throw new PersistenceError(error.code, error.message); throw error;
    }
  }
  @Get("film-runs/options") options(@Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.options()); }
  @Post("film-runs/preflight") preflight(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    response.status(200); return this.send(response, () => this.film.preflight(body));
  }
  @Post("projects/:projectId/film-runs/:runId/budget") budget(@Param("projectId", routeId) projectId: string,
    @Param("runId", routeId) runId: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    response.status(200); return this.send(response, () => this.film.budget(projectId, runId, body));
  }
  @Post("projects/:projectId/film-runs") start(@Param("projectId", routeId) projectId: string, @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined, @Headers("x-trace-id") trace: string | undefined,
    @Res({ passthrough: true }) response: Response) {
    return this.send(response, async () => {
      const result = await this.film.start(projectId, body, { actorId: storeActorId(), traceId: createTraceId(trace), idempotencyKey: key });
      response.status(result.created ? 201 : 200); return { run: result.run };
    });
  }
  @Get("projects/:projectId/film-runs/latest") latest(@Param("projectId", routeId) projectId: string, @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.latest(projectId)); }
  @Get("projects/:projectId/film-runs/:runId") get(@Param("projectId", routeId) projectId: string, @Param("runId", routeId) runId: string,
    @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.get(projectId, runId)); }
  @Post("projects/:projectId/film-runs/:runId/pause") pause(@Param("projectId", routeId) projectId: string, @Param("runId", routeId) runId: string,
    @Body() body: unknown, @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.pause(projectId, runId, body)); }
  @Post("projects/:projectId/film-runs/:runId/resume") resume(@Param("projectId", routeId) projectId: string, @Param("runId", routeId) runId: string,
    @Body() body: unknown, @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.resume(projectId, runId, body)); }
  @Post("projects/:projectId/film-runs/:runId/cancel") cancel(@Param("projectId", routeId) projectId: string, @Param("runId", routeId) runId: string,
    @Body() body: unknown, @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.cancel(projectId, runId, body)); }
  @Post("projects/:projectId/film-runs/:runId/rework") rework(@Param("projectId", routeId) projectId: string, @Param("runId", routeId) runId: string,
    @Body() body: unknown, @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.rework(projectId, runId, body)); }
  @Post("projects/:projectId/film-runs/:runId/artifacts/:artifactId/accept") accept(@Param("projectId", routeId) projectId: string,
    @Param("runId", routeId) runId: string, @Param("artifactId", routeId) artifactId: string, @Body() body: unknown,
    @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.acceptArtifact(projectId, runId, artifactId, body)); }
  @Post("projects/:projectId/film-runs/:runId/artifacts/:artifactId/revisions") revise(@Param("projectId", routeId) projectId: string,
    @Param("runId", routeId) runId: string, @Param("artifactId", routeId) artifactId: string, @Body() body: unknown,
    @Res({ passthrough: true }) response: Response) { return this.send(response, () => this.film.reviseArtifact(projectId, runId, artifactId, body)); }
}
