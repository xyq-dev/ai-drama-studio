import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { filmAdoptArtifact, filmInputHash, filmMakeArtifact } from "@ai-drama/domain";
import { DefaultFilmProductionExecutor, filmAllShots, filmFindArtifact, type FilmMediaPort, type FilmModelPort, type WritingExchange } from "@ai-drama/providers";
import { FILM_REUSABLE_KINDS, type FilmExecutionRequest, type FilmExecutionResult, type FilmMediaObject, type FilmPackageManifest, type FilmProductionRun, type FilmShot } from "@ai-drama/contracts";
import { FilmProductionService } from "./film-production.service";

const scene = (n: number) => ({ sceneId: `scene_${n}`, heading: `内景 便利店${n} 日`, location: `便利店${n}`, timeOfDay: "日",
  characterIds: ["lin"], durationMs: 10000, action: `林拾起第${n}封信。`, ending: `第${n}封信被打开。` });
const scriptScene = (n: number) => ({ sceneId: `scene_${n}`, heading: scene(n).heading, action: scene(n).action, ending: scene(n).ending,
  dialogue: [{ lineId: `line_${n}`, characterId: "lin", text: `这封信是第${n}封。` }], sound: "雨声", sourceExcerpt: "", estimatedDurationMs: 10000 });
const shot = (n: number) => ({ shotId: `shot_${n}`, sceneId: `scene_${n}`, episodeNo: 1, shotNo: n, title: `第${n}封信`, purpose: "发现线索", durationMs: 10000,
  imagePrompt: "写实，便利店内一位穿蓝外套的店员拿着信。", action: scene(n).action, camera: "固定中景", environment: "日光从左侧进入", characterIds: ["lin"], dialogue: scriptScene(n).dialogue });
const responses: Record<string, unknown> = {
  synopsis: { title: "信", logline: "店员收到未来的信", theme: "选择", conflict: "信中的预言", ending: "她作出自己的选择" },
  characters: { characters: [{ id: "lin", name: "林", goal: "找出寄信人", background: "店员", appearance: "蓝外套短发", speechStyle: "简短", knowledge: ["只知道收到信"] }] },
  worldbuilding: { rules: ["信只能在便利店打开"], locations: [{ id: "store", name: "便利店", description: "街角的便利店" }], props: [{ id: "letter", name: "信", rule: "每封信只有一项预言" }] },
  treatment: { episodeNo: 1, scenes: [scene(1), scene(2)] },
  screenplay: { episodeNo: 1, title: "信", body: "内景 便利店 日\n林打开信。", scenes: [scriptScene(1), scriptScene(2)] },
  assets: { assets: [{ assetId: "lin_ref", kind: "character", name: "林", description: "蓝外套短发", imagePrompt: "角色参考：蓝外套短发店员", characterId: "lin", sceneIds: ["scene_1", "scene_2"] }] },
  acting: { scenes: [1, 2].map(n => ({ sceneId: `scene_${n}`, objectives: "辨认真相", beats: ["看信", "反应"], subtext: "感到惊讶", visibleBehavior: "停顿后抬眼", timingBasis: "对白加反应", estimatedDurationMs: 10000 })) },
  cinedance: { shots: [shot(1), shot(2)] },
};
type SilentOpeningPlan = "covered" | "omitted" | "invalid-scene";
function fixtureStage(r: FilmExecutionRequest, silentOpeningPlan?: SilentOpeningPlan, swapShotDialogue = false): unknown {
  const episodeNo = Number(r.operation.metadata?.episodeNo) || 1;
  const numbers = [episodeNo * 2 - 1, episodeNo * 2], original = r.run.input.authorScript;
  const scripted = numbers.map(n => {
    const value = scriptScene(n), scope = r.run.rework?.scope;
    if (original) value.sourceExcerpt = `林：${value.dialogue[0]!.text}`;
    if (silentOpeningPlan && n === numbers[0]) value.dialogue = [];
    if (r.run.rework?.stage === "screenplay" && r.run.generation > 1
      && (!scope?.sceneIds.length || scope.sceneIds.includes(value.sceneId))
      && (!scope?.episodeNos.length || scope.episodeNos.includes(episodeNo))) value.action += "林把信放入口袋。";
    return value;
  });
  if (r.stage === "treatment") return { episodeNo, scenes: numbers.map(scene) };
  if (r.stage === "screenplay") return { episodeNo, title: `信${episodeNo}`, body: scripted.map(s => [s.heading, s.action, ...s.dialogue.map(line => `林：${line.text}`)].join("\n")).join("\n\n"), scenes: scripted };
  if (r.stage === "assets") return { assets: [{ ...(responses.assets as { assets: object[] }).assets[0], sceneIds: Array.from({ length: r.run.input.settings.episodeCount * 2 }, (_, i) => `scene_${i + 1}`) }] };
  if (r.stage === "acting") return { scenes: numbers.map(n => ({ sceneId: `scene_${n}`, objectives: "辨认真相", beats: ["看信", "反应"], subtext: "感到惊讶",
    visibleBehavior: String(filmFindArtifact(r.run, `screenplay_scene:scene_${n}`)?.content.action).includes("口袋") ? "将信放入口袋后抬眼" : "停顿后抬眼",
    timingBasis: "对白加反应", estimatedDurationMs: 10000 })) };
  if (r.stage === "cinedance") {
    const shots = numbers.map((n, i) => ({ ...shot(n), episodeNo, shotNo: i + 1, dialogue: scripted[i]!.dialogue,
      action: String(filmFindArtifact(r.run, `screenplay_scene:scene_${n}`)?.content.action ?? scene(n).action) }));
    if (silentOpeningPlan === "omitted") { shots.shift(); shots[0]!.durationMs = 20000; }
    if (silentOpeningPlan === "invalid-scene") shots[0]!.sceneId = "unlocked_scene";
    if (swapShotDialogue) [shots[0]!.dialogue, shots[1]!.dialogue] = [shots[1]!.dialogue, shots[0]!.dialogue];
    return { shots };
  }
  return responses[r.stage];
}
function harness(options: { episodes?: number; readFailure?: boolean; unknownKind?: "text" | "vision" | "image"; silentOpeningPlan?: SilentOpeningPlan; swapShotDialogue?: boolean; visionEvidenceLength?: number;
  stageResult?: (request: FilmExecutionRequest, value: unknown) => unknown } = {}) {
  const workspaceId = randomUUID(), projectId = randomUUID(), store = new InMemoryFilmProductionStore();
  const bytes = new Map<string, Buffer>();
  const send = vi.fn(async (r: FilmExecutionRequest, request: Parameters<FilmModelPort["send"]>[1], kind: "text" | "vision"): Promise<WritingExchange> => {
    if (options.unknownKind === kind) return { outcome: "unknown", content: null, errorCode: "disconnected", providerRequestId: `fixture-${r.call.id}`, responseModel: null,
      usage: { status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null } };
    const value = kind === "vision" ? { observedImage: "蓝外套店员位于画面中间，左侧日光", continuityEvidence: [options.visionEvidenceLength ? "证".repeat(options.visionEvidenceLength) : "外套与已采用角色记录一致"], conflicts: [], text: "以此图为首帧，店员缓缓打开手中的信，镜头保持固定，禁止改变服装和光线，后期配对白。" }
      : r.operation.metadata?.action === "review" ? { passed: true, findings: [], estimatedDurationMs: 20000 } : fixtureStage(r, options.silentOpeningPlan, options.swapShotDialogue);
    if (kind === "vision") expect(request.images?.[0]?.base64.length).toBeGreaterThan(0);
    return { outcome: "answered", content: JSON.stringify(kind === "text" && options.stageResult ? options.stageResult(r, value) : value), errorCode: null, providerRequestId: `fixture-${r.call.id}`, responseModel: "fixture",
      usage: { status: "present", inputTokens: 10, outputTokens: 10, totalTokens: 20 } };
  });
  const modelFreeze = vi.fn(async () => ({ fixture: true })), mediaFreeze = vi.fn(async () => ({ fixture: true }));
  const models: FilmModelPort = { ready: async () => ({ ready: true, blockers: [] }), freeze: modelFreeze, send };
  const image = vi.fn(async (r: FilmExecutionRequest, input: Parameters<FilmMediaPort["image"]>[1]): Promise<FilmExecutionResult> => {
    if (options.unknownKind === "image") return { outcome: "unknown", code: "FILM_MEDIA_REQUEST_UNKNOWN", message: "fixture lost media receipt", providerRequestId: `fixture-${r.call.id}` };
    const data = Buffer.from(`fixture image ${r.call.id}`), checksumSha256 = createHash("sha256").update(data).digest("hex");
    const key = `film-media/${r.run.workspaceId}/${r.run.projectId}/${r.run.id}/${r.call.id}/${checksumSha256}.png`; bytes.set(key, data);
    const object: FilmMediaObject = { objectKey: key, mimeType: "image/png", byteSize: data.length, checksumSha256, width: 90, height: 160 };
    return { outcome: "answered" as const, completeStage: false, artifacts: [{ key: input.key, kind: input.shot ? "frame" : "asset_image",
      content: { ...(input.shot ? { shotId: input.shot.shotId } : { assetId: input.assetId }), object }, dependencies: r.operation.dependencies,
      ...(input.shot ? { scope: { episodeNos: [input.shot.episodeNo], sceneIds: [input.shot.sceneId], shotIds: [input.shot.shotId] } } : {}),
      validation: { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "fixture media only" }] } }] };
  });
  const poll = vi.fn(async (): Promise<FilmExecutionResult> => ({ outcome: "rejected", code: "FILM_MEDIA_RECEIPT_INVALID", message: "fixture has no matching media checkpoint" }));
  const media: FilmMediaPort = { ready: async () => ({ ready: true, blockers: [] }), freeze: mediaFreeze, quote: async () => ({}), image,
    speech: async () => { throw new Error("not expected before uploads"); }, compose: async () => { throw new Error("not expected before uploads"); },
    poll,
    readImage: async (_run, object) => { if (options.readFailure) throw new Error("fixture object missing"); const data = bytes.get(object.objectKey)!; expect(createHash("sha256").update(data).digest("hex")).toBe(object.checksumSha256); return { mimeType: "image/png", base64: data.toString("base64") }; } };
  const executor = new DefaultFilmProductionExecutor(models, media);
  const service = new FilmProductionService({ workspaceId, store, executor, enabled: true,
    authorizeStart: async () => undefined, schedule: () => undefined });
  const start = (extra: Record<string, unknown> = {}) => service.start(projectId, { idea: "收到未来的信", settings: { episodeSeconds: 20, episodeCount: options.episodes ?? 1 }, policy: { maxCalls: 80, allowUnpricedCalls: true }, ...extra }, { actorId: "creator", traceId: "pipeline-fixture", idempotencyKey: randomUUID() });
  const drain = async (runId: string) => {
    for (let i = 0; i < 8; i++) {
      await service.drive(projectId, runId);
      if (!["READY", "RUNNING", "POSTPROCESSING"].includes((await service.get(projectId, runId)).run.state)) return;
    }
    throw new Error("pipeline did not settle within bounded fixture work");
  };
  return { service, projectId, start, send, image, poll, executor, store, drain, modelFreeze, mediaFreeze };
}

