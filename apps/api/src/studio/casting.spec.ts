import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import { runWithStoreCreatorAccess, storeOwnerAccountFilter } from "@ai-drama/database";
import { describe, expect, it, vi } from "vitest";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import type { ApiEnv } from "../config/env";
import { registerApiBodyParsers } from "../http/body-parsers";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { CastingService } from "./casting.service";
import { CASTING_SERVICE, CastingController } from "./casting.controller";

describe("private casting", () => {
  it("refuses malformed files, consent, scope and unscoped sessions before opening a connection", async () => {
    const connect = vi.fn(async () => { throw new Error("unexpected SQL"); });
    const service = new CastingService({ connect }, randomUUID());
    const account = randomUUID(), project = randomUUID();
    const data = { name: "演员", photoIds: [randomUUID()], portraitProofId: randomUUID(), photoProofId: randomUUID(),
      expiresOn: "2099-01-01", uses: ["image"], explicitConsent: true };
    await expect(service.submit(project, data)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: null, actorId: "server-owner" }, async () => {
      await expect(service.file(randomUUID())).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    });
    await runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: account, actorId: "creator:" + account }, async () => {
      const invalid = { code: "VALIDATION_ERROR" };
      await expect(service.upload("photo", "image/png", Buffer.from("invalid"))).rejects.toMatchObject(invalid);
      await expect(service.upload("proof", "image/jpeg", Buffer.alloc(4194305))).rejects.toMatchObject(invalid);
      for (const update of [{ explicitConsent: false }, { actorId: randomUUID() }, { photoProofId: null }, { uses: ["video"] },
        { photoIds: [] }, { photoIds: [...data.photoIds, ...data.photoIds] }, { status: "approved" }, { expiresOn: "2027-02-31" }])
        await expect(service.submit(project, { ...data, ...update })).rejects.toMatchObject(invalid);
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("passes raw uploads through authenticated HTTP only, requires CSRF and separates reviewer access", async () => {
    const origin = "https://casting.example.test", password = randomUUID(), account = randomUUID();
    const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
    const auth = new SiteAuth({ username: "admin", passwordHash, publicOrigin: origin }, {
      creators: { async findActiveByUsername(username) { return { id: account, username, passwordHash }; } },
    });
    async function login(username: string) {
      const session = await auth.login({ origin, "content-type": "application/json" }, { username, password });
      if (session.totpRequired) throw new Error("unexpected challenge");
      return { origin, cookie: session.cookies.map(cookie => cookie.split(";", 1)[0]).join("; "),
        "x-csrf-token": session.session.csrfToken };
    }
    const owner = await login("actor"), admin = await login("admin");
    const image = Buffer.from("fixture"), id = randomUUID();
    const service = {
      upload: vi.fn(async () => {
        expect(storeOwnerAccountFilter()).toBe(account);
        return { id };
      }),
      file: vi.fn(async () => ({ mimeType: "image/png", bytes: image })),
      reviews: vi.fn(async () => ({ items: [] })),
      reviewFile: vi.fn(async () => ({ mimeType: "image/png", bytes: image })),
    };
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, { kind: "enabled", auth })],
      controllers: [CastingController],
      providers: [{ provide: CASTING_SERVICE, useValue: service }],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    registerApiBodyParsers(app);
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    try {
      await app.listen(0, "127.0.0.1");
      const base = (await app.getUrl()) + "/api/v1", url = base + "/casting/files";
      expect((await fetch(url + "/" + id)).status).toBe(401);
      const upload = (csrf: string) => fetch(url + "?kind=photo", { method: "POST", body: image,
        headers: { ...owner, "content-type": "image/png", "x-csrf-token": csrf } });
      expect((await upload("")).status).toBe(403);
      expect(await (await upload(owner["x-csrf-token"])).json()).toEqual({ id });
      expect(service.upload).toHaveBeenCalledExactlyOnceWith("photo", "image/png", image);
      const view = await fetch(url + "/" + id, { headers: owner });
      expect(view.headers.get("cache-control")).toContain("no-store");
      expect(view.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await view.arrayBuffer())).toEqual(image);
      for (const path of ["/admin/casting", "/admin/casting/" + randomUUID() + "/files/" + id]) {
        expect((await fetch(base + path, { headers: owner })).status).toBe(403);
        expect((await fetch(base + path, { headers: admin })).status).toBe(200);
      }
      expect(service.reviewFile).toHaveBeenCalledOnce();
      expect(service.reviews).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });
});
