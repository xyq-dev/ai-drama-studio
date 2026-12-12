// @vitest-environment happy-dom
// Simulated API tests. fetch is mocked; this file does not start the API, database, worker, or a real browser.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EntityPane, Workbench } from "./workbench";

const PROJECT = "project-1";
const CHAR_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHAR_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SHOT_A = "11111111-1111-4111-8111-111111111111";
const SHOT_B = "22222222-2222-4222-8222-222222222222";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
  ifMatch: string | null;
  key: string | null;
  status?: number;
}

interface Sim {
  calls: Call[];
  workflowReads: number;
  scenesAfterWorkflow: boolean;
  storyConflict: boolean;
  failStoryBaseline: boolean;
  sceneConflict: boolean;
  shotConflict: boolean;
  shotUsesOldSource: boolean;
  shotStale: boolean;
  characterSourceId: string;
  holdGet: Promise<void> | null;
  holdGetPart: string | null;
  failGetPart: string | null;
  characterPostGate: Promise<void> | null;
  /** Holds a character reference generation POST until resolved; it then answers 202 and a QUEUED reference run exists. */
  referencePostGate: Promise<void> | null;
  scenePostGate: Promise<void> | null;
  shotPostGate: Promise<void> | null;
  withLocation: boolean;
  sceneStale: boolean;
  sceneStaleReads: number;
  blankPrompt: boolean;
  blankDialogue: boolean;
  imageReady: boolean;
  imageHistory: boolean;
  imageFailures: number;
  imagePostGate: Promise<void> | null;
  imageAssets: Record<string, Array<Record<string, unknown>>>;
  mediaImage: boolean;
  mediaTask: boolean;
  referenceTaskState: string | null;
  mediaTaskState: string;
  mediaTaskErrorCode: string | null;
  mediaRetryResponse: { status: number; body: unknown } | null;
  imageReuse: boolean;
  failWorkflowRead: number | null;
  failWorkflowReads: number[];
  failAssetRead: number | null;
  videoPostGate: Promise<void> | null;
  speechPostGate: Promise<void> | null;
  subtitlePostGate: Promise<void> | null;
  musicPostGate: Promise<void> | null;
  videoFailures: number;
  speechFailures: number;
  subtitleFailures: number;
  musicFailures: number;
  shotCurrentId: string | null;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Waits until a request counter stops changing, then returns it, so a test can assert the increment of one action. */
async function settledReads(count: () => number): Promise<number> {
  await screen.findByRole("button", { name: "生成 Mock 图片" });
  let previous = -1;
  while (previous !== count()) {
    previous = count();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return previous;
}

function fail(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

function createSim(): Sim {
  const sim: Sim = {
    calls: [],
    workflowReads: 0,
    scenesAfterWorkflow: false,
    storyConflict: false,
    failStoryBaseline: false,
    sceneConflict: false,
    shotConflict: false,
    shotUsesOldSource: false,
    shotStale: false,
    characterSourceId: "script-new",
    holdGet: null,
    holdGetPart: null,
    failGetPart: null,
    characterPostGate: null,
    referencePostGate: null,
    scenePostGate: null,
    shotPostGate: null,
    withLocation: false,
    sceneStale: false,
    sceneStaleReads: 0,
    blankPrompt: false,
    blankDialogue: false,
    imageReady: false,
    imageHistory: false,
    imageFailures: 0,
    imagePostGate: null,
    imageAssets: {},
    mediaImage: false,
    mediaTask: false,
    referenceTaskState: null,
    mediaTaskState: "FAILED",
    mediaTaskErrorCode: "MOCK_IMAGE_OUTPUT_INVALID",
    mediaRetryResponse: null,
    imageReuse: false,
    failWorkflowRead: null,
    failWorkflowReads: [],
    failAssetRead: null,
    videoPostGate: null,
    speechPostGate: null,
    subtitlePostGate: null,
    musicPostGate: null,
    videoFailures: 0,
    speechFailures: 0,
    subtitleFailures: 0,
    musicFailures: 0,
    shotCurrentId: null,
    fetch: () => Promise.resolve(fail(500, "UNINSTALLED", "fetch was not installed")),
  };
  let assetReads = 0;
  let storyConflictStage = 0;
  let storyConflictGets = 0;
  let sceneConflictGets = 0;
  let sceneConflictArmed = false;
  let shotConflictGets = 0;
  let shotConflictArmed = false;
  let sceneRow = 2;
  let sceneCurrentId = "scene-rev-new";
  let sceneItems: ReturnType<typeof sceneRevision>[] | null = null;
  const shotStates = new Map<string, { row: number; currentId: string; items: Array<ReturnType<typeof shotRevision>> }>();
  let characterText = "角色甲";
  let characterRow = 1;
  let characterRevId = "rev-1";
  let characterStatus = "DRAFT";
  let characterReviewVersion = 1;
  let characterHasPrevious = false;

  function storyText(): string {
    if (!sim.storyConflict || storyConflictStage === 0) return "故事正文";
    return storyConflictGets <= 1 ? "服务器版本" : "更新的服务器";
  }

  function characterPayload(id: string) {
    if (id === CHAR_B) {
      return {
        aggregate: aggregate(CHAR_B, 1, "rev-b1", "DRAFT", 1),
        items: [entityRevision("rev-b1", 1, "角色乙", "script-new", "DRAFT", 1)],
      };
    }
    const current = entityRevision(characterRevId, characterHasPrevious ? 2 : 1, characterText, sim.characterSourceId, characterStatus, characterReviewVersion);
    const items = characterHasPrevious
      ? [current, entityRevision("rev-1", 1, "角色甲", "script-new", "DRAFT", 1)]
      : [current];
    return { aggregate: aggregate(CHAR_A, characterRow, characterRevId, characterStatus, characterReviewVersion), items };
  }

  function ensureSceneItems() {
    if (!sceneItems) {
      sceneItems = [
        sceneRevision("scene-rev-new", 2, "原标题", "APPROVED", "CURRENT", "白天", sim.withLocation ? "loc-rev-1" : null),
        sceneRevision("scene-rev-old", 1, "旧场景", "APPROVED", "STALE", "夜晚", null),
      ];
    }
    return sceneItems;
  }

  function commitScene(body: Record<string, unknown>) {
    const items = ensureSceneItems();
    const previous = items[0];
    sceneRow += 1;
    sceneCurrentId = `scene-rev-${sceneRow}`;
    const heading = typeof body.heading === "string" ? body.heading : (previous?.heading ?? "");
    const summary = typeof body.summary === "string" ? body.summary : "场景摘要";
    const timeOfDay = "timeOfDay" in body ? (typeof body.timeOfDay === "string" ? body.timeOfDay : null) : "白天";
    const locationRevisionId = "locationRevisionId" in body
      ? (typeof body.locationRevisionId === "string" ? body.locationRevisionId : null)
      : null;
    sceneItems = [
      sceneRevision(sceneCurrentId, (previous?.revisionNo ?? 1) + 1, heading, "APPROVED", "CURRENT", timeOfDay, locationRevisionId, summary),
      ...items,
    ];
  }

  function scenePayload() {
    const items = ensureSceneItems();
    if (sim.sceneStale) {
      const row = sim.sceneStaleReads <= 1 ? 5 : 9;
      const heading = row === 5 ? "后台标题" : "更新的后台";
      const id = `scene-rev-stale-${row}`;
      return {
        aggregate: aggregate("scene-1", row, id, "APPROVED", 1, id),
        items: [sceneRevision(id, row, heading, "APPROVED", "CURRENT"), ...items],
      };
    }
    if (sim.sceneConflict && sceneConflictArmed) {
      const row = sceneConflictGets <= 1 ? 5 : sceneConflictGets === 2 ? 8 : 11;
      const heading = row === 5 ? "服务端场景" : row === 8 ? "更新场景" : "陷阱场景";
      const id = `scene-rev-${row}`;
      return {
        aggregate: aggregate("scene-1", row, id, "APPROVED", 1, id),
        items: [sceneRevision(id, row, heading, "APPROVED", "CURRENT"), ...items],
      };
    }
    return {
      aggregate: aggregate("scene-1", sceneRow, sceneCurrentId, "APPROVED", 1, sceneCurrentId),
      items,
    };
  }

  function ensureShot(id: string) {
    const existing = shotStates.get(id);
    if (existing) return existing;
    const source = sim.shotUsesOldSource && id === SHOT_A ? "scene-rev-old" : "scene-rev-new";
    const current = shotRevision(id, id === SHOT_B ? "动作二" : "动作一", source);
    if (sim.shotStale) current.freshnessStatus = "STALE";
    if (sim.blankPrompt) current.promptText = "";
    if (sim.blankDialogue) current.dialogue = null;
    const created = { row: 4, currentId: current.id, items: [current] };
    shotStates.set(id, created);
    return created;
  }

  function commitShot(id: string, body: Record<string, unknown>) {
    const state = ensureShot(id);
    const previous = state.items[0];
    if (!previous) return;
    state.row += 1;
    const revision = {
      ...previous,
      id: `${id}-rev-${state.row}`,
      revisionNo: previous.revisionNo + 1,
      sourceSceneRevisionId: typeof body.sourceSceneRevisionId === "string" ? body.sourceSceneRevisionId : previous.sourceSceneRevisionId,
      ordinal: typeof body.ordinal === "number" ? body.ordinal : previous.ordinal,
      shotType: typeof body.shotType === "string" ? body.shotType : previous.shotType,
      camera: typeof body.camera === "string" ? body.camera : previous.camera,
      action: typeof body.action === "string" ? body.action : previous.action,
      dialogue: "dialogue" in body ? (typeof body.dialogue === "string" ? body.dialogue : null) : previous.dialogue,
      durationHint: "durationHint" in body ? (typeof body.durationHint === "string" ? body.durationHint : null) : previous.durationHint,
      promptText: typeof body.promptText === "string" ? body.promptText : previous.promptText,
    };
    state.currentId = revision.id;
    state.items = [revision, ...state.items];
  }

  function shotPayload(id: string) {
    const state = ensureShot(id);
    if (sim.shotCurrentId && id === SHOT_A) {
      const current = state.items.find((item) => item.id === sim.shotCurrentId);
      if (current) {
        return {
          aggregate: aggregate(id, state.row, current.id, "APPROVED", 1, current.id),
          items: state.items.map((item) => item.id === current.id
            ? { ...item, reviewStatus: "APPROVED", freshnessStatus: "CURRENT" }
            : item),
        };
      }
    }
    if (sim.shotConflict && shotConflictArmed && id === SHOT_A) {
      const row = shotConflictGets <= 1 ? 6 : shotConflictGets === 2 ? 11 : 15;
      const action = row === 6 ? "服务端动作" : row === 11 ? "更新动作" : "陷阱动作";
      const current = { ...state.items[0], id: `${id}-rev-${row}`, action };
      return {
        aggregate: aggregate(id, row, current.id, "DRAFT", 1),
        items: [current, ...state.items],
      };
    }
    const ready = sim.imageReady && id === SHOT_A;
    const items = ready
      ? state.items.map((item) => item.id === state.currentId
        ? { ...item, reviewStatus: "APPROVED", freshnessStatus: "CURRENT" }
        : item)
      : state.items;
    const older = sim.imageHistory && ready && items[0]
      ? [{ ...items[0], id: `${id}-rev-old`, revisionNo: 0, reviewStatus: "DRAFT" }]
      : [];
    return {
      aggregate: aggregate(id, state.row, state.currentId, ready ? "APPROVED" : "DRAFT", 1, ready ? state.currentId : null),
      items: [...items, ...older],
    };
  }

  sim.fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = (String(input).split("?")[0] ?? String(input));
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const headers = new Headers(init?.headers);
    sim.calls.push({ url: path, method, body, ifMatch: headers.get("If-Match"), key: headers.get("Idempotency-Key") });
    if (method === "GET" && sim.failGetPart && path.includes(sim.failGetPart)) return fail(500, "LOAD_FAILED", "版本加载失败");
    if (method === "GET" && sim.holdGet && sim.holdGetPart && path.includes(sim.holdGetPart)) await sim.holdGet;

    if (path === `/api/v1/projects/${PROJECT}` && method === "GET") {
      if (sim.storyConflict && storyConflictStage > 0) storyConflictGets += 1;
      if (sim.failStoryBaseline && storyConflictStage > 0) return fail(500, "BASELINE_FAILED", "基线读取失败");
      const version = !sim.storyConflict || storyConflictStage === 0 ? 1 : storyConflictGets <= 1 ? 2 : 9;
      return json({ id: PROJECT, title: "测试项目", premise: "梗概", version, status: "ACTIVE" });
    }
    if (path === `/api/v1/projects/${PROJECT}/episodes` && method === "GET") return json({ items: [episode()] });
    if (path === `/api/v1/projects/${PROJECT}/stories` && method === "GET") {
      const revisionNo = sim.storyConflict ? storyConflictStage + 1 : 1;
      return json({ items: [{ ...storyRevision(storyText()), id: `story-${revisionNo}`, revisionNo }], nextCursor: null });
    }
    if (path === `/api/v1/projects/${PROJECT}/stories` && method === "POST") {
      if (sim.storyConflict) {
        storyConflictStage += 1;
        if (storyConflictStage <= 2) return fail(409, "CONFLICT", "版本冲突");
      }
      return json({ ok: true });
    }
    if (path === `/api/v1/projects/${PROJECT}/characters` && method === "GET") {
      return json({ items: [listAggregate(CHAR_A), listAggregate(CHAR_B)], nextCursor: null });
    }
    if (path === `/api/v1/projects/${PROJECT}/locations` && method === "GET") {
      return json({
        items: sim.withLocation ? [aggregate("location-1", 1, "loc-rev-1", "APPROVED", 1, "loc-rev-1")] : [],
        nextCursor: null,
      });
    }
    if (path === "/api/v1/generation-jobs/media-job/retry" && method === "POST" && sim.mediaRetryResponse) {
      return json(sim.mediaRetryResponse.body, sim.mediaRetryResponse.status);
    }
    if (path === `/api/v1/projects/${PROJECT}/workflow-runs` && method === "GET") {
      sim.workflowReads += 1;
      if (sim.failWorkflowRead === sim.workflowReads || sim.failWorkflowReads.includes(sim.workflowReads)) {
        return fail(500, "REFRESH_FAILED", "任务刷新失败");
      }
      if (sim.referenceTaskState) {
        return json([{
          id: "reference-run", type: "MEDIA_CHARACTER_REFERENCE", status: sim.referenceTaskState,
          createdAt: "2026-09-30T00:00:00.000Z",
          jobs: [{ id: "reference-job", kind: "MEDIA_CHARACTER_REFERENCE", state: sim.referenceTaskState, errorCode: null,
            errorMessage: null, sourceShotRevisionId: null, attempts: [] }],
        }]);
      }
      if (sim.mediaTask) {
        return json([{
          id: "media-run",
          type: "MEDIA_IMAGE",
          status: "FAILED",
          createdAt: "2026-09-30T00:00:00.000Z",
          jobs: [{
            id: "media-job",
            kind: "MEDIA_IMAGE",
            state: sim.mediaTaskState,
            errorCode: sim.mediaTaskErrorCode,
            errorMessage: sim.mediaTaskErrorCode ? "Mock image failed" : null,
            sourceShotRevisionId: `${SHOT_A}-rev`,
            attempts: [{
              attemptNo: 1,
              providerKey: "mock-media",
              model: "mock-image",
              status: "finished",
              errorCode: sim.mediaTaskErrorCode,
              durationMs: 40,
              inputHash: "ab".repeat(32),
              cost: { status: "unknown", amount: null, currency: null, kind: null },
            }],
          }],
        }]);
      }
      if (sim.mediaImage) {
        const status = sim.workflowReads === 1 ? "RUNNING" : "SUCCEEDED";
        const revisionId = `${SHOT_A}-rev`;
        if (status === "SUCCEEDED") {
          sim.imageAssets[revisionId] = [imageRecord(revisionId, "ACTIVE", "cccccccc-cccc-4ccc-8ccc-cccccccccccc")];
        }
        return json([{
          id: "media-run",
          type: "MEDIA_IMAGE",
          status,
          createdAt: "2026-09-30T00:00:00.000Z",
          jobs: [{
            id: "media-job",
            kind: "MEDIA_IMAGE",
            state: status,
            errorCode: null,
            errorMessage: null,
            sourceShotRevisionId: revisionId,
          }],
        }]);
      }
      if (!sim.scenesAfterWorkflow) return json([]);
      const status = sim.workflowReads === 1 ? "RUNNING" : "SUCCEEDED";
      return json([{
        id: "run-1",
        type: "MOCK_TEXT_SCENES",
        status,
        createdAt: "2026-01-01T00:00:00.000Z",
        jobs: [{ id: "job-1", kind: "MOCK_TEXT_SCENES", state: status, errorCode: null, errorMessage: null }],
      }]);
    }
    if (path === `/api/v1/projects/${PROJECT}/episodes/episode-1/scripts` && method === "GET") {
      return json({ items: [scriptRevision()], nextCursor: null });
    }
    if (path === `/api/v1/projects/${PROJECT}/episodes/episode-1/scenes` && method === "GET") {
      const visible = !sim.scenesAfterWorkflow || sim.workflowReads >= 2;
      return json({ items: visible ? [listAggregate("scene-1", "APPROVED")] : [], nextCursor: null });
    }
    if (path.endsWith("/scenes/scene-1/revisions") && method === "GET") {
      if (sim.sceneStale) sim.sceneStaleReads += 1;
      else if (sim.sceneConflict && sceneConflictArmed) sceneConflictGets += 1;
      return json(scenePayload());
    }
    if (path.endsWith("/scenes/scene-1/revisions") && method === "POST") {
      const finish = () => {
        if (sim.sceneConflict) {
          const count = sim.calls.filter((call) => call.method === "POST" && call.url.endsWith("/scenes/scene-1/revisions")).length;
          if (count <= 2) {
            sceneConflictArmed = true;
            return fail(409, "CONFLICT", "版本冲突");
          }
        }
        commitScene(body);
        const saved = ensureSceneItems()[0];
        return json({
          revisionId: sceneCurrentId,
          currentRevisionId: sceneCurrentId,
          revisionNo: saved?.revisionNo ?? sceneRow,
          rowVersion: sceneRow,
        });
      };
      if (sim.scenePostGate) return sim.scenePostGate.then(finish);
      return finish();
    }
    if (path.endsWith("/scenes/scene-1/shots") && method === "GET") {
      return json({ items: [listAggregate(SHOT_A), listAggregate(SHOT_B)], nextCursor: null });
    }
    if (/\/shots\/[^/]+\/revisions$/.test(path) && method === "GET") {
      const id = path.includes(SHOT_B) ? SHOT_B : SHOT_A;
      if (sim.shotConflict && shotConflictArmed && id === SHOT_A) shotConflictGets += 1;
      return json(shotPayload(id));
    }
    if (/\/shots\/[^/]+\/revisions$/.test(path) && method === "POST") {
      const id = path.includes(SHOT_B) ? SHOT_B : SHOT_A;
      const finish = () => {
        if (sim.shotCurrentId && id === SHOT_A) {
          const current = ensureShot(id).items.find((item) => item.id === sim.shotCurrentId);
          return json({
            revisionId: sim.shotCurrentId,
            currentRevisionId: sim.shotCurrentId,
            revisionNo: current?.revisionNo ?? 1,
            rowVersion: ensureShot(id).row,
          });
        }
        if (sim.shotConflict && id === SHOT_A) {
          const count = sim.calls.filter((call) => call.method === "POST" && /\/shots\/[^/]+\/revisions$/.test(call.url)).length;
          if (count <= 2) {
            shotConflictArmed = true;
            return fail(409, "CONFLICT", "版本冲突");
          }
        }
        commitShot(id, body);
        const saved = ensureShot(id);
        return json({
          revisionId: saved.currentId,
          currentRevisionId: saved.currentId,
          revisionNo: saved.items[0]?.revisionNo ?? 1,
          rowVersion: saved.row,
        });
      };
      if (sim.shotPostGate && id === SHOT_A) return sim.shotPostGate.then(finish);
      return finish();
    }
    if (/\/characters\/[^/]+\/revisions$/.test(path) && method === "GET") {
      return json(characterPayload(path.includes(CHAR_B) ? CHAR_B : CHAR_A));
    }
    if (path.endsWith(`/characters/${CHAR_A}/revisions`) && method === "POST") {
      const apply = () => {
        const content = body.content as { text?: string } | undefined;
        characterText = content?.text ?? characterText;
        characterRow = 2;
        characterRevId = "rev-2";
        characterStatus = "DRAFT";
        characterReviewVersion = 1;
        characterHasPrevious = true;
        return json({ revisionId: "rev-2" });
      };
      if (sim.characterPostGate) return sim.characterPostGate.then(apply);
      return apply();
    }
    if (path.endsWith(`/characters/${CHAR_B}/revisions`) && method === "POST") return json({ revisionId: "rev-b2" });
    if (path.includes("/review") && method === "POST") {
      const to = String(body.to ?? "");
      if (to === "IN_REVIEW") {
        characterStatus = "IN_REVIEW";
        characterRow = 3;
        characterReviewVersion = 2;
      } else if (to === "APPROVED") {
        characterStatus = "APPROVED";
        characterRow = 4;
        characterReviewVersion = 3;
      }
      return json({ ok: true });
    }
    if (/\/shot-revisions\/[^/]+\/assets$/.test(path) && method === "GET") {
      const revisionId = path.split("/").at(-2) ?? "";
      assetReads += 1;
      if (sim.failAssetRead === assetReads) return fail(500, "ASSET_REFRESH_FAILED", "图片刷新失败");
      return json({ items: sim.imageAssets[revisionId] ?? [] });
    }
    if (/\/shot-revisions\/[^/]+\/generate-video$/.test(path) && method === "POST") {
      if (sim.videoPostGate) await sim.videoPostGate;
      if (sim.videoFailures > 0) {
        sim.videoFailures -= 1;
        return fail(409, "CONFLICT", "受理失败");
      }
      return json({ workflowRunId: "av-run", jobId: "av-job" }, 202);
    }
    if (/\/assets\/[^/]+\/content$/.test(path) && method === "GET") {
      return new Response("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n小杰：师傅！等等！\n<script>alert(1)</script>\n", {
        status: 200,
        headers: { "content-type": "text/vtt" },
      });
    }
    if (/\/shot-revisions\/[^/]+\/generate-subtitle$/.test(path) && method === "POST") {
      if (sim.subtitlePostGate) await sim.subtitlePostGate;
      const response = sim.subtitleFailures > 0
        ? fail(409, "CONFLICT", "受理失败")
        : json({ workflowRunId: "sm-run", jobId: "subtitle-job" }, 202);
      if (sim.subtitleFailures > 0) sim.subtitleFailures -= 1;
      const call = [...sim.calls].reverse().find((item) => item.method === "POST" && item.url === path && item.status === undefined);
      if (call) call.status = response.status;
      return response;
    }
    if (/\/shot-revisions\/[^/]+\/generate-music$/.test(path) && method === "POST") {
      if (sim.musicPostGate) await sim.musicPostGate;
      const response = sim.musicFailures > 0
        ? fail(409, "CONFLICT", "受理失败")
        : json({ workflowRunId: "sm-run", jobId: "music-job" }, 202);
      if (sim.musicFailures > 0) sim.musicFailures -= 1;
      const call = [...sim.calls].reverse().find((item) => item.method === "POST" && item.url === path && item.status === undefined);
      if (call) call.status = response.status;
      return response;
    }
    if (/\/shot-revisions\/[^/]+\/generate-tts$/.test(path) && method === "POST") {
      if (sim.speechPostGate) await sim.speechPostGate;
      if (sim.speechFailures > 0) {
        sim.speechFailures -= 1;
        return fail(409, "CONFLICT", "受理失败");
      }
      return json({ workflowRunId: "av-run", jobId: "av-job" }, 202);
    }
    if (/\/shot-revisions\/[^/]+\/generate-image$/.test(path) && method === "POST") {
      if (sim.imagePostGate) await sim.imagePostGate;
      if (sim.imageFailures > 0) {
        sim.imageFailures -= 1;
        return fail(409, "CONFLICT", "受理失败");
      }
      if (sim.imageReuse && body.bypassCache !== true) {
        return json({ cache: "HIT", assetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", sourceJobId: "old-job", sourceShotRevisionId: `${SHOT_A}-rev`,
          jobKind: "MEDIA_IMAGE", inputHash: "ab".repeat(32), newCost: "none" }, 200);
      }
      return json({ workflowRunId: "media-run", jobId: "media-job" }, 202);
    }
    const referenceList = /^\/api\/v1\/characters\/([^/]+)\/reference-images$/.exec(path);
    if (referenceList && method === "GET") {
      const id = referenceList[1] === CHAR_B ? CHAR_B : CHAR_A;
      const approved = id === CHAR_A && characterStatus === "APPROVED";
      return json({ characterId: id, currentRevisionId: id === CHAR_B ? "rev-b1" : characterRevId, selection: null,
        videoReadiness: { usable: false,
          blockers: approved ? ["REFERENCE_NOT_SELECTED"] : ["CHARACTER_REVISION_NOT_APPROVED", "REFERENCE_NOT_SELECTED"] },
        items: [], hasMore: false });
    }
    if (/^\/api\/v1\/character-revisions\/[^/]+\/reference-images\/generate$/.test(path) && method === "POST") {
      if (sim.referencePostGate) await sim.referencePostGate;
      sim.referenceTaskState = "QUEUED";
      return json({ workflowRunId: "reference-run", jobId: "reference-job", dispatchSeq: 1 }, 202);
    }
    if (path === "/api/v1/generation-jobs/reference-job" && method === "GET") {
      return json({ id: "reference-job", state: sim.referenceTaskState ?? "QUEUED", errorCode: null, errorMessage: null });
    }
    return fail(404, "NOT_FOUND", path);
  };
  return sim;
}

function imageRecord(revisionId: string, status: string, id: string) {
  return {
    id,
    kind: "IMAGE",
    mimeType: "image/png",
    status,
    reviewStatus: "DRAFT",
    width: 1,
    height: 1,
    byteSize: 68,
    checksumSha256: `${status.toLowerCase()}${"a".repeat(64)}`.slice(0, 64),
    sourceShotRevisionId: revisionId,
    sourceGenerationJobId: "job-image",
    createdAt: "2026-09-30T00:00:00.000Z",
  };
}

function aggregate(entityId: string, rowVersion: number, currentRevisionId: string, reviewStatus: string, reviewVersion: number, approvedRevisionId: string | null = null) {
  return {
    entityId,
    rowVersion,
    currentRevisionId,
    approvedRevisionId,
    currentRevision: { reviewStatus, freshnessStatus: "CURRENT", reviewVersion },
  };
}

function listAggregate(entityId: string, reviewStatus = "DRAFT") {
  return aggregate(entityId, 1, `${entityId}-current`, reviewStatus, 1, reviewStatus === "APPROVED" ? `${entityId}-current` : null);
}

function episode() {
  return {
    id: "episode-1",
    episodeNo: 1,
    title: "第一集",
    rowVersion: 3,
    currentScriptRevisionId: "script-new",
    approvedScriptRevisionId: "script-new",
    currentScriptReviewStatus: "APPROVED",
    currentScriptFreshnessStatus: "CURRENT",
  };
}

function storyRevision(text: string) {
  return {
    id: "story-1",
    revisionNo: 1,
    content: { text },
    reviewStatus: "APPROVED",
    freshnessStatus: "CURRENT",
    reviewVersion: 1,
    staleReason: null,
    staleFromRef: null,
    reviewNote: null,
  };
}

function scriptRevision() {
  return {
    id: "script-new",
    revisionNo: 1,
    sourceStoryRevisionId: "story-1",
    content: { text: "剧本" },
    reviewStatus: "APPROVED",
    freshnessStatus: "CURRENT",
    reviewVersion: 1,
  };
}

function entityRevision(id: string, revisionNo: number, text: string, sourceScriptRevisionId: string, reviewStatus: string, reviewVersion: number) {
  return { id, revisionNo, content: { text }, sourceScriptRevisionId, reviewStatus, freshnessStatus: "CURRENT", reviewVersion };
}

function sceneRevision(
  id: string,
  revisionNo: number,
  heading: string,
  reviewStatus: string,
  freshnessStatus: string,
  timeOfDay: string | null = "白天",
  locationRevisionId: string | null = null,
  summary = "场景摘要",
) {
  return {
    id,
    revisionNo,
    sourceScriptRevisionId: "script-new",
    locationRevisionId,
    ordinal: revisionNo,
    heading,
    timeOfDay,
    summary,
    reviewStatus,
    freshnessStatus,
    reviewVersion: 1,
  };
}

function shotRevision(id: string, action: string, sourceSceneRevisionId: string): {
  id: string;
  revisionNo: number;
  sourceSceneRevisionId: string;
  ordinal: number;
  shotType: string;
  camera: string;
  action: string;
  dialogue: string | null;
  durationHint: string | null;
  promptText: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
} {
  return {
    id: `${id}-rev`,
    revisionNo: 1,
    sourceSceneRevisionId,
    ordinal: id === SHOT_B ? 2 : 1,
    shotType: "中景",
    camera: "固定",
    action,
    dialogue: "原对白",
    durationHint: "短",
    promptText: "原提示",
    reviewStatus: "DRAFT",
    freshnessStatus: "CURRENT",
    reviewVersion: 1,
  };
}

function install(sim: Sim): void {
  vi.stubGlobal("fetch", sim.fetch);
}

function renderAt(search: string) {
  window.history.replaceState(null, "", `/projects/${PROJECT}?${search}`);
  return render(createElement(Workbench, { projectId: PROJECT }));
}

function formOf(heading: string): HTMLFormElement {
  const form = screen.getByRole("heading", { name: heading }).closest("form");
  if (!form) throw new Error(`missing form for ${heading}`);
  return form;
}

function field(id: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLInputElement) && !(node instanceof HTMLTextAreaElement) && !(node instanceof HTMLSelectElement)) {
    throw new Error(`missing ${id}`);
  }
  return node;
}

