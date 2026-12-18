import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { filmAdoptArtifact, filmLockConfiguration, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import { filmGenerationUnitSchema, filmProductionStartSchema, filmShotPlanSchema, filmVideoPromptSchema, filmVideoUploadStartSchema, type FilmArtifactDraft, type FilmExecutionRequest, type FilmExecutionResult, type FilmOperationPlan, type FilmPackageManifest, type FilmShot } from "@ai-drama/contracts";
import { DefaultFilmProductionExecutor, filmAllShots, type FilmMediaPort, type FilmModelPort } from "./film-production-executor";
import { filmScreenplaySchema, filmVisionAnswerSchema } from "./film-production-prompts";
import { filmFrameMatchesAspectRatio } from "./film-media-io";

function harness(kind: FilmOperationPlan["kind"], checkpoint: Record<string, unknown> | null, providerRequestId: string | null = "original-request") {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "回执恢复", policy: { allowUnpricedCalls: true } }) });
  const stage = kind === "tts" || kind === "video" || kind === "compose" ? "postprocess" : "cinedance";
  const operation: FilmOperationPlan = { operationKey: "original-operation", kind, dependencies: [] };
  if (kind === "video") {
    Object.assign(run.input.policy, { autoVideo: true, allowUnpricedCalls: false, maximumAmount: "10" });
    Object.assign(operation, { maximumAmount: "1", currency: "CNY" });
  }
  const call = filmNewCall(run, stage, operation, new Date().toISOString());
  Object.assign(call, { state: "pending", providerRequestId, checkpoint });
  const request: FilmExecutionRequest = { run, stage, operation, call, artifacts: [], instruction: null };
  const poll = vi.fn(async (original: FilmExecutionRequest): Promise<FilmExecutionResult> => ({ outcome: "pending", providerRequestId: original.call.providerRequestId!, checkpoint: original.call.checkpoint! }));
  const unused = vi.fn(async () => { throw new Error("No supplier generation is allowed during receipt recovery"); });
  const models: FilmModelPort = { ready: unused, freeze: unused, send: unused };
  const media: FilmMediaPort = { ready: unused, freeze: unused, quote: unused, image: unused, speech: unused, compose: unused, readImage: unused, poll };
  return { executor: new DefaultFilmProductionExecutor(models, media), request, poll, unused };
}

describe("film executor receipt dispatch", () => {
  it("keeps local validation while the archive has neither paid execution nor polling", async () => {
    const archived = DefaultFilmProductionExecutor.archiveOnly();
    const h = harness("image", { schema: "ads.film-provider-receipt.v1", kind: "image" });
    expect(await archived.ready()).toMatchObject({ ready: false });
    expect(archived.poll).toBeUndefined();
    await expect(archived.plan(h.request)).rejects.toMatchObject({ code: "FILM_DISABLED" });
    await expect(archived.execute(h.request)).rejects.toMatchObject({ code: "FILM_DISABLED" });
    const invalid: FilmArtifactDraft = { key: "screenplay:1", kind: "screenplay", content: {}, validation: { status: "not_checked", checks: [] } };
    await expect(archived.validateArtifact!(h.request, invalid)).resolves.toMatchObject({ status: "failed" });
  });
  it.each(["text", "vision", "local", "compose"] as const)("preserves an unsupported %s request as UNKNOWN even when it carries a media-looking checkpoint", async (kind) => {
    const h = harness(kind, { schema: "ads.film-provider-receipt.v1", kind: "image" });
    await expect(h.executor.poll(h.request)).resolves.toMatchObject({ outcome: "unknown", code: "FILM_RECEIPT_QUERY_UNAVAILABLE", providerRequestId: "original-request" });
    expect(h.poll).not.toHaveBeenCalled(); expect(h.unused).not.toHaveBeenCalled();
  });
  it.each(["image", "tts"] as const)("queries only the saved %s receipt with a matching checkpoint", async (kind) => {
    const h = harness(kind, { schema: "ads.film-provider-receipt.v1", kind, configuration: { version: "frozen" } });
    await expect(h.executor.poll(h.request)).resolves.toEqual({ outcome: "pending", providerRequestId: "original-request", checkpoint: h.request.call.checkpoint });
    expect(h.poll).toHaveBeenCalledExactlyOnceWith(h.request); expect(h.unused).not.toHaveBeenCalled();
  });
  it.each(["image", "tts"] as const)("keeps %s UNKNOWN when its checkpoint is missing, mismatched or incomplete", async (kind) => {
    for (const checkpoint of [null, { schema: "different", kind }, { schema: "ads.film-provider-receipt.v1", kind: kind === "image" ? "tts" : "image" }]) {
      const h = harness(kind, checkpoint);
      await expect(h.executor.poll(h.request)).resolves.toMatchObject({ outcome: "unknown", providerRequestId: "original-request" });
      expect(h.poll).not.toHaveBeenCalled(); expect(h.unused).not.toHaveBeenCalled();
    }
    const noId = harness(kind, { schema: "ads.film-provider-receipt.v1", kind }, null);
    await expect(noId.executor.poll(noId.request)).resolves.toMatchObject({ outcome: "unknown" });
    expect(noId.poll).not.toHaveBeenCalled(); expect(noId.unused).not.toHaveBeenCalled();
  });
});

