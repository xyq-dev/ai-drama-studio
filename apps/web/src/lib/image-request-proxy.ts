import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { Readable } from "node:stream";
import { resolveApiUpstream } from "./api-upstream";

export interface FrameRequestRoute { projectId: string; runId: string; episodeNo: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const failure = (status: number, message: string) =>
  Response.json({ error: { code: "FRAME_PROXY_ERROR", message } }, { status, headers: privateHeaders });
const unavailable = () => failure(502, "生图结果未确认，请先核对调用记录，勿重复提交。");
const limit = 300 * 1024;

// Only these two JSON operations can wait for synchronous generation. Ordinary rewrites keep
// their short timeout. The API owns session, CSRF, cost, permission and operation-key validation.
export async function proxyImageRequest(request: Request, route: "test" | FrameRequestRoute): Promise<Response> {
  const url = new URL(request.url);
  if (url.search || (route !== "test" && (!uuid.test(route.projectId) || !uuid.test(route.runId) || !/^[1-6]$/.test(route.episodeNo)))) {
    return failure(400, "生图路径无效。");
  }
  const origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
  let source: URL;
  try { source = new URL(origin ?? ""); } catch { return failure(403, "请求来源无效。"); }
  if (!["http:", "https:"].includes(source.protocol) || source.origin !== origin
    || source.host !== (request.headers.get("host") ?? url.host) || site && site !== "same-origin"
    || !request.headers.get("cookie") || !request.headers.get("x-csrf-token")) {
    return failure(403, "请刷新登录状态后重试。");
  }
  if (request.method !== "POST" || !request.body || request.headers.has("content-encoding")
    || request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return failure(415, "请使用 JSON 提交生图请求。");
  }
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) return failure(413, "请求内容过长。");
  const headers: Record<string, string> = { origin, "content-type": "application/json" };
  for (const name of ["cookie", "x-csrf-token", "x-trace-id", "idempotency-key"]) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  const background = route === "test" && request.headers.get("prefer") === "respond-async";
  if (background) headers.prefer = "respond-async";
  const path = route === "test" ? "/api/v1/admin/features/storyboard/test"
    : `/api/v1/projects/${route.projectId}/auto-runs/${route.runId}/frames/${route.episodeNo}/generate`;
  try {
    // Check the full request size before dispatch, including chunked bodies. Never replay a POST.
    const chunks: Buffer[] = [];
    let received = 0;
    const reader = request.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > limit) {
        await reader.cancel();
        return failure(413, "请求内容过长。");
      }
      chunks.push(Buffer.from(value));
    }
    if (!received || (length && Number(length) !== received)) return failure(400, "请求内容不完整。");
    headers["content-length"] = String(received);
    const target = new URL(path, resolveApiUpstream(process.env.NEXT_PUBLIC_API_BASE_URL));
    // The FF endpoint waits up to 165 s. A storyboard submission can include twelve sequential shots.
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout((route === "test" ? 1 : 12) * 240_000)]);
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      const send = target.protocol === "https:" ? https : http;
      const outgoing = send(target, { method: "POST", headers, signal }, resolve);
      outgoing.on("error", reject);
      outgoing.end(Buffer.concat(chunks));
    });
    const status = upstream.statusCode ?? 502;
    if ((status !== 200 && status !== 201 && !(background && status === 202) && status < 400) || upstream.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
      upstream.destroy();
      return unavailable();
    }
    return new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, {
      status, headers: { ...privateHeaders, "Content-Type": "application/json; charset=utf-8" },
    });
  } catch {
    return unavailable();
  }
}
