import { Body, Controller, Get, Headers, Inject, Post, Put, Res, StreamableFile } from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { SITE_AUTH, SiteAuthError, type RequestHeaders, type SiteAuthState } from "../auth/site-auth";
import type { SpeechResult, SpeechService } from "../studio/speech.service";
import { AdminHttpError, safeAdminError, setAdminResponseHeaders } from "./admin-auth";
import { BailianAdminError } from "./bailian-tts-admin.service";

type Response = Pick<ServerResponse, "setHeader" | "once"> & { status(code: number): void };
export const DUBBING_DIRECTOR_ADMIN = "DUBBING_DIRECTOR_ADMIN";

@Controller("admin/dubbing-director")
export class DubbingDirectorAdminController {
  constructor(@Inject(DUBBING_DIRECTOR_ADMIN) private readonly speech: SpeechService | null,
    @Inject(SITE_AUTH) private readonly site: SiteAuthState) {}

  @Get()
  view(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, false, api => api.adminView());
  }

  @Put("settings")
  settings(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.save(body, "平台管理员"));
  }

  @Post("default")
  setDefault(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.setDefault(body, "平台管理员"));
  }

  @Put("voices")
  voice(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => api.updateVoice(body, "平台管理员"));
  }

  @Post("preview")
  preview(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return this.send(headers, res, true, api => {
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      return api.preview(body, controller.signal);
    });
  }

  private async send(headers: RequestHeaders, res: Response, write: boolean,
    work: (api: NonNullable<SpeechService["director"]>) => Promise<SpeechResult>) {
    setAdminResponseHeaders(res);
    try {
      const director = this.speech?.director;
      if (this.site?.kind !== "enabled" || !director) throw new AdminHttpError(503, "ADMIN_NOT_CONFIGURED");
      const session = this.site.auth.session(headers);
      if (session.role !== "operator" || !session.isSuperAdmin) {
        throw new BailianAdminError(403, "DUBBING_ADMIN_FORBIDDEN", "仅平台管理员可管理配音导演。");
      }
      if (write) {
        this.site.auth.authorizeWrite(headers);
        const type = headers["content-type"];
        if (typeof type !== "string" || type.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
          throw new SiteAuthError(415, "AUTH_CONTENT_TYPE_REJECTED");
        }
      }
      const result = await work(director);
      res.status(result.status);
      if (Buffer.isBuffer(result.body)) return new StreamableFile(result.body, { type: "audio/wav", length: result.body.length });
      return result.body;
    } catch (cause) {
      const error = cause instanceof SiteAuthError || cause instanceof BailianAdminError ? cause : safeAdminError(cause);
      res.status(error.status);
      return { error: { code: error.code, message: error.message } };
    }
  }
}