const visionAnswer = { observedImage: "A person stands in the room.", continuityEvidence: ["The same blue coat is visible."], conflicts: [], text: "Keep the person and blue coat while moving the camera slowly." };
const visionLimits = [
  { field: "observedImage", maximum: 4000, array: false },
  { field: "continuityEvidence", maximum: 1000, array: true },
  { field: "conflicts", maximum: 1000, array: true },
  { field: "text", maximum: 12000, array: false },
] as const;
function visionHarness(response: Record<string, unknown>, { sceneId = "scene1", shotCount = 1, durationMs = 10000 } = {}) {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "Vision contract", policy: { allowUnpricedCalls: true } }) });
  const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "Controlled source fixture" }] };
  const adopt = (draft: FilmArtifactDraft, stage: FilmExecutionRequest["stage"] = "cinedance") => {
    const artifact = filmMakeArtifact(run, stage, draft, new Date().toISOString()); run.artifacts.push(artifact);
    if (artifact.kind === "configuration") filmLockConfiguration(run, artifact.id, new Date().toISOString());
    else filmAdoptArtifact(run, artifact.id, null, "policy_accepted"); return artifact;
  };
  adopt({ key: "configuration", kind: "configuration", content: { models: {}, media: {}, skillVersion: run.skillVersion, videoMode: "external-upload" }, validation }, "synopsis");
  const shot: FilmShot = { shotId: "shot1", sceneId, episodeNo: 1, shotNo: 1, title: "Opening", purpose: "Establish the room", durationMs,
    imagePrompt: "A person in a blue coat stands in a room", action: "The person turns", camera: "Static medium shot", environment: "Daylight", characterIds: [], dialogue: [] };
  const shots = Array.from({ length: shotCount }, (_, i) => ({ ...shot, shotId: `shot${i + 1}`, shotNo: i + 1 }));
  const plan = adopt({ key: "shot_plan:1", kind: "shot_plan", content: filmShotPlanSchema.parse({ shots }), validation });
  for (const value of shots) adopt({ key: `shot:${value.shotId}`, kind: "shot", content: { ...value }, validation });
  const script = adopt({ key: "screenplay:1", kind: "screenplay", content: { body: "A person turns in a room." }, validation }, "screenplay");
  const acting = adopt({ key: "acting:1", kind: "acting", content: { body: "Turn slowly." }, validation }, "acting");
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAABIAAAAgCAIAAACQHr+mAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAHUlEQVR4nGNgYPhHFhrVNqptVNuotlFto9oGsTYAxlY7nxcyWtQAAAAASUVORK5CYII=", image = Buffer.from(base64, "base64");
  const frames = shots.map(value => adopt({ key: `frame:${value.shotId}`, kind: "frame", content: { shotId: value.shotId, object: { objectKey: "fixture/first-frame.png", mimeType: "image/png",
    checksumSha256: createHash("sha256").update(image).digest("hex"), byteSize: image.length, width: 18, height: 32 } }, validation }));
  const frame = frames[0]!;
  const send = vi.fn<FilmModelPort["send"]>(async (_context, request, kind) => {
    expect(kind).toBe("vision"); expect(request.images?.[0]?.base64).toBe(base64);
    return { outcome: "answered", content: JSON.stringify(response), providerRequestId: "vision-receipt", responseModel: "vision-fixture", errorCode: null,
      usage: { status: "present", inputTokens: 10, outputTokens: 20, totalTokens: 30 } };
  });
  const unused = vi.fn(async () => { throw new Error("Only the controlled vision call is expected"); });
  const readImage = vi.fn<FilmMediaPort["readImage"]>(async () => ({ mimeType: "image/png", base64 }));
  const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send },
    { ready: unused, freeze: unused, quote: unused, image: unused, speech: unused, compose: unused, poll: unused, readImage });
  const request = (operation: FilmOperationPlan): FilmExecutionRequest => ({ run, stage: "cinedance", artifacts: run.artifacts.filter(a => a.current), instruction: null,
    operation, call: filmNewCall(run, "cinedance", operation, new Date().toISOString()) });
  const visions = shots.map((value, i) => request({ kind: "vision", operationKey: `vision:${value.shotId}`, metadata: { shotId: value.shotId },
    dependencies: [frames[i]!, script, plan, acting].map(a => ({ artifactId: a.id, contentHash: a.contentHash })) }));
  return { run, executor, vision: visions[0]!, visions, send, readImage, unused, frame, adopt,
    package: () => executor.execute(request({ kind: "local", operationKey: `package:${sceneId}`, metadata: { sceneId } })) };
}

