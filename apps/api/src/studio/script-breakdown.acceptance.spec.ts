/**
 * Script breakdown acceptance over real HTTP and real PostgreSQL, with a model double. NOT part of `test` or
 * `integration`: run only with `pnpm --filter @ai-drama/api script-breakdown:acceptance` against a newly created, empty,
 * disposable database (the title writing acceptance guard and variables). It migrates that database through the whole
 * chain, then drives the real Nest application with fetch.
 *
 * What is real: the Nest application with its real controllers and services on a local port; the PostgreSQL store and
 * text chain. What is not: the model. The breakdown service the controller uses is built here with a stub transport
 * that records every request, answers from the script copy in the prompt and never opens a network connection. The
 * runtime's own title writing stays switched off without provider keys, so nothing here can reach a real provider.
 */
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ScriptBreakdownPlacementOutcome, ScriptBreakdownRunView } from "@ai-drama/contracts";
import {
  JobPersistenceService,
  PostgresTitleWritingStore,
  SCRIPT_BREAKDOWN_MIGRATION,
  WRITING_CANDIDATE_DEEPSEEK_MIGRATION,
  AUTO_CREATION_MIGRATION,
  WRITING_CANDIDATE_MIGRATION,
  WRITING_PROVIDER_MIGRATION,
  TextChainService,
  checkTitleWritingAcceptanceEnv,
  closePostgresPool,
  createPostgresPool,
  requestHash,
  runMigrations,
  SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION,
  verifyTitleWritingAcceptanceDatabase,
} from "@ai-drama/database";
import { TitleWritingEngine, titleWritingProviderConfigs, type WritingTransport } from "@ai-drama/providers";
import { breakdownPromptParts, fixtureBreakdownFromPrompt, messagesAnswer, providerAnswer } from "@ai-drama/providers/title-writing-fixtures";
import { AppModule } from "../app.module";
import { loadApiEnv } from "../config/env";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { ScriptBreakdownService, type ScriptBreakdownDependencies } from "./script-breakdown.service";
import type { StudioRuntime } from "./studio.runtime";
import { SCRIPT_BREAKDOWN_SERVICE, STUDIO_RUNTIME } from "./tokens";

const decision = checkTitleWritingAcceptanceEnv(process.env);
if (!decision.ok) throw new Error(`Script breakdown API acceptance refused: ${decision.reason}`);
const acceptanceUrl = decision.url;

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OPERATOR_TOKEN = `acceptance-${randomUUID()}`;
const STUB_KEY = `sk-ant-api03-stub-not-a-provider-key-${randomUUID()}`;
const STUB_MODEL = "claude-acceptance-stub";

const pool = createPostgresPool({ connectionString: acceptanceUrl, connectionTimeoutMs: 2_000, statementTimeoutMs: 10_000, queryTimeoutMs: 10_000 });
async function q<T>(sql: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number | null }> {
  return await pool.query(sql, values) as { rows: T[]; rowCount: number | null };
}
const evidence: Record<string, unknown> = { scenarios: {} as Record<string, unknown> };
const scenarios = evidence.scenarios as Record<string, unknown>;

