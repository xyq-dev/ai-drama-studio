import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PersistenceError } from "@ai-drama/database";
import { AuthModule } from "../auth/auth.module";
import { SiteAuth } from "../auth/site-auth";
import { hashPassword } from "../auth/password-hash";
import type { ApiEnv } from "../config/env";
import { CastingController, CASTING_SERVICE } from "../studio/casting.controller";
import { FrameBoardController, FRAME_BOARD_SERVICE } from "../studio/frame-board.controller";
import { SafeExceptionFilter } from "./safe-exception.filter";
import { registerApiBodyParsers } from "./body-parsers";

const projectId = randomUUID(), runId = randomUUID(), photo = randomUUID(), origin = "https://storyboard.example.test";
const path = `/projects/${projectId}/auto-runs/${runId}/frames/1`;
const upload = vi.fn(async () => ({ id: photo }));
const frames = {
  read: vi.fn(async () => ({ episodeNo: 1 })),
  generate: vi.fn(async () => { throw new PersistenceError("CASTING_NOT_AUTHORIZED", "授权已撤销"); }),
  upload: vi.fn(async () => ({ id: photo })),
  content: vi.fn(async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "image/png" })),
};
const casting = { upload, reviews: vi.fn(async () => ({ items: [] })) };
let app: INestApplication, base: string, headers: Record<string, string>;

beforeAll(async () => {
  const password = randomUUID();
  const auth = new SiteAuth({ username: "studio", publicOrigin: origin,
    passwordHash: await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 }) });
  const login = await auth.login({ origin, "content-type": "application/json" }, { username: "studio", password });
  if (login.totpRequired) throw new Error("Unexpected fixture second factor");
  headers = { origin, cookie: login.cookies.map(c => c.split(";", 1)[0]).join("; "), "x-csrf-token": login.session.csrfToken };
  const mod = await Test.createTestingModule({
    imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, { kind: "enabled", auth })],
    controllers: [CastingController, FrameBoardController],
    providers: [{ provide: CASTING_SERVICE, useValue: casting }, { provide: FRAME_BOARD_SERVICE, useValue: frames }],
  }).compile();
  app = mod.createNestApplication({ logger: false });
  registerApiBodyParsers(app);
  app.setGlobalPrefix("api/v1");
  app.useGlobalFilters(new SafeExceptionFilter());
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl() + "/api/v1";
});
afterAll(async () => { await app?.close(); });

it("authenticates reads, protects writes, and preserves the 403 reason on refusal", async () => {
  for (const url of [path, "/admin/casting", "/casting/files/" + photo]) expect((await fetch(base + url)).status).toBe(401);
  expect((await fetch(base + path + "/generate", { method: "POST", headers: { ...headers, "x-csrf-token": "" } })).status).toBe(403);
  expect(frames.generate).not.toHaveBeenCalled();
  const refused = await fetch(base + path + "/generate", { method: "POST", headers });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: "CASTING_NOT_AUTHORIZED" } });
  expect((await fetch(base + "/admin/casting", { headers })).status).toBe(200);
  expect((await fetch(base + path, { headers })).status).toBe(200);
  expect(frames.read).toHaveBeenCalledWith({ projectId, runId, episodeNo: 1 });
});

it("bounds private uploads separately from 8 MiB shot candidates", async () => {
  const send = (url: string, size: number) => fetch(base + url, {
    method: "POST", body: new Uint8Array(size), headers: { ...headers, "content-type": "image/png", "x-confirm-image-rights": "yes" },
  });
  const max = 4 * 1024 * 1024;
  expect((await send("/casting/files?kind=proof", max + 1)).status).toBe(413);
  expect(upload).not.toHaveBeenCalled();
  expect((await send("/casting/files?kind=photo", 128)).status).toBe(201);
  expect(upload).toHaveBeenCalledWith("photo", "image/png", expect.any(Buffer));
  expect((await send(path + "/upload/C1/" + "a".repeat(64), max + 1)).status).toBe(201);
  expect(frames.upload).toHaveBeenCalledWith(expect.objectContaining({ runId }), "a".repeat(64), "C1", expect.any(Buffer), "image/png", true);
});

it("serves protected previews separately from explicit downloads", async () => {
  const url = base + path + "/images/" + photo + "/content";
  for (const download of [false, true]) {
    const result = await fetch(url + (download ? "?download=1" : ""), { headers });
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(result.headers.has("content-disposition")).toBe(download);
    expect(frames.content).toHaveBeenLastCalledWith(expect.objectContaining({ projectId }), photo, download);
    await result.arrayBuffer();
  }
});
