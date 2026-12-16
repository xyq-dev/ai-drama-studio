import { describe, expect, it, vi } from "vitest";
import { checkDeepSeekCatalog } from "./admin-vendor-probe";

describe("supplier catalog evidence", () => {
  it("reads only DeepSeek metadata on its fixed host and never performs inference", async () => {
    const key = "synthetic-catalog-secret";
    const network = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "deepseek-flash" }] }))
      .mockResolvedValueOnce(Response.json({ data: [], has_more: true }));
    expect(await checkDeepSeekCatalog("deepseek-flash", key, network)).toMatchObject({ status: "listed" });
    expect(await checkDeepSeekCatalog("deepseek-v4-pro", key, network)).toMatchObject({ status: "unknown" });
    expect(network).toHaveBeenCalledTimes(2);
    for (const [url, init] of network.mock.calls) {
      expect(url).toBe("https://api.deepseek.com/models");
      expect(init).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Bearer " + key } });
      expect(init?.body).toBeUndefined();
    }
  });

  it("never retries ambiguous responses, classifies a missing model and never echoes upstream errors", async () => {
    const key = "synthetic-catalog-secret";
    for (const [response, status] of [
      [new DOMException("timeout", "TimeoutError"), "unknown"],
      [Response.json({ error: key }, { status: 504 }), "unknown"],
      [Response.json({ data: [] }), "unavailable"],
      [Response.json({ error: key }), "unknown"],
      [Response.json({ error: key }, { status: 401 }), "failed"],
    ] as const) {
      const network = vi.fn<typeof fetch>();
      if (response instanceof Error) network.mockRejectedValueOnce(response);
      else network.mockResolvedValueOnce(response);
      const result = await checkDeepSeekCatalog("deepseek-v4-pro", key, network);
      expect(result.status).toBe(status);
      expect(result.message).not.toContain(key);
      expect(network).toHaveBeenCalledTimes(1);
    }
  });
});
