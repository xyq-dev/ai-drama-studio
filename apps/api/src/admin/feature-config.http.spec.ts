import "reflect-metadata";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../config/env";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth, type SiteAuthState } from "../auth/site-auth";
import { setAdminResponseHeaders, type AdminHeaderResponse } from "./admin-auth";
import { FEATURE_CONFIG_SERVICE, FeatureConfigController } from "./feature-config.controller";

const PASSWORD = "test-only-site-password-Qm7#x";
const SECRET = "synthetic-feature-key-never-echo";
const ORIGIN = "https://drama.example.test";
let HASH = "";

function backend() {
  return {
    imageReceipt: vi.fn(async () => ({ status: "unknown", billingStatus: "unknown" })),
    setFrameSettings: vi.fn(async () => ({ revision: 3, features: [] })),
    ffApiImage: { view: vi.fn(() => ({})), check: vi.fn(() => ({ status: "listed" })), save: vi.fn(() => ({ keyConfigured: true })), sync: vi.fn(() => ({ status: "listed" })), ensureFresh: vi.fn(() => ({ status: "listed" })) },
    ffApi: { check: vi.fn(() => ({ status: "listed" })), view: vi.fn(() => ({})), save: vi.fn(() => ({ keyConfigured: true })), sync: vi.fn(() => ({ status: "listed" })) },
    skills: vi.fn(async () => ({ revision: 0, skills: [] })),
    setSkill: vi.fn(async () => ({ revision: 1, skills: [] })),
    skillRuns: vi.fn(async () => []),
    view: vi.fn(async () => ({ revision: 0, validation: "local_only", features: [] })),
    saveDraft: vi.fn(async () => ({ revision: 1, validation: "local_only", features: [] })),
    testDraft: vi.fn(async () => ({ view: { revision: 2, validation: "local_only", features: [] }, probe: { ok: true, message: "ok" } })),
    enable: vi.fn(),
    rollback: vi.fn(async () => ({})),
    operatorUsage: vi.fn(async () => ({ scope: "episode_production", records: [], totals: [], projects: [], episodes: [], footnote: "未知", projectId: null, episodeId: null })),
    operatorUsageDetail: vi.fn(),
  };
}