// Model double: answers each breakdown prompt from the script copy inside it, unless told otherwise for an episode.
interface Sent { episodeNo: number; script: string; keyMatches: boolean; endpoint: string }
const sent: Sent[] = [];
const overrides = new Map<string, (user: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>>();

const transport: WritingTransport = async (request) => {
  const body = JSON.parse(request.body) as { messages?: Array<{ role: string; content: string }>; input?: string };
  // Claude carries the prompt in messages, OpenAI in input.
  const user = body.messages?.find((message) => message.role === "user")?.content ?? body.input ?? "";
  const parts = breakdownPromptParts(user);
  const headers = request.headers as Record<string, string>;
  const endpoint = new URL(request.url);
  sent.push({ episodeNo: parts.episodeNo, script: parts.script, keyMatches: (headers["x-api-key"] === STUB_KEY || (headers.Authorization ?? headers.authorization) === `Bearer ${STUB_KEY}`),
    endpoint: `${endpoint.host}${endpoint.pathname}` });
  const marker = /标记：(\S+)/.exec(parts.script)?.[1] ?? "";
  const answer = await overrides.get(marker)?.(user) ?? { status: 200, body: providerAnswer(request.url, fixtureBreakdownFromPrompt(user)) };
  return {
    status: answer.status,
    headers: { get: (name: string) => ["x-request-id", "request-id"].includes(name.toLowerCase()) ? `stub-${String(sent.length)}` : null },
    body: new TextEncoder().encode(JSON.stringify(answer.body)),
  };
};

/** Provider settings as the server reads them from its environment; only the stub key is ever configured. */
const stubProviders = (extra: Parameters<typeof titleWritingProviderConfigs>[0] = {}) => titleWritingProviderConfigs({ ANTHROPIC_API_KEY: STUB_KEY, TITLE_WRITING_ANTHROPIC_MODELS: STUB_MODEL, ...extra });

/** The service's dependencies, kept so a scenario can change the provider settings an administrator controls. */
let breakdownDeps: ScriptBreakdownDependencies;

function breakdownService(runtime: StudioRuntime): ScriptBreakdownService {
  const providers = stubProviders();
  const store = new PostgresTitleWritingStore(runtime.pool, new TextChainService(runtime.pool));
  breakdownDeps = {
    workspaceId: WORKSPACE, nodeEnv: "test", enabled: true, operatorToken: OPERATOR_TOKEN, defaultProvider: "anthropic", providers, store,
    engine: new TitleWritingEngine({ workspaceId: WORKSPACE, store, providers, transport, maxCallsPerDay: 200, timeoutMs: 1_500 }),
    projects: runtime.store, maxCallsPerDay: 200, maxActiveRuns: 10,
  };
  return new ScriptBreakdownService(breakdownDeps);
}

/**
 * The identity the released server (main at f5e8eb491ed2584ae708056a6448daf23358d5ec) gave a shot write, copied from its
 * createShotRevision: no planned duration field existed and its body schema stripped one. Pinned below to the hash that
 * released code produced for a fixed body (see studio.shot-idempotency.spec.ts).
 */
interface LegacyShotBody { sourceSceneRevisionId: string; ordinal: number; shotType: string; camera: string; action: string; dialogue?: string | null;
  durationHint?: string | null; promptText: string }
const legacyShotRequest = (input: LegacyShotBody, expectedVersion: number) => ({
  ...input, sourceSceneRevisionId: input.sourceSceneRevisionId.toLowerCase(),
  dialogue: input.dialogue ?? null, durationHint: input.durationHint ?? null,
  expectedVersion,
});
const LEGACY_GOLDEN = { body: { sourceSceneRevisionId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", ordinal: 2, shotType: "中景", camera: "固定机位",
  action: "林夏停下", dialogue: "林夏：这不是我。", promptText: "便利店；中景" }, expectedVersion: 3,
  hash: "ff253f3642381317614e3a1a45ef72c58835de9a3e9c0fb0635e5d607d868ee9" };

interface Booted { app: INestApplication; base: string }
let main: Booted;
const exchanges: Array<{ method: string; path: string; status: number }> = [];

async function boot(): Promise<Booted> {
  const env = loadApiEnv({
    NODE_ENV: "test", DATABASE_URL: acceptanceUrl, REDIS_URL: "redis://127.0.0.1:6399", S3_ENDPOINT: "http://127.0.0.1:59000",
    S3_REGION: "us-east-1", S3_BUCKET: "ai-drama-dev", S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test", APP_WORKSPACE_ID: WORKSPACE,
  });
  expect(env.TITLE_WRITING_ENABLED).toBe(false);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(env)] })
    .overrideProvider(SCRIPT_BREAKDOWN_SERVICE)
    .useFactory({ inject: [STUDIO_RUNTIME], factory: (runtime: StudioRuntime) => breakdownService(runtime) })
    .compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalFilters(new SafeExceptionFilter());
  await app.init();
  await app.listen(0, "127.0.0.1");
  return { app, base: await app.getUrl() };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function http(method: "GET" | "POST", path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await fetch(`${main.base}/api/v1${path}`, {
    method,
    headers: { accept: "application/json", ...(options.body !== undefined ? { "content-type": "application/json" } : {}), ...options.headers },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  exchanges.push({ method, path, status: response.status });
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json };
}

const key = () => ({ "idempotency-key": randomUUID() });
const operator = (idempotencyKey = randomUUID()) => ({ "x-operator-token": OPERATOR_TOKEN, "idempotency-key": idempotencyKey });

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function callLedger(runId: string) {
  return (await q<{ state: string; calls_used: number; calls: number; resumes: number }>(
    `SELECT state, calls_used, (SELECT count(*)::int FROM title_writing_call WHERE run_id = r.id) AS calls,
            (SELECT count(*)::int FROM title_writing_resume WHERE run_id = r.id) AS resumes
       FROM title_writing_run r WHERE id = $1`, [runId])).rows[0]!;
}

function scriptOf(episodeNo: number, scenes: number, marker: string): string {
  const lines = [`第 ${String(episodeNo)} 集`, `标记：${marker}`];
  for (let scene = 1; scene <= scenes; scene += 1) {
    lines.push(`场 ${String(scene)} 地点${String(episodeNo)}-${String(scene)} 夜`, `林夏在第 ${String(scene)} 场停下。`, `林夏：第 ${String(episodeNo)} 集第 ${String(scene)} 句。`);
  }
  return lines.join("\n");
}

async function review(path: string, ifMatch: number, expectedReviewVersion: number, to: "IN_REVIEW" | "APPROVED") {
  const result = await http("POST", path, { body: { to, expectedReviewVersion }, headers: { ...key(), "if-match": String(ifMatch) } });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as { reviewVersion: number; rowVersion: number };
}

async function episodesOf(projectId: string) {
  const listed = await http("GET", `/projects/${projectId}/episodes`);
  expect(listed.status).toBe(200);
  return listed.body.items as Array<{ id: string; episodeNo: number; rowVersion: number; currentScriptRevisionId: string | null }>;
}

/** Writes a script revision through the editor's route and, unless told not to, approves it through the review route. */
async function saveScript(projectId: string, storyId: string, episodeId: string, text: string, approve = true): Promise<string> {
  const episode = (await episodesOf(projectId)).find((item) => item.id === episodeId)!;
  const created = await http("POST", `/projects/${projectId}/episodes/${episodeId}/scripts`, {
    body: { sourceStoryRevisionId: storyId, content: { text } }, headers: { ...key(), "if-match": String(episode.rowVersion) } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  if (approve) {
    const path = `/projects/${projectId}/episodes/${episodeId}/scripts/${String(created.body.revisionId)}/review`;
    const inReview = await review(path, created.body.rowVersion, 1, "IN_REVIEW");
    await review(path, inReview.rowVersion, inReview.reviewVersion, "APPROVED");
  }
  return String(created.body.revisionId);
}

/** A work with N planned episodes of 60 s, an approved story and an approved script per episode (episode n: n scenes). */
async function work(episodeCount: number, marker: string) {
  const created = await http("POST", "/projects", { body: { title: `拆解${marker}`, premise: "", episodeCount, targetEpisodeSeconds: 60 }, headers: key() });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const projectId = String(created.body.id);
  const story = await http("POST", `/projects/${projectId}/stories`, { body: { content: { text: "故事" } },
    headers: { ...key(), "if-match": String(created.body.version) } });
  expect(story.status).toBe(201);
  const storyPath = `/projects/${projectId}/stories/${String(story.body.revisionId)}/review`;
  const inReview = await review(storyPath, story.body.rowVersion, 1, "IN_REVIEW");
  await review(storyPath, inReview.rowVersion, inReview.reviewVersion, "APPROVED");
  const episodes = await episodesOf(projectId);
  expect(episodes.map((item) => item.episodeNo)).toEqual(Array.from({ length: episodeCount }, (_, index) => index + 1));
  for (const episode of episodes) await saveScript(projectId, String(story.body.revisionId), episode.id, scriptOf(episode.episodeNo, episode.episodeNo, `${marker}-${String(episode.episodeNo)}`));
  return { projectId, storyId: String(story.body.revisionId), episodes: await episodesOf(projectId) };
}

const base = (projectId: string, episodeId: string) => `/projects/${projectId}/episodes/${episodeId}/script-breakdowns`;

async function latest(projectId: string, episodeId: string): Promise<ScriptBreakdownRunView | null> {
  const read = await http("GET", `${base(projectId, episodeId)}/latest`);
  expect(read.status).toBe(200);
  return read.body.run as ScriptBreakdownRunView | null;
}

async function settled(projectId: string, episodeId: string): Promise<ScriptBreakdownRunView> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const run = await latest(projectId, episodeId);
    if (run && run.state !== "running") return run;
    if (Date.now() > deadline) throw new Error(`breakdown did not settle: ${JSON.stringify(run?.state)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function scenesOf(projectId: string, episodeId: string) {
  const listed = await http("GET", `/projects/${projectId}/episodes/${episodeId}/scenes`);
  expect(listed.status).toBe(200);
  return listed.body.items as Array<{ entityId: string; rowVersion: number; currentRevisionId: string; currentRevision: { reviewVersion: number; reviewStatus: string; freshnessStatus: string } }>;
}

async function approveScene(projectId: string, episodeId: string, sceneId: string) {
  const scene = (await scenesOf(projectId, episodeId)).find((item) => item.entityId === sceneId)!;
  const path = `/projects/${projectId}/episodes/${episodeId}/scenes/${sceneId}/revisions/${scene.currentRevisionId}/review`;
  const inReview = await review(path, scene.rowVersion, scene.currentRevision.reviewVersion, "IN_REVIEW");
  await review(path, inReview.rowVersion, inReview.reviewVersion, "APPROVED");
}

beforeAll(async () => {
  const verified = await verifyTitleWritingAcceptanceDatabase({ query: (sql, values) => q<Record<string, unknown>>(sql, values) }, decision.databaseName);
  if (!verified.ok) {
    await closePostgresPool(pool);
    throw new Error(`Script breakdown API acceptance refused: ${verified.reason}`);
  }
  const applied = (await runMigrations(pool)).applied;
  expect(applied.slice(applied.indexOf(SCRIPT_BREAKDOWN_MIGRATION))).toEqual([SCRIPT_BREAKDOWN_MIGRATION, WRITING_PROVIDER_MIGRATION, WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION,
    AUTO_CREATION_MIGRATION, SERIES_WRITING_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, UPLOAD_SESSION_MIGRATION, STAFF_MEMBERSHIP_MIGRATION, ADMIN_WORK_ACTIONS_MIGRATION, FF_API_WRITING_MIGRATION, FILM_PRODUCTION_MIGRATION, FILM_MEDIA_UPLOAD_MIGRATION, OPERATOR_PERSONAL_OWNER_MIGRATION, SHOT_VIDEO_PROMPT_MIGRATION, BAILIAN_WRITING_MIGRATION, "20261217000100_dubbing_archive", "20261219000100_casting_rights", "20261219000200_frame_board", "20261224000100_auto_creation_ff_api", "20261226000100_auto_creation_v22", "20261226000200_auto_creation_v24", "20261226000300_auto_creation_v25"]);
  evidence.migrationsApplied = applied;
  await q("INSERT INTO workspace (id, name, status) VALUES ($1, 'breakdown-acceptance', 'ACTIVE')", [WORKSPACE]);
  main = await boot();
});

afterAll(async () => {
  if (main) await main.app.close();
  await closePostgresPool(pool);
  evidence.stub = { totalSends: sent.length, everyEndpoint: [...new Set(sent.map((item) => item.endpoint))], everyKeyWasTheStubKey: sent.every((item) => item.keyMatches) };
  evidence.httpExchanges = exchanges.length;
  const dir = process.env.TITLE_WRITING_ACCEPTANCE_EVIDENCE_DIR;
  if (dir) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "script-breakdown-api-acceptance.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  }
});

describe("script breakdown over real HTTP and PostgreSQL, model stubbed", () => {
  it("reports ready options with the bounds and the shared quota", async () => {
    const options = await http("GET", "/writing/script-breakdowns/options");
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({ code: "SCRIPT_BREAKDOWN_READY", storageReady: true, callCapPerRun: 3, billing: "unknown",
      limits: { maxScenes: 8, maxShots: 24, minShotSeconds: 2, maxShotSeconds: 10, maxTotalSeconds: 240 } });
  });

  for (const count of [1, 3, 6]) {
    it(`breaks down only the chosen episode of a ${String(count)}-episode work, from its own approved script`, async () => {
      const { projectId, episodes } = await work(count, `n${String(count)}`);
      const chosen = episodes.at(-1)!;
      const before = sent.length;
      const started = await http("POST", base(projectId, chosen.id), { body: {}, headers: operator() });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const run = await settled(projectId, chosen.id);
      expect(run).toMatchObject({ state: "completed", save: "saved", episodeNo: count, targetEpisodeSeconds: 60, callsUsed: 1 });
      expect(sent.length - before).toBe(1);
      expect(sent.at(-1)).toMatchObject({ episodeNo: count, script: scriptOf(count, count, `n${String(count)}-${String(count)}`), keyMatches: true });
      expect(run.output!.scenes).toHaveLength(count);
      expect(run.output!.shots).toHaveLength(count * 2);
      for (const episode of episodes) {
        expect((await scenesOf(projectId, episode.id)).length, `episode ${String(episode.episodeNo)}`).toBe(episode.id === chosen.id ? count : 0);
      }
      scenarios[`episodes${String(count)}`] = { scenes: count, shotsProposed: count * 2, sends: 1 };
    });
  }

  it("refuses before any send: wrong token, unapproved script, existing scenes without consent; replays a key without a second run", async () => {
    const { projectId, storyId, episodes } = await work(2, "refuse");
    const [first, second] = episodes;
    const before = sent.length;
    const forbidden = await http("POST", base(projectId, first!.id), { body: {}, headers: { "x-operator-token": "wrong", ...key() } });
    expect([forbidden.status, forbidden.body.error.code]).toEqual([403, "TITLE_WRITING_FORBIDDEN"]);
    await saveScript(projectId, storyId, second!.id, scriptOf(2, 1, "refuse-draft"), false);
    const unapproved = await http("POST", base(projectId, second!.id), { body: {}, headers: operator() });
    expect([unapproved.status, unapproved.body.error.code]).toEqual([409, "SCRIPT_REVIEW_REQUIRED"]);
    const idempotencyKey = randomUUID();
    const started = await http("POST", base(projectId, first!.id), { body: {}, headers: operator(idempotencyKey) });
    expect(started.status).toBe(201);
    const done = await settled(projectId, first!.id);
    const replay = await http("POST", base(projectId, first!.id), { body: {}, headers: operator(idempotencyKey) });
    expect([replay.status, replay.body.run.runId]).toEqual([200, done.runId]);
    const again = await http("POST", base(projectId, first!.id), { body: {}, headers: operator() });
    expect([again.status, again.body.error.code, again.body.error.details]).toEqual([409, "SCRIPT_BREAKDOWN_EXISTING_SCENES", { sceneCount: 1, shotCount: 0 }]);
    expect(sent.length - before).toBe(1);
    expect(Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM title_writing_run WHERE project_id = $1", [projectId])).rows[0]!.n)).toBe(1);
    scenarios.refusals = { forbidden: 403, unapproved: 409, existingScenes: 409, replaySameRun: true, sends: 1 };
  });

  it("fails an invalid answer with nothing written and no template, and replaces scenes only with consent", async () => {
    const { projectId, episodes } = await work(1, "invalid");
    const episode = episodes[0]!;
    overrides.set("invalid-1", () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo: 3, scenes: [], shots: [] }) }));
    await http("POST", base(projectId, episode.id), { body: {}, headers: operator() });
    const failed = await settled(projectId, episode.id);
    expect([failed.state, failed.step.errorCode, failed.save, failed.output]).toEqual(["failed", "episode_mismatch", "pending", null]);
    expect(await scenesOf(projectId, episode.id)).toHaveLength(0);
    overrides.delete("invalid-1");
    const resumed = await http("POST", `${base(projectId, episode.id)}/${failed.runId}/resume`, { body: {}, headers: operator() });
    expect(resumed.status).toBe(200);
    const done = await settled(projectId, episode.id);
    expect([done.state, done.save, done.callsUsed]).toEqual(["completed", "saved", 2]);
    const firstScene = (await scenesOf(projectId, episode.id))[0]!.entityId;
    const replaced = await http("POST", base(projectId, episode.id), { body: { replaceExisting: true }, headers: operator() });
    expect(replaced.status).toBe(201);
    const second = await settled(projectId, episode.id);
    expect([second.state, second.replacedScenes]).toEqual(["completed", 1]);
    const live = await scenesOf(projectId, episode.id);
    expect(live.map((item) => item.entityId)).not.toContain(firstScene);
    expect((await q<{ archived: boolean }>("SELECT archived_at IS NOT NULL AS archived FROM scene WHERE id = $1", [firstScene])).rows[0]!.archived).toBe(true);
    scenarios.invalidThenResume = { firstError: "episode_mismatch", callsUsed: 2, replacedWithConsent: true };
  });

  it("writes shots after the person approves a scene, keeps edits as new revisions, and shows a newer script as a stale source", async () => {
    const { projectId, storyId, episodes } = await work(1, "place");
    const episode = episodes[0]!;
    await http("POST", base(projectId, episode.id), { body: {}, headers: operator() });
    const run = await settled(projectId, episode.id);
    const sceneId = run.scenes[0]!.sceneId;
    const early = await http("POST", `${base(projectId, episode.id)}/${run.runId}/shots`, { body: {} });
    expect((early.body.placement as ScriptBreakdownPlacementOutcome).awaitingApproval).toEqual(["S1"]);
    await approveScene(projectId, episode.id, sceneId);
    const placed = await http("POST", `${base(projectId, episode.id)}/${run.runId}/shots`, { body: {} });
    expect((placed.body.placement as ScriptBreakdownPlacementOutcome).placed).toEqual(["S1"]);
    const shots = await http("GET", `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots`);
    expect(shots.body.items).toHaveLength(2);
    const histories = await Promise.all((shots.body.items as Array<{ entityId: string; rowVersion: number }>).map(async (item) => ({ item,
      current: (await http("GET", `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots/${item.entityId}/revisions`)).body.items[0] })));
    expect(histories.map((entry) => [entry.current.ordinal, entry.current.plannedDurationMs]).sort()).toEqual([[1, 3000], [2, 4000]]);
    const { item: shot, current } = histories.find((entry) => entry.current.dialogue !== null)!;
    expect(current).toMatchObject({ dialogue: "林夏：第 1 集第 1 句。", plannedDurationMs: 4000, reviewStatus: "DRAFT", freshnessStatus: "CURRENT" });
    // A person edits the shot: a new revision with its own planned seconds; the first one stays readable.
    const edited = await http("POST", `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots/${shot.entityId}/revisions`, {
      body: { sourceSceneRevisionId: current.sourceSceneRevisionId, ordinal: current.ordinal, shotType: current.shotType, camera: "改成手持跟拍",
        action: current.action, dialogue: current.dialogue, durationHint: null, plannedDurationMs: 5000, promptText: current.promptText },
      headers: { ...key(), "if-match": String(shot.rowVersion) } });
    expect(edited.status, JSON.stringify(edited.body)).toBe(201);
    const after = await http("GET", `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots/${shot.entityId}/revisions`);
    expect(after.body.items.map((item: { revisionNo: number; plannedDurationMs: number; camera: string }) => [item.revisionNo, item.plannedDurationMs, item.camera]))
      .toEqual([[2, 5000, "改成手持跟拍"], [1, 4000, "固定机位，人物胸像"]]);
    // A newer approved script: the breakdown keeps its source; scenes and shots become stale; nothing is sent.
    const before = sent.length;
    await saveScript(projectId, storyId, episode.id, `${scriptOf(1, 1, "place-1")}\n林夏：新的一句。`);
    const stale = (await latest(projectId, episode.id))!;
    expect(stale).toMatchObject({ scriptRevisionNo: run.scriptRevisionNo, episodeScript: { currentRevisionNo: run.scriptRevisionNo + 1, approved: true } });
    expect(stale.scenes[0]!.current.freshnessStatus).toBe("STALE");
    expect(sent.length).toBe(before);
    scenarios.placement = { awaitingThenPlaced: true, editedRevision: 2, staleAfterScript: true };
  });

  it("refuses a resume once the frozen script was replaced, left unapproved or made STALE, before any reservation or send", async () => {
    const { projectId, storyId, episodes } = await work(3, "resume");
    const failed: Record<number, string> = {};
    for (const episode of episodes) {
      const marker = `resume-${String(episode.episodeNo)}`;
      overrides.set(marker, () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo: episode.episodeNo, scenes: [], shots: [] }) }));
      expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
      const run = await settled(projectId, episode.id);
      expect([run.state, run.callsUsed]).toEqual(["failed", 1]);
      overrides.delete(marker);
      failed[episode.episodeNo] = run.runId;
    }
    const trace = async (runId: string) => (await q<{ state: string; calls_used: number; calls: number; resumes: number }>(
      `SELECT state, calls_used, (SELECT count(*)::int FROM title_writing_call WHERE run_id = r.id) AS calls,
              (SELECT count(*)::int FROM title_writing_resume WHERE run_id = r.id) AS resumes FROM title_writing_run r WHERE id = $1`, [runId])).rows[0]!;
    const refuse = async (episode: { id: string; episodeNo: number }) => {
      const runId = failed[episode.episodeNo]!;
      const before = sent.length;
      const resumed = await http("POST", `${base(projectId, episode.id)}/${runId}/resume`, { body: {}, headers: operator() });
      expect([resumed.status, resumed.body.error.code]).toEqual([409, "SCRIPT_BREAKDOWN_SOURCE_CHANGED"]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sent.length).toBe(before);
      expect(await trace(runId)).toEqual({ state: "failed", calls_used: 1, calls: 1, resumes: 0 });
      expect(await scenesOf(projectId, episode.id)).toHaveLength(0);
    };
    const [first, second, third] = episodes;
    // Episode 1: a newer approved script replaced the frozen one.
    await saveScript(projectId, storyId, first!.id, scriptOf(1, 2, "resume-1b"));
    await refuse(first!);
    // Episode 2: a newer draft is current, so the episode has no approved current script.
    await saveScript(projectId, storyId, second!.id, scriptOf(2, 1, "resume-2b"), false);
    await refuse(second!);
    // Episode 3: a new story leaves the frozen revision current but STALE.
    const project = await http("GET", `/projects/${projectId}`);
    const story = await http("POST", `/projects/${projectId}/stories`, { body: { content: { text: "新故事" } },
      headers: { ...key(), "if-match": String(project.body.version) } });
    expect(story.status).toBe(201);
    const third3 = (await episodesOf(projectId)).find((item) => item.id === third!.id)!;
    expect((await q<{ freshness_status: string }>("SELECT freshness_status FROM script_revision WHERE id = $1", [third3.currentScriptRevisionId])).rows[0]!.freshness_status)
      .toBe("STALE");
    await refuse(third!);
    scenarios.resumeSourceChanged = { replaced: 409, unapproved: 409, stale: 409, sends: 0 };
  });

  it("does not reserve or send a frozen plan after an editor adds a scene, and refuses its new resume without a receipt", async () => {
    const { projectId, episodes } = await work(1, "snapshot-send");
    const episode = episodes[0]!;
    const store = breakdownDeps.store;
    const reserve = store.reserveCall.bind(store);
    const reached = barrier();
    const gate = barrier();
    const before = sent.length;
    let held = false;
    store.reserveCall = async (...args: Parameters<typeof reserve>) => {
      if (!held) { held = true; reached.release(); await gate.promise; }
      return reserve(...args);
    };
    try {
      const started = await http("POST", base(projectId, episode.id), { body: {}, headers: operator() });
      expect(started.status).toBe(201);
      const runId = String(started.body.run.runId);
      await reached.promise;
      // An actual editor route commits after freezing and before reserveCall's transaction, with the script unchanged.
      const version = (await episodesOf(projectId)).find((item) => item.id === episode.id)!.rowVersion;
      const created = await http("POST", `/projects/${projectId}/episodes/${episode.id}/scenes`, {
        body: { sourceScriptRevisionId: episode.currentScriptRevisionId, ordinal: 1, heading: "人工场景", summary: "人工新增" },
        headers: { ...key(), "if-match": String(version) } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      gate.release();
      const stopped = await settled(projectId, episode.id);
      expect([stopped.state, stopped.errorCode, stopped.callsUsed, stopped.save])
        .toEqual(["needs_attention", "breakdown_conflict", 0, "pending"]);
      const trace = await callLedger(runId);
      expect(trace).toEqual({ state: "needs_attention", calls_used: 0, calls: 0, resumes: 0 });
      const resumed = await http("POST", `${base(projectId, episode.id)}/${runId}/resume`, { body: {}, headers: operator() });
      expect([resumed.status, resumed.body.error?.code], JSON.stringify(resumed.body)).toEqual([409, "SCRIPT_BREAKDOWN_CONFLICT"]);
      expect(await callLedger(runId)).toEqual(trace);
      expect(sent.length).toBe(before);
      expect((await scenesOf(projectId, episode.id)).map((item) => item.entityId)).toEqual([created.body.entityId]);
      scenarios.preSendSnapshot = { refusedBeforeReservation: true, calls: 0, sends: 0, resumeReceipts: 0, resumeStatus: 409 };
    } finally {
      gate.release();
      store.reserveCall = reserve;
    }
  });

  it("replays a start with the same key and body after the default provider or model changed or the provider was unconfigured", async () => {
    const { projectId, episodes } = await work(1, "replay");
    const episode = episodes[0]!;
    const idempotencyKey = randomUUID();
    expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator(idempotencyKey) })).status).toBe(201);
    const done = await settled(projectId, episode.id);
    const before = sent.length;
    const original = { providers: breakdownDeps.providers, defaultProvider: breakdownDeps.defaultProvider };
    try {
      for (const [providers, defaultProvider] of [
        [stubProviders({ TITLE_WRITING_ANTHROPIC_MODELS: `claude-acceptance-other,${STUB_MODEL}` }), "anthropic"],
        [stubProviders({ OPENAI_API_KEY: STUB_KEY, TITLE_WRITING_OPENAI_MODELS: "openai-acceptance-stub" }), "openai"],
        [titleWritingProviderConfigs({}), null],
      ] as const) {
        breakdownDeps.providers = providers;
        breakdownDeps.defaultProvider = defaultProvider;
        const replay = await http("POST", base(projectId, episode.id), { body: {}, headers: operator(idempotencyKey) });
        expect([replay.status, replay.body.run?.runId, replay.body.run?.providerKey, replay.body.run?.model], JSON.stringify(replay.body))
          .toEqual([200, done.runId, "anthropic", STUB_MODEL]);
      }
      // Still unconfigured: other content under the key is refused; a new request is checked against the current settings.
      const other = await http("POST", base(projectId, episode.id), { body: { replaceExisting: true }, headers: operator(idempotencyKey) });
      expect([other.status, other.body.error.code]).toEqual([409, "IDEMPOTENCY_KEY_REUSED"]);
      const fresh = await http("POST", base(projectId, episode.id), { body: { replaceExisting: true }, headers: operator() });
      expect([fresh.status, fresh.body.error.code]).toEqual([503, "TITLE_WRITING_PROVIDER_UNCONFIGURED"]);
    } finally {
      breakdownDeps.providers = original.providers;
      breakdownDeps.defaultProvider = original.defaultProvider;
    }
    expect(sent.length).toBe(before);
    expect(Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM title_writing_run WHERE project_id = $1", [projectId])).rows[0]!.n)).toBe(1);
    scenarios.replayAfterSettingsChange = { replays: 3, otherContent: 409, newUnconfigured: 503, sends: 0 };
  });

  it("replays a shot write recorded by the released server, and refuses a changed duration or content under its key", async () => {
    expect(requestHash(legacyShotRequest(LEGACY_GOLDEN.body, LEGACY_GOLDEN.expectedVersion))).toBe(LEGACY_GOLDEN.hash);
    const { projectId, episodes } = await work(1, "legacy");
    const episode = episodes[0]!;
    expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
    const run = await settled(projectId, episode.id);
    const sceneId = run.scenes[0]!.sceneId;
    await approveScene(projectId, episode.id, sceneId);
    const scene = (await scenesOf(projectId, episode.id)).find((item) => item.entityId === sceneId)!;
    const body: LegacyShotBody = { sourceSceneRevisionId: scene.currentRevisionId, ordinal: 3, shotType: "全景", camera: "旧版机位",
      action: "旧版本写入的镜头", dialogue: "林夏：第 1 集第 1 句。", promptText: "旧版提示词" };
    const route = `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots`;
    const idempotencyKey = randomUUID();
    // The released server's write: its identity and the same persistence call in one idempotent transaction.
    const legacy = await new JobPersistenceService(pool).runIdempotent({ workspaceId: WORKSPACE, actorId: "server-owner", httpMethod: "POST",
      routeKey: route, key: idempotencyKey, requestHash: requestHash(legacyShotRequest(body, scene.rowVersion)) }, 201,
    (client) => new TextChainService(pool).createShotScopedInTransaction(client, { ...legacyShotRequest(body, scene.rowVersion), workspaceId: WORKSPACE,
      projectId, sceneId, createdBy: "server-owner", traceId: "released-server" }));
    expect(legacy.replayed).toBe(false);
    const revisions = async () => Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM shot_revision WHERE project_id = $1", [projectId])).rows[0]!.n);
    const count = await revisions();
    const send = (payload: unknown) => http("POST", route, { body: payload, headers: { "idempotency-key": idempotencyKey, "if-match": String(scene.rowVersion) } });
    const replay = await send(body);
    expect([replay.status, replay.body]).toEqual([201, JSON.parse(JSON.stringify(legacy.body))]);
    const explicitNull = await send({ ...body, plannedDurationMs: null });
    expect([explicitNull.status, explicitNull.body]).toEqual([201, JSON.parse(JSON.stringify(legacy.body))]);
    for (const changed of [{ ...body, plannedDurationMs: 4000 }, { ...body, action: "改过的动作" }]) {
      const refused = await send(changed);
      expect([refused.status, refused.body.error.code]).toEqual([409, "IDEMPOTENCY_KEY_REUSED"]);
    }
    expect(await revisions()).toBe(count);
    scenarios.legacyShotReplay = { replayed: 201, explicitNull: 201, changedDuration: 409, changedContent: 409, newRevisions: 0 };
  });

  it("replays an accepted resume after the provider was disabled or the source changed, and handles concurrent identical requests once", async () => {
    const { projectId, storyId, episodes } = await work(2, "rreplay");
    const invalid = (episodeNo: number) => () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo, scenes: [], shots: [] }) });
    const failedRun = async (episode: { id: string; episodeNo: number }) => {
      expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
      const run = await settled(projectId, episode.id);
      expect(run.state).toBe("failed");
      return run.runId;
    };
    const resumes = async (runId: string) => Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM title_writing_resume WHERE run_id = $1", [runId])).rows[0]!.n);
    const [first, second] = episodes;
    // Episode 1: the resumed call is refused again, so the run is failed (not running) when the receipt is replayed.
    overrides.set("rreplay-1", invalid(1));
    const runId = await failedRun(first!);
    const resumeKey = randomUUID();
    const resumePath = `${base(projectId, first!.id)}/${runId}/resume`;
    const accepted = await http("POST", resumePath, { body: {}, headers: operator(resumeKey) });
    expect([accepted.status, accepted.body.run.state]).toEqual([200, "running"]);
    expect((await settled(projectId, first!.id)).state).toBe("failed");
    overrides.delete("rreplay-1");
    const sends = sent.length;
    const original = { providers: breakdownDeps.providers, defaultProvider: breakdownDeps.defaultProvider };
    try {
      breakdownDeps.providers = titleWritingProviderConfigs({});
      breakdownDeps.defaultProvider = null;
      const disabled = await http("POST", resumePath, { body: {}, headers: operator(resumeKey) });
      expect([disabled.status, disabled.body.run?.runId, disabled.body.run?.state], JSON.stringify(disabled.body)).toEqual([200, runId, "failed"]);
      const fresh = await http("POST", resumePath, { body: {}, headers: operator() });
      expect([fresh.status, fresh.body.error.code]).toEqual([503, "TITLE_WRITING_PROVIDER_UNCONFIGURED"]);
    } finally {
      breakdownDeps.providers = original.providers;
      breakdownDeps.defaultProvider = original.defaultProvider;
    }
    await saveScript(projectId, storyId, first!.id, scriptOf(1, 2, "rreplay-1b"));
    const concurrent = await Promise.all([1, 2, 3].map(() => http("POST", resumePath, { body: {}, headers: operator(resumeKey) })));
    expect(concurrent.map((item) => [item.status, item.body.run?.state])).toEqual([[200, "failed"], [200, "failed"], [200, "failed"]]);
    const other = await http("POST", resumePath, { body: { confirmUncertainCallIds: [randomUUID()] }, headers: operator(resumeKey) });
    expect([other.status, other.body.error.code]).toEqual([409, "IDEMPOTENCY_KEY_REUSED"]);
    const newAfterSource = await http("POST", resumePath, { body: {}, headers: operator() });
    expect([newAfterSource.status, newAfterSource.body.error.code]).toEqual([409, "SCRIPT_BREAKDOWN_SOURCE_CHANGED"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent.length).toBe(sends);
    expect(await resumes(runId)).toBe(1);
    expect((await q<{ state: string }>("SELECT state FROM title_writing_run WHERE id = $1", [runId])).rows[0]!.state).toBe("failed");

    // Episode 2: two identical first resumes at once are prepared once and send once.
    overrides.set("rreplay-2", invalid(2));
    const secondRun = await failedRun(second!);
    overrides.delete("rreplay-2");
    const secondKey = randomUUID();
    const before = sent.length;
    const both = await Promise.all([1, 2].map(() => http("POST", `${base(projectId, second!.id)}/${secondRun}/resume`, { body: {}, headers: operator(secondKey) })));
    expect(both.map((item) => [item.status, item.body.run?.runId])).toEqual([[200, secondRun], [200, secondRun]]);
    const done = await settled(projectId, second!.id);
    expect([done.state, done.save, done.callsUsed]).toEqual(["completed", "saved", 2]);
    expect([sent.length - before, await resumes(secondRun)]).toEqual([1, 1]);
    scenarios.resumeReplay = { disabledProvider: 200, sourceChanged: 200, concurrentReplays: 3, otherContent: 409, newDisabled: 503,
      newSourceChanged: 409, concurrentFirstResumes: { accepted: 2, resumeRecords: 1, sends: 1 } };
  });

  it("answers a replay whose receipt was committed while it was in flight with the run as it is now, not the run it read first", async () => {
    const { projectId, episodes } = await work(1, "rrace");
    const episode = episodes[0]!;
    const deferred = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { promise, release };
    };
    overrides.set("rrace-1", () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo: 1, scenes: [], shots: [] }) }));
    expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
    const run = await settled(projectId, episode.id);
    expect(run.state).toBe("failed");
    // The resumed call is held at the model double until the replay has answered, so the run is really running then.
    const model = deferred();
    overrides.set("rrace-1", async (user) => { await model.promise; return { status: 200, body: messagesAnswer(fixtureBreakdownFromPrompt(user)) }; });
    // Request B reads the failed run, then waits before its receipt lookup until request A has committed the resume.
    const resumeKey = randomUUID();
    const store = breakdownDeps.store;
    const findResume = store.findResume.bind(store);
    const reached = deferred();
    const gate = deferred();
    let held = false;
    store.findResume = async (...args: Parameters<typeof findResume>) => {
      if (!held && args[3] === resumeKey) {
        held = true;
        reached.release();
        await gate.promise;
      }
      return await findResume(...args);
    };
    const path = `${base(projectId, episode.id)}/${run.runId}/resume`;
    const ledger = async () => (await q<{ state: string; calls_used: number; resumes: number }>(
      `SELECT r.state, r.calls_used, (SELECT count(*)::int FROM title_writing_resume WHERE run_id = r.id) AS resumes
         FROM title_writing_run r WHERE id = $1`, [run.runId])).rows[0]!;
    const before = sent.length;
    try {
      const b = http("POST", path, { body: {}, headers: operator(resumeKey) });
      await reached.promise;
      const a = await http("POST", path, { body: {}, headers: operator(resumeKey) });
      expect([a.status, a.body.run?.state], JSON.stringify(a.body)).toEqual([200, "running"]);
      gate.release();
      const replay = await b;
      expect([replay.status, replay.body.run?.runId, replay.body.run?.state], JSON.stringify(replay.body)).toEqual([200, run.runId, "running"]);
      expect(await ledger()).toMatchObject({ state: "running", resumes: 1 });
    } finally {
      gate.release();
      model.release();
      store.findResume = findResume;
    }
    const done = await settled(projectId, episode.id);
    expect([done.state, done.save]).toEqual(["completed", "saved"]);
    // After the run finished, the same replay answers with the finished run.
    const finished = await http("POST", path, { body: {}, headers: operator(resumeKey) });
    expect([finished.status, finished.body.run?.state]).toEqual([200, "completed"]);
    overrides.delete("rrace-1");
    expect([sent.length - before, (await ledger()).resumes, (await ledger()).calls_used]).toEqual([1, 1, 2]);
    scenarios.resumeReplayInFlight = { replayWhileRunning: "running", replayAfterFinish: "completed", resumeRecords: 1, sends: 1 };
  });

  it("accepts only whole planned seconds on shot create and revise, before anything is written", async () => {
    const { projectId, episodes } = await work(1, "seconds");
    const episode = episodes[0]!;
    expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
    const run = await settled(projectId, episode.id);
    const sceneId = run.scenes[0]!.sceneId;
    await approveScene(projectId, episode.id, sceneId);
    const scene = (await scenesOf(projectId, episode.id)).find((item) => item.entityId === sceneId)!;
    const route = `/projects/${projectId}/episodes/${episode.id}/scenes/${sceneId}/shots`;
    const body = { sourceSceneRevisionId: scene.currentRevisionId, ordinal: 1, shotType: "中景", camera: "固定机位", action: "林夏停下", promptText: "便利店" };
    const revisions = async () => Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM shot_revision WHERE project_id = $1", [projectId])).rows[0]!.n);
    const count = await revisions();
    for (const plannedDurationMs of [1501, 999, 15001]) {
      const refused = await http("POST", route, { body: { ...body, plannedDurationMs }, headers: { ...key(), "if-match": String(scene.rowVersion) } });
      expect([refused.status, refused.body.error.code]).toEqual([400, "VALIDATION_ERROR"]);
    }
    expect(await revisions()).toBe(count);
    const created = await http("POST", route, { body: { ...body, plannedDurationMs: 15000 }, headers: { ...key(), "if-match": String(scene.rowVersion) } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const revise = `${route}/${String(created.body.entityId)}/revisions`;
    const badRevision = await http("POST", revise, { body: { ...body, plannedDurationMs: 2500 }, headers: { ...key(), "if-match": String(created.body.rowVersion) } });
    expect([badRevision.status, badRevision.body.error.code]).toEqual([400, "VALIDATION_ERROR"]);
    const goodRevision = await http("POST", revise, { body: { ...body, plannedDurationMs: 1000 }, headers: { ...key(), "if-match": String(created.body.rowVersion) } });
    expect(goodRevision.status, JSON.stringify(goodRevision.body)).toBe(201);
    expect(await revisions()).toBe(count + 2);
    scenarios.wholeSeconds = { refusedCreate: [1501, 999, 15001], refusedRevise: [2500], accepted: [15000, 1000] };
  });

  it("saves an answer that arrived before a cancel without the provider or another call, once, and refuses it after a source change", async () => {
    const { projectId, storyId, episodes } = await work(2, "saveonly");
    const valid = (user: string) => ({ status: 200, body: messagesAnswer(fixtureBreakdownFromPrompt(user)) });
    // The cancel is sent through the API while the call is out and is committed before the answer comes back.
    const cancelWhileOut = (episodeId: string) => async (user: string) => {
      const running = await latest(projectId, episodeId);
      const canceled = await http("POST", `${base(projectId, episodeId)}/${running!.runId}/cancel`);
      expect(canceled.status).toBe(200);
      return valid(user);
    };
    const stopped = async (episode: { id: string; episodeNo: number }) => {
      overrides.set(`saveonly-${String(episode.episodeNo)}`, cancelWhileOut(episode.id));
      expect((await http("POST", base(projectId, episode.id), { body: {}, headers: operator() })).status).toBe(201);
      const run = await settled(projectId, episode.id);
      overrides.delete(`saveonly-${String(episode.episodeNo)}`);
      expect([run.state, run.step.state, run.save, run.callsUsed, run.output !== null]).toEqual(["canceled", "completed", "pending", 1, true]);
      expect(await scenesOf(projectId, episode.id)).toHaveLength(0);
      return run;
    };
    const ledger = async (runId: string) => (await q<{ calls_used: number; calls: number; resumes: number }>(
      `SELECT calls_used, (SELECT count(*)::int FROM title_writing_call WHERE run_id = r.id) AS calls,
              (SELECT count(*)::int FROM title_writing_resume WHERE run_id = r.id) AS resumes FROM title_writing_run r WHERE id = $1`, [runId])).rows[0]!;
    const [first, second] = episodes;
    const run = await stopped(first!);
    const sends = sent.length;
    const original = { providers: breakdownDeps.providers, defaultProvider: breakdownDeps.defaultProvider };
    try {
      breakdownDeps.providers = titleWritingProviderConfigs({});
      breakdownDeps.defaultProvider = null;
      const keys = [randomUUID(), randomUUID()];
      const path = `${base(projectId, first!.id)}/${run.runId}/resume`;
      const both = await Promise.all(keys.map((key) => http("POST", path, { body: {}, headers: operator(key) })));
      const accepted = both.flatMap((item, index) => item.status === 200 ? [keys[index]!] : []);
      expect(accepted, JSON.stringify(both.map((item) => item.body))).toHaveLength(1);
      const accepter = accepted[0]!;
      expect(both.find((item) => item.status !== 200)!.status).toBe(409);
      const done = await settled(projectId, first!.id);
      expect([done.state, done.save, done.callsUsed]).toEqual(["completed", "saved", 1]);
      const replay = await http("POST", path, { body: {}, headers: operator(accepter) });
      expect([replay.status, replay.body.run.save]).toEqual([200, "saved"]);
    } finally {
      breakdownDeps.providers = original.providers;
      breakdownDeps.defaultProvider = original.defaultProvider;
    }
    expect(sent.length).toBe(sends);
    expect(await ledger(run.runId)).toEqual({ calls_used: 1, calls: 1, resumes: 1 });
    expect(await scenesOf(projectId, first!.id)).toHaveLength(run.output!.scenes.length);

    const changed = await stopped(second!);
    await saveScript(projectId, storyId, second!.id, scriptOf(2, 1, "saveonly-2b"));
    const refused = await http("POST", `${base(projectId, second!.id)}/${changed.runId}/resume`, { body: {}, headers: operator() });
    expect([refused.status, refused.body.error.code]).toEqual([409, "SCRIPT_BREAKDOWN_SOURCE_CHANGED"]);
    const kept = await latest(projectId, second!.id);
    expect([kept!.state, kept!.save, kept!.output !== null]).toEqual(["canceled", "pending", true]);
    expect(await scenesOf(projectId, second!.id)).toHaveLength(0);
    expect(await ledger(changed.runId)).toEqual({ calls_used: 1, calls: 1, resumes: 0 });
    scenarios.saveOnly = { canceledBeforeSave: true, providerDisabled: true, concurrentResumes: { accepted: 1, refused: 1 }, sends: 0,
      scenesSavedOnce: true, sourceChanged: 409 };
  });

  it("keeps the saved breakdown readable and its shots writable after a newer run failed, until a newer run is saved", async () => {
    const { projectId, episodes } = await work(2, "saved");
    const [episode, sibling] = episodes;
    const savedOf = async (project = projectId, episodeId = episode!.id) => {
      const read = await http("GET", `${base(project, episodeId)}/latest-saved`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      return read.body.run as ScriptBreakdownRunView | null;
    };
    const shotRows = async (sceneId: string) => Number((await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM shot_revision r JOIN shot s ON s.id = r.shot_id WHERE s.scene_id = $1", [sceneId])).rows[0]!.n);
    const before = sent.length;
    expect(await savedOf()).toBeNull();
    expect((await http("POST", base(projectId, episode!.id), { body: {}, headers: operator() })).status).toBe(201);
    const a = await settled(projectId, episode!.id);
    expect([a.state, a.save]).toEqual(["completed", "saved"]);
    const sceneId = a.scenes[0]!.sceneId;
    await approveScene(projectId, episode!.id, sceneId);

    // B: the model's answer is refused. Latest is B; the saved breakdown is still A, with its approved scene's shots pending.
    overrides.set("saved-1", () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo: 3, scenes: [], shots: [] }) }));
    expect((await http("POST", base(projectId, episode!.id), { body: { replaceExisting: true }, headers: operator() })).status).toBe(201);
    const b = await settled(projectId, episode!.id);
    overrides.delete("saved-1");
    expect([b.state, b.save, b.runId === a.runId]).toEqual(["failed", "pending", false]);
    const kept = (await savedOf())!;
    expect([kept.runId, kept.save, kept.scenes.map((scene) => [scene.sceneId, scene.shotSave, scene.current.reviewStatus])])
      .toEqual([a.runId, "saved", [[sceneId, "pending", "APPROVED"]]]);
    // Shots are written through A's own endpoint, once.
    const placed = await http("POST", `${base(projectId, episode!.id)}/${a.runId}/shots`, { body: {} });
    expect([placed.status, placed.body.run.runId, (placed.body.placement as ScriptBreakdownPlacementOutcome).placed]).toEqual([200, a.runId, ["S1"]]);
    expect(await shotRows(sceneId)).toBe(2);
    const again = await http("POST", `${base(projectId, episode!.id)}/${a.runId}/shots`, { body: {} });
    expect([again.status, (again.body.placement as ScriptBreakdownPlacementOutcome).placed]).toEqual([200, []]);
    expect(await shotRows(sceneId)).toBe(2);
    expect((await savedOf())!.scenes[0]!.shotSave).toBe("saved");
    expect((await latest(projectId, episode!.id))!.runId).toBe(b.runId);

    // Other scopes never see A: the sibling episode, another work (with A's episode id), an unknown work.
    const other = await work(1, "saved-other");
    expect(await savedOf(projectId, sibling!.id)).toBeNull();
    expect(await savedOf(other.projectId, episode!.id)).toBeNull();
    expect((await http("GET", `${base(randomUUID(), episode!.id)}/latest-saved`)).status).toBe(404);

    // C runs: A stays the saved one while C is running, and C becomes it only once C is saved.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    overrides.set("saved-1", async (user) => { await held; return { status: 200, body: messagesAnswer(fixtureBreakdownFromPrompt(user)) }; });
    try {
      expect((await http("POST", base(projectId, episode!.id), { body: { replaceExisting: true }, headers: operator() })).status).toBe(201);
      const running = (await latest(projectId, episode!.id))!;
      expect([running.state, (await savedOf())!.runId]).toEqual(["running", a.runId]);
      release();
      const c = await settled(projectId, episode!.id);
      expect([c.state, c.save]).toEqual(["completed", "saved"]);
      expect((await savedOf())!.runId).toBe(c.runId);
      expect((await q<{ archived: boolean }>("SELECT archived_at IS NOT NULL AS archived FROM scene WHERE id = $1", [sceneId])).rows[0]!.archived).toBe(true);
    } finally {
      release();
      overrides.delete("saved-1");
    }
    expect(sent.length - before).toBe(3);
    scenarios.latestSaved = { afterFailedRun: "earlier saved run", placedThroughSavedRun: ["S1"], repeatedPlacement: [], shotRevisions: 2,
      whileNewerRunning: "earlier saved run", afterNewerSaved: "newer run", otherScopes: [null, null, 404], sends: 3 };
  });

  it("guards pending shot writes against the same episode's running breakdown, but keeps no-op replays and other episodes usable", async () => {
    const { projectId, episodes } = await work(2, "placement-guard");
    const [episode, sibling] = episodes;
    const savedRuns: ScriptBreakdownRunView[] = [];
    for (const item of episodes) {
      expect((await http("POST", base(projectId, item.id), { body: {}, headers: operator() })).status).toBe(201);
      const saved = await settled(projectId, item.id);
      expect([saved.state, saved.save]).toEqual(["completed", "saved"]);
      for (const scene of saved.scenes) await approveScene(projectId, item.id, scene.sceneId);
      savedRuns.push(saved);
    }
    const [a, other] = savedRuns;
    const shotsPath = (item: ScriptBreakdownRunView) => `${base(projectId, item.episodeId)}/${item.runId}/shots`;
    const shotCount = async (episodeId: string) => Number((await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM shot_revision r JOIN shot s ON s.id = r.shot_id WHERE s.episode_id = $1", [episodeId])).rows[0]!.n);
    const store = breakdownDeps.store;
    const reserve = store.reserveCall.bind(store);
    let reached = barrier();
    let gate = barrier();
    let shouldPause = true;
    store.reserveCall = async (...args: Parameters<typeof reserve>) => {
      if (shouldPause) { shouldPause = false; reached.release(); await gate.promise; }
      return reserve(...args);
    };
    overrides.set("placement-guard-1", () => ({ status: 200, body: messagesAnswer({ schema: "ads.script-breakdown.output.v1", episodeNo: 1, scenes: [], shots: [] }) }));
    try {
      // B has frozen episode 1 but has not reserved a call. Direct callers must obey the same guard as the page.
      expect((await http("POST", base(projectId, episode!.id), { body: { replaceExisting: true }, headers: operator() })).status).toBe(201);
      await reached.promise;
      const b = (await latest(projectId, episode!.id))!;
      const before = await callLedger(b.runId);
      const sentBefore = sent.length;
      const denied = await http("POST", shotsPath(a!), { body: {} });
      expect([denied.status, denied.body.error?.code], JSON.stringify(denied.body)).toEqual([409, "SCRIPT_BREAKDOWN_RUN_ACTIVE"]);
      expect(await shotCount(episode!.id)).toBe(0);
      expect(await callLedger(b.runId)).toEqual(before);
      expect(sent.length).toBe(sentBefore);
      const stillPending = await http("GET", `${base(projectId, episode!.id)}/latest-saved`);
      expect((stillPending.body.run as ScriptBreakdownRunView).scenes.map((scene) => scene.shotSave)).toEqual(["pending"]);
      // The active task belongs to episode 1; episode 2 is allowed to place all of its own shots.
      const different = await http("POST", shotsPath(other!), { body: {} });
      expect([different.status, different.body.placement?.placed], JSON.stringify(different.body)).toEqual([200, ["S1", "S2"]]);
      expect(await shotCount(sibling!.id)).toBe(4);
      gate.release();
      expect((await settled(projectId, episode!.id)).state).toBe("failed");
      expect(sent.length - sentBefore).toBe(1);
      // Stopped B permits manual progression, but the changed shot set can no longer be sent by resuming B.
      const placed = await http("POST", shotsPath(a!), { body: {} });
      expect([placed.status, placed.body.placement?.placed], JSON.stringify(placed.body)).toEqual([200, ["S1"]]);
      expect(await shotCount(episode!.id)).toBe(2);
      const stoppedLedger = await callLedger(b.runId);
      const afterStopped = sent.length;
      const resume = await http("POST", `${base(projectId, episode!.id)}/${b.runId}/resume`, { body: {}, headers: operator() });
      expect([resume.status, resume.body.error?.code], JSON.stringify(resume.body)).toEqual([409, "SCRIPT_BREAKDOWN_CONFLICT"]);
      expect(await callLedger(b.runId)).toEqual(stoppedLedger);
      expect(sent.length).toBe(afterStopped);

      // Once A has placed its shots, its repeat is a read-only no-op even while C is running on the same episode.
      reached = barrier();
      gate = barrier();
      shouldPause = true;
      expect((await http("POST", base(projectId, episode!.id), { body: { replaceExisting: true }, headers: operator() })).status).toBe(201);
      await reached.promise;
      const replay = await http("POST", shotsPath(a!), { body: {} });
      expect([replay.status, replay.body.placement?.placed], JSON.stringify(replay.body)).toEqual([200, []]);
      expect(await shotCount(episode!.id)).toBe(2);
      gate.release();
      expect((await settled(projectId, episode!.id)).state).toBe("failed");
      scenarios.placementActiveGuard = { sameEpisode: 409, pendingWrites: 0, otherEpisode: 200, otherShots: 4,
        afterStop: 200, changedSnapshotResume: 409, completedPlacementReplayWhileRunning: 200 };
    } finally {
      gate.release();
      store.reserveCall = reserve;
      overrides.delete("placement-guard-1");
    }
  });

  it("never replaces a configured default that is not ready; without one, starts on the ready provider options reports and freezes it", async () => {
    const { projectId, episodes } = await work(1, "fallback");
    const episode = episodes[0]!;
    // The engine reads the same provider settings object, so it reaches the stub through the provider chosen here.
    const original = { ...breakdownDeps.providers };
    const originalDefault = breakdownDeps.defaultProvider;
    const openaiOnly = titleWritingProviderConfigs({ OPENAI_API_KEY: STUB_KEY, TITLE_WRITING_OPENAI_MODELS: "openai-acceptance-stub" });
    const runs = async () => Number((await q<{ n: number }>("SELECT count(*)::int AS n FROM title_writing_run WHERE project_id = $1", [projectId])).rows[0]!.n);
    const before = sent.length;
    try {
      Object.assign(breakdownDeps.providers, { anthropic: openaiOnly.anthropic, openai: openaiOnly.openai });
      // The configured default (Claude) has no key: it stays the default, and a request without a provider is refused
      // before anything is written instead of going to OpenAI.
      breakdownDeps.defaultProvider = "anthropic";
      const configured = await http("GET", "/writing/script-breakdowns/options");
      expect([configured.body.code, configured.body.defaultProvider]).toEqual(["SCRIPT_BREAKDOWN_READY", "anthropic"]);
      const refused = await http("POST", base(projectId, episode.id), { body: {}, headers: operator() });
      expect([refused.status, refused.body.error.code, refused.body.error.details.providerKey]).toEqual([503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", "anthropic"]);
      expect(await runs()).toBe(0);
      // Without a configured default, the first ready provider is the one options reports and a start uses.
      breakdownDeps.defaultProvider = null;
      const options = await http("GET", "/writing/script-breakdowns/options");
      expect([options.body.code, options.body.defaultProvider]).toEqual(["SCRIPT_BREAKDOWN_READY", "openai"]);
      const named = await http("POST", base(projectId, episode.id), { body: { providerKey: "anthropic" }, headers: operator() });
      expect([named.status, named.body.error.code, named.body.error.details.providerKey]).toEqual([503, "TITLE_WRITING_PROVIDER_UNCONFIGURED", "anthropic"]);
      const model = await http("POST", base(projectId, episode.id), { body: { model: STUB_MODEL }, headers: operator() });
      expect([model.status, model.body.error.code, model.body.error.details]).toEqual([400, "TITLE_WRITING_MODEL_UNAVAILABLE", { providerKey: "openai" }]);
      expect(await runs()).toBe(0);
      const idempotencyKey = randomUUID();
      const started = await http("POST", base(projectId, episode.id), { body: {}, headers: operator(idempotencyKey) });
      expect([started.status, started.body.run.providerKey, started.body.run.model]).toEqual([201, options.body.defaultProvider, "openai-acceptance-stub"]);
      const done = await settled(projectId, episode.id);
      expect([done.state, done.save, done.providerKey]).toEqual(["completed", "saved", "openai"]);
      // The configured default is ready again and the other provider is gone: the same request and key is the same run.
      Object.assign(breakdownDeps.providers, original);
      const replay = await http("POST", base(projectId, episode.id), { body: {}, headers: operator(idempotencyKey) });
      expect([replay.status, replay.body.run.runId, replay.body.run.providerKey]).toEqual([200, done.runId, "openai"]);
    } finally {
      Object.assign(breakdownDeps.providers, original);
      breakdownDeps.defaultProvider = originalDefault;
    }
    expect([sent.length - before, await runs()]).toEqual([1, 1]);
    expect(sent.at(-1)!.endpoint).toBe("api.openai.com/v1/responses");
    scenarios.defaultProviderFallback = { optionsDefault: "openai", frozen: "openai", namedUnready: 503, foreignModel: 400, replayAfterChange: 200, sends: 1 };
  });

  it("never reaches a provider: every send went to the stub with the stub key", () => {
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((item) => item.keyMatches)).toBe(true);
  });
});
