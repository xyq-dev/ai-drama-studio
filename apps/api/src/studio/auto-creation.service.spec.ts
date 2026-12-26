import { studioWritingProviders } from "./writing-channels";
import { describe, expect, it, vi } from "vitest";
import { oneWritingUnit, verifyRefundedWritingResume } from "../../test/writing-resume-membership";
import type { MemoryMembershipStore } from "../membership/membership-store";
import { FF_API_BASE_URL, FF_API_WRITING_ADAPTER, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_PROMPT_VERSION, autoCreationHardCap, autoCreationNormalCalls, type AutoCreationOptionsView, type AutoCreationRunView, type TitleWritingProviderKey } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import type { FetchedPage } from "@ai-drama/domain";
import { AutoCreationEngine, InMemoryAutoCreationStore, hashAutoCreationInput, titleWritingProviderConfigs, type TitleWritingProviderEnv } from "@ai-drama/providers";
import { autoFixtureTransport, type AutoFixtureExchange, type AutoFixturePlan } from "@ai-drama/providers/title-writing-fixtures";
import { hashPassword } from "../auth/password-hash";
import { SiteAuth } from "../auth/site-auth";
import { AutoCreationController } from "./auto-creation.controller";
import { AutoCreationService, type AutoCreationDependencies } from "./auto-creation.service";

/** The automatic creation API boundary against the in-process store and the model double (no network, no database). */
const WS = "11111111-1111-4111-8111-111111111111";
const P1 = "22222222-2222-4222-8222-222222222222";
const TOKEN = "operator-token-0123456789";
const BOTH: TitleWritingProviderEnv = {
  ANTHROPIC_API_KEY: "sk-ant-api03-test-not-a-real-key-000", TITLE_WRITING_ANTHROPIC_MODELS: "m-1",
  OPENAI_API_KEY: "sk-openai-test-not-real-0000", TITLE_WRITING_OPENAI_MODELS: "o-1",
};
const CONTEXT = (key: string) => ({ actorId: "server-owner", traceId: "t", idempotencyKey: key });

interface Setup {
  plan?: { episodeCount: number; targetEpisodeSeconds: number | null };
  creatorMembership?: MemoryMembershipStore;
  siteOperator?: boolean;
  enabled?: boolean;
  env?: TitleWritingProviderEnv;
  defaultProvider?: TitleWritingProviderKey | null;
  maxCallsPerDay?: number;
  fixture?: AutoFixturePlan;
  fetchEnabled?: boolean;
  /** The same store as an earlier setup (a restarted API with other settings). */
  store?: InMemoryAutoCreationStore;
  /** The page reader the engine has (the runtime wires one exactly when fetchEnabled). */
  fetchPages?: (urls: readonly string[]) => Promise<FetchedPage[]>;
  seen?: AutoFixtureExchange[];
  studioChannels?: boolean;
  quotaPreview?: AutoCreationDependencies["quotaPreview"];
  featureWritingLock?: AutoCreationDependencies["featureWritingLock"];
  sdkFetch?: typeof fetch;
  featureWritingCommit?: (input: { runId: string }) => Promise<void>;
  featureCredential?: (run: { id: string; providerKey: string; model: string }) => Promise<{ apiKey: string; url: string; models: readonly string[] } | null>;
}

function setup(options: Setup = {}) {
  const store = options.store ?? new InMemoryAutoCreationStore();
  const plan = options.plan ?? { episodeCount: 1, targetEpisodeSeconds: 60 };
  if (!options.store) store.addProject(WS, P1, plan.episodeCount);
  const seen: AutoFixtureExchange[] = options.seen ?? [];
  const inputs = titleWritingProviderConfigs(options.env ?? BOTH);
  const providers = options.studioChannels ? studioWritingProviders(inputs) : inputs;
  const maxCallsPerDay = options.maxCallsPerDay ?? 30;
  const engine = new AutoCreationEngine({ workspaceId: WS, store, providers, transport: autoFixtureTransport({ seen, plan: options.fixture }), maxCallsPerDay,
    onMembershipSignal: options.creatorMembership?.noteRun.bind(options.creatorMembership),
    ...(options.featureCredential ? { featureCredential: options.featureCredential } : {}),
    ...(options.sdkFetch ? { sdkFetch: options.sdkFetch } : {}),
    ...(options.fetchPages ? { fetchPages: options.fetchPages } : {}) });
  const pending: Array<() => Promise<void>> = [];
  const service = new AutoCreationService({
    ...(options.quotaPreview && { quotaPreview: options.quotaPreview }),
    creatorMembership: options.creatorMembership, siteOperator: options.siteOperator,
    workspaceId: WS, enabled: options.enabled ?? true, operatorToken: TOKEN, defaultProvider: options.defaultProvider ?? null, providers, store, engine,
    projects: {
      getProject: async (_workspaceId: string, projectId: string) => {
        if (projectId !== P1) throw new PersistenceError("NOT_FOUND", "Project not found");
        return { id: projectId } as never;
      },
      getProjectEpisodePlan: async () => plan as never,
      episodePlanReady: async () => true,
    },
    maxCallsPerDay, maxActiveRuns: 1,
    research: { fetchEnabled: options.fetchEnabled ?? false, allowedHosts: ["support.oceanengine.com"] },
    schedule: (work) => { pending.push(work); },
    ...(options.featureWritingLock ? { featureWritingLock: options.featureWritingLock, featureWritingCommit: options.featureWritingCommit ?? (async () => undefined) } : {}),
    ...(options.featureCredential ? { featureCredential: options.featureCredential } : {}),
  });
  const settle = async () => { while (pending.length > 0) await pending.shift()!(); };
  const run = async (runId: string) => ((await service.get(P1, runId)).body as { run: AutoCreationRunView }).run;
  return { store, service, seen, settle, run, pending, providers };
}

/**
 * Leaves a run as a stored run of the old prompt was left: every stage up to the episodes completed, the review not
 * sent, the run stopped at prompt_too_large. The stop happens where the reservation would be, with the engine's own
 * finishRun; nothing is sent for the review.
 */
async function stopBeforeReview(store: InMemoryAutoCreationStore, runId: string, providers: ReturnType<typeof titleWritingProviderConfigs>, seen: AutoFixtureExchange[]) {
  const wrapper = Object.create(store) as InMemoryAutoCreationStore;
  wrapper.reserveCall = async (call, limits, nowIso, leaseUntil) => {
    if (call.stageKey !== "review:1") return store.reserveCall(call, limits, nowIso, leaseUntil);
    await store.finishRun(WS, call.runId, call.executorId, "needs_attention", "prompt_too_large", nowIso);
    return { kind: "lost" };
  };
  await new AutoCreationEngine({ workspaceId: WS, store: wrapper, providers, transport: autoFixtureTransport({ seen }), maxCallsPerDay: 30 }).drive(runId);
}

/** What a refused resume must leave unchanged: the run, its stages, its calls and the resume records. */
function snapshot(store: InMemoryAutoCreationStore, runId: string) {
  return structuredClone({ run: store.runs.find((item) => item.id === runId), stages: store.stages.filter((item) => item.runId === runId),
    calls: store.calls.filter((item) => item.runId === runId), resumes: store.resumes.filter((item) => item.runId === runId) });
}

/** Leaves a stored run as older code froze it: that code's versions in its input and the hash it computed over them. */
function asStoredBy(store: InMemoryAutoCreationStore, runId: string, version: "v1" | "v2") {
  const run = store.runs.find((item) => item.id === runId)!;
  const { autoStoryboardAfterScripts: _oldRunHasNoPreference, ...historical } = run.input;
  run.input = { ...historical, promptVersion: `ads.auto-creation.prompt.${version}`, checksVersion: `ads.auto-creation.checks.${version}` };
  run.inputHash = hashAutoCreationInput(run.projectId, run.input);
}

const errorCode = (body: unknown) => (body as { error?: { code?: string } }).error?.code;

describe("studio channel policy", () => {
  const env = { ...BOTH, DEEPSEEK_API_KEY: "fake-deepseek-api-local-fixture" };
  it.each(["bailian", "openai", "anthropic"] as const)("blocks retired %s even with an active DeepSeek key", async (providerKey) => {
    const sdkFetch = vi.fn<typeof fetch>();
    const binding = { providerKey, model: "old-model", apiKey: "fixture-retired-key", configVersion: "v1", credentialRef: "old" };
    const { service, store, pending } = setup({ env, studioChannels: true, sdkFetch });
    const options = (await service.options()).body as AutoCreationOptionsView;
    expect(options.providers.map(p => p.providerKey)).toEqual(["deepseek"]);
    expect(options.defaultProvider).toBe("deepseek");
    expect(options.media.imageProviders).toEqual([]);
    expect(errorCode((await service.start(P1, { providerKey }, TOKEN, CONTEXT("retired"))).body)).toBe("AUTO_CREATION_PROVIDER_RETIRED");
    expect(store.runs).toHaveLength(0);
    expect(pending).toHaveLength(0);
    const blocked = setup({ env, studioChannels: true, sdkFetch, featureWritingLock: async () => binding });
    expect((await blocked.service.options()).body).toMatchObject({ code: "AUTO_CREATION_MODEL_UNAVAILABLE", defaultProvider: null });
    expect((await blocked.service.start(P1, {}, TOKEN, CONTEXT("stale-binding"))).status).toBe(409);
    expect(blocked.store.runs).toHaveLength(0);
    expect(sdkFetch).not.toHaveBeenCalled();
  });
  it("does not send a frozen direct-channel run after the new policy is installed", async () => {
    const old = setup({ env, defaultProvider: "openai" });
    const context = CONTEXT("before-retirement");
    const started = await old.service.start(P1, { idea: "旧稿" }, TOKEN, context);
    expect(started.status).toBe(201);
    const runId = old.store.runs[0]!.id;
    const next = setup({ env, store: old.store, studioChannels: true });
    expect((await next.service.start(P1, { idea: "旧稿" }, TOKEN, context)).status).toBe(200);
    expect((await next.run(runId)).providerKey).toBe("openai");
    await next.service.maintain();
    expect(next.seen).toHaveLength(0);
    expect(next.store.calls).toHaveLength(0);
    expect(next.store.runs).toHaveLength(1);
  });
});

