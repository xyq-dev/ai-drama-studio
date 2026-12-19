import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Res, StreamableFile } from "@nestjs/common";
import { PersistenceError } from "@ai-drama/database";
import { sessionAllowsStaffPermission } from "@ai-drama/domain";
import { SITE_AUTH, type RequestHeaders, type SiteAuthState } from "../auth/site-auth";
import { setAdminResponseHeaders } from "../admin/admin-auth";
import type { CastingService } from "./casting.service";

export const CASTING_SERVICE = Symbol.for("ai-drama.casting-service");
interface Response { setHeader(name: string, value: string): void }

function privateFile(response: Response, file: { bytes: Buffer; mimeType: string }) {
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  return new StreamableFile(file.bytes, { length: file.bytes.length, type: file.mimeType });
}

/** The site middleware authenticates all routes and checks Origin and CSRF on every write.
 * Owner access is additionally scoped by account. Reviewers only see files from a specific grant. */
@Controller()
export class CastingController {
  constructor(@Inject(CASTING_SERVICE) private readonly casting: CastingService | null,
    @Inject(SITE_AUTH) private readonly site: SiteAuthState) {}

  private get service() {
    if (!this.casting) throw new PersistenceError("CHARACTER_REFERENCE_STORAGE_UNAVAILABLE", "演员库尚未启用。");
    return this.casting;
  }

  private reviewer(headers: RequestHeaders) {
    if (this.site.kind !== "enabled") throw new PersistenceError("CASTING_NOT_AUTHORIZED", "请使用有作品审核权限的账号登录。");
    const session = this.site.auth.session(headers);
    if (!sessionAllowsStaffPermission({ ...session, required: "review_works" }))
      throw new PersistenceError("CASTING_NOT_AUTHORIZED", "需要作品审核权限。");
    return session.accountId;
  }

  @Post("casting/files")
  upload(@Query("kind") kind: unknown, @Headers("content-type") type: string | undefined, @Body() bytes: unknown,
    @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.upload(kind, type, bytes);
  }
  @Get("casting/files/:fileId")
  async file(@Param("fileId") fileId: string, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return privateFile(response, await this.service.file(fileId));
  }
  @Get("projects/:projectId/casting")
  list(@Param("projectId") projectId: string, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.list(projectId);
  }
  @Post("projects/:projectId/casting/submit")
  submit(@Param("projectId") projectId: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.submit(projectId, body);
  }
  @Post("projects/:projectId/casting/bind")
  bind(@Param("projectId") projectId: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.bind(projectId, body);
  }
  @Post("projects/:projectId/casting/revoke")
  revoke(@Param("projectId") projectId: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.revoke(projectId, body);
  }

  @Get("admin/casting")
  reviews(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    this.reviewer(headers);
    return this.service.reviews();
  }
  @Get("admin/casting/:grantId/files/:fileId")
  async reviewFile(@Headers() headers: RequestHeaders, @Param("grantId") grantId: string, @Param("fileId") fileId: string,
    @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    this.reviewer(headers);
    return privateFile(response, await this.service.reviewFile(grantId, fileId));
  }
  @Post("admin/casting/:grantId/review")
  review(@Headers() headers: RequestHeaders, @Param("grantId") grantId: string, @Body() body: unknown,
    @Res({ passthrough: true }) response: Response) {
    setAdminResponseHeaders(response);
    return this.service.review(grantId, body, this.reviewer(headers));
  }
}