describe("film package unit identities remain uploadable", () => {
  async function packageScene(sceneId: string, shotCount = 1) {
    const h = visionHarness(visionAnswer, { sceneId, shotCount, durationMs: 30000 });
    for (const request of h.visions) {
      const result = await h.executor.execute(request);
      if (result.outcome !== "answered") throw new Error("Answered prompt expected");
      h.adopt(result.artifacts[0]!);
    }
    const first = await h.package(), second = await h.package();
    if (first.outcome !== "answered" || second.outcome !== "answered") throw new Error("Package expected");
    const manifest = first.artifacts[0]!.content as unknown as FilmPackageManifest;
    expect((second.artifacts[0]!.content as unknown as FilmPackageManifest).units).toEqual(manifest.units);
    for (const unit of manifest.units) {
      expect(filmGenerationUnitSchema.safeParse(unit).success).toBe(true);
      expect(filmVideoUploadStartSchema.safeParse({ expectedVersion: 1, packageArtifactId: randomUUID(), manifestHash: manifest.manifestHash,
        unitId: unit.unitId, fileName: "external.mp4", byteSize: 1000, contentType: "video/mp4" }).success).toBe(true);
    }
    expect(manifest.shots.every(item => item.shot.sceneId === sceneId)).toBe(true);
    expect(h.send).toHaveBeenCalledTimes(shotCount); expect(h.unused).not.toHaveBeenCalled();
    return manifest;
  }

  it.each(["scene1", "a".repeat(113), "a".repeat(114), "a".repeat(120), "Scene_9-".repeat(15)])("packages accepted scene %s without changing its identity or exceeding the upload ID bound", async (sceneId) => {
    const manifest = await packageScene(sceneId), unit = manifest.units[0]!;
    if (sceneId.length <= 113) expect(unit.unitId).toBe(`${sceneId}_unit_1`);
    expect(manifest.shots[0]!.shot.sceneId).toBe(sceneId);
  });

  it("keeps different long scenes distinct even when their first 119 characters match", async () => {
    const prefix = "s".repeat(119), first = await packageScene(`${prefix}a`), second = await packageScene(`${prefix}b`);
    expect(first.units[0]!.unitId).not.toBe(second.units[0]!.unitId);
  });

  it("preserves valid legacy IDs and stays distinct when a two-digit unit number crosses the bound", async () => {
    const sceneId = "s".repeat(113), manifest = await packageScene(sceneId, 11);
    expect(manifest.units).toHaveLength(11);
    expect(new Set(manifest.units.map(unit => unit.unitId)).size).toBe(11);
    expect(manifest.units[0]!.unitId).toBe(`${sceneId}_unit_1`);
    expect(manifest.units[8]!.unitId).toBe(`${sceneId}_unit_9`);
    expect(manifest.units[9]!.shots[0]!.shotId).toBe("shot10");
  });
});

