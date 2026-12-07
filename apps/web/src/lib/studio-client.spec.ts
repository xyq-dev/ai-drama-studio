import { describe, expect, it } from "vitest";
import { ApiError, StudioClient } from "./studio-client";
import { clearDraft, draftStorageKey, readDraft, writeDraft, type DraftRecord, type JsonStorage } from "./studio-model";

function memory(): JsonStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

describe("StudioClient", () => {
  it("sends idempotency and aggregate version headers without a client workspace", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new StudioClient(async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "project" }), { status: 201 });
    });
    await client.write({
      path: "/projects",
      body: { title: "标题", premise: "梗概", workspaceId: "client" },
      idempotencyKey: "same-key",
    });
    await client.write({
      path: "/projects/p/stories",
      body: { content: { text: "正文" } },
      idempotencyKey: "same-key",
      ifMatch: 4,
    });
    const first = calls[0]?.init;
    const second = calls[1]?.init;
    expect(JSON.parse(String(first?.body))).toEqual({ title: "标题", premise: "梗概" });
    expect(new Headers(first?.headers).get("Idempotency-Key")).toBe("same-key");
    expect(new Headers(first?.headers).has("If-Match")).toBe(false);
    expect(new Headers(second?.headers).get("If-Match")).toBe("4");
    expect(new Headers(second?.headers).get("Idempotency-Key")).toBe("same-key");
  });

  it("keeps the stored draft when the server returns 409", async () => {
    const storage = memory();
    const key = draftStorageKey("p", "story", "base");
    const draft: DraftRecord = {
      fingerprint: "fp",
      idempotencyKey: "key-1",
      ifMatch: 3,
      payload: { content: { text: "未提交", keep: true } },
    };
    writeDraft(storage, key, draft);
    const client = new StudioClient(async () => new Response(JSON.stringify({
      error: { code: "REVISION_CONFLICT", message: "version mismatch" },
    }), { status: 409 }));
    await expect(client.write({
      path: "/projects/p/stories",
      body: draft.payload,
      idempotencyKey: draft.idempotencyKey,
      ifMatch: 3,
    })).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect(readDraft(storage, key)).toEqual(draft);
    clearDraft(storage, key);
    expect(readDraft(storage, key)).toBeNull();
  });

  it("does not treat an error payload as success", async () => {
    let calls = 0;
    const client = new StudioClient(async () => {
      calls += 1;
      return new Response("{}", { status: 500 });
    });
    await expect(client.get("/projects")).rejects.toBeInstanceOf(ApiError);
    expect(calls).toBe(1);
  });

  it("retries one GET when the rewrite proxy answers a non-JSON 500, and does not retry an API error", async () => {
    const bodies = ["Internal Server Error", JSON.stringify({ id: "project", title: "作品" })];
    let calls = 0;
    const client = new StudioClient(async () => {
      calls += 1;
      const body = bodies.shift() ?? "";
      return new Response(body, { status: body.startsWith("{") ? 200 : 500, headers: { "content-type": body.startsWith("{") ? "application/json" : "text/plain" } });
    });
    await expect(client.get<{ id: string }>("/projects/p")).resolves.toEqual({ id: "project", title: "作品" });
    expect(calls).toBe(2);

    let apiCalls = 0;
    const api = new StudioClient(async () => {
      apiCalls += 1;
      return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "当前失败" } }), { status: 500 });
    });
    await expect(api.get("/projects/p")).rejects.toMatchObject({ status: 500, code: "INTERNAL", detail: "当前失败" });
    expect(apiCalls).toBe(1);
  });

  it("does not keep retrying a rewrite proxy failure, and does not retry an aborted GET", async () => {
    let calls = 0;
    const client = new StudioClient(async () => {
      calls += 1;
      return new Response("Internal Server Error", { status: 500 });
    });
    await expect(client.get("/projects/p/locations")).rejects.toThrow(SyntaxError);
    expect(calls).toBe(2);

    const controller = new AbortController();
    controller.abort();
    let aborted = 0;
    const cancelled = new StudioClient(async () => {
      aborted += 1;
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    await expect(cancelled.get("/projects/p", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted).toBe(1);
  });

  it("does not retry a browser connection reset, so the page can show its own retry", async () => {
    let calls = 0;
    const client = new StudioClient(async () => {
      calls += 1;
      throw new TypeError("Failed to fetch");
    });
    await expect(client.get("/projects/p")).rejects.toBeInstanceOf(TypeError);
    expect(calls).toBe(1);
  });
});

describe("StudioClient.get optional signal (Issue #54 C)", () => {
  it("passes a signal only when one is given, so every other call is unchanged", async () => {
    const seen: Array<RequestInit | undefined> = [];
    const client = new StudioClient(async (_input, init) => {
      seen.push(init);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    await client.get("/a");
    const controller = new AbortController();
    await client.get("/b", { signal: controller.signal });
    expect(seen.map(request => request?.cache)).toEqual(["no-store", "no-store"]);
    expect(seen[0] && "signal" in seen[0]).toBe(false);
    expect(seen[1]?.signal).toBe(controller.signal);
  });
});
