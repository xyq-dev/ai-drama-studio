import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { filmProductionStartSchema, type FilmArtifact, type FilmShot } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { filmAdoptArtifact, filmLockConfiguration, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import { DefaultFilmProductionExecutor, filmObjectKey, type FilmMediaPort } from "@ai-drama/providers";
import { FilmProductionService } from "./film-production.service";

const valid = { status: "passed" as const, checks: [{ code: "OK", passed: true, message: "已验证" }] };
const ref = (a: FilmArtifact) => ({ artifactId: a.id, contentHash: a.contentHash });
async function fixture(options: { missingVideo?: boolean; paused?: boolean; unsettled?: boolean; stale?: boolean;
  dependentVideo?: boolean; longTake?: boolean; pendingReview?: boolean } = {}) {
  const workspaceId = randomUUID(), projectId = randomUUID(), store = new InMemoryFilmProductionStore();
  const autoVideo = { maximumAmount: "10", maxCalls: 100, currency: "CNY" as const, configVersion: "offline" };
  const input = filmProductionStartSchema.parse({ idea: "归途", policy: { autoVideo: true, maximumAmount: "10", autoConfigVersion: "offline" } });
  const run = newFilmRun({ workspaceId, projectId, actorId: "server-owner", ownerAccountId: null, input });
  const now = run.createdAt;
  const scope = { episodeNos: [1], sceneIds: ["home"], shotIds: ["s1"] };
  const shot: FilmShot = { shotId: "s1", sceneId: "home", episodeNo: 1, shotNo: 1, title: "告别", purpose: "结尾",
    imagePrompt: "门口", action: "挥手", camera: "近景", environment: "夜", durationMs: 3000, characterIds: ["dad"],
    dialogue: [{ lineId: "one", characterId: "dad", text: "晚安！" }, { lineId: "two", characterId: "dad", text: "回家吧。" }] };
  const adopt = (key: string, kind: string, content: Record<string, unknown>, deps: FilmArtifact[], replaces?: FilmArtifact) => {
    const artifact = filmMakeArtifact(run, kind === "shot" ? "cinedance" : "postprocess",
      { key, kind, scope, content, dependencies: deps.map(ref), validation: valid }, now);
    run.artifacts.push(artifact);
    filmAdoptArtifact(run, artifact.id, replaces?.id ?? null, replaces ? "human_approved" : "policy_accepted");
    return artifact;
  };
  const config = filmMakeArtifact(run, "synopsis", { key: "configuration", kind: "configuration", content: { media: {}, models: {}, skillVersion: run.skillVersion, videoMode: "automatic" }, validation: valid }, now);
  run.artifacts.push(config);
  filmLockConfiguration(run, config.id, now);
  const plan = adopt("shot:s1", "shot", shot, [config]);
  const media = (seed: string, format: "wav" | "mp4") => {
    const checksumSha256 = seed.repeat(64);
    return { objectKey: filmObjectKey({ workspaceId, projectId, runId: run.id }, randomUUID(), checksumSha256, format),
      checksumSha256, durationMs: 800, byteSize: 500, mimeType: format === "wav" ? "audio/wav" : "video/mp4" };
  };
  const take = (index: number, seed: string, old?: FilmArtifact) => {
    const line = shot.dialogue[index]!;
    const durationMs = seed === "a" && options.longTake ? 2500 : 800;
    return adopt("speech:" + line.lineId, "speech", { ...line, shotId: "s1", durationMs, recordingId: randomUUID(),
      object: { ...media(seed, "wav"), durationMs } }, [config, plan], old);
  };
  const old = take(0, "a"), sibling = take(1, "b");
  run.generation++;
  const active = take(0, "c", old);
  const video = options.missingVideo ? null : adopt("generated_video:s1", "generated_video",
    { shotId: "s1", object: media("d", "mp4") }, options.dependentVideo ? [plan, active] : [plan]);
  const preview = video ? adopt("delivery:1", "delivery", { episodeNo: 1, object: media("e", "mp4") }, [video, active, sibling]) : null;
  if (options.stale) old.stale = true;
  if (options.pendingReview) {
    old.adoption = null; old.acceptance = "validated";
    const call = filmNewCall(run, "postprocess", { operationKey: old.key, kind: "tts", maximumAmount: "1", currency: "CNY" }, now);
    call.state = "answered"; call.artifactIds = [old.id]; run.calls.push(call);
  }
  if (options.unsettled) {
    const call = filmNewCall(run, "postprocess", { operationKey: "speech:two", kind: "tts", maximumAmount: "1", currency: "CNY" }, now);
    call.state = "unknown";
    run.calls.push(call);
  }
  run.state = options.paused ? "PAUSED" : video ? "PREVIEW_READY" : "NEEDS_ATTENTION";
  run.currentStage = run.state === "PREVIEW_READY" ? null : "postprocess";
  await store.create(run, randomUUID());
  const unused = vi.fn(async (): Promise<never> => { throw new Error("unexpected provider call"); });
  const compose = vi.fn<FilmMediaPort["compose"]>(async (request, episodeNo) => ({ outcome: "answered", completeStage: false,
    artifacts: [{ key: "delivery:" + episodeNo, kind: "delivery", content: { episodeNo, object: media("f", "mp4") }, validation: valid,
      scope, dependencies: request.operation.dependencies }] }));
  const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send: unused }, {
    ready: unused, freeze: unused, image: unused, readImage: unused, quote: unused, video: unused, speech: unused, poll: unused, compose,
  }, true);
  const schedule = vi.fn<(task: () => Promise<void>) => void>();
  const service = new FilmProductionService({ workspaceId, store, executor, enabled: true, autoVideo, schedule });
  const accept = (patch = {}) => service.acceptArtifact(projectId, run.id, old.id, { expectedVersion: run.rowVersion,
    expectedCurrentArtifactId: active.id, contentHash: old.contentHash, ...patch });
  const latest = async () => (await service.get(projectId, run.id)).run;
  return { service, run, old, active, sibling, plan, video, preview, accept, latest, compose, unused, schedule };
}

