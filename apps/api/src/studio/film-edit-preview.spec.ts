import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FILM_EDIT_IMPORT_MAX_BYTES, filmProductionStartSchema, type FilmArtifact, type FilmEditPreview, type FilmShot } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { filmAdoptArtifact, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import { filmObjectKey, filmSha256, filmValidateVideo } from "@ai-drama/providers";
import { AuthModule } from "../auth/auth.module";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import type { ApiEnv } from "../config/env";
import { registerApiBodyParsers } from "../http/body-parsers";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { FILM_MEDIA_SERVICE, FilmMediaController } from "./film-media.controller";
import { FilmMediaService, type FilmMediaServiceDependencies } from "./film-media.service";

const execute = promisify(execFile);
let workDir: string, clip: Buffer, wav: Buffer;
beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "film-edit-test-"));
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=90x160:rate=25:duration=2",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(workDir, "in.mp4")]);
  await execute("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.4",
    "-c:a", "pcm_s16le", join(workDir, "voice.wav")]);
  clip = await readFile(join(workDir, "in.mp4"));
  wav = await readFile(join(workDir, "voice.wav"));
}, 30_000);
afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

function fixture() {
  const workspaceId = randomUUID(), projectId = randomUUID();
  const input = filmProductionStartSchema.parse({ idea: "回家", policy: { autoVideo: true, maximumAmount: "1", autoConfigVersion: "offline" } });
  const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input });
  // Compress the offline fixture to two seconds, retaining real MP4/WAV sources and the production artifact graph.
  run.input.settings.episodeSeconds = 2;
  const runId = run.id, scope = { workspaceId, projectId, runId }, objects = new Map<string, Buffer>();
  const media = (bytes: Buffer, ext: "mp4" | "wav") => {
    const checksumSha256 = filmSha256(bytes), objectKey = filmObjectKey(scope, randomUUID(), checksumSha256, ext);
    objects.set(objectKey, bytes);
    return { objectKey, checksumSha256, byteSize: bytes.length, durationMs: ext === "wav" ? 400 : 2000,
      mimeType: ext === "wav" ? "audio/wav" : "video/mp4" };
  };
  const adopt = (kind: string, key: string, content: Record<string, unknown>, sources: FilmArtifact[] = []) => {
    const a = filmMakeArtifact(run, kind === "shot" ? "cinedance" : "postprocess", {
      content, key, kind, scope: { episodeNos: [1], sceneIds: ["a"], shotIds: ["s1"] },
      validation: { status: "passed", checks: [{ code: "FIXTURE", passed: true, message: "已验证" }] },
      dependencies: sources.map(source => ({ artifactId: source.id, contentHash: source.contentHash })),
    }, run.createdAt);
    run.artifacts.push(a);
    filmAdoptArtifact(run, a.id, null, "policy_accepted");
    return a;
  };
  const line = { lineId: "l1", characterId: "c1", text: "回家吧。" };
  const shot: FilmShot = { shotId: "s1", episodeNo: 1, sceneId: "a", shotNo: 1, title: "归来", action: "走进家门", camera: "近景",
    durationMs: 2000, imagePrompt: "夜景", purpose: "结尾", environment: "雨夜", characterIds: ["c1"], dialogue: [line] };
  const plan = adopt("shot", "shot:s1", shot);
  const speech = adopt("speech", "speech:l1", { ...line, shotId: "s1", durationMs: 400, object: media(wav, "wav") }, [plan]);
  const video = adopt("generated_video", "generated_video:s1", { object: media(clip, "mp4"),
    shots: [{ shotId: "s1", shotRevisionId: plan.id, startMs: 0, endMs: 2000 }] }, [plan]);
  const delivery = adopt("delivery", "delivery:1", { episodeNo: 1, quality: { status: "PASS" }, object: media(clip, "mp4") }, [plan, video, speech]);
  run.state = "PREVIEW_READY";
  run.currentStage = null;
  const edit: FilmEditPreview = { runVersion: run.rowVersion, deliveryId: delivery.id, episodeNo: 1, aspectRatio: "1:1", shots: [
    { shotId: "s1", voiceGain: 100, musicGain: 32, sfxGain: 100, music: "night", sfx: "steps", ducking: true, subtitle: "none",
      transition: "fade", pushIn: true, voiceDelayMs: 120, musicDelayMs: 0, sfxDelayMs: 160, subtitleOffsetMs: 0, sfxEndMs: 700 },
  ] };
  const get = vi.fn(async (key: string) => [objects.get(key)!]), write = vi.fn();
  const authorize = vi.fn<NonNullable<FilmMediaServiceDependencies["checkPortraitUsage"]>>(async () => undefined);
  const load = vi.fn(async () => ({ run: structuredClone(run) }));
  const deps = { workspaceId, core: { get: load }, store: {}, workDir, mediaWorkerRoot: resolve("../../services/media-worker/src"),
    objects: { get, put: write, putFile: write }, checkPortraitUsage: authorize, authorizeEditPreview: async () => undefined,
  } as unknown as FilmMediaServiceDependencies;
  const service = new FilmMediaService(deps);
  const preview = (body: unknown = edit, signal = new AbortController().signal) =>
    service.edits.preview(projectId, runId, body, "application/json", signal);
  return { service, projectId, runId, run, edit, preview, speech, delivery, get, write, authorize, load, deps };
}

