import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { filmAdoptArtifact, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import { filmProductionStartSchema, filmVideoPromptSchema, type FilmArtifactDraft, type FilmExecutionRequest, type FilmExecutionResult, type FilmOperationPlan, type FilmShot } from "@ai-drama/contracts";
import { DefaultFilmProductionExecutor, type FilmMediaPort, type FilmModelPort } from "./film-production-executor";
import { filmVisionAnswerSchema } from "./film-production-prompts";

function harness(kind: FilmOperationPlan["kind"], checkpoint: Record<string, unknown> | null, providerRequestId: string | null = "original-request") {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "回执恢复", policy: { allowUnpricedCalls: true } }) });
  const stage = kind === "tts" || kind === "compose" ? "postprocess" : "cinedance";
  const operation: FilmOperationPlan = { operationKey: "original-operation", kind, dependencies: [] };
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
function visionHarness(response: Record<string, unknown>) {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "Vision contract", policy: { allowUnpricedCalls: true } }) });
  const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "Controlled source fixture" }] };
  const adopt = (draft: FilmArtifactDraft, stage: FilmExecutionRequest["stage"] = "cinedance") => {
    const artifact = filmMakeArtifact(run, stage, draft, new Date().toISOString()); run.artifacts.push(artifact);
    filmAdoptArtifact(run, artifact.id, null, "policy_accepted"); return artifact;
  };
  const shot: FilmShot = { shotId: "shot1", sceneId: "scene1", episodeNo: 1, shotNo: 1, title: "Opening", purpose: "Establish the room", durationMs: 10000,
    imagePrompt: "A person in a blue coat stands in a room", action: "The person turns", camera: "Static medium shot", environment: "Daylight", characterIds: [], dialogue: [] };
  const plan = adopt({ key: "shot_plan:1", kind: "shot_plan", content: { shots: [shot] }, validation });
  const script = adopt({ key: "screenplay:1", kind: "screenplay", content: { body: "A person turns in a room." }, validation }, "screenplay");
  const acting = adopt({ key: "acting:1", kind: "acting", content: { body: "Turn slowly." }, validation }, "acting");
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2s1kAAAAASUVORK5CYII=", image = Buffer.from(base64, "base64");
  const frame = adopt({ key: "frame:shot1", kind: "frame", content: { shotId: shot.shotId, object: { objectKey: "fixture/first-frame.png", mimeType: "image/png",
    checksumSha256: createHash("sha256").update(image).digest("hex"), byteSize: image.length } }, validation });
  const send = vi.fn<FilmModelPort["send"]>(async (_context, request, kind) => {
    expect(kind).toBe("vision"); expect(request.images?.[0]?.base64).toBe(base64);
    return { outcome: "answered", content: JSON.stringify(response), providerRequestId: "vision-receipt", responseModel: "vision-fixture", errorCode: null,
      usage: { status: "present", inputTokens: 10, outputTokens: 20, totalTokens: 30 } };
  });
  const unused = vi.fn(async () => { throw new Error("Only the controlled vision call is expected"); });
  const executor = new DefaultFilmProductionExecutor({ ready: unused, freeze: unused, send },
    { ready: unused, freeze: unused, quote: unused, image: unused, speech: unused, compose: unused, poll: unused, readImage: async () => ({ mimeType: "image/png", base64 }) });
  const request = (operation: FilmOperationPlan): FilmExecutionRequest => ({ run, stage: "cinedance", artifacts: run.artifacts.filter(a => a.current), instruction: null,
    operation, call: filmNewCall(run, "cinedance", operation, new Date().toISOString()) });
  const vision = request({ kind: "vision", operationKey: "vision:shot1", metadata: { shotId: "shot1" },
    dependencies: [frame, script, plan, acting].map(a => ({ artifactId: a.id, contentHash: a.contentHash })) });
  return { run, executor, vision, send, adopt, package: () => executor.execute(request({ kind: "local", operationKey: "package:scene1", metadata: { sceneId: "scene1" } })) };
}

describe("film vision response and stored prompt share one contract", () => {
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
