import { proxyFilmEditPreview, type FilmEditRoute } from "../../../../../../../../lib/film-edit-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request, context: { params: Promise<FilmEditRoute> }): Promise<Response> {
  return proxyFilmEditPreview(request, context.params);
}