function scopedAssets() {
  const base = { kind: "character", name: "林", description: "蓝外套短发", imagePrompt: "蓝外套短发参考图", characterId: "lin" };
  return [{ ...base, assetId: "local_ref", sceneIds: ["scene_1"] }, { ...base, assetId: "outside_ref", sceneIds: ["scene_3"] },
    { ...base, assetId: "shared_ref", sceneIds: ["scene_1", "scene_3"] }, { ...base, assetId: "global_ref", sceneIds: [] }];
}
type ScopedAssets = ReturnType<typeof scopedAssets>;
function assetsFixture(change: (assets: ScopedAssets, request: FilmExecutionRequest) => void) {
  return (r: FilmExecutionRequest, value: unknown): unknown => {
    if (r.stage !== "assets") return value;
    const previous = filmFindArtifact(r.run, "asset_catalog")?.content.assets as ScopedAssets | undefined;
    const assets = previous ? structuredClone(previous) : scopedAssets(); if (r.run.rework?.stage === "assets") change(assets, r); return { assets };
  };
}
function continuityShots(request: FilmExecutionRequest, value: unknown): unknown {
  if (request.stage !== "cinedance") return value;
  const [first, last] = (value as { shots: FilmShot[] }).shots;
  return { shots: [{ ...first!, durationMs: 4000 },
    { ...first!, shotId: "shot_1b", shotNo: 2, durationMs: 3000, dialogue: [] },
    { ...first!, shotId: "shot_1c", shotNo: 3, durationMs: 3000, dialogue: [] },
    { ...last!, shotNo: 4 }] };
}
async function approveCurrentStage(h: ReturnType<typeof harness>, current: FilmProductionRun): Promise<FilmProductionRun> {
  const pending = current.artifacts.filter(a => a.stage === current.currentStage && !a.current && !a.stale && !a.adoption && a.validation.status === "passed");
  expect(pending.length).toBeGreaterThan(0);
  for (const candidate of pending) {
    const previous = current.artifacts.find(a => a.key === candidate.key && a.stage === candidate.stage && a.current);
    current = (await h.service.acceptArtifact(h.projectId, current.id, candidate.id, { expectedVersion: current.rowVersion,
      expectedCurrentArtifactId: previous?.id ?? null, contentHash: candidate.contentHash })).run;
  }
  await h.service.resume(h.projectId, current.id, { expectedVersion: current.rowVersion }); await h.drain(current.id);
  return (await h.service.get(h.projectId, current.id)).run;
}

