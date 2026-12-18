import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FILM_SUPPORTED_ASPECT_RATIOS, FilmNotSentError, filmProductionStartSchema, type FilmArtifact, type FilmArtifactDraft, type FilmExecutionRequest, type FilmExecutionResult, type FilmProductionExecutor, type FilmShot } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore, runWithStoreCreatorAccess } from "@ai-drama/database";
import { filmAdoptArtifact, filmLockConfiguration, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import { DefaultFilmProductionExecutor, type FilmMediaPort } from "@ai-drama/providers";
import { FilmProductionService } from "./film-production.service";

const now = new Date("2026-12-07T00:00:00.000Z");
const valid = { status: "passed" as const, checks: [{ code: "SOURCE", passed: true, message: "来源检查通过" }] };
const result = (request: FilmExecutionRequest): FilmExecutionResult => {
  const kind = request.stage === "cinedance" ? "shot_plan" : request.stage;
  return { outcome: "answered", completeStage: true,
    artifacts: [{ key: ["screenplay", "acting", "shot_plan"].includes(kind) ? `${kind}:1` : kind, kind,
      scope: { episodeNos: [1], sceneIds: [], shotIds: [] }, content: { body: request.stage }, validation: valid,
      dependencies: request.artifacts.map((a) => ({ artifactId: a.id, contentHash: a.contentHash })) }] };
};
function setup(execute: (r: FilmExecutionRequest) => Promise<FilmExecutionResult> = async (r) => result(r), options: { maxCallsPerDay?: number; maxActiveRuns?: number } = {}) {
  const workspaceId = randomUUID(), projectId = randomUUID(); const store = new InMemoryFilmProductionStore(() => now.toISOString());
  const executor: FilmProductionExecutor = { ready: async () => ({ ready: true, blockers: [] }),
    plan: async (r) => ({ operationKey: `${r.stage}:generate`, kind: "text" }), execute: vi.fn(execute) };
  const deps = { workspaceId, store, executor, enabled: true, authorizeStart: vi.fn(async () => undefined), clock: () => now, schedule: () => undefined, limits: options };
  const service = new FilmProductionService(deps);
  const start = (extra: Record<string, unknown> = {}, target = projectId) => service.start(target, { idea: "雨夜便利店", policy: { allowUnpricedCalls: true }, ...extra }, { actorId: "creator", traceId: "test", idempotencyKey: randomUUID() });
  return { workspaceId, projectId, store, executor, service, deps, start };
}
async function pendingManualVideos(autoPostprocess = true, audioPolicy: "replace-dialogue" | "preserve-original" = "replace-dialogue") {
  const h = setup(), { run } = await h.start({ policy: { allowUnpricedCalls: true, autoAccept: false, autoPostprocess, audioPolicy } });
  // Earlier creative stages were manually approved; exercise the actual upload/adoption paths from this waiting snapshot.
  const waiting = await h.store.change({ workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id }, null, r => {
    r.state = "WAITING_EXTERNAL_VIDEO"; r.currentStage = null;
    for (const stage of r.stages) if (stage.state !== "skipped") stage.state = "complete";
    for (const [index, unitIds] of [["unit1", "unit2"], ["unit3"]].entries()) {
      const pack = filmMakeArtifact(r, "cinedance", { key: `video_package:scene${index}`, kind: "video_package",
        content: { units: unitIds.map(unitId => ({ unitId })) }, validation: valid }, now.toISOString());
      r.artifacts.push(pack); filmAdoptArtifact(r, pack.id, null, "human_approved");
    }
  });
  const uploaded = await h.service.appendExternalArtifacts(h.projectId, run.id, {
    expectedVersion: waiting.rowVersion, expectedGeneration: waiting.generation,
    artifacts: waiting.artifacts.filter(a => a.kind === "video_package").flatMap(pack =>
      (pack.content.units as { unitId: string }[]).map(({ unitId }) => ({ key: `external_video:${unitId}`, kind: "external_video",
        content: { unitId }, validation: valid, dependencies: [{ artifactId: pack.id, contentHash: pack.contentHash }] }))),
  });
  const accept = (current: typeof uploaded, candidate: FilmArtifact) => h.service.acceptArtifact(h.projectId, run.id, candidate.id, {
    expectedVersion: current.rowVersion, expectedCurrentArtifactId: current.artifacts.find(a => a.key === candidate.key && a.current)?.id ?? null,
    contentHash: candidate.contentHash,
  });
  return { ...h, uploaded, accept, candidates: uploaded.artifacts.filter(a => a.kind === "external_video"), scheduled: vi.spyOn(h.deps, "schedule") };
}
async function currentExternalVideo(unitIds = ["unit1"]) {
  const h = setup(), { run } = await h.start(), scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
  const waiting = await h.store.change(scope, null, r => {
    r.state = "WAITING_EXTERNAL_VIDEO"; r.currentStage = null;
    const pack = filmMakeArtifact(r, "cinedance", { key: "video_package:scene1", kind: "video_package", content: { units: unitIds.map(unitId => ({ unitId })) }, validation: valid }, now.toISOString());
    r.artifacts.push(pack); filmAdoptArtifact(r, pack.id, null, "policy_accepted");
    const video = filmMakeArtifact(r, "cinedance", { key: "external_video:unit1", kind: "external_video", content: { unitId: "unit1", uploadId: "original" },
      dependencies: [{ artifactId: pack.id, contentHash: pack.contentHash }], validation: valid }, now.toISOString());
    r.artifacts.push(video); filmAdoptArtifact(r, video.id, null, "policy_accepted");
  });
  return { ...h, scope, waiting, video: waiting.artifacts.find(a => a.kind === "external_video")!, scheduled: vi.spyOn(h.deps, "schedule") };
}
async function protectedCreativeSource(kind: "frame" | "video_prompt") {
  const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
  const scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
  const current = await h.store.change(scope, null, r => {
    const plan = r.artifacts.find(a => a.kind === "shot_plan" && a.current)!;
    const add = (key: string, artifactKind: string, dependencies: FilmArtifact[]) => {
      const artifact = filmMakeArtifact(r, "cinedance", { key, kind: artifactKind, content: { shotId: "shot1", fixture: "original" },
        scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] },
        dependencies: dependencies.map(a => ({ artifactId: a.id, contentHash: a.contentHash })), validation: valid }, now.toISOString());
      r.artifacts.push(artifact); filmAdoptArtifact(r, artifact.id, null, "human_approved"); return artifact;
    };
    const frame = add("frame:shot1", "frame", [plan]), prompt = add("video_prompt:shot1", "video_prompt", [frame]);
    add("video_package:scene1", "video_package", [prompt]);
  });
  const old = current.artifacts.find(a => a.key === `${kind}:shot1` && a.current)!;
  const draft: FilmArtifactDraft = { key: old.key, kind, content: { ...old.content, fixture: "manual replacement" }, scope: old.scope, dependencies: old.dependencies, validation: valid };
  return { ...h, scope, current, old, draft, scheduled: vi.spyOn(h.deps, "schedule") };
}
describe("durable film orchestration", () => {
  it.each(["frame", "video_prompt"] as const)("saves and deduplicates a replacement %s candidate without weakening human approval or adoption CAS", async kind => {
    const h = await protectedCreativeSource(kind), calls = vi.mocked(h.executor.execute).mock.calls.length;
    const saved = await h.service.appendExternalArtifacts(h.projectId, h.current.id, { expectedVersion: h.current.rowVersion,
      expectedGeneration: h.current.generation, artifacts: [h.draft] });
    const candidate = saved.artifacts.at(-1)!;
    expect(saved).toMatchObject({ state: h.current.state, currentStage: h.current.currentStage, blockers: h.current.blockers, generation: h.current.generation });
    expect(saved.artifacts.slice(0, -1)).toEqual(h.current.artifacts);
    expect(candidate).toMatchObject({ current: false, stale: false, adoption: null, acceptance: "validated", source: "external", validation: { status: "passed" } });
    const repeated = await h.service.appendExternalArtifacts(h.projectId, saved.id, { expectedVersion: saved.rowVersion, expectedGeneration: saved.generation, artifacts: [h.draft] });
    expect(repeated.artifacts).toEqual(saved.artifacts); expect(h.scheduled).not.toHaveBeenCalled();
    await expect(h.service.acceptArtifact(h.projectId, saved.id, candidate.id, { expectedVersion: saved.rowVersion,
      expectedCurrentArtifactId: h.old.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect((await h.service.get(h.projectId, saved.id)).run).toEqual(repeated);
    const adopted = (await h.service.acceptArtifact(h.projectId, saved.id, candidate.id, { expectedVersion: repeated.rowVersion,
      expectedCurrentArtifactId: h.old.id, contentHash: candidate.contentHash })).run;
    expect(adopted).toMatchObject({ state: "NEEDS_ATTENTION", currentStage: "cinedance", generation: saved.generation + 1 });
    expect(adopted.artifacts.find(a => a.id === candidate.id)).toMatchObject({ current: true, acceptance: "human_approved", adoption: { mode: "human" } });
    expect(adopted.artifacts.find(a => a.id === h.old.id)?.current).toBe(false);
    expect(adopted.artifacts.find(a => a.kind === "video_package")).toMatchObject({ current: false, stale: true });
    expect(h.scheduled).not.toHaveBeenCalled(); expect(h.executor.execute).toHaveBeenCalledTimes(calls);
  });
  it.each(["frame", "video_prompt"] as const)("keeps an unadopted protected %s edit during an unsettled call but still refuses adoption", async kind => {
    const h = await protectedCreativeSource(kind);
    const before = await h.store.change(h.scope, h.current.rowVersion, r => {
      r.calls.push({ ...r.calls.at(-1)!, id: randomUUID(), clientRequestKey: randomUUID(), state: "unknown", artifactIds: [], finishedAt: null });
      r.state = "NEEDS_ATTENTION"; r.blockers = [{ code: "FILM_REQUEST_UNKNOWN", message: "Await original receipt" }];
    });
    const saved = await h.service.appendExternalArtifacts(h.projectId, before.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation, artifacts: [h.draft] });
    expect(saved.artifacts.slice(0, -1)).toEqual(before.artifacts); expect(saved.calls).toEqual(before.calls); expect(saved.blockers).toEqual(before.blockers);
    const candidate = saved.artifacts.at(-1)!; expect(candidate).toMatchObject({ current: false, stale: false, adoption: null });
    await expect(h.service.acceptArtifact(h.projectId, before.id, candidate.id, { expectedVersion: saved.rowVersion,
      expectedCurrentArtifactId: h.old.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "FILM_REQUEST_UNSETTLED" });
    expect((await h.service.get(h.projectId, before.id)).run).toEqual(saved); expect(h.scheduled).not.toHaveBeenCalled();
  });
  it.each(["old-generation", "wrong-artifact", "not-current", "incomplete", "disabled", "canceled"] as const)("does not schedule a publication callback with %s identity or readiness conditions", async mode => {
    const h = await currentExternalVideo(mode === "incomplete" ? ["unit1", "unit2"] : ["unit1"]);
    let before = mode === "canceled" ? (await h.service.cancel(h.projectId, h.waiting.id, { expectedVersion: h.waiting.rowVersion })).run : h.waiting;
    let videoArtifactId = mode === "wrong-artifact" ? before.artifacts.find(a => a.kind === "video_package")!.id : h.video.id;
    if (mode === "not-current") {
      before = await h.store.change(h.scope, before.rowVersion, r => {
        const candidate = filmMakeArtifact(r, "cinedance", { key: h.video.key, kind: "external_video", content: { ...h.video.content, uploadId: "candidate" },
          dependencies: h.video.dependencies, validation: valid }, now.toISOString());
        r.artifacts.push(candidate); videoArtifactId = candidate.id;
      });
    }
    if (mode === "disabled") h.deps.enabled = false;
    const after = await h.service.reconcilePublishedVideo(h.projectId, before.id, { expectedGeneration: mode === "old-generation" ? before.generation - 1 : before.generation,
      videoArtifactId });
    expect(after).toMatchObject({ state: mode === "disabled" ? "PAUSED" : before.state, currentStage: mode === "disabled" ? "postprocess" : before.currentStage,
      generation: before.generation, calls: before.calls, artifacts: before.artifacts });
    if (mode === "disabled") expect(after.blockers[0]?.code).toBe("FILM_DISABLED");
    expect(h.scheduled).not.toHaveBeenCalled(); expect(h.executor.execute).not.toHaveBeenCalled();
    await expect(h.service.notifyUploads(h.projectId, after.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });
  it("advertises the current new-production aspect ratios without narrowing historical settings", async () => {
    const h = setup();
    expect((await h.service.options()).supportedAspectRatios).toEqual(FILM_SUPPORTED_ASPECT_RATIOS);
    expect(FILM_SUPPORTED_ASPECT_RATIOS).toEqual(["9:16"]);
    for (const aspectRatio of ["9:16", "16:9", "1:1"]) expect(filmProductionStartSchema.parse({ idea: "历史设置", settings: { aspectRatio } }).settings.aspectRatio).toBe(aspectRatio);
  });
  it.each(["16:9", "1:1"] as const)("refuses a new %s run before creation, model freezing or any provider send", async aspectRatio => {
    const h = setup(), freeze = vi.fn(async () => ({})), unused = vi.fn(async () => { throw new Error("Unsupported new aspect ratios must not reach a supplier"); });
    h.deps.executor = new DefaultFilmProductionExecutor({ ready: async () => ({ ready: true, blockers: [] }), freeze, send: unused },
      { ready: async () => ({ ready: true, blockers: [] }), freeze, quote: unused, image: unused, speech: unused, compose: unused, poll: unused, readImage: unused });
    const create = vi.spyOn(h.store, "create"), schedule = vi.spyOn(h.deps, "schedule");
    await expect(h.start({ settings: { aspectRatio } })).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("9:16") });
    expect(h.store.runs.size).toBe(0); expect(create).not.toHaveBeenCalled(); expect(schedule).not.toHaveBeenCalled();
    expect(freeze).not.toHaveBeenCalled(); expect(unused).not.toHaveBeenCalled(); expect(h.deps.authorizeStart).not.toHaveBeenCalled();
  });
  it.each(["16:9", "1:1"] as const)("replays an exact existing %s run without rewriting it or enforcing the new-run ratio gate", async aspectRatio => {
    const h = setup(), body = { idea: "历史比例任务", settings: { aspectRatio } }, context = { actorId: "creator", traceId: "legacy-aspect", idempotencyKey: randomUUID() };
    const legacy = newFilmRun({ workspaceId: h.workspaceId, projectId: h.projectId, actorId: context.actorId, ownerAccountId: null,
      input: filmProductionStartSchema.parse(body), now: now.toISOString() }); legacy.state = "PAUSED";
    const before = (await h.store.create(legacy, context.idempotencyKey)).run, create = vi.spyOn(h.store, "create"); h.deps.enabled = false;
    expect(await h.service.start(h.projectId, body, context)).toEqual({ created: false, run: before });
    expect((await h.service.get(h.projectId, legacy.id)).run).toEqual(before); expect(create).not.toHaveBeenCalled();
    expect(h.deps.authorizeStart).not.toHaveBeenCalled(); expect(h.executor.execute).not.toHaveBeenCalled();
    await expect(h.service.start(h.projectId, { ...body, settings: { aspectRatio: "9:16" } }, context)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
  it("normalizes an idea's inactive original text and source references before authorization and persistence", async () => {
    const h = setup(), source = (await h.start({ entry: "script", authorScript: "另一个故事的原稿" })).run;
    const preserved = (await h.service.pause(h.projectId, source.id, { expectedVersion: source.rowVersion })).run;
    const author = source.artifacts.find(a => a.kind === "author_script")!;
    const context = { actorId: "creator", traceId: "idea-entry", idempotencyKey: randomUUID() };
    const body = { entry: "idea", idea: "只根据这个新想法创作", authorScript: "切换入口前残留的原稿",
      sourceRunId: source.id, sourceArtifacts: [{ artifactId: author.id, contentHash: author.contentHash }] };
    h.deps.authorizeStart.mockClear();
    const created = await h.service.start(h.projectId, body, context);
    expect(created.run.input).not.toHaveProperty("authorScript"); expect(created.run.input).not.toHaveProperty("sourceRunId");
    expect(created.run.input.sourceArtifacts).toEqual([]); expect(created.run.artifacts).toEqual([]);
    expect(h.deps.authorizeStart).toHaveBeenCalledWith(h.projectId, created.run.input, context);
    const replay = await h.service.start(h.projectId, { entry: "idea", idea: body.idea }, context);
    expect(replay).toEqual({ run: created.run, created: false }); expect(h.deps.authorizeStart).toHaveBeenCalledTimes(1);
    expect((await h.service.get(h.projectId, source.id)).run).toEqual(preserved);
    expect(body.authorScript).toBe("切换入口前残留的原稿"); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it("preserves the script entry's exact bytes while ignoring inactive inherited sources", async () => {
    const h = setup(), authorScript = "  第一场\r\n林晚：你好。\t\r\n第二场 🌧️\n  ";
    const { run } = await h.start({ entry: "script", authorScript, idea: "切换到剧本前残留的旧想法", sourceRunId: randomUUID(),
      sourceArtifacts: [{ artifactId: randomUUID(), contentHash: "a".repeat(64) }] });
    expect(run.input.idea).toBe(""); expect(run.input.authorScript).toBe(authorScript);
    expect(run.input).not.toHaveProperty("sourceRunId"); expect(run.input.sourceArtifacts).toEqual([]);
    expect(run.artifacts).toHaveLength(1); expect(run.artifacts[0]).toMatchObject({ kind: "author_script", source: "author", current: true,
      content: { body: authorScript }, adoption: { mode: "author-input" } });
    expect(Buffer.from(String(run.artifacts[0]!.content.body))).toEqual(Buffer.from(authorScript)); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it.each(["continue", "rework"] as const)("inherits exact authorized original text for %s without promoting a residual authorScript input", async entry => {
    const h = setup(), authorScript = "  授权原稿\r\n保持所有字符。\n";
    const goal = entry === "rework" ? "只修改第一集的收尾节奏，保留原对白。" : "继续完成当前原稿的分镜。";
    const source = (await h.start({ entry: "script", authorScript })).run;
    const preserved = (await h.service.pause(h.projectId, source.id, { expectedVersion: source.rowVersion })).run;
    const original = source.artifacts.find(a => a.kind === "author_script")!;
    const { run } = await h.start({ entry, idea: goal, authorScript: "不应成为创作来源的残留字段", sourceRunId: source.id,
      sourceArtifacts: [{ artifactId: original.id, contentHash: original.contentHash }], scope: { episodeNos: [1], sceneIds: [], shotIds: [] } });
    expect(run.input.idea).toBe(goal); expect(run.input).not.toHaveProperty("authorScript"); expect(run.input.sourceRunId).toBe(source.id);
    expect(run.artifacts.filter(a => a.kind === "author_script")).toHaveLength(1);
    expect(run.artifacts.find(a => a.kind === "author_script")).toMatchObject({ source: "inherited", current: true,
      content: { body: authorScript }, contentHash: original.contentHash, adoption: { mode: "inheritance" } });
    if (entry === "rework") expect(run.rework?.instruction).toBe(goal);
    expect((await h.service.get(h.projectId, source.id)).run).toEqual(preserved); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it.each(["continue", "rework"] as const)("replays an exact legacy %s with different creative settings without rewriting its journal", async entry => {
    const h = setup(), source = (await h.start({ entry: "script", authorScript: "历史来源原稿" })).run;
    const preserved = (await h.service.pause(h.projectId, source.id, { expectedVersion: source.rowVersion })).run;
    const original = source.artifacts.find(a => a.kind === "author_script")!;
    const body = { entry, idea: "历史接力目标", sourceRunId: source.id, settings: { episodeCount: 2, episodeSeconds: 30, style: "水彩动画" }, policy: { includeWorldbuilding: true },
      sourceArtifacts: [{ artifactId: original.id, contentHash: original.contentHash }], scope: { episodeNos: [1] } };
    const context = { actorId: "creator", traceId: "legacy-episode-count", idempotencyKey: randomUUID() };
    const legacy = newFilmRun({ workspaceId: h.workspaceId, projectId: h.projectId, actorId: context.actorId, ownerAccountId: null,
      input: filmProductionStartSchema.parse(body), now: now.toISOString() }); legacy.state = "PAUSED";
    const before = (await h.store.create(legacy, context.idempotencyKey)).run, create = vi.spyOn(h.store, "create"), schedule = vi.spyOn(h.deps, "schedule");
    h.deps.authorizeStart.mockClear(); h.deps.enabled = false;
    expect(await h.service.start(h.projectId, body, context)).toEqual({ created: false, run: before });
    expect((await h.service.get(h.projectId, legacy.id)).run).toEqual(before); expect(h.deps.authorizeStart).not.toHaveBeenCalled();
    await expect(h.service.start(h.projectId, { ...body, settings: { episodeCount: 1 } }, context)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    h.deps.enabled = true;
    await expect(h.service.start(h.projectId, body, { ...context, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "FILM_SOURCE_SETTINGS_MISMATCH" });
    expect((await h.service.get(h.projectId, source.id)).run).toEqual(preserved); expect(h.store.runs.size).toBe(2);
    expect(create).not.toHaveBeenCalled(); expect(schedule).not.toHaveBeenCalled(); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it("replays an exact old unnormalized journal without rewriting its input, state or version", async () => {
    const h = setup(), body = { entry: "idea", idea: "旧请求的想法", authorScript: "旧快照中的非活动字段" };
    const context = { actorId: "creator", traceId: "legacy-replay", idempotencyKey: randomUUID() };
    const legacy = newFilmRun({ workspaceId: h.workspaceId, projectId: h.projectId, actorId: context.actorId, ownerAccountId: null,
      input: filmProductionStartSchema.parse(body), now: now.toISOString() }); legacy.state = "PAUSED";
    const before = (await h.store.create(legacy, context.idempotencyKey)).run; h.deps.enabled = false;
    expect(await h.service.start(h.projectId, body, context)).toEqual({ run: before, created: false });
    expect((await h.service.get(h.projectId, legacy.id)).run).toEqual(before);
    await expect(h.service.start(h.projectId, { ...body, idea: "改变了真正的创作想法" }, context)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect(h.deps.authorizeStart).not.toHaveBeenCalled(); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it.each(["POSTPROCESSING", "PREVIEW_READY", "PAUSED", "NEEDS_ATTENTION"] as const)("retains late duplicate video history and refuses manual replacement during %s postprocessing", async state => {
    const h = await currentExternalVideo();
    const replacement: FilmArtifactDraft = { key: h.video.key, kind: "external_video", content: { unitId: "unit1", uploadId: "pending-manual" }, dependencies: h.video.dependencies, validation: valid };
    const before = await h.store.change(h.scope, h.waiting.rowVersion, r => {
      r.artifacts.push(filmMakeArtifact(r, "cinedance", replacement, now.toISOString()));
      const delivery = filmMakeArtifact(r, "postprocess", { key: "delivery:1", kind: "delivery",
        content: { episodeNo: 1, object: { objectKey: "fixture/delivery.mp4", checksumSha256: "a".repeat(64), byteSize: 100, mimeType: "video/mp4" } },
        dependencies: [{ artifactId: h.video.id, contentHash: h.video.contentHash }], validation: valid }, now.toISOString());
      r.artifacts.push(delivery); filmAdoptArtifact(r, delivery.id, null, "policy_accepted");
      r.state = state; r.currentStage = state === "PREVIEW_READY" ? null : "postprocess";
    });
    const manual = before.artifacts.find(a => a.content.uploadId === "pending-manual")!;
    const late = await h.service.appendExternalArtifacts(h.projectId, before.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation,
      artifacts: [{ ...replacement, content: { unitId: "unit1", uploadId: "late-upload" } }] });
    expect(late.artifacts.at(-1)).toMatchObject({ current: false, stale: true, adoption: null });
    expect(late.artifacts.slice(0, -1)).toEqual(before.artifacts);
    expect(late).toMatchObject({ state, currentStage: before.currentStage, generation: before.generation, calls: before.calls });
    await expect(h.service.acceptArtifact(h.projectId, before.id, manual.id, { expectedVersion: late.rowVersion,
      expectedCurrentArtifactId: h.video.id, contentHash: manual.contentHash })).rejects.toMatchObject({ code: "FILM_VIDEO_REPLACEMENT_LOCKED" });
    expect((await h.service.get(h.projectId, before.id)).run).toEqual(late);
    const confirmed = (await h.service.acceptArtifact(h.projectId, before.id, h.video.id, { expectedVersion: late.rowVersion,
      expectedCurrentArtifactId: h.video.id, contentHash: h.video.contentHash })).run;
    expect(confirmed.artifacts.find(a => a.kind === "delivery")).toEqual(before.artifacts.find(a => a.kind === "delivery"));
    expect(confirmed).toMatchObject({ state, currentStage: before.currentStage });
    expect(h.executor.execute).not.toHaveBeenCalled(); expect(h.scheduled).not.toHaveBeenCalled();
  });
  it("registers another unit and permits an explicit replacement while paused before postprocessing", async () => {
    const h = await currentExternalVideo(["unit1", "unit2"]);
    const paused = (await h.service.pause(h.projectId, h.waiting.id, { expectedVersion: h.waiting.rowVersion })).run;
    const changed = await h.service.appendExternalArtifacts(h.projectId, paused.id, { expectedVersion: paused.rowVersion, expectedGeneration: paused.generation,
      artifacts: ["unit2", "unit1"].map(unitId => ({ key: `external_video:${unitId}`, kind: "external_video", content: { unitId, uploadId: `new-${unitId}` },
        dependencies: h.video.dependencies, validation: valid })) });
    expect(changed).toMatchObject({ state: "PAUSED", currentStage: null, blockers: paused.blockers });
    expect(changed.artifacts.filter(a => a.kind === "external_video" && a.current).map(a => a.content.uploadId).sort()).toEqual(["new-unit1", "new-unit2"]);
    expect(h.executor.execute).not.toHaveBeenCalled(); expect(h.scheduled).not.toHaveBeenCalled();
  });
  it.each(["replace-dialogue", "preserve-original"] as const)("manually adopts and explicitly resumes %s postprocessing to preview without repeating accepted operations", async (audioPolicy) => {
    const h = await pendingManualVideos(true, audioPolicy), runId = h.uploaded.id;
    const shot: FilmShot = { shotId: "shot1", sceneId: "scene0", episodeNo: 1, shotNo: 1, title: "Opening", purpose: "Introduce the scene", durationMs: 10000,
      imagePrompt: "A person in a room", action: "Turn slowly", camera: "Fixed", environment: "Daylight", characterIds: ["hero"],
      dialogue: [{ lineId: "line1", characterId: "hero", text: "你好" }] };
    // Earlier creative stages and uploads are fixtures; plan/execute/adopt/resume below use the actual executor and service.
    let current = await h.store.change({ workspaceId: h.workspaceId, projectId: h.projectId, runId }, null, r => {
      const configuration = filmMakeArtifact(r, "synopsis", { key: "configuration", kind: "configuration", content: {
        models: { fixture: true }, media: { fixture: true }, skillVersion: r.skillVersion, videoMode: "external-upload",
      }, validation: valid }, now.toISOString());
      r.artifacts.push(configuration); filmLockConfiguration(r, configuration.id, now.toISOString());
      const planning = filmMakeArtifact(r, "cinedance", { key: "shot:shot1", kind: "shot", content: shot,
        scope: { episodeNos: [1], sceneIds: [shot.sceneId], shotIds: [shot.shotId] }, validation: valid }, now.toISOString());
      r.artifacts.push(planning); filmAdoptArtifact(r, planning.id, null, "human_approved");
    });
    const unused = vi.fn(async () => { throw new Error("No creative generation is allowed during postprocessing"); });
    const speech = vi.fn<FilmMediaPort["speech"]>(async (r, s, line) => ({ outcome: "answered", completeStage: false, providerRequestId: `speech-${r.call.id}`,
      artifacts: [{ key: `speech:${line.lineId}`, kind: "speech", scope: { episodeNos: [s.episodeNo], sceneIds: [s.sceneId], shotIds: [s.shotId] },
        content: { lineId: line.lineId, shotId: s.shotId, text: line.text, durationMs: 300, object: { objectKey: "fixture/speech.wav", checksumSha256: "1".repeat(64), byteSize: 100, mimeType: "audio/wav" } },
        dependencies: r.operation.dependencies, validation: valid }] }));
    const compose = vi.fn<FilmMediaPort["compose"]>(async (r, episodeNo) => ({ outcome: "answered", completeStage: false,
      artifacts: [{ key: `delivery:${episodeNo}`, kind: "delivery", scope: { episodeNos: [episodeNo], sceneIds: [], shotIds: [] },
        content: { episodeNo, audioPolicy, object: { objectKey: "fixture/delivery.mp4", checksumSha256: "2".repeat(64), byteSize: 1000, mimeType: "video/mp4", durationMs: 10000 } },
        dependencies: r.operation.dependencies, validation: valid }] }));
    const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send: unused }, { ready: unused, freeze: unused,
      quote: async () => ({ maximumAmount: "0.001", currency: "CNY" }), image: unused, readImage: unused, poll: unused, speech, compose });
    h.executor.plan = executor.plan.bind(executor); h.executor.execute = vi.fn(executor.execute.bind(executor));
    for (const candidate of h.candidates) current = (await h.accept(current, candidate)).run;
    expect(current.state).toBe("POSTPROCESSING"); expect(current.currentStage).toBe("postprocess");
    const generation = current.generation;

    for (const expectedKind of audioPolicy === "replace-dialogue" ? ["speech", "delivery"] : ["delivery"]) {
      await h.service.drive(h.projectId, runId); current = (await h.service.get(h.projectId, runId)).run;
      expect(current).toMatchObject({ state: "NEEDS_ATTENTION", currentStage: "postprocess", generation });
      expect(current.blockers[0]?.code).toBe("FILM_ACCEPTANCE_REQUIRED");
      const candidate = current.artifacts.find(a => a.kind === expectedKind && !a.adoption && !a.current)!;
      expect(candidate).toBeDefined(); expect(candidate.validation.status).toBe("passed");
      const answered = current.calls.at(-1)!; expect(answered).toMatchObject({ state: "answered", artifactIds: [candidate.id], errorCode: null });
      const operationKey = answered.operationKey, callsBeforeAcceptance = current.calls.length;
      current = (await h.accept(current, candidate)).run;
      expect(current.artifacts.find(a => a.id === candidate.id)).toMatchObject({ current: true, acceptance: "human_approved", adoption: { mode: "human" } });
      expect(current.state).toBe("NEEDS_ATTENTION"); expect(current.calls).toHaveLength(callsBeforeAcceptance);
      // Adoption does not send another request; only this explicit resume starts the next missing operation.
      current = (await h.service.resume(h.projectId, runId, { expectedVersion: current.rowVersion })).run;
      expect(current.state).toBe("POSTPROCESSING"); expect(current.generation).toBe(generation);
      expect(current.calls.filter(c => c.operationKey === operationKey)).toHaveLength(1);
      expect(current.calls.find(c => c.id === answered.id)?.artifactIds).toEqual([candidate.id]);
    }
    await h.service.drive(h.projectId, runId); current = (await h.service.get(h.projectId, runId)).run;
    expect(current).toMatchObject({ state: "PREVIEW_READY", currentStage: null, generation });
    expect(current.artifacts.find(a => a.kind === "delivery")).toMatchObject({ current: true, acceptance: "human_approved" });
    expect(current.calls.map(c => c.operationKey)).toEqual(audioPolicy === "replace-dialogue" ? ["speech:line1", "compose:1", "delivery-complete"] : ["compose:1", "delivery-complete"]);
    expect(current.calls.every(c => c.state === "answered" && c.errorCode === null)).toBe(true);
    expect(speech).toHaveBeenCalledTimes(audioPolicy === "replace-dialogue" ? 1 : 0); expect(compose).toHaveBeenCalledTimes(1);
    expect(current.callsUsed).toBe(audioPolicy === "replace-dialogue" ? 1 : 0); expect(unused).not.toHaveBeenCalled();
  });
  it("runs all eight stages, skips optional worldbuilding and stops at external video without claiming human approval", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(final.callsUsed).toBe(7);
    expect(final.stages.find((s) => s.key === "worldbuilding")?.state).toBe("skipped");
    expect(final.artifacts.every((a) => a.acceptance === "policy_accepted" && a.adoption?.mode === "policy")).toBe(true);
    expect(final.calls.every((c) => c.artifactIds.length === 1)).toBe(true);
  });
  it("makes only one send when two services race to claim the same run", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { if (r.stage === "synopsis") { started(); await gate; } return result(r); });
    const second = new FilmProductionService(h.deps); const { run } = await h.start();
    const firstDrive = h.service.drive(h.projectId, run.id); await entered;
    await second.drive(h.projectId, run.id); expect(h.executor.execute).toHaveBeenCalledTimes(1);
    release(); await firstDrive; expect(h.executor.execute).toHaveBeenCalledTimes(7);
  });
  it("records an unknown request and refuses resume/rework without sending again", async () => {
    const h = setup(async () => ({ outcome: "unknown", code: "timeout", message: "回执未知" })); const { run } = await h.start();
    await h.service.drive(h.projectId, run.id); await h.service.maintain();
    const state = (await h.service.get(h.projectId, run.id)).run;
    expect(state.state).toBe("NEEDS_ATTENTION"); expect(state.calls[0]?.state).toBe("unknown");
    await expect(h.service.resume(h.projectId, run.id, { expectedVersion: state.rowVersion })).rejects.toMatchObject({ code: "FILM_REQUEST_UNKNOWN" });
    expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("polls a saved receipt without counting or sending the provider call twice", async () => {
    const h = setup(async (r) => r.stage === "synopsis" ? { outcome: "pending", providerRequestId: "request-1", checkpoint: { id: "request-1" } } : result(r));
    h.executor.poll = vi.fn(async (r) => { expect(r.call.providerRequestId).toBe("request-1"); return { ...result(r), providerRequestId: "request-1" }; });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id); await h.service.maintain();
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(final.callsUsed).toBe(7); expect(h.executor.execute).toHaveBeenCalledTimes(7); expect(h.executor.poll).toHaveBeenCalledTimes(1);
  });
  it("keeps a cancellation's late result as history and starts no downstream call", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void; const entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { started(); await gate; return result(r); }); const { run } = await h.start();
    const drive = h.service.drive(h.projectId, run.id); await entered;
    const current = (await h.service.get(h.projectId, run.id)).run;
    await h.service.cancel(h.projectId, run.id, { expectedVersion: current.rowVersion }); release(); await drive;
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("CANCELED"); expect(final.calls[0]?.state).toBe("answered");
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false); expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("replays a start before invoking authorization or providers again", async () => {
    const h = setup(); const context = { actorId: "creator", traceId: "test", idempotencyKey: "same-start" }, body = { idea: "story" };
    const first = await h.service.start(h.projectId, body, context), second = await h.service.start(h.projectId, body, context);
    expect(second.created).toBe(false); expect(second.run.id).toBe(first.run.id); expect(h.deps.authorizeStart).toHaveBeenCalledTimes(1);
    await expect(h.service.start(h.projectId, { idea: "other" }, context)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
  it("checks workspace daily quota atomically across different projects", async () => {
    const h = setup(async (r) => result(r), { maxActiveRuns: 2, maxCallsPerDay: 1 });
    const first = await h.start(), secondProject = randomUUID(), second = await h.start({}, secondProject);
    const other = new FilmProductionService(h.deps);
    await Promise.all([h.service.drive(h.projectId, first.run.id), other.drive(secondProject, second.run.id)]);
    expect(h.executor.execute).toHaveBeenCalledTimes(1);
    expect([...h.store.runs.values()].flatMap((r) => r.calls).filter((c) => c.state === "answered")).toHaveLength(1);
    expect([...h.store.runs.values()].every((r) => r.state === "NEEDS_ATTENTION")).toBe(true);
  });
  it("serializes simultaneous adoption edits by row version", async () => {
    const h = setup(); const { run } = await h.start(); const scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
    const edits = await Promise.allSettled([h.store.change(scope, 1, (r) => { r.state = "PAUSED"; }), h.store.change(scope, 1, (r) => { r.state = "CANCELED"; })]);
    expect(edits.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect(edits.find((e) => e.status === "rejected")).toMatchObject({ reason: { code: "VERSION_CONFLICT" } });
  });
  it("bounds failed structure retries and retains the actual provider receipts", async () => {
    const h = setup(async (r) => ({ outcome: "answered", completeStage: true, artifacts: [{ key: r.stage, kind: r.stage, content: {}, validation: { status: "failed", checks: [{ code: "BAD", passed: false, message: "bad" }] } }] }));
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.state).toBe("NEEDS_ATTENTION"); expect(final.calls).toHaveLength(3); expect(final.calls.every((c) => c.state === "answered")).toBe(true);
    expect(final.artifacts.every((a) => !a.current)).toBe(true);
  });
  it("resumes a saved paused response without resending its provider operation", async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { if (r.stage === "synopsis") { started(); await gate; } return result(r); });
    const { run } = await h.start(), driving = h.service.drive(h.projectId, run.id); await entered;
    const latest = (await h.service.get(h.projectId, run.id)).run;
    await h.service.pause(h.projectId, run.id, { expectedVersion: latest.rowVersion }); release(); await driving;
    const paused = (await h.service.get(h.projectId, run.id)).run;
    expect(paused.artifacts[0]?.current).toBe(false);
    await h.service.resume(h.projectId, run.id, { expectedVersion: paused.rowVersion }); await h.service.drive(h.projectId, run.id);
    expect((await h.service.get(h.projectId, run.id)).run.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(h.executor.execute).toHaveBeenCalledTimes(7);
  });
  it("does not send an unpriced request without explicit one-run permission", async () => {
    const h = setup(); const { run } = await h.start({ policy: { allowUnpricedCalls: false } });
    await h.service.drive(h.projectId, run.id);
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect((await h.service.get(h.projectId, run.id)).run.blockers[0]?.code).toBe("FILM_BUDGET_REQUIRED");
  });
  it("counts resumed work against the active run cap", async () => {
    const h = setup(); const first = await h.start();
    await h.service.pause(h.projectId, first.run.id, { expectedVersion: first.run.rowVersion });
    await h.start({}, randomUUID());
    const paused = (await h.service.get(h.projectId, first.run.id)).run;
    await expect(h.service.resume(h.projectId, first.run.id, { expectedVersion: paused.rowVersion })).rejects.toMatchObject({ code: "FILM_RUN_ACTIVE" });
  });
  it("retains a receipt after ownership revocation but never adopts it or sends downstream", async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
    const h = setup(async (r) => { started(); await gate; return { ...result(r), providerRequestId: "late-owned-call" }; });
    const owner = randomUUID(); h.store.projectOwners.set(h.projectId, owner);
    const { run } = await runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: owner, actorId: "creator" }, () => h.start());
    const driving = h.service.drive(h.projectId, run.id); await entered;
    h.store.projectOwners.set(h.projectId, randomUUID()); release(); await driving;
    const final = h.store.runs.get(run.id)!;
    expect(final.calls[0]).toMatchObject({ state: "answered", providerRequestId: "late-owned-call" });
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false);
    expect(final.state).toBe("NEEDS_ATTENTION"); expect(h.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("preserves malformed returned receipts and stops after the bounded correction budget", async () => {
    const h = setup(async () => ({ outcome: "answered", completeStage: true, providerRequestId: `receipt-${randomUUID()}`,
      artifacts: [{ key: "bad", kind: "synopsis", content: {}, validation: { status: "passed", checks: [] } }] }));
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(final.calls).toHaveLength(3); expect(final.calls.every((call) => call.state === "answered" && !!call.providerRequestId)).toBe(true);
    expect(final.artifacts).toEqual([]); expect(final.state).toBe("NEEDS_ATTENTION");
  });
  it("keeps history readable with the feature flag off and issues no new calls", async () => {
    const h = setup(); const { run } = await h.start(); h.deps.enabled = false;
    await h.service.drive(h.projectId, run.id); await h.service.maintain();
    expect((await h.service.get(h.projectId, run.id)).run.id).toBe(run.id);
    await expect(h.start()).rejects.toMatchObject({ code: "FILM_DISABLED" }); expect(h.executor.execute).not.toHaveBeenCalled();
  });
  it("unfreezes a definitely-unsent preflight without spending quota or pretending an unknown send was rejected", async () => {
    const h = setup(async () => { throw new FilmNotSentError("FILM_MODEL_LOCK_MISSING", "配置未锁定，未调用供应商。"); });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const blocked = (await h.service.get(h.projectId, run.id)).run;
    expect(blocked.callsUsed).toBe(0); expect(blocked.calls[0]).toMatchObject({ state: "rejected", errorCode: "FILM_NOT_SENT", checkpoint: { reasonCode: "FILM_MODEL_LOCK_MISSING" } });
    h.executor.execute = vi.fn(async (r) => result(r));
    await h.service.resume(h.projectId, run.id, { expectedVersion: blocked.rowVersion }); await h.service.drive(h.projectId, run.id);
    expect((await h.service.get(h.projectId, run.id)).run.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect((await h.service.get(h.projectId, run.id)).run.callsUsed).toBe(7);
  });
  it("creates a fresh rework generation distinct from the inherited source generation", async () => {
    const h = setup(); const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const source = (await h.service.get(h.projectId, run.id)).run.artifacts.find((a) => a.kind === "treatment")!;
    const next = await h.start({ entry: "rework", idea: "只改第一集", sourceRunId: run.id,
      sourceArtifacts: [{ artifactId: source.id, contentHash: source.contentHash }], scope: { episodeNos: [1] } });
    expect(next.run.generation).toBe(2); expect(next.run.currentStage).toBe("treatment");
    expect(next.run.artifacts.every((a) => a.generation === 1)).toBe(true);
  });
  it.each(["disabled", "paused", "canceled", "legacy"] as const)("collects only an existing receipt while %s, saving history without any new send/adoption", async (mode) => {
    const h = setup(async () => ({ outcome: "pending", providerRequestId: "original-request", checkpoint: { receipt: "saved" } }));
    h.executor.poll = vi.fn(async (request) => { expect(request.call.providerRequestId).toBe("original-request"); return { ...result(request), providerRequestId: "original-request" }; });
    const { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const submitted = (await h.service.get(h.projectId, run.id)).run;
    if (mode === "disabled") h.deps.enabled = false;
    else if (mode === "legacy") Object.assign(h.deps, { autoVideo: { maximumAmount: "20", currency: "CNY", maxCalls: 100, configVersion: "2" } });
    else if (mode === "paused") await h.service.pause(h.projectId, run.id, { expectedVersion: submitted.rowVersion });
    else await h.service.cancel(h.projectId, run.id, { expectedVersion: submitted.rowVersion });
    await h.service.maintain(); await h.service.maintain();
    const final = (await h.service.get(h.projectId, run.id)).run;
    expect(h.executor.execute).toHaveBeenCalledTimes(1); expect(h.executor.poll).toHaveBeenCalledTimes(1); expect(final.callsUsed).toBe(1);
    expect(final.calls[0]).toMatchObject({ state: "answered", providerRequestId: "original-request" });
    expect(final.artifacts).toHaveLength(1); expect(final.artifacts[0]?.current).toBe(false); expect(final.artifacts[0]?.adoption).toBeNull();
    expect(final.currentStage).toBe("synopsis"); expect(final.state).toBe(mode === "disabled" ? "NEEDS_ATTENTION" : mode !== "canceled" ? "PAUSED" : "CANCELED");
    if (mode === "legacy") {
      expect(final.blockers[0]?.code).toBe("FILM_LEGACY_ARCHIVE");
      await expect(h.service.resume(h.projectId, run.id, { expectedVersion: final.rowVersion })).rejects.toMatchObject({ code: "FILM_LEGACY_ARCHIVE" });
    }
  });
  it("rechecks inherited source versions atomically at creation, after the service prepared a snapshot", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, source = before.artifacts.find(a => a.kind === "synopsis")!;
    const create = h.store.create.bind(h.store);
    vi.spyOn(h.store, "create").mockImplementationOnce(async (...args) => {
      await h.store.change({ workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id }, null, (r) => {
        const a = filmMakeArtifact(r, "synopsis", { key: source.key, kind: source.kind, content: { body: "newest" }, scope: source.scope, validation: valid }, now.toISOString());
        r.artifacts.push(a); filmAdoptArtifact(r, a.id, source.id, "policy_accepted");
      });
      return create(...args);
    });
    await expect(h.start({ entry: "continue", sourceRunId: run.id, sourceArtifacts: [{ artifactId: source.id, contentHash: source.contentHash }] })).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    expect(h.store.runs.size).toBe(1);
  });
  it("continues only a newly adopted external frame/prompt, keeping duplicate and canceled receipts out of new work", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, source = before.artifacts.find(a => a.kind === "shot_plan")!;
    const draft = { key: "frame:shot1", kind: "frame", content: { shotId: "shot1", fixture: "frame1" }, validation: valid,
      scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] }, dependencies: [{ artifactId: source.id, contentHash: source.contentHash }] };
    const replaced = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation, artifacts: [draft] });
    expect(replaced.state).toBe("RUNNING"); expect(replaced.currentStage).toBe("cinedance");
    const replay = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: replaced.rowVersion, expectedGeneration: replaced.generation, artifacts: [draft] });
    expect(replay.artifacts.filter(a => a.key === draft.key)).toHaveLength(1);
    const canceled = (await h.service.cancel(h.projectId, run.id, { expectedVersion: replay.rowVersion })).run;
    const late = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: canceled.rowVersion, expectedGeneration: canceled.generation,
      artifacts: [{ ...draft, content: { shotId: "shot1", fixture: "late-frame" } }] });
    expect(late.state).toBe("CANCELED"); expect(late.artifacts.at(-1)).toMatchObject({ current: false, stale: true });
  });
  it.each([true, false])("advances the last manually accepted video atomically across every package unit with autoPostprocess=%s", async (autoPostprocess) => {
    const h = await pendingManualVideos(autoPostprocess); let current = h.uploaded;
    expect(h.candidates.every(a => !a.current && !a.adoption)).toBe(true);
    await expect(h.service.notifyUploads(h.projectId, current.id, { expectedVersion: current.rowVersion, expectedGeneration: current.generation }))
      .rejects.toMatchObject({ code: "FILM_VIDEOS_INCOMPLETE" });
    expect((await h.service.get(h.projectId, current.id)).run).toEqual(current);
    for (const candidate of h.candidates.slice(0, -1)) {
      current = (await h.accept(current, candidate)).run;
      expect(current).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", currentStage: null });
      expect(h.scheduled).not.toHaveBeenCalled();
    }
    const before = current;
    current = (await h.accept(current, h.candidates.at(-1)!)).run;
    expect(current).toMatchObject({ state: autoPostprocess ? "POSTPROCESSING" : "PAUSED", currentStage: "postprocess",
      rowVersion: before.rowVersion + 1, generation: before.generation, calls: before.calls, leaseOwner: before.leaseOwner, leaseUntil: before.leaseUntil });
    expect(current.artifacts.filter(a => a.kind === "external_video").every(a => a.current && a.acceptance === "human_approved")).toBe(true);
    expect(current.blockers).toEqual(autoPostprocess ? [] : [{ code: "FILM_POSTPROCESS_PAUSED", message: "视频已齐，点击继续开始后期。" }]);
    expect(h.scheduled).toHaveBeenCalledTimes(autoPostprocess ? 1 : 0); expect(h.executor.execute).not.toHaveBeenCalled();
    if (!autoPostprocess) {
      const resumed = (await h.service.resume(h.projectId, current.id, { expectedVersion: current.rowVersion })).run;
      expect(resumed.state).toBe("POSTPROCESSING"); expect(h.scheduled).toHaveBeenCalledTimes(1);
    }
  });
  it.each(["paused", "disabled"] as const)("accepts complete videos without automatically running a %s production", async (mode) => {
    const h = await pendingManualVideos(); let current = h.uploaded;
    if (mode === "paused") current = (await h.service.pause(h.projectId, current.id, { expectedVersion: current.rowVersion })).run;
    else h.deps.enabled = false;
    const blockers = current.blockers;
    for (const candidate of h.candidates) current = (await h.accept(current, candidate)).run;
    expect(current).toMatchObject({ state: "PAUSED", currentStage: "postprocess", generation: h.uploaded.generation });
    if (mode === "paused") expect(current.blockers).toEqual(blockers);
    else expect(current.blockers[0]?.code).toBe("FILM_DISABLED");
    expect(h.scheduled).not.toHaveBeenCalled(); expect(h.executor.execute).not.toHaveBeenCalled();
    if (mode === "disabled") {
      await expect(h.service.resume(h.projectId, current.id, { expectedVersion: current.rowVersion })).rejects.toMatchObject({ code: "FILM_DISABLED" });
      h.deps.enabled = true;
    }
    expect((await h.service.resume(h.projectId, current.id, { expectedVersion: current.rowVersion })).run.state).toBe("POSTPROCESSING");
    expect(h.scheduled).toHaveBeenCalledTimes(1);
  });
  it("rolls back the last adoption together with advancement when another active run occupies capacity", async () => {
    const h = await pendingManualVideos(); let current = h.uploaded;
    for (const candidate of h.candidates.slice(0, -1)) current = (await h.accept(current, candidate)).run;
    const otherProject = randomUUID(), other = (await h.start({}, otherProject)).run; h.scheduled.mockClear();
    await expect(h.accept(current, h.candidates.at(-1)!)).rejects.toMatchObject({ code: "FILM_RUN_ACTIVE" });
    expect((await h.service.get(h.projectId, current.id)).run).toEqual(current); expect(h.scheduled).not.toHaveBeenCalled();
    await h.service.pause(otherProject, other.id, { expectedVersion: other.rowVersion });
    const accepted = (await h.accept(current, h.candidates.at(-1)!)).run;
    expect(accepted).toMatchObject({ state: "POSTPROCESSING", rowVersion: current.rowVersion + 1 });
    expect(h.scheduled).toHaveBeenCalledTimes(1);
  });
  it.each(["version", "inactive"] as const)("preserves the %s guard before committing a last-video adoption", async (guard) => {
    const h = await pendingManualVideos(); let current = h.uploaded;
    for (const candidate of h.candidates.slice(0, -1)) current = (await h.accept(current, candidate)).run;
    if (guard === "inactive") h.store.inactiveProjects.add(h.projectId);
    const input = guard === "version" ? { ...current, rowVersion: current.rowVersion - 1 } : current;
    await expect(h.accept(input, h.candidates.at(-1)!)).rejects.toMatchObject({ code: guard === "version" ? "VERSION_CONFLICT" : "FILM_PROJECT_INACTIVE" });
    expect(h.store.runs.get(current.id)).toEqual(current); expect(h.scheduled).not.toHaveBeenCalled();
  });
  it.each(["frame", "video_prompt"] as const)("retires a completed shot rework before a manual %s on another shot, preserving unrelated sources and stale upload fences", async (kind) => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
    const reference = (a: FilmArtifact) => ({ artifactId: a.id, contentHash: a.contentHash });
    const shotA = { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] };
    const shotB = { episodeNos: [1], sceneIds: ["scene2"], shotIds: ["shot2"] };
    const seeded = await h.store.change(scope, null, (r) => {
      const plan = r.artifacts.find(a => a.kind === "shot_plan" && a.current)!;
      const add = (draft: FilmArtifactDraft) => { const artifact = filmMakeArtifact(r, "cinedance", draft, now.toISOString());
        r.artifacts.push(artifact); filmAdoptArtifact(r, artifact.id, null, "policy_accepted"); return artifact; };
      const frame = add({ key: "frame:shot2", kind: "frame", content: { shotId: "shot2", fixture: "original" }, scope: shotB, dependencies: [reference(plan)], validation: valid });
      const prompt = add({ key: "video_prompt:shot2", kind: "video_prompt", content: { shotId: "shot2", text: "original" }, scope: shotB, dependencies: [reference(frame)], validation: valid });
      const pack = add({ key: "video_package:scene2", kind: "video_package", content: { units: [{ unitId: "unit2" }] }, scope: shotB, dependencies: [reference(prompt)], validation: valid });
      add({ key: "external_video:unit2", kind: "external_video", content: { unitId: "unit2" }, scope: shotB, dependencies: [reference(pack)], validation: valid });
    });
    h.executor.execute = vi.fn(async () => ({ outcome: "answered", completeStage: true, artifacts: [{ key: "frame:shot1", kind: "frame",
      content: { shotId: "shot1", fixture: "regenerated" }, scope: shotA, validation: valid,
      dependencies: [reference(seeded.artifacts.find(a => a.kind === "shot_plan" && a.current)!)] }] }));
    const { run: requested } = await h.service.rework(h.projectId, run.id, { expectedVersion: seeded.rowVersion, stage: "cinedance", targetKind: "frame", instruction: "重做镜头一", scope: shotA });
    await h.service.drive(h.projectId, run.id);
    const completed = (await h.service.get(h.projectId, run.id)).run;
    expect(completed).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", currentStage: null, rework: null, generation: requested.generation });
    const untouched = completed.artifacts.find(a => a.key === "frame:shot1" && a.current)!;
    const previous = completed.artifacts.find(a => a.key === `${kind}:shot2` && a.current)!, pack = completed.artifacts.find(a => a.kind === "video_package" && a.current)!;
    const manual: FilmArtifactDraft = { key: previous.key, kind, content: { ...previous.content, fixture: "manual new version" }, scope: shotB, dependencies: previous.dependencies, validation: valid };
    const changed = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: completed.rowVersion, expectedGeneration: completed.generation, artifacts: [manual] });
    expect(changed).toMatchObject({ state: "RUNNING", currentStage: "cinedance", rework: null, generation: completed.generation + 1 });
    expect(changed.artifacts.find(a => a.id === untouched.id)).toEqual(untouched);
    expect(changed.artifacts.find(a => a.key === manual.key && a.current)?.content).toEqual(manual.content);
    expect(changed.artifacts.find(a => a.id === previous.id)?.current).toBe(false);
    expect(changed.artifacts.filter(a => a.kind === "video_package" || a.kind === "external_video").every(a => a.stale && !a.current)).toBe(true);
    expect(changed.calls).toEqual(completed.calls); expect(h.executor.execute).toHaveBeenCalledTimes(1);
    let latest = changed;
    for (const generation of [completed.generation, changed.generation]) {
      latest = await h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: latest.rowVersion, expectedGeneration: generation,
        artifacts: [{ key: "external_video:unit2", kind: "external_video", content: { unitId: "unit2", fixture: `late-${generation}` },
          scope: shotB, dependencies: [reference(pack)], validation: valid }] });
      expect(latest.artifacts.at(-1)).toMatchObject({ current: false, stale: true }); expect(latest.state).toBe("RUNNING");
    }
    await expect(h.service.notifyUploads(h.projectId, run.id, { expectedVersion: latest.rowVersion, expectedGeneration: completed.generation })).rejects.toMatchObject({ code: "FILM_SOURCE_CHANGED" });
    await expect(h.service.notifyUploads(h.projectId, run.id, { expectedVersion: latest.rowVersion, expectedGeneration: latest.generation })).rejects.toMatchObject({ code: "FILM_UPLOAD_STATE_INVALID" });
  });
  it("repairs an existing settled waiting snapshot without clearing its lease or bypassing version checks", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const scope = { workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id };
    const before = await h.store.change(scope, null, r => {
      r.rework = { expectedVersion: r.rowVersion, stage: "cinedance", instruction: "已结束的镜头一重做", scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] } };
      r.leaseOwner = "finishing-worker"; r.leaseUntil = new Date(now.getTime() + 60000).toISOString();
    });
    const plan = before.artifacts.find(a => a.kind === "shot_plan" && a.current)!;
    const input = { expectedVersion: before.rowVersion, expectedGeneration: before.generation, artifacts: [{ key: "frame:shot2", kind: "frame",
      content: { shotId: "shot2" }, scope: { episodeNos: [1], sceneIds: ["scene2"], shotIds: ["shot2"] },
      dependencies: [{ artifactId: plan.id, contentHash: plan.contentHash }], validation: valid }] };
    await expect(h.service.appendExternalArtifacts(h.projectId, run.id, { ...input, expectedVersion: before.rowVersion - 1 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(before);
    const changed = await h.service.appendExternalArtifacts(h.projectId, run.id, input);
    expect(changed).toMatchObject({ rework: null, generation: before.generation + 1, rowVersion: before.rowVersion + 1, leaseOwner: before.leaseOwner, leaseUntil: before.leaseUntil });
    expect(changed.input).toEqual(before.input); expect(changed.artifacts.filter(a => a.id !== changed.artifacts.at(-1)!.id)).toEqual(before.artifacts);
  });
  it.each(["reserved", "submitted", "pending", "unknown"] as const)("retains a waiting rework scope and lease when a %s call remains unsettled", async (state) => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = await h.store.change({ workspaceId: h.workspaceId, projectId: h.projectId, runId: run.id }, null, r => {
      r.rework = { expectedVersion: r.rowVersion, stage: "cinedance", instruction: "镜头一", scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] } };
      r.leaseOwner = "collecting-worker"; r.leaseUntil = new Date(now.getTime() + 60000).toISOString();
      r.calls.push({ ...r.calls.at(-1)!, id: randomUUID(), operationKey: "unsettled", clientRequestKey: randomUUID(), state, artifactIds: [], finishedAt: null });
    });
    const plan = before.artifacts.find(a => a.kind === "shot_plan" && a.current)!;
    await expect(h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: before.rowVersion, expectedGeneration: before.generation,
      artifacts: [{ key: "frame:shot2", kind: "frame", content: { shotId: "shot2" }, scope: { episodeNos: [1], sceneIds: ["scene2"], shotIds: ["shot2"] },
        dependencies: [{ artifactId: plan.id, contentHash: plan.contentHash }], validation: valid }] })).rejects.toMatchObject({ code: "FILM_REQUEST_UNSETTLED" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(before);
  });
  it("does not retire a running rework scope merely because no supplier call has started", async () => {
    const h = setup(), { run } = await h.start(); await h.service.drive(h.projectId, run.id);
    const before = (await h.service.get(h.projectId, run.id)).run;
    const { run: active } = await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", targetKind: "frame",
      instruction: "只改镜头一", scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1"] } });
    const plan = active.artifacts.find(a => a.kind === "shot_plan" && a.current)!;
    await expect(h.service.appendExternalArtifacts(h.projectId, run.id, { expectedVersion: active.rowVersion, expectedGeneration: active.generation,
      artifacts: [{ key: "frame:shot2", kind: "frame", content: { shotId: "shot2" }, scope: { episodeNos: [1], sceneIds: ["scene2"], shotIds: ["shot2"] },
        dependencies: [{ artifactId: plan.id, contentHash: plan.contentHash }], validation: valid }] })).rejects.toMatchObject({ code: "FILM_SCOPE_EXCEEDED" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(active);
  });
});
