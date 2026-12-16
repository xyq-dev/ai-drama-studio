import { describe, expect, it, vi } from "vitest";
import { oneWritingUnit, verifyRefundedWritingResume } from "../../test/writing-resume-membership";
import type { MemoryMembershipStore } from "../membership/membership-store";
import { PersistenceError } from "@ai-drama/database";
import {
  InMemoryTitleWritingStore,
  TitleWritingEngine,
  titleWritingProviderConfigs,
  type TitleWritingProviderEnv,
  type WritingTransport,
} from "@ai-drama/providers";
import { fixtureConcept, fixtureOutline, fixtureEpisode, fixtureChatTransport, type FixtureExchange, type FixtureStep } from "@ai-drama/providers/title-writing-fixtures";
import { loadApiEnv } from "../config/env";
import { TitleWritingService, type TitleWritingDependencies } from "./title-writing.service";

const WS = "11111111-1111-4111-8111-111111111111";
const P1 = "22222222-2222-4222-8222-222222222222";
const P2 = "33333333-3333-4333-8333-333333333333";
const MISSING = "44444444-4444-4444-8444-444444444444";
const TOKEN = "operator-token-0123456789";
const SECRET = "sk-ant-api03-live-secret-abcdefghijkl";
const CONFIGURED: TitleWritingProviderEnv = {
  ANTHROPIC_API_KEY: SECRET, TITLE_WRITING_ANTHROPIC_MODELS: "q-1,q-2",
  OPENAI_API_KEY: SECRET, TITLE_WRITING_OPENAI_MODELS: "d-1",
};
const CONTEXT = (key?: string) => ({ actorId: "server-owner", traceId: "t", ...(key ? { idempotencyKey: key } : {}) });

function setup(options: {
  creatorMembership?: MemoryMembershipStore;
  enabled?: boolean;
  allowProduction?: boolean;
  nodeEnv?: "development" | "test" | "production";
  env?: TitleWritingProviderEnv;
  storageReady?: boolean;
  override?: (step: FixtureStep, attempt: number) => { status: number; body: unknown } | "hang" | "throw" | undefined;
  operatorToken?: string | null;
  siteOperator?: boolean;
  defaultProvider?: "openai" | "anthropic" | "deepseek" | null;
  /** Episode plans by project; a project without one is a three-episode project with no target. */
  plans?: Record<string, { episodeCount: number; targetEpisodeSeconds: number }>;
  planReady?: boolean;
  featureWritingLock?: TitleWritingDependencies["featureWritingLock"];
  featureWritingCommit?: TitleWritingDependencies["featureWritingCommit"];
  onProductionExchange?: ConstructorParameters<typeof TitleWritingEngine>[0]["onProductionExchange"];
  featureCredential?: (run: { id: string; providerKey: string; model: string }) => Promise<{ apiKey: string; url: string; models: readonly string[] } | null>;
} = {}) {
  const store = new InMemoryTitleWritingStore();
  store.ready = options.storageReady ?? true;
  const plans = options.plans ?? {};
  store.addProject(WS, P1, plans[P1]?.episodeCount ?? 3);
  store.addProject(WS, P2, plans[P2]?.episodeCount ?? 3);
  const seen: FixtureExchange[] = [];
  const providers = titleWritingProviderConfigs(options.env ?? CONFIGURED);
  const transport: WritingTransport = fixtureChatTransport("夜班证词", { seen, ...(options.override ? { override: options.override } : {}) });
  const engine = new TitleWritingEngine({ workspaceId: WS, store, providers, transport, maxCallsPerDay: 30, timeoutMs: 20,
    onMembershipSignal: options.creatorMembership?.noteRun.bind(options.creatorMembership),
    ...(options.onProductionExchange ? { onProductionExchange: options.onProductionExchange } : {}),
    ...(options.featureCredential ? { featureCredential: options.featureCredential } : {}) });
  const pending: Array<Promise<void>> = [];
  const service = new TitleWritingService({
    workspaceId: WS,
    creatorMembership: options.creatorMembership,
    nodeEnv: options.nodeEnv ?? "test",
    enabled: options.enabled ?? true,
    allowProduction: options.allowProduction ?? false,
    operatorToken: options.operatorToken === undefined ? TOKEN : options.operatorToken,
    siteOperator: options.siteOperator ?? false,
    defaultProvider: options.defaultProvider ?? null,
    providers,
    store,
    engine,
    projects: {
      getProject: async (_workspaceId: string, projectId: string) => {
        if (projectId !== P1 && projectId !== P2) throw new PersistenceError("NOT_FOUND", "Project not found");
        return { id: projectId } as never;
      },
      getProjectEpisodePlan: async (_workspaceId: string, projectId: string) => {
        if (projectId !== P1 && projectId !== P2) throw new PersistenceError("NOT_FOUND", "Project not found");
        return plans[projectId] ?? { episodeCount: 3, targetEpisodeSeconds: null };
      },
      episodePlanReady: async () => options.planReady ?? true,
    },
    maxCallsPerDay: 30,
    maxActiveRuns: 1,
    schedule: (work) => { pending.push(work()); },
    ...(options.featureWritingLock ? { featureWritingLock: options.featureWritingLock } : {}),
    ...(options.featureWritingCommit ? { featureWritingCommit: options.featureWritingCommit } : {}),
  });
  const settle = async () => { while (pending.length > 0) await pending.shift(); };
  return { store, service, seen, settle };
}

