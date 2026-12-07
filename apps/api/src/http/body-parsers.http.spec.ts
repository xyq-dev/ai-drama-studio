import "reflect-metadata";
import { Body, Controller, Post, Put, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { parse, type UrlWithParsedQuery } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { filmProductionStartSchema, type FilmProductionExecutor, type FilmProductionRun } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import type { ApiEnv } from "../config/env";
import { FILM_PRODUCTION_SERVICE, FilmProductionController } from "../studio/film-production.controller";
import { FilmProductionService } from "../studio/film-production.service";
import { DEFAULT_JSON_BODY_BYTES, FILM_START_JSON_BODY_BYTES, IMAGE_UPLOAD_BODY_BYTES, registerApiBodyParsers } from "./body-parsers";
import { SafeExceptionFilter } from "./safe-exception.filter";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const START = `/api/v1/projects/${PROJECT}/film-runs`;
const ORIGIN = "https://film-parser.example.test";
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

class BodyProbeController {
  json(body: { text: string }) { return { length: body.text.length }; }
  image(body: unknown) { return { bytes: Buffer.isBuffer(body) ? body.byteLength : null }; }
}
Body()(BodyProbeController.prototype, "json", 0);
Post("json")(BodyProbeController.prototype, "json", Object.getOwnPropertyDescriptor(BodyProbeController.prototype, "json")!);
Body()(BodyProbeController.prototype, "image", 0);
Put("image")(BodyProbeController.prototype, "image", Object.getOwnPropertyDescriptor(BodyProbeController.prototype, "image")!);
Controller("probe")(BodyProbeController);

// Every bounded field is present at its longest contract value. The missing source run is deliberate:
// the real service must reach authorization/source lookup, proving both JSON parsing and schema validation passed.
function maximumStart() {
  return filmProductionStartSchema.parse({
    entry: "continue", idea: "想".repeat(12_000), authorScript: "剧".repeat(120_000), sourceRunId: PROJECT,
    sourceArtifacts: Array.from({ length: 500 }, () => ({ artifactId: PROJECT, contentHash: "a".repeat(64) })),
    scope: { episodeNos: Array.from({ length: 60 }, () => 60), sceneIds: Array.from({ length: 200 }, () => "场".repeat(120)),
      shotIds: Array.from({ length: 500 }, () => "镜".repeat(120)) },
    settings: { episodeCount: 60, episodeSeconds: 600, aspectRatio: "16:9", style: "风".repeat(1000), language: "语".repeat(40),
      imageProvider: "图".repeat(100), visionModel: "视".repeat(160), textModel: "文".repeat(160), maxCharacters: 30, maxScenes: 200, maxShots: 500 },
    policy: { maxCalls: 1000, maxRevisionRounds: 2, autoAccept: false, includeWorldbuilding: false, autoPostprocess: false,
      audioPolicy: "preserve-original", maximumAmount: "999999999.99999999", currency: "CNY", allowUnpricedCalls: false,
      knowledgeEnabled: false, expertMethods: Array.from({ length: 20 }, () => "法".repeat(120)) },
    expectedProjectVersion: Number.MAX_SAFE_INTEGER,
  });
}

/** Escape every UTF-16 unit, including ASCII keys/UUIDs, rather than only the Chinese text. */
function escapedJson(value: unknown): string {
  if (typeof value === "string") return `"${value.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`;
  if (Array.isArray(value)) return `[${value.map(escapedJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([key, item]) => `${escapedJson(key)}:${escapedJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

describe("bounded film-start JSON body parsing over HTTP", () => {
  let app: INestApplication;
  let upstream: string;
  let proxy: Server;
  let proxyOrigin: string;
  let headers: Record<string, string>;
  let nextCloneLimit: number;
  const authorizeStart = vi.fn(async () => undefined);
  const store = new InMemoryFilmProductionStore();
  const forbidden = vi.fn(async () => { throw new Error("Parser checks must never execute a model operation"); });
  const executor: FilmProductionExecutor = { ready: async () => ({ ready: true, blockers: [] }), plan: forbidden, execute: forbidden };
  const proxyErrors: unknown[] = [];

  beforeAll(async () => {
    const password = "parser-only-offline-fixture-73!";
    const auth = new SiteAuth({ username: "parser", passwordHash: await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 }), publicOrigin: ORIGIN });
    const login = await auth.login({ origin: ORIGIN, "content-type": "application/json" }, { username: "parser", password });
    if (login.totpRequired) throw new Error("Unexpected fixture second factor");
    headers = { origin: ORIGIN, "content-type": "application/json; charset=utf-8", "x-csrf-token": login.session.csrfToken,
      cookie: login.cookies.map(cookie => cookie.split(";", 1)[0]).join("; ") };
    const service = new FilmProductionService({ workspaceId: randomUUID(), store, executor,
      enabled: true, authorizeStart, schedule: () => undefined });
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, { kind: "enabled", auth })],
      controllers: [FilmProductionController, BodyProbeController], providers: [{ provide: FILM_PRODUCTION_SERVICE, useValue: service }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    registerApiBodyParsers(app);
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    await app.listen(0, "127.0.0.1");
    upstream = await app.getUrl();

    // Execute the installed Next rewrite's real clone/proxy path, without starting a Next build/dev server.
    const webRequire = createRequire(resolve(__dirname, "../../../web/package.json"));
    const { getCloneableBody } = webRequire("next/dist/server/body-streams") as {
      getCloneableBody(req: IncomingMessage, limit: number): { cloneBodyStream(): Readable };
    };
    const { proxyRequest } = webRequire("next/dist/server/lib/router-utils/proxy-request") as {
      proxyRequest(req: IncomingMessage, res: ServerResponse, url: UrlWithParsedQuery, head: undefined, body: Readable): Promise<boolean>;
    };
    nextCloneLimit = (webRequire("next/dist/server/config-shared") as { defaultConfig: { experimental: { proxyClientMaxBodySize: number } } }).defaultConfig.experimental.proxyClientMaxBodySize;
    proxy = createServer((req, res) => {
      void proxyRequest(req, res, parse(`${upstream}${req.url}`, true), undefined, getCloneableBody(req, nextCloneLimit).cloneBodyStream()).catch(error => {
        proxyErrors.push(error); if (!res.writableEnded) { res.statusCode = 502; res.end(); }
      });
    });
    await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy listener");
    proxyOrigin = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => { store.runs.clear(); store.keys.clear(); });

  afterAll(async () => {
    if (proxy) await new Promise<void>((done, reject) => proxy.close(error => error ? reject(error) : done()));
    await app?.close();
    expect(forbidden).not.toHaveBeenCalled();
    expect(proxyErrors).toEqual([]);
  });

  async function post(body: string, path = START, origin = upstream, extra: Record<string, string> = {}) {
    return fetch(`${origin}${path}`, { method: "POST", headers: { ...headers, "idempotency-key": randomUUID(), ...extra }, body });
  }
  async function expectCreated(response: Response, script: string) {
    expect(response.status).toBe(201);
    const result = await response.json() as { run: FilmProductionRun };
    expect(result.run.input.authorScript?.length).toBe(script.length);
    expect(hash(result.run.input.authorScript ?? "")).toBe(hash(script));
    expect(result.run.calls).toHaveLength(0);
  }
  async function expectTooLarge(response: Response) {
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "REQUEST_BODY_TOO_LARGE", message: "请求内容超过大小上限。", traceId: "api" } });
  }

  it.each([110_000, 120_000])("accepts %i Chinese script characters without trimming or truncation", async count => {
    const script = "剧".repeat(count), body = JSON.stringify({ entry: "script", authorScript: script });
    expect(Buffer.byteLength(body)).toBeGreaterThan(DEFAULT_JSON_BODY_BYTES);
    await expectCreated(await post(body), script);
  });

  it("rejects 120001 characters through the unchanged contract, after parsing the larger body", async () => {
    const before = authorizeStart.mock.calls.length;
    const response = await post(JSON.stringify({ entry: "script", authorScript: "剧".repeat(120_001) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(authorizeStart.mock.calls).toHaveLength(before);
  });

  it.each([false, true])("forwards all maximum bounded fields through real Next clone/proxy (escaped=%s)", async escaped => {
    const input = maximumStart(), body = escaped ? escapedJson(input) : JSON.stringify(input);
    expect(JSON.parse(body)).toEqual(input);
    expect(Buffer.byteLength(body)).toBeLessThan(FILM_START_JSON_BODY_BYTES);
    expect(FILM_START_JSON_BODY_BYTES).toBeLessThan(nextCloneLimit);
    const before = authorizeStart.mock.calls.length;
    const response = await post(body, START, proxyOrigin);
    // No fixture source run is created: this must be the service's source lookup, never a parser/schema refusal.
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(authorizeStart.mock.calls).toHaveLength(before + 1);
    const activeInput = { ...input }; delete activeInput.authorScript;
    expect(authorizeStart).toHaveBeenLastCalledWith(PROJECT, activeInput, expect.any(Object));
  });

  it("creates a 120000-character script through Next with the original session/CSRF headers", async () => {
    const script = "剧".repeat(120_000);
    await expectCreated(await post(JSON.stringify({ entry: "script", authorScript: script }), `${START}/?fixture=large`, proxyOrigin), script);
  });

  it("keeps the start limit at exactly 2 MiB, including otherwise valid JSON whitespace", async () => {
    const body = JSON.stringify({ entry: "script", authorScript: "剧" });
    const atLimit = body + " ".repeat(FILM_START_JSON_BODY_BYTES - Buffer.byteLength(body));
    await expectCreated(await post(atLimit), "剧");
    await expectTooLarge(await post(atLimit + " "));
  });

  it("bounds chunked bodies without a declared Content-Length", async () => {
    const body = JSON.stringify({ entry: "script", authorScript: "剧" });
    const oversized = Buffer.from(body + " ".repeat(FILM_START_JSON_BODY_BYTES - Buffer.byteLength(body) + 1));
    const result = await new Promise<{ status: number | undefined; body: string }>((done, reject) => {
      const outgoing = request(`${upstream}${START}`, { method: "POST", headers: { ...headers, "idempotency-key": randomUUID() } }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(Buffer.from(chunk)));
        response.on("end", () => done({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      outgoing.on("error", reject);
      for (let offset = 0; offset < oversized.length; offset += 64 * 1024) outgoing.write(oversized.subarray(offset, offset + 64 * 1024));
      expect(outgoing.getHeader("content-length")).toBeUndefined();
      outgoing.end();
    });
    expect(result.status).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: "REQUEST_BODY_TOO_LARGE" } });
  });

  it("applies the same byte bound after gzip decompression", async () => {
    const compressed = gzipSync(JSON.stringify({ entry: "script", authorScript: "剧" }) + " ".repeat(FILM_START_JSON_BODY_BYTES));
    const response = await fetch(`${upstream}${START}`, { method: "POST", headers: { ...headers, "content-encoding": "gzip", "idempotency-key": randomUUID() }, body: compressed });
    expect(compressed.byteLength).toBeLessThan(DEFAULT_JSON_BODY_BYTES);
    await expectTooLarge(response);
  });

  it("retains the 300 KiB JSON boundary on ordinary routes", async () => {
    const wrapper = JSON.stringify({ text: "" });
    const body = JSON.stringify({ text: "x".repeat(DEFAULT_JSON_BODY_BYTES - Buffer.byteLength(wrapper)) });
    expect((await post(body, "/api/v1/probe/json")).status).toBe(201);
    await expectTooLarge(await post(body + " ", "/api/v1/probe/json"));
  });

  it.each([
    ["POST", `${START}/${PROJECT}/rework`], ["POST", `${START}-other`], ["PUT", START],
  ])("does not grant the larger parser to %s %s", async (method, path) => {
    await expectTooLarge(await fetch(`${upstream}${path}`, { method, headers, body: JSON.stringify({ text: "x".repeat(DEFAULT_JSON_BODY_BYTES) }) }));
  });

  it("keeps login, Origin and CSRF checks on the enlarged start route", async () => {
    const body = JSON.stringify({ entry: "script", authorScript: "剧".repeat(110_000) });
    const before = authorizeStart.mock.calls.length;
    for (const [extra, status, code] of [
      [{ cookie: "" }, 401, "AUTH_REQUIRED"], [{ "x-csrf-token": "" }, 403, "AUTH_CSRF_REJECTED"],
      [{ origin: "https://untrusted.example.test" }, 403, "AUTH_ORIGIN_REJECTED"],
    ] as const) {
      const response = await post(body, START, upstream, extra);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
    expect(authorizeStart.mock.calls).toHaveLength(before);
  });

  it("preserves the separate image upload parser's 8 MiB boundary", async () => {
    const send = (bytes: number) => fetch(`${upstream}/api/v1/probe/image`, {
      method: "PUT", headers: { ...headers, "content-type": "image/png" }, body: Buffer.alloc(bytes),
    });
    const exact = await send(IMAGE_UPLOAD_BODY_BYTES);
    expect(exact.status).toBe(200);
    expect(await exact.json()).toEqual({ bytes: IMAGE_UPLOAD_BODY_BYTES });
    await expectTooLarge(await send(IMAGE_UPLOAD_BODY_BYTES + 1));
  });
});
