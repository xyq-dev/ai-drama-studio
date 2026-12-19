import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureConfigVault } from "./feature-config-vault";
import { FeatureUsageStore } from "./feature-usage-store";
import { FeatureConfigService } from "./feature-config.service";
import { featureWritingProbe } from "./feature-writing-probe";
import { FF_API_CATALOG_TTL_MS, FF_API_WRITING_ADAPTER, type FeatureConfigView } from "@ai-drama/contracts";
import { createFetchTransport, InMemoryTitleWritingStore, TitleWritingEngine, titleWritingProviderConfigs } from "@ai-drama/providers";
import { fixtureConcept, fixtureEpisode, fixtureOutline, fixtureStepOf } from "@ai-drama/providers/title-writing-fixtures";
import { TitleWritingService } from "../studio/title-writing.service";
import { writingFeatureBinding } from "../studio/feature-writing-binding";

const KEY = "synthetic-only-gateway-key-111";
const NEXT = "synthetic-only-gateway-key-222";
const model = "team/Example-text-v2:fast";
const vendor = "ff-api" as const;
const dirs: string[] = [];
const list = (ids = [model, model]) => Response.json({ object: "list", data: ids.map((id) => ({ id })) });
const reply = (id = model, content = '{"title":"雨夜重逢"}') => Response.json({
  object: "chat.completion", id: "request-mock", model: id, choices: [{ index: 0, message: { role: "assistant", content } }],
});
const slot = (view: FeatureConfigView) => view.features.find((x) => x.feature === "writing")!.slots.find((s) => s.vendor === vendor)!;
const wait = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};
async function setup(ready = true) {
  const dir = await mkdtemp(join(tmpdir(), "ff-models-"));
  dirs.push(dir);
  await chmod(dir, 0o700);
  const path = join(dir, "feature-config.enc");
  const masterKey = randomBytes(32);
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith("/models") ? list() : reply());
  const openVault = () => FeatureConfigVault.open({ path, masterKey });
  const reopen = async () => FeatureConfigService.open({
    vault: await openVault(), usage: new FeatureUsageStore(join(dir, "usage.json")),
    directoryFetch: fetchImpl, probe: featureWritingProbe(fetchImpl),
    policy: { ffApiWritingStorageReady: async () => ready },
  });
  const service = await reopen();
  const api = service.ffApi;
  const save = (apiKey = KEY, expectedRevision = 0) => api.save({ apiKey, expectedRevision, secretAction: "replace" });
  const sync = async () => api.sync((await api.view()).revision);
  const draft = async (id = model) => service.saveDraft("writing", {
    vendor, expectedRevision: (await service.view()).revision, model: id, secretAction: "bind_vendor",
  });
  const test = (view: FeatureConfigView) => service.testDraft("writing", { vendor, expectedRevision: view.revision, confirmCost: true });
  const enable = (view: FeatureConfigView, token = slot(view).testToken!) =>
    service.enable("writing", { vendor, expectedRevision: view.revision, testToken: token });
  return { service, api, path, save, sync, draft, test, enable, fetchImpl, reopen, openVault };
}
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("FF API pricing", () => {
  const image = {
    id: "test/portrait", api_type: "image", endpoint: "/v1/images/generations",
    billing_unit: "image", size: "1024x1536", quality: "max", output_format: "png",
  };
  const pricing = { unit: "image", currency: "CNY", unit_price: "1.5", version: 4 };
  const tokenPricing = {
    unit: "million_tokens", currency: "CNY", version: 3, time_policy: "beijing_half_v1", time_band: "off_peak",
    rates: { input: "0.0005", output: "5.0005", cache_read: "0", cache_write: "0.063" },
  };
  const priced = (price = pricing) => Response.json({ data: [{ ...image, pricing: price }] });

  it("refreshes a recent pre-pricing record on first use and never falls back on sync failure", async () => {
    const { api, openVault, fetchImpl } = await setup();
    const vault = await openVault();
    await vault.update((doc) => {
      doc.ffApi = {
        revision: 1, status: "listed", models: [], imageModels: [image.id], syncedAt: new Date().toISOString(), apiKey: KEY, message: null,
      };
    }, 0);
    fetchImpl.mockImplementationOnce(async () => priced());
    expect((await api.ensureFresh(1)).models[0]?.imagePriceCny).toBe("1.5");
    fetchImpl.mockImplementationOnce(async () => Response.json({}, { status: 504 }));
    expect(await api.sync(2)).toMatchObject({ status: "unknown", models: [], syncedAt: null });
    expect((await vault.read()).ffApi?.pricing).toBeUndefined();
    fetchImpl.mockImplementationOnce(async () => Response.json({ data: [
      { ...image, pricing, size: "1024x1024" }, { ...image, pricing: { ...pricing, version: 7 } },
    ] }));
    expect((await api.sync(3)).models[0]?.pricing?.version).toBe(7);
    fetchImpl.mockImplementationOnce(async () => Response.json({ data: [{ ...image, pricing }, { ...image, pricing }] }));
    expect(await api.currentImageQuote(KEY, image.id)).toBeNull();
  });

  it("automatically syncs exact per-model prices, preserving effective token rates and stripping private details", async () => {
    const { save, api, fetchImpl, reopen, service } = await setup();
    fetchImpl.mockImplementationOnce(async () => Response.json({ data: [
      { id: model, pricing: { ...tokenPricing, upstream_cost: NEXT } },
      { ...image, pricing: { ...pricing, route: NEXT } },
      { ...image, id: "no-price" },
      { ...image, id: "alternate", pricing: { ...pricing, unit_price: "0.00000001", version: 9 } },
      { ...image, id: "wrong-size", pricing, size: "1024x1024" }, { id: "missing-specs", pricing },
    ] }));
    const saved = await save();
    expect(saved.syncedAt).toBeTruthy();
    expect(saved.models).toMatchObject([
      { id: model, pricing: tokenPricing, syncedAt: saved.syncedAt },
      { id: image.id, pricing, imagePriceCny: "1.5", syncedAt: saved.syncedAt },
      { id: "no-price", capability: "image" },
      { id: "alternate", imagePriceCny: "0.00000001", pricing: { version: 9 } },
    ]);
    expect(saved.models[2]).not.toHaveProperty("imagePriceCny");
    expect(JSON.stringify(saved)).not.toContain(NEXT);
    expect(slot(await service.view()).models[0]?.pricing).toEqual(tokenPricing);
    expect(await (await reopen()).ffApi.ensureFresh()).toEqual(saved);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(api.ensureFresh(0)).rejects.toMatchObject({ status: 409 });
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(saved.syncedAt!) + FF_API_CATALOG_TTL_MS);
    fetchImpl.mockImplementationOnce(async () => priced({ ...pricing, unit_price: "0.003", version: 8 }));
    expect((await api.ensureFresh(1)).models[0]).toMatchObject({ imagePriceCny: "0.003", pricing: { version: 8 } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { currency: "USD" }, { unit: "token" }, { version: 0 }, { version: 2.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { unit_price: 1.5 }, { unit_price: "0.00" }, { unit_price: "-1" }, { unit_price: "1e-3" }, { unit_price: "0.000000001" },
  ])("drops invalid prices without charging or reusing a cached price (#%#)", async (override) => {
    const { api, fetchImpl, save } = await setup();
    fetchImpl.mockImplementationOnce(async () => priced());
    await save();
    fetchImpl.mockImplementation(async () => Response.json({ data: [{ ...image, pricing: { ...pricing, ...override } }] }));
    expect(await api.currentImageQuote(KEY, image.id)).toBeNull();
    expect((await api.sync(1)).models).toEqual([{ id: image.id, label: image.id, capability: "image" }]);
    expect(fetchImpl.mock.calls.every(([, req]) => req?.method === "GET")).toBe(true);
  });

  it("never spends against the display cache, coalesces overlapping reads and discards a late price after rotation", async () => {
    const { api, save, service, fetchImpl } = await setup();
    fetchImpl.mockImplementation(async () => priced());
    const saved = await save();
    const quote = () => api.currentImageQuote(KEY, image.id);
    fetchImpl.mockImplementationOnce(async () => priced({ ...pricing, version: 5 }));
    expect(await Promise.all([quote(), quote()])).toEqual(Array(2).fill({ unitPrice: "1.5", version: 5 }));
    expect(await api.view()).toEqual(saved);
    expect(await service.ffApiImage.currentImageQuote(KEY, image.id)).toBeNull();
    expect(await api.currentImageQuote(NEXT, image.id)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockImplementationOnce(async () => { throw new DOMException(KEY, "TimeoutError"); });
    expect(await quote()).toBeNull();
    const started = wait<void>(), finish = wait<Response>();
    fetchImpl.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
    const result = quote();
    await started.promise;
    fetchImpl.mockImplementationOnce(async () => Response.json({}, { status: 401 }));
    const changed = await save(NEXT, 1);
    finish.resolve(priced());
    expect(await result).toBeNull();
    expect(await quote()).toBeNull();
    expect(changed).toMatchObject({ status: "failed", models: [], syncedAt: null });
    expect(await api.ensureFresh()).toEqual(changed);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});

describe("FF API channel", () => {
  it("saves without a GET for a key maintainer without probe rights, then syncs and restores after restart", async () => {
    const { service, api, path, draft, fetchImpl, reopen } = await setup();
    expect(await api.view()).toMatchObject({ keyConfigured: false, status: "not_synced", revision: 0, models: [] });
    await expect(api.sync(0)).rejects.toMatchObject({ status: 400 });
    const connection = await api.save({ secretAction: "replace", apiKey: KEY, expectedRevision: 0 }, false);
    expect(connection).toMatchObject({ status: "not_synced", revision: 1, keyConfigured: true });
    await expect(draft()).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const [listed, same] = await Promise.all([api.sync(1), api.sync(1)]);
    expect(listed).toMatchObject({ status: "listed", revision: 2, models: [{ id: model, label: model }] });
    expect(same).toEqual(listed);
    const view = await service.view();
    expect(slot(view)).toMatchObject({ vendorKeyConfigured: true, model: null, models: listed.models });
    expect(view.features.find((f) => f.feature === "storyboard")?.slots.every((s) => !s.models.length)).toBe(true);
    const saved = await draft();
    await expect(draft("deepseek-flash")).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    await expect(service.saveDraft("writing", { vendor, model, expectedRevision: saved.revision, secretAction: "replace", apiKey: NEXT }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_REQUIRED" });
    await expect(service.saveDraft("voice", { vendor, model, expectedRevision: saved.revision, secretAction: "bind_vendor" }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
    expect(await service.readBinding("writing")).toBeNull();
    expect(await (await reopen()).view()).toEqual(saved);
    expect(await (await reopen()).ffApi.view()).toEqual(listed);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, req] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.playhubs.cn/v1/models");
    expect(req).toMatchObject({ method: "GET", redirect: "error", cache: "no-store" });
    expect(new Headers(req?.headers).get("authorization")).toBe("Bearer " + KEY);
    expect(JSON.stringify([connection, listed, view, saved])).not.toContain(KEY);
    expect((await readFile(path, "utf8"))).not.toContain(KEY);
  });

  it("pins the model and credential, refuses unconfirmed cost, and verifies only once before activation", async () => {
    const { service, save, draft, test, enable, fetchImpl } = await setup();
    await save();
    const saved = await draft();
    await expect(service.testDraft("writing", { vendor, expectedRevision: saved.revision, confirmCost: false as never }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_UNCONFIRMED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [result, again] = await Promise.all([test(saved), test(saved)]);
    expect(again).toEqual(result);
    expect(result.probe).toMatchObject({ ok: true });
    const [url, req] = fetchImpl.mock.calls[1]!;
    expect(String(url)).toBe("https://api.playhubs.cn/v1/chat/completions");
    expect(new Headers(req?.headers).get("authorization")).toBe("Bearer " + KEY);
    expect(JSON.parse(String(req?.body))).toMatchObject({ model });
    expect(await service.readBinding("writing")).toBeNull();
    await enable(result.view);
    const binding = await service.readBinding("writing");
    expect(binding).toMatchObject({ vendor, model, secret: KEY });
    await service.rememberLock({
      feature: "writing", workspaceId: "test", taskId: "task", projectId: "project", episodeId: null,
      versionId: binding!.configVersion, credentialRef: binding!.credentialRef, vendor, model,
    });
    await save(NEXT, 1);
    const replaced = await service.view();
    expect(slot(replaced)).toMatchObject({ model, models: [{ id: model }], keyConfigured: false, testToken: null });
    await expect(enable(replaced, slot(result.view).testToken!)).rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    expect(await service.readBinding("writing")).toEqual(binding);
    expect(await service.credentialForTask("writing", "test", "task")).toMatchObject({ apiKey: KEY, vendor, model });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("withholds activation when the database cannot store an FF writing run", async () => {
    const { service, save, draft, test, enable, fetchImpl } = await setup(false);
    await save();
    const { view } = await test(await draft());
    expect(slot(view)).toMatchObject({ draftStatus: "passed", enableBlockReason: "编剧存储尚未就绪，请联系运维" });
    await expect(enable(view)).rejects.toMatchObject({ status: 503, code: "FEATURE_WRITING_STORAGE_UNAVAILABLE" });
    expect(await service.readBinding("writing")).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [() => Response.json({ error: { message: KEY } }, { status: 403 }), "failed"],
    [() => Response.json({}, { status: 504 }), "unknown"],
    [() => { throw new DOMException(KEY, "TimeoutError"); }, "unknown"],
    [() => Response.json({ data: [{ id: " " }] }), "failed"],
    [() => Response.json({ data: [{ id: KEY }] }), "failed"],
    [() => Response.json({ data: [], has_more: true }), "failed"],
    [() => new Response("x".repeat(525_000)), "failed"],
  ] as const)("returns only safe evidence for an unusable directory (#%#)", async (response, status) => {
    const { save, sync, fetchImpl, service } = await setup();
    await save();
    fetchImpl.mockImplementationOnce(async () => response());
    const result = await sync();
    expect(result).toMatchObject({ status, models: [], syncedAt: null });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(slot(await service.view()).models).toHaveLength(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("a late response cannot publish an old key’s catalog", async () => {
    const { save, api, fetchImpl } = await setup();
    const started = wait<void>(), finish = wait<Response>();
    await save();
    fetchImpl.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
    const request = api.sync(1);
    await started.promise;
    const changed = await save(NEXT, 1);
    finish.resolve(list());
    await expect(request).rejects.toMatchObject({ status: 409 });
    expect(await api.view()).toEqual(changed);
  });

  it("withdraws the receipt if the model disappears, preserving its exact ID", async () => {
    const { save, sync, draft, test, service, enable, fetchImpl } = await setup();
    await save();
    const { view } = await test(await draft());
    fetchImpl.mockImplementationOnce(async () => list([]));
    expect(await sync()).toMatchObject({ status: "listed", models: [] });
    const after = await service.view();
    expect(slot(after)).toMatchObject({ model, models: [], testToken: null });
    await expect(enable(after, slot(view).testToken!)).rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    await expect(test(after)).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("identifies a withdrawn live model only from a complete list for its own credential", async () => {
    const { save, sync, draft, test, service, enable, fetchImpl, api } = await setup();
    await save(); await sync();
    await enable((await test(await draft())).view);
    const original = await service.readBinding("writing");
    const absent = async () => { fetchImpl.mockImplementationOnce(async () => list([])); await sync(); };
    await absent();
    const unavailable = { ...original, modelUnavailable: true };
    expect(await service.readBinding("writing")).toEqual(unavailable);
    expect((await service.view()).features.find((item) => item.feature === "writing")?.live)
      .toMatchObject({ model, vendor, modelUnavailable: true });
    fetchImpl.mockImplementationOnce(async () => Response.json({}, { status: 504 }));
    await sync();
    expect(await service.readBinding("writing")).toEqual(unavailable);
    await sync();
    expect(await service.readBinding("writing")).toEqual(original);
    await save(NEXT, (await api.view()).revision);
    await absent();
    expect(await service.readBinding("writing")).toEqual(original);
  });

  it.each(["rotate", "unchanged", "timeout"])("rechecks a late probe after a directory update (%s)", async (change) => {
    const { save, api, sync, draft, test, fetchImpl, service } = await setup();
    await save(); await sync();
    const started = wait<void>(), finish = wait<Response>();
    fetchImpl.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
    const running = test(await draft());
    await started.promise;
    if (change === "rotate") await api.save({ secretAction: "clear", expectedRevision: 2 });
    else {
      if (change === "timeout") fetchImpl.mockImplementationOnce(async () => Response.json({}, { status: 504 }));
      await sync();
    }
    finish.resolve(reply());
    if (change === "rotate") {
      await expect(running).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
      expect(slot(await service.view())).toMatchObject({ testToken: null, keyConfigured: false });
    } else {
      expect(slot((await running).view)).toMatchObject({ draftStatus: "passed" });
    }
  });

  it.each([
    [() => reply("wrong-model"), "failed"],
    [() => reply(model, '{"anything":"中文"}'), "failed"],
    [() => reply(model, '{"title":"abcdef"}'), "failed"],
    [() => Response.json({ error: KEY }, { status: 401 }), "failed"],
    [() => Response.json({ error: KEY }, { status: 408 }), "unknown"],
  ] as const)("a bad or timed-out writing reply cannot activate (#%#)", async (reply, status) => {
    const { save, draft, test, fetchImpl } = await setup();
    await save();
    fetchImpl.mockImplementationOnce(async () => reply());
    const outcome = await test(await draft());
    expect(slot(outcome.view)).toMatchObject({ draftStatus: status, testToken: null });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

it("writes one episode with the activated FF API model and keeps its key pinned across a later activation", async () => {
  const globalFetch = vi.fn(() => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", globalFetch);
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const projectId = "22222222-2222-4222-8222-222222222222";
  const title = "雨夜证词";
  const config = await setup();
  const publish = async (apiKey: string) => {
    await config.save(apiKey, (await config.api.view()).revision);
    await config.enable((await config.test(await config.draft())).view);
  };
  await publish(KEY);
  const hooks = writingFeatureBinding(await config.reopen(), workspaceId);
  const providers = titleWritingProviderConfigs({});
  const store = new InMemoryTitleWritingStore();
  store.ffApiReady = true;
  store.addProject(workspaceId, projectId);
  const paid = vi.fn<typeof fetch>(async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    const prompt = body.messages.find((message: { role: string }) => message.role === "user").content;
    const step = fixtureStepOf(prompt);
    const value = step === "concept" ? fixtureConcept(title) : step === "outline" ? fixtureOutline(1) : fixtureEpisode(1);
    return reply(model, JSON.stringify(value));
  });
  const engine = new TitleWritingEngine({
    workspaceId, providers, store, maxCallsPerDay: 10, transport: createFetchTransport(paid), ...hooks.engine,
  });
  const pending: Array<() => Promise<void>> = [];
  const service = new TitleWritingService({
    workspaceId, providers, store, engine, nodeEnv: "test", enabled: true, operatorToken: null, siteOperator: true,
    defaultProvider: null, projects: {
      getProject: async () => ({ id: projectId } as never),
      getProjectEpisodePlan: async () => ({ episodeCount: 1, targetEpisodeSeconds: 60 }),
      episodePlanReady: async () => true,
    },
    maxCallsPerDay: 10, maxActiveRuns: 1, schedule: (work) => { pending.push(work); },
    ...hooks.service,
    featureWritingCommit: async (input) => {
      // The service already selected the first version, but has yet to persist its task lock.
      await publish(NEXT);
      await hooks.service.featureWritingCommit!(input);
    },
  });
  expect((await service.options()).body).toMatchObject({ defaultProvider: "ff-api" });
  const submit = () => service.start(projectId, { title }, { session: true, token: undefined }, {
    actorId: "operator", traceId: "ff-trace", idempotencyKey: "ff-writing-1",
  });
  const start = await submit();
  expect(start.status).toBe(201);
  expect(await config.service.readBinding("writing")).toMatchObject({ secret: NEXT });
  expect(pending).toHaveLength(1);
  expect(paid).not.toHaveBeenCalled();
  await pending.pop()!();
  expect((await submit()).status).toBe(200);
  expect(pending).toHaveLength(0);
  const bundle = (await store.latestRun(workspaceId, projectId))!;
  expect(bundle.run).toMatchObject({ state: "completed", input: { providerKey: vendor, model, providerAdapter: FF_API_WRITING_ADAPTER } });
  expect(JSON.stringify(bundle)).toContain(fixtureEpisode(1).scenes[0]!.dialogue);
  expect(store.projects.get(projectId)?.stories).toHaveLength(1);
  expect(paid).toHaveBeenCalledTimes(3);
  for (const [url, init] of paid.mock.calls) {
    expect(String(url)).toBe("https://api.playhubs.cn/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + KEY);
    expect(JSON.parse(String(init?.body))).toMatchObject({ model });
  }
  expect(JSON.stringify(bundle)).not.toContain(KEY);
  expect(JSON.stringify(bundle)).not.toContain(NEXT);
  expect(config.fetchImpl).toHaveBeenCalledTimes(4);
  expect(globalFetch).not.toHaveBeenCalled();
});