describe("film shot ordering follows the locked screenplay", () => {
  const sceneIds = ["scene_z", "scene_a"];
  const orderedShots = (): FilmShot[] => Array.from({ length: 4 }, (_, index) => ({
    shotId: `ordered_${index + 1}`, sceneId: sceneIds[Math.floor(index / 2)]!, episodeNo: 1, shotNo: index + 1,
    title: "Silent action", purpose: "Preserve the scene sequence", durationMs: 5000, imagePrompt: "A still room",
    action: "A person turns", camera: "Fixed", environment: "Daylight", characterIds: [], dialogue: [],
  }));
  async function produce(shots: FilmShot[], dialogueByScene: Record<string, FilmShot["dialogue"]> = {}) {
    const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ idea: "Ordered scenes", settings: { episodeSeconds: 20 }, policy: { allowUnpricedCalls: true } }) });
    const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "Controlled locked screenplay" }] };
    const adopt = (draft: FilmArtifactDraft, stage: FilmExecutionRequest["stage"] = "cinedance") => {
      const artifact = filmMakeArtifact(run, stage, draft, new Date().toISOString()); run.artifacts.push(artifact);
      if (artifact.kind === "configuration") filmLockConfiguration(run, artifact.id, new Date().toISOString());
      else filmAdoptArtifact(run, artifact.id, null, "policy_accepted"); return artifact;
    };
    adopt({ key: "configuration", kind: "configuration", content: { models: {}, media: {}, skillVersion: run.skillVersion, videoMode: "external-upload" }, validation }, "synopsis");
    const speakerIds = [...new Set(Object.values(dialogueByScene).flat().map(line => line.characterId))];
    if (speakerIds.length) adopt({ key: "characters", kind: "characters", content: { characters: speakerIds.map(id => ({ id, name: id,
      goal: "Complete the conversation", background: "Room occupant", appearance: "Plain coat", speechStyle: "Direct", knowledge: [] })) }, validation }, "characters");
    const screenplay = filmScreenplaySchema.parse({ episodeNo: 1, title: "Z before A", body: "Scene Z, then scene A.", scenes: sceneIds.map(sceneId => ({
      sceneId, heading: sceneId, action: "Turn", ending: "Leave", dialogue: dialogueByScene[sceneId] ?? [], sound: "", sourceExcerpt: "", estimatedDurationMs: 10000,
    })) });
    adopt({ key: "screenplay:1", kind: "screenplay", scope: { episodeNos: [1], sceneIds: [], shotIds: [] }, content: screenplay, validation }, "screenplay");
    const unused = vi.fn(async () => { throw new Error("No media calls are needed to validate shot order"); });
    const send = vi.fn<FilmModelPort["send"]>(async (_request, _writing, kind) => {
      expect(kind).toBe("text"); return { outcome: "answered", content: JSON.stringify({ shots }), providerRequestId: "ordered-plan", responseModel: "fixture", errorCode: null,
        usage: { status: "present", inputTokens: 10, outputTokens: 10, totalTokens: 20 } };
    });
    const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send },
      { ready: unused, freeze: unused, quote: unused, image: unused, speech: unused, compose: unused, poll: unused, readImage: unused });
    const context = { run, stage: "cinedance" as const, artifacts: run.artifacts, instruction: null }, operation = await executor.plan(context);
    expect(operation).toMatchObject({ kind: "text", operationKey: "shot_plan:1" });
    const result = await executor.execute({ ...context, operation, call: filmNewCall(run, "cinedance", operation, new Date().toISOString()) });
    if (result.outcome !== "answered") throw new Error("A validated or rejected plan candidate is expected");
    return { run, executor, context, result, unused, send, adopt };
  }

  it.each([
    { label: "numbers restarted in each scene", numbers: [1, 2, 1, 2], order: [0, 1, 2, 3], code: "SHOT_NUMBER_ORDER" },
    { label: "duplicate episode numbers", numbers: [1, 2, 2, 3], order: [0, 1, 2, 3], code: "SHOT_NUMBER_ORDER" },
    { label: "unique but descending numbers", numbers: [1, 3, 2, 4], order: [0, 1, 2, 3], code: "SHOT_NUMBER_ORDER" },
    { label: "scenes in reverse screenplay order", numbers: [1, 2, 3, 4], order: [2, 3, 0, 1], code: "SHOT_SCENE_ORDER" },
    { label: "interleaved scenes with unique numbers", numbers: [1, 2, 3, 4], order: [0, 2, 1, 3], code: "SHOT_SCENE_ORDER" },
  ])("rejects $label before adoption or media generation", async ({ numbers, order, code }) => {
    const original = orderedShots(), shots = order.map((index, position) => ({ ...original[index]!, shotNo: numbers[position]! }));
    const h = await produce(shots), candidate = h.result.artifacts[0]!;
    expect(h.result.artifacts).toHaveLength(1); expect(candidate.kind).toBe("shot_plan");
    expect(candidate.validation).toMatchObject({ status: "failed", checks: expect.arrayContaining([{ code, passed: false, message: expect.any(String) }]) });
    expect((await h.executor.validateArtifact(h.context, candidate)).checks).toContainEqual({ code, passed: false, message: expect.any(String) });
    expect(() => h.adopt(candidate)).toThrow(); expect(filmAllShots(h.run)).toEqual([]);
    expect(await h.executor.plan(h.context)).toMatchObject({ kind: "text", operationKey: "shot_plan:1" });
    expect(h.unused).not.toHaveBeenCalled(); expect(h.send).toHaveBeenCalledTimes(1);
  });

  it.each([1, 10])("preserves locked scene and shot order after adoption with numbering step %s", async step => {
    const shots = orderedShots().map(shot => ({ ...shot, shotNo: shot.shotNo * step })), h = await produce(shots);
    expect(h.result.artifacts[0]!.validation.status).toBe("passed"); expect(h.result.artifacts).toHaveLength(5);
    for (const draft of h.result.artifacts) h.adopt(draft);
    expect(filmAllShots(h.run).map(value => ({ shotId: value.shot.shotId, sceneId: value.shot.sceneId, shotNo: value.shot.shotNo })))
      .toEqual(shots.map(({ shotId, sceneId, shotNo }) => ({ shotId, sceneId, shotNo })));
    expect(h.unused).not.toHaveBeenCalled(); expect(h.send).toHaveBeenCalledTimes(1);
  });

  const question = { lineId: "question", characterId: "asker", text: "你看见那封信了吗？" };
  const answer = { lineId: "answer", characterId: "respondent", text: "看见了，就在桌上。" };
  it.each(["within one shot", "across shots in one scene"] as const)("rejects reversed dialogue %s in generated and manually validated plans before media work", async placement => {
    const shots = orderedShots();
    if (placement === "within one shot") shots[0]!.dialogue = [answer, question];
    else { shots[0]!.dialogue = [answer]; shots[1]!.dialogue = [question]; }
    for (const shot of shots) shot.characterIds = [...new Set(shot.dialogue.map(line => line.characterId))];
    const h = await produce(shots, { scene_z: [question, answer] }), candidate = h.result.artifacts[0]!;
    expect(h.result.artifacts).toHaveLength(1); expect(candidate.kind).toBe("shot_plan");
    expect(candidate.validation.status).toBe("failed");
    expect(candidate.validation.checks.filter(check => !check.passed).map(check => check.code)).toEqual(["SHOT_DIALOGUE_ORDER"]);
    const manual = await h.executor.validateArtifact(h.context, candidate);
    expect(manual.status).toBe("failed"); expect(manual.checks.filter(check => !check.passed).map(check => check.code)).toEqual(["SHOT_DIALOGUE_ORDER"]);
    expect(() => h.adopt(candidate)).toThrow(expect.objectContaining({ code: "FILM_VALIDATION_REQUIRED" }));
    expect(filmAllShots(h.run)).toEqual([]);
    expect(await h.executor.plan(h.context)).toMatchObject({ kind: "text", operationKey: "shot_plan:1" });
    expect(h.unused).not.toHaveBeenCalled(); expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("preserves a question followed by its answer when the same scene splits them across shots", async () => {
    const shots = orderedShots(); shots[0]!.dialogue = [question]; shots[1]!.dialogue = [answer];
    for (const shot of shots) shot.characterIds = [...new Set(shot.dialogue.map(line => line.characterId))];
    const h = await produce(shots, { scene_z: [question, answer] }), candidate = h.result.artifacts[0]!;
    expect(candidate.validation.status).toBe("passed");
    expect(candidate.validation.checks).toContainEqual({ code: "SHOT_DIALOGUE_ORDER", passed: true, message: expect.any(String) });
    expect((await h.executor.validateArtifact(h.context, candidate)).status).toBe("passed");
    expect(h.result.artifacts).toHaveLength(5); for (const draft of h.result.artifacts) h.adopt(draft);
    expect(filmAllShots(h.run).flatMap(value => value.shot.dialogue)).toEqual([question, answer]);
    expect(filmAllShots(h.run).map(value => value.shot.shotId)).toEqual(shots.map(shot => shot.shotId));
    expect(h.unused).not.toHaveBeenCalled(); expect(h.send).toHaveBeenCalledTimes(1);
  });
});