beforeAll(async () => {
  HASH = await hashPassword(PASSWORD, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
});

describe("feature config HTTP boundary", () => {
  let app: INestApplication | undefined;
  let base: string;
  let store: ReturnType<typeof backend>;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(options: { backendMissing?: boolean; staff?: boolean } = {}) {
    await app?.close();
    store = backend();
    const state: SiteAuthState = {
      kind: "enabled",
      auth: new SiteAuth(
        { username: "admin", passwordHash: HASH, publicOrigin: ORIGIN },
        {
          creators: {
            findActiveByUsername: async (username: string) => username === "creator-a"
              ? { id: "creator-account", username, passwordHash: HASH }
              : null,
          },
        },
      ),
    };
    if (options.staff) state.auth.setStaffDirectory({
      findByUsername: async (username) => username === "staff"
        ? { id: "staff", username, passwordHash: HASH, status: "active", permissions: [], totpEnabled: false } : null,
      recordLogin: async () => {}, verifySecondFactor: async () => false,
    });
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, state)],
      controllers: [FeatureConfigController],
      providers: [{ provide: FEATURE_CONFIG_SERVICE, useValue: options.backendMissing ? null : store }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use("/api/v1/admin", (_request: unknown, response: AdminHeaderResponse, next: () => void) => {
      setAdminResponseHeaders(response);
      next();
    });
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    await app.listen(0, "127.0.0.1");
    base = `${await app.getUrl()}/api/v1`;
    return state.auth;
  }

  const request = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init);

  async function login(username: string) {
    const response = await request("/auth/login", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().filter((item) => /^__Host-ads_(session|csrf)=/.test(item))
      .map((item) => item.split(";", 1)[0]).join("; ");
    const view = await response.json() as { csrfToken: string; role: string };
    return { cookie, csrf: view.csrfToken, role: view.role };
  }

  it("reserves frame spending policy for platform administrators with same-origin JSON, CSRF and explicit consent", async () => {
    const auth = await start({ staff: true });
    const path = "/admin/features/storyboard/settings";
    const body = { mode: "test", expectedRevision: 2, maxSingleCny: "1.50", confirmCost: true };
    const put = (headers: Record<string, string>, data: unknown = body) =>
      request(path, { method: "PUT", headers, body: JSON.stringify(data) });
    const signIn = async (user: string) => {
      const session = await login(user);
      return { origin: ORIGIN, cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrf };
    };
    expect((await put({ origin: ORIGIN, "content-type": "application/json" })).status).toBe(401);
    expect((await put(await signIn("creator-a"))).status).toBe(401);
    const staff = await signIn("staff");
    auth.syncStaff("staff", { status: "active", permissions: ["maintain_model_keys", "probe_models", "enable_models"] });
    expect((await put(staff)).status).toBe(403);
    const admin = await signIn("admin");
    expect((await put({ ...admin, origin: "https://other.example" })).status).toBe(403);
    expect((await put({ ...admin, "x-csrf-token": "" })).status).toBe(403);
    expect((await put({ ...admin, "content-type": "text/plain" })).status).toBe(415);
    for (const fields of [{ mode: "production" }, { confirmCost: false }, { mode: "live", confirmCost: false },
      { expectedRevision: -1 }, { receiptKey: SECRET }, { production: true }, { REAL_MEDIA_ENABLED: true },
      ...[null, 2, "0", "0.00000000", "-1", "+1", "01", "0.000000001", "1e2", "100000000"].map(maxSingleCny => ({ maxSingleCny }))]) {
      expect((await put(admin, { ...body, ...fields })).status).toBe(400);
    }
    expect(store.setFrameSettings).not.toHaveBeenCalled();
    const response = await put(admin);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(store.setFrameSettings).toHaveBeenCalledExactlyOnceWith(body);
    expect((await put(admin, { ...body, mode: "off", confirmCost: false, maxSingleCny: null })).status).toBe(200);
    expect(store.testDraft).not.toHaveBeenCalled();
    expect(store.enable).not.toHaveBeenCalled();
  });

  it("limits read-only image receipts to probe operators and accepts only the channel and draft identity", async () => {
    const auth = await start({ staff: true });
    const id = "a".repeat(32);
    const path = "/admin/features/storyboard/receipt?vendor=ff-api-image&draftId=" + id;
    expect((await request(path)).status).toBe(401);
    expect((await request(path, { headers: { cookie: (await login("creator-a")).cookie } })).status).toBe(401);
    const { cookie } = await login("staff");
    const get = (url = path) => request(url, { headers: { cookie } });
    auth.syncStaff("staff", { status: "active", permissions: ["view_usage", "maintain_model_keys"] });
    expect((await get()).status).toBe(403);
    auth.syncStaff("staff", { status: "active", permissions: ["probe_models"] });
    for (const url of [path.slice(0, -1), path.replace("ff-api-image", "deepseek"), path + "&vendor=ff-api",
      path + "&taskId=probe_custom", path + "&requestId=custom", path + "&apiKey=custom", path + "&model=custom"]) {
      expect((await get(url)).status).toBe(400);
    }
    expect(store.imageReceipt).not.toHaveBeenCalled();
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(store.imageReceipt).toHaveBeenCalledExactlyOnceWith("ff-api-image", id);
    expect(store.testDraft).not.toHaveBeenCalled();
  });

  it("protects FF API connection reads, credential changes, and directory requests separately", async () => {
    const auth = await start({ staff: true });
    const path = "/admin/models/ff-api";
    expect((await request(path)).status).toBe(401);
    const creator = await login("creator-a");
    expect((await request(path, { headers: { cookie: creator.cookie } })).status).toBe(401);
    expect(store.ffApi.view).not.toHaveBeenCalled();
    const session = await login("staff");
    const headers = { cookie: session.cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": session.csrf };
    expect((await request(path, { headers })).status).toBe(200);
    const body = { secretAction: "replace", apiKey: SECRET, expectedRevision: 2 };
    const put = (value: unknown, h = headers) => request(path, { method: "PUT", headers: h, body: JSON.stringify(value) });
    const sync = (value: unknown) => request(path + "/sync", { method: "POST", headers, body: JSON.stringify(value) });
    expect((await put(body)).status).toBe(403);
    expect((await sync({ expectedRevision: 2 })).status).toBe(403);
    auth.syncStaff("staff", { status: "active", permissions: ["maintain_model_keys"] });
    expect((await put(body, { ...headers, "x-csrf-token": "" })).status).toBe(403);
    expect((await put({ ...body, baseUrl: "https://invalid.example" })).status).toBe(400);
    expect((await sync({ expectedRevision: 2 })).status).toBe(403);
    const saved = await put(body);
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toContain("no-store");
    expect(JSON.stringify(await saved.json())).not.toContain(SECRET);
    expect(store.ffApi.save).toHaveBeenCalledExactlyOnceWith(body, false);
    expect(store.ffApi.sync).not.toHaveBeenCalled();
    auth.syncStaff("staff", { status: "active", permissions: ["probe_models"] });
    expect((await put(body)).status).toBe(403);
    expect((await sync(body)).status).toBe(400);
    expect((await sync({ expectedRevision: -1 })).status).toBe(400);
    expect((await sync({ expectedRevision: 3 })).status).toBe(200);
    expect(store.ffApi.sync).toHaveBeenCalledExactlyOnceWith(3);
  });

  it("protects image credential checks, saves and probes independently, including CSRF and cross-channel attempts", async () => {
    const auth = await start({ staff: true });
    const path = "/admin/models/ff-api-image";
    expect((await request(path)).status).toBe(401);
    const creator = await login("creator-a");
    expect((await request(path, { headers: { cookie: creator.cookie } })).status).toBe(401);
    const session = await login("staff");
    const headers = { cookie: session.cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": session.csrf };
    const input = { secretAction: "replace", expectedRevision: 0, apiKey: SECRET };
    const send = (url: string, body: object, method = "POST", h = headers) =>
      request(url, { method, headers: h, body: JSON.stringify(body) });
    const check = path + "/check";
    const refresh = { expectedRevision: 0, ifStale: true };
    expect((await send(path + "/sync", refresh)).status).toBe(403);
    expect(store.ffApiImage.ensureFresh).not.toHaveBeenCalled();
    expect((await send(check, input)).status).toBe(403);
    auth.syncStaff("staff", { status: "active", permissions: ["probe_models"] });
    expect((await send(check, input)).status).toBe(403);
    expect((await send(path, input, "PUT")).status).toBe(403);
    expect((await send(path + "/sync", { expectedRevision: 0 })).status).toBe(200);
    expect(store.ffApiImage.sync).toHaveBeenCalledExactlyOnceWith(0);
    expect((await send(path + "/sync", refresh, "POST", { ...headers, "x-csrf-token": "" })).status).toBe(403);
    expect((await send(path + "/sync", refresh)).status).toBe(200);
    expect(store.ffApiImage.ensureFresh).toHaveBeenCalledExactlyOnceWith(0);
    auth.syncStaff("staff", { status: "active", permissions: ["maintain_model_keys", "probe_models"] });
    expect((await send(check, input, "POST", { ...headers, "x-csrf-token": "" })).status).toBe(403);
    expect((await send(check, { ...input, baseUrl: ORIGIN })).status).toBe(400);
    const checked = await send(check, input);
    expect(checked.status).toBe(200);
    expect(checked.headers.get("cache-control")).toContain("no-store");
    expect(await checked.text()).not.toContain(SECRET);
    expect(store.ffApiImage.check).toHaveBeenCalledExactlyOnceWith(input);
    expect(store.ffApiImage.save).not.toHaveBeenCalled();
    expect((await send(path, { ...input, requireCheck: true }, "PUT")).status).toBe(200);
    expect(store.ffApiImage.save).toHaveBeenCalledExactlyOnceWith({ ...input, requireCheck: true });
    expect(store.ffApi.check).not.toHaveBeenCalled();
    const body = { vendor: "ff-api-image", expectedRevision: 0 };
    const feature = "/admin/features/storyboard";
    expect((await send(feature + "/draft", { ...input, ...body, model: "demo" }, "PUT")).status).toBe(400);
    expect((await send(feature + "/draft", { ...body, model: "demo", secretAction: "bind_vendor" }, "PUT")).status).toBe(200);
    expect((await send(feature + "/test", body)).status).toBe(400);
    const confirmed = { ...body, confirmCost: true, imagePriceCny: "1.5", imagePriceVersion: 4 };
    for (const invalid of [
      { ...body, confirmCost: true }, { ...confirmed, imagePriceCny: "0.00" },
      { ...confirmed, imagePriceVersion: -1 }, { ...confirmed, imagePriceVersion: undefined },
      { ...confirmed, imagePriceCny: 1.5 },
    ]) expect((await send(feature + "/test", invalid)).status).toBe(400);
    expect((await send("/admin/features/writing/test", { ...confirmed, vendor: "ff-api" })).status).toBe(400);
    expect((await send(feature + "/test", confirmed)).status).toBe(200);
    expect(store.testDraft).toHaveBeenCalledExactlyOnceWith("storyboard", confirmed);
    expect((await send(feature + "/enable", { ...body, testToken: "tt_test_token_123456" })).status).toBe(403);
  });

  it("rejects anonymous callers and creators before any config is read", async () => {
    await start();
    expect((await request("/admin/features")).status).toBe(401);
    expect(store.view).not.toHaveBeenCalled();
    const creator = await login("creator-a");
    expect(creator.role).toBe("creator");
    const denied = await request("/admin/features", { headers: { cookie: creator.cookie } });
    expect(denied.status).toBe(401);
    const usage = await request("/admin/usage", { headers: { cookie: creator.cookie } });
    expect(usage.status).toBe(401);
    expect(JSON.stringify(await denied.json())).not.toContain(SECRET);
    expect(store.view).not.toHaveBeenCalled();
    expect(store.operatorUsage).not.toHaveBeenCalled();
  });

  it("restricts skill switching and run history using the current operator role", async () => {
    const auth = await start({ staff: true });
    const creator = await login("creator-a");
    expect((await request("/admin/skills", { headers: { cookie: creator.cookie } })).status).toBe(401);
    expect(store.skills).not.toHaveBeenCalled();
    const staff = await login("staff");
    const headers = { cookie: staff.cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": staff.csrf };
    const put = (value: unknown, h = headers) => request("/admin/skills/qc-skill", {
      method: "PUT", headers: h, body: JSON.stringify(value),
    });
    expect(await (await request("/admin/skills", { headers })).json()).toMatchObject({ canManage: false, canViewRuns: false });
    expect((await request("/admin/skills/runs", { headers })).status).toBe(403);
    expect((await put({ enabled: false, expectedRevision: 0 })).status).toBe(403);
    expect(store.setSkill).not.toHaveBeenCalled();
    auth.syncStaff("staff", { status: "active", permissions: ["enable_models", "view_usage"] });
    expect((await request("/admin/skills/runs", { headers })).status).toBe(200);
    expect((await put({ enabled: false, expectedRevision: 0 }, { ...headers, "x-csrf-token": "" })).status).toBe(403);
    expect((await put({ enabled: false, expectedRevision: -1 })).status).toBe(400);
    expect(store.setSkill).not.toHaveBeenCalled();
    expect((await put({ enabled: false, expectedRevision: 0 })).status).toBe(200);
    expect(store.setSkill).toHaveBeenCalledExactlyOnceWith("qc-skill", false, 0);
  });

  it("does not call the probe when the test body is not an explicit confirmation", async () => {
    await start();
    const operator = await login("admin");
    const response = await request("/admin/features/writing/test", {
      method: "POST",
      headers: { cookie: operator.cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": operator.csrf },
      body: JSON.stringify({ expectedRevision: 1, vendor: "deepseek", confirmCost: false, apiKey: SECRET }),
    });
    expect(response.status).toBe(400);
    expect(store.testDraft).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toContain(SECRET);
  });

  it("refuses retired choices even for authenticated administrators before touching a draft or probe", async () => {
    await start();
    const { cookie, csrf } = await login("admin");
    const headers = { cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrf };
    for (const [feature, vendor] of [
      ["writing", "bailian"], ["writing", "openai"], ["writing", "minimax"], ["writing", "google"],
      ["storyboard", "bailian"], ["storyboard", "deepseek"], ["writing", "ff-api-image"], ["voice", "minimax"], ["voice", "deepseek"],
    ]) {
      const body = { expectedRevision: 0, vendor };
      for (const [action, data] of [
        ["draft", { ...body, model: "qwen-plus", secretAction: "replace", apiKey: SECRET }],
        ["test", { ...body, confirmCost: true }], ["enable", { ...body, testToken: "tt_test_token_123456" }],
        ...feature === "voice" ? [["rollback", { expectedRevision: 0 }]] : [],
      ] as const) {
        const res = await request("/admin/features/" + feature + "/" + action, {
          method: action === "draft" ? "PUT" : "POST", headers, body: JSON.stringify(data),
        });
        expect(res.status).toBe(400);
        expect(await res.text()).not.toContain(SECRET);
      }
    }
    for (const spy of [store.saveDraft, store.testDraft, store.enable, store.rollback]) expect(spy).not.toHaveBeenCalled();
  });

  it("restricts both usage reads to staff with live usage permission", async () => {
    const auth = await start({ staff: true });
    const { cookie } = await login("staff");
    const list = () => request("/admin/usage", { headers: { cookie } });
    const detail = () => request("/admin/usage/fixture-record", { headers: { cookie } });
    expect((await list()).status).toBe(403);
    expect((await detail()).status).toBe(403);
    expect(store.operatorUsage).not.toHaveBeenCalled();
    expect(store.operatorUsageDetail).not.toHaveBeenCalled();
    auth.syncStaff("staff", { status: "active", permissions: ["view_usage"] });
    expect((await list()).status).toBe(200);
    expect((await detail()).status).toBe(200);
    expect(store.operatorUsageDetail).toHaveBeenCalledWith("fixture-record");
  });

  it("requires key maintenance to change or bind credentials and activation permission to roll back", async () => {
    const auth = await start({ staff: true });
    const session = await login("staff");
    const headers = { cookie: session.cookie, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": session.csrf };
    const draft = (secretAction: string) => request("/admin/features/writing/draft", {
      method: "PUT", headers, body: JSON.stringify({ expectedRevision: 0, vendor: "deepseek", model: "deepseek-flash", secretAction,
        ...(secretAction === "replace" ? { apiKey: SECRET } : {}) }),
    });
    const rollback = () => request("/admin/features/writing/rollback", {
      method: "POST", headers, body: JSON.stringify({ expectedRevision: 1 }),
    });
    for (const action of ["replace", "clear", "bind_vendor"]) expect((await draft(action)).status).toBe(403);
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect((await draft("keep")).status).toBe(200);
    auth.syncStaff("staff", { status: "active", permissions: ["maintain_model_keys"] });
    for (const action of ["replace", "clear", "bind_vendor"]) expect((await draft(action)).status).toBe(200);
    expect((await rollback()).status).toBe(403);
    expect(store.rollback).not.toHaveBeenCalled();
    auth.syncStaff("staff", { status: "active", permissions: ["enable_models"] });
    expect((await rollback()).status).toBe(200);
    expect(store.rollback).toHaveBeenCalledTimes(1);
    const legacy = await login("admin");
    const legacyHeaders = { ...headers, cookie: legacy.cookie, "x-csrf-token": legacy.csrf };
    expect((await request("/admin/features/writing/rollback", {
      method: "POST", headers: legacyHeaders, body: JSON.stringify({ expectedRevision: 1 }),
    })).status).toBe(200);
  });
});