function postsEnding(sim: Sim, suffix: string): Call[] {
  return sim.calls.filter((call) => call.method === "POST" && call.url.endsWith(suffix));
}

function draftFor(part: string): { idempotencyKey: string; ifMatch: number | null; payload: unknown } | null {
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    if (!key?.startsWith("ads-draft:") || !key.includes(part)) continue;
    return JSON.parse(sessionStorage.getItem(key) ?? "null") as { idempotencyKey: string; ifMatch: number | null; payload: unknown };
  }
  return null;
}

/** Holds the GET whose path ends with `part` until released; `answered` settles once the simulated API has replied. */
function holdHistory(sim: Sim, part: string): { release: () => void; answered: Promise<void> } {
  let release!: () => void;
  sim.holdGetPart = part;
  sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const reply = sim.fetch;
  sim.fetch = async (input, init) => {
    const response = await reply(input, init);
    if ((String(input).split("?")[0] ?? "").endsWith(part)) answer();
    return response;
  };
  return { release, answered };
}

async function openCharacter(id: string): Promise<HTMLFormElement> {
  const button = await screen.findByRole("button", { name: new RegExp(id.slice(0, 8)) });
  fireEvent.click(button);
  const heading = await screen.findByRole("heading", { name: "当前版本" });
  const form = heading.closest("form");
  if (!form) throw new Error("missing character editor");
  return form;
}