describe("Film automatic speech history", () => {
  it("keeps both original approvals, restores the recording and recomposes only the affected delivery with no supplier calls", async () => {
    const f = await fixture();
    const { run } = await f.accept();
    expect(run).toMatchObject({ state: "POSTPROCESSING", currentStage: "postprocess", generation: f.run.generation + 1, rework: null });
    expect(run.artifacts.find(a => a.id === f.old.id)).toEqual(f.old);
    expect(run.artifacts.find(a => a.id === f.active.id)).toEqual({ ...f.active, current: false });
    expect(run.artifacts.find(a => a.id === f.preview!.id)).toMatchObject({ stale: true, current: false });
    for (const kept of [f.plan, f.video!, f.sibling]) expect(run.artifacts.find(a => a.id === kept.id)).toEqual(kept);
    const copy = run.artifacts.find(a => a.current && a.key === f.old.key)!;
    expect(copy).toMatchObject({ content: f.old.content, contentHash: f.old.contentHash, revisionNo: 3, acceptance: "human_approved" });
    expect(copy.id).not.toBe(f.old.id);
    expect(f.schedule).toHaveBeenCalledTimes(1);
    await f.schedule.mock.calls[0]![0]();
    const done = await f.latest();
    expect(done).toMatchObject({ state: "PREVIEW_READY", currentStage: null, callsUsed: f.run.callsUsed });
    expect(done.calls.map(c => c.kind)).toEqual(["compose", "local"]);
    expect(done.artifacts.find(a => a.kind === "delivery" && a.current)?.dependencies).toContainEqual(ref(copy));
    expect(f.compose).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1);
    expect(f.unused).not.toHaveBeenCalled();
  });

  it.each([{ paused: true }, { missingVideo: true }])("does not automatically start new work when %j", async options => {
    const f = await fixture(options);
    expect((await f.accept()).run).toMatchObject({ state: "PAUSED", currentStage: "postprocess" });
    expect(f.schedule).not.toHaveBeenCalled();
  });

  it("adopts a validated late recording directly when its synthesis receipt exists", async () => {
    const f = await fixture({ pendingReview: true });
    const { run } = await f.accept();
    expect(run.artifacts).toHaveLength(f.run.artifacts.length);
    expect(run.artifacts.find(a => a.id === f.old.id)).toMatchObject({ current: true, acceptance: "human_approved" });
    expect(f.schedule).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ stale: true }, "FILM_ARTIFACT_CHANGED"], [{ unsettled: true }, "FILM_REQUEST_UNSETTLED"],
    [{ dependentVideo: true }, "FILM_SOURCE_CHANGED"], [{ longTake: true }, "FILM_DIALOGUE_TOO_LONG"],
  ] as const)("rolls back adoption if a recording is stale, an operation is unsettled or a video would need regeneration %j", async (options, code) => {
    const f = await fixture(options);
    await expect(f.accept()).rejects.toMatchObject({ code });
    expect(await f.latest()).toEqual(f.run);
    expect(f.schedule).not.toHaveBeenCalled();
  });

  it("requires the current recording, expected row version and immutable content hash", async () => {
    const f = await fixture();
    await expect(f.accept({ expectedCurrentArtifactId: null })).rejects.toMatchObject({ code: "FILM_ADOPTION_CONFLICT" });
    await expect(f.accept({ expectedVersion: 2 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(f.accept({ contentHash: "1".repeat(64) })).rejects.toMatchObject({ code: "FILM_ARTIFACT_CHANGED" });
    expect(await f.latest()).toEqual(f.run);
    expect(f.schedule).not.toHaveBeenCalled();
  });

  it("locks generated media against generic editing and manual video replacement in automatic mode", async () => {
    const f = await fixture(), { service, run } = f;
    for (const artifact of [f.video!, f.old, f.preview!]) {
      await expect(service.reviseArtifact(run.projectId, run.id, artifact.id, { expectedVersion: run.rowVersion, content: {} }))
        .rejects.toMatchObject({ code: "FILM_INTERNAL_ARTIFACT" });
    }
    for (const kind of ["generated_video", "external_video", "speech", "delivery"]) {
      await expect(service.appendExternalArtifacts(run.projectId, run.id, { expectedVersion: run.rowVersion, expectedGeneration: run.generation,
        artifacts: [{ key: kind + ":s1", kind, content: { shotId: "s1" }, validation: valid }] }))
        .rejects.toMatchObject({ code: "FILM_VIDEO_REPLACEMENT_LOCKED" });
    }
    expect(await f.latest()).toEqual(run);
  });
});
