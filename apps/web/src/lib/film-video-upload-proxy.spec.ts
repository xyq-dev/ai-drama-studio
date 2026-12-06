import { describe, expect, it, vi } from "vitest";
import { proxyFilmVideoUpload } from "./film-video-upload-proxy";
const uuid = "10000000-0000-4000-8000-000000000001";
const route = Promise.resolve({ projectId: uuid, runId: uuid, uploadId: uuid });

describe("streaming external film upload proxy", () => {
  it("streams more than the rewrite's 10 MiB limit and forwards auth without a body buffer", async () => {
    let sent = 0, read = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { if (sent++ === 12) controller.close(); else controller.enqueue(new Uint8Array(1024 * 1024)); } });
    const request = new Request("http://web.test/upload", { method: "PUT", body: stream, duplex: "half", headers: {
      "Content-Type": "video/mp4", "Cookie": "ads_session=fixture", "Origin": "http://web.test", "X-CSRF-Token": "fixture-csrf", "X-Remote-User": "forged",
    } } as RequestInit & { duplex: "half" });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init!.body).toBeInstanceOf(ReadableStream); expect((init as { duplex: string }).duplex).toBe("half");
      const headers = new Headers(init!.headers); expect(headers.get("x-csrf-token")).toBe("fixture-csrf"); expect(headers.get("cookie")).toBe("ads_session=fixture");
      expect(headers.has("x-remote-user")).toBe(false); expect(init!.redirect).toBe("manual");
      const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
      for (;;) { const value = await reader.read(); if (value.done) break; read += value.value.byteLength; }
      return Response.json({ received: read });
    });
    expect((await proxyFilmVideoUpload(request, route, fetchImpl)).status).toBe(200); expect(read).toBe(12 * 1024 * 1024);
  });
  it("rejects an oversized declaration or unsupported content before opening the upstream", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const request = new Request("http://web.test/upload", { method: "PUT", body: "small", headers: { "Content-Type": "video/mp4", "Content-Length": String(513 * 1024 * 1024) } });
    expect((await proxyFilmVideoUpload(request, route, fetchImpl)).status).toBe(413);
    const other = new Request("http://web.test/upload", { method: "PUT", body: "small", headers: { "Content-Type": "application/octet-stream" } });
    expect((await proxyFilmVideoUpload(other, route, fetchImpl)).status).toBe(415); expect(fetchImpl).not.toHaveBeenCalled();
  });
});