describe("workbench review interactions against a simulated API", () => {
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the submit path and body on the character selected after a late response", async () => {
    const sim = createSim();
    let release!: () => void;
    sim.holdGetPart = `/characters/${CHAR_A}/revisions`;
    sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt("focus=character");
    await screen.findByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }));
    const editor = await openCharacter(CHAR_B);
    expect((within(editor).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色乙");
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色乙");
    fireEvent.change(within(formOf("当前版本")).getByLabelText("正文"), { target: { value: "只提交乙" } });
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    const saved = postsEnding(sim, `/characters/${CHAR_B}/revisions`);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.url).toContain(CHAR_B);
    expect(saved[0]?.url).not.toContain(CHAR_A);
    expect(saved[0]?.body).toMatchObject({ content: { text: "只提交乙" } });
  });

  it("hides the previous character form when the next history load fails", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    const editor = await openCharacter(CHAR_A);
    expect((within(editor).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色甲");
    sim.failGetPart = `/characters/${CHAR_B}/revisions`;
    fireEvent.click(screen.getByRole("button", { name: new RegExp(CHAR_B.slice(0, 8)) }));
    expect(await screen.findByText("版本加载失败")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "当前版本" })).toBeNull();
    expect(screen.queryByDisplayValue("角色甲")).toBeNull();
  });

  it("keeps a character chosen in the same task the list first appears, reads its history and shows it", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    // Click from the DOM mutation that first adds the list: before the pane's own effects have run.
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        const button = screen.queryByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) });
        if (!button) return;
        observer.disconnect();
        fireEvent.click(button);
        resolve();
      });
      observer.observe(document.body, { subtree: true, childList: true });
    });
    const editor = await screen.findByRole("heading", { name: "当前版本" });
    expect(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }).getAttribute("aria-pressed")).toBe("true");
    expect(sim.calls.filter((call) => call.method === "GET" && call.url.endsWith(`/characters/${CHAR_A}/revisions`))).toHaveLength(1);
    expect((within(editor.closest("form")!).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色甲");
  });

  it("keeps the chosen character when the project base is read again", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    await openCharacter(CHAR_A);
    const listReads = () => sim.calls.filter((call) => call.method === "GET" && call.url === `/api/v1/projects/${PROJECT}/characters`).length;
    const before = listReads();
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByRole("heading", { name: "当前版本" })).toBeTruthy());
    expect(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }).getAttribute("aria-pressed")).toBe("true");
    expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色甲");
  });

  it("serializes two character creations, keeps later typing and rereads a conflicting project before retry", async () => {
    const sim = createSim();
    const read = sim.fetch;
    const projectPath = `/api/v1/projects/${PROJECT}`;
    const names: string[] = [];
    const versions: number[] = [];
    let version = 5;
    let release!: () => void;
    const firstRead = new Promise<void>(resolve => { release = resolve; });
    sim.fetch = async (url, init) => {
      if (url === projectPath) {
        if (names.length === 1) await firstRead;
        return json({ id: PROJECT, title: "测试", premise: "", version, status: "ACTIVE" });
      }
      if (url === projectPath + "/characters") {
        if (init?.method !== "POST") return json({ items: names.map((name, index) => ({
          ...listAggregate(`char-${index}`), name,
        })), nextCursor: null });
        const expected = Number(new Headers(init.headers).get("If-Match"));
        versions.push(expected);
        if (expected !== version) return fail(409, "REVISION_CONFLICT", "Project version did not match");
        names.push(JSON.parse(String(init.body)).name);
        version++;
        return json({ entityId: `char-${names.length - 1}` }, 201);
      }
      return read(url, init);
    };
    install(sim);
    const first = renderAt("focus=character");
    await screen.findByRole("heading", { name: "新建角色" });
    const form = formOf("新建角色");
    const save = within(form).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement;
    fireEvent.change(within(form).getByLabelText("名称"), { target: { value: "小杰" } });
    fireEvent.click(save);
    await waitFor(() => expect(names).toEqual(["小杰"]));
    expect(save.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText("名称"), { target: { value: "司机" } });
    fireEvent.change(within(form).getByLabelText("正文"), { target: { value: "珍惜全家福" } });
    fireEvent.submit(form);
    expect(versions).toEqual([5]);
    release();
    await waitFor(() => expect(save.disabled).toBe(false));
    // Another writer updates the project between our read and the next click.
    version = 9;
    fireEvent.click(save);
    await screen.findByText("内容已更新，已载入最新版本，请确认后再保存");
    expect(field("entity-name").value).toBe("司机");
    expect(field("entity-text").value).toBe("珍惜全家福");
    expect(versions).toEqual([5, 6]);
    fireEvent.click(save);
    await screen.findByRole("button", { name: /司机/ });
    expect(versions).toEqual([5, 6, 9]);
    expect(names).toEqual(["小杰", "司机"]);
    expect(draftFor("character:new")).toBeNull();
    first.unmount();
    renderAt("focus=character");
    await screen.findByRole("button", { name: /司机/ });
    expect(field("entity-name").value).toBe("");
    expect(draftFor("character:new")).toBeNull();
  });

  it("retries just the failed list read after the character write was accepted", async () => {
    const sim = createSim();
    const read = sim.fetch;
    const path = `/api/v1/projects/${PROJECT}/characters`;
    let writes = 0;
    let failRead = true;
    sim.fetch = async (url, init) => {
      if (url !== path) return read(url, init);
      if (init?.method === "POST") {
        writes++;
        return json({ entityId: CHAR_A }, 201);
      }
      if (writes && failRead) return fail(503, "UNAVAILABLE", "读取失败");
      return json({ items: writes ? [{ ...listAggregate(CHAR_A), name: "司机" }] : [], nextCursor: null });
    };
    install(sim);
    renderAt("focus=character");
    await screen.findByRole("heading", { name: "新建角色" });
    const form = formOf("新建角色");
    fireEvent.change(within(form).getByLabelText("名称"), { target: { value: "司机" } });
    fireEvent.click(within(form).getByRole("button", { name: "保存新版本" }));
    await within(form).findByText("已保存，列表尚未刷新。");
    expect(draftFor("character:new")).toBeNull();
    failRead = false;
    fireEvent.click(within(form).getByRole("button", { name: "重新载入" }));
    await screen.findByRole("button", { name: /司机/ });
    expect(writes).toBe(1);
    expect(within(form).getByRole("button", { name: "保存新版本" })).toBeTruthy();
  });

  it("reopens a bookmarked shot and its saved image beyond the first storyboard page", async () => {
    const sim = createSim();
    const read = sim.fetch;
    const assetId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const pages: string[] = [];
    sim.fetch = async (url, init) => {
      const request = new URL(url, "http://test");
      if (!request.pathname.endsWith("/scenes/scene-1/shots")) return read(url, init);
      const cursor = request.searchParams.get("cursor");
      pages.push(cursor ?? "first");
      if (!cursor) return json({ items: [listAggregate(SHOT_A)], nextCursor: "second" });
      return json({ items: [{ ...listAggregate(SHOT_B), storyboard: {
        ordinal: 2, shotType: "近景", camera: "", action: "少年递还照片", dialogue: null,
        durationHint: null, plannedDurationMs: null, promptText: "雨夜末班车", sourceScene: "车站", location: null,
        characters: [], candidates: [{ id: assetId, kind: "IMAGE", status: "ACTIVE", storageProvider: "s3" }], selectedAssetId: null,
      } }], nextCursor: null });
    };
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_B}`);
    await screen.findByText("已加载 2 个分镜");
    expect(document.querySelector(`img[src="/api/v1/real-media/assets/${assetId}/content"]`)).not.toBeNull();
    expect(pages).toContain("second");
    expect(sim.calls.every(call => call.method === "GET")).toBe(true);
  });

  it("creates three shots against the newest scene version, keeps the conflict draft and updates the list count", async () => {
    const sim = createSim();
    const read = sim.fetch;
    let version = 4;
    let source = "approved-v1";
    const ids = ["existing"];
    const ordinals = [7];
    const attempted: [number, string, number][] = [];
    sim.fetch = async (url, init) => {
      const path = url.split("?")[0]!;
      if (path.endsWith("/scenes/scene-1/revisions") && init?.method === "GET") return json({
        aggregate: aggregate("scene-1", version, source, "APPROVED", 1, source),
        items: [sceneRevision(source, 1, "雨夜", "APPROVED", "CURRENT")],
      });
      if (path.endsWith("/scenes/scene-1/shots")) {
        if (init?.method !== "POST") {
          const offset = Number(new URL(url, "http://test").searchParams.get("cursor") ?? "0");
          const all = ids.map((id, index) => ({
            ...listAggregate(id),
            storyboard: {
              ordinal: ordinals[index], shotType: "中景", camera: "固定", action: "站立", dialogue: null,
              durationHint: null, plannedDurationMs: null, promptText: "", sourceScene: "雨夜", location: null,
              characters: [], candidates: [], selectedAssetId: null,
            },
          }));
          return json({ items: all.slice(offset, offset + 2), nextCursor: offset + 2 < all.length ? String(offset + 2) : null });
        }
        const expected = Number(new Headers(init.headers).get("If-Match"));
        const body = JSON.parse(String(init.body));
        attempted.push([expected, body.sourceSceneRevisionId, body.ordinal]);
        if (expected !== version || body.sourceSceneRevisionId !== source) {
          return fail(409, "REVISION_CONFLICT", "Source revision did not match");
        }
        expect(ordinals).not.toContain(body.ordinal);
        ordinals.push(body.ordinal);
        ids.push(`shot-${ids.length}`);
        version++;
        return json({ entityId: ids.at(-1) }, 201);
      }
      return read(url, init);
    };
    install(sim);
    renderAt("focus=scene&episode=1&scene=scene-1");
    fireEvent.click(await screen.findByRole("button", { name: "新增分镜" }));
    const form = formOf("新建镜头");
    const save = within(form).getByRole("button", { name: "创建分镜" });
    for (let i = 1; i <= 3; i++) {
      if (i === 2) { version = 8; source = "approved-v2"; }
      fireEvent.change(field("new-shot-action"), { target: { value: `动作${i}` } });
      fireEvent.click(save);
      if (i === 2) {
        await screen.findByText("内容已更新，已载入最新版本，请确认后再保存");
        expect(field("new-shot-action").value).toBe("动作2");
        expect(draftFor("shot-new:scene-1")?.payload).toMatchObject({ action: "动作2" });
        expect(ids).toHaveLength(2);
        fireEvent.click(save);
      }
      await screen.findByText(`已加载 ${i + 1} 个分镜`);
      await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
      expect(draftFor("shot-new:scene-1")).toBeNull();
    }
    expect(attempted).toEqual([[4, "approved-v1", 8], [5, "approved-v1", 9], [8, "approved-v2", 9], [9, "approved-v2", 10]]);
  });

  it("drops the choice when the kind changes, and a late history answer of the old kind shows nothing", async () => {
    const sim = createSim();
    const { release, answered } = holdHistory(sim, `/characters/${CHAR_A}/revisions`);
    install(sim);
    renderAt("focus=character");
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }));
    expect(await screen.findByText("正在加载版本")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("navigation", { name: "创作步骤" })).getByRole("button", { name: "场地" }));
    await screen.findByRole("heading", { name: "新建场地" });
    release();
    await answered;
    await act(async () => undefined);
    expect(screen.queryByRole("heading", { name: "当前版本" })).toBeNull();
    expect(screen.queryByText("正在加载版本")).toBeNull();
    fireEvent.click(within(screen.getByRole("navigation", { name: "创作步骤" })).getByRole("button", { name: "角色" }));
    await screen.findByRole("heading", { name: "新建角色" });
    expect(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("heading", { name: "当前版本" })).toBeNull();
    expect(screen.getByText("选择一个对象后显示版本。")).toBeTruthy();
  });

  it("drops the choice when the project changes, and the old project's late history answer shows nothing", async () => {
    const sim = createSim();
    const { release, answered } = holdHistory(sim, `/characters/${CHAR_A}/revisions`);
    install(sim);
    type Props = Parameters<typeof EntityPane>[0];
    const pane = (projectId: string, entityIds: string[]) => createElement(EntityPane, {
      project: { id: projectId, title: projectId, premise: "", version: 1, status: "ACTIVE" },
      kind: "character",
      page: { scope: projectId, items: entityIds.map((id) => listAggregate(id)), nextCursor: null } as Props["page"],
      episodes: [], onMore: () => undefined, onSaved: async () => undefined, onStatus: () => undefined,
    });
    const view = render(pane(PROJECT, [CHAR_A, CHAR_B]));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }));
    expect(screen.getByText("正在加载版本")).toBeTruthy();
    view.rerender(pane("project-2", [CHAR_B]));
    expect(screen.queryByText("正在加载版本")).toBeNull();
    release();
    await answered;
    await act(async () => undefined);
    expect(screen.queryByRole("heading", { name: "当前版本" })).toBeNull();
    expect(screen.getByRole("button", { name: new RegExp(CHAR_B.slice(0, 8)) }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(CHAR_B.slice(0, 8)) }));
    expect((within(await screen.findByRole("heading", { name: "当前版本" }).then((node) => node.closest("form")!)).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色乙");
    expect(sim.calls.filter((call) => call.method === "GET" && call.url.includes("/revisions")).map((call) => call.url)).toEqual([
      `/api/v1/projects/${PROJECT}/characters/${CHAR_A}/revisions`, `/api/v1/projects/project-2/characters/${CHAR_B}/revisions`,
    ]);
  });

  it("opens a focused entity on mount and again for a new nonce in the same scope", async () => {
    const sim = createSim();
    install(sim);
    type Props = Parameters<typeof EntityPane>[0];
    const pane = (focus: Props["focus"]) => createElement(EntityPane, {
      project: { id: PROJECT, title: PROJECT, premise: "", version: 1, status: "ACTIVE" },
      kind: "character",
      page: { scope: PROJECT, items: [listAggregate(CHAR_A), listAggregate(CHAR_B)], nextCursor: null } as Props["page"],
      episodes: [], onMore: () => undefined, onSaved: async () => undefined, onStatus: () => undefined, focus,
    });
    const view = render(pane({ entityId: CHAR_B, nonce: 1 }));
    expect((within((await screen.findByRole("heading", { name: "当前版本" })).closest("form")!).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色乙");
    await waitFor(() => expect(document.activeElement?.closest("[data-entity-editor]")?.getAttribute("data-entity-editor")).toBe(CHAR_B));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(CHAR_A.slice(0, 8)) }));
    await waitFor(() => expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色甲"));
    view.rerender(pane({ entityId: CHAR_B, nonce: 2 }));
    await waitFor(() => expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("角色乙"));
    expect(screen.getByRole("button", { name: new RegExp(CHAR_B.slice(0, 8)) }).getAttribute("aria-pressed")).toBe("true");
  });

  it("restores a new-entity draft for its own kind and drops the other kind", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "临时甲" } });
    fireEvent.change(screen.getByLabelText("正文"), { target: { value: "正文甲" } });
    fireEvent.click(screen.getByRole("button", { name: "场地" }));
    await waitFor(() => expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe(""));
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "角色" }));
    await waitFor(() => expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("临时甲"));
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("正文甲");
  });

  it("round-trips advanced JSON and restores an incomplete draft after remount", async () => {
    const sim = createSim();
    install(sim);
    const view = renderAt("focus=character");
    const editor = await openCharacter(CHAR_A);
    fireEvent.change(within(editor).getByLabelText("正文"), { target: { value: "甲乙" } });
    fireEvent.click(within(editor).getByRole("button", { name: "高级 JSON" }));
    expect((within(formOf("当前版本")).getByLabelText("高级 JSON") as HTMLTextAreaElement).value).toContain("甲乙");
    fireEvent.change(within(formOf("当前版本")).getByLabelText("高级 JSON"), { target: { value: '{\n  "note": "保留",\n  "text": "甲乙"\n}' } });
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "返回正文" }));
    expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("甲乙");
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "高级 JSON" }));
    expect((within(formOf("当前版本")).getByLabelText("高级 JSON") as HTMLTextAreaElement).value).toContain("保留");
    fireEvent.change(within(formOf("当前版本")).getByLabelText("高级 JSON"), { target: { value: '{ "text": "甲乙", "note":' } });
    view.unmount();
    renderAt("focus=character");
    await openCharacter(CHAR_A);
    await waitFor(() => expect((within(formOf("当前版本")).getByLabelText("高级 JSON") as HTMLTextAreaElement).value).toBe('{ "text": "甲乙", "note":'));
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "返回正文" }));
    expect(await screen.findByText("JSON 尚未完成，不能返回正文")).toBeTruthy();
  });

  it("keeps text typed during an in-flight character save", async () => {
    const sim = createSim();
    let release!: () => void;
    sim.characterPostGate = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    const view = renderAt("focus=character");
    const editor = await openCharacter(CHAR_A);
    fireEvent.change(within(editor).getByLabelText("正文"), { target: { value: "第一" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存新版本" }));
    fireEvent.change(within(formOf("当前版本")).getByLabelText("正文"), { target: { value: "第二" } });
    expect(postsEnding(sim, `/characters/${CHAR_A}/revisions`)).toHaveLength(1);
    expect(postsEnding(sim, `/characters/${CHAR_A}/revisions`)[0]?.body).toMatchObject({ content: { text: "第一" } });
    expect(draftFor(`character:${CHAR_A}`)?.payload).toMatchObject({ text: "第二" });
    // "第二" already exists before the reply. Wait for the acknowledgement AND the
    // refreshed revision before remounting, so late save callbacks are actually covered.
    release();
    await screen.findByText("已保存");
    await screen.findByText(/已看到的并发版本 2/);
    expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("第二");
    expect(draftFor(`character:${CHAR_A}`)?.payload).toMatchObject({ text: "第二" });
    view.unmount();
    renderAt("focus=character");
    await openCharacter(CHAR_A);
    await screen.findByText(/已看到的并发版本 2/);
    expect((within(formOf("当前版本")).getByLabelText("正文") as HTMLTextAreaElement).value).toBe("第二");
    expect(postsEnding(sim, `/characters/${CHAR_A}/revisions`)).toHaveLength(1);
  });

  it("blocks a normal save after 409 and confirms only the snapshot already shown", async () => {
    const sim = createSim();
    sim.storyConflict = true;
    install(sim);
    renderAt("focus=story");
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "我的故事草稿" } });
    fireEvent.click(within(formOf("故事")).getByRole("button", { name: "保存新版本" }));
    const comparison = await screen.findByRole("region", { name: "保存冲突对照" });
    const confirm = within(comparison).getByRole("button", { name: "用我的内容保存为第 3 版" });
    expect(within(screen.getByRole("region", { name: "第 1 行差异" })).getByText("服务器版本")).toBeTruthy();
    expect(within(formOf("故事")).queryByRole("button", { name: "保存新版本" })).toBeNull();
    expect(postsEnding(sim, "/stories")).toHaveLength(1);
    fireEvent.click(confirm);
    const confirmNewer = await within(comparison).findByRole("button", { name: "用我的内容保存为第 4 版" });
    expect(postsEnding(sim, "/stories").map((call) => call.ifMatch)).toEqual(["1", "2"]);
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("我的故事草稿");
    fireEvent.click(confirmNewer);
    await screen.findByText("已保存");
    const storyPosts = postsEnding(sim, "/stories");
    expect(storyPosts.map((call) => call.ifMatch)).toEqual(["1", "2", "9"]);
    expect(storyPosts[2]?.body).toMatchObject({ content: { text: "我的故事草稿" } });
    expect(storyPosts[2]?.key).toBeTruthy();
    expect(storyPosts[2]?.key).not.toBe(storyPosts[1]?.key);
  });

  it("keeps the story draft when the conflict baseline cannot be read", async () => {
    const sim = createSim();
    sim.storyConflict = true;
    sim.failStoryBaseline = true;
    install(sim);
    renderAt("focus=story");
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "我的故事草稿" } });
    fireEvent.click(within(formOf("故事")).getByRole("button", { name: "保存新版本" }));
    expect(await screen.findByText(/未能读取新基线，草稿保留/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "用我的内容保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("我的故事草稿");
    expect(postsEnding(sim, "/stories")).toHaveLength(1);
  });

  it("rereads after REVIEW_CONFLICT and keeps the note until the user decides on the new review state", async () => {
    const sim = createSim();
    const fallback = sim.fetch;
    const project = `/api/v1/projects/${PROJECT}`;
    const writes: Call[] = [];
    let canRead = false;
    let release!: () => void;
    const reread = new Promise<void>(resolve => { release = resolve; });
    sim.fetch = async (url, init) => {
      if (url === project) return json({ id: PROJECT, title: "末班车", premise: "", version: writes.length + 2, status: "ACTIVE" });
      if (url === `${project}/stories`) {
        if (writes.length) {
          await reread;
          if (!canRead) return fail(503, "UNAVAILABLE", "读取暂不可用");
        }
        return json({ items: [{ ...storyRevision("雨夜归还照片"), reviewVersion: writes.length + 1,
          reviewStatus: ["DRAFT", "IN_REVIEW", "APPROVED"][writes.length] }], nextCursor: null });
      }
      if (url === `${project}/stories/story-1/review` && init?.method === "POST") {
        const headers = new Headers(init.headers);
        writes.push({ url, method: "POST", body: JSON.parse(String(init.body)),
          ifMatch: headers.get("if-match"), key: headers.get("idempotency-key") });
        return writes.length === 1 ? fail(409, "REVIEW_CONFLICT", "Review version did not match") : json({ rowVersion: 4, reviewVersion: 3 });
      }
      return fallback(url, init);
    };
    install(sim);
    renderAt("focus=story");
    const submit = await screen.findByRole("button", { name: "提交审核" });
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "请保留结尾的对白" } });
    fireEvent.click(submit);
    await screen.findByText("内容已更新，正在载入最新版本…");
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    release();
    await screen.findByText("未能载入最新版本，审核备注已保留。");
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(writes).toHaveLength(1);
    canRead = true;
    fireEvent.click(screen.getByRole("button", { name: "重新载入" }));
    await screen.findByText("内容已更新，已载入最新版本，请确认后再保存");
    expect(writes).toHaveLength(1);
    expect((screen.getByLabelText("备注") as HTMLTextAreaElement).value).toBe("请保留结尾的对白");
    fireEvent.click(screen.getByRole("button", { name: "通过" }));
    await waitFor(() => expect(screen.queryByText("内容已更新，已载入最新版本，请确认后再保存")).toBeNull());
    expect(writes.map(({ ifMatch, body }) => ({ ifMatch, body }))).toEqual([
      { ifMatch: "2", body: { to: "IN_REVIEW", expectedReviewVersion: 1, reviewNote: "请保留结尾的对白" } },
      { ifMatch: "3", body: { to: "APPROVED", expectedReviewVersion: 2, reviewNote: "请保留结尾的对白" } },
    ]);
    expect(writes[1]?.key).toBeTruthy();
    expect(writes[1]?.key).not.toBe(writes[0]?.key);
  });

  function installStaleScript(status: "DRAFT" | "APPROVED") {
    const sim = createSim();
    const fallback = sim.fetch;
    const path = `/api/v1/projects/${PROJECT}/episodes`;
    const scriptPath = `${path}/episode-1/scripts`;
    const writes: Array<{ ifMatch: string | null; body: Record<string, unknown> }> = [];
    const stale = { ...scriptRevision(), reviewStatus: status, freshnessStatus: "STALE", sourceStoryRevisionId: "previous-story" };
    let items = [stale];
    sim.fetch = async (url, init) => {
      const current = items[0]!;
      if (url === path) return json({ items: [{ ...episode(), rowVersion: writes.length + 3, currentScriptRevisionId: current.id,
        approvedScriptRevisionId: status === "APPROVED" && current.freshnessStatus === "STALE" ? current.id : null,
        currentScriptReviewStatus: current.reviewStatus, currentScriptFreshnessStatus: current.freshnessStatus }] });
      if (url === scriptPath && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ ifMatch: new Headers(init.headers).get("If-Match"), body });
        items = [{ ...current, id: `script-saved-${writes.length}`, revisionNo: current.revisionNo + 1, content: body.content,
          reviewStatus: "DRAFT", sourceStoryRevisionId: body.sourceStoryRevisionId, freshnessStatus: "CURRENT" }, ...items];
        return json({ id: items[0]!.id, revisionNo: items[0]!.revisionNo }, 201);
      }
      if (url === scriptPath) return json({ items, nextCursor: null });
      return fallback(url, init);
    };
    install(sim);
    return { sim, writes };
  }

  it("saves an unchanged stale episode draft against the current approved story and keeps history", async () => {
    const { sim, writes } = installStaleScript("DRAFT");
    renderAt("focus=script&episode=1");
    const editor = await screen.findByLabelText("正文");
    const form = within(editor.closest("form")!);
    expect((editor as HTMLTextAreaElement).value).toBe("剧本");
    const save = form.getByRole("button", { name: "保存为第 2 版" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await screen.findByText("已保存为第 2 版，还没有提交审核。");
    expect((within(screen.getByDisplayValue("剧本").closest("form")!).getByRole("button", { name: "提交第 2 版审核" }) as HTMLButtonElement).disabled).toBe(false);
    expect(writes).toEqual([{ ifMatch: "3", body: {
      sourceStoryRevisionId: "story-1", storyRevisionId: "story-1", content: { text: "剧本" },
    } }]);
    expect(screen.getByText("第 1 版")).toBeTruthy();
    expect(postsEnding(sim, "/review")).toHaveLength(0);
  });

  it("saves an unchanged stale approved episode script against the current approved story", async () => {
    const { writes } = installStaleScript("APPROVED");
    renderAt("focus=script&episode=1");
    const form = within((await screen.findByLabelText("正文")).closest("form")!);
    const save = form.getByRole("button", { name: "保存为第 2 版" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await screen.findByText("已保存为第 2 版，还没有提交审核。");
    expect((within(screen.getByDisplayValue("剧本").closest("form")!).getByRole("button", { name: "提交第 2 版审核" }) as HTMLButtonElement).disabled).toBe(false);
    expect(writes[0]?.body).toEqual({
      sourceStoryRevisionId: "story-1", storyRevisionId: "story-1", content: { text: "剧本" },
    });
  });

  it("treats advanced JSON field edits as unsaved after returning to the text editor", async () => {
    const sim = createSim();
    const fallback = sim.fetch;
    const path = `/api/v1/projects/${PROJECT}/episodes`;
    const scriptPath = `${path}/episode-1/scripts`;
    const writes: Array<{ ifMatch: string | null; body: Record<string, unknown> }> = [];
    let revision = { ...scriptRevision(), reviewStatus: "DRAFT", content: { text: "剧本" } };
    sim.fetch = async (url, init) => {
      if (url === path) return json({ items: [{ ...episode(), rowVersion: writes.length + 3, currentScriptRevisionId: revision.id,
        approvedScriptRevisionId: null, currentScriptReviewStatus: revision.reviewStatus, currentScriptFreshnessStatus: "CURRENT" }] });
      if (url === scriptPath && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ ifMatch: new Headers(init.headers).get("If-Match"), body });
        revision = { ...revision, id: "script-json", revisionNo: 2, content: body.content };
        return json({ id: revision.id, revisionNo: revision.revisionNo }, 201);
      }
      if (url === scriptPath) return json({ items: [revision], nextCursor: null });
      return fallback(url, init);
    };
    install(sim);
    renderAt("focus=script&episode=1");
    const form = within((await screen.findByLabelText("正文")).closest("form")!);
    expect((form.getByRole("button", { name: "提交第 1 版审核" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(form.getByRole("button", { name: "高级 JSON" }));
    fireEvent.change(form.getByLabelText("高级 JSON"), { target: { value: '{\n  "beat": "车门",\n  "text": "剧本"\n}' } });
    fireEvent.click(form.getByRole("button", { name: "返回正文" }));
    expect((form.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("剧本");
    const save = form.getByRole("button", { name: "保存为第 2 版" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await screen.findByText("已保存为第 2 版，还没有提交审核。");
    expect(writes).toEqual([{ ifMatch: "3", body: {
      sourceStoryRevisionId: "story-1", storyRevisionId: "story-1", content: { beat: "车门", text: "剧本" },
    } }]);
  });

  it("only rereads the episode after its review write succeeds but the refresh fails", async () => {
    const sim = createSim();
    const fallback = sim.fetch;
    const path = `/api/v1/projects/${PROJECT}/episodes`;
    const scriptPath = `${path}/episode-1/scripts`;
    const reviewPath = `${scriptPath}/script-new/review`;
    let reviewWrites = 0;
    let canReadAgain = false;
    sim.fetch = async (url, init) => {
      if (url === reviewPath && init?.method === "POST") {
        reviewWrites++;
        expect(new Headers(init.headers).get("If-Match")).toBe("3");
        expect(JSON.parse(String(init.body))).toMatchObject({ to: "IN_REVIEW", expectedReviewVersion: 1 });
        return json({ rowVersion: 4, reviewVersion: 2 });
      }
      const status = reviewWrites ? "IN_REVIEW" : "DRAFT";
      if (url === path) {
        if (reviewWrites && !canReadAgain) return fail(503, "UNAVAILABLE", "暂时无法读取");
        return json({ items: [{ ...episode(), approvedScriptRevisionId: null, currentScriptReviewStatus: status,
          rowVersion: reviewWrites ? 4 : 3 }] });
      }
      if (url === scriptPath) {
        return json({ items: [{ ...scriptRevision(), revisionNo: 4, reviewStatus: status, reviewVersion: reviewWrites + 1 }], nextCursor: null });
      }
      return fallback(url, init);
    };
    install(sim);
    renderAt("focus=script&episode=1");
    const editor = (await screen.findByLabelText("正文")).closest("form")!;
    const editorSubmit = within(editor).getByRole("button", { name: "提交第 4 版审核" }) as HTMLButtonElement;
    const review = screen.getByRole("complementary", { name: "版本与审核" });
    const submit = within(review).getByRole("button", { name: "提交第 4 版审核" }) as HTMLButtonElement;
    expect(editorSubmit.getAttribute("form")).toBe(submit.form?.id);
    fireEvent.click(submit);
    await screen.findByText(/审核请求已受理，暂未读取最新状态/);
    expect(submit.disabled).toBe(true);
    expect(editorSubmit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(reviewWrites).toBe(1);
    canReadAgain = true;
    fireEvent.click(screen.getByRole("button", { name: "重新载入" }));
    await screen.findByRole("button", { name: "通过第 4 版" });
    expect(reviewWrites).toBe(1);
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("剧本");
  });

  it("refreshes character history after save and lets review continue on the new baseline", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    const editor = await openCharacter(CHAR_A);
    fireEvent.change(within(editor).getByLabelText("正文"), { target: { value: "角色甲修订" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存新版本" }));
    expect((await screen.findAllByText(/第 2 版/)).length).toBeGreaterThan(0);
    expect(screen.getByText("左侧版本")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提交审核" }));
    fireEvent.click(await screen.findByRole("button", { name: "通过" }));
    expect((await screen.findAllByText(/已通过 APPROVED/)).length).toBeGreaterThan(0);
    const reviews = sim.calls.filter((call) => call.method === "POST" && call.url.includes("/review"));
    expect(reviews.map((call) => ({ ifMatch: call.ifMatch, body: call.body }))).toEqual([
      { ifMatch: "2", body: { to: "IN_REVIEW", expectedReviewVersion: 1 } },
      { ifMatch: "3", body: { to: "APPROVED", expectedReviewVersion: 2 } },
    ]);
    expect(reviews[0]?.url).toContain("rev-2");
    fireEvent.change(within(formOf("当前版本")).getByLabelText("正文"), { target: { value: "角色甲再修订" } });
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "保存新版本" }));
    await waitFor(() => expect(postsEnding(sim, `/characters/${CHAR_A}/revisions`).map((call) => call.ifMatch)).toEqual(["1", "4"]));
  });

  it("saves a character revision against the newly approved current script", async () => {
    const sim = createSim();
    sim.characterSourceId = "script-old";
    install(sim);
    renderAt("focus=character");
    const editor = await openCharacter(CHAR_A);
    fireEvent.change(within(editor).getByLabelText("正文"), { target: { value: "换来源后的正文" } });
    const before = draftFor(`character:${CHAR_A}`)?.idempotencyKey;
    const source = within(editor).getByLabelText("来源") as HTMLSelectElement;
    expect(Array.from(source.options).map((option) => option.value)).toEqual(["", "script-new"]);
    expect((within(editor).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(source, { target: { value: "script-new" } });
    const after = draftFor(`character:${CHAR_A}`)?.idempotencyKey;
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    fireEvent.click(within(formOf("当前版本")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    const saved = postsEnding(sim, `/characters/${CHAR_A}/revisions`);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.body).toMatchObject({ sourceScriptRevisionId: "script-new", content: { text: "换来源后的正文" } });
    expect(saved[0]?.key).toBe(after);
    expect(sim.calls.filter((call) => call.method === "POST" && call.url.includes("/scripts/"))).toHaveLength(0);
  });

  it("restores scene fields and keeps heading typed during an in-flight save", async () => {
    const sim = createSim();
    install(sim);
    const first = renderAt("focus=scene&episode=1&scene=scene-1");
    fireEvent.change(await screen.findByLabelText("标题"), { target: { value: "未提交标题" } });
    fireEvent.change(field("edit-summary"), { target: { value: "未提交摘要" } });
    fireEvent.change(field("edit-time"), { target: { value: "黄昏" } });
    first.unmount();
    const restored = renderAt("focus=scene&episode=1&scene=scene-1");
    await waitFor(() => {
      expect(field("edit-heading").value).toBe("未提交标题");
      expect(field("edit-summary").value).toBe("未提交摘要");
      expect(field("edit-time").value).toBe("黄昏");
    });
    let release!: () => void;
    sim.scenePostGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "场景一" } });
    fireEvent.click(within(formOf("原标题")).getByRole("button", { name: "保存新版本" }));
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "场景二" } });
    release();
    await screen.findByText("已保存");
    expect(draftFor("scene:scene-1")).toMatchObject({ ifMatch: 2, payload: { heading: "场景二", summary: "未提交摘要" } });
    expect(postsEnding(sim, "/scenes/scene-1/revisions")[0]?.ifMatch).toBe("2");
    restored.unmount();
    renderAt("focus=scene&episode=1&scene=scene-1");
    await waitFor(() => expect(field("edit-heading").value).toBe("场景二"));
    expect(field("edit-summary").value).toBe("未提交摘要");
    expect(screen.getAllByText(/第 3 版/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/第 2 版/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/第 1 版/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/原标题/).length).toBeGreaterThan(0);
    const sceneSave = within(formOf("场景一")).getByRole("button", { name: "保存新版本" });
    expect((sceneSave as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/已看到的并发版本 3/)).toBeTruthy();
    fireEvent.change(field("edit-heading"), { target: { value: "场景三" } });
    expect(draftFor("scene:scene-1")?.ifMatch).toBe(2);
    expect((field("edit-heading") as HTMLInputElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "故事" }));
    await screen.findByRole("heading", { name: "故事" });
    fireEvent.click(screen.getByRole("button", { name: "第 1 集" }));
    fireEvent.click(await screen.findByRole("button", { name: /场景 scene-1/ }));
    await waitFor(() => expect(field("edit-heading").value).toBe("场景三"));
    expect((within(formOf("场景一")).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    expect(draftFor("scene:scene-1")?.ifMatch).toBe(2);
  });

  it("blocks a scene save after 409 until the shown snapshot is confirmed", async () => {
    const sim = createSim();
    sim.sceneConflict = true;
    install(sim);
    renderAt("focus=scene&episode=1&scene=scene-1");
    fireEvent.change(await screen.findByLabelText("标题"), { target: { value: "我的场景" } });
    fireEvent.click(within(formOf("原标题")).getByRole("button", { name: "保存新版本" }));
    expect(await screen.findByText(/已看到的并发版本 5/)).toBeTruthy();
    expect(screen.getByText(/服务端场景/)).toBeTruthy();
    const save = within(formOf("原标题")).getByRole("button", { name: "保存新版本" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    expect(await screen.findByText(/已看到的并发版本 8/)).toBeTruthy();
    expect(postsEnding(sim, "/scenes/scene-1/revisions").map((call) => call.ifMatch)).toEqual(["2", "5"]);
    expect(field("edit-heading").value).toBe("我的场景");
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    await screen.findByText("已保存");
    const scenePosts = postsEnding(sim, "/scenes/scene-1/revisions");
    expect(scenePosts.map((call) => call.ifMatch)).toEqual(["2", "5", "8"]);
    expect(scenePosts[2]?.body).toMatchObject({ heading: "我的场景" });
    expect(scenePosts[2]?.key).not.toBe(scenePosts[1]?.key);
  });

  it("keeps a shot switch on the newly selected shot after a late response", async () => {
    const sim = createSim();
    let release!: () => void;
    sim.holdGetPart = `/shots/${SHOT_A}/revisions`;
    sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: `镜头 ${SHOT_B.slice(0, 8)}` }));
    await screen.findByRole("heading", { name: "镜头 2" });
    expect(field("shot-action").value).toBe("动作二");
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(field("shot-action").value).toBe("动作二");
    fireEvent.change(field("shot-action"), { target: { value: "只属于乙" } });
    fireEvent.click(within(formOf("镜头 2")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    const saved = postsEnding(sim, `/shots/${SHOT_B}/revisions`);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.url).toContain(SHOT_B);
    expect(saved[0]?.url).not.toContain(SHOT_A);
    expect(saved[0]?.body).toMatchObject({ action: "只属于乙" });
    fireEvent.click(screen.getByRole("button", { name: `镜头 ${SHOT_A.slice(0, 8)}` }));
    await screen.findByRole("heading", { name: "镜头 1" });
    expect(field("shot-action").value).toBe("动作一");
    fireEvent.change(field("shot-dialogue"), { target: { value: "甲的对白" } });
    fireEvent.click(screen.getByRole("button", { name: `镜头 ${SHOT_B.slice(0, 8)}` }));
    await screen.findByRole("heading", { name: "镜头 2" });
    expect(field("shot-dialogue").value).toBe("原对白");
    fireEvent.click(screen.getByRole("button", { name: `镜头 ${SHOT_A.slice(0, 8)}` }));
    await screen.findByRole("heading", { name: "镜头 1" });
    expect(field("shot-dialogue").value).toBe("甲的对白");
  });

  it("saves a shot revision against the current approved scene and leaves the stale revision", async () => {
    const sim = createSim();
    sim.shotUsesOldSource = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByText(/已过期 STALE/)).toBeTruthy();
    await screen.findByRole("heading", { name: "镜头 1" });
    fireEvent.change(field("shot-action"), { target: { value: "换来源动作" } });
    const before = draftFor(`shot:${SHOT_A}`)?.idempotencyKey;
    const source = field("shot-source");
    if (!(source instanceof HTMLSelectElement)) throw new Error("shot-source");
    const stale = Array.from(source.options).find((option) => option.value === "scene-rev-old");
    const current = Array.from(source.options).find((option) => option.value === "scene-rev-new");
    expect(stale?.disabled).toBe(true);
    expect(current?.disabled).toBe(false);
    expect((within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(source, { target: { value: "scene-rev-new" } });
    const after = draftFor(`shot:${SHOT_A}`)?.idempotencyKey;
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    const saved = postsEnding(sim, `/shots/${SHOT_A}/revisions`);
    expect(saved[0]?.body).toMatchObject({ sourceSceneRevisionId: "scene-rev-new", action: "换来源动作" });
    expect(saved[0]?.key).toBe(after);
    expect(screen.getByText(/已过期 STALE/)).toBeTruthy();
    expect(postsEnding(sim, "/scenes/scene-1/revisions")).toHaveLength(0);
  });

  it("blocks a shot save after 409 until the shown snapshot is confirmed", async () => {
    const sim = createSim();
    sim.shotConflict = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await screen.findByRole("heading", { name: "镜头 1" });
    fireEvent.change(field("shot-action"), { target: { value: "改动作" } });
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    expect(await screen.findByText(/已看到的并发版本 6/)).toBeTruthy();
    const save = within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    expect(await screen.findByText(/已看到的并发版本 11/)).toBeTruthy();
    expect(postsEnding(sim, `/shots/${SHOT_A}/revisions`).map((call) => call.ifMatch)).toEqual(["4", "6"]);
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    await screen.findByText("已保存");
    const shotPosts = postsEnding(sim, `/shots/${SHOT_A}/revisions`);
    expect(shotPosts.map((call) => call.ifMatch)).toEqual(["4", "6", "11"]);
    expect(shotPosts[2]?.body).toMatchObject({ action: "改动作" });
    expect(shotPosts[2]?.key).not.toBe(shotPosts[1]?.key);
  });

  it("blocks a refreshed scene draft on the baseline it displays and does not chase a later read", async () => {
    const sim = createSim();
    install(sim);
    const view = renderAt("focus=scene&episode=1&scene=scene-1");
    fireEvent.change(await screen.findByLabelText("标题"), { target: { value: "过期草稿" } });
    view.unmount();
    sim.sceneStale = true;
    sim.sceneStaleReads = 0;
    renderAt("focus=scene&episode=1&scene=scene-1");
    await waitFor(() => expect(field("edit-heading").value).toBe("过期草稿"));
    expect(screen.getAllByText(/已看到的并发版本 5/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/后台标题/).length).toBeGreaterThan(0);
    expect(draftFor("scene:scene-1")?.ifMatch).toBe(2);
    const save = within(formOf("后台标题")).getByRole("button", { name: "保存新版本" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field("edit-heading"), { target: { value: "过期草稿续" } });
    expect(draftFor("scene:scene-1")?.ifMatch).toBe(2);
    const postsBefore = postsEnding(sim, "/scenes/scene-1/revisions").length;
    fireEvent.click(save);
    expect(postsEnding(sim, "/scenes/scene-1/revisions")).toHaveLength(postsBefore);
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    await waitFor(() => expect(postsEnding(sim, "/scenes/scene-1/revisions").map((call) => call.ifMatch)).toEqual(["5"]));
    const confirmPost = postsEnding(sim, "/scenes/scene-1/revisions")[0];
    const postIndex = sim.calls.indexOf(confirmPost!);
    const readsBeforeConfirm = sim.calls.slice(0, postIndex).filter((call) => call.method === "GET" && call.url.endsWith("/scenes/scene-1/revisions"));
    expect(readsBeforeConfirm).toHaveLength(2);
    expect(confirmPost?.body).toMatchObject({ heading: "过期草稿续" });
  });

  it("restores a scene conflict after leaving and blocks confirmation to the displayed version", async () => {
    const sim = createSim();
    sim.sceneConflict = true;
    install(sim);
    renderAt("focus=scene&episode=1&scene=scene-1");
    fireEvent.change(await screen.findByLabelText("标题"), { target: { value: "我的场景" } });
    fireEvent.click(within(formOf("原标题")).getByRole("button", { name: "保存新版本" }));
    expect(await screen.findByText(/已看到的并发版本 5/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "故事" }));
    await screen.findByRole("heading", { name: "故事" });
    fireEvent.click(screen.getByRole("button", { name: "第 1 集" }));
    fireEvent.click(await screen.findByRole("button", { name: /场景 scene-1/ }));
    await waitFor(() => expect(field("edit-heading").value).toBe("我的场景"));
    expect(screen.getAllByText(/已看到的并发版本 8/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/更新场景/).length).toBeGreaterThan(0);
    const save = within(formOf("更新场景")).getByRole("button", { name: "保存新版本" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save);
    expect(postsEnding(sim, "/scenes/scene-1/revisions").map((call) => call.ifMatch)).toEqual(["2"]);
    fireEvent.click(screen.getByRole("button", { name: "确认后重新提交" }));
    await waitFor(() => expect(postsEnding(sim, "/scenes/scene-1/revisions").map((call) => call.ifMatch)).toEqual(["2", "8"]));
    expect(await screen.findByText(/已看到的并发版本 11/)).toBeTruthy();
    expect(field("edit-heading").value).toBe("我的场景");
    expect(postsEnding(sim, "/scenes/scene-1/revisions").map((call) => call.ifMatch)).toEqual(["2", "8"]);
  });

  it("keeps shot text typed during a save after the new revision is loaded", async () => {
    const sim = createSim();
    let release!: () => void;
    sim.shotPostGate = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    const view = renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await screen.findByRole("heading", { name: "镜头 1" });
    fireEvent.change(field("shot-action"), { target: { value: "动作甲" } });
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    fireEvent.change(field("shot-action"), { target: { value: "动作乙" } });
    release();
    await screen.findByText("已保存");
    await waitFor(() => expect(field("shot-action").value).toBe("动作乙"));
    expect(draftFor(`shot:${SHOT_A}`)?.ifMatch).toBe(4);
    expect(screen.getAllByText(/动作一/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/第 2 版/).length).toBeGreaterThan(0);
    expect((within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    expect((field("shot-action") as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(field("shot-action"), { target: { value: "动作丙" } });
    expect(draftFor(`shot:${SHOT_A}`)?.ifMatch).toBe(4);
    view.unmount();
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await waitFor(() => expect(field("shot-action").value).toBe("动作丙"));
    expect((within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "故事" }));
    await screen.findByRole("heading", { name: "故事" });
    fireEvent.click(screen.getByRole("button", { name: "第 1 集" }));
    fireEvent.click(await screen.findByRole("button", { name: /场景 scene-1/ }));
    fireEvent.click(await screen.findByRole("button", { name: "镜头 11111111" }));
    await waitFor(() => expect(field("shot-action").value).toBe("动作丙"));
    expect(draftFor(`shot:${SHOT_A}`)?.ifMatch).toBe(4);
  });

  it("restores a cleared optional field and keeps a missing field on the server value", async () => {
    const sim = createSim();
    sim.withLocation = true;
    install(sim);
    const sceneKey = `ads-draft:${PROJECT}:scene:scene-1:scene-rev-new`;
    sessionStorage.setItem(sceneKey, JSON.stringify({
      fingerprint: "seed-scene",
      idempotencyKey: "seed-scene",
      ifMatch: 2,
      payload: { heading: "只改标题", summary: "场景摘要", ordinal: 2, sourceScriptRevisionId: "script-new" },
    }));
    sessionStorage.setItem(`ads-active:${PROJECT}:scene:scene-1`, sceneKey);
    const sceneView = renderAt("focus=scene&episode=1&scene=scene-1");
    await waitFor(() => {
      expect(field("edit-heading").value).toBe("只改标题");
      expect(field("edit-time").value).toBe("白天");
      expect(field("edit-location").value).toBe("loc-rev-1");
    });
    fireEvent.change(field("edit-time"), { target: { value: "" } });
    fireEvent.change(field("edit-location"), { target: { value: "" } });
    sceneView.unmount();
    renderAt("focus=scene&episode=1&scene=scene-1");
    await waitFor(() => {
      expect(field("edit-heading").value).toBe("只改标题");
      expect(field("edit-time").value).toBe("");
      expect(field("edit-location").value).toBe("");
    });
    expect(draftFor("scene:scene-1")?.payload).toMatchObject({ timeOfDay: null, locationRevisionId: null });
    cleanup();

    const shotKey = `ads-draft:${PROJECT}:shot:${SHOT_A}:${SHOT_A}-rev`;
    sessionStorage.setItem(shotKey, JSON.stringify({
      fingerprint: "seed-shot",
      idempotencyKey: "seed-shot",
      ifMatch: 4,
      payload: {
        sourceSceneRevisionId: "scene-rev-new",
        ordinal: 1,
        shotType: "中景",
        camera: "固定",
        action: "只改动作",
        promptText: "原提示",
      },
    }));
    sessionStorage.setItem(`ads-active:${PROJECT}:shot:${SHOT_A}`, shotKey);
    const shotView = renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await waitFor(() => {
      expect(field("shot-action").value).toBe("只改动作");
      expect(field("shot-dialogue").value).toBe("原对白");
      expect(field("shot-duration").value).toBe("短");
    });
    fireEvent.change(field("shot-dialogue"), { target: { value: "" } });
    fireEvent.change(field("shot-duration"), { target: { value: "" } });
    shotView.unmount();
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await waitFor(() => {
      expect(field("shot-action").value).toBe("只改动作");
      expect(field("shot-dialogue").value).toBe("");
      expect(field("shot-duration").value).toBe("");
    });
    expect(draftFor(`shot:${SHOT_A}`)?.payload).toMatchObject({ dialogue: null, durationHint: null });
  });

  it("reloads scenes when a text task reaches a terminal state and keeps the script draft", async () => {
    const sim = createSim();
    sim.scenesAfterWorkflow = true;
    install(sim);
    const view = renderAt("focus=script&episode=1");
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "剧本草稿" } });
    expect(await screen.findByText("这一集还没有场景")).toBeTruthy();
    expect(await screen.findByText(/场景 scene-1/, {}, { timeout: 6000 })).toBeTruthy();
    await waitFor(() => expect(sim.workflowReads).toBeGreaterThanOrEqual(3));
    const reads = sim.workflowReads;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(sim.workflowReads).toBe(reads);
    view.unmount();
    renderAt("focus=script&episode=1");
    expect(await screen.findByText(/场景 scene-1/)).toBeTruthy();
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("剧本草稿");
  }, 15000);

  it("pauses workflow polling while hidden and rereads when the page returns", async () => {
    const sim = createSim();
    sim.scenesAfterWorkflow = true;
    install(sim);
    let hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    try {
      renderAt("focus=script&episode=1");
      fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "剧本草稿" } });
      expect(await screen.findByText("这一集还没有场景")).toBeTruthy();
      expect(sim.workflowReads).toBe(1);
      hidden = true;
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(sim.workflowReads).toBe(1);
      expect(screen.getByText("这一集还没有场景")).toBeTruthy();
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(await screen.findByText(/场景 scene-1/)).toBeTruthy();
      expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("剧本草稿");
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
  }, 15000);

  it("promotes submission of the saved draft and sends the save and review separately", async () => {
    const sim = createSim();
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await screen.findByRole("heading", { name: "镜头 1" });
    const form = within(formOf("镜头 1"));
    await form.findByRole("button", { name: "提交审核" });
    expect(form.queryByRole("button", { name: "保存新版本" })).toBeNull();
    fireEvent.change(field("shot-action"), { target: { value: "修改后再审核" } });
    expect(form.queryByRole("button", { name: "提交审核" })).toBeNull();
    fireEvent.click(form.getByRole("button", { name: "保存新版本" }));
    const submit = await form.findByRole("button", { name: "提交审核" });
    const saves = postsEnding(sim, `/shots/${SHOT_A}/revisions`);
    expect(saves).toHaveLength(1);
    expect(saves[0]?.body.action).toBe("修改后再审核");
    expect(postsEnding(sim, "/review")).toHaveLength(0);
    fireEvent.click(submit);
    await waitFor(() => expect(postsEnding(sim, `/shots/${SHOT_A}/revisions/${SHOT_A}-rev-5/review`)).toHaveLength(1));
    expect(postsEnding(sim, `/shots/${SHOT_A}/revisions`)).toHaveLength(1);
  });

  it("allows a current DRAFT storyboard preview while keeping approved-media actions disabled", async () => {
    const sim = createSim();
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const button = await screen.findByRole("button", { name: "生成 Mock 图片" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("先提交审核并通过这个镜头，才能生成演示素材")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "前往镜头审核" }));
    const target = document.getElementById(`shot-review-${SHOT_A}-rev`)!;
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(target.closest("[aria-label='检查面板']")?.className).not.toContain("hidden");
    expect(sim.calls.every(call => call.method === "GET")).toBe(true);
    for (const name of ["生成 Mock 视频", "生成 Mock 配音", "生成 Mock 字幕", "生成 Mock 音乐"]) {
      const approvedButton = screen.getByRole("button", { name });
      expect((approvedButton as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(approvedButton);
    }
    fireEvent.click(button);
    expect(await screen.findByText(/已受理，结果以任务和图片列表为准/)).toBeTruthy();
    expect(sim.calls.filter((call) => call.method === "POST" && call.url.includes("/generate-")))
      .toEqual([expect.objectContaining({ url: `/api/v1/shot-revisions/${SHOT_A}-rev/generate-image` })]);
  });

  it.each(["shotStale", "shotUsesOldSource"] as const)("blocks storyboard preview when %s", async (condition) => {
    const sim = createSim();
    sim[condition] = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const button = await screen.findByRole("button", { name: /生成 Mock 图片/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(sim.calls.filter((call) => call.url.includes("/generate-image"))).toHaveLength(0);
  });

  it("re-reads the revision's assets and compose candidates after a reuse, even after a failed first read (review P2)", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.imageReuse = true;
    sim.failAssetRead = 1;
    const revisionId = `${SHOT_A}-rev`;
    sim.imageAssets[revisionId] = [imageRecord(revisionId, "ACTIVE", "cccccccc-cccc-4ccc-8ccc-cccccccccccc")];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const assetReads = () => sim.calls.filter((call) => call.method === "GET" && call.url.endsWith(`/shot-revisions/${revisionId}/assets`)).length;
    // The media panel and the compose preflight read the list on mount; the first of those reads failed.
    const before = await settledReads(assetReads);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 图片" }));
    expect(await screen.findByText(/已复用同一输入的已有结果 cccccccc-cccc-4ccc-8ccc-cccccccccccc：没有新建任务，也没有新增费用/)).toBeTruthy();
    expect(screen.queryByText(/已受理，结果以任务和图片列表为准/)).toBeNull();
    await waitFor(() => expect(assetReads() - before).toBeGreaterThanOrEqual(2));
    const current = screen.getByRole("heading", { name: "当前版本图片" }).parentElement;
    await waitFor(() => expect(current?.textContent).toContain("cccccccc-cccc-4ccc-8ccc-cccccccccccc"));
    expect(screen.queryByText(/媒体列表刷新失败/)).toBeNull();
    expect(sim.calls.filter((call) => call.method === "POST" && call.url.endsWith("/generate-image"))).toHaveLength(1);
  });

  it("keeps the reuse notice and offers a requery when the refresh after a reuse fails", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.imageReuse = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const revisionId = `${SHOT_A}-rev`;
    const assetReads = () => sim.calls.filter((call) => call.method === "GET" && call.url.endsWith(`/shot-revisions/${revisionId}/assets`)).length;
    sim.failAssetRead = (await settledReads(assetReads)) + 1;
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 图片" }));
    expect(await screen.findByText(/已复用同一输入的已有结果/)).toBeTruthy();
    expect(await screen.findByText(/媒体列表刷新失败，可以重新查询/)).toBeTruthy();
    expect(screen.getByText(/已复用同一输入的已有结果/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新查询" })).toBeTruthy();
  });

  it("accepts an explicit mock image request without treating 202 as a finished asset", async () => {
    const sim = createSim();
    sim.imageReady = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 图片" }));
    expect(await screen.findByText(/已受理，结果以任务和图片列表为准/)).toBeTruthy();
    expect(screen.queryByText("生成成功")).toBeNull();
    const posts = sim.calls.filter((call) => call.method === "POST" && call.url.endsWith("/generate-image"));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({});
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 图片" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(2));
    const again = sim.calls.filter((call) => call.url.endsWith("/generate-image"));
    expect(again[0]?.key).not.toBe(again[1]?.key);
  });

  it("reuses the image idempotency key after failure and changes it when the seed changes", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.imageFailures = 1;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const button = await screen.findByRole("button", { name: "生成 Mock 图片" });
    fireEvent.click(button);
    expect(await screen.findByText(/再次提交将复用同一幂等键/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 图片" }));
    expect(await screen.findByText(/已受理/)).toBeTruthy();
    const failed = sim.calls.filter((call) => call.url.endsWith("/generate-image"));
    expect(failed[0]?.key).toBe(failed[1]?.key);
    fireEvent.change(field("mock-image-seed"), { target: { value: "seed-b" } });
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 图片" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(3));
    const seeded = sim.calls.filter((call) => call.url.endsWith("/generate-image"));
    expect(seeded[2]?.key).not.toBe(seeded[1]?.key);
    expect(seeded[2]?.body).toEqual({ seed: "seed-b" });
  });

  it("ignores a second click while image generation is in flight", async () => {
    const sim = createSim();
    sim.imageReady = true;
    let release!: () => void;
    sim.imagePostGate = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 图片" }));
    const pending = await screen.findByRole("button", { name: "正在提交" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pending);
    release();
    expect(await screen.findByText(/已受理/)).toBeTruthy();
    expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(1);
  });

  it("keeps a late asset response on the shot that requested it", async () => {
    const sim = createSim();
    sim.imageReady = true;
    const revisionId = `${SHOT_A}-rev`;
    sim.imageAssets[revisionId] = [imageRecord(revisionId, "ACTIVE", "dddddddd-dddd-4ddd-8ddd-dddddddddddd")];
    let release!: () => void;
    sim.holdGetPart = `/shot-revisions/${revisionId}/assets`;
    sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: `镜头 ${SHOT_B.slice(0, 8)}` }));
    await screen.findByRole("heading", { name: "镜头 2" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("dddddddd-dddd-4ddd-8ddd-dddddddddddd")).toBeNull();
    expect(field("shot-action").value).toBe("动作二");
  });

  it("shows current and historical images separately and previews only readable statuses", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.imageHistory = true;
    const currentId = `${SHOT_A}-rev`;
    const historyId = `${SHOT_A}-rev-old`;
    sim.imageAssets[currentId] = [
      imageRecord(currentId, "STALE", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"),
      imageRecord(currentId, "FAILED", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1"),
      { ...imageRecord(currentId, "DELETED", "cccccccc-cccc-4ccc-8ccc-ccccccccccc1"), sourceShotRevisionId: "other-shot" },
    ];
    sim.imageAssets[historyId] = [imageRecord(historyId, "SUPERSEDED", "dddddddd-dddd-4ddd-8ddd-ddddddddddd1")];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByRole("heading", { name: "当前版本图片" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "历史版本图片" })).toBeTruthy();
    const image = await screen.findByRole("img", { name: /aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/ });
    expect(image.getAttribute("src")).toBe("/api/v1/assets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/content");
    expect(screen.queryByRole("img", { name: /bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1/ })).toBeNull();
    expect(screen.queryByText(/cccccccc-cccc-4ccc-8ccc-ccccccccccc1/)).toBeNull();
    expect(screen.getByText(/dddddddd-dddd-4ddd-8ddd-ddddddddddd1/)).toBeTruthy();
    const current = screen.getByRole("heading", { name: "当前版本图片" }).parentElement;
    const history = screen.getByRole("heading", { name: "历史版本图片" }).parentElement;
    expect(current?.textContent).toContain("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    expect(current?.textContent).not.toContain("dddddddd-dddd-4ddd-8ddd-ddddddddddd1");
    expect(history?.textContent).toContain(historyId);
    expect(history?.textContent).not.toContain("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
  });

  it("shows the shot revision on a media task and disables retry for a permanent failure", async () => {
    const sim = createSim();
    sim.mediaTask = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "任务" }));
    expect(await screen.findByText(new RegExp(`${SHOT_A}-rev`))).toBeTruthy();
    const retry = screen.getByRole("button", { name: /重试不可用（该错误重试也不会改变结果）/ });
    expect(screen.getByText(/费用 未知/)).toBeTruthy();
    expect(screen.getByText(/耗时 40 ms/)).toBeTruthy();
    expect(screen.getByText(/mock-media \/ mock-image/)).toBeTruthy();
    expect(screen.getByText(/原任务及其记录保留不变/)).toBeTruthy();
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry);
    expect(sim.calls.filter((call) => call.url.endsWith("/retry"))).toHaveLength(0);
  });

  it.each([
    ["SUCCEEDED", null, /任务已成功，请在镜头页再次生成/],
    ["FAILED", "MOCK_REQUEST_UNKNOWN", /结果未知，可能已执行/],
    ["RUNNING", null, /任务尚未失败或取消/],
  ])("keeps media retry disabled for %s %s", async (state, errorCode, reason) => {
    const sim = createSim();
    sim.mediaTask = true;
    sim.mediaTaskState = state;
    sim.mediaTaskErrorCode = errorCode;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "任务" }));
    const retry = await screen.findByRole("button", { name: reason });
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry);
    expect(sim.calls.filter((call) => call.url.endsWith("/retry"))).toHaveLength(0);
  });

  it("re-reads reference readiness after the character is approved on the same revision (Codex review on d3f504e)", async () => {
    const sim = createSim();
    install(sim);
    renderAt("focus=character");
    await openCharacter(CHAR_A);
    expect(await screen.findByText("角色当前版本尚未审核通过")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提交审核" }));
    fireEvent.click(await screen.findByRole("button", { name: "通过" }));
    expect((await screen.findAllByText(/已通过 APPROVED/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText("角色当前版本尚未审核通过")).toBeNull());
  }, 15000);

  it("lists a reference job accepted after the user switched character, and follows it (Codex review on b6aef4a)", async () => {
    const sim = createSim();
    let release!: () => void;
    sim.referencePostGate = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt("focus=character");
    await openCharacter(CHAR_A);
    fireEvent.click(await screen.findByRole("button", { name: "为当前版本生成参考图" }));
    await waitFor(() => expect(postsEnding(sim, "/reference-images/generate")).toHaveLength(1));
    // Switch to another character in the same project before the 202 arrives.
    await openCharacter(CHAR_B);
    await screen.findByRole("button", { name: "为当前版本生成参考图" });
    const before = sim.workflowReads;
    release();
    // Nothing was running, so only the acceptance can make the page read the runs again.
    await waitFor(() => expect(sim.workflowReads).toBeGreaterThan(before));
    fireEvent.click(screen.getByRole("button", { name: "任务，1 个进行中" }));
    expect(await screen.findByText("角色参考图 · 进行中 QUEUED")).toBeTruthy();
    // Character B's panel does not adopt character A's job.
    expect(screen.queryByText(/参考图任务 referenc/)).toBeNull();
  }, 15000);

  it("lists a character reference generation in the task area without a retry, and keeps polling it while it runs (closeout item 5)", async () => {
    const sim = createSim();
    sim.referenceTaskState = "RUNNING";
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "任务，1 个进行中" }));
    expect(await screen.findByText(/角色参考图 · /)).toBeTruthy();
    expect(screen.queryByText("没有参考图任务")).toBeNull();
    const reads = sim.workflowReads;
    await waitFor(() => expect(sim.workflowReads).toBeGreaterThan(reads), { timeout: 5000 });
    const card = screen.getByText(/角色参考图 · /).closest("li")!;
    expect(card.textContent).not.toContain("重试");
    expect(card.querySelector("button")?.textContent).toBe("取消");
  }, 15000);

  it.each([
    ["FAILED", "MOCK_IMAGE_RUNTIME_FAILED"],
    ["FAILED", "LEASE_EXPIRED"],
    ["CANCELED", null],
  ])("sends one keyed media retry for %s %s", async (state, errorCode) => {
    const sim = createSim();
    sim.mediaTask = true;
    sim.mediaTaskState = state;
    sim.mediaTaskErrorCode = errorCode;
    sim.mediaRetryResponse = { status: 202, body: { workflowRunId: "retry-run", jobId: "retry-job", dispatchSeq: 1 } };
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "任务" }));
    const retry = await screen.findByRole("button", { name: "重试（新建任务，保留原任务）" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retry);
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/retry"))).toHaveLength(1));
    const call = sim.calls.find((item) => item.url.endsWith("/retry"));
    expect(call).toMatchObject({ url: "/api/v1/generation-jobs/media-job/retry", method: "POST" });
    expect(call?.key).toBeTruthy();
  });

  it("shows the server reason when the media job was already retried", async () => {
    const sim = createSim();
    sim.mediaTask = true;
    sim.mediaTaskErrorCode = "MOCK_IMAGE_RUNTIME_FAILED";
    sim.mediaRetryResponse = { status: 409, body: { error: {
      code: "JOB_NOT_RETRYABLE",
      message: "This job was already retried as job retry-job",
      details: { retryJobId: "retry-job", rootJobId: "media-job", manualRetryCount: 1 },
    } } };
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "任务" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试（新建任务，保留原任务）" }));
    expect(await screen.findByText(/JOB_NOT_RETRYABLE：This job was already retried as job retry-job/)).toBeTruthy();
  });

  it("reloads shot images when a media task finishes and keeps the in-progress draft", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.mediaImage = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await screen.findByRole("heading", { name: "镜头 1" });
    fireEvent.change(field("shot-action"), { target: { value: "图片刷新时保留" } });
    expect(await screen.findByText(/cccccccc-cccc-4ccc-8ccc-cccccccccccc/, {}, { timeout: 6000 })).toBeTruthy();
    expect(field("shot-action").value).toBe("图片刷新时保留");
    await waitFor(() => expect(sim.workflowReads).toBeGreaterThanOrEqual(2));
    const reads = sim.workflowReads;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(sim.workflowReads).toBe(reads);
  }, 15000);

  it("rereads images when a hidden media task finishes and then stops polling", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.mediaImage = true;
    install(sim);
    let hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    try {
      renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
      await screen.findByRole("heading", { name: "镜头 1" });
      fireEvent.change(field("shot-action"), { target: { value: "隐藏期间保留" } });
      expect(sim.workflowReads).toBe(1);
      hidden = true;
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(sim.workflowReads).toBe(1);
      expect(screen.queryByText(/cccccccc-cccc-4ccc-8ccc-cccccccccccc/)).toBeNull();
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(await screen.findByText(/cccccccc-cccc-4ccc-8ccc-cccccccccccc/)).toBeTruthy();
      expect(field("shot-action").value).toBe("隐藏期间保留");
      const reads = sim.workflowReads;
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(sim.workflowReads).toBe(reads);
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
  }, 15000);

  it("clears the previous revision images before the new revision assets arrive", async () => {
    const sim = createSim();
    sim.imageReady = true;
    const oldId = `${SHOT_A}-rev`;
    const oldAsset = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    sim.imageAssets[oldId] = [imageRecord(oldId, "ACTIVE", oldAsset)];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByText(new RegExp(oldAsset))).toBeTruthy();
    const newId = `${SHOT_A}-rev-5`;
    let release!: () => void;
    sim.holdGetPart = `/shot-revisions/${newId}/assets`;
    sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.change(field("shot-action"), { target: { value: "新版本动作" } });
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    expect(screen.queryByText(new RegExp(oldAsset))).toBeNull();
    release();
    expect(await screen.findByText(new RegExp(oldAsset))).toBeTruthy();
    const current = screen.getByRole("heading", { name: "当前版本图片" }).parentElement;
    const history = screen.getByRole("heading", { name: "历史版本图片" }).parentElement;
    expect(current?.textContent).not.toContain(oldAsset);
    expect(history?.textContent).toContain(oldAsset);
    expect(history?.textContent).toContain(oldId);
  });

  it("ignores a late asset response from the revision that was just replaced", async () => {
    const sim = createSim();
    sim.imageReady = true;
    const oldId = `${SHOT_A}-rev`;
    const oldAsset = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    sim.imageAssets[oldId] = [imageRecord(oldId, "ACTIVE", oldAsset)];
    let release!: () => void;
    sim.holdGetPart = `/shot-revisions/${oldId}/assets`;
    sim.holdGet = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    await screen.findByRole("heading", { name: "镜头 1" });
    fireEvent.change(field("shot-action"), { target: { value: "先保存" } });
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    await screen.findByText("已保存");
    release();
    expect(await screen.findByText(new RegExp(oldAsset))).toBeTruthy();
    const current = screen.getByRole("heading", { name: "当前版本图片" }).parentElement;
    const history = screen.getByRole("heading", { name: "历史版本图片" }).parentElement;
    expect(current?.textContent).not.toContain(oldAsset);
    expect(history?.textContent).toContain(oldId);
  });

  it("keeps an accepted image request when the following refresh fails", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.failWorkflowRead = 2;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 图片" }));
    expect(await screen.findByText(/已受理，结果以任务和图片列表为准/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "重新查询" })).toBeTruthy();
    expect(screen.queryByText(/复用同一幂等键/)).toBeNull();
    expect(screen.queryByText(/再次生成/)).toBeNull();
    expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "重新查询" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重新查询" })).toBeNull());
    expect(screen.getByText(/已受理，结果以任务和图片列表为准/)).toBeTruthy();
    expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 图片" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(2));
    const posts = sim.calls.filter((call) => call.url.endsWith("/generate-image"));
    expect(posts[0]?.key).not.toBe(posts[1]?.key);
  });

  it("retries an asset list query without reusing or replacing the generate key", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.failAssetRead = 1;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByText(/媒体列表刷新失败，可以重新查询/)).toBeTruthy();
    expect(screen.queryByText(/复用同一幂等键/)).toBeNull();
    expect(screen.queryByText(/再次生成/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新查询" }));
    await waitFor(() => expect(screen.queryByText(/媒体列表刷新失败/)).toBeNull());
    expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(0);
  });

  it("disables video and speech until the saved approved text exists", async () => {
    const sim = createSim();
    sim.imageReady = true;
    sim.blankPrompt = true;
    sim.blankDialogue = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByRole("button", { name: "生成 Mock 视频（先保存并审核提示词）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "生成 Mock 配音（先保存并审核对白）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "生成 Mock 字幕（先保存并审核对白）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "生成 Mock 音乐（先保存并审核提示词）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "生成 Mock 图片" })).toBeTruthy();
  });

  it("keeps an accepted video request independent of image keys and shows decode failure", async () => {
    const sim = createSim();
    sim.imageReady = true;
    const revisionId = `${SHOT_A}-rev`;
    sim.imageAssets[revisionId] = [{
      ...imageRecord(revisionId, "ACTIVE", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
      kind: "VIDEO",
      mimeType: "video/mp4",
      width: 16,
      height: 16,
      durationMs: 1000,
    }];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 视频" }));
    expect(await screen.findByText(/结果以任务和视频列表为准。这不是生成成功/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 图片" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-image"))).toHaveLength(1));
    const videoPost = sim.calls.find((call) => call.url.endsWith("/generate-video"));
    const imagePost = sim.calls.find((call) => call.url.endsWith("/generate-image"));
    expect(videoPost?.key).toBeTruthy();
    expect(videoPost?.key).not.toBe(imagePost?.key);
    const video = document.querySelector("video");
    if (!video) throw new Error("video element missing");
    fireEvent.error(video);
    expect(await screen.findByText("读取或解码失败")).toBeTruthy();
  });

  function mediaSection(name: string): HTMLElement {
    const node = screen.getByRole("heading", { name }).closest("section");
    if (!node) throw new Error(`missing section ${name}`);
    return node;
  }

  async function saveShot(sim: Sim, action: string) {
    const before = sim.calls.filter((call) => call.method === "POST" && /\/shots\/[^/]+\/revisions$/.test(call.url)).length;
    fireEvent.change(field("shot-action"), { target: { value: action } });
    fireEvent.click(within(formOf("镜头 1")).getByRole("button", { name: "保存新版本" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.method === "POST" && /\/shots\/[^/]+\/revisions$/.test(call.url))).toHaveLength(before + 1));
    expect(await screen.findByText("已保存")).toBeTruthy();
  }

  it.each([
    ["image", "生成 Mock 图片", "/generate-image", "Mock 图片"],
    ["video", "生成 Mock 视频", "/generate-video", "Mock 视频"],
    ["speech", "生成 Mock 配音", "/generate-tts", "Mock 配音"],
    ["subtitle", "生成 Mock 字幕", "/generate-subtitle", "Mock 字幕"],
    ["music", "生成 Mock 音乐", "/generate-music", "Mock 音乐"],
  ] as const)("keeps requery failure on the %s channel that was accepted", async (_channel, button, path, heading) => {
    const sim = createSim();
    sim.imageReady = true;
    sim.failWorkflowReads = [2, 3];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    const section = mediaSection(heading);
    expect(await within(section).findByText(/已受理的结果仍然有效/)).toBeTruthy();
    expect(within(section).getByText(/这不是生成成功/)).toBeTruthy();
    for (const other of ["Mock 图片", "Mock 视频", "Mock 配音", "Mock 字幕", "Mock 音乐"].filter((item) => item !== heading)) {
      expect(mediaSection(other).textContent ?? "").not.toContain("已受理的结果仍然有效");
      expect(mediaSection(other).textContent ?? "").not.toContain("已受理，结果以任务");
    }
    fireEvent.click(within(section).getByRole("button", { name: "重新查询" }));
    expect(await within(section).findByText(/已受理的结果仍然有效/)).toBeTruthy();
    expect(sim.calls.filter((call) => call.method === "POST" && call.url.endsWith(path))).toHaveLength(1);
    expect(sim.calls.filter((call) => call.method === "POST" && /generate-(image|video|tts|subtitle|music)$/.test(call.url))).toHaveLength(1);
    const gets = sim.calls.filter((call) => call.method === "GET");
    expect(gets.length).toBeGreaterThan(0);
  });

  it("drops a late video acceptance when the revision moves away and back", async () => {
    const sim = createSim();
    sim.imageReady = true;
    let releaseOld!: () => void;
    sim.videoPostGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    const revisionA = `${SHOT_A}-rev`;
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 视频" }));
    await waitFor(() => expect(sim.calls.some((call) => call.url.endsWith(`/shot-revisions/${revisionA}/generate-video`))).toBe(true));
    await saveShot(sim, "切到下一版");
    expect(mediaSection("Mock 视频").textContent ?? "").not.toContain("已受理");
    sim.shotCurrentId = revisionA;
    await saveShot(sim, "回到原版本");
    let releaseNew!: () => void;
    sim.videoPostGate = new Promise<void>((resolve) => { releaseNew = resolve; });
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 视频" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-video"))).toHaveLength(2));
    releaseOld();
    expect(await screen.findByRole("button", { name: "正在提交" })).toBeTruthy();
    expect(mediaSection("Mock 视频").textContent ?? "").not.toContain("已受理");
    sim.videoFailures = 1;
    releaseNew();
    expect(await within(mediaSection("Mock 视频")).findByText(/复用同一幂等键/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 视频" }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith("/generate-video"))).toHaveLength(3));
    const posts = sim.calls.filter((call) => call.url.endsWith("/generate-video"));
    expect(posts[1]?.key).toBe(posts[2]?.key);
    expect(posts[0]?.key).not.toBe(posts[1]?.key);
    expect(posts[2]?.url).toContain(revisionA);
    expect(mediaSection("Mock 图片").textContent ?? "").not.toContain("已受理");
    expect(mediaSection("Mock 配音").textContent ?? "").not.toContain("复用同一幂等键");
  });

  it("clears an existing video notice when the revision changes and ignores the old write failure", async () => {
    const sim = createSim();
    sim.imageReady = true;
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 视频" }));
    expect(await within(mediaSection("Mock 视频")).findByText(/已受理，结果以任务和视频列表为准/)).toBeTruthy();
    await saveShot(sim, "换版本后清空提示");
    expect(mediaSection("Mock 视频").textContent ?? "").not.toContain("已受理");
    cleanup();
    const late = createSim();
    late.imageReady = true;
    late.videoFailures = 1;
    let release!: () => void;
    late.videoPostGate = new Promise<void>((resolve) => { release = resolve; });
    install(late);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: "生成 Mock 视频" }));
    await waitFor(() => expect(late.calls.filter((call) => call.url.endsWith("/generate-video"))).toHaveLength(1));
    await saveShot(late, "失败到达前已换版");
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "生成 Mock 视频" })).toBeTruthy());
    expect(mediaSection("Mock 视频").textContent ?? "").not.toContain("复用同一幂等键");
    fireEvent.click(screen.getByRole("button", { name: "生成 Mock 视频" }));
    await waitFor(() => expect(late.calls.filter((call) => call.url.endsWith("/generate-video"))).toHaveLength(2));
    const posts = late.calls.filter((call) => call.url.endsWith("/generate-video"));
    expect(posts[0]?.key).not.toBe(posts[1]?.key);
    expect(posts[1]?.url).not.toContain(`${SHOT_A}-rev/`);
  });

  it("labels the batch scene template as a demonstration draft", async () => {
    install(createSim());
    renderAt("focus=script&episode=1");
    expect(await screen.findByText(/每集生成一个开场场景演示草稿/)).toBeTruthy();
  });

  it("shows saved dialogue as demonstration subtitles without injecting markup and keeps music out of speech", async () => {
    const sim = createSim();
    sim.imageReady = true;
    const revisionId = `${SHOT_A}-rev`;
    sim.imageAssets[revisionId] = [
      { ...imageRecord(revisionId, "ACTIVE", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"), kind: "SUBTITLE", mimeType: "text/vtt", width: null, height: null, durationMs: 1000 },
      { ...imageRecord(revisionId, "ACTIVE", "ffffffff-ffff-4fff-8fff-ffffffffffff"), kind: "MUSIC", mimeType: "audio/wav", width: null, height: null, durationMs: 100 },
      { ...imageRecord(revisionId, "ACTIVE", "12121212-1212-4121-8121-121212121212"), kind: "AUDIO", mimeType: "audio/wav", width: null, height: null, durationMs: 100 },
    ];
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByRole("heading", { name: "Mock 字幕" })).toBeTruthy();
    expect(within(mediaSection("Mock 字幕")).getByText("演示字幕显示已保存的对白，时长约 1 秒。")).toBeTruthy();
    expect(await within(mediaSection("Mock 字幕")).findByText(/小杰：师傅！等等！/)).toBeTruthy();
    expect(mediaSection("Mock 字幕").querySelector("script")).toBeNull();
    expect(mediaSection("Mock 字幕").querySelector("pre")?.textContent).toContain("<script>alert(1)</script>");
    expect(mediaSection("Mock 音乐").querySelector("audio")).toBeTruthy();
    expect(mediaSection("Mock 配音").querySelectorAll("audio")).toHaveLength(1);
    expect(mediaSection("Mock 音乐").textContent).not.toContain("12121212-1212-4121-8121-121212121212");
  });

  it.each([
    ["subtitle", "生成 Mock 字幕", "/generate-subtitle", "Mock 字幕", "subtitlePostGate"],
    ["music", "生成 Mock 音乐", "/generate-music", "Mock 音乐", "musicPostGate"],
  ] as const)("drops a late %s acceptance after the revision changes", async (_channel, button, path, heading, gate) => {
    const sim = createSim();
    sim.imageReady = true;
    let release!: () => void;
    sim[gate] = new Promise<void>((resolve) => { release = resolve; });
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith(path))).toHaveLength(1));
    await saveShot(sim, `${heading} 换版`);
    const callsBeforeLate = sim.calls.length;
    release();
    await waitFor(() => {
      const late = sim.calls.find((call) => call.method === "POST" && call.url.endsWith(path));
      expect(late?.status).toBe(202);
      expect(sim.calls.length).toBeGreaterThan(callsBeforeLate);
    });
    expect(mediaSection(heading).textContent ?? "").not.toContain("已受理");
    expect(mediaSection(heading).textContent ?? "").not.toContain("正在提交");
    expect(mediaSection(heading).textContent ?? "").not.toContain("复用同一幂等键");
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(sim.calls.filter((call) => call.url.endsWith(path))).toHaveLength(2));
    const posts = sim.calls.filter((call) => call.url.endsWith(path));
    expect(posts[0]?.status).toBe(202);
    expect(posts[0]?.key).not.toBe(posts[1]?.key);
    expect(mediaSection("Mock 配音").textContent ?? "").not.toContain("已受理");
    expect(mediaSection("Mock 视频").textContent ?? "").not.toContain("复用同一幂等键");
  });

  it("keeps review notes while the inspect column collapses across breakpoints", async () => {
    const viewport = installViewport(true);
    const sim = createSim();
    install(sim);
    renderAt("focus=scene&episode=1&scene=scene-1");
    const note = await screen.findByLabelText("备注") as HTMLTextAreaElement;
    const panel = note.closest("[aria-label='检查面板']");
    expect(panel?.className).not.toContain("hidden");
    expect(panel?.className).not.toContain("fixed");
    fireEvent.change(note, { target: { value: "保留这条审核备注" } });
    const compare = screen.getByLabelText("左侧版本") as HTMLSelectElement;
    const other = [...compare.options].find((option) => option.value !== compare.value);
    if (!other) throw new Error("missing compare option");
    fireEvent.change(compare, { target: { value: other.value } });
    fireEvent.click(screen.getByRole("button", { name: "检查" }));
    expect(note.closest("[aria-label='检查面板']")?.className).toContain("hidden");
    expect((screen.getByLabelText("备注") as HTMLTextAreaElement).value).toBe("保留这条审核备注");
    expect((screen.getByLabelText("左侧版本") as HTMLSelectElement).value).toBe(other.value);
    fireEvent.click(screen.getByRole("button", { name: "检查" }));
    viewport.set(false);
    const narrowed = screen.getByLabelText("备注").closest("[aria-label='检查面板']");
    expect(narrowed?.className).toContain("hidden");
    expect(narrowed?.className).not.toContain("fixed");
    fireEvent.click(screen.getByRole("button", { name: "检查" }));
    expect(screen.getByLabelText("备注").closest("[aria-label='检查面板']")?.className).not.toContain("hidden");
    expect(screen.getByRole("heading", { name: "审核" })).toBeTruthy();
    viewport.set(true);
    expect((screen.getByLabelText("备注") as HTMLTextAreaElement).value).toBe("保留这条审核备注");
    expect((screen.getByLabelText("左侧版本") as HTMLSelectElement).value).toBe(other.value);
    expect(screen.getByLabelText("备注").closest("[aria-label='检查面板']")?.className).not.toContain("fixed");
  });

  it("leaves the preflight summary clickable after a desktop viewport becomes narrow", async () => {
    const viewport = installViewport(true);
    const sim = createSim();
    const inner = sim.fetch;
    sim.fetch = (input, init) => {
      const url = String(input);
      if (url.includes("/compose-preflight")) {
        return Promise.resolve(json({
          manifest: {
            plan: { width: 1080, height: 1920, frameRate: 30, container: "mp4", durationMs: 1000 },
            sources: [],
          },
          inputHash: "hash-visible-in-the-summary",
        }));
      }
      if (url.includes("/assets")) {
        return Promise.resolve(json({
          items: [{
            id: "video-1",
            kind: "VIDEO",
            mimeType: "video/mp4",
            status: "ACTIVE",
            reviewStatus: "DRAFT",
            sourceShotRevisionId: `${SHOT_A}-rev`,
            durationMs: 1000,
          }],
        }));
      }
      return inner(input, init);
    };
    install(sim);
    renderAt(`focus=shot&episode=1&scene=scene-1&shot=${SHOT_A}`);
    expect(await screen.findByRole("option", { name: "video-1" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("合成视频"), { target: { value: "video-1" } });
    fireEvent.click(screen.getByRole("button", { name: "预检合成输入" }));
    const summary = await screen.findByText("预检摘要");
    viewport.set(false);
    for (const panel of document.querySelectorAll("[aria-label='检查面板']")) {
      expect(panel.className).toContain("hidden");
      expect(panel.className).not.toContain("fixed");
    }
    expect(summary.closest("[aria-label='检查面板']")).toBeNull();
    fireEvent.click(summary);
    expect(screen.getByText("hash-visible-in-the-summary")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "检查" }));
    fireEvent.click(summary);
    expect(screen.getByText("hash-visible-in-the-summary")).toBeTruthy();
    expect(summary.closest("[aria-label='检查面板']")).toBeNull();
  });
});

function installViewport(desktop: boolean) {
  let matches = desktop;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  window.matchMedia = (query: string) => ({
    get matches() { return query.includes("1280") ? matches : false; },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: EventListener) => listeners.add(listener as (event: MediaQueryListEvent) => void),
    removeEventListener: (_type: string, listener: EventListener) => listeners.delete(listener as (event: MediaQueryListEvent) => void),
    dispatchEvent: () => false,
    addListener: () => undefined,
    removeListener: () => undefined,
  });
  return {
    set(next: boolean) {
      matches = next;
      if (listeners.size === 0) throw new Error("no media listeners");
      act(() => {
        for (const listener of listeners) listener({ matches: next } as MediaQueryListEvent);
      });
    },
  };
}
