import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FILM_EDIT_IMPORT_MAX_BYTES } from "@ai-drama/contracts";
import { resolveApiUpstream } from "./api-upstream";

export interface FilmEditRoute { projectId: string; runId: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const error = (status: number, message: string) =>
  Response.json({ error: { code: "FILM_EDIT_PROXY", message } }, { status, headers: privateHeaders });

/** The API does the authoritative session/origin/CSRF checks. Never forward arbitrary paths, query or response headers. */
export async function proxyFilmEditPreview(request: Request, params: Promise<FilmEditRoute>): Promise<Response> {
  const { projectId, runId } = await params, url = new URL(request.url);
  if (!uuid.test(projectId) || !uuid.test(runId) || (url.search && url.search !== "?validate=1"))
    return error(400, "剪辑路径无效。");
  const origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
  let source: URL;
  try { source = new URL(origin ?? ""); } catch { return error(403, "请求来源无效。"); }
  if (!["http:", "https:"].includes(source.protocol) || source.origin !== origin
    || source.host !== (request.headers.get("host") ?? url.host) || site && site !== "same-origin"
    || !request.headers.get("cookie") || !request.headers.get("x-csrf-token")) return error(403, "请刷新登录状态后重试。");
  const mime = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (request.method !== "POST" || !request.body || mime !== "application/json" && mime !== "application/octet-stream")
    return error(415, "剪辑请求类型无效。");
  const limit = mime === "application/json" ? 300 * 1024 : FILM_EDIT_IMPORT_MAX_BYTES;
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) < 1 || Number(declared) > limit))
    return error(413, "剪辑请求过大。");
  const headers: Record<string, string> = { "content-type": mime, origin };
  for (const name of ["cookie", "x-csrf-token", "content-length", "x-trace-id"]) {
    const value = request.headers.get(name); if (value) headers[name] = value;
  }
  let received = 0;
  const bounded = new Transform({ transform(chunk: Buffer, _, done) {
    received += chunk.byteLength;
    if (received > limit) done(new Error("request too large")); else done(null, chunk);
  } });
  const path = `/api/v1/projects/${projectId}/film-runs/${runId}/edit-preview${url.search}`;
  try {
    // Rendering may take longer than fetch's default response-header timeout. Both streams honor disconnects.
    const target = new URL(path, resolveApiUpstream(process.env.NEXT_PUBLIC_API_BASE_URL));
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(16 * 60_000)]);
    const input = Readable.fromWeb(request.body as import("node:stream/web").ReadableStream<Uint8Array>);
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      const send = target.protocol === "https:" ? https : http;
      const outgoing = send(target, { method: "POST", headers, signal }, resolve);
      outgoing.on("error", reject);
      pipeline(input, bounded, outgoing, { signal }).catch(reject);
    });
    const status = upstream.statusCode ?? 502;
    const type = upstream.headers["content-type"]?.split(";", 1)[0];
    const hash = upstream.headers["x-edit-sha256"];
    const responseHeaders = new Headers(privateHeaders);
    if (status === 204 && url.search) {
      upstream.resume();
      return new Response(null, { status, headers: responseHeaders });
    }
    if (!url.search && status === 200 && type === "video/mp4" && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) {
      responseHeaders.set("X-Edit-Sha256", hash);
    } else if (status < 400 || type !== "application/json") {
      upstream.destroy();
      return error(502, "预览响应校验失败。");
    }
    responseHeaders.set("Content-Type", type);
    if (upstream.headers["content-length"]) responseHeaders.set("Content-Length", upstream.headers["content-length"]);
    return new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, { status, headers: responseHeaders });
  } catch { return error(received > limit ? 413 : 502, "剪辑请求未完成，请检查音频大小或稍后重试。"); }
}