describe("FF API writing in home automatic creation", () => {
  const lock = {
    providerKey: "ff-api" as const, providerAdapter: FF_API_WRITING_ADAPTER, model: "team/Writer-v2:pro",
    apiKey: "fixture-ff-local-token", credentialRef: "ff-credential-ref", configVersion: "ff-version-1",
  } as const;
  const url = FF_API_BASE_URL + "/chat/completions";
  const options: Setup = {
    env: { DEEPSEEK_API_KEY: "fake-deepseek-api-local-fixture" }, defaultProvider: "deepseek", studioChannels: true,
    featureWritingLock: async () => lock,
    featureCredential: async () => ({ apiKey: lock.apiKey, url, models: [lock.model] }),
  };
  const input = { providerKey: lock.providerKey, model: lock.model, idea: "悬疑短剧" };

  it("uses one creator job for the initial story, automatic review and an idempotent manual change", async () => {
    const member = await oneWritingUnit(WS);
    const proof = { session: true, role: "creator" as const, token: undefined };
    const { service, settle, run, seen } = setup({ ...options, siteOperator: true, creatorMembership: member.membership,
      featureWritingCommit: async () => undefined, fixture: { review: { bibleIssueRounds: [1] } } });
    const constraints = { genre: "悬疑", subgenre: "心理悬疑", pace: "快节奏", endingRequirement: "反转收尾" };
    const started = await service.start(P1, { ...input, constraints }, proof, member.actor("creator-ff"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    expect(await run(runId)).toMatchObject({ quality: "passed", revisionRoundsUsed: 1, callsUsed: 8, constraints,
      authorization: { proof: "site_session" }, budget: { revisionRounds: 3 } });
    const ledger = await member.membership.ledger(WS, member.accountId);
    const proposal = { instruction: "开场再紧凑一点", confirm: false };
    const context = member.actor("creator-revise");
    expect((await service.userRevise(P1, runId, proposal, undefined, context)).status).toBe(403);
    expect((await service.userRevise(P1, runId, proposal, proof, context)).body).toMatchObject({ quote: { callsNeeded: 2 } });
    expect(seen).toHaveLength(8);
    for (let i = 0; i < 2; i++) {
      expect((await service.userRevise(P1, runId, { ...proposal, confirm: true }, proof, context)).status).toBe(200);
      await settle();
    }
    expect(seen).toHaveLength(10);
    expect(seen.every(exchange => exchange.model === lock.model && exchange.url === url)).toBe(true);
    expect(await run(runId)).toMatchObject({ quality: "passed", revisionRoundsUsed: 2, callsUsed: 10 });
    expect(await member.membership.ledger(WS, member.accountId)).toEqual(ledger);
  });

  it("advertises only the enabled model and pins its credential before any call, including across a switch", async () => {
    const commit = vi.fn(async () => undefined);
    const { service, store, settle, seen } = setup({ ...options, env: {}, featureWritingCommit: commit });
    const view = (await service.options()).body;
    expect(view).toMatchObject({
      code: "AUTO_CREATION_READY", defaultProvider: "ff-api", storageReady: true,
      providers: [{ providerKey: "ff-api", label: "FF API", ready: true, models: [lock.model], defaultModel: lock.model, missing: [] }],
    });
    const context = CONTEXT("ff-home");
    const started = await service.start(P1, input, TOKEN, context);
    expect(started.status).toBe(201);
    expect(commit).toHaveBeenCalledExactlyOnceWith({
      runId: store.runs[0]!.id, projectId: P1, providerKey: "ff-api", model: lock.model,
      configVersion: lock.configVersion, credentialRef: lock.credentialRef,
    });
    expect(store.runs[0]!.input).toMatchObject({
      providerKey: "ff-api", model: lock.model, providerAdapter: FF_API_WRITING_ADAPTER, writingCredential: "feature",
    });
    expect(seen).toHaveLength(0);
    await settle();
    expect(store.runs[0]!.state).toBe("completed");
    expect(seen.length).toBeGreaterThan(0);
    for (const exchange of seen) expect(exchange).toMatchObject({ model: lock.model, url, authorization: "Bearer " + lock.apiKey });
    for (const secret of [lock.apiKey, lock.credentialRef, lock.configVersion]) {
      expect(JSON.stringify([view, started.body, store.runs, store.calls])).not.toContain(secret);
    }
    const replay = setup({ ...options, store, featureWritingLock: async () => null });
    expect((await replay.service.start(P1, input, TOKEN, context)).status).toBe(200);
    expect(replay.pending).toHaveLength(0);
    expect(store.runs).toHaveLength(1);
  });

  it.each([
    { modelUnavailable: true }, { apiKey: "invalid" }, { providerAdapter: undefined }, { credentialRef: "" },
    { model: "bad id" }, { model: lock.apiKey },
  ])("refuses an invalid FF binding without leaking secrets or using process DeepSeek (%#)", async (change) => {
    const { service, store, pending } = setup({ ...options, featureWritingLock: async () => ({ ...lock, ...change }) });
    const view = (await service.options()).body;
    expect(view).toMatchObject({ code: "AUTO_CREATION_MODEL_UNAVAILABLE", providers: [{ providerKey: "ff-api", ready: false, models: [] }] });
    expect(JSON.stringify(view)).not.toContain(lock.apiKey);
    expect(errorCode((await service.start(P1, {}, TOKEN, CONTEXT("invalid"))).body)).toBe("AUTO_CREATION_MODEL_UNAVAILABLE");
    expect(store.runs).toHaveLength(0);
    expect(pending).toHaveLength(0);
  });

  it("rejects a stale choice and never accepts caller-supplied FF credentials or an unbound FF selection", async () => {
    const { service, store } = setup(options);
    for (const choice of [{ providerKey: "deepseek" }, { ...input, model: "team/Other" }]) {
      expect(errorCode((await service.start(P1, choice, TOKEN, CONTEXT("stale"))).body)).toBe("AUTO_CREATION_MODEL_UNAVAILABLE");
    }
    expect((await service.start(P1, { ...input, apiKey: "caller-token" }, TOKEN, CONTEXT("unsafe"))).status).toBe(400);
    const unbound = setup({ ...options, store, featureWritingLock: async () => null });
    expect(errorCode((await unbound.service.start(P1, input, TOKEN, CONTEXT("unbound"))).body)).toBe("AUTO_CREATION_MODEL_UNAVAILABLE");
    expect(store.runs).toHaveLength(0);
  });

  it("keeps V24 closed before the nullable-budget migration even with the V22 checks in place", async () => {
    const commit = vi.fn(async () => undefined);
    const { service, store, pending, seen } = setup({ ...options, featureWritingCommit: commit });
    expect((await service.options()).body).toMatchObject({ unlimitedCalls: true });
    vi.spyOn(store, "callBudgetStorageReady").mockResolvedValue(false);
    expect((await service.options()).body).toMatchObject({ code: "AUTO_CREATION_STORAGE_UNAVAILABLE", unlimitedCalls: false });
    expect((await service.start(P1, { callBudget: null }, TOKEN, CONTEXT("no-v24"))).status).toBe(503);
    expect(commit).not.toHaveBeenCalled();
    expect([...store.runs, ...pending, ...seen]).toHaveLength(0);
  });

  it("blocks V22 before charging or binding a key when the third round migration is missing", async () => {
    const commit = vi.fn(async () => undefined);
    const { service, store, pending, seen } = setup({ ...options, featureWritingCommit: commit });
    vi.spyOn(store, "revisionStorageReady").mockResolvedValue(false);
    expect((await service.options()).body).toMatchObject({
      code: "AUTO_CREATION_STORAGE_UNAVAILABLE", storageReady: false, providers: [{ providerKey: "ff-api", ready: false }],
    });
    const response = await service.start(P1, {}, TOKEN, CONTEXT("no-v22"));
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { code: "AUTO_CREATION_STORAGE_UNAVAILABLE", message: expect.stringContaining("修订") } });
    expect(commit).not.toHaveBeenCalled();
    expect(store.runs).toHaveLength(0);
    expect(pending).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("uses the last two calls for a confirmed third round only once, including a lost receipt", async () => {
    const { service, settle, run, seen } = setup({ ...options, featureWritingCommit: async () => undefined });
    expect((await service.options()).body).toMatchObject({ revisionRounds: { max: 3, default: 3 } });
    const started = await service.start(P1, { ...input, callBudget: 12 }, TOKEN, CONTEXT("manual-third"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    for (const round of [1, 2, 3]) {
      const key = CONTEXT("manual-" + round);
      const change = { instruction: "把动作写清楚" + round };
      const preview = await service.userRevise(P1, runId, { ...change, confirm: false }, TOKEN, key);
      expect(preview.body).toMatchObject({ quote: { callsNeeded: 2, roundsRemainingAfter: 3 - round, callsRemainingAfter: 6 - 2 * round } });
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await service.userRevise(P1, runId, { ...change, confirm: true }, TOKEN, key)).status).toBe(200);
        await settle();
      }
    }
    expect(await run(runId)).toMatchObject({ callsUsed: 12, callCap: 12, revisionRoundsUsed: 3 });
    expect(seen.slice(-2).map(item => item.stage)).toEqual(["revise:3:episode:1", "review:4"]);
    const extra = await service.userRevise(P1, runId, { instruction: "再改稿", confirm: true }, TOKEN, CONTEXT("fourth"));
    expect(extra.status).toBe(409);
    await settle();
    expect(seen).toHaveLength(12);
  });

  it("refuses before creation when the FF provider constraints have not been migrated", async () => {
    const { service, store, pending } = setup(options);
    vi.spyOn(store, "providerStorageReady").mockResolvedValue(false);
    expect((await service.options()).body).toMatchObject({
      code: "AUTO_CREATION_STORAGE_UNAVAILABLE", storageReady: false, providers: [{ providerKey: "ff-api", ready: false }],
    });
    const response = await service.start(P1, {}, TOKEN, CONTEXT("no-migration"));
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { code: "AUTO_CREATION_STORAGE_UNAVAILABLE", message: expect.stringContaining("FF API") } });
    expect(store.runs).toHaveLength(0);
    expect(pending).toHaveLength(0);
  });

  it("uses the FF lock by default and blocks dispatch and resume when the frozen endpoint is wrong", async () => {
    const { service, store, settle, seen } = setup({
      ...options, featureCredential: async () => ({ apiKey: lock.apiKey, models: [lock.model], url: "https://invalid.example" }),
    });
    expect((await service.start(P1, {}, TOKEN, CONTEXT("bad-credential"))).status).toBe(201);
    await settle();
    const run = store.runs[0]!;
    expect(run).toMatchObject({ state: "needs_attention", input: { providerKey: "ff-api", model: lock.model } });
    expect(errorCode((await service.resume(P1, run.id, {}, TOKEN, CONTEXT("retry"))).body)).toBe("AUTO_CREATION_PROVIDER_UNCONFIGURED");
    expect(store.calls).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });
});

