// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { filmFixtureMedia, filmFixtureOptions, filmFixtureRun, FILM_TEST_PROJECT, FILM_TEST_RUN } from "../components/film-production.test-fixtures";
import { checkedFilmOptions, checkedFilmRun, clearFilmPending, FilmProductionClient, readFilmPending, rememberFilmPending } from "./film-production-client";
import { StudioClient } from "./studio-client";

afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); });
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

describe("film transport and recovery", () => {
  it("rejects a receipt for another project or run, and keeps video generation disabled", () => {
    const run = filmFixtureRun();
    expect(() => checkedFilmRun(run, "another-project")).toThrow(/回执/);
    expect(() => checkedFilmRun(run, FILM_TEST_PROJECT, "another-run")).toThrow(/回执/);
    expect(() => checkedFilmOptions({ ...filmFixtureOptions(), videoGenerationEnabled: true })).toThrow(/配置/);
    expect(checkedFilmOptions(filmFixtureOptions()).videoGenerationEnabled).toBe(false);
  });
  it.each([undefined, null, "9:16", ["2:3"], [undefined], ["9:16", "9:16"]])("refuses unconfirmed aspect capabilities instead of assuming all ratios (%j)", supportedAspectRatios => {
    expect(() => checkedFilmOptions({ ...filmFixtureOptions(), supportedAspectRatios })).toThrow(/配置/);
  });
  it("keeps an empty aspect capability list empty instead of falling back to the default", () => {
    expect(checkedFilmOptions({ ...filmFixtureOptions(), supportedAspectRatios: [] }).supportedAspectRatios).toEqual([]);
    expect(checkedFilmOptions(filmFixtureOptions()).supportedAspectRatios).toEqual(["9:16"]);
  });
  it("preserves the exact identity and CAS body when an accepted start receipt is lost", async () => {
    const run = filmFixtureRun(), sent: RequestInit[] = [];
    const fetcher = vi.fn(async (_path: string, init?: RequestInit) => { sent.push(init!); if (sent.length === 1) throw new TypeError("connection lost"); return json({ run }); });
    const client = new FilmProductionClient(new StudioClient(fetcher));
    const pending = client.startRequest(FILM_TEST_PROJECT, run.input);
    rememberFilmPending(sessionStorage, pending);
    await expect(client.submit(pending)).rejects.toThrow("connection lost");
    const restored = readFilmPending(sessionStorage, FILM_TEST_PROJECT)!;
    await expect(client.submit(restored)).resolves.toMatchObject({ id: FILM_TEST_RUN });
    expect(sent[0]?.body).toBe(sent[1]?.body);
    expect(new Headers(sent[0]?.headers).get("Idempotency-Key")).toBe(new Headers(sent[1]?.headers).get("Idempotency-Key"));
    clearFilmPending(sessionStorage, restored);
    expect(readFilmPending(sessionStorage, FILM_TEST_PROJECT)).toBeNull();
  });
  it("keeps stage rework scoped to the source and sends the observed row version", async () => {
    const run = filmFixtureRun(), fetcher = vi.fn(async (_path: string, _init?: RequestInit) => json({ run }));
    const client = new FilmProductionClient(new StudioClient(fetcher));
    const pending = client.reworkRequest(run, { stage: "screenplay", instruction: "保留其他场次", scope: { episodeNos: [1], sceneIds: ["S01"], shotIds: [] } });
    await client.submit(pending);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ expectedVersion: 8, scope: { sceneIds: ["S01"] } });
  });
  it("uploads the File directly without a whole-file ArrayBuffer or client hash", async () => {
    const raw = vi.fn(async (_path: string, _init?: RequestInit) => json({ ok: true }));
    const client = new FilmProductionClient(new StudioClient(), raw);
    const file = new File([new Uint8Array(32)], "take.mp4", { type: "video/mp4" });
    const read = vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("must not buffer"));
    await client.putVideoObject(FILM_TEST_PROJECT, FILM_TEST_RUN, "upload-1", file);
    expect(raw.mock.calls[0]?.[1]?.body).toBe(file);
    expect(read).not.toHaveBeenCalled();
  });
  it("preserves the server upload expiry code so the caller can retire that confirmed session", async () => {
    const raw = vi.fn(async () => new Response(JSON.stringify({ error: { code: "FILM_UPLOAD_EXPIRED", message: "上传会话已过期。" } }), { status: 410, headers: { "content-type": "application/json" } }));
    const client = new FilmProductionClient(new StudioClient(), raw);
    await expect(client.putVideoObject(FILM_TEST_PROJECT, FILM_TEST_RUN, "expired", new File(["x"], "take.mp4", { type: "video/mp4" })))
      .rejects.toMatchObject({ status: 410, code: "FILM_UPLOAD_EXPIRED", detail: "上传会话已过期。" });
  });
  it("adopts a new candidate against the existing current pointer, including a first adoption", () => {
    const run = filmFixtureRun(), client = new FilmProductionClient();
    const original = run.artifacts.find((item) => item.stage === "screenplay")!;
    const candidate = { ...original, id: "candidate", current: false, revisionNo: original.revisionNo + 1 };
    run.artifacts.push(candidate);
    expect(client.acceptRequest(run, candidate).body).toMatchObject({ expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash });
    original.current = false;
    expect(client.acceptRequest(run, candidate).body).toMatchObject({ expectedCurrentArtifactId: null });
  });
  it("validates media shape before passing it to the page", async () => {
    const media = filmFixtureMedia();
    const client = new FilmProductionClient(new StudioClient(async () => json(media)));
    expect((await client.media(FILM_TEST_PROJECT, FILM_TEST_RUN)).shots).toHaveLength(3);
    const bad = new FilmProductionClient(new StudioClient(async () => json({ ...media, uploads: undefined })));
    await expect(bad.media(FILM_TEST_PROJECT, FILM_TEST_RUN)).rejects.toThrow(/媒体状态/);
  });
});
