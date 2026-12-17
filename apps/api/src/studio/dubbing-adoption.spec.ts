import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import { PersistenceError, type SpeechPersistence } from "@ai-drama/database";
import { describe, expect, it, vi } from "vitest";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import type { ApiEnv } from "../config/env";
import { registerApiBodyParsers } from "../http/body-parsers";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { DubbingDirectorService } from "./dubbing-director.service";
import { DubbingDirectorStore } from "./dubbing-director-store";
import { DubbingLibrary, type DubbingTakeRecord } from "./dubbing-library";
import { DubbingArchive, DubbingSqlStore } from "./dubbing-sql";
import { KokoroSpeech } from "./kokoro-speech";
import { SPEECH_SERVICE, SpeechController } from "./speech.controller";
import { SpeechService } from "./speech.service";

const projectId = randomUUID();
const account = "test-account";
const meta = {
  episodeId: "episode", shotId: "shot", lineId: "line", characterId: "narrator",
  voiceId: "kokoro:zf_005", engine: "kokoro" as const, model: "kokoro-multi-lang-v1_1", adopted: true, durationMs: 1,
};

function voice(seconds: number) {
  const buffer = Buffer.alloc(44 + 48_000 * seconds);
  buffer.write("RIFF");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(24_000, 24);
  buffer.writeUInt32LE(48_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(buffer.length - 44, 40);
  buffer.writeInt16LE(2000, 44);
  return buffer;
}

function director(library = new DubbingLibrary(null)) {
  return new DubbingDirectorService({
    store: new DubbingDirectorStore(null), kokoro: new KokoroSpeech(), library,
    bailian: async () => { throw new Error("must not contact the synthesizer"); },
    textBinding: async () => null,
  });
}

function sqlStore() {
  return new DubbingSqlStore({ connect: async () => { throw new Error("unexpected SQL connection"); } }, randomUUID(), {
    put: async () => { throw new Error("unexpected upload"); },
    get: async () => { throw new Error("unexpected download"); },
  });
}

describe("recording adoption", () => {
  it("accepts full-length audio through the authenticated binary route without enlarging the ordinary JSON envelope", async () => {
    const origin = "https://adoption.example.test";
    const password = randomUUID();
    const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
    const requireProject = vi.fn(async (_workspace: string, id: string) => {
      if (id !== projectId) throw new PersistenceError("NOT_FOUND", "Other project");
    });
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, {
        kind: "enabled", auth: new SiteAuth({ username: "admin", passwordHash, publicOrigin: origin }),
      })],
      controllers: [SpeechController],
      providers: [{ provide: SPEECH_SERVICE, useValue: new SpeechService({
        workspaceId: randomUUID(), generation: null, director: director(), store: { requireProject } as unknown as SpeechPersistence,
      }) }],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    registerApiBodyParsers(app);
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    try {
      await app.listen(0, "127.0.0.1");
      const base = (await app.getUrl()) + "/api/v1";
      const url = base + "/projects/" + projectId + "/dubbing-takes";
      const login = await fetch(base + "/auth/login", {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password }),
      });
      const cookie = login.headers.getSetCookie().map(item => item.split(";", 1)[0]).join("; ");
      const csrf = (await login.json() as { csrfToken: string }).csrfToken;
      const headers = { origin, cookie, "x-csrf-token": csrf, "content-type": "application/json" };
      const shotRevision = randomUUID();
      const lineId = JSON.stringify([shotRevision, "unassigned:" + shotRevision + ":0", "台".repeat(160)]);
      expect(lineId).toHaveLength(255);
      const uploadHeaders = { ...headers, "content-type": "application/octet-stream",
        "x-dubbing-metadata": Buffer.from(JSON.stringify({ ...meta, lineId, adopted: false })).toString("base64") };
      const upload = (seconds: number, target = url) => fetch(target + "/audio", {
        method: "POST", headers: uploadHeaders, body: voice(seconds),
      });
      expect((await fetch(url + "/audio", { method: "POST", headers: { ...uploadHeaders, "x-csrf-token": "" }, body: voice(5) })).status).toBe(403);
      expect((await upload(5, url.replace(projectId, randomUUID()))).status).toBe(404);
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...meta, wavBase64: voice(5).toString("base64") }) })).status).toBe(413);
      for (const seconds of [5, 10, 30, 120]) {
        const response = await upload(seconds);
        expect(response.status).toBe(201);
        const take = await response.json() as DubbingTakeRecord;
        expect(take).toMatchObject({ lineId, adopted: false, durationMs: seconds * 1000 });
        const selection = await fetch(url, {
          method: "POST", headers, body: JSON.stringify({ takeId: take.id, lineId: take.lineId }),
        });
        expect(selection.status).toBe(200);
        expect(await selection.json()).toMatchObject({ id: take.id, adopted: true });
        const audio = await fetch(url + "/" + take.id, { headers: { cookie } });
        expect(Buffer.from(await audio.arrayBuffer()).equals(voice(seconds))).toBe(true);
      }
      expect((await upload(121)).status).toBe(400);
      const list = await fetch(url, { headers: { cookie } });
      const { takes } = await list.json() as { takes: DubbingTakeRecord[] };
      expect(takes).toHaveLength(4);
      expect(takes.filter(take => take.adopted)).toHaveLength(1);
    } finally { await app.close(); }
  });

  it("selects a nine-second recording by id without uploading or reassigning it to the currently selected voice", async () => {
    const library = new DubbingLibrary(null);
    const api = director(library);
    expect((await api.adoptTake(account, projectId, { ...meta, lineId: "x".repeat(513) }, voice(1))).status).toBe(400);
    const original = await api.adoptTake(account, projectId, meta, voice(9));
    expect(original).toMatchObject({ status: 201, body: { adopted: true, durationMs: 9000 } });
    const saved = await api.adoptTake(account, projectId, { ...meta, adopted: false, voiceId: "kokoro:zm_072" }, voice(10));
    const take = saved.body as DubbingTakeRecord;
    const selection = { takeId: take.id, lineId: take.lineId };
    const saveSpy = vi.spyOn(library, "adopt");
    expect((await api.adoptTake(account, projectId, { ...selection, lineId: "other" })).status).toBe(404);
    expect((await api.adoptTake(account, randomUUID(), selection)).status).toBe(404);
    expect((await api.adoptTake("other-account", projectId, selection)).status).toBe(404);
    expect((await api.adoptTake(account, projectId, { ...selection, voiceId: meta.voiceId })).status).toBe(400);
    expect((await api.adoptTake(account, projectId, selection, voice(9))).status).toBe(400);
    for (let i = 0; i < 2; i++) {
      expect(await api.adoptTake(account, projectId, selection)).toMatchObject({
        status: 200, body: { id: take.id, adopted: true, voiceId: take.voiceId, durationMs: 10_000 },
      });
    }
    expect(saveSpy).not.toHaveBeenCalled();
    expect(await library.takes(account, projectId)).toMatchObject([{ adopted: false }, { adopted: true }]);
    expect((await library.readTake(account, projectId, (original.body as DubbingTakeRecord).id))?.wav.equals(voice(9))).toBe(true);
  });

  it("preserves uploaded origin, accepts 120 seconds of normalized PCM and rejects oversized or malformed audio", async () => {
    const api = director();
    const input = { ...meta, engine: "import" };
    expect(await api.adoptTake(account, projectId, input, voice(120))).toMatchObject({
      status: 201, body: { engine: "import", model: "import", voiceId: "imported", durationMs: 120_000 },
    });
    expect((await api.adoptTake(account, projectId, input, voice(121))).status).toBe(400);
    const bad = voice(9);
    bad.writeUInt32LE(16_000, 24);
    expect((await api.adoptTake(account, projectId, input, bad)).status).toBe(400);
    expect((await api.adoptTake(account, projectId, { ...meta, wavBase64: voice(1).toString("base64") }, voice(1))).status).toBe(400);
  });

  it("does not duplicate remote audio in the local library, and treats server selection as authoritative", async () => {
    const file = new DubbingLibrary(null);
    const sql = sqlStore();
    const archive = new DubbingArchive(file, sql);
    const old = await file.adopt(account, projectId, meta, voice(1));
    const remote = { ...old, id: randomUUID(), checksum: createHash("sha256").update(voice(9)).digest("hex") };
    vi.spyOn(sql, "adopt").mockResolvedValue(remote);
    vi.spyOn(sql, "takes").mockResolvedValue([remote]);
    await archive.adopt(account, projectId, meta, voice(9));
    expect(await file.takes(account, projectId)).toHaveLength(1);
    expect(await archive.takes(account, projectId)).toMatchObject([{ id: remote.id, adopted: true }, { id: old.id, adopted: false }]);
  });

  it("exports the selected audio only, keeping untrusted line text out of ZIP paths", async () => {
    const sql = sqlStore();
    const file = new DubbingLibrary(null);
    const selected = await file.adopt(account, projectId, { ...meta, lineId: "../../example" }, voice(9));
    const pending = await file.adopt(account, projectId, { ...meta, adopted: false }, voice(4));
    const takes = vi.spyOn(sql, "takes").mockResolvedValue([selected, pending]);
    const read = vi.spyOn(sql, "readTake").mockResolvedValue({ record: selected, wav: voice(9) });
    const bytes = await sql.exportZip(projectId, "episode");
    expect(takes).toHaveBeenCalledWith(projectId, "episode");
    expect(read).toHaveBeenCalledExactlyOnceWith(projectId, selected.id);
    const size = bytes.readUInt32LE(18);
    const start = 30 + bytes.readUInt16LE(26);
    expect(bytes.subarray(30, start).toString()).toBe("0001-" + selected.id + ".wav");
    expect(bytes.subarray(start, start + size).equals(voice(9))).toBe(true);
    expect(bytes.readUInt32LE(start + size)).toBe(0x02014b50);
    expect(bytes.readUInt16LE(bytes.length - 12)).toBe(1);
  });
});