function errorCode(body: unknown): string | undefined {
  return (body as { error?: { code?: string } }).error?.code;
}

describe("title writing options", () => {
  it("lists providers, models and missing variable names without any secret value", async () => {
    const { service } = setup({ env: { ...CONFIGURED, OPENAI_API_KEY: undefined } });
    const result = await service.options();
    const body = result.body as { code: string; providers: Array<{ providerKey: string; ready: boolean; models: string[]; missing: string[] }> };
    expect(body.code).toBe("TITLE_WRITING_READY");
    // Exactly the three active providers, in their fixed order; no retired provider is ever offered.
    expect(body.providers).toEqual([
      expect.objectContaining({ providerKey: "openai", label: "OpenAI", ready: false, models: ["d-1"], missing: ["OPENAI_API_KEY"] }),
      expect.objectContaining({ providerKey: "anthropic", label: "Claude", ready: true, models: ["q-1", "q-2"], missing: [] }),
      expect.objectContaining({ providerKey: "deepseek", label: "DeepSeek", ready: false, models: ["deepseek-flash", "deepseek-v4-pro"], missing: ["DEEPSEEK_API_KEY"] }),
    ]);
    expect(JSON.stringify(result.body)).not.toContain(SECRET);
    expect(JSON.stringify(result.body)).not.toContain(TOKEN);
  });

  it("reports what is missing instead of pretending to be ready", async () => {
    expect((await setup({ enabled: false }).service.options()).body).toMatchObject({ code: "TITLE_WRITING_DISABLED", enabled: false });
    expect((await setup({ nodeEnv: "production" }).service.options()).body).toMatchObject({ code: "TITLE_WRITING_DISABLED" });
    expect((await setup({ storageReady: false }).service.options()).body).toMatchObject({ code: "TITLE_WRITING_STORAGE_UNAVAILABLE" });
    expect((await setup({ env: {} }).service.options()).body).toMatchObject({ code: "TITLE_WRITING_PROVIDER_UNCONFIGURED", defaultProvider: null });
    const waiting = setup({
      env: {},
      featureWritingCommit: async () => undefined,
      featureWritingLock: async () => ({
        providerKey: "bailian", model: "qwen-plus", configVersion: "ver_bailian", apiKey: "synthetic-bailian-key-zzzz",
        providerAdapter: "bailian.ai-sdk.v1", credentialRef: "fc_bailian",
      }),
    });
    waiting.store.bailianReady = false;
    expect((await waiting.service.options()).body).toMatchObject({ code: "TITLE_WRITING_PROVIDER_UNCONFIGURED" });
    waiting.store.bailianReady = true;
    const ready = await waiting.service.options();
    expect(ready.body).toMatchObject({ code: "TITLE_WRITING_READY", defaultProvider: "bailian" });
    expect(JSON.stringify(ready.body)).not.toContain("synthetic-bailian-key-zzzz");
    expect(ready.body).toMatchObject({ providers: [{ providerKey: "bailian", ready: true, models: ["qwen-plus"], defaultModel: "qwen-plus" }] });
    const leftover = setup({
      env: {},
      defaultProvider: "anthropic",
      featureWritingCommit: async () => undefined,
      featureWritingLock: async () => ({
        providerKey: "bailian", model: "qwen-plus", configVersion: "ver_bailian", apiKey: "synthetic-bailian-key-zzzz",
        providerAdapter: "bailian.ai-sdk.v1", credentialRef: "fc_bailian",
      }),
    });
    leftover.store.bailianReady = true;
    const withDefault = await leftover.service.options();
    expect(withDefault.body).toMatchObject({ code: "TITLE_WRITING_READY", defaultProvider: "bailian" });
    expect(JSON.stringify(withDefault.body)).not.toContain("synthetic-bailian-key-zzzz");
  });

  it("treats an enabled DeepSeek binding as ready when no process provider is", async () => {
    const featureKey = "synthetic-deepseek-feature-key-zzzz";
    const lock = async () => ({
      providerKey: "deepseek" as const,
      model: "deepseek-v4-pro",
      configVersion: "ver_deepseek",
      credentialRef: "fc_deepseek",
      apiKey: featureKey,
      providerAdapter: "deepseek.ai-sdk.v1" as const,
    });
    const only = setup({ env: {}, featureWritingLock: lock });
    const body = (await only.service.options()).body as {
      code: string;
      defaultProvider: string | null;
      providers: Array<{ providerKey: string; ready: boolean; defaultModel: string | null; missing: string[] }>;
    };
    expect(body.code).toBe("TITLE_WRITING_READY");
    expect(body.defaultProvider).toBe("deepseek");
    expect(body.providers).toEqual([
      expect.objectContaining({ providerKey: "openai", ready: false }),
      expect.objectContaining({ providerKey: "anthropic", ready: false }),
      expect.objectContaining({ providerKey: "deepseek", ready: true, defaultModel: "deepseek-v4-pro", missing: [] }),
    ]);
    expect(body.providers.find((item) => item.providerKey === body.defaultProvider)?.ready).toBe(true);
    expect(JSON.stringify(body)).not.toContain(featureKey);

    for (const defaultProvider of ["anthropic", "openai"] as const) {
      const leftover = setup({ env: {}, defaultProvider, featureWritingLock: lock });
      const next = (await leftover.service.options()).body as typeof body;
      expect(next.code).toBe("TITLE_WRITING_READY");
      expect(next.defaultProvider).toBe("deepseek");
      expect(next.providers.find((item) => item.providerKey === "deepseek")).toMatchObject({ ready: true, defaultModel: "deepseek-v4-pro" });
      expect(next.providers.find((item) => item.providerKey === defaultProvider)?.ready).toBe(false);
      expect(next.providers.find((item) => item.providerKey === next.defaultProvider)?.ready).toBe(true);
      expect(JSON.stringify(next)).not.toContain(featureKey);
    }

    const stored = setup({ env: {}, featureWritingLock: lock });
    stored.store.deepseekReady = false;
    expect((await stored.service.options()).body).toMatchObject({ code: "TITLE_WRITING_PROVIDER_UNCONFIGURED" });
  });

  it("allows title writing in production only when explicitly authorized", async () => {
    expect((await setup({ nodeEnv: "production", allowProduction: false }).service.options()).body)
      .toMatchObject({ code: "TITLE_WRITING_DISABLED", enabled: false });
    expect((await setup({ nodeEnv: "production", allowProduction: true }).service.options()).body)
      .toMatchObject({ code: "TITLE_WRITING_READY", enabled: true });
  });
});

