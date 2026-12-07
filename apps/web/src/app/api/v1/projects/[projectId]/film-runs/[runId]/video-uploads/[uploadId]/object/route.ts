import { proxyFilmVideoUpload, type FilmVideoUploadRoute } from "../../../../../../../../../../lib/film-video-upload-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function PUT(request: Request, context: { params: Promise<FilmVideoUploadRoute> }): Promise<Response> {
  return proxyFilmVideoUpload(request, context.params);
}
