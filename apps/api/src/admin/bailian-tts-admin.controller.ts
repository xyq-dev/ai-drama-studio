import { Body, Controller, Get, Headers, Inject, Post, Put, Res, StreamableFile } from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { SITE_AUTH, SiteAuthError, type RequestHeaders, type SiteAuthState } from "../auth/site-auth";
import { AdminHttpError, safeAdminError, setAdminResponseHeaders } from "./admin-auth";
import { BailianAdminError, type BailianTtsAdminService } from "./bailian-tts-admin.service";

type Response = Pick<ServerResponse, "setHeader" | "once"> & { status(code: number): void };
export const BAILIAN_TTS_ADMIN = "BAILIAN_TTS_ADMIN";

@Controller("admin/bailian-tts")
export class BailianTtsAdminController {
  constructor(@Inject(BAILIAN_TTS_ADMIN) private readonly service: BailianTtsAdminService | null,
    @Inject(SITE_AUTH) private readonly site: SiteAuthState) {}

  @Get()
  view(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, false, api => api.view());
  }

  @Post("check")
  check(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.check(body));
  }

  @Put("credentials")
  credentials(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.save(body));
  }

  @Put("settings")
  settings(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.settings(body));
  }

  @Post("activation")
  activation(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.activate(body));
  }

  @Post("trial")
  trial(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response,
    @Headers("idempotency-key") key?: string) {
    return this.send(headers, res, true, async api => {
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      const audio = await api.trial(body, key, controller.signal);
      return new StreamableFile(audio, { type: "audio/wav", length: audio.length });
    });
  }

  private async send(headers: RequestHeaders, res: Response, write: boolean, work: (api: BailianTtsAdminService) => Promise<unknown>) {
    setAdminResponseHeaders(res);
    try {
      if (this.site?.kind !== "enabled" || !this.service) throw new AdminHttpError(503, "ADMIN_NOT_CONFIGURED");
      const auth = this.site.auth;
      const session = auth.session(headers);
      if (session.role !== "operator" || !session.isSuperAdmin) {
        throw new BailianAdminError(403, "BAILIAN_ADMIN_FORBIDDEN", "仅平台管理员可管理百炼配音。");
      }
      if (write) {
        auth.authorizeWrite(headers);
        const type = headers["content-type"];
        if (typeof type !== "string" || type.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
          throw new SiteAuthError(415, "AUTH_CONTENT_TYPE_REJECTED");
        }
      }
      const value = await work(this.service);
      res.status(200);
      return value;
    } catch (cause) {
      const error = cause instanceof SiteAuthError || cause instanceof BailianAdminError ? cause : safeAdminError(cause);
      res.status(error.status);
      return { error: { code: error.code, message: error.message } };
    }
  }
}
