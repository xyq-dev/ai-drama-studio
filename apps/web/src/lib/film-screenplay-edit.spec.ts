import { expect, it, vi } from "vitest";
import type { FilmArtifact, FilmArtifactDraft, FilmExecutionContext, FilmExecutionRequest, FilmOperationPlan, FilmStage } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmHash, filmMakeArtifact } from "@ai-drama/domain";
import { DefaultFilmProductionExecutor, filmFindArtifact, type WritingRequest } from "@ai-drama/providers";
import { filmFixtureArtifact, filmFixtureMedia, filmFixtureRun, FILM_TEST_DATE } from "../components/film-production.test-fixtures";
import { buildFilmScreenplayRevision, filmCharacterNames, readFilmScreenplay, restoreFilmScreenplayDraft } from "./film-screenplay-edit";

it("carries the editor's scene revision through real projections, invalidation, and downstream shot inputs without a model reconcile", async () => {
  const source = filmFixtureRun(), run = filmFixtureRun(); run.artifacts = [];
  const config = { ...filmFixtureArtifact("synopsis", 900, ""), key: "configuration", kind: "configuration", content: {}, contentHash: filmHash({}) }; run.artifacts.push(config);
  const adopt = (stage: FilmStage, draft: FilmArtifactDraft) => {
    const current = filmFindArtifact(run, draft.key), next = filmMakeArtifact(run, stage, draft, FILM_TEST_DATE);
    run.artifacts.push(next); filmAdoptArtifact(run, next.id, current?.id ?? null, "policy_accepted", next.contentHash);
    return next;
  };
  const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "isolated test" }] };
  adopt("characters", { key: "characters", kind: "characters", content: source.artifacts.find(a => a.kind === "characters")!.content, validation });
  const original = adopt("screenplay", { key: "screenplay:1", kind: "screenplay", content: source.artifacts.find(a => a.kind === "screenplay")!.content, scope: { episodeNos: [1], sceneIds: [], shotIds: [] }, validation });
  const notUsed = vi.fn(async () => { throw new Error("unexpected external operation"); });
  const send = vi.fn(async (_context: FilmExecutionRequest, _request: Omit<WritingRequest, "model">) => { throw new Error("captured downstream request; no provider called"); });
  const executor = new DefaultFilmProductionExecutor({ ready: notUsed, freeze: notUsed, send }, {
    ready: notUsed, freeze: notUsed, quote: notUsed, image: notUsed, speech: notUsed, compose: notUsed, poll: notUsed, readImage: notUsed,
  });
  const context = (stage: FilmStage): FilmExecutionContext => ({ run, stage, artifacts: run.artifacts, instruction: null });
  const request = (context: FilmExecutionContext, operation: FilmOperationPlan): FilmExecutionRequest => ({ ...context, operation,
    call: { id: "fixture-call", runId: run.id, generation: run.generation, stage: context.stage, operationKey: operation.operationKey, kind: operation.kind,
      state: "reserved", clientRequestKey: "fixture-request", providerRequestId: null, inputHash: "0".repeat(64), maximumAmount: null, currency: null,
      operation, artifactIds: [], checkpoint: null, errorCode: null, createdAt: FILM_TEST_DATE, finishedAt: null } });
  const synchronize = async () => {
    const ctx = context("screenplay"), operation = await executor.plan(ctx); expect(operation.kind).toBe("local");
    const result = await executor.execute(request(ctx, operation)); expect(result.outcome).toBe("answered");
    if (result.outcome !== "answered") throw new Error("expected local projections");
    return result.artifacts.map(draft => adopt("screenplay", draft));
  };
  await synchronize();
  const firstScene = filmFindArtifact(run, "screenplay_scene:S01")!, otherScene = filmFindArtifact(run, "screenplay_scene:S02")!;
  const ref = (artifact: FilmArtifact) => ({ artifactId: artifact.id, contentHash: artifact.contentHash });
  const oldShot = adopt("cinedance", { key: "shot:S01-SH02", kind: "shot", content: { ...filmFixtureMedia(source).shots[1]!.shot }, dependencies: [ref(firstScene)], validation });
  const oldFrame = adopt("cinedance", { key: "frame:S01-SH02", kind: "frame", content: { object: { objectKey: "fixture/original.png" } }, dependencies: [ref(oldShot)], validation });
  const draft = structuredClone(readFilmScreenplay(original.content)!);
  draft.scenes[0]!.action = "林晚将信收进口袋，抬眼望向门口。"; draft.scenes[0]!.dialogue[0]!.text = "我已经知道答案了。";
  const content = buildFilmScreenplayRevision(draft, filmCharacterNames(run));
  const revised: FilmArtifactDraft = { key: original.key, kind: "screenplay", content, scope: original.scope, dependencies: original.dependencies, validation };
  expect((await executor.validateArtifact(context("screenplay"), revised)).status).toBe("passed");
  const candidate = filmMakeArtifact(run, "screenplay", revised, FILM_TEST_DATE); run.artifacts.push(candidate);
  expect(firstScene.current).toBe(true); expect(oldFrame.stale).toBe(false);
  filmAdoptArtifact(run, candidate.id, original.id, "human_approved", candidate.contentHash);
  const projected = await synchronize();
  expect(projected.filter(a => a.kind === "screenplay_scene").map(a => a.key)).toEqual(["screenplay_scene:S01"]);
  expect(filmFindArtifact(run, "screenplay_scene:S01")!.content).toMatchObject({ action: draft.scenes[0]!.action, dialogue: draft.scenes[0]!.dialogue });
  expect(filmFindArtifact(run, "screenplay_scene:S02")!.id).toBe(otherScene.id);
  expect(oldShot.stale).toBe(true); expect(oldFrame.stale).toBe(true);
  expect(send).not.toHaveBeenCalled(); expect(notUsed).not.toHaveBeenCalled();
  const shotContext = context("cinedance"), shotPlan = await executor.plan(shotContext);
  await expect(executor.execute(request(shotContext, shotPlan))).rejects.toThrow("captured downstream request");
  const downstream = JSON.parse(send.mock.calls[0]![1].user) as { sources: Array<{ id: string; content: Record<string, unknown> }> };
  expect(downstream.sources.find(item => item.id === candidate.id)?.content).toMatchObject({ body: expect.stringContaining("我已经知道答案了。"), scenes: content.scenes });
  expect(original.content).toEqual(source.artifacts.find(a => a.kind === "screenplay")!.content);
});

it("rejects stored drafts that change locked scene, character, or dialogue identity", () => {
  const original = readFilmScreenplay(filmFixtureRun().artifacts.find(a => a.kind === "screenplay")!.content)!;
  const scenes = structuredClone(original.scenes); scenes[0]!.dialogue[0]!.characterId = "ANOTHER";
  expect(restoreFilmScreenplayDraft(original, scenes)).toBeNull();
});
