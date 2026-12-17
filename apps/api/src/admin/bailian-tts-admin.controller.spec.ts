import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../config/env";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import { BAILIAN_TTS_ADMIN, BailianTtsAdminController } from "./bailian-tts-admin.controller";

const origin = "https://voice.example.test";
const routes = [["GET", ""], ["POST", "/check"], ["PUT", "/credentials"], ["PUT", "/settings"],
  ["POST", "/activation"], ["POST", "/trial"]] as const;
const audio = Buffer.from("RIFFtest");
const service = {
  view: vi.fn(async () => ({ revision: 1 })), check: vi.fn(), save: vi.fn(), settings: vi.fn(),
  activate: vi.fn(), trial: vi.fn(async () => audio),
};

describe("Bailian settings HTTP boundaries", () => {
  let app: INestApplication, auth: SiteAuth, url: string, cookie: string, csrf: string;
  const headers = () => ({ cookie, origin, "x-csrf-token": csrf, "content-type": "application/json" });
  beforeAll(async () => {
    const password = "voice-http-only-fixture#3";
    const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
    auth = new SiteAuth({ username: "admin", passwordHash, publicOrigin: origin });
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, { kind: "enabled", auth })],
      controllers: [BailianTtsAdminController], providers: [{ provide: BAILIAN_TTS_ADMIN, useValue: service }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix("api/v1");
    await app.listen(0, "127.0.0.1");
    const base = (await app.getUrl()) + "/api/v1";
    url = base + "/admin/bailian-tts";
    const login = await fetch(base + "/auth/login", { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password }) });
    cookie = login.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    csrf = (await login.json() as { csrfToken: string }).csrfToken;
  });
  afterAll(async () => app.close());
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it("denies every anonymous, creator and delegated operator request, even with all staff permissions", async () => {
    const session = auth.session(headers());
    const spy = vi.spyOn(auth, "session");
    for (const [method, route] of routes) {
      spy.mockReset();
      const response = await fetch(url + route, { method, headers: { origin } });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      for (const identity of [{ ...session, role: "creator" as const }, { ...session, staffId: randomUUID(), isSuperAdmin: false }]) {
        spy.mockReturnValue(identity);
        const rejected = await fetch(url + route, { method, headers: headers() });
        expect(rejected.status).toBe(403);
        expect(await rejected.json()).toMatchObject({ error: { code: "BAILIAN_ADMIN_FORBIDDEN" } });
      }
    }
    for (const handler of Object.values(service)) expect(handler).not.toHaveBeenCalled();
  });

  it("admits the bound super admin, then denies the same session after demotion even with every permission", async () => {
    const password = "bound-test-only";
    const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
    const id = randomUUID(), permissions = auth.session(headers()).permissions;
    auth.setStaffDirectory({
      findByUsername: async () => ({ id, username: "owner", passwordHash, status: "active", permissions, totpEnabled: false, isSuperAdmin: true }),
      verifySecondFactor: async () => false, recordLogin: async () => {},
    });
    try {
      const login = await auth.login({ origin, "content-type": "application/json" }, { username: "owner", password });
      const bound = { cookie: login.cookies.map(value => value.split(";", 1)[0]).join("; ") };
      expect(login.session?.staffId).toBe(id);
      expect((await fetch(url, { headers: bound })).status).toBe(200);
      auth.syncStaff(id, { status: "active", permissions, isSuperAdmin: false });
      expect((await fetch(url, { headers: bound })).status).toBe(403);
      auth.syncStaff(id, { status: "disabled", permissions, isSuperAdmin: true });
      expect((await fetch(url, { headers: bound })).status).toBe(401);
    } finally { auth.setStaffDirectory(null); }
  });

  it("requires same-origin JSON writes with the current CSRF token", async () => {
    for (const [method, route] of routes) {
      if (method === "GET") continue;
      const post = (extra: Record<string, string>) => fetch(url + route, { method, headers: { ...headers(), ...extra }, body: "{}" });
      expect((await post({ "x-csrf-token": "" })).status).toBe(403);
      expect((await post({ origin: "https://other.example.test" })).status).toBe(403);
      expect((await post({ "content-type": "text/plain" })).status).toBe(415);
    }
    for (const handler of Object.values(service)) expect(handler).not.toHaveBeenCalled();
  });

  it("returns only a private view or audio and forwards the idempotency key", async () => {
    const view = await fetch(url, { headers: { cookie } });
    expect(await view.json()).toEqual({ revision: 1 });
    expect(view.headers.get("cache-control")).toBe("private, no-store");
    const id = randomUUID();
    const body = { revision: 1, confirmed: true };
    const result = await fetch(url + "/trial", { method: "POST", headers: { ...headers(), "idempotency-key": id },
      body: JSON.stringify(body) });
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("audio/wav");
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await result.arrayBuffer())).toEqual(audio);
    expect(service.trial).toHaveBeenCalledWith(body, id, expect.any(AbortSignal));
  });

  it("redacts unexpected storage failures", async () => {
    service.save.mockRejectedValueOnce(new Error("sensitive detail"));
    const response = await fetch(url + "/credentials", { method: "PUT", headers: headers(), body: "{}" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("sensitive detail");
  });
});
