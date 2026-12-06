import { FILM_VIDEO_MAX_BYTES } from "@ai-drama/contracts";
import { resolveApiUpstream } from "./api-upstream";

export interface FilmVideoUploadRoute { projectId: string; runId: string; uploadId: string }
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const error = (status: number, message: string) => Response.json({ error: { code: "FILM_UPLOAD_PROXY", message } }, { status, headers: { "Cache-Control": "private, no-store" } });

/** Bypass the general rewrite's cloned body buffer. Uploads remain streamed with backpressure end to end. */
export async function proxyFilmVideoUpload(request: Request, params: Promise<FilmVideoUploadRoute>, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const route = await params;
  if (!Object.values(route).every(v => id.test(v))) return error(400, "上传路径无效。");
  const contentType = request.headers.get("content-type"), declared = request.headers.get("content-length");
  if (request.method !== "PUT" || !request.body || !["video/mp4", "video/webm"].includes(contentType ?? "")) return error(415, "仅支持 MP4 或 WebM 原视频。");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) < 1 || Number(declared) > FILM_VIDEO_MAX_BYTES)) return error(413, "视频不得超过 512 MiB。");
  const headers = new Headers();
  for (const name of ["cookie", "origin", "x-csrf-token", "content-type", "content-length", "idempotency-key", "x-trace-id"]) {
    const value = request.headers.get(name); if (value) headers.set(name, value);
  }
  let received = 0;
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
    received += chunk.byteLength;
    if (received > FILM_VIDEO_MAX_BYTES) throw new Error("video limit exceeded");
    controller.enqueue(chunk);
  } }));
  const path = `/api/v1/projects/${route.projectId}/film-runs/${route.runId}/video-uploads/${route.uploadId}/object`;
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${resolveApiUpstream(process.env.NEXT_PUBLIC_API_BASE_URL)}${path}`, {
      method: "PUT", headers, body, duplex: "half", redirect: "manual", cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15 * 60_000)]),
    } as RequestInit & { duplex: "half" });
  } catch { return error(received > FILM_VIDEO_MAX_BYTES ? 413 : 502, "视频回传未确认，请查询原上传会话后继续。"); }
  const responseHeaders = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  for (const name of ["content-type", "content-length", "retry-after"]) {
    const value = upstream.headers.get(name); if (value) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
