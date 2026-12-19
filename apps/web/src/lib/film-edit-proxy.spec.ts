import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyFilmEditPreview } from "./film-edit-proxy";

const route = { projectId: randomUUID(), runId: randomUUID() };
const origin = "https://studio.example.test";
const mock = (headers = {}, query = "") => new Request(origin + "/test" + query, { method: "POST", body: "{}",
  headers: { "content-type": "application/json", origin, cookie: "session=1", "x-csrf-token": "csrf", ...headers } });

describe("private edit stream", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("rejects other origins, missing CSRF, unexpected queries and oversized imports", async () => {
    const send = (headers: Record<string, string>, query?: string) => proxyFilmEditPreview(mock(headers, query), Promise.resolve(route));
    expect((await send({ origin: "https://external.test" })).status).toBe(403);
    expect((await send({ "x-csrf-token": "" })).status).toBe(403);
    expect((await send({}, "?view=ops")).status).toBe(400);
    expect((await send({ "content-type": "application/octet-stream", "content-length": "7340033" })).status).toBe(413);
  });
  it("forwards private MP4 integrity headers, validation and API errors without redirects", async () => {
    const hash = "e".repeat(64);
    const server = createServer(async (req, res) => {
      for await (const chunk of req) expect(chunk.toString()).toBe("{}");
      const path = `/api/v1/projects/${route.projectId}/film-runs/${route.runId}/edit-preview`;
      expect(req.headers.cookie).toBe("session=1");
      expect(req.headers["x-csrf-token"]).toBe("csrf");
      expect(req.headers.authorization).toBeUndefined();
      if (req.url === path + "?validate=1") return res.writeHead(204).end();
      expect(req.url).toBe(path);
      if (req.headers["x-trace-id"] === "fail") return res.writeHead(403, { "content-type": "application/json" }).end("{}");
      res.writeHead(200, { "content-type": "video/mp4", "x-edit-sha256": hash, "set-cookie": "forbidden", "content-length": 3 }).end("mp4");
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing local test port");
      vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", `http://127.0.0.1:${address.port}`);
      const response = await proxyFilmEditPreview(mock({ authorization: "never", "content-type": "application/octet-stream" }), Promise.resolve(route));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-edit-sha256")).toBe(hash);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.text()).toBe("mp4");
      expect((await proxyFilmEditPreview(mock({}, "?validate=1"), Promise.resolve(route))).status).toBe(204);
      const denied = await proxyFilmEditPreview(mock({ "x-trace-id": "fail" }), Promise.resolve(route));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({});
    } finally { server.close(); server.closeAllConnections(); }
  });
});