describe("automatic creation API", () => {
  it("keeps the repaired research explanation in JSON and the revised scene assets in the script download", async () => {
    const assets = ["手写单", "长桌", "签字笔", "考勤屏", "手机"];
    const { service, settle, seen } = setup({ fixture: {
      unplacedQuantities: true, viewingDurationBoundary: "choice", review: { highIssueRounds: [1] }, revisionScene4Assets: assets,
    } });
    const started = await service.start(P1, { revisionRounds: 1, callBudget: 8 }, TOKEN, CONTEXT("export-recovery"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const markdown = (await service.package(P1, runId, "markdown")).download!.text;
    const json = (await service.package(P1, runId, "json")).download!.text;
    const safeWhy = "本项仅用于叙事设计，实际观众反馈待验证。";
    expect(json).toContain(safeWhy);
    expect(markdown).not.toContain(safeWhy);
    expect(markdown).toContain("## 自动处理记录");
    expect(markdown).toContain(assets.join("、"));
    expect(seen).toHaveLength(8);
  });

  it("recovers only this account's exact start receipt with zero quota and no new writes or dispatch", async () => {
    const member = await oneWritingUnit(WS);
    const key = "lost-receipt";
    const { actorId } = member.actor(key);
    const { service, store, seen } = setup({ creatorMembership: member.membership });
    const start = await service.start(P1, { idea: "末班车" }, TOKEN, member.actor(key));
    expect(start.status).toBe(201);
    expect((await member.membership.balances(WS, member.accountId)).writing).toBe(0);
    const ledger = await member.membership.ledger(WS, member.accountId);
    const create = vi.spyOn(store, "createRun");
    const reserve = vi.spyOn(member.membership, "reserve");
    const receipt = { projectId: P1, runId: store.runs[0]!.id };
    expect((await service.startReceipt(P1, actorId, key)).body).toEqual({ receipt });
    expect((await service.startReceipt(P1, actorId, key)).body).toEqual({ receipt });
    expect((await service.startReceipt(P1, actorId, "not-sent")).body).toEqual({ receipt: null });
    expect((await service.startReceipt(P1, "another-account", key)).body).toEqual({ receipt: null });
    expect((await service.startReceipt(P1, actorId)).status).toBe(400);
    await expect(service.startReceipt("no-access", actorId, key)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await member.membership.ledger(WS, member.accountId)).toEqual(ledger);
    expect(create).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(store.runs).toHaveLength(1);
    expect(seen).toHaveLength(0);
  });

  it.each(["duplicate", "different input"])("keeps only the winning task's writing unit after a racing %s", async (kind) => {
    const member = await oneWritingUnit(WS);
    const context = member.actor("same-submission");
    const input = { idea: "末班车" };
    const { store, service, settle, seen } = setup({ creatorMembership: member.membership });

    const create = store.createRun.bind(store);
    vi.spyOn(store, "createRun").mockImplementationOnce(async (...args) => {
      const winner = await service.start(P1, input, TOKEN, context);
      expect(winner.status).toBe(201);
      return create(...args);
    });
    const loser = await service.start(P1, kind === "different input" ? { idea: "新故事" } : input, TOKEN, context);
    if (kind === "duplicate") expect(loser.status).toBe(200);
    else expect(loser).toMatchObject({ status: 409, body: { error: { code: "IDEMPOTENCY_KEY_REUSED" } } });
    expect(store.runs).toHaveLength(1);
    expect((await member.membership.balances(WS, member.accountId)).writing).toBe(0);
    await settle();
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
  });

  it("rechecks a refunded writing unit before resuming an unsent run and charges the replay only once", async () => {
    const member = await oneWritingUnit(WS);
    const { store, service, settle, seen } = setup({ creatorMembership: member.membership });
    const reserve = store.reserveCall.bind(store);
    vi.spyOn(store, "reserveCall").mockImplementationOnce((call, limits, nowIso, lease) =>
      reserve(call, { ...limits, maxCallsPerDay: 0 }, nowIso, lease));

    const started = await service.start(P1, {}, TOKEN, member.actor("new"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: { runId: string } }).run.runId;
    await settle();
    expect(store.runs.find((run) => run.id === runId)?.errorCode).toBe("AUTO_CREATION_DAILY_CAP");
    await verifyRefundedWritingResume(member, {
      runId, seen, settle, resume: () => service.resume(P1, runId, {}, TOKEN, member.actor("retry")),
    });
    expect(store.runs.find((run) => run.id === runId)?.state).toBe("completed");
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
  });

  it("exposes a ranking refusal excerpt only to the signed-in GET reader until resume clears it", async () => {
    const { service, store, settle } = setup({ fixture: { verificationSample: "ranking" } });
    const started = await service.start(P1, { revisionRounds: 0, callBudget: 7 }, TOKEN, CONTEXT("rank-rejection"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();

    const publicStage = (body: unknown) => (body as { run: AutoCreationRunView }).run.stages.find(({ stageKey }) => stageKey === "research");
    const excerpt = /计划在第一轮试读后比较排名第一的作品/u;
    const storedStage = store.stages.find(({ stageKey }) => stageKey === "research");
    expect(storedStage).toMatchObject({ state: "rejected", output: null, outputHash: null, dependsOn: null,
      rejectionDiagnostic: { excerpt: expect.stringMatching(excerpt), truncated: false } });
    expect(JSON.stringify(store.calls)).not.toMatch(excerpt);
    expect(publicStage((await service.get(P1, runId)).body)).not.toHaveProperty("rejectionDiagnostic");
    for (const format of ["json", "markdown"]) expect((await service.package(P1, runId, format)).download?.text).not.toMatch(excerpt);

    const origin = "http://127.0.0.1";
    const password = "only-used-in-this-local-test";
    const passwordHash = await hashPassword(password, { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 });
    const auth = new SiteAuth({ username: "test-user", passwordHash, publicOrigin: origin });
    const client = new AutoCreationController(service, { kind: "enabled", auth });
    const { cookies } = await auth.login({ origin, "content-type": "application/json" }, { username: "test-user", password });
    const cookie = cookies.map((item) => item.split(";", 1)[0]).join("; ");
    const response = { status() {}, setHeader() {} };
    const signedIn = { cookie };
    for (const body of [await client.latest(P1, response, signedIn), await client.get(P1, runId, response, signedIn)]) {
      expect(publicStage(body)).toMatchObject({ rejectionDiagnostic: { excerpt: expect.stringMatching(excerpt), truncated: false } });
    }
    expect(publicStage(await client.get(P1, runId, response, { cookie: `${auth.sessionCookie}=invalid` }))).not.toHaveProperty("rejectionDiagnostic");
    const disabled = new AutoCreationController(service, { kind: "disabled" });
    expect(publicStage(await disabled.get(P1, runId, response, signedIn))).not.toHaveProperty("rejectionDiagnostic");

    const restart = setup({ store });
    const restarted = new AutoCreationController(restart.service, { kind: "enabled", auth });
    const resumed = await restart.service.resume(P1, runId, {}, TOKEN, CONTEXT("rank-resume"));
    expect(resumed.status).toBe(200);
    expect(storedStage).not.toHaveProperty("rejectionDiagnostic");
    expect(publicStage(await restarted.get(P1, runId, response, signedIn))).not.toHaveProperty("rejectionDiagnostic");
    await restart.settle();
    expect(publicStage(await restarted.get(P1, runId, response, signedIn))).toMatchObject({ state: "completed" });
    expect(JSON.stringify(store.stages)).not.toMatch(excerpt);
  });

  it("never keeps a ranking excerpt carrying a JSON-escaped echo of the active provider key", async () => {
    const syntheticKey = "只供替身测试的随机串";
    const escapedKey = [...syntheticKey].map((char) => `\\u${char.charCodeAt(0).toString(16)}`).join("");
    const rawEcho = JSON.stringify(escapedKey).slice(1, -1);
    const { service, store, providers, run } = setup({ defaultProvider: "openai", env: { ...BOTH, OPENAI_API_KEY: syntheticKey } });
    const transport = autoFixtureTransport({ plan: { verificationSample: "ranking" } });
    const engine = new AutoCreationEngine({ workspaceId: WS, store, providers, maxCallsPerDay: 30, transport: async (request) => {
      const response = await transport(request);
      const original = new TextDecoder().decode(response.body ?? undefined);
      const withEcho = original.replace("排名第一的作品", `排名第一的作品${rawEcho}`);
      return { ...response, body: new TextEncoder().encode(withEcho) };
    } });
    const started = await service.start(P1, { revisionRounds: 0 }, TOKEN, CONTEXT("rank-key-echo"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await engine.drive(runId);

    expect(await run(runId)).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    const rejected = store.stages.find(({ stageKey }) => stageKey === "research");
    expect(rejected).toMatchObject({ state: "rejected", output: null,
      errorCode: "unsourced_number@hypotheses[0].howToVerify:rank+market_statistic+ranking" });
    expect(rejected).not.toHaveProperty("rejectionDiagnostic");
    expect(JSON.stringify({ stages: store.stages, calls: store.calls })).not.toContain(syntheticKey);
  });

  it("rejects stale paid storyboard choices before persisting, and starts new stories in upload mode", async () => {
    const { service, store, pending } = setup();
    expect((await service.start(P1, { autoStoryboardAfterScripts: "true" }, TOKEN, CONTEXT("invalid"))).status).toBe(400);
    for (const request of [{ autoStoryboardAfterScripts: true }, { storyboardSource: "model" },
      { storyboardImageProvider: "openai-media" }, { storyboardImageProvider: "dashscope-media" }]) {
      expect((await service.start(P1, request, TOKEN, CONTEXT("removed"))).status).toBe(409);
    }
    expect(store.runs).toHaveLength(0);
    const context = CONTEXT("upload");
    expect((await service.start(P1, {}, TOKEN, context)).status).toBe(201);
    expect(store.runs[0]?.input).toMatchObject({ storyboardSource: "upload", autoStoryboardAfterScripts: false });
    expect((await service.start(P1, {}, TOKEN, context)).status).toBe(200);
    expect(pending).toHaveLength(1);
    expect(store.calls).toHaveLength(0);
  });

  it("options name the real provider, the research limits and the missing media capabilities", async () => {
    const { service } = setup({ defaultProvider: "anthropic" });
    const options = (await service.options()).body as AutoCreationOptionsView;
    expect(options).toMatchObject({ code: "AUTO_CREATION_READY", defaultProvider: "anthropic", billing: "unknown", maxOutputTokensPerCall: 4096 });
    expect(options.episodePlan).toMatchObject({ defaultEpisodes: 1, defaultSeconds: 60, maxEpisodes: 6 });
    expect(options.research).toMatchObject({ fetchEnabled: false, readableMarketSources: 0, expectedMode: "limited", visualAnalysis: false });
    expect(options.media).toMatchObject({ realProviders: [], mockOnly: true });
    expect(options.media.missing.some((item) => item.includes("OpenAI 生图未接通") || item.includes("正式配音") || item.includes("真实视频"))).toBe(true);
  });

  it("an empty body runs the whole default flow once; replaying the key returns the same run and sends nothing", async () => {
    const { service, seen, settle, run, store } = setup();
    const started = await service.start(P1, {}, TOKEN, CONTEXT("k-1"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const done = await run(runId);
    expect(done).toMatchObject({ state: "completed", quality: "passed", callsUsed: autoCreationNormalCalls(1), callCap: autoCreationHardCap(1, 3),
      packageStatus: "ready", videoStatus: "not_started", authorization: { mode: "auto", proof: "operator_token", executor: "auto-creation-engine" } });
    const replay = await service.start(P1, {}, TOKEN, CONTEXT("k-1"));
    expect(replay.status).toBe(200);
    expect((replay.body as { run: AutoCreationRunView }).run.runId).toBe(runId);
    await settle();
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
    expect(store.runs).toHaveLength(1);
    expect(errorCode((await service.start(P1, { idea: "别的想法" }, TOKEN, CONTEXT("k-1"))).body)).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  // v2 is what the deployed baseline (cf1ef29) freezes; v1 came before it. Neither is rehashed under v3.
  it.each(["v1", "v2"] as const)("a run frozen by the %s code answers its own key and request after the upgrade: 200, the same run, nothing written or sent", async (version) => {
    const { service, seen, settle, store, pending } = setup();
    const request = { revisionRounds: 0, callBudget: 6 };
    const started = await service.start(P1, request, TOKEN, CONTEXT("k-v1"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    asStoredBy(store, runId, version);
    const before = snapshot(store, runId);
    const sent = seen.length;
    const replay = await service.start(P1, request, TOKEN, CONTEXT("k-v1"));
    expect(replay.status).toBe(200);
    expect((replay.body as { run: AutoCreationRunView }).run.runId).toBe(runId);
    expect(pending).toHaveLength(0);
    await settle();
    expect(seen).toHaveLength(sent);
    expect(store.runs).toHaveLength(1);
    expect(snapshot(store, runId)).toEqual(before);
    expect(before.run!.input).toMatchObject({ promptVersion: `ads.auto-creation.prompt.${version}`, checksVersion: `ads.auto-creation.checks.${version}` });
    // Other business content under the same key is still another request.
    for (const changed of [{ ...request, idea: "别的想法" }, { ...request, callBudget: 7 }, { ...request, model: "o-1", providerKey: "openai" }, {}]) {
      expect(errorCode((await service.start(P1, changed, TOKEN, CONTEXT("k-v1"))).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    }
    // The versions are the server's: a request naming them is refused, not matched.
    expect((await service.start(P1, { ...request, promptVersion: `ads.auto-creation.prompt.${version}` }, TOKEN, CONTEXT("k-v1"))).status).toBe(400);
    // Another person's same key never reaches this run.
    const other = await service.start(P1, request, TOKEN, { ...CONTEXT("k-v1"), actorId: "someone-else" });
    expect(other.status).toBe(409);
    expect(errorCode(other.body)).toBe("AUTO_CREATION_PROJECT_NOT_EMPTY");
    expect(pending).toHaveLength(0);
    expect(seen).toHaveLength(sent);
    expect(snapshot(store, runId)).toEqual(before);
  });

  it("a new run freezes the current versions, and its own replay stays 200", async () => {
    const { service, settle, store } = setup();
    const started = await service.start(P1, {}, TOKEN, CONTEXT("k-v2"));
    expect(started.status).toBe(201);
    await settle();
    expect(store.runs[0]!.input).toMatchObject({ promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION });
    expect((await service.start(P1, {}, TOKEN, CONTEXT("k-v2"))).status).toBe(200);
  });

  it("a second key on the same work is refused while it runs and afterwards (never overwritten)", async () => {
    const { service, settle } = setup();
    await service.start(P1, {}, TOKEN, CONTEXT("k-1"));
    expect(errorCode((await service.start(P1, {}, TOKEN, CONTEXT("k-2"))).body)).toBe("AUTO_CREATION_RUN_ACTIVE");
    await settle();
    expect(errorCode((await service.start(P1, {}, TOKEN, CONTEXT("k-3"))).body)).toBe("AUTO_CREATION_PROJECT_NOT_EMPTY");
  });

  it("refuses before any write or send: off, no operator, no plan, plan mismatch, budget too low or too high", async () => {
    const off = setup({ enabled: false });
    expect((await off.service.start(P1, {}, TOKEN, CONTEXT("a"))).status).toBe(404);
    const ctx = setup();
    expect((await ctx.service.start(P1, {}, "wrong", CONTEXT("a"))).status).toBe(403);
    expect(errorCode((await ctx.service.start(P1, { episodeCount: 3 }, TOKEN, CONTEXT("b"))).body)).toBe("AUTO_CREATION_PLAN_MISMATCH");
    expect(errorCode((await ctx.service.start(P1, { callBudget: autoCreationNormalCalls(1) - 1 }, TOKEN, CONTEXT("c"))).body)).toBe("AUTO_CREATION_BUDGET_TOO_LOW");
    expect(errorCode((await ctx.service.start(P1, { callBudget: 2_147_483_648 }, TOKEN, CONTEXT("d"))).body)).toBe("VALIDATION_ERROR");
    expect(errorCode((await ctx.service.start(P1, { referenceUrls: ["https://support.oceanengine.com/x"] }, TOKEN, CONTEXT("e"))).body)).toBe("AUTO_CREATION_RESEARCH_FETCH_DISABLED");
    expect(errorCode((await ctx.service.start(P1, { role: "reviewer" }, TOKEN, CONTEXT("f"))).body)).toBe("VALIDATION_ERROR");
    expect(errorCode((await ctx.service.start(P1, { providerAdapter: "deepseek.chat-completions.v1" }, TOKEN, CONTEXT("g"))).body)).toBe("VALIDATION_ERROR");
    const legacy = setup({ plan: { episodeCount: 3, targetEpisodeSeconds: null } });
    expect(errorCode((await legacy.service.start(P1, {}, TOKEN, CONTEXT("h"))).body)).toBe("AUTO_CREATION_PLAN_REQUIRED");
    expect(ctx.store.runs).toHaveLength(0);
    expect(ctx.seen).toHaveLength(0);
  });

  it("a configured default provider that is not usable is reported, never replaced by a ready one", async () => {
    const { service, store, seen } = setup({ defaultProvider: "deepseek" });
    const refused = await service.start(P1, {}, TOKEN, CONTEXT("k"));
    expect(refused.status).toBe(503);
    expect(errorCode(refused.body)).toBe("AUTO_CREATION_PROVIDER_UNCONFIGURED");
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
    // An explicit choice of a ready provider is honored, and only that provider is called.
    const chosen = await service.start(P1, { providerKey: "openai" }, TOKEN, CONTEXT("k2"));
    expect(chosen.status).toBe(201);
  });

  it("previews the minimum and returns a recoverable quota rejection without starting the writer", async () => {
    const readyAt = "2026-12-25T12:42:00.001Z";
    const { service, store, seen } = setup({ maxCallsPerDay: 30, quotaPreview: async (requiredCalls) => ({
      policy: { mode: "fixed", maxCallsPerDay: 30, maxActiveRuns: 3, warningPercent: 80 },
      availability: { mode: "fixed", activeRuns: 1, remainingCalls: 3, requiredCalls, readyAt },
    }) });
    for (let i = 0; i < 27; i++) store.otherCalls.push({ workspaceId: WS, createdAt: new Date().toISOString() });
    expect((await service.options(true)).body).toMatchObject({
      maxActiveRuns: 3, writingAvailability: { requiredCalls: 6, remainingCalls: 3, readyAt },
    });
    expect(await service.start(P1, {}, TOKEN, CONTEXT("quota"))).toMatchObject({
      status: 429, body: { error: { code: "AUTO_CREATION_DAILY_QUOTA_LOW",
        details: { requiredCalls: 6, remainingCalls: 3, readyAt }, message: expect.stringContaining("北京时间") } },
    });
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("too few calls left in the shared daily cap: no run, no call", async () => {
    const { service, store, seen } = setup({ maxCallsPerDay: 10 });
    for (let index = 0; index < 5; index += 1) store.otherCalls.push({ workspaceId: WS, createdAt: new Date().toISOString() });
    const refused = await service.start(P1, {}, TOKEN, CONTEXT("k"));
    expect(refused.status).toBe(429);
    expect((refused.body as { error: { details: unknown } }).error.details).toEqual({ requiredCalls: 6, remainingCalls: 5 });
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("an idea and hard constraints are frozen into the run as sent", async () => {
    const { service, settle, run } = setup();
    const started = await service.start(P1, { idea: "骑手讨工资", constraints: { maxCharacters: 3, endingRequirement: "主角赢回尊严" } }, TOKEN, CONTEXT("k"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const done = await run(runId);
    expect(done.idea).toBe("骑手讨工资");
    expect(done.constraints).toMatchObject({ maxCharacters: 3, endingRequirement: "主角赢回尊严" });
    expect(done.state).toBe("completed");
  });

  it("scripts go into the work only after a person approves the story; the package downloads as Markdown and JSON", async () => {
    const { service, settle, store } = setup({ plan: { episodeCount: 3, targetEpisodeSeconds: 60 } });
    const started = await service.start(P1, {}, TOKEN, CONTEXT("k"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    expect(errorCode((await service.placeScripts(P1, runId, {}, CONTEXT("p"))).body)).toBe("AUTO_CREATION_STORY_NOT_APPROVED");
    store.approveCurrentStory(P1);
    const placed = await service.placeScripts(P1, runId, {}, CONTEXT("p"));
    expect((placed.body as { run: AutoCreationRunView }).run.stages.filter((stage) => stage.kind === "episode").map((stage) => stage.scriptSave))
      .toEqual(["saved", "saved", "saved"]);
    const markdown = await service.package(P1, runId, "markdown");
    expect(markdown.download?.contentType).toContain("text/markdown");
    expect(markdown.download?.text).toContain("视频成片：未开始");
    expect(markdown.download?.text).toContain("## 逐集剧本");
    expect(markdown.download?.text).toContain("## 故事、人物、地点与分集大纲");
    expect(markdown.download?.text).not.toMatch(/研究资料与限制|## AI 创作策划|## 受众与市场分析|用户设定与资料记录|验证计划|S-OE-1/u);
    const json = await service.package(P1, runId, "json");
    expect(JSON.parse(json.download!.text)).toMatchObject({
      schema: "ads.auto-creation.package.v1", status: { video: "not_started" },
      research: { sources: { researchMode: "limited" }, analysis: { schema: "ads.auto-creation.research.v4" } },
    });
    expect((await service.package(P1, runId, "pdf")).status).toBe(400);
  });

  it("a run stopped at prompt_too_large by the old prompt now continues into its review alone, reusing every saved stage", async () => {
    const { service, settle, run, seen, store, providers } = setup({ plan: { episodeCount: 6, targetEpisodeSeconds: 60 }, fixture: { crowdedCast: true } });
    const runId = ((await service.start(P1, {}, TOKEN, CONTEXT("k"))).body as { run: AutoCreationRunView }).run.runId;
    const before: AutoFixtureExchange[] = [];
    await stopBeforeReview(store, runId, providers, before);
    expect(before.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "episode:2", "episode:3", "episode:4", "episode:5", "episode:6"]);
    const stopped = await run(runId);
    expect(stopped).toMatchObject({ state: "needs_attention", errorCode: "prompt_too_large", callsUsed: 10, resumeBlock: null });
    const resumed = await service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"));
    expect(resumed.status).toBe(200);
    await settle();
    // The ten completed stages are reused: the first send is the review, then only the budgeted rounds.
    expect(seen[0]!.stage).toBe("review:1");
    expect(seen.filter((item) => ["research", "directions", "bible", "outline"].includes(item.stage) || /^episode:/.test(item.stage))).toEqual([]);
    expect(await run(runId)).toMatchObject({ state: "completed", callsUsed: 10 + seen.length });
  });

  it("a stopped run whose next request cannot be built is refused before any record, reset or send; the page is told", async () => {
    const { service, settle, run, seen, store, providers } = setup({ plan: { episodeCount: 6, targetEpisodeSeconds: 60 } });
    const runId = ((await service.start(P1, {}, TOKEN, CONTEXT("k"))).body as { run: AutoCreationRunView }).run.runId;
    await stopBeforeReview(store, runId, providers, []);
    // A stored run of the old code whose saved episodes are larger than any review prompt can carry.
    const episode = store.stages.find((item) => item.runId === runId && item.stageKey === "episode:1")!;
    (episode.output as { scenes: Array<{ action: string }> }).scenes[0]!.action = "长".repeat(45_000);
    expect((await run(runId)).resumeBlock).toBe("prompt_too_large");
    const unchanged = snapshot(store, runId);
    const refused = await service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"));
    expect(refused.status).toBe(409);
    expect(errorCode(refused.body)).toBe("AUTO_CREATION_PROMPT_TOO_LARGE");
    await settle();
    expect(snapshot(store, runId)).toEqual(unchanged);
    expect(seen).toHaveLength(0);
    // The same key again: still refused, still nothing written (the refusal is not a resume the key could replay).
    expect(errorCode((await service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"))).body)).toBe("AUTO_CREATION_PROMPT_TOO_LARGE");
    expect(snapshot(store, runId)).toEqual(unchanged);
  });

  it("a run that froze page reading stops at its sources when reading is off after a restart, and continues once it is back", async () => {
    const reference = "https://support.oceanengine.com/help/content/reference-1";
    const seen: AutoFixtureExchange[] = [];
    // Started with reading on; the API restarts with reading off before the run's first stage.
    const first = setup({ fetchEnabled: true, fetchPages: async () => [], seen });
    const started = await first.service.start(P1, { referenceUrls: [reference] }, TOKEN, CONTEXT("k"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    expect(first.store.runs[0]!.input.researchFetch).toBe(true);
    const off = setup({ store: first.store, fetchEnabled: false, seen });
    await off.service.maintain();
    const stopped = await off.run(runId);
    expect(stopped).toMatchObject({ state: "needs_attention", errorCode: "research_fetch_unavailable", callsUsed: 0, resumeBlock: "research_fetch_unavailable" });
    expect(stopped.stages.find((stage) => stage.stageKey === "sources")!.state).toBe("pending");
    expect(seen).toHaveLength(0);
    // The reference URL is kept with the run, never recorded as read or dropped.
    expect(first.store.runs[0]!.input.referenceUrls).toEqual([reference]);
    const unchanged = snapshot(first.store, runId);
    const refused = await off.service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"));
    expect(refused.status).toBe(503);
    expect(errorCode(refused.body)).toBe("AUTO_CREATION_RESEARCH_UNAVAILABLE");
    await off.settle();
    expect(snapshot(first.store, runId)).toEqual(unchanged);
    expect(seen).toHaveLength(0);
    // Reading is back: the run continues from its sources, reads the page it froze, and sends each stage once.
    const read: string[][] = [];
    const on = setup({ store: first.store, fetchEnabled: true, seen, fetchPages: async (urls) => {
      read.push([...urls]);
      return urls.map((url) => ({ url, status: "unreadable" as const, title: null, text: "", publishedAt: null, fetchedAt: new Date().toISOString(), note: "替身：没有读到正文。" }));
    } });
    expect((await on.run(runId)).resumeBlock).toBeNull();
    const resumed = await on.service.resume(P1, runId, {}, TOKEN, CONTEXT("r-2"));
    expect(resumed.status).toBe(200);
    await on.settle();
    expect(read).toEqual([[reference]]);
    const done = await on.run(runId);
    expect(done.state).toBe("completed");
    const sources = done.stages.find((stage) => stage.stageKey === "sources")!.output as { sources: Array<{ locator: string; status: string }> };
    expect(sources.sources.find((item) => item.locator === reference)).toMatchObject({ status: "unreadable" });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
  });

  it("resume needs the exact uncertain calls and its replay sends nothing", async () => {
    const { service, settle, run, seen } = setup();
    const started = await service.start(P1, {}, TOKEN, CONTEXT("k"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    // Cancel before anything ran: the run is canceled with zero calls.
    await service.cancel(P1, runId);
    await settle();
    expect((await run(runId)).state).toBe("canceled");
    expect(seen).toHaveLength(0);
    const resumed = await service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"));
    expect(resumed.status).toBe(200);
    await settle();
    expect((await run(runId)).state).toBe("completed");
    const replay = await service.resume(P1, runId, {}, TOKEN, CONTEXT("r-1"));
    expect(replay.status).toBe(200);
    await settle();
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
  });

  it("user revise quotes without confirm, refuses empty input, and starts only after confirm", async () => {
    const { service, settle, run, seen } = setup();
    const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("user-revise-start"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    expect((await run(runId)).state).toBe("completed");
    const before = seen.length;
    expect(errorCode((await service.userRevise(P1, runId, { confirm: false }, TOKEN, CONTEXT())).body))
      .toBe("AUTO_CREATION_USER_REVISE_EMPTY");
    expect(seen).toHaveLength(before);
    const quoted = await service.userRevise(P1, runId, { instruction: "改动机", confirm: false }, TOKEN, CONTEXT());
    expect(quoted.status).toBe(200);
    expect(quoted.body).toMatchObject({ quote: { callsNeeded: 2, roundsRemainingAfter: 1 } });
    // Quote is call/round counts only — no invented money fields while billing stays unknown.
    expect(quoted.body).toEqual(expect.objectContaining({
      quote: expect.not.objectContaining({ amount: expect.anything(), price: expect.anything(), total: expect.anything() }),
    }));
    expect(JSON.stringify(quoted.body)).not.toMatch(/"(amount|unitPrice|totalPrice|priceYen|fee)"\s*:/u);
    expect(seen).toHaveLength(before);
    expect((await service.userRevise(P1, runId, { instruction: "改动机", confirm: true }, TOKEN, CONTEXT())).status).toBe(400);
    const confirmed = await service.userRevise(P1, runId, { instruction: "改动机", confirm: true }, TOKEN, CONTEXT("user-revise-1"));
    expect(confirmed.status).toBe(200);
    await settle();
    expect((await run(runId)).revisionRoundsUsed).toBe(1);
    expect(seen.slice(before).map((item) => item.stage)).toEqual(["revise:1:episode:1", "review:2"]);
    expect(seen.find((item) => item.stage === "revise:1:episode:1")!.user).toContain("ads.auto-creation.user-revise.v1");
    const replay = await service.userRevise(P1, runId, { instruction: "改动机", confirm: true }, TOKEN, CONTEXT("user-revise-1"));
    expect(replay.status).toBe(200);
    expect(seen.slice(before)).toHaveLength(2);
  });

  it("completed run exposes recorded usage and unknown billing on bill-checkable call records", async () => {
    const { service, settle, run } = setup();
    const started = await service.start(P1, { revisionRounds: 0, callBudget: 7 }, TOKEN, CONTEXT("usage-visible"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const done = await run(runId);
    expect(done).toMatchObject({ state: "completed", budget: { billing: "unknown" }, callsUsed: autoCreationNormalCalls(1) });
    expect(done.calls.length).toBe(autoCreationNormalCalls(1));
    expect(done.calls.every((call) => call.billingStatus === "unknown")).toBe(true);
    expect(done.calls.every((call) => call.usage.status === "present"
      && call.usage.inputTokens === 100
      && call.usage.outputTokens === 200
      && call.usage.totalTokens === 300
      && typeof call.providerKey === "string"
      && typeof call.model === "string"
      && typeof call.stageKey === "string"
      && typeof call.createdAt === "string")).toBe(true);
    expect(done.calls.some((call) => call.providerRequestId !== null && call.providerRequestId.length > 0)).toBe(true);
    expect(JSON.stringify(done.calls)).not.toMatch(/"(amount|unitPrice|totalPrice)"\s*:/u);
  });

  it("user revise findings-only and both quote paths work without charging before confirm", async () => {
    const { service, settle, run, seen } = setup({ fixture: { review: { preferenceRounds: [1] } } });
    const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("findings-path"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const completed = await run(runId);
    expect(completed.quality).toBe("passed");
    expect(seen).toHaveLength(6);
    const findingId = completed.selectableFindings?.find((item) => item.id === "R9")?.id;
    expect(findingId).toBe("R9");
    const before = seen.length;
    const findingsQuote = await service.userRevise(P1, runId, { findingIds: [findingId!], confirm: false }, TOKEN, CONTEXT());
    expect(findingsQuote.status).toBe(200);
    expect(seen).toHaveLength(before);
    const bothQuote = await service.userRevise(P1, runId, {
      findingIds: [findingId!], instruction: "并写清可见犹豫", confirm: false,
    }, TOKEN, CONTEXT());
    expect(bothQuote.status).toBe(200);
    expect(seen).toHaveLength(before);
    expect((await service.userRevise(P1, runId, { findingIds: [findingId!], confirm: true }, TOKEN, CONTEXT("findings-only"))).status).toBe(200);
    await settle();
    expect(seen.slice(before).map((item) => item.stage)).toEqual(["revise:1:episode:1", "review:2"]);
  });

  it.each([
    { review: { lowIssueRounds: [2] }, id: "R1", conflict: false },
    { review: { bibleIssueRounds: [2] }, id: "R3", conflict: false },
    { review: { lowIssueRounds: [2] }, id: "R1", conflict: true },
  ])("does not append an unquoted round after a confirmed manual edit ($id, conflict=$conflict)", async ({ review, id, conflict }) => {
    const { service, settle, run, seen, store } = setup({ fixture: { review } });
    const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("manual-review-start"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    if (conflict) store.writeHumanStory(P1, "人工稿");
    await settle();
    expect(await run(runId)).toMatchObject({ quality: "passed", callsUsed: 6, storySave: conflict ? "conflict" : "saved" });
    const before = seen.length;
    const revised = await service.userRevise(P1, runId, { instruction: "只改陈默的台词", confirm: true }, TOKEN, CONTEXT("manual-review"));
    expect(revised.status).toBe(200);
    await settle();
    expect(seen.slice(before).map(item => item.stage)).toEqual(["revise:1:episode:1", "review:2"]);
    const result = await run(runId);
    expect(result).toMatchObject({ quality: "needs_work", callsUsed: 8, openIssues: [{ id }] });
    if (conflict) {
      expect(result).toMatchObject({ state: "needs_attention", storySave: "conflict", errorCode: "story_conflict" });
      expect(store.projects.get(P1)!.stories.map(item => item.text)).toEqual(["人工稿"]);
    }
  });

  it("confirm replays a matching resume identity before eligibility checks", async () => {
    const { service, settle, seen, store } = setup();
    const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("peek-start"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const before = seen.length;
    const confirmed = await service.userRevise(P1, runId, { instruction: "改动机", confirm: true }, TOKEN, CONTEXT("peek-replay"));
    expect(confirmed.status).toBe(200);
    await settle();
    expect(seen.slice(before)).toHaveLength(2);
    // After the round is consumed, plan would refuse — but the same key/body must still return the receipt.
    const stored = store.runs.find((item) => item.id === runId)!;
    expect(stored.revisionRoundsUsed).toBe(1);
    stored.state = "running";
    const replay = await service.userRevise(P1, runId, { instruction: "改动机", confirm: true }, TOKEN, CONTEXT("peek-replay"));
    expect(replay.status).toBe(200);
    expect((replay.body as { run: AutoCreationRunView }).run.runId).toBe(runId);
    expect(errorCode(replay.body)).toBeUndefined();
    expect(seen.slice(before)).toHaveLength(2);
  });

  it.each([undefined, null, 13, 1050])("V24 uses the exact requested budget %s, never a 12-call clamp", async callBudget => {
    const { service, settle, run, seen } = setup({ plan: { episodeCount: 6, targetEpisodeSeconds: 60 } });
    const key = CONTEXT("v24-budget");
    const started = await service.start(P1, { callBudget }, TOKEN, key);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const cap = callBudget ?? null;
    expect(await run(runId)).toMatchObject({ callCap: cap, callsUsed: 11, budget: { callBudget: cap, hardCap: null } });
    expect((await service.start(P1, { callBudget: cap }, TOKEN, key)).status).toBe(200);
    expect(errorCode((await service.start(P1, { callBudget: cap === null ? 12 : null }, TOKEN, key)).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    const edit = { episodeNumber: 4, instruction: "把车票提前露出" };
    const quote = await service.userRevise(P1, runId, { ...edit, confirm: false }, TOKEN, CONTEXT("preview"));
    expect(quote.body).toMatchObject({ quote: { callsNeeded: 2, callsRemainingAfter: cap === null ? null : cap - 13 } });
    expect((await service.userRevise(P1, runId, { ...edit, confirm: true }, TOKEN, CONTEXT("revise-four"))).status).toBe(200);
    await settle();
    expect(seen).toHaveLength(13);
    expect(await run(runId)).toMatchObject({ callCap: cap, callsUsed: 13, state: "completed" });
  });

  it("enforces an explicit 12-call limit across all six episodes, including manual revision and review", async () => {
    const { service, settle, run, seen, store } = setup({ plan: { episodeCount: 6, targetEpisodeSeconds: 60 } });
    const key = CONTEXT("v21-budget");
    expect(store.runs).toHaveLength(0);
    const started = await service.start(P1, { callBudget: 12 }, TOKEN, key);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    expect(await run(runId)).toMatchObject({ callCap: 12, callsUsed: 11, budget: { callBudget: 12, hardCap: null } });
    expect((await service.start(P1, { callBudget: 12 }, TOKEN, key)).status).toBe(200);
    expect(errorCode((await service.start(P1, { callBudget: 13 }, TOKEN, key)).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    const edit = { episodeNumber: 4, instruction: "把车票提前露出", confirm: true };
    expect(errorCode((await service.userRevise(P1, runId, edit, TOKEN, CONTEXT("over-budget"))).body)).toBe("AUTO_CREATION_BUDGET_EXHAUSTED");
    await settle();
    expect(seen).toHaveLength(11);
  });

  it("restores V21's omitted two-round default and serves its receipt without the V22 migration", async () => {
    const { service, settle, run, seen, store } = setup();
    const key = CONTEXT("v21-replay");
    await service.start(P1, { revisionRounds: 2 }, TOKEN, key);
    await settle();
    const stored = store.runs[0]!;
    stored.input = { ...stored.input, promptVersion: "ads.auto-creation.prompt.v21", callBudget: 12 };
    stored.callCap = 12;
    stored.inputHash = hashAutoCreationInput(stored.projectId, stored.input);
    const before = snapshot(store, stored.id);
    vi.spyOn(store, "revisionStorageReady").mockResolvedValue(false);
    expect((await service.start(P1, {}, TOKEN, key)).status).toBe(200);
    expect((await service.start(P1, { revisionRounds: 2 }, TOKEN, key)).status).toBe(200);
    expect(errorCode((await service.start(P1, { revisionRounds: 3 }, TOKEN, key)).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await run(stored.id)).toMatchObject({ callCap: 12, budget: { revisionRounds: 2 } });
    expect(snapshot(store, stored.id)).toEqual(before);
    expect(seen).toHaveLength(6);
  });

  it("replays an omitted six-episode v20 budget at its original 21 calls without creating another run", async () => {
    const { service, settle, run, seen, store } = setup({ plan: { episodeCount: 6, targetEpisodeSeconds: 60 } });
    const key = CONTEXT("v20-receipt");
    await service.start(P1, {}, TOKEN, key);
    await settle();
    const stored = store.runs[0]!;
    stored.input = { ...stored.input, promptVersion: "ads.auto-creation.prompt.v20", revisionRounds: 2, callBudget: 21 };
    stored.callCap = 21;
    stored.inputHash = hashAutoCreationInput(stored.projectId, stored.input);
    const before = snapshot(store, stored.id);
    expect((await service.start(P1, {}, TOKEN, key)).status).toBe(200);
    expect((await service.start(P1, { callBudget: 21 }, TOKEN, key)).status).toBe(200);
    expect(errorCode((await service.start(P1, { callBudget: 12 }, TOKEN, key)).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    await settle();
    expect(await run(stored.id)).toMatchObject({ callCap: 21, budget: { hardCap: 21, callBudget: 21 } });
    expect(snapshot(store, stored.id)).toEqual(before);
    expect(store.runs).toHaveLength(1);
    expect(seen).toHaveLength(11);
  });

  it("quotes and revises only the displayed fourth episode and binds retries to it within twelve calls", async () => {
    const { service, settle, run, seen } = setup({ plan: { episodeCount: 5, targetEpisodeSeconds: 60 } });
    const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("scope-start"));
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    const before = seen.length;
    const edit = { episodeNumber: 4, instruction: "把车票提前露出" };
    const quote = await service.userRevise(P1, runId, edit, TOKEN, CONTEXT());
    expect(quote.body).toMatchObject({ quote: { callsNeeded: 2, episodeTargets: [4] } });
    for (const episodeNumber of [0, 1.5, 7]) {
      expect((await service.userRevise(P1, runId, { ...edit, episodeNumber }, TOKEN, CONTEXT())).status).toBe(400);
    }
    expect(seen).toHaveLength(before);
    const confirm = (episodeNumber: number) => service.userRevise(P1, runId, { ...edit, episodeNumber, confirm: true }, TOKEN, CONTEXT("scope-confirm"));
    expect((await confirm(4)).status).toBe(200);
    await settle();
    expect(await run(runId)).toMatchObject({ state: "completed", callsUsed: 12, callCap: 12 });
    expect((await confirm(4)).status).toBe(200);
    expect(errorCode((await confirm(5)).body)).toBe("IDEMPOTENCY_KEY_REUSED");
    await settle();
    expect(seen.slice(before).map((item) => item.stage)).toEqual(["revise:1:episode:4", "review:2"]);
  });

  it("refuses findings that cover more episodes than one revise round allows", async () => {
    const { service, settle, run, store } = setup({
      plan: { episodeCount: 6, targetEpisodeSeconds: 60 },
    });
    const started = await service.start(P1, { revisionRounds: 2 }, TOKEN, CONTEXT("too-many-eps"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: AutoCreationRunView }).run.runId;
    await settle();
    expect((await run(runId)).state).toBe("completed");
    const review = store.stages.find((stage) => stage.runId === runId && stage.stageKey === "review:1")!.output as {
      issues: Array<Record<string, unknown>>;
    };
    review.issues = [1, 2, 3, 4].map((episodeNo) => ({
      id: `R${String(episodeNo)}`, dimension: "conflictAction", severity: "low", target: `episode:${String(episodeNo)}`,
      evidence: `e${String(episodeNo)}`, problem: "p", suggestion: "s", evidenceVerified: true,
    }));
    const refused = await service.userRevise(P1, runId, {
      findingIds: ["R1", "R2", "R3", "R4"], confirm: false,
    }, TOKEN, CONTEXT());
    expect(refused.status).toBe(400);
    expect(errorCode(refused.body)).toBe("AUTO_CREATION_USER_REVISE_TOO_MANY_EPISODES");
    expect((refused.body as { error: { message: string } }).error.message).toContain("超过本轮改稿上限");
  });

  describe("phase 5 commercial robustness", () => {
    it("empty uncertain confirmation never schedules a paid resend", async () => {
      const { service, settle, run, seen, store } = setup();
      const started = await service.start(P1, { revisionRounds: 0, callBudget: 7 }, TOKEN, CONTEXT("robust-uncertain"));
      const runId = (started.body as { run: AutoCreationRunView }).run.runId;
      await settle();
      expect((await run(runId)).state).toBe("completed");
      // Simulate an uncertain prior call that may already have been billed: resume without matching IDs must not send.
      const call = store.calls.find((item) => item.runId === runId)!;
      const stage = store.stages.find((item) => item.runId === runId && item.stageKey === call.stageKey)!;
      call.state = "unknown";
      call.errorCode = "disconnected";
      stage.state = "unknown";
      stage.errorCode = "disconnected";
      const stored = store.runs.find((item) => item.id === runId)!;
      stored.state = "needs_attention";
      stored.errorCode = "disconnected";
      const before = seen.length;
      const beforeCalls = (await run(runId)).callsUsed;
      const unconfirmed = await service.resume(P1, runId, { confirmUncertainCallIds: [] }, TOKEN, CONTEXT("robust-resume-empty"));
      expect(unconfirmed.status).toBe(409);
      expect(errorCode(unconfirmed.body)).toBe("AUTO_CREATION_NEEDS_CONFIRMATION");
      expect(seen).toHaveLength(before);
      expect((await run(runId)).callsUsed).toBe(beforeCalls);
      expect(store.resumes.filter((item) => item.runId === runId)).toHaveLength(0);
    });

    it("starts the enabled Pro model when the historical allowlist only names Flash", async () => {
      const env: TitleWritingProviderEnv = {
        DEEPSEEK_API_KEY: "sk-deepseek-process-key-01",
        TITLE_WRITING_DEEPSEEK_MODELS: "deepseek-flash",
      };
      const featureKey = "sk-feature-v4-pro-key";
      const lock = { providerKey: "deepseek" as const, model: "deepseek-v4-pro", configVersion: "ver-pro", credentialRef: "cred-pro", apiKey: featureKey };
      const flash = setup({ env });
      const older = await flash.service.start(P1, { idea: "旧任务", providerKey: "deepseek", model: "deepseek-flash" }, TOKEN, CONTEXT("flash-only-old"));
      expect(older.status).toBe(201);
      await flash.settle();
      expect(flash.seen.every((item) => item.model === "deepseek-flash")).toBe(true);
      expect(flash.store.runs[0]?.input.model).toBe("deepseek-flash");
      const pro = setup({
        env,
        featureWritingLock: async () => lock,
        featureCredential: async (run) => run.model === "deepseek-v4-pro"
          ? { apiKey: featureKey, url: "https://api.deepseek.com/chat/completions", models: ["deepseek-v4-pro"] }
          : null,
      });
      const view = (await pro.service.options()).body as AutoCreationOptionsView;
      expect(view.code).toBe("AUTO_CREATION_READY");
      expect(view.providers.find((item) => item.providerKey === "deepseek")).toMatchObject({ ready: true, defaultModel: "deepseek-v4-pro" });
      const started = await pro.service.start(P1, { idea: "新任务", providerKey: "deepseek", model: "deepseek-v4-pro" }, TOKEN, CONTEXT("flash-allowlist-pro"));
      expect(started.status).toBe(201);
      await pro.settle();
      expect(pro.seen.length).toBeGreaterThan(0);
      expect(pro.seen.every((item) => item.model === "deepseek-v4-pro")).toBe(true);
      expect(pro.seen.some((item) => item.model === "deepseek-flash")).toBe(false);
      expect(pro.store.runs[0]?.input.model).toBe("deepseek-v4-pro");
      expect(flash.store.runs[0]?.input.model).toBe("deepseek-flash");
      const blocked = await setup({ env, featureWritingLock: async () => ({ ...lock, modelUnavailable: true }) }).service.start(P1, { idea: "不可用" }, TOKEN, CONTEXT("pro-unavailable"));
      expect(blocked.status).toBe(409);
      expect(errorCode(blocked.body)).toBe("AUTO_CREATION_MODEL_UNAVAILABLE");
    });

    it("sends the enabled writing model in the provider request and keeps an older run on its snapshot", async () => {
      const env: TitleWritingProviderEnv = { ...BOTH, DEEPSEEK_API_KEY: "sk-deepseek-process-key-01" };
      const featureKey = "sk-feature-v4-pro-key";
      const lock = { providerKey: "deepseek", model: "deepseek-v4-pro", configVersion: "ver-pro", credentialRef: "cred-pro", apiKey: featureKey };
      const { service, settle, seen, store } = setup({
        env,
        featureWritingLock: async () => lock,
        featureCredential: async (run) => run.model === "deepseek-v4-pro"
          ? { apiKey: featureKey, url: "https://api.deepseek.com/chat/completions", models: ["deepseek-v4-pro"] }
          : null,
      });
      const started = await service.start(P1, { idea: "末班车" }, TOKEN, CONTEXT("locked-model"));
      expect(started.status).toBe(201);
      const choices = ((await service.options()).body as AutoCreationOptionsView).providers;
      expect(choices.find((item) => item.providerKey === "deepseek")?.ready).toBe(true);
      expect(choices.filter((item) => item.providerKey !== "deepseek").every((item) => item.ready === false)).toBe(true);
      await settle();
      expect(seen[0]).toMatchObject({ model: "deepseek-v4-pro", authorization: `Bearer ${featureKey}` });
      expect(seen.some((item) => item.model === "deepseek-flash")).toBe(false);
      expect(store.runs[0]?.input.model).toBe("deepseek-v4-pro");
      const replay = setup({
        store, env, seen,
        featureWritingLock: async () => ({ ...lock, model: "deepseek-flash", apiKey: "sk-other-key-012345" }),
        featureCredential: async () => ({ apiKey: "sk-other-key-012345", url: "https://api.deepseek.com/chat/completions", models: ["deepseek-flash"] }),
      });
      const again = await replay.service.start(P1, { idea: "末班车" }, TOKEN, CONTEXT("locked-model"));
      expect(again.status).toBe(200);
      expect(store.runs[0]?.input.model).toBe("deepseek-v4-pro");
      const blocked = await setup({
        env,
        featureWritingLock: async () => ({ ...lock, modelUnavailable: true }),
      }).service.start(P1, { idea: "另一部" }, TOKEN, CONTEXT("unavailable-model"));
      expect(blocked.status).toBe(409);
      expect(errorCode(blocked.body)).toBe("AUTO_CREATION_MODEL_UNAVAILABLE");
    });

    it("does not send the process key when the enabled writing credential was not stored", async () => {
      const env: TitleWritingProviderEnv = { DEEPSEEK_API_KEY: "sk-deepseek-process-key-01" };
      const lock = { providerKey: "deepseek" as const, model: "deepseek-v4-pro", configVersion: "ver-pro", credentialRef: "cred-pro", apiKey: "sk-feature-v4-pro-key" };
      const missing = setup({
        env,
        featureWritingLock: async () => lock,
        featureWritingCommit: async () => { throw new Error("lock disk full"); },
        featureCredential: async () => null,
      });
      const failed = await missing.service.start(P1, { idea: "凭据没写上" }, TOKEN, CONTEXT("lock-failed"));
      expect(failed.status).toBe(503);
      await missing.settle();
      expect(missing.seen).toHaveLength(0);
      expect(missing.store.runs[0]?.state).toBe("needs_attention");
      const unbound = setup({
        env,
        featureWritingLock: async () => lock,
        featureCredential: async () => null,
      });
      const started = await unbound.service.start(P1, { idea: "锁丢了" }, TOKEN, CONTEXT("lock-missing"));
      expect(started.status).toBe(201);
      await unbound.settle();
      expect(unbound.seen).toHaveLength(0);
      expect(unbound.store.runs[0]?.state).toBe("needs_attention");
      expect(unbound.store.runs[0]?.errorCode).toBe("provider_unconfigured");
    });

    it("unconfirmed user revise stays a quote and leaves call count / model send unchanged", async () => {
      const { service, settle, run, seen } = setup();
      const started = await service.start(P1, { revisionRounds: 2, callBudget: 12 }, TOKEN, CONTEXT("robust-quote-only"));
      const runId = (started.body as { run: AutoCreationRunView }).run.runId;
      await settle();
      const done = await run(runId);
      expect(done.state).toBe("completed");
      const beforeCalls = done.callsUsed;
      const beforeSeen = seen.length;
      const quoted = await service.userRevise(P1, runId, { instruction: "改动机", confirm: false }, TOKEN, CONTEXT());
      expect(quoted.status).toBe(200);
      expect(quoted.body).toMatchObject({ quote: { callsNeeded: 2 } });
      expect(seen).toHaveLength(beforeSeen);
      expect((await run(runId)).callsUsed).toBe(beforeCalls);
      expect((await run(runId)).revisionRoundsUsed).toBe(0);
    });
  });
});