describe("who may start a paid run", () => {
  it("with the site login on, the administrator's session authorizes the start; no token is asked for or needed", async () => {
    const { service, settle } = setup({ siteOperator: true, operatorToken: null });
    expect((await service.options()).body).toMatchObject({ code: "TITLE_WRITING_READY", operatorTokenRequired: false });
    const refused = await service.start(P1, { title: "夜班证词" }, { session: false, token: undefined }, CONTEXT("k0"));
    expect([refused.status, errorCode(refused.body)]).toEqual([403, "TITLE_WRITING_FORBIDDEN"]);
    const started = await service.start(P1, { title: "夜班证词" }, { session: true, token: undefined }, CONTEXT("k1"));
    expect(started.status).toBe(201);
    await settle();
  });

  it("without the site login a session claim is worth nothing and the token is still required", async () => {
    const { service, store } = setup();
    expect((await service.options()).body).toMatchObject({ operatorTokenRequired: true });
    const refused = await service.start(P1, { title: "夜班证词" }, { session: true, token: undefined }, CONTEXT("k1"));
    expect([refused.status, errorCode(refused.body)]).toEqual([403, "TITLE_WRITING_FORBIDDEN"]);
    expect(store.runs).toHaveLength(0);
    expect((await setup({ operatorToken: null }).service.options()).body).toMatchObject({ code: "TITLE_WRITING_FORBIDDEN" });
  });
});