describe("film edit preview", () => {
  it("renders only the adopted sources through the authenticated route and revalidates without rendering", async () => {
    const f = fixture(), original = structuredClone(f.run);
    const origin = "https://studio.example.test", password = "offline-film-edit-test!";
    const auth = new SiteAuth({ username: "editor", publicOrigin: origin, passwordHash: await hashPassword(password,
      { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 }) });
    const login = await auth.login({ origin, "content-type": "application/json" }, { username: "editor", password });
    if (login.totpRequired) throw new Error("Unexpected login challenge in test fixture");
    const module = await Test.createTestingModule({
      imports: [AuthModule.register({ NODE_ENV: "test" } as ApiEnv, { kind: "enabled", auth })],
      controllers: [FilmMediaController], providers: [{ provide: FILM_MEDIA_SERVICE, useValue: f.service }],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    registerApiBodyParsers(app); app.setGlobalPrefix("api/v1"); app.useGlobalFilters(new SafeExceptionFilter());
    await app.listen(0, "127.0.0.1");
    try {
      const target = (await app.getUrl()) + `/api/v1/projects/${f.projectId}/film-runs/${f.runId}/edit-preview`;
      const headers = { origin, cookie: login.cookies.map(c => c.split(";", 1)[0]).join("; "), "x-csrf-token": login.session.csrfToken };
      const send = (body: string, query = "", contentType = "application/octet-stream", csrf = headers["x-csrf-token"]) =>
        fetch(target + query, { method: "POST", headers: { ...headers, "content-type": contentType, "x-csrf-token": csrf }, body });
      const body = JSON.stringify({ ...f.edit, shots: [{ ...f.edit.shots[0], sfx: "import" }],
        audio: { rightsConfirmed: true, sfx: Buffer.alloc(320000).toString("base64") } });
      expect((await send(body, "", "application/octet-stream", "")).status).toBe(403);
      expect((await send("x".repeat(FILM_EDIT_IMPORT_MAX_BYTES + 1))).status).toBe(413);
      expect((await send(JSON.stringify(f.edit), "?validate=1", "application/json")).status).toBe(204);
      expect(f.get).not.toHaveBeenCalled();
      const response = await send(body);
      if (!response.ok) throw new Error(await response.text());
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-type")).toBe("video/mp4");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(filmSha256(bytes)).toBe(response.headers.get("x-edit-sha256"));
      expect(bytes.length).toBe(Number(response.headers.get("content-length")));
      const output = join(workDir, "out.mp4");
      await writeFile(output, bytes);
      const probe = await filmValidateVideo(output, { workDir }, { contentType: "video/mp4", durationMs: 2000, aspectRatio: "1:1" });
      expect(probe).toMatchObject({ width: 960, height: 960, hasAudio: true, decoded: true });
      expect(f.authorize.mock.calls.map(args => args[2])).toEqual(["video", "commercial", "video", "commercial", "video", "commercial"]);
      f.authorize.mockRejectedValueOnce(new PersistenceError("CASTING_NOT_AUTHORIZED", "已到期"));
      expect((await send(body, "?validate=1")).status).toBe(403);
      expect(f.get).toHaveBeenCalledTimes(2);
      expect(f.write).not.toHaveBeenCalled();
      expect(f.run).toEqual(original);
      await vi.waitFor(async () => expect((await readdir(workDir)).filter(file => file.startsWith("film-edit-"))).toEqual([]));
    } finally { await app.close(); }
  }, 90_000);
  it("rejects controls, stale or foreign sources, disabled rendering and unapproved speech before download", async () => {
    const f = fixture();
    for (const patch of [{ runVersion: 2 }, { deliveryId: randomUUID() }, { episodeNo: 2 }, { shots: [{ ...f.edit.shots[0], shotId: "other" }] }])
      await expect(f.preview({ ...f.edit, ...patch })).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    await expect(f.preview({ ...f.edit, file: "/etc/passwd" })).rejects.toMatchObject({ code: "FILM_EDIT_INVALID" });
    await expect(f.preview({ ...f.edit, shots: [{ ...f.edit.shots[0], voiceDelayMs: 2000 }] }))
      .rejects.toMatchObject({ code: "FILM_EDIT_TIMING_INVALID" });
    f.run.state = "PAUSED";
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    f.run.state = "PREVIEW_READY";
    f.speech.stale = true;
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    f.speech.stale = false;
    const adoption = f.speech.adoption;
    f.speech.adoption = null;
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    f.speech.adoption = adoption;
    f.delivery.dependencies.pop();
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    f.deps.authorizeEditPreview = undefined;
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_DISABLED" });
    expect(f.get).not.toHaveBeenCalled();
  });
  it("rejects concurrent previews, releases on abort and withholds output when the source changes during rendering", async () => {
    const f = fixture();
    const controller = new AbortController(), first = f.preview(f.edit, controller.signal);
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_EDIT_BUSY" });
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: "FILM_EDIT_TIMEOUT" });
    f.get.mockResolvedValueOnce([Buffer.alloc(wav.length)]);
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_COMPOSE_FAILED" });
    f.load.mockResolvedValueOnce({ run: f.run }).mockResolvedValueOnce({ run: { ...f.run, rowVersion: 2 } });
    await expect(f.preview()).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    expect(f.write).not.toHaveBeenCalled();
    expect((await readdir(workDir)).filter(file => file.startsWith("film-edit-"))).toEqual([]);
  }, 90_000);
});
