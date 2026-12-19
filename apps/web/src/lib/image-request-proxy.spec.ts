import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyImageRequest } from "./image-request-proxy";

const origin = "https://studio.example.test";
const route = { projectId: randomUUID(), runId: randomUUID(), episodeNo: "1" };
const request = (headers = {}, body = "{}") => new Request(origin, {
  method: "POST", body, headers: { origin, cookie: "ads_session=fixture", "x-csrf-token": "fixture",
    "content-type": "application/json;charset=utf-8", "idempotency-key": "example-id", ...headers },
});

describe("synchronous image operations", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("blocks bad paths, cross-site writes, missing CSRF and oversized requests before dispatch", async () => {
    expect((await proxyImageRequest(request(), { ...route, runId: "../other" })).status).toBe(400);
    expect((await proxyImageRequest(request(), { ...route, episodeNo: "7" })).status).toBe(400);
    expect((await proxyImageRequest(request({ origin: "https://other.example.test" }), "test")).status).toBe(403);
    expect((await proxyImageRequest(request({ "x-csrf-token": "" }), "test")).status).toBe(403);
    expect((await proxyImageRequest(request({ "content-type": "text/plain" }), route)).status).toBe(415);
    expect((await proxyImageRequest(request({}, "a".repeat(307201)), route)).status).toBe(413);
    expect((await proxyImageRequest(request({ "content-length": "1" }), "test")).status).toBe(400);
  });

  it("preserves private JSON responses, session and operation key without following redirects or retrying", async () => {
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push(req.url!);
      const status = Number(req.headers["x-trace-id"] ?? 201);
      res.writeHead(status, { "Content-Type": "application/json", Location: "/elsewhere", "set-cookie": "blocked" })
        .end(JSON.stringify({ method: req.method, csrf: req.headers["x-csrf-token"], cookie: req.headers.cookie,
          auth: req.headers.authorization, prefer: req.headers.prefer, id: req.headers["idempotency-key"], origin: req.headers.origin, body }));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing fixture port");
      vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "http://127.0.0.1:" + address.port);
      const r = await proxyImageRequest(request({ authorization: "must-not-forward" }, '{"title":"分镜"}'), route);
      expect(r.status).toBe(201);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.has("set-cookie")).toBe(false);
      expect(await r.json()).toEqual({ method: "POST", csrf: "fixture", cookie: "ads_session=fixture", id: "example-id", origin, body: '{"title":"分镜"}' });
      expect((await proxyImageRequest(request({ "x-trace-id": "409" }), "test")).status).toBe(409);
      expect((await proxyImageRequest(request({ "x-trace-id": "307" }), "test")).status).toBe(502);
      const accepted = await proxyImageRequest(request({ "x-trace-id": "202", prefer: "respond-async" }), "test");
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ prefer: "respond-async", csrf: "fixture", cookie: "ads_session=fixture" });
      expect((await proxyImageRequest(request({ "x-trace-id": "202" }), "test")).status).toBe(502);
      const probe = "/api/v1/admin/features/storyboard/test";
      expect(calls).toEqual([`/api/v1/projects/${route.projectId}/auto-runs/${route.runId}/frames/1/generate`, probe, probe, probe, probe]);
    } finally { server.close(); server.closeAllConnections(); }
  });
});