describe("starting a run", () => {
  it("recovers only this account's exact start receipt with zero quota and no new writes or dispatch", async () => {
    const member = await oneWritingUnit(WS);
    const key = "lost-receipt";
    const { actorId } = member.actor(key);
    const { service, store, seen, settle } = setup({ creatorMembership: member.membership });
    const start = await service.start(P1, { title: "末班车" }, TOKEN, member.actor(key));
    expect(start.status).toBe(201);
    await settle();
    const sent = seen.length;
    expect(sent).toBeGreaterThan(0);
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
    expect((await service.startReceipt(P2, actorId, key)).body).toEqual({ receipt: null });
    expect(await member.membership.ledger(WS, member.accountId)).toEqual(ledger);
    expect(create).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(store.runs).toHaveLength(1);
    expect(seen).toHaveLength(sent);
  });

  it.each(["duplicate", "different input", "another project"])("keeps only the winning task's writing unit after a racing %s", async (kind) => {
    const member = await oneWritingUnit(WS);
    const context = member.actor("same-submission");
    const input = { title: "夜班证词" };
    const { store, service, settle, seen } = setup({ creatorMembership: member.membership });
    if (kind === "another project") {
      await member.membership.adjust(WS, { accountId: member.accountId, feature: "writing", delta: 1, reason: "第二部作品", actorId: "admin" });
    }
    const create = store.createRun.bind(store);
    vi.spyOn(store, "createRun").mockImplementationOnce(async (...args) => {
      const winner = await service.start(P1, input, TOKEN, context);
      expect(winner.status).toBe(201);
      return create(...args);
    });
    const loser = await service.start(kind === "another project" ? P2 : P1, kind === "different input" ? { title: "新故事" } : input, TOKEN, context);
    if (kind === "duplicate") expect(loser.status).toBe(200);
    else expect(loser).toMatchObject({ status: 409, body: { error: { code: "IDEMPOTENCY_KEY_REUSED" } } });
    expect(store.runs).toHaveLength(1);
    expect((await member.membership.balances(WS, member.accountId)).writing).toBe(kind === "another project" ? 1 : 0);
    await settle();
    expect(seen).toHaveLength(5);
  });

  it("starts from the title alone and the run completes on the server", async () => {
    const { service, settle, seen, store } = setup();
    const result = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k1"));
    expect(result.status).toBe(201);
    await settle();
    const latest = await service.latest(P1);
    const run = (latest.body as { run: { state: string; storySave: string; providerKey: string; model: string } }).run;
    // No default configured: the first ready provider in the preference order (Claude) and its first allowlisted model.
    expect(run).toMatchObject({ state: "completed", storySave: "saved", providerKey: "anthropic", model: "q-1" });
    expect(seen).toHaveLength(5);
    expect(store.projects.get(P1)!.stories[0]?.reviewStatus).toBe("DRAFT");
    const text = JSON.stringify(latest.body);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("k1");
    expect(text).not.toContain("executor");
  });

  it("starts in production only when explicitly authorized", async () => {
    const blocked = setup({ nodeEnv: "production", allowProduction: false });
    expect((await blocked.service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k"))).status).toBe(404);
    await blocked.settle();
    expect(blocked.seen).toHaveLength(0);

    const authorized = setup({ nodeEnv: "production", allowProduction: true });
    expect((await authorized.service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k-prod"))).status).toBe(201);
    await authorized.settle();
    expect(authorized.seen).toHaveLength(5);
  });

  it.each([
    ["switch off", { enabled: false }, TOKEN, 404, "TITLE_WRITING_DISABLED"],
    ["production", { nodeEnv: "production" as const }, TOKEN, 404, "TITLE_WRITING_DISABLED"],
    ["wrong token", {}, "wrong-token-000000000", 403, "TITLE_WRITING_FORBIDDEN"],
    ["no token configured", { operatorToken: null }, TOKEN, 403, "TITLE_WRITING_FORBIDDEN"],
    ["storage missing", { storageReady: false }, TOKEN, 503, "TITLE_WRITING_STORAGE_UNAVAILABLE"],
    ["no provider configured", { env: {} }, TOKEN, 503, "TITLE_WRITING_PROVIDER_UNCONFIGURED"],
  ])("refuses before any reservation or send: %s", async (_label, options, token, status, code) => {
    const { service, seen, store, settle } = setup(options);
    const result = await service.start(P1, { title: "夜班证词" }, token, CONTEXT("k"));
    await settle();
    expect(result.status).toBe(status);
    expect(errorCode(result.body)).toBe(code);
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("names the missing variables of the chosen provider and never falls back to another one", async () => {
    const { service, seen, store } = setup({ env: { ANTHROPIC_API_KEY: SECRET, TITLE_WRITING_ANTHROPIC_MODELS: "q-1,q-2" } });
    const result = await service.start(P1, { title: "夜班证词", providerKey: "openai" }, TOKEN, CONTEXT("k"));
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ error: { code: "TITLE_WRITING_PROVIDER_UNCONFIGURED", details: { providerKey: "openai",
      missing: ["OPENAI_API_KEY", "TITLE_WRITING_OPENAI_MODELS"] } } });
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("accepts only allowlisted models and needs an idempotency key and a valid title", async () => {
    const { service, store } = setup();
    expect((await service.start(P1, { title: "x", model: "gpt-unknown" }, TOKEN, CONTEXT("k"))).body)
      .toMatchObject({ error: { code: "TITLE_WRITING_MODEL_UNAVAILABLE" } });
    expect((await service.start(P1, { title: "x" }, TOKEN, CONTEXT())).status).toBe(400);
    expect((await service.start(P1, { title: "   " }, TOKEN, CONTEXT("k"))).status).toBe(400);
    expect((await service.start(P1, { title: "x", premise: "not accepted here" }, TOKEN, CONTEXT("k"))).status).toBe(400);
    expect((await service.start(P1, { title: "x", settings: { episodeCount: 5 } }, TOKEN, CONTEXT("k"))).status).toBe(400);
    expect(store.runs).toHaveLength(0);
  });

  it("sends the enabled writing credential when the process provider has no key, and a replay keeps that provider", async () => {
    const featureKey = "synthetic-feature-openai-key-zzz";
    const creds = new Map<string, { apiKey: string; url: string; models: readonly string[] }>();
    const { service, settle, seen } = setup({
      env: { ANTHROPIC_API_KEY: SECRET, TITLE_WRITING_ANTHROPIC_MODELS: "q-1" },
      featureWritingLock: async () => ({ providerKey: "openai", model: "gpt-6-astra", configVersion: "ver_feature", credentialRef: "fc_test", apiKey: featureKey }),
      featureWritingCommit: async (input) => { creds.set(input.runId, { apiKey: featureKey, url: "https://api.openai.com/v1/responses", models: [input.model] }); },
      featureCredential: async (run) => creds.get(run.id) ?? null,
    });
    const started = await service.start(P1, { title: "夜班证词", providerKey: "anthropic", model: "q-1" }, TOKEN, CONTEXT("feature-key"));
    expect(started.status).toBe(201);
    await settle();
    expect(seen[0]).toMatchObject({ url: "https://api.openai.com/v1/responses", authorization: `Bearer ${featureKey}` });
    expect(seen.some((item) => item.body.model === "q-1")).toBe(false);
    const replay = await service.start(P1, { title: "夜班证词", providerKey: "anthropic", model: "q-1" }, TOKEN, CONTEXT("feature-key"));
    expect(replay.status).toBe(200);
  });

  it.each(["qwen-plus", "qwen4-max", "qwen3.6-flash"])("replays a Bailian %s start with the frozen adapter", async (model) => {
    const { service, store } = setup({
      env: {},
      featureWritingCommit: async () => undefined,
      featureWritingLock: async () => ({
        providerKey: "bailian", model, configVersion: "ver_bailian", credentialRef: "fc_bailian",
        apiKey: "synthetic-bailian-key-zzzz", providerAdapter: "bailian.ai-sdk.v1",
      }),
    });
    store.bailianReady = true;
    const staleModel = model === "qwen-plus" ? "qwen4-max" : "qwen-plus";
    expect((await service.start(P1, { title: "夜班证词", providerKey: "bailian", model: staleModel }, TOKEN, CONTEXT("stale"))).status).toBe(409);
    expect(store.runs).toHaveLength(0);
    const started = await service.start(P1, { title: "夜班证词", providerKey: "bailian", model }, TOKEN, CONTEXT("bailian-replay"));
    expect(started.status).toBe(201);
    expect(store.runs[0]?.input).toMatchObject({ providerKey: "bailian", model, providerAdapter: "bailian.ai-sdk.v1" });
    const replay = await service.start(P1, { title: "夜班证词", providerKey: "anthropic" }, TOKEN, CONTEXT("bailian-replay"));
    expect(replay.status).toBe(200);
    expect(store.runs).toHaveLength(1);
    expect(JSON.stringify(store.runs)).not.toContain("synthetic-bailian-key-zzzz");
  });

  it("refuses a historical subscription key even when another writing provider is ready", async () => {
    const apiKey = "sk-sp-previous-subscription";
    const { service, store, seen } = setup({
      defaultProvider: "openai",
      featureWritingCommit: async () => undefined,
      featureWritingLock: async () => ({
        providerKey: "bailian", model: "qwen-plus", configVersion: "v1", apiKey, credentialRef: "fc_bailian", providerAdapter: "bailian.ai-sdk.v1",
      }),
    });
    store.bailianReady = true;
    const result = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("subscription"));
    expect(result.status).toBe(503);
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
    expect(JSON.stringify(result.body)).not.toContain(apiKey);
  });

  it("uses the enabled writing configuration and ignores a client provider", async () => {
    const lock = async () => ({ providerKey: "openai" as const, model: "d-1", configVersion: "ver_locked" });
    const { service, settle, seen } = setup({ featureWritingLock: lock });
    const result = await service.start(P1, { title: "夜班证词", providerKey: "anthropic", model: "q-1" }, TOKEN, CONTEXT("locked"));
    expect(result.status).toBe(201);
    await settle();
    expect(seen.every((item) => item.url === "https://api.openai.com/v1/responses" && item.body.model === "d-1")).toBe(true);
    expect(seen.some((item) => item.body.model === "q-1")).toBe(false);
  });

  it("uses a chosen provider and model from the allowlist", async () => {
    const { service, settle, seen } = setup();
    const result = await service.start(P1, { title: "夜班证词", providerKey: "openai", model: "d-1" }, TOKEN, CONTEXT("k"));
    expect(result.status).toBe(201);
    await settle();
    expect(new Set(seen.map((item) => item.url))).toEqual(new Set(["https://api.openai.com/v1/responses"]));
    expect(seen.every((item) => item.body.model === "d-1")).toBe(true);
  });

  it("repeated clicks and replays start one run; a different input with the same key is refused", async () => {
    const { service, settle, seen, store } = setup();
    const results = await Promise.all([1, 2, 3].map(() => service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("same"))));
    expect(results.map((item) => item.status).sort()).toEqual([200, 200, 201]);
    await settle();
    const replay = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("same"));
    expect(replay.status).toBe(200);
    await settle();
    expect(store.runs).toHaveLength(1);
    expect(seen).toHaveLength(5);
    const conflict = await service.start(P1, { title: "另一个剧名" }, TOKEN, CONTEXT("same"));
    expect(conflict).toMatchObject({ status: 409, body: { error: { code: "IDEMPOTENCY_KEY_REUSED" } } });
  });

  it("a second start with a new key while one runs returns the active run instead of a new one", async () => {
    const { service, store } = setup();
    const first = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("a"));
    const second = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("b"));
    expect(second).toMatchObject({ status: 409, body: { error: { code: "TITLE_WRITING_RUN_ACTIVE",
      details: { runId: (first.body as { run: { runId: string } }).run.runId } } } });
    expect(store.runs).toHaveLength(1);
  });

  it("a key used for one project cannot read or start another project's run", async () => {
    const { service, settle } = setup();
    const first = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("shared"));
    await settle();
    const runId = (first.body as { run: { runId: string } }).run.runId;
    expect((await service.start(P2, { title: "夜班证词" }, TOKEN, CONTEXT("shared"))).status).toBe(409);
    expect((await service.get(P2, runId)).status).toBe(404);
  });

  it("checks that the project exists in this workspace", async () => {
    const { service } = setup();
    await expect(service.start(MISSING, { title: "x" }, TOKEN, CONTEXT("k"))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.latest(MISSING)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("after a start", () => {
  it("rechecks a refunded writing unit before resuming an unsent run and charges the replay only once", async () => {
    const member = await oneWritingUnit(WS);
    const { store, service, settle, seen } = setup({ creatorMembership: member.membership, plans: { [P1]: { episodeCount: 1, targetEpisodeSeconds: 60 } } });
    const reserve = store.reserveCall.bind(store);
    vi.spyOn(store, "reserveCall").mockImplementationOnce((call, limits, nowIso, lease) =>
      reserve(call, { ...limits, maxCallsPerDay: 0 }, nowIso, lease));

    const started = await service.start(P1, { title: "夜班证词" }, TOKEN, member.actor("new"));
    expect(started.status).toBe(201);
    const runId = (started.body as { run: { runId: string } }).run.runId;
    await settle();
    expect(store.runs.find((run) => run.id === runId)?.errorCode).toBe("TITLE_WRITING_DAILY_CAP");
    await verifyRefundedWritingResume(member, {
      runId, seen, settle, resume: () => service.resume(P1, runId, {}, TOKEN, member.actor("retry")),
    });
    expect(store.runs.find((run) => run.id === runId)?.state).toBe("completed");
    expect(seen.map((item) => item.step)).toEqual(["concept", "outline", "episode:1"]);
  });

  it("an uncertain call needs the operator token and an explicit confirmation to resend", async () => {
    const { service, settle, seen } = setup({ override: (step, attempt) => step === "concept" && attempt === 1 ? { status: 502, body: {} } : undefined });
    const started = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k"));
    await settle();
    const runId = (started.body as { run: { runId: string } }).run.runId;
    const shown = (await service.get(P1, runId)).body as { run: { state: string; calls: Array<{ callId: string; state: string }> } };
    expect(shown.run.state).toBe("needs_attention");
    const uncertainIds = shown.run.calls.filter((call) => call.state === "unknown").map((call) => call.callId);
    const confirm = { confirmUncertainCallIds: uncertainIds };
    expect((await service.resume(P1, runId, confirm, undefined, CONTEXT("r1"))).status).toBe(403);
    expect((await service.resume(P1, runId, confirm, "wrong-token-000000000", CONTEXT("r1"))).body)
      .toMatchObject({ error: { code: "TITLE_WRITING_FORBIDDEN" } });
    expect((await service.resume(P1, runId, confirm, TOKEN, CONTEXT())).body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect((await service.resume(P1, runId, { confirmUncertain: true }, TOKEN, CONTEXT("r0"))).status).toBe(400);
    expect((await service.resume(P1, runId, {}, TOKEN, CONTEXT("r0"))).body).toMatchObject({ error: { code: "TITLE_WRITING_NEEDS_CONFIRMATION" } });
    expect(seen).toHaveLength(1);
    expect((await service.resume(P1, runId, confirm, TOKEN, CONTEXT("r1"))).status).toBe(200);
    await settle();
    expect(((await service.get(P1, runId)).body as { run: { state: string } }).run.state).toBe("completed");
    expect(seen.map((item) => item.step)).toEqual(["concept", "concept", "outline", "episode:1", "episode:2", "episode:3"]);
    // The receipt was lost: replaying the same action returns the run as it is now and sends nothing.
    const replay = await service.resume(P1, runId, confirm, TOKEN, CONTEXT("r1"));
    await settle();
    expect(replay.status).toBe(200);
    expect((replay.body as { run: { state: string } }).run.state).toBe("completed");
    expect(seen).toHaveLength(6);
  });

  it("a confirmation for an older uncertain attempt is refused in the store, even when replayed under a new key", async () => {
    const { service, settle, seen } = setup({ override: (step, attempt) => step === "concept" && attempt <= 2 ? { status: 502, body: {} } : undefined });
    const started = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k"));
    await settle();
    const runId = (started.body as { run: { runId: string } }).run.runId;
    const read = async () => ((await service.get(P1, runId)).body as { run: { calls: Array<{ callId: string; state: string; attemptNo: number }> } })
      .run.calls.filter((call) => call.state === "unknown");
    const old = { confirmUncertainCallIds: (await read()).map((call) => call.callId) };
    expect((await service.resume(P1, runId, old, TOKEN, CONTEXT("r1"))).status).toBe(200);
    await settle();
    expect(seen).toHaveLength(2);
    // Attempt 2 is uncertain as well. The old confirmation, sent again under the old or a new key, does not resend it.
    expect((await service.resume(P1, runId, old, TOKEN, CONTEXT("r1"))).status).toBe(200);
    expect((await service.resume(P1, runId, old, TOKEN, CONTEXT("r2"))).body).toMatchObject({ error: { code: "TITLE_WRITING_CONFIRMATION_STALE" } });
    expect((await service.resume(P1, runId, { confirmUncertainCallIds: [] }, TOKEN, CONTEXT("r1"))).body)
      .toMatchObject({ error: { code: "IDEMPOTENCY_KEY_REUSED" } });
    await settle();
    expect(seen).toHaveLength(2);
    const fresh = { confirmUncertainCallIds: (await read()).filter((call) => call.attemptNo === 2).map((call) => call.callId) };
    expect((await service.resume(P1, runId, fresh, TOKEN, CONTEXT("r3"))).status).toBe(200);
    await settle();
    expect(seen.map((item) => item.step)).toEqual(["concept", "concept", "concept", "outline", "episode:1", "episode:2", "episode:3"]);
  });

  it("cancel is recorded on the run and later steps never start", async () => {
    const { service, store, seen } = setup();
    const pendingWork: Array<() => Promise<void>> = [];
    // Hold the background work so the cancel lands before the first step.
    (service as unknown as { deps: { schedule: (work: () => Promise<void>) => void } }).deps.schedule = (work) => { pendingWork.push(work); };
    const started = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k"));
    const runId = (started.body as { run: { runId: string } }).run.runId;
    const canceled = await service.cancel(P1, runId);
    expect((canceled.body as { run: { cancelRequested: boolean } }).run.cancelRequested).toBe(true);
    for (const work of pendingWork) await work();
    expect(seen).toHaveLength(0);
    expect(store.runs[0]?.state).toBe("canceled");
  });

  it("scripts are written only after a person approved the story", async () => {
    const { service, settle, store } = setup();
    const started = await service.start(P1, { title: "夜班证词" }, TOKEN, CONTEXT("k"));
    await settle();
    const runId = (started.body as { run: { runId: string } }).run.runId;
    expect((await service.placeScripts(P1, runId, {}, CONTEXT())).body).toMatchObject({ error: { code: "TITLE_WRITING_STORY_NOT_APPROVED" } });
    store.approveCurrentStory(P1);
    const placed = await service.placeScripts(P1, runId, {}, CONTEXT());
    expect((placed.body as { run: { steps: Array<{ scriptSave: string | null }> } }).run.steps.map((step) => step.scriptSave))
      .toEqual([null, null, "saved", "saved", "saved"]);
  });

  it("maintenance continues runs only while the feature is on", async () => {
    const off = setup({ enabled: false });
    off.store.addProject(WS, "55555555-5555-4555-8555-555555555555");
    await off.service.maintain();
    expect(off.seen).toHaveLength(0);
  });
});

describe("environment", () => {
  const base = {
    DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", S3_ENDPOINT: "http://x", S3_REGION: "r", S3_BUCKET: "b",
    S3_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "s", APP_WORKSPACE_ID: WS,
  };

  it("is off by default with conservative caps", () => {
    const env = loadApiEnv(base);
    expect(env).toMatchObject({ TITLE_WRITING_ENABLED: false, TITLE_WRITING_ALLOW_PRODUCTION: false, TITLE_WRITING_MAX_CALLS_PER_DAY: 30, TITLE_WRITING_MAX_ACTIVE_RUNS: 1 });
  });

  it("parses the production authorization switch strictly, never defaulting to allow", () => {
    expect(loadApiEnv({ ...base, TITLE_WRITING_ALLOW_PRODUCTION: "true" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(true);
    expect(loadApiEnv({ ...base, TITLE_WRITING_ALLOW_PRODUCTION: "false" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(false);
    expect(() => loadApiEnv({ ...base, TITLE_WRITING_ALLOW_PRODUCTION: "yes" })).toThrow(/Invalid environment/);
  });

  it("reads provider keys and model allowlists only from the process environment", () => {
    const fromFile = loadApiEnv(base, { OPENAI_API_KEY: SECRET, DEEPSEEK_API_KEY: SECRET, TITLE_WRITING_OPENAI_MODELS: "o-1" });
    expect(fromFile.OPENAI_API_KEY).toBeUndefined();
    expect((fromFile as unknown as Record<string, unknown>).DEEPSEEK_API_KEY).toBeUndefined();
    expect(fromFile.TITLE_WRITING_OPENAI_MODELS).toBeUndefined();
    const fromProcess = loadApiEnv({ ...base, OPENAI_API_KEY: SECRET, TITLE_WRITING_OPENAI_MODELS: "o-1", TITLE_WRITING_ENABLED: "true" });
    expect(fromProcess).toMatchObject({ OPENAI_API_KEY: SECRET, TITLE_WRITING_OPENAI_MODELS: "o-1", TITLE_WRITING_ENABLED: true });
  });
});

describe("FF API writing binding", () => {
  const title = "夜班证词";
  const model = "Synthetic/FF:1";
  const apiKey = "synthetic-ff-credential";
  const url = "https://api.playhubs.cn/v1/chat/completions";
  const lock = { providerKey: "ff-api", model, apiKey, configVersion: "ver-1", credentialRef: "ref-1",
    providerAdapter: "ff-api.chat-completions.v1" } as const;
  const request = { title, providerKey: lock.providerKey, model };

  it("uses a frozen credential and catalog ID for a single episode and its replay", async () => {
    const remembered = vi.fn();
    let active = true;
    const { store, service, seen, settle } = setup({
      plans: { [P1]: { episodeCount: 1, targetEpisodeSeconds: 60 } },
      defaultProvider: "anthropic",
      featureWritingLock: async () => active ? lock : null,
      featureWritingCommit: async record => { remembered(record); active = false; },
      featureCredential: async run => {
        if (remembered.mock.calls[0]?.[0]?.runId !== run.id) return null;
        return { apiKey, url, models: [model] };
      },
      override: step => {
        const result = step === "concept" ? fixtureConcept(title) : step === "outline" ? fixtureOutline(1) : fixtureEpisode(1);
        return { status: 200, body: { object: "chat.completion", model, choices: [{ message: { role: "assistant", content: JSON.stringify(result) } }] } };
      },
    });
    store.ffApiReady = true;
    const options = await service.options(true);
    expect(options.body).toMatchObject({
      defaultProvider: "ff-api", code: "TITLE_WRITING_READY",
      providers: [{ providerKey: "ff-api", ready: true, defaultModel: model, models: [model] }],
    });
    expect(seen).toHaveLength(0);
    const started = await service.start(P1, request, TOKEN, CONTEXT("ff-freeze"));
    expect(started.status).toBe(201);
    await settle();
    expect(remembered).toHaveBeenCalledTimes(1);
    expect(remembered.mock.calls[0]?.[0]).toMatchObject({ providerKey: "ff-api", model, credentialRef: lock.credentialRef });
    const saved = (await store.latestRun(WS, P1))!;
    expect(saved.run).toMatchObject({ state: "completed", storySave: "saved",
      input: { providerKey: lock.providerKey, providerAdapter: lock.providerAdapter, model } });
    expect(saved.steps.map(x => x.stepKey)).toEqual(["concept", "outline", "episode:1"]);
    expect(seen.map(x => [x.url, x.body.model, x.authorization])).toEqual(Array(3).fill([url, model, `Bearer ${apiKey}`]));
    expect(saved.calls.every(call => call.providerKey === "ff-api" && call.responseModel === model)).toBe(true);
    expect(JSON.stringify({ saved, options, started })).not.toContain(apiKey);
    expect((await service.placeScripts(P1, saved.run.id, {}, CONTEXT())).body)
      .toMatchObject({ error: { code: "TITLE_WRITING_STORY_NOT_APPROVED" } });
    store.approveCurrentStory(P1);
    expect((await service.placeScripts(P1, saved.run.id, {}, CONTEXT())).status).toBe(200);
    const episodes = store.projects.get(P1)!.episodes;
    expect(episodes.size).toBe(1);
    expect(episodes.get(1)?.scripts[0]?.text).toContain(fixtureEpisode(1).screenplay);
    expect((await service.start(P1, request, TOKEN, CONTEXT("ff-freeze"))).status).toBe(200);
    await settle();
    expect(seen).toHaveLength(3);
  });

  it("blocks a delisted model from new runs even when another provider is configured", async () => {
    const { service, store, seen } = setup({ featureWritingLock: async () => ({ ...lock, modelUnavailable: true }) });
    store.ffApiReady = true;
    expect((await service.options()).body).toMatchObject({ defaultProvider: "ff-api", code: "TITLE_WRITING_MODEL_UNAVAILABLE",
      providers: [{ providerKey: "ff-api", ready: false, defaultModel: model }] });
    const refused = await service.start(P1, { title }, TOKEN, CONTEXT("ff-delisted"));
    expect(refused.body).toMatchObject({ error: { code: "TITLE_WRITING_MODEL_UNAVAILABLE" } });
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it("records a timeout as unknown in both the call and the admin usage callback without retry", async () => {
    const events = vi.fn(async () => undefined);
    const { service, store, seen, settle } = setup({
      featureWritingLock: async () => lock, featureCredential: async () => ({ apiKey, url, models: [model] }),
      override: () => "hang", onProductionExchange: events,
    });
    store.ffApiReady = true;
    expect((await service.start(P1, request, TOKEN, CONTEXT("ff-timeout"))).status).toBe(201);
    await settle();
    expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerKey: "ff-api", result: "unknown" }));
    expect((await store.latestRun(WS, P1))?.calls[0]).toMatchObject({ state: "unknown", errorCode: "timeout" });
    expect(seen).toHaveLength(1);
  });

  it("refuses an unready store or a stale editor without creating a run or replacing the chosen model", async () => {
    let active = true;
    const { service, store, seen } = setup({ featureWritingLock: async () => active ? lock : null });
    expect((await service.options()).body).toMatchObject({ code: "TITLE_WRITING_PROVIDER_STORAGE_UNAVAILABLE", providers: [{providerKey:"ff-api",ready:false}] });
    expect((await service.start(P1, request, TOKEN, CONTEXT("ff-unready"))).status).toBe(503);
    store.ffApiReady = true;
    expect((await service.start(P1, { ...request, model: "other" }, TOKEN, CONTEXT("ff-changed"))).status).toBe(409);
    expect((await service.start(P1, { title, providerKey: "openai" }, TOKEN, CONTEXT("direct-changed"))).status).toBe(409);
    active = false;
    expect((await service.start(P1, request, TOKEN, CONTEXT("ff-not-active"))).status).toBe(409);
    expect(store.runs).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it.each([null, { apiKey, url: "https://example.invalid", models: [model] }, { apiKey, url, models: ["other"] }])(
    "never falls back to process credentials for an invalid task lock", async invalid => {
      const { service, store, seen, settle } = setup({ featureWritingLock: async () => lock, featureCredential: async () => invalid });
      store.ffApiReady = true;
      expect((await service.start(P1, request, TOKEN, CONTEXT("ff-no-task-key"))).status).toBe(201);
      await settle();
      const bundle = await store.latestRun(WS, P1);
      expect(bundle?.run.state).toBe("needs_attention");
      expect(bundle?.calls).toHaveLength(0);
      expect(seen).toHaveLength(0);
    },
  );
});