describe("film vision response and stored prompt share one contract", () => {
  it.each([{ width: 1024, height: 1536 }, { width: 1280, height: 720 }, { width: 960, height: 960 }, {}])("blocks a stored $width x $height frame before planning or sending vision", async (dimensions) => {
    const h = visionHarness(visionAnswer);
    const object = h.frame.content.object as Record<string, unknown>; delete object.width; delete object.height; Object.assign(object, dimensions);
    const original = structuredClone(h.run);
    await expect(h.executor.plan(h.vision)).rejects.toMatchObject({ name: "FilmNotSentError", code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
    await expect(h.executor.execute(h.vision)).rejects.toMatchObject({ name: "FilmNotSentError", code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
    expect(h.send).not.toHaveBeenCalled(); expect(h.readImage).not.toHaveBeenCalled(); expect(h.run).toEqual(original);
  });
  it.each(["frame", "prompt"] as const)("rejects an otherwise exact package when its stored %s ratio disagrees with the run", async (kind) => {
    const h = visionHarness(visionAnswer), result = await h.executor.execute(h.vision);
    if (result.outcome !== "answered") throw new Error("Answered prompt expected");
    const candidate = h.adopt(result.artifacts[0]!);
    if (kind === "frame") Object.assign(h.frame.content.object as object, { width: 1024, height: 1536 });
    else candidate.content.aspectRatio = "16:9";
    const original = structuredClone(h.run);
    await expect(h.package()).resolves.toMatchObject({ outcome: "rejected", code: "FILM_FRAME_ASPECT_RATIO_INVALID" });
    const checked = await h.executor.validateArtifact(h.vision, { ...result.artifacts[0]!, content: candidate.content });
    expect(checked).toMatchObject({ status: "failed", checks: [{ code: "FILM_FRAME_ASPECT_RATIO_INVALID" }] });
    expect(h.send).toHaveBeenCalledTimes(1); expect(h.run).toEqual(original);
  });
  it("checks exact positive bounded pixel ratios while retaining validation of historical landscape and square frames", () => {
    expect(filmFrameMatchesAspectRatio({ width: 720, height: 1280 }, "9:16")).toBe(true);
    expect(filmFrameMatchesAspectRatio({ width: 1080, height: 1920 }, "9:16")).toBe(true);
    expect(filmFrameMatchesAspectRatio({ width: 1280, height: 720 }, "16:9")).toBe(true);
    expect(filmFrameMatchesAspectRatio({ width: 960, height: 960 }, "1:1")).toBe(true);
    for (const dimensions of [null, {}, { width: 0, height: 0 }, { width: 7.2, height: 12.8 }, { width: 720, height: 1279 }, { width: 9000, height: 16000 }])
      expect(filmFrameMatchesAspectRatio(dimensions, "9:16")).toBe(false);
  });
  it.each(visionLimits)("enforces the same $maximum character bound for $field before and after storage", ({ field, maximum, array }) => {
    const responseField = filmVisionAnswerSchema.shape[field], storedField = filmVideoPromptSchema.shape[field];
    expect(responseField).toBe(storedField);
    for (const length of [0, maximum, maximum + 1]) {
      const text = "x".repeat(length), value = array ? [text] : text;
      expect(responseField.safeParse(value).success).toBe(length > 0 && length <= maximum);
      expect(storedField.safeParse(value).success).toBe(length > 0 && length <= maximum);
    }
  });
  it("keeps the saved evidence and conflict array bounds and refuses unknown response fields", () => {
    for (const field of ["continuityEvidence", "conflicts"] as const) {
      for (const count of [0, 30, 31]) {
        const values = Array.from({ length: count }, () => "evidence");
        expect(filmVisionAnswerSchema.shape[field].safeParse(values).success).toBe(count <= 30 && (field === "conflicts" || count > 0));
        expect(filmVisionAnswerSchema.shape[field].safeParse(values).success).toBe(filmVideoPromptSchema.shape[field].safeParse(values).success);
      }
    }
    expect(filmVisionAnswerSchema.safeParse({ ...visionAnswer, unexpected: "field" }).success).toBe(false);
  });
  it("adopts the full 1000-character evidence and produces a package without truncating the accepted prompt", async () => {
    const response = { ...visionAnswer, observedImage: "o".repeat(4000), continuityEvidence: ["e".repeat(1000)], text: "t".repeat(12000) };
    const h = visionHarness(response), result = await h.executor.execute(h.vision);
    expect(result.outcome).toBe("answered"); if (result.outcome !== "answered") throw new Error("Answered prompt expected");
    const draft = result.artifacts[0]!; expect(draft.validation.status).toBe("passed");
    expect(filmVideoPromptSchema.safeParse(draft.content).success).toBe(true); expect(draft.content).toMatchObject(response);
    const adopted = h.adopt(draft), packaged = await h.package();
    expect(adopted.current).toBe(true); expect(packaged.outcome).toBe("answered"); if (packaged.outcome !== "answered") throw new Error("Package expected");
    expect(packaged.artifacts[0]).toMatchObject({ kind: "video_package", content: { shots: [{ promptArtifactId: adopted.id, promptContentHash: adopted.contentHash }] } });
    expect(h.send).toHaveBeenCalledTimes(1);
  });
  it.each(visionLimits)("rejects oversized $field with the original receipt and no adoptable prompt or package", async ({ field, maximum, array }) => {
    const text = "x".repeat(maximum + 1), h = visionHarness({ ...visionAnswer, [field]: array ? [text] : text });
    await expect(h.executor.execute(h.vision)).resolves.toMatchObject({ outcome: "rejected", code: "FILM_VISUAL_OUTPUT_INVALID", retryable: true,
      providerRequestId: "vision-receipt", checkpoint: { responseModel: "vision-fixture", usage: { status: "present", totalTokens: 30 }, costStatus: "unknown" } });
    expect(h.run.artifacts.some(a => a.kind === "video_prompt")).toBe(false);
    await expect(h.package()).resolves.toMatchObject({ outcome: "rejected", code: "FILM_PACKAGE_NOT_READY" });
    expect(h.send).toHaveBeenCalledTimes(1);
  });
});

describe("automatic film planning", () => {
  it("refuses an unpriced visual call and never sends the frame", async () => {
    const h = visionHarness(visionAnswer);
    h.run.input.policy.autoVideo = true;
    await expect(h.executor.plan(h.vision)).rejects.toMatchObject({ code: "FILM_MODEL_PRICE_REQUIRED" });
    expect(h.send).not.toHaveBeenCalled();
  });
  it("rejects an overlong automatic video prompt before any video is submitted", async () => {
    const h = visionHarness({ ...visionAnswer, text: "字".repeat(801) });
    h.run.input.policy.autoVideo = true;
    await expect(h.executor.execute(h.vision)).resolves.toMatchObject({ outcome: "rejected" });
  });
  it("resumes by inspecting just the original video task, never by submitting another one", async () => {
    const h = harness("video", { kind: "video" });
    h.request.run.input.policy.autoVideo = true;
    await expect(h.executor.poll(h.request)).resolves.toMatchObject({ outcome: "pending" });
    expect(h.poll).toHaveBeenCalledExactlyOnceWith(h.request);
    expect(h.unused).not.toHaveBeenCalled();
  });
});