describe("professional film pipeline using controlled model/media ports", () => {
  it("preserves a complete 120k-character Chinese author script while deduplicating all two-episode production contexts", async () => {
    const parts = [1, 2, 3, 4].map(n => {
      const prefix = `${n === 1 ? "\uFEFF" : ""}${scene(n).heading}\r\n${scene(n).action}\r\n林：${scriptScene(n).dialogue[0]!.text}\r\n`;
      return `${prefix}${"原".repeat(30000 - prefix.length - 2)}\r\n`;
    }), original = parts.join("");
    expect(original).toHaveLength(120000);
    const h = harness({ episodes: 2, stageResult: (r, value) => {
      if (r.stage !== "screenplay" || r.operation.metadata?.action === "review") return value;
      const content = structuredClone(value) as { scenes: ReturnType<typeof scriptScene>[] };
      for (const s of content.scenes) s.sourceExcerpt = parts[Number(s.sceneId.split("_")[1]) - 1]!.slice(0, 20000);
      return content;
    } });
    const { run } = await h.start({ entry: "script", authorScript: original, idea: "", policy: { includeWorldbuilding: true, allowUnpricedCalls: true, maxCalls: 80 } });
    const hiddenIdea = "LEGACY_HIDDEN_IDEA_不属于原稿接管入口的旧想法", saved = h.store.runs.get(run.id)!;
    saved.input.idea = hiddenIdea; saved.inputHash = filmInputHash(h.projectId, saved.input);
    await h.drain(run.id); const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(current.blockers).toEqual([]);
    // Compare all bytes natively instead of deep-walking each index of these large UTF-8 buffers.
    const originalBytes = Buffer.from(original);
    expect(Buffer.from(current.input.authorScript!).equals(originalBytes)).toBe(true); expect(current.input.idea).toBe(hiddenIdea);
    const author = filmFindArtifact(current, "author-script")!;
    for (const artifact of current.artifacts.filter(a => ["author_script", "screenplay_candidate", "screenplay"].includes(a.kind))) {
      expect(Buffer.from(String(artifact.content.body)).equals(originalBytes)).toBe(true); expect(artifact.source).toBe("author");
    }
    const requests = h.send.mock.calls.filter(c => c[2] === "text");
    expect(new Set(requests.map(c => c[0].stage))).toEqual(new Set(["synopsis", "characters", "worldbuilding", "treatment", "screenplay", "assets", "acting", "cinedance"]));
    for (const [request, writing] of requests) {
      expect(writing.user.length).toBeLessThanOrEqual(160000);
      const payload = JSON.parse(writing.user);
      expect(payload.idea).toBe(""); expect(writing.user).not.toContain(hiddenIdea);
      expect(payload.authorSource).toMatchObject({ artifactId: author.id, contentHash: author.contentHash, characterCount: 120000 });
      expect(payload.sources.every((s: { key: string; content: Record<string, unknown> }) => s.key !== "author-script" && s.content.body !== original)).toBe(true);
      const inline = ["synopsis", "characters", "worldbuilding", "treatment"].includes(request.stage) || request.stage === "screenplay" && request.operation.metadata?.action !== "review";
      expect(payload.authorSource.textProvided).toBe(inline);
      if (inline) {
        expect(payload.authorScript).toBe(original); expect(writing.user.split(JSON.stringify(original))).toHaveLength(2);
      } else expect(payload).not.toHaveProperty("authorScript");
    }
    const secondDraft = JSON.parse(requests.find(c => c[0].stage === "screenplay" && c[0].operation.metadata?.episodeNo === 2 && c[0].operation.metadata?.action === "draft")![1].user);
    const previous = secondDraft.sources.find((s: { key: string }) => s.key === "screenplay:1");
    expect(previous.content.bodySource).toMatchObject({ artifactId: author.id, contentHash: author.contentHash });
    const range = previous.content.scenes[0].sourceExcerptReference;
    expect(range).toMatchObject({ source: "authorScript", startUtf16: 0, endUtf16: 20000 });
    expect(original.slice(range.startUtf16, range.endUtf16)).toBe(parts[0]!.slice(0, 20000));
    const review = JSON.parse(requests.find(c => c[0].stage === "screenplay" && c[0].operation.metadata?.episodeNo === 2 && c[0].operation.metadata?.action === "review")![1].user);
    const candidate = review.sources.find((s: { key: string }) => s.key.startsWith("screenplay_candidate:2:"));
    expect(candidate.content.scenes[0].sourceExcerpt).toBe(parts[2]!.slice(0, 20000));
    expect(candidate.content).not.toHaveProperty("body");
  }, 30000);
  it.each([false, true])("ignores a legacy idea snapshot's hidden author field and author artifact=%s without rewriting the stored history", async (hasArtifact) => {
    const h = harness(), { run } = await h.start(), stored = h.store.runs.get(run.id)!;
    const hidden = "LEGACY_HIDDEN_AUTHOR_不属于想法入口的权威原稿";
    // Reproduce already-persisted inactive fields; new service.start normalizes these away.
    stored.input.authorScript = hidden; stored.inputHash = filmInputHash(h.projectId, stored.input);
    let authorId: string | undefined;
    if (hasArtifact) {
      const artifact = filmMakeArtifact(stored, "screenplay", { key: "author-script", kind: "author_script", content: { body: hidden }, source: "author",
        validation: { status: "passed", checks: [{ code: "LEGACY_FIXTURE", passed: true, message: "Saved legacy fixture" }] } }, new Date().toISOString());
      stored.artifacts.push(artifact); filmAdoptArtifact(stored, artifact.id, null, "policy_accepted"); authorId = artifact.id;
    }
    await h.drain(run.id); const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(current.input.authorScript).toBe(hidden);
    for (const [request, writing] of h.send.mock.calls.filter(c => c[2] === "text")) {
      const payload = JSON.parse(writing.user); expect(payload).not.toHaveProperty("authorScript"); expect(payload).not.toHaveProperty("authorSource");
      expect(writing.user).not.toContain(hidden); expect(payload.sources.some((s: { key: string }) => s.key === "author-script")).toBe(false);
      if (authorId) expect(request.operation.dependencies?.some(r => r.artifactId === authorId)).toBe(false);
    }
    for (const a of current.artifacts.filter(a => ["screenplay", "screenplay_candidate"].includes(a.kind))) {
      expect(a.source).toBe("generated"); expect(a.content.body).not.toBe(hidden);
      expect(a.validation.checks.some(c => c.code === "AUTHOR_SOURCE")).toBe(false);
    }
    if (authorId) {
      expect(current.artifacts.find(a => a.id === authorId)?.content.body).toBe(hidden);
      expect(current.artifacts.filter(a => a.id !== authorId).some(a => a.dependencies.some(r => r.artifactId === authorId))).toBe(false);
    }
  });
  it.each([600000, 660000])("checks the hard delivery limit before adopting a %sms shot plan or creating its frames", async (planDuration) => {
    const h = harness({ stageResult: (r, value) => {
      const content = structuredClone(value) as Record<string, unknown>;
      if (r.stage === "treatment") for (const s of content.scenes as Array<{ durationMs: number }>) s.durationMs = 300000;
      if (r.stage === "screenplay" && r.operation.metadata?.action === "review") content.estimatedDurationMs = 600000;
      else if (["screenplay", "acting"].includes(r.stage)) for (const s of content.scenes as Array<{ estimatedDurationMs: number }>) s.estimatedDurationMs = 300000;
      if (r.stage === "cinedance") content.shots = (content.shots as ReturnType<typeof shot>[]).flatMap((s, sceneIndex) =>
        Array.from({ length: 5 }, (_, index) => ({ ...s, shotId: `${s.shotId}_part_${index + 1}`, shotNo: sceneIndex * 5 + index + 1,
          durationMs: planDuration / 10, dialogue: index ? [] : s.dialogue })));
      return content;
    } }), { run } = await h.start({ settings: { episodeSeconds: 600, episodeCount: 1 } });
    await h.drain(run.id); const current = (await h.service.get(h.projectId, run.id)).run;
    const plans = current.artifacts.filter(a => a.kind === "shot_plan"); expect(plans.length).toBeGreaterThan(0);
    expect(plans.every(a => a.validation.checks.find(c => c.code === "SHOT_TIMING")?.passed)).toBe(true);
    if (planDuration === 600000) {
      expect(current.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(plans.every(a => a.validation.checks.find(c => c.code === "SHOT_DELIVERY_LIMIT")?.passed)).toBe(true);
      expect(filmAllShots(current).reduce((total, item) => total + item.shot.durationMs, 0)).toBe(600000);
      expect(current.artifacts.filter(a => a.kind === "frame" && a.current)).toHaveLength(10);
      expect(current.artifacts.filter(a => a.kind === "video_package" && a.current)).toHaveLength(2);
    } else {
      expect(current.state).toBe("NEEDS_ATTENTION"); expect(plans).toHaveLength(3);
      expect(plans.every(a => !a.current && a.validation.status === "failed" && a.validation.checks.find(c => c.code === "SHOT_DELIVERY_LIMIT")?.passed === false)).toBe(true);
      expect(current.artifacts.some(a => ["shot", "frame", "video_prompt", "video_package"].includes(a.kind))).toBe(false);
      expect(h.image.mock.calls.every(c => !c[1].shot)).toBe(true); expect(h.send.mock.calls.some(c => c[2] === "vision")).toBe(false);
    }
  });
  it("refuses duplicate acting records that omit another locked screenplay scene before emitting any acting projection", async () => {
    const h = harness({ stageResult: (r, value) => {
      if (r.stage !== "acting") return value;
      const content = structuredClone(value) as { scenes: object[] }; content.scenes[1] = structuredClone(content.scenes[0]!); return content;
    } }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run, candidates = current.artifacts.filter(a => a.kind === "acting");
    expect(current.state).toBe("NEEDS_ATTENTION"); expect(candidates).toHaveLength(3);
    expect(candidates.every(a => !a.current && a.validation.status === "failed" && a.validation.checks.some(c => c.code === "ACTING_SOURCE" && !c.passed))).toBe(true);
    expect(current.artifacts.some(a => ["acting_scene", "shot_plan", "shot", "frame", "video_package"].includes(a.kind))).toBe(false);
    expect(h.send.mock.calls.some(c => c[0].stage === "cinedance" || c[2] === "vision")).toBe(false);
    expect(h.image.mock.calls.every(c => c[1].assetId && !c[1].shot)).toBe(true);
  });
  it.each([
    { name: "outside change", change: (assets: ScopedAssets) => { assets[1]!.imagePrompt = "Changed outside the selected scene"; } },
    { name: "outside deletion", change: (assets: ScopedAssets) => { assets.splice(1, 1); } },
    { name: "outside addition", change: (assets: ScopedAssets) => { assets.push({ ...assets[1]!, assetId: "outside_new" }); } },
    { name: "shared definition narrowed to the selected scene", change: (assets: ScopedAssets) => { assets[2]!.sceneIds = ["scene_1"]; } },
    { name: "local definition expanded outside the selected scene", change: (assets: ScopedAssets) => { assets[0]!.sceneIds.push("scene_3"); } },
    { name: "global definition change", change: (assets: ScopedAssets) => { assets[3]!.description = "Changed global appearance"; } },
    { name: "shot-only asset change", change: (assets: ScopedAssets) => { assets[0]!.imagePrompt = "Cannot prove a whole asset belongs to one shot"; } },
  ])("rejects an unauthorized asset catalog $name before changing projections or sending images", async ({ name, change }) => {
    const h = harness({ episodes: 2, stageResult: assetsFixture(change) }), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, "asset_catalog")!;
    expect(before.state).toBe("WAITING_EXTERNAL_VIDEO");
    const images = h.image.mock.calls.length, sends = h.send.mock.calls.length;
    const currentIds = before.artifacts.filter(a => a.current).map(a => a.id);
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "assets", instruction: "只修改第一场的资产，保留其余定义。",
      scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: name === "shot-only asset change" ? ["shot_1"] : [] } });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    const candidates = after.artifacts.filter(a => a.kind === "asset_catalog" && a.generation === after.generation);
    expect(after.state).toBe("NEEDS_ATTENTION"); expect(candidates).toHaveLength(3);
    expect(candidates.every(a => !a.current && a.validation.status === "failed" && a.validation.checks.some(c => c.code === "ASSET_LOCAL_SCOPE" && !c.passed))).toBe(true);
    expect(after.artifacts.filter(a => a.current).map(a => a.id)).toEqual(currentIds);
    expect(after.artifacts.some(a => a.kind === "asset_definition" && a.generation === after.generation)).toBe(false);
    expect(h.image).toHaveBeenCalledTimes(images);
    const attempted = h.send.mock.calls.slice(sends); expect(attempted).toHaveLength(3);
    expect(attempted.every(c => c[0].stage === "assets" && c[2] === "text")).toBe(true);
    expect(attempted[0]![0].operation.dependencies).toContainEqual({ artifactId: original.id, contentHash: original.contentHash });
    expect(JSON.parse(attempted[0]![1].user).sources).toContainEqual(expect.objectContaining({ id: original.id, key: "asset_catalog", content: original.content }));
    await expect(h.service.acceptArtifact(h.projectId, run.id, candidates[0]!.id, { expectedVersion: after.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidates[0]!.contentHash })).rejects.toMatchObject({ code: "FILM_VALIDATION_REQUIRED" });
    if (name === "outside change") {
      const inherited = structuredClone(after); inherited.artifacts = inherited.artifacts.filter(a => a.kind !== "asset_catalog");
      const validation = await h.executor.validateArtifact({ run: inherited, stage: "assets", artifacts: inherited.artifacts, instruction: inherited.rework!.instruction },
        { key: "asset_catalog", kind: "asset_catalog", content: candidates[0]!.content, scope: inherited.rework!.scope });
      expect(validation.checks.find(c => c.code === "ASSET_LOCAL_SCOPE")?.passed).toBe(false);
    }
  });
  it.each(["single-scene", "all-episodes"] as const)("executes a valid %s asset rework while keeping other definitions and images unchanged", async (mode) => {
    const h = harness({ episodes: 2, stageResult: assetsFixture((assets, request) => {
      if (mode === "single-scene" && request.run.rework?.scope.sceneIds.includes("scene_3")) assets[1]!.imagePrompt = "Updated second episode reference";
      else if (mode === "single-scene") { assets[0]!.imagePrompt = "Updated selected reference"; assets.push({ ...assets[0]!, assetId: "local_new" }); }
      else assets[3]!.imagePrompt = "Updated globally authorized reference";
    }) }), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, "asset_catalog")!;
    const untouched = mode === "single-scene" ? ["outside_ref", "shared_ref", "global_ref"] : ["local_ref", "outside_ref", "shared_ref"];
    const keys = untouched.flatMap(id => [`asset_definition:${id}`, `asset_image:${id}`]);
    if (mode === "single-scene") keys.push(...[3, 4].flatMap(n => [`shot:shot_${n}`, `frame:shot_${n}`, `video_prompt:shot_${n}`, `video_package:scene_${n}`]));
    const preserved = keys.map(key => filmFindArtifact(before, key)!.id), images = h.image.mock.calls.length;
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "assets", instruction: "仅改变已授权资产。",
      scope: { episodeNos: mode === "single-scene" ? [1] : [1, 2], sceneIds: mode === "single-scene" ? ["scene_1"] : [], shotIds: [] } });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run, catalog = filmFindArtifact(after, "asset_catalog")!;
    expect(after.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(after.blockers).toEqual([]); expect(catalog.id).not.toBe(original.id);
    expect(catalog.validation.checks.find(c => c.code === "ASSET_LOCAL_SCOPE")?.passed).toBe(true);
    expect(catalog.dependencies.some(r => r.artifactId === original.id)).toBe(false);
    expect(keys.map(key => filmFindArtifact(after, key)?.id)).toEqual(preserved);
    expect(h.image.mock.calls.slice(images).map(c => c[1].assetId)).toEqual(mode === "single-scene" ? ["local_ref", "local_new"] : ["global_ref"]);
    const changed = mode === "single-scene" ? ["local_ref", "local_new"] : ["global_ref"];
    expect(changed.every(id => filmFindArtifact(after, `asset_definition:${id}`)?.generation === after.generation && filmFindArtifact(after, `asset_image:${id}`)?.current)).toBe(true);
    if (mode === "single-scene") {
      const localKeys = ["local_ref", "local_new"].flatMap(id => [`asset_definition:${id}`, `asset_image:${id}`]);
      const localIds = localKeys.map(key => filmFindArtifact(after, key)!.id), submitted = h.image.mock.calls.length;
      await h.service.rework(h.projectId, run.id, { expectedVersion: after.rowVersion, stage: "assets", instruction: "这次只修改第二集第三场的资产。",
        scope: { episodeNos: [2], sceneIds: ["scene_3"], shotIds: [] } });
      await h.drain(run.id); const next = (await h.service.get(h.projectId, run.id)).run;
      expect(next.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(filmFindArtifact(next, "asset_catalog")!.id).not.toBe(catalog.id);
      expect(localKeys.map(key => filmFindArtifact(next, key)?.id)).toEqual(localIds);
      expect(h.image.mock.calls.slice(submitted).map(c => c[1].assetId)).toEqual(["outside_ref"]);
    }
  });
  it("bounds oversized vision evidence to two revisions and preserves paid receipts without adopting a prompt or producing a package", async () => {
    const h = harness({ visionEvidenceLength: 1001 }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run, calls = current.calls.filter(c => c.kind === "vision");
    expect(current.state).toBe("NEEDS_ATTENTION"); expect(current.blockers[0]?.code).toBe("FILM_VISUAL_OUTPUT_INVALID");
    expect(current.stages.find(s => s.key === "cinedance")?.revisionRounds).toBe(2);
    expect(calls).toHaveLength(3); expect(h.send.mock.calls.filter(c => c[2] === "vision")).toHaveLength(3);
    for (const call of calls) expect(call).toMatchObject({ state: "rejected", errorCode: "FILM_VISUAL_OUTPUT_INVALID", providerRequestId: `fixture-${call.id}`,
      checkpoint: { responseModel: "fixture", costStatus: "unknown", usage: { status: "present", totalTokens: 20 } } });
    expect(current.artifacts.some(a => a.kind === "frame" && a.current)).toBe(true);
    expect(current.artifacts.some(a => ["video_prompt", "video_package"].includes(a.kind))).toBe(false);
    await h.service.drive(h.projectId, run.id); expect(h.send.mock.calls.filter(c => c[2] === "vision")).toHaveLength(3);
  });
  it("refuses exchanging two scenes' dialogue even though episode-wide dialogue, scene coverage and timing still match", async () => {
    const h = harness({ swapShotDialogue: true }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.state).toBe("NEEDS_ATTENTION");
    const plans = current.artifacts.filter(a => a.kind === "shot_plan"); expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.current).toBe(false); expect(plan.validation.status).toBe("failed");
      expect(plan.validation.checks.find(c => c.code === "SHOT_DIALOGUE_SCENE")?.passed).toBe(false);
      for (const code of ["SHOT_SCOPE", "SHOT_SCENE_COVERAGE", "SHOT_DIALOGUE", "SHOT_TIMING"])
        expect(plan.validation.checks.find(c => c.code === code)?.passed).toBe(true);
    }
    expect(current.artifacts.some(a => ["shot", "frame", "video_package"].includes(a.kind))).toBe(false);
    expect(h.send.mock.calls.some(c => c[2] === "vision")).toBe(false);
  });
  it.each(["omitted", "invalid-scene"] as const)("refuses a %s silent opening even when all dialogue and the total shot duration are preserved", async (silentOpeningPlan) => {
    const h = harness({ silentOpeningPlan }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.state).toBe("NEEDS_ATTENTION");
    const plans = current.artifacts.filter(a => a.kind === "shot_plan"); expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.current).toBe(false); expect(plan.validation.status).toBe("failed");
      expect(plan.validation.checks.find(c => c.code === "SHOT_SCENE_COVERAGE")?.passed).toBe(false);
      expect(plan.validation.checks.find(c => c.code === "SHOT_SCOPE")?.passed).toBe(silentOpeningPlan === "omitted");
      expect(plan.validation.checks.find(c => c.code === "SHOT_DIALOGUE")?.passed).toBe(true);
      expect(plan.validation.checks.find(c => c.code === "SHOT_TIMING")?.passed).toBe(true);
    }
    expect(filmFindArtifact(current, "screenplay_scene:scene_1")?.content.dialogue).toEqual([]);
    expect(current.artifacts.some(a => ["shot", "frame", "video_package"].includes(a.kind))).toBe(false);
    expect(h.send.mock.calls.some(c => c[2] === "vision")).toBe(false);
  });
  it("includes a silent opening in the adopted shot plan and its completed scene package", async () => {
    const h = harness({ silentOpeningPlan: "covered" }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.blockers).toEqual([]); expect(current.state).toBe("WAITING_EXTERNAL_VIDEO");
    const plan = filmFindArtifact(current, "shot_plan:1")!;
    expect(plan.validation.checks.find(c => c.code === "SHOT_SCENE_COVERAGE")?.passed).toBe(true);
    expect(filmAllShots(current).map(s => s.shot.sceneId)).toEqual(["scene_1", "scene_2"]);
    expect(filmAllShots(current)[0]!.shot.dialogue).toEqual([]);
    const opening = filmFindArtifact(current, "video_package:scene_1")!.content as unknown as FilmPackageManifest;
    expect(opening.shots.map(s => s.shot.shotId)).toEqual(["shot_1"]); expect(opening.shots[0]!.shot.dialogue).toEqual([]);
    expect(filmFindArtifact(current, "video_package:scene_2")).toBeDefined();
  });
  it("creates real stage payloads, exact per-shot sources, image inputs and separate scene packages", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.blockers).toEqual([]); expect(current.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(filmAllShots(current)).toHaveLength(2); expect(current.artifacts.filter(a => a.kind === "screenplay_scene")).toHaveLength(2);
    expect(filmFindArtifact(current, "shot_plan:1")!.validation.checks.find(c => c.code === "SHOT_DIALOGUE_SCENE")?.passed).toBe(true);
    expect(filmFindArtifact(current, "acting:1")!.validation.checks.find(c => c.code === "ACTING_SOURCE")?.passed).toBe(true);
    expect(current.artifacts.filter(a => a.kind === "acting_scene" && a.current).map(a => a.content.sceneId)).toEqual(["scene_1", "scene_2"]);
    expect(h.image).toHaveBeenCalledTimes(3); expect(h.send.mock.calls.filter(c => c[2] === "vision")).toHaveLength(2);
    for (const n of [1, 2]) {
      const prompt = filmFindArtifact(current, `video_prompt:shot_${n}`)!, frame = filmFindArtifact(current, `frame:shot_${n}`)!;
      expect(prompt.content.frameArtifactId).toBe(frame.id); expect(prompt.dependencies.some(d => d.artifactId === frame.id)).toBe(true);
      expect(prompt.content.scriptArtifactId).toBe(filmFindArtifact(current, `screenplay_scene:scene_${n}`)!.id);
      const pkg = filmFindArtifact(current, `video_package:scene_${n}`)!.content as unknown as FilmPackageManifest;
      expect(pkg.shots).toHaveLength(1); expect(pkg.shots[0]!.frameSha256).toBe((frame.content.object as FilmMediaObject).checksumSha256);
    }
    expect(current.artifacts.some(a => a.acceptance === "human_approved")).toBe(false);
  });
  it("regenerates only the selected frame, its prompt and its package without touching another scene", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run;
    const otherKeys = ["frame:shot_2", "video_prompt:shot_2", "video_package:scene_2", "shot:shot_2"];
    const preserved = otherKeys.map(key => filmFindArtifact(before, key)!.id);
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", targetKind: "frame",
      scope: { episodeNos: [], sceneIds: [], shotIds: ["shot_1"] }, instruction: "首帧更明亮" });
    await h.drain(run.id);
    const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(h.image).toHaveBeenCalledTimes(4); expect(h.send.mock.calls.filter(c => c[2] === "vision")).toHaveLength(3);
    expect(otherKeys.map(key => filmFindArtifact(after, key)!.id)).toEqual(preserved);
    expect(filmFindArtifact(after, "frame:shot_1")!.id).not.toBe(filmFindArtifact(before, "frame:shot_1")!.id);
    expect(after.artifacts.find(a => a.id === filmFindArtifact(before, "video_package:scene_1")!.id)!.stale).toBe(true);
    const input = h.image.mock.calls.at(-1)![1];
    expect(input.prompt).toContain("首帧更明亮"); expect(input.prompt).toContain(shot(1).imagePrompt);
    expect(input.prompt).toContain('"shotId":"shot_1"'); expect(input.prompt).toContain('"characterIds":["lin"]');
    expect(input.shot).toMatchObject({ shotId: "shot_1", sceneId: "scene_1", dialogue: scriptScene(1).dialogue });
  });
  it.each(["frame", "planning"] as const)("rebuilds only the proven next-shot continuity prompt after scoped %s rework changes its preceding frame", async mode => {
    const h = harness({ stageResult: (request, value) => {
      const result = continuityShots(request, value);
      if (mode === "planning" && request.stage === "cinedance" && request.run.rework?.stage === "cinedance")
        (result as { shots: FilmShot[] }).shots[0]!.imagePrompt += " 第一镜首帧更明亮。";
      return result;
    } }), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run;
    const oldNext = filmFindArtifact(before, "video_prompt:shot_1b")!, oldFirst = filmFindArtifact(before, "frame:shot_1")!;
    expect(oldNext.dependencies).toContainEqual({ artifactId: oldFirst.id, contentHash: oldFirst.contentHash });
    const untouched = [...(mode === "frame" ? ["shot:shot_1"] : []), "shot:shot_1b", "frame:shot_1b", "frame:shot_1c", "video_prompt:shot_1c", "frame:shot_2", "video_prompt:shot_2", "video_package:scene_2"];
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", ...(mode === "frame" ? { targetKind: "frame" } : {}),
      scope: { episodeNos: [], sceneIds: [], shotIds: ["shot_1"] }, instruction: "只把第一镜首帧调亮，保留其他镜头。" });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", blockers: [], rework: null });
    const first = filmFindArtifact(after, "frame:shot_1")!, next = filmFindArtifact(after, "video_prompt:shot_1b")!;
    expect(first.id).not.toBe(oldFirst.id); expect(next.id).not.toBe(oldNext.id);
    expect(next.dependencies).toContainEqual({ artifactId: first.id, contentHash: first.contentHash });
    for (const field of ["frameArtifactId", "scriptArtifactId", "planningArtifactId", "actingArtifactId"]) expect(next.content[field]).toBe(oldNext.content[field]);
    expect(untouched.map(key => filmFindArtifact(after, key)!.id)).toEqual(untouched.map(key => filmFindArtifact(before, key)!.id));
    expect(h.image.mock.calls.filter(([r]) => r.run.generation > before.generation).map(([, input]) => input.shot?.shotId)).toEqual(["shot_1"]);
    expect(h.send.mock.calls.filter(([r, , kind]) => r.run.generation > before.generation && kind === "vision").map(([r]) => r.operation.metadata?.shotId)).toEqual(["shot_1", "shot_1b"]);
    const firstInput = h.send.mock.calls.find(([r, , kind]) => r.run.generation > before.generation && kind === "vision" && r.operation.metadata?.shotId === "shot_1")![1];
    const nextInput = h.send.mock.calls.find(([r, , kind]) => r.run.generation > before.generation && kind === "vision" && r.operation.metadata?.shotId === "shot_1b")![1];
    expect(JSON.parse(firstInput.user).instruction).toBe("只把第一镜首帧调亮，保留其他镜头。");
    expect(JSON.parse(nextInput.user)).toMatchObject({ instruction: null, continuityUpdateOnly: true });
    expect(nextInput.user).not.toContain("只把第一镜首帧调亮，保留其他镜头。");
    expect(after.calls.find(c => c.generation > before.generation && c.operationKey === "vision:shot_1b")?.operation.metadata?.continuityRefresh)
      .toEqual({ originalInstruction: "只把第一镜首帧调亮，保留其他镜头。", sourcePrompt: { artifactId: oldNext.id, contentHash: oldNext.contentHash } });
    expect(after.calls.some(c => c.errorCode === "FILM_SCOPE_EXCEEDED")).toBe(false);
    expect(filmFindArtifact(after, "video_package:scene_1")!.content.shots).toHaveLength(3);
  });
  it.each(["unrelated-shot", "cross-scene", "changed-own-source", "prompt-only"] as const)("refuses an unproven %s continuity operation before reserving or sending it", async (mode) => {
    const h = harness({ stageResult: continuityShots }), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, plan = h.executor.plan.bind(h.executor);
    vi.spyOn(h.executor, "plan").mockImplementation(async context => {
      const operation = await plan(context);
      if (mode === "prompt-only" && context.run.generation > before.generation && operation.operationKey.startsWith("package:"))
        return structuredClone(before.calls.find(c => c.operationKey === "vision:shot_1b")!.operation);
      if (context.run.generation <= before.generation || operation.kind !== "vision" || operation.metadata?.shotId !== "shot_1b") return operation;
      if (mode === "changed-own-source") {
        const previous = filmFindArtifact(context.run, "screenplay_scene:scene_1")!, wrong = filmFindArtifact(context.run, "screenplay_scene:scene_2")!;
        return { ...operation, dependencies: operation.dependencies!.map(ref => ref.artifactId === previous.id ? { artifactId: wrong.id, contentHash: wrong.contentHash } : ref) };
      }
      const shotId = mode === "unrelated-shot" ? "shot_1c" : "shot_2";
      return { ...operation, operationKey: `vision:${shotId}`, metadata: { ...operation.metadata, shotId } };
    });
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", targetKind: mode === "prompt-only" ? "video_prompt" : "frame",
      scope: { episodeNos: [], sceneIds: [], shotIds: ["shot_1"] }, instruction: "调整第一镜首帧。" });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after).toMatchObject({ state: "NEEDS_ATTENTION", blockers: [{ code: "FILM_SCOPE_EXCEEDED" }] });
    expect(after.calls.filter(c => c.generation > before.generation).map(c => c.operationKey)).toEqual([...(mode === "prompt-only" ? [] : ["frame:shot_1"]), "vision:shot_1"]);
    expect(h.send.mock.calls.filter(([r, , kind]) => r.run.generation > before.generation && kind === "vision").map(([r]) => r.operation.metadata?.shotId)).toEqual(["shot_1"]);
    for (const key of ["frame:shot_1b", "frame:shot_1c", "video_prompt:shot_1c", "video_prompt:shot_2", "video_package:scene_2"])
      expect(filmFindArtifact(after, key)!.id).toBe(filmFindArtifact(before, key)!.id);
  });
  it.each(["scope", "dependencies"] as const)("does not extend continuity authorization to a returned prompt with forged %s", async (field) => {
    const h = harness({ stageResult: continuityShots }), { run } = await h.start({ policy: { allowUnpricedCalls: true, maxCalls: 80, maxRevisionRounds: 0 } }); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, execute = h.executor.execute.bind(h.executor);
    vi.spyOn(h.executor, "execute").mockImplementation(async request => {
      const result = await execute(request);
      if (request.run.generation <= before.generation || request.operation.metadata?.shotId !== "shot_1b" || result.outcome !== "answered") return result;
      const prompt = result.artifacts[0]!;
      if (field === "scope") prompt.scope!.shotIds.push("shot_2");
      else prompt.dependencies = prompt.dependencies!.filter(ref => ref.artifactId !== filmFindArtifact(request.run, "frame:shot_1")!.id);
      return result;
    });
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", targetKind: "frame",
      scope: { episodeNos: [], sceneIds: [], shotIds: ["shot_1"] }, instruction: "调整第一镜首帧。" });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.state).toBe("NEEDS_ATTENTION"); expect(after.calls.at(-1)?.errorCode).toBe("FILM_SCOPE_EXCEEDED");
    expect(filmFindArtifact(after, "video_prompt:shot_1b")).toBeUndefined();
    expect(after.artifacts.some(a => a.kind === "video_prompt" && a.scope.shotIds.includes("shot_1b") && a.generation > before.generation)).toBe(false);
    expect(h.send.mock.calls.filter(([r, , kind]) => r.run.generation > before.generation && kind === "vision" && r.operation.metadata?.shotId === "shot_1b")).toHaveLength(1);
    expect(filmFindArtifact(after, "video_prompt:shot_2")!.id).toBe(filmFindArtifact(before, "video_prompt:shot_2")!.id);
  });
  it("regenerates a prompt with current image bytes and sends no image generation", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, imageId = filmFindArtifact(before, "frame:shot_1")!.id;
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "cinedance", targetKind: "video_prompt",
      scope: { episodeNos: [], sceneIds: [], shotIds: ["shot_1"] }, instruction: "镜头运动更慢" });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(h.image).toHaveBeenCalledTimes(3);
    expect(filmFindArtifact(after, "video_prompt:shot_1")!.content.frameArtifactId).toBe(imageId);
    const input = h.send.mock.calls.at(-1)![1], visual = JSON.parse(input.user);
    expect(visual).toMatchObject({ instruction: "镜头运动更慢", shot: { shotId: "shot_1" }, script: { sceneId: "scene_1" }, acting: { sceneId: "scene_1" },
      firstImageRole: "current-shot-first-frame", scope: { shotIds: ["shot_1"] } });
    expect(input.images?.[0]?.base64.length).toBeGreaterThan(0);
  });
  it("executes the complete stage contracts separately for two episodes and keeps globally distinct scene/shot/dialogue identities", async () => {
    const h = harness({ episodes: 2 }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.blockers).toEqual([]); expect(current.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(filmAllShots(current)).toHaveLength(4); expect(h.image).toHaveBeenCalledTimes(5);
    expect(h.send.mock.calls.filter(c => c[2] === "vision")).toHaveLength(4);
    expect(current.callsUsed).toBe(h.image.mock.calls.length + h.send.mock.calls.length);
    for (const episodeNo of [1, 2]) {
      for (const kind of ["treatment", "screenplay", "acting", "shot_plan"]) expect(filmFindArtifact(current, `${kind}:${episodeNo}`)?.scope.episodeNos).toEqual([episodeNo]);
      expect(h.send.mock.calls.filter(c => c[0].stage === "screenplay" && c[0].operation.metadata?.episodeNo === episodeNo)).toHaveLength(2);
    }
    expect(new Set(filmAllShots(current).flatMap(s => s.shot.dialogue.map(l => l.lineId))).size).toBe(4);
    expect(current.stages.every(s => s.state === "complete" || s.state === "skipped")).toBe(true);
  });
  it("changes a selected scene in one episode while preserving other scene projections, frames and packages", async () => {
    const h = harness({ episodes: 2 }), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run;
    const keys = [2, 3, 4].flatMap(n => [`screenplay_scene:scene_${n}`, `acting_scene:scene_${n}`, `shot:shot_${n}`, `frame:shot_${n}`, `video_prompt:shot_${n}`, `video_package:scene_${n}`]);
    const preserved = keys.map(key => filmFindArtifact(before, key)!.id);
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "screenplay", instruction: "第一场把信放入口袋，保留其他场次。",
      scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: [] } });
    await h.drain(run.id); const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(keys.map(key => filmFindArtifact(after, key)?.id)).toEqual(preserved);
    expect(filmFindArtifact(after, "screenplay_scene:scene_1")?.content.action).toContain("口袋");
    expect(filmFindArtifact(after, "frame:shot_1")!.id).not.toBe(filmFindArtifact(before, "frame:shot_1")!.id);
    expect(h.image.mock.calls.filter(c => c[1].shot?.shotId === "shot_1")).toHaveLength(2);
    expect(h.image.mock.calls.filter(c => c[1].shot && c[1].shot.shotId !== "shot_1")).toHaveLength(3);
    expect(filmFindArtifact(after, "screenplay:2")?.id).toBe(filmFindArtifact(before, "screenplay:2")!.id);
  });
  it("preserves author-script bytes through extraction, independent review and adopted screenplay", async () => {
    const h = harness(), original = "\uFEFF第一场\r\n  林：这封信是第1封。\r\n\n第二场\n林：这封信是第2封。  \n";
    const { run } = await h.start({ entry: "script", authorScript: original, idea: "" }); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.blockers).toEqual([]); expect(current.state).toBe("WAITING_EXTERNAL_VIDEO");
    for (const kind of ["author_script", "screenplay_candidate", "screenplay"]) {
      const artifact = current.artifacts.find(a => a.kind === kind && a.current)!;
      expect(Buffer.from(String(artifact.content.body))).toEqual(Buffer.from(original));
      expect(artifact.humanApproval).toBeUndefined();
    }
    const scenes = filmFindArtifact(current, "screenplay:1")!.content.scenes as Array<{ sourceExcerpt: string; dialogue: Array<{ text: string }> }>;
    expect(scenes.every(s => original.includes(s.sourceExcerpt) && s.dialogue.every(l => s.sourceExcerpt.includes(l.text)))).toBe(true);
  });
  it.each([
    ["continue", 1, 2], ["rework", 1, 2], ["continue", 2, 1], ["rework", 2, 1],
  ] as const)("rejects a new %s from %i to %i episodes before persistence, freezing or any supplier call", async (entry, sourceCount, successorCount) => {
    const h = harness({ episodes: sourceCount }), { run } = await h.start(); await h.drain(run.id);
    const source = (await h.service.get(h.projectId, run.id)).run;
    expect(source.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(source.blockers).toEqual([]);
    for (const stage of ["treatment", "screenplay", "assets", "acting"] as const) expect(source.stages.find(s => s.key === stage)?.state).toBe("complete");
    expect(filmFindArtifact(source, "asset_catalog")?.current).toBe(true);
    const create = vi.spyOn(h.store, "create"); h.send.mockClear(); h.image.mockClear(); h.modelFreeze.mockClear(); h.mediaFreeze.mockClear();
    await expect(h.start({ entry, sourceRunId: run.id, settings: { episodeSeconds: 20, episodeCount: successorCount }, scope: { episodeNos: [1] },
      sourceArtifacts: source.artifacts.filter(a => a.current && !a.stale && (FILM_REUSABLE_KINDS as readonly string[]).includes(a.kind))
        .map(a => ({ artifactId: a.id, contentHash: a.contentHash })) })).rejects.toMatchObject({ code: "FILM_SOURCE_SETTINGS_MISMATCH",
      message: expect.stringContaining("恢复来源设置") });
    expect(h.store.runs.size).toBe(1); expect(create).not.toHaveBeenCalled();
    expect(h.modelFreeze).not.toHaveBeenCalled(); expect(h.mediaFreeze).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled(); expect(h.image).not.toHaveBeenCalled();
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(source);
  });
  it.each(["duration", "style", "worldbuilding"] as const)("rejects changed %s when inheriting completed plans and frames without creating or charging a successor", async mode => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const source = (await h.service.get(h.projectId, run.id)).run, image = filmFindArtifact(source, "frame:shot_1")!;
    expect(source.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(filmAllShots(source).reduce((sum, s) => sum + s.shot.durationMs, 0)).toBe(20000);
    const create = vi.spyOn(h.store, "create"); h.send.mockClear(); h.image.mockClear(); h.modelFreeze.mockClear(); h.mediaFreeze.mockClear();
    await expect(h.start({ entry: "continue", sourceRunId: source.id, settings: { ...source.input.settings,
      ...(mode === "duration" ? { episodeSeconds: 30 } : mode === "style" ? { style: "水彩动画" } : {}) },
      policy: { ...source.input.policy, ...(mode === "worldbuilding" ? { includeWorldbuilding: true } : {}) },
      sourceArtifacts: source.artifacts.filter(a => a.current && !a.stale && (FILM_REUSABLE_KINDS as readonly string[]).includes(a.kind))
        .map(a => ({ artifactId: a.id, contentHash: a.contentHash })) })).rejects.toMatchObject({ code: "FILM_SOURCE_SETTINGS_MISMATCH" });
    expect(h.store.runs.size).toBe(1); expect(create).not.toHaveBeenCalled(); expect(h.modelFreeze).not.toHaveBeenCalled(); expect(h.mediaFreeze).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled(); expect(h.image).not.toHaveBeenCalled(); expect((await h.service.get(h.projectId, run.id)).run).toEqual(source);
    expect(filmFindArtifact(source, "frame:shot_1")?.contentHash).toBe(image.contentHash);
  });
  it("reuses inherited images while rebuilding configuration, image-aware prompts and package references for the new run", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const source = (await h.service.get(h.projectId, run.id)).run, sourceImage = filmFindArtifact(source, "frame:shot_1")!;
    const next = await h.start({ entry: "continue", sourceRunId: run.id, policy: { maxCalls: 40, allowUnpricedCalls: true, autoPostprocess: false, audioPolicy: "preserve-original" }, sourceArtifacts: source.artifacts
      .filter(a => a.current && !a.stale && (FILM_REUSABLE_KINDS as readonly string[]).includes(a.kind)).map(a => ({ artifactId: a.id, contentHash: a.contentHash })) });
    await h.drain(next.run.id); const continued = (await h.service.get(h.projectId, next.run.id)).run;
    expect(continued.blockers).toEqual([]); expect(continued.state).toBe("WAITING_EXTERNAL_VIDEO");
    const image = filmFindArtifact(continued, "frame:shot_1")!, prompt = filmFindArtifact(continued, "video_prompt:shot_1")!;
    expect(image.contentHash).toBe(sourceImage.contentHash); expect(image.id).not.toBe(sourceImage.id);
    expect(prompt.content.frameArtifactId).toBe(image.id); expect(h.image).toHaveBeenCalledTimes(3);
    expect(continued.input.policy).toMatchObject({ maxCalls: 40, autoPostprocess: false, audioPolicy: "preserve-original" });
    expect(prompt.content.audioPolicy).toBe("preserve-original");
    expect(filmFindArtifact(continued, "configuration")?.source).toBe("generated");
    expect((filmFindArtifact(continued, "video_package:scene_1")!.content as unknown as FilmPackageManifest).runId).toBe(continued.id);
  });
  it("classifies missing source-image bytes as definitely unsent and never calls a vision supplier", async () => {
    const h = harness({ readFailure: true }), { run } = await h.start(); await h.drain(run.id);
    const current = (await h.service.get(h.projectId, run.id)).run;
    expect(current.state).toBe("NEEDS_ATTENTION"); expect(current.calls.at(-1)).toMatchObject({ kind: "vision", state: "rejected", errorCode: "FILM_NOT_SENT", checkpoint: { reasonCode: "FILM_IMAGE_SOURCE_UNAVAILABLE" } });
    expect(h.send.mock.calls.filter(c => c[2] === "vision")).toEqual([]); expect(current.callsUsed).toBe(h.image.mock.calls.length + h.send.mock.calls.length);
  });
  it("runs manual acceptance through all creative outputs without asking a person to approve internal configuration", async () => {
    const h = harness(), { run } = await h.start({ policy: { autoAccept: false, allowUnpricedCalls: true, maxCalls: 80 } });
    await h.drain(run.id);
    let current = (await h.service.get(h.projectId, run.id)).run;
    const config = filmFindArtifact(current, "configuration")!;
    expect(config).toMatchObject({ current: true, acceptance: "validated", adoption: { mode: "configuration-lock" } });
    expect(config.humanApproval).toBeUndefined();
    for (let steps = 0; steps < 30 && current.state !== "WAITING_EXTERNAL_VIDEO"; steps++) {
      expect(current.state).toBe("NEEDS_ATTENTION");
      const pending = current.artifacts.filter(a => !a.current && !a.stale && !a.adoption && a.validation.status === "passed");
      expect(pending.length).toBeGreaterThan(0); expect(pending.some(a => a.kind === "configuration")).toBe(false);
      for (const candidate of pending) {
        const previous = current.artifacts.find(a => a.key === candidate.key && a.stage === candidate.stage && a.current);
        current = (await h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: current.rowVersion,
          expectedCurrentArtifactId: previous?.id ?? null, contentHash: candidate.contentHash })).run;
      }
      await h.service.resume(h.projectId, run.id, { expectedVersion: current.rowVersion }); await h.drain(run.id);
      current = (await h.service.get(h.projectId, run.id)).run;
    }
    expect(current.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(current.artifacts.filter(a => a.current && a.kind !== "configuration").every(a => a.acceptance === "human_approved")).toBe(true);
    expect(filmFindArtifact(current, "configuration")!.adoption?.mode).toBe("configuration-lock");
  });
  it("reschedules an interrupted unadopted shot plan after manually adopting an earlier edited screenplay", async () => {
    const h = harness(), { run } = await h.start({ policy: { autoAccept: false, allowUnpricedCalls: true, maxCalls: 80 } }); await h.drain(run.id);
    let current = (await h.service.get(h.projectId, run.id)).run;
    for (let step = 0; step < 25 && current.currentStage !== "cinedance"; step++) current = await approveCurrentStage(h, current);
    expect(current).toMatchObject({ currentStage: "cinedance", state: "NEEDS_ATTENTION" });
    expect(current.stages.find(s => s.key === "cinedance")?.state).toBe("running");
    const pendingPlan = current.artifacts.find(a => a.kind === "shot_plan" && !a.adoption)!;
    expect(pendingPlan).toMatchObject({ current: false, stale: false, validation: { status: "passed" } });
    const priorCall = structuredClone(current.calls.find(c => c.artifactIds.includes(pendingPlan.id))!);
    const script = filmFindArtifact(current, "screenplay:1")!, unchangedScene = filmFindArtifact(current, "screenplay_scene:scene_2")!.id;
    const content = structuredClone(script.content) as { body: string; scenes: Array<{ action: string }> };
    content.body += "\n林把信放入口袋。"; content.scenes[0]!.action += "林把信放入口袋。";
    current = (await h.service.reviseArtifact(h.projectId, run.id, script.id, { expectedVersion: current.rowVersion, content })).run;
    const edited = current.artifacts.at(-1)!;
    current = (await h.service.acceptArtifact(h.projectId, run.id, edited.id, { expectedVersion: current.rowVersion,
      expectedCurrentArtifactId: script.id, contentHash: edited.contentHash })).run;
    expect(current).toMatchObject({ currentStage: "screenplay", state: "NEEDS_ATTENTION" });
    expect(current.stages.find(s => s.key === "cinedance")?.state).toBe("pending");
    expect(current.stages.find(s => s.key === "worldbuilding")?.state).toBe("skipped");
    expect(current.stages.find(s => s.key === "synopsis")?.state).toBe("complete");
    expect(current.calls.find(c => c.id === priorCall.id)).toEqual(priorCall);
    const screenplayCalls = h.send.mock.calls.filter(([r]) => r.stage === "screenplay").length;
    await h.service.resume(h.projectId, run.id, { expectedVersion: current.rowVersion }); await h.drain(run.id);
    current = (await h.service.get(h.projectId, run.id)).run;
    for (let step = 0; step < 35 && current.state !== "WAITING_EXTERNAL_VIDEO"; step++) current = await approveCurrentStage(h, current);
    expect(current).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", currentStage: null, blockers: [] });
    expect(current.stages.every(s => s.state === "complete" || s.state === "skipped")).toBe(true);
    expect(filmFindArtifact(current, "screenplay:1")!.id).toBe(edited.id);
    expect(filmFindArtifact(current, "screenplay_scene:scene_2")!.id).toBe(unchangedScene);
    expect(current.artifacts.find(a => a.id === pendingPlan.id)).toMatchObject({ current: false, stale: true, adoption: null });
    expect(current.calls.find(c => c.id === priorCall.id)).toEqual(priorCall);
    expect(filmFindArtifact(current, "shot_plan:1")!.id).not.toBe(pendingPlan.id);
    expect(h.send.mock.calls.filter(([r]) => r.stage === "screenplay")).toHaveLength(screenplayCalls);
    expect(current.calls.some(c => c.errorCode === "FILM_EPISODES_INCOMPLETE")).toBe(false);
  });
  it("requeues an interrupted unadopted shot plan when an earlier screenplay is explicitly reworked", async () => {
    const h = harness(), { run } = await h.start({ policy: { autoAccept: false, allowUnpricedCalls: true, maxCalls: 80 } }); await h.drain(run.id);
    let current = (await h.service.get(h.projectId, run.id)).run;
    for (let step = 0; step < 25 && current.currentStage !== "cinedance"; step++) current = await approveCurrentStage(h, current);
    expect(current).toMatchObject({ currentStage: "cinedance", state: "NEEDS_ATTENTION" });
    expect(current.stages.find(s => s.key === "cinedance")?.state).toBe("running");
    const pendingPlan = current.artifacts.find(a => a.kind === "shot_plan" && !a.adoption)!, unchangedScene = filmFindArtifact(current, "screenplay_scene:scene_2")!;
    expect(pendingPlan).toMatchObject({ current: false, stale: false, validation: { status: "passed" } });
    const priorCall = structuredClone(current.calls.find(c => c.artifactIds.includes(pendingPlan.id))!), screenplayCalls = h.send.mock.calls.filter(([r]) => r.stage === "screenplay").length;
    const request = { expectedVersion: current.rowVersion, stage: "screenplay", instruction: "第一场把信放入口袋，保留其他场次。", scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: [] } };
    await expect(h.service.rework(h.projectId, run.id, { ...request, scope: {} })).rejects.toMatchObject({ code: "FILM_SCOPE_REQUIRED" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(current);
    current = (await h.service.rework(h.projectId, run.id, request)).run;
    expect(current).toMatchObject({ currentStage: "screenplay", state: "RUNNING", rework: { scope: request.scope } });
    expect(current.stages.find(s => s.key === "cinedance")?.state).toBe("pending");
    expect(current.stages.find(s => s.key === "synopsis")?.state).toBe("complete");
    expect(current.stages.find(s => s.key === "worldbuilding")?.state).toBe("skipped");
    expect(current.calls.find(c => c.id === priorCall.id)).toEqual(priorCall);
    expect(current.artifacts.find(a => a.id === pendingPlan.id)).toEqual(pendingPlan);
    await h.drain(run.id); current = (await h.service.get(h.projectId, run.id)).run;
    for (let step = 0; step < 35 && current.state !== "WAITING_EXTERNAL_VIDEO"; step++) current = await approveCurrentStage(h, current);
    expect(current).toMatchObject({ state: "WAITING_EXTERNAL_VIDEO", currentStage: null, blockers: [] });
    expect(current.stages.every(s => s.state === "complete" || s.state === "skipped")).toBe(true);
    expect(filmFindArtifact(current, "screenplay_scene:scene_1")?.content.action).toContain("口袋");
    expect(filmFindArtifact(current, "screenplay_scene:scene_2")).toEqual(unchangedScene);
    expect(current.artifacts.find(a => a.id === pendingPlan.id)).toMatchObject({ current: false, stale: true, adoption: null });
    expect(current.calls.find(c => c.id === priorCall.id)).toEqual(priorCall);
    expect(filmFindArtifact(current, "shot_plan:1")!.id).not.toBe(pendingPlan.id);
    expect(h.send.mock.calls.filter(([r]) => r.stage === "screenplay")).toHaveLength(screenplayCalls + 2);
    expect(h.send.mock.calls.filter(([r, , kind]) => r.stage === "cinedance" && kind === "text")).toHaveLength(2);
    expect(current.calls.some(c => c.errorCode === "FILM_EPISODES_INCOMPLETE")).toBe(false);
  });
  it("does not move an interrupted stage, rework or adopt an earlier edit while its original request remains UNKNOWN", async () => {
    const h = harness(), { run } = await h.start({ policy: { autoAccept: false, allowUnpricedCalls: true, maxCalls: 80 } }); await h.drain(run.id);
    let current = (await h.service.get(h.projectId, run.id)).run;
    for (let step = 0; step < 25 && current.currentStage !== "acting"; step++) current = await approveCurrentStage(h, current);
    const send = h.send.getMockImplementation()!;
    h.send.mockImplementation(async (request, input, kind) => request.stage === "cinedance" && kind === "text"
      ? { outcome: "unknown", content: null, errorCode: "LOST_RECEIPT", providerRequestId: "original-shot-plan", responseModel: null,
        usage: { status: "unknown", inputTokens: null, outputTokens: null, totalTokens: null } }
      : send(request, input, kind));
    current = await approveCurrentStage(h, current);
    expect(current).toMatchObject({ currentStage: "cinedance", state: "NEEDS_ATTENTION" }); expect(current.calls.at(-1)?.state).toBe("unknown");
    const script = filmFindArtifact(current, "screenplay:1")!, content = structuredClone(script.content) as { body: string; scenes: Array<{ action: string }> };
    content.body += "\n林把信放入口袋。"; content.scenes[0]!.action += "林把信放入口袋。";
    current = (await h.service.reviseArtifact(h.projectId, run.id, script.id, { expectedVersion: current.rowVersion, content })).run;
    const candidate = current.artifacts.at(-1)!;
    await expect(h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: current.rowVersion,
      expectedCurrentArtifactId: script.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "FILM_REQUEST_UNSETTLED" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(current);
    await expect(h.service.rework(h.projectId, run.id, { expectedVersion: current.rowVersion, stage: "screenplay", instruction: "只调整第一场。",
      scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: [] } })).rejects.toMatchObject({ code: "FILM_REQUEST_UNSETTLED" });
    expect((await h.service.get(h.projectId, run.id)).run).toEqual(current);
  });
  it("saves and adopts a manual screenplay edit, then synchronizes projections without paying to rewrite that adopted script", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, "screenplay:1")!;
    const content = structuredClone(original.content) as { body: string; scenes: Array<{ action: string }> };
    content.scenes[0]!.action += "林把信放入口袋。"; content.body += "\n林把信放入口袋。";
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, original.id, { expectedVersion: before.rowVersion, content })).run;
    const candidate = revision.artifacts.at(-1)!; expect(candidate.current).toBe(false);
    const adopted = (await h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash })).run;
    expect(adopted.currentStage).toBe("screenplay"); expect(adopted.state).toBe("NEEDS_ATTENTION");
    const screenplaySends = h.send.mock.calls.filter(c => c[0].stage === "screenplay").length;
    await h.service.resume(h.projectId, run.id, { expectedVersion: adopted.rowVersion }); await h.drain(run.id);
    const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(filmFindArtifact(after, "screenplay:1")!.id).toBe(candidate.id);
    expect(filmFindArtifact(after, "screenplay_scene:scene_1")?.content.action).toContain("口袋");
    expect(filmFindArtifact(after, "frame:shot_2")!.id).toBe(filmFindArtifact(before, "frame:shot_2")!.id);
    expect(h.send.mock.calls.filter(c => c[0].stage === "screenplay")).toHaveLength(screenplaySends);
  });
  it.each(["synopsis", "characters", "worldbuilding"] as const)("resumes a late manual %s revision from its adopted source and rebuilds stale downstream outputs", async (kind) => {
    const h = harness(), { run } = await h.start({ policy: { maxCalls: 80, allowUnpricedCalls: true, includeWorldbuilding: true } });
    await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, kind)!;
    expect(before.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(before.currentStage).toBeNull();
    const content = structuredClone(original.content);
    if (kind === "synopsis") content.theme = "选择与责任";
    else if (kind === "characters") (content.characters as Array<{ background: string }>)[0]!.background = "守护街坊的便利店店员";
    else (content.rules as string[]).push("收到的信不能转交他人");
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, original.id, { expectedVersion: before.rowVersion, content })).run;
    const candidate = revision.artifacts.at(-1)!;
    expect(candidate.validation.status).toBe("passed"); expect(candidate.current).toBe(false);
    const adopted = (await h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash })).run;
    expect(adopted).toMatchObject({ generation: before.generation + 1, currentStage: kind, state: "NEEDS_ATTENTION", rework: null });
    expect(adopted.stages.find(s => s.key === kind)?.state).toBe("pending");
    expect(adopted.artifacts.find(a => a.id === filmFindArtifact(before, "video_package:scene_1")!.id)?.stale).toBe(true);
    const stageSends = h.send.mock.calls.filter(c => c[0].stage === kind).length;
    const resumed = (await h.service.resume(h.projectId, run.id, { expectedVersion: adopted.rowVersion })).run;
    expect(resumed).toMatchObject({ currentStage: kind, state: "RUNNING", generation: adopted.generation });
    await h.drain(run.id);
    const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(filmFindArtifact(after, kind)!.id).toBe(candidate.id);
    expect(h.send.mock.calls.filter(c => c[0].stage === kind)).toHaveLength(stageSends);
    expect(after.calls.some(c => c.generation === adopted.generation && c.operationKey === `${kind}:complete` && c.state === "answered")).toBe(true);
    for (const key of ["treatment:1", "screenplay:1", "frame:shot_1", "video_package:scene_1"]) {
      expect(filmFindArtifact(after, key)!.id).not.toBe(filmFindArtifact(before, key)!.id);
    }
  });
  it.each(["text", "vision", "image"] as const)("keeps an unqueryable %s receipt UNKNOWN through repeated resume without another supplier send", async (kind) => {
    const h = harness({ unknownKind: kind }), { run } = await h.start(); await h.drain(run.id);
    let current = (await h.service.get(h.projectId, run.id)).run;
    const original = current.calls.at(-1)!;
    expect(original).toMatchObject({ kind, state: "unknown", providerRequestId: `fixture-${original.id}`, checkpoint: null });
    const callCount = current.calls.length, callsUsed = current.callsUsed, sends = h.send.mock.calls.length, images = h.image.mock.calls.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      await h.service.resume(h.projectId, run.id, { expectedVersion: current.rowVersion }); await h.drain(run.id);
      current = (await h.service.get(h.projectId, run.id)).run;
      expect(current.state).toBe("NEEDS_ATTENTION"); expect(current.blockers[0]?.code).toBe("FILM_REQUEST_UNKNOWN");
      expect(current.calls.at(-1)).toMatchObject({ id: original.id, kind, state: "unknown", providerRequestId: original.providerRequestId, errorCode: "FILM_RECEIPT_QUERY_UNAVAILABLE" });
      expect(current.calls).toHaveLength(callCount); expect(current.callsUsed).toBe(callsUsed);
    }
    expect(h.send).toHaveBeenCalledTimes(sends); expect(h.image).toHaveBeenCalledTimes(images); expect(h.poll).not.toHaveBeenCalled();
  });
  it.each([
    { kind: "treatment", key: "treatment:1", field: "scenes", id: "sceneId", projection: "treatment_scene" },
    { kind: "shot_plan", key: "shot_plan:1", field: "shots", id: "shotId", projection: "shot" },
    { kind: "asset_catalog", key: "asset_catalog", field: "assets", id: "assetId", projection: "asset_definition" },
  ])("refuses replacing an adopted or projected $kind identity while permitting additional identities", async ({ kind, key, field, id, projection }) => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, key)!;
    const content = structuredClone(original.content), items = content[field] as Array<Record<string, unknown>>;
    items[0]![id] = `${String(items[0]![id])}_renamed`;
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, original.id, { expectedVersion: before.rowVersion, content })).run;
    const candidate = revision.artifacts.at(-1)!;
    expect(candidate.validation).toMatchObject({ status: "failed", checks: expect.arrayContaining([{ code: "PROJECTION_IDENTITIES", passed: false, message: expect.any(String) }]) });
    expect(candidate.validation.checks.filter(c => c.code !== "PROJECTION_IDENTITIES").every(c => c.passed)).toBe(true);
    await expect(h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "FILM_VALIDATION_REQUIRED" });
    const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(after.artifacts.filter(a => a.current).map(a => a.id)).toEqual(before.artifacts.filter(a => a.current).map(a => a.id));
    // Continuations can inherit independently reusable projections without the aggregate parent. Those identities are locked too.
    const projectedOnly = structuredClone(before); projectedOnly.artifacts = projectedOnly.artifacts.filter(a => a.kind !== kind);
    expect(projectedOnly.artifacts.some(a => a.kind === projection && a.current)).toBe(true);
    const context = { run: projectedOnly, stage: original.stage, artifacts: projectedOnly.artifacts, instruction: null };
    const projectedValidation = await h.executor.validateArtifact(context, { key, kind, content, scope: original.scope });
    expect(projectedValidation.checks.find(c => c.code === "PROJECTION_IDENTITIES")?.passed).toBe(false);
    const added = structuredClone(original.content), additions = added[field] as Array<Record<string, unknown>>;
    // A new trailing shot belongs to the final locked scene, preserving the screenplay order.
    const basis = kind === "shot_plan" ? additions.at(-1)! : additions[0]!;
    const extra = { ...structuredClone(basis), [id]: `${String(basis[id])}_new` };
    if (kind === "shot_plan") Object.assign(extra, { dialogue: [], shotNo: 3, durationMs: 1000 });
    additions.push(extra);
    expect((await h.executor.validateArtifact({ ...context, run: before, artifacts: before.artifacts }, { key, kind, content: added, scope: original.scope })).status).toBe("passed");
  });
  it("refuses removing a shot even when its dialogue and duration are reassigned to a surviving shot", async () => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = filmFindArtifact(before, "shot_plan:1")!;
    const content = structuredClone(original.content) as { shots: ReturnType<typeof shot>[] };
    content.shots[0]!.dialogue.push(...content.shots[1]!.dialogue); content.shots[0]!.durationMs += content.shots[1]!.durationMs; content.shots.pop();
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, original.id, { expectedVersion: before.rowVersion, content })).run;
    const candidate = revision.artifacts.at(-1)!;
    expect(candidate.validation.status).toBe("failed"); expect(candidate.validation.checks.find(c => c.code === "PROJECTION_IDENTITIES")?.passed).toBe(false);
    expect(candidate.validation.checks.find(c => c.code === "SHOT_SCENE_COVERAGE")?.passed).toBe(false);
    expect(candidate.validation.checks.find(c => c.code === "SHOT_DIALOGUE_SCENE")?.passed).toBe(false);
    expect(candidate.validation.checks.filter(c => !["PROJECTION_IDENTITIES", "SHOT_SCENE_COVERAGE", "SHOT_DIALOGUE_SCENE"].includes(c.code)).every(c => c.passed)).toBe(true);
    await expect(h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "FILM_VALIDATION_REQUIRED" });
    expect(filmAllShots((await h.service.get(h.projectId, run.id)).run).map(s => s.shot.shotId)).toEqual(["shot_1", "shot_2"]);
  });
  it.each(["screenplay", "screenplay_candidate"] as const)("refuses a body-only manual edit of %s while leaving the current structured source unchanged", async (kind) => {
    const h = harness(), { run } = await h.start(); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run, original = before.artifacts.find(a => a.kind === kind && a.current)!;
    const sends = h.send.mock.calls.length, content = { ...structuredClone(original.content), body: `${String(original.content.body)}\n林离开便利店。` };
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, original.id, { expectedVersion: before.rowVersion, content })).run, candidate = revision.artifacts.at(-1)!;
    expect(candidate.validation.status).toBe("failed"); expect(candidate.validation.checks.find(c => c.code === "SCREENPLAY_SCENES_UNCHANGED")?.passed).toBe(false);
    await expect(h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: original.id, contentHash: candidate.contentHash })).rejects.toMatchObject({ code: "FILM_VALIDATION_REQUIRED" });
    expect(filmFindArtifact((await h.service.get(h.projectId, run.id)).run, original.key)!.id).toBe(original.id);
    expect(h.send).toHaveBeenCalledTimes(sends);
  });
  it("edits a generated derivative after the author-script rework retires while preserving the immutable original bytes", async () => {
    const h = harness(), original = "\uFEFF第一场\r\n  林：这封信是第1封。\r\n\n第二场\n林：这封信是第2封。  \n";
    const { run } = await h.start({ entry: "script", authorScript: original, idea: "" }); await h.drain(run.id);
    const before = (await h.service.get(h.projectId, run.id)).run;
    for (const key of ["author-script", "screenplay:1"]) {
      const authoritative = filmFindArtifact(before, key)!;
      expect(authoritative.source).toBe("author");
      await expect(h.service.reviseArtifact(h.projectId, run.id, authoritative.id, { expectedVersion: before.rowVersion,
        content: { ...authoritative.content, body: `${original}不能直接覆盖原稿。` } })).rejects.toMatchObject({ code: "FILM_AUTHOR_SCRIPT_READ_ONLY" });
    }
    await h.service.rework(h.projectId, run.id, { expectedVersion: before.rowVersion, stage: "screenplay", instruction: "第一场把信放入口袋。",
      scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: [] } });
    await h.drain(run.id);
    const rewritten = (await h.service.get(h.projectId, run.id)).run, script = filmFindArtifact(rewritten, "screenplay:1")!;
    expect(rewritten.state).toBe("WAITING_EXTERNAL_VIDEO"); expect(rewritten.rework).toBeNull(); expect(script.source).toBe("generated");
    const content = structuredClone(script.content) as { body: string; scenes: Array<{ action: string }> };
    content.scenes[0]!.action += "她抬眼看向门口。"; content.body += "\n她抬眼看向门口。";
    const revision = (await h.service.reviseArtifact(h.projectId, run.id, script.id, { expectedVersion: rewritten.rowVersion, content })).run;
    const candidate = revision.artifacts.at(-1)!;
    expect(candidate.validation.status).toBe("passed"); expect(candidate.source).toBe("generated");
    const adopted = (await h.service.acceptArtifact(h.projectId, run.id, candidate.id, { expectedVersion: revision.rowVersion,
      expectedCurrentArtifactId: script.id, contentHash: candidate.contentHash })).run;
    const screenplaySends = h.send.mock.calls.filter(c => c[0].stage === "screenplay").length;
    await h.service.resume(h.projectId, run.id, { expectedVersion: adopted.rowVersion }); await h.drain(run.id);
    const after = (await h.service.get(h.projectId, run.id)).run;
    expect(after.blockers).toEqual([]); expect(after.state).toBe("WAITING_EXTERNAL_VIDEO");
    expect(filmFindArtifact(after, "screenplay:1")!.id).toBe(candidate.id);
    expect(filmFindArtifact(after, "screenplay_scene:scene_1")!.content.action).toContain("门口");
    expect(Buffer.from(String(filmFindArtifact(after, "author-script")!.content.body))).toEqual(Buffer.from(original));
    expect(h.send.mock.calls.filter(c => c[0].stage === "screenplay")).toHaveLength(screenplaySends);
  });
});
