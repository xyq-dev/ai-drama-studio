import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { filmNewCall, newFilmRun } from "@ai-drama/domain";
import { filmProductionStartSchema, type FilmExecutionRequest, type FilmExecutionResult, type FilmOperationPlan } from "@ai-drama/contracts";
import { DefaultFilmProductionExecutor, type FilmMediaPort, type FilmModelPort } from "./film-production-executor";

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
