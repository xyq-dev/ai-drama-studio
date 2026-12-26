// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import Home from "../app/page";
import Create from "../app/create/page";
import { AutoCreationClient, normalizeAutoOptions } from "../lib/auto-creation-client";
import { FilmProductionClient } from "../lib/film-production-client";
import { NEW_FILM_DRAFT, NEW_FILM_PENDING, readNewFilmRequest, retainRequest, submitNewFilm, writingOnly, writingRequest } from "../lib/film-creation";
import { FilmWritingHistory, NewFilm } from "./film-creation";
import { FilmProductionWorkspace } from "./film-production-workspace";
import { moreGenres, nextGenreIdea, quickGenres, subgenresFor } from "../lib/film-genres";
import { emptyFilmStart } from "./film-production-start";
import { filmFixtureOptions, FILM_TEST_PROJECT as projectId, FILM_TEST_RUN as runId } from "./film-production.test-fixtures";

const archive = { ...filmFixtureOptions(), enabled: false, executorReady: false, blockers: [{ code: "FILM_DISABLED", message: "新创作流程尚未启用。" }] };
const textOptions = { enabled: true, storageReady: true, code: "AUTO_CREATION_READY", defaultProvider: "deepseek",
  providers: [{ providerKey: "deepseek", label: "DeepSeek", ready: true, models: ["deepseek-v4-pro"], defaultModel: "deepseek-v4-pro" }],
  operatorTokenRequired: false, viewerIsCreator: false, episodePlanReady: true, research: {}, media: { mockOnly: true, missing: [], realProviders: [] }, revisionRounds: { max: 2 } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const session = { enabled: true, authenticated: true, username: "体验" };
const writes: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
const ffOptions = { ...textOptions, defaultProvider: "ff-api", revisionRounds: { max: 3 },
  providers: [{ providerKey: "ff-api", label: "FF API", ready: true, models: ["grok-4.7"], defaultModel: "grok-4.7" }] };
function mountApi(creator = false, denial: string | null = null, options: () => object = () => textOptions) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      writes.push({ path, key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
      return path.endsWith("/projects") ? json({ id: projectId }, 201) : json({ run: { runId, projectId } }, 202);
    }
    if (path.endsWith("/film-runs/options")) return json(archive);
    if (path.endsWith("/auto-runs/options")) return json({ ...options(), viewerIsCreator: creator });
    if (path.includes("/membership")) return json({ denial });
    return json(session);
  }));
}

beforeEach(() => {
  writes.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  mountApi();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

it.each([Home, Create])("opens the new empty one-click entry even with video disabled", async Page => {
  window.history.replaceState({}, "", "/create#manual-start");
  render(<Page />);
  expect(await screen.findByRole("heading", { name: "一键生成短剧" })).toBeTruthy();
  const start = await screen.findByRole("button", { name: /AI 自动生成.*同意仅按次数控制/ });
  expect(start.hasAttribute("disabled")).toBe(false);
  expect(start.textContent).toContain("费用未知，无金额上限");
  expect(screen.queryByText(/高级编辑|手动创建|编剧助手|一句话创作|生成剧本|导入剧本/)).toBeNull();
  expect(screen.getByLabelText("故事灵感").textContent).toBe("");
  expect(writes).toEqual([]);
});

it.each(["", "三年前，便利店里有人留下了一封来自明天的信。"])("submits once with explicit count consent and no media %s", async idea => {
  mountApi(true);
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  render(<NewFilm />);
  const start = await screen.findByRole("button", { name: /AI 自动生成.*同意仅按次数控制/ });
  await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
  if (idea) fireEvent.change(screen.getByLabelText("故事灵感"), { target: { value: idea } });
  expect(writes).toEqual([]);
  fireEvent.click(start); fireEvent.click(start);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/projects/${projectId}/film?view=script&writing=${runId}`));
  expect(writes.map(w => w.path)).toEqual(["/api/v1/projects", `/api/v1/projects/${projectId}/auto-runs`]);
  expect(writes[0]!.body).toMatchObject({ writingStart: true, episodeCount: 1, targetEpisodeSeconds: 60 });
  expect(writes[1]!.body).toMatchObject({ providerKey: "deepseek", model: "deepseek-v4-pro", autoStoryboardAfterScripts: false, storyboardSource: "upload" });
  expect(writes[0]!.body.premise).toEqual(idea);
  expect(writes[1]!.body.idea).toContain(idea || "请自主选择题材");
  expect(writes[1]!.body.callBudget).toBe(12);
  if (!idea) {
    expect(writes[0]!.body.title).toMatch(/^AI 原创短剧 · /);
    expect(writes[1]!.body.idea).toContain(writes[1]!.key!.slice(0, 8));
  }
  expect(writes[0]!.key).not.toBe(writes[1]!.key);
  expect(readNewFilmRequest()).toBeNull();
});

it("never carries over an implicit media limit on a V24 writing request", () => {
  const input = { ...emptyFilmStart(), idea: "窗户里的人" };
  input.policy.allowUnpricedCalls = true;
  const options = normalizeAutoOptions({ ...ffOptions, unlimitedCalls: true })!;
  expect(writingRequest(input, options).callBudget).toBeNull();
  expect(writingRequest({ ...input, writingBudget: 12 }, options).callBudget).toBe(12);
  input.policy.maxRevisionRounds = 0;
  input.policy.maxCalls = 9;
  expect(writingRequest(input, options).callBudget).toBe(9);
});

it.each([{ directionRetry: true, total: 16 }, { directionRetry: undefined, total: 15 }])(
  "shows the frozen writer estimate and correction policy with directionRetry=$directionRetry", async ({ directionRetry, total }) => {
    mountApi(false, null, () => ({ ...ffOptions, unlimitedCalls: true, directionRetry }));
    vi.spyOn(window.location, "assign").mockImplementation(() => {});
    render(<NewFilm />);
    const start = await screen.findByRole("button", { name: /生成第 1 集剧本.*本任务不限次数.*按实际调用计费/ });
    expect(screen.getByText(/每集每轮(?:最多|可)再纠错 1 次/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /调用设置/ }));
    expect(screen.getByText(new RegExp(`含修订与纠错约 ${total} 次`))).toBeTruthy();
    expect(Boolean(screen.queryByText(/选题含无依据的统计数字/))).toBe(directionRetry === true);
    expect(screen.queryByLabelText("最多调用（次）")).toBeNull();
    fireEvent.click(start);
    await waitFor(() => expect(writes[1]?.body).toMatchObject({ callBudget: null, providerKey: "ff-api", revisionRounds: 3 }));
    expect(writes[1]?.body).not.toHaveProperty("policy");
  });

it("honors a V24 numeric limit after editing and reload, never converting a broken number into unlimited", async () => {
  mountApi(false, null, () => ({ ...ffOptions, unlimitedCalls: true }));
  vi.spyOn(window.location, "assign").mockImplementation(() => {});
  render(<NewFilm />);
  fireEvent.click(await screen.findByRole("button", { name: /调用设置/ }));
  fireEvent.change(screen.getByLabelText("任务调用次数"), { target: { value: "fixed" } });
  const count = screen.getByLabelText("最多调用（次）");
  for (const value of ["", "0", "6.5", "2147483648"]) {
    fireEvent.change(count, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: /AI 自动生成/ }));
    expect(screen.getByRole("alert").textContent).toContain("编剧调用次数");
  }
  fireEvent.change(count, { target: { value: "1050" } });
  fireEvent.click(screen.getByRole("switch", { name: "自动修订和复审" }));
  cleanup();
  render(<NewFilm />);
  const submit = await screen.findByRole("button", { name: /AI 自动生成.*最多 1050 次/ });
  expect(writes).toEqual([]);
  fireEvent.click(submit);
  await waitFor(() => expect(writes[1]?.body).toMatchObject({ callBudget: 1050, revisionRounds: 0 }));
});

it("keeps a legacy numeric draft on V24 and refuses a mismatched pending budget", async () => {
  mountApi(false, null, () => ({ ...ffOptions, unlimitedCalls: true }));
  const draft = emptyFilmStart();
  draft.policy.maxCalls = 9;
  sessionStorage.setItem(NEW_FILM_DRAFT, JSON.stringify(draft));
  vi.spyOn(AutoCreationClient.prototype, "start").mockRejectedValue(new Error("断线"));
  render(<NewFilm />);
  fireEvent.click(await screen.findByRole("button", { name: /AI 自动生成.*最多 9 次/ }));
  await screen.findByText(/未收到完整回执/);
  const pending = readNewFilmRequest()!;
  expect(pending.writing?.callBudget).toBe(9);
  sessionStorage.setItem(NEW_FILM_PENDING, JSON.stringify({ ...pending, writing: { ...pending.writing, callBudget: null } }));
  expect(() => readNewFilmRequest()).toThrow("上次请求无法核实");
});

it("blocks a change of writing capability before project creation", async () => {
  let unlimitedCalls = true;
  mountApi(false, null, () => ({ ...ffOptions, unlimitedCalls }));
  render(<NewFilm />);
  const submit = await screen.findByRole("button", { name: /AI 自动生成.*本任务不限次数/ });
  unlimitedCalls = false;
  fireEvent.click(submit);
  await screen.findByText(/调用上限已变化/);
  expect(writes).toEqual([]);
});

it("never silently converts a monetary cap, author script or unavailable storage to a writing job", async () => {
  const options = normalizeAutoOptions(textOptions)!;
  const input = { ...emptyFilmStart(), idea: "她从三年前收到一封信。" };
  expect(() => writingRequest(input, options)).toThrow();
  input.policy.allowUnpricedCalls = true;
  expect(() => writingRequest({ ...input, entry: "script" }, options)).toThrow();
  expect(writingOnly({ ...archive, storageReady: false })).toBe(false);
  mountApi(true, "QUOTA_EXHAUSTED");
  render(<NewFilm initialOptions={archive} />);
  await screen.findByText(/编剧额度已用完/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
});

it("preserves a restored money cap and blocks unknown failures or a disabled skill", async () => {
  const draft = emptyFilmStart();
  draft.policy.maximumAmount = "8.25";
  sessionStorage.setItem("ads-workbench-draft:film:new:form", JSON.stringify(draft));
  render(<NewFilm initialOptions={archive} />);
  await screen.findByText(/已保留草稿的金额上限 8.25/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  const missing = { ...archive, enabled: true, blockers: [{ code: "FILM_VISION_UNVERIFIED", message: "未配置视觉" }] };
  expect(writingOnly(missing)).toBe(true);
  for (const code of ["FILM_SKILL_DISABLED", "FILM_AUTHORIZATION_UNAVAILABLE", "UNKNOWN"]) {
    expect(writingOnly({ ...missing, blockers: [...missing.blockers, { code, message: "阻塞" }] })).toBe(false);
  }
  expect(writes).toEqual([]);
});

it("keeps a reduced media budget after reload and prevents a silent switch to unpriced writing", async () => {
  const options = { ...filmFixtureOptions(), videoGenerationEnabled: true,
    autoVideo: { maximumAmount: "68.00", maxCalls: 80, configVersion: "quoted", currency: "CNY" as const } };
  render(<NewFilm initialOptions={options} />);
  fireEvent.click(await screen.findByText(/预算设置/));
  fireEvent.change(screen.getByLabelText("最高费用（元）"), { target: { value: "3.50" } });
  fireEvent.change(screen.getByLabelText("最多调用（次）"), { target: { value: "9" } });
  fireEvent.change(screen.getByLabelText("故事灵感"), { target: { value: "一封来信" } });
  cleanup();
  render(<NewFilm initialOptions={options} />);
  await screen.findByText(/最多 ¥3\.50 · 9 次/);
  cleanup();
  render(<NewFilm initialOptions={archive} />);
  await screen.findByText(/已保留草稿的金额上限 3\.50/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
});

it("restores a reduced writing call cap without storing spending consent or starting work", async () => {
  render(<NewFilm initialOptions={archive} />);
  fireEvent.click(await screen.findByRole("button", { name: /调用设置/ }));
  fireEvent.change(screen.getByLabelText("最多调用（次）"), { target: { value: "8" } });
  cleanup();
  render(<NewFilm initialOptions={archive} />);
  const button = await screen.findByRole("button", { name: /AI 自动生成.*最多 8 次/ });
  expect(writes).toEqual([]);
  expect(JSON.parse(sessionStorage.getItem("ads-workbench-draft:film:new:form")!).policy.allowUnpricedCalls).toBe(false);
  vi.spyOn(window.location, "assign").mockImplementation(() => {});
  fireEvent.click(button);
  await waitFor(() => expect(writes[1]?.body.callBudget).toBe(8));
});

it("keeps the one-click surface read-only if capabilities cannot be verified", async () => {
  render(<NewFilm initialOptions={{ ...archive, storageReady: false }} />);
  expect(await screen.findByTestId("film-auto-start")).toBeTruthy();
  expect(screen.getByRole("button", { name: "AI 自动生成" }).hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
});

it("reconciles a lost receipt with the original run key and already created work", async () => {
  const input = emptyFilmStart();
  input.policy.allowUnpricedCalls = true;
  const key = crypto.randomUUID();
  const request = { input, writing: writingRequest(input, normalizeAutoOptions(textOptions)!, key), projectId: null,
    projectKey: crypto.randomUUID(), runKey: key, creator: false };
  retainRequest(request);
  const writer = new AutoCreationClient();
  vi.spyOn(writer, "start").mockRejectedValueOnce(new Error("断线"));
  const launch = () => submitNewFilm(readNewFilmRequest()!, new FilmProductionClient(), writer, () => {}, () => true);
  await expect(launch()).rejects.toThrow("断线");
  expect(readNewFilmRequest()?.projectId).toBe(projectId);
  await expect(launch()).resolves.toContain(runId);
  expect(writes.map(w => w.key)).toEqual([request.projectKey, request.runKey]);
  expect(writes[1]!.body.idea).toEqual(request.writing.idea);
});

it("hands off one completed script to the same project only after rights and a new media preflight", async () => {
  const run = { projectId, runId, state: "completed", callsUsed: 6, callCap: 12, episodeCount: 1, episodeSeconds: 90,
    idea: "来信", packageStatus: "ready", currentEpisodes: { "episode:1": "episode:1" },
    stages: [{ stageKey: "bible", kind: "bible", state: "completed", output: fixtureAutoBible() },
      { stageKey: "episode:1", kind: "episode", state: "completed", output: fixtureAutoEpisode(1) }] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method !== "POST") return json(path.endsWith(runId) ? { run } : session);
    writes.push({ path, key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
    return path.endsWith("/preflight") ? json({ ready: true }) : json({}, 502);
  }));
  render(<FilmWritingHistory projectId={projectId} title="来信" writingId={runId} initialView="flow" options={{
    ...filmFixtureOptions(), videoGenerationEnabled: true, autoVideo: { configVersion: "current", currency: "CNY", maximumAmount: "39", maxCalls: 66 },
  }} />);
  fireEvent.click(await screen.findByText("带入本集剧本继续制作"));
  const body = (await screen.findByLabelText("剧本原稿") as HTMLTextAreaElement).value;
  expect(body).toContain("镜头设计");
  fireEvent.click(screen.getByText("AI 自动生成"));
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText("AI 自动生成"));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes.map(w => w.path)).toEqual(["/api/v1/film-runs/preflight", `/api/v1/projects/${projectId}/film-runs`]);
  expect(writes[1]!.body).toMatchObject({ entry: "script", authorScript: body, settings: { episodeSeconds: 90 },
    policy: { maximumAmount: "39", allowUnpricedCalls: false } });
});

it("reads the current episode revision from historical works without opening another editor", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/latest")) return json({ run: null });
    if (path.endsWith("/script-workbench")) return json({ project: { id: projectId },
      episodes: [{ episodeNo: 1, currentScriptRevisionId: "current", script: { id: "current", content: { text: "昨晚有封从未来寄来的信。" } } }] });
    return json({ id: projectId, title: "三年前", ...session });
  }));
  render(<FilmWritingHistory projectId={projectId} title="三年前" initialView="script" options={archive} />);
  await screen.findByText("昨晚有封从未来寄来的信。");
  expect(screen.queryByRole("button", { name: "提交审核" })).toBeNull();
});

it("looks up an exact receipt with the original key even after model changes, with no paid retry", async () => {
  const input = { ...emptyFilmStart(), idea: "她从三年前收到一封信。" };
  input.policy.allowUnpricedCalls = true;
  const request = { input, writing: writingRequest(input, normalizeAutoOptions(textOptions)!), projectId,
    projectKey: crypto.randomUUID(), runKey: crypto.randomUUID(), creator: false };
  retainRequest(request);
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    requests.push(init?.method ?? "GET");
    if (path.endsWith("/start-receipt")) {
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(request.runKey);
      return json({ receipt: { projectId, runId } });
    }
    if (path.endsWith("/auto-runs/options")) return json({ ...textOptions, defaultProvider: null });
    return json(session);
  }));
  render(<NewFilm initialOptions={archive} />);
  fireEvent.click(await screen.findByRole("button", { name: "查询上次请求" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/projects/${projectId}/film?view=script&writing=${runId}`));
  expect(requests.every(method => method === "GET")).toBe(true);
  expect(readNewFilmRequest()).toBeNull();
});

it("requires uncertain-call confirmation and reuses the same resume identity after reload", async () => {
  let resumed = false;
  const run = { runId, projectId, providerKey: "deepseek", currentEpisodes: {}, state: "needs_attention", callsUsed: 2, callCap: 10,
    stages: [{ stageKey: "research", state: "unknown", attemptNo: 2 }],
    calls: [{ stageKey: "research", state: "unknown", attemptNo: 2, callId: "unknown-2" }] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/resume")) {
      writes.push({ path, key: new Headers(init?.headers).get("Idempotency-Key"), body: JSON.parse(String(init?.body)) });
      if (writes.length === 1) throw Error("连接中断");
      resumed = true;
    }
    return path.includes("/auto-runs/") ? json({ run: resumed ? { ...run, state: "running" } : run }) : json(session);
  }));
  const history = <FilmWritingHistory projectId={projectId} writingId={runId} title="三年前" initialView="script" options={archive} />;
  const first = render(history);
  const button = await screen.findByRole("button", { name: "从已保存的阶段继续" });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByLabelText(/我确认重发可能重复计费/));
  expect(writes).toEqual([]);
  fireEvent.click(button);
  await screen.findByText(/未收到继续回执/);
  first.unmount();
  render(history);
  fireEvent.click(await screen.findByRole("button", { name: "重试上次继续请求" }));
  await screen.findByRole("button", { name: "停止编剧" });
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[0]!.key).toBeTruthy();
  expect(writes[0]!.body).toEqual({ confirmUncertainCallIds: ["unknown-2"] });
});

it("merges current revisions and not-yet-saved drafts per episode and keeps download available", async () => {
  const run = { runId, projectId, state: "completed", packageStatus: "ready", callsUsed: 5, callCap: 12, episodeCount: 2,
    currentEpisodes: { "1": "episode:1", "2": "episode:2" },
    stages: [1, 2].map(episodeNo => ({ stageKey: `episode:${episodeNo}`, kind: "episode", state: "completed",
      output: { episodeNo, title: episodeNo === 1 ? "已被替换的初稿" : "第二封信", scenes: [], handoffFacts: [] } })) };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path.endsWith("/latest")) return json({ run });
    if (path.endsWith("/script-workbench")) return json({ project: { id: projectId },
      episodes: [{ episodeNo: 1, currentScriptRevisionId: "current", script: { id: "current", content: { text: "新的第一集" } } }] });
    return json(session);
  }));
  render(<FilmWritingHistory projectId={projectId} title="三年前" initialView="script" options={archive} />);
  await screen.findByText("新的第一集");
  expect(screen.getByText(/第二封信/)).toBeTruthy();
  expect(screen.queryByText(/已被替换的初稿/)).toBeNull();
  expect(screen.getByRole("link", { name: "下载自动生成的剧本包" }).getAttribute("href")).toContain(runId);
});

it("shows saved scripts before a blank form even when complete production is enabled", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    if (path.endsWith("/film-runs/options")) return json(filmFixtureOptions());
    if (path.endsWith("/latest")) return json({ run: null });
    if (path.endsWith("/script-workbench")) return json({ project: { id: projectId },
      episodes: [{ episodeNo: 1, currentScriptRevisionId: "current", script: { id: "current", content: { text: "原有作品的第一集" } } }] });
    return json({ id: projectId, title: "三年前", ...session });
  }));
  render(<FilmProductionWorkspace projectId={projectId} initialView="script" />);
  await screen.findByText("原有作品的第一集");
  expect(screen.queryByLabelText("故事想法")).toBeNull();
});

it("recovers polling after a transient progress error and stops on completion", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let reads = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (!path.includes("/auto-runs/")) return json(session);
    reads++;
    if (reads === 2) return json({ error: { message: "网络暂时不可用", code: "UNAVAILABLE" } }, 503);
    return json({ run: { projectId, runId, state: reads === 1 ? "running" : "completed", stages: [],
      callsUsed: 2, callCap: 10, currentEpisodes: {}, packageStatus: reads === 1 ? "pending" : "ready" } });
  }));
  try {
    await act(async () => { render(<FilmWritingHistory projectId={projectId} writingId={runId} initialView="script" title="三年前" options={archive} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole("alert").textContent).toContain("网络暂时不可用");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole("link", { name: "下载剧本" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(reads).toBe(3);
  } finally { vi.useRealTimers(); }
});

it.each([["悬疑", ""], ["情感", "十年后，老同学重逢。"]])("uses the locked FF writer for %s, including a blank idea", async (genre, idea) => {
  mountApi(true, null, () => ffOptions);
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  render(<Home />);
  await screen.findByText(/FF API · grok-4.7/);
  const start = await screen.findByRole("button", { name: /AI 自动生成.*同意仅按次数控制/ });
  await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
  fireEvent.change(screen.getByLabelText("故事灵感"), { target: { value: idea } });
  fireEvent.click(screen.getByRole("button", { name: genre }));
  expect(writes).toEqual([]);
  fireEvent.click(start); fireEvent.click(start);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/projects/${projectId}/film?view=script&writing=${runId}`));
  expect(writes).toHaveLength(2);
  expect(writes[0]!.body.premise).toBe(idea);
  expect(writes[1]!.body).toMatchObject({ providerKey: "ff-api", model: "grok-4.7", callBudget: 12,
    constraints: { genre }, autoStoryboardAfterScripts: false, storyboardSource: "upload" });
  expect(writes[1]!.body.idea).toContain(idea || "「悬疑」");
  expect(writes[1]!.body.idea).not.toContain("自主选择题材");
  expect(readNewFilmRequest()).toBeNull();
});

it("keeps inspiration local, preserves edits and restores custom genre from the draft", async () => {
  render(<NewFilm />);
  await screen.findByText(/DeepSeek · deepseek-v4-pro/);
  const input = screen.getByLabelText("故事灵感") as HTMLTextAreaElement;
  fireEvent.click(screen.getByText("悬疑"));
  fireEvent.click(screen.getByText("给我灵感"));
  expect(input.value).toContain("车牌号");
  fireEvent.click(screen.getByText("情感"));
  expect(input.value).toContain("车牌号");
  fireEvent.click(screen.getByText("换个灵感"));
  expect(input.value).toContain("婚礼");
  fireEvent.change(input, { target: { value: "自己的故事" } });
  fireEvent.change(screen.getByLabelText("更多剧本类型"), { target: { value: "科幻" } });
  expect(input.value).toBe("自己的故事");
  fireEvent.change(screen.getByLabelText("更多剧本类型"), { target: { value: "custom" } });
  fireEvent.click(screen.getByText("生成第 1 集剧本"));
  expect(screen.getByRole("alert").textContent).toContain("请填写剧本类型");
  fireEvent.change(screen.getByLabelText("自定义剧本类型"), { target: { value: "民国探案" } });
  cleanup();
  render(<NewFilm />);
  await screen.findByText(/DeepSeek · deepseek-v4-pro/);
  expect(screen.getByDisplayValue("民国探案")).toBeTruthy();
  expect(screen.getByDisplayValue("自己的故事")).toBeTruthy();
  expect(writes).toEqual([]);
});

it("does not create a project if FF binding switches before submit", async () => {
  let current = ffOptions;
  mountApi(false, null, () => current);
  render(<Home />);
  await screen.findByText(/FF API · grok-4.7/);
  current = textOptions;
  fireEvent.click(screen.getByText("生成第 1 集剧本"));
  await screen.findByText(/编剧配置有变化/);
  expect(writes).toEqual([]);
});

it.each(["AUTO_CREATION_STORAGE_UNAVAILABLE", "AUTO_CREATION_MODEL_UNAVAILABLE"])("blocks a missing FF prerequisite without fallback: %s", async code => {
  let ready = false;
  mountApi(false, null, () => ready ? ffOptions : { ...ffOptions, code, storageReady: !code.includes("STORAGE"), enabled: false });
  render(<Home />);
  await screen.findByText(code.includes("STORAGE") ? /请联系管理员检查数据库迁移/ : /当前编剧模型不可用/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  ready = true;
  fireEvent.click(screen.getByText("重新检查"));
  await screen.findByText(/FF API · grok-4.7/);
  expect(writes).toEqual([]);
});

it("provides four refinements with rotating local examples for each of the twelve parent genres", () => {
  const genres = [...quickGenres.slice(1), ...moreGenres];
  expect(new Set(genres).size).toBe(12);
  for (const genre of genres) {
    const choices = subgenresFor(genre);
    expect(new Set(choices).size).toBe(4);
    for (const child of choices) {
      const first = nextGenreIdea(genre, "", child);
      const second = nextGenreIdea(genre, first, child);
      expect(first.length).toBeGreaterThan(10);
      expect(second).not.toBe(first);
      expect(nextGenreIdea(genre, second, child)).toBe(first);
    }
  }
  expect(subgenresFor("")).toEqual([]);
  expect(subgenresFor("自定义题材")).toEqual([]);
});

it("resets stale subgenres without losing the author's edited idea or calling an API", async () => {
  render(<NewFilm />);
  await screen.findByRole("switch");
  expect(screen.queryByText("草稿已保存")).toBeNull();
  fireEvent.click(screen.getByText("悬疑"));
  fireEvent.click(screen.getByText("心理悬疑"));
  fireEvent.click(screen.getByText("给我灵感"));
  expect(screen.getByText("草稿已保存")).toBeTruthy();
  const idea = screen.getByLabelText("故事灵感") as HTMLTextAreaElement;
  expect(idea.value).toContain("车牌号");
  fireEvent.change(idea, { target: { value: "手动修改" } });
  fireEvent.click(screen.getByText("情感"));
  expect(screen.queryByText("心理悬疑")).toBeNull();
  expect(JSON.parse(sessionStorage.getItem(NEW_FILM_DRAFT)!).subgenre).toBeUndefined();
  fireEvent.click(screen.getByText("亲情和解"));
  vi.stubGlobal("confirm", vi.fn(() => false));
  fireEvent.click(screen.getByText("换个灵感"));
  expect(idea.value).toBe("手动修改");
  fireEvent.change(screen.getByLabelText("更多剧本类型"), { target: { value: "科幻" } });
  expect(screen.getByText("星际探索").getAttribute("aria-pressed")).toBe("false");
  fireEvent.change(screen.getByLabelText("更多剧本类型"), { target: { value: "custom" } });
  expect(screen.queryByRole("group", { name: "科幻类型" })).toBeNull();
  expect(writes).toEqual([]);
});

it("freezes direction, FF provider and default three-round review in the failed receipt, never the premise", async () => {
  mountApi(false, null, () => ffOptions);
  const lost = vi.spyOn(AutoCreationClient.prototype, "start").mockRejectedValue(new Error("断线"));
  render(<Home />);
  const toggle = await screen.findByRole("switch", { name: "自动修订和复审" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(document.getElementById("revision-summary")!.textContent).toContain("最多 3 轮");
  fireEvent.click(screen.getByText("悬疑"));
  fireEvent.click(screen.getByText("犯罪推理"));
  fireEvent.change(screen.getByLabelText("剧情节奏"), { target: { value: "快节奏" } });
  fireEvent.change(screen.getByLabelText("结局方式"), { target: { value: "开放结局" } });
  cleanup();
  render(<Create />);
  const submit = await screen.findByRole("button", { name: /生成第 1 集剧本.*最多 12 次/ });
  expect(screen.getByText("犯罪推理").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByDisplayValue("快节奏")).toBeTruthy();
  expect(screen.getByDisplayValue("开放结局")).toBeTruthy();
  expect(writes).toEqual([]);
  fireEvent.click(submit); fireEvent.click(submit);
  await screen.findByText(/未收到完整回执/);
  expect(lost).toHaveBeenCalledTimes(1);
  const request = readNewFilmRequest()!;
  expect(request.writing).toMatchObject({ providerKey: "ff-api", revisionRounds: 3, callBudget: 12,
    constraints: { genre: "悬疑", subgenre: "犯罪推理", pace: "快节奏", endingRequirement: "开放结局" } });
  expect(request.writing?.idea).not.toContain("结尾有反转");
  expect(writes[0]!.body.premise).toBe("");
  cleanup();
  render(<Home />);
  const check = await screen.findByText("查询上次请求");
  expect(check).toBeTruthy();
  expect((await screen.findByRole("switch")).hasAttribute("disabled")).toBe(true);
  expect(readNewFilmRequest()).toEqual(request);
  expect(lost).toHaveBeenCalledTimes(1);
  sessionStorage.setItem(NEW_FILM_PENDING, JSON.stringify({ ...request, pace: "慢热铺垫" }));
  expect(() => readNewFilmRequest()).toThrow("上次请求无法核实");
});

it("keeps low caps, explains limited review, and preserves a deliberate opt-out across reload", async () => {
  vi.spyOn(window.location, "assign").mockImplementation(() => {});
  render(<NewFilm />);
  const toggle = await screen.findByRole("switch");
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: /生成第 1 集剧本.*最多 8 次/ })).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: /生成第 1 集剧本.*最多 12 次/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /调用设置/ }));
  fireEvent.change(screen.getByLabelText("最多调用（次）"), { target: { value: "6" } });
  expect(screen.getByText(/完整流程预计需 10 次/)).toBeTruthy();
  fireEvent.click(toggle); fireEvent.click(toggle);
  expect(screen.getByDisplayValue("6")).toBeTruthy();
  fireEvent.click(toggle);
  expect(JSON.parse(sessionStorage.getItem(NEW_FILM_DRAFT)!).policy.allowUnpricedCalls).toBe(false);
  cleanup();
  render(<Home />);
  expect((await screen.findByRole("switch")).getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText(/完整流程预计需/)).toBeNull();
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: /生成第 1 集剧本.*最多 6 次/ }));
  await waitFor(() => expect(writes[1]?.body).toMatchObject({ revisionRounds: 0, callBudget: 6 }));
});

it("does not revive hidden stale constraints or exceed zero rounds when the server disables automatic review", async () => {
  mountApi(false, null, () => ({ ...ffOptions, revisionRounds: { max: 0 } }));
  vi.spyOn(window.location, "assign").mockImplementation(() => {});
  sessionStorage.setItem(NEW_FILM_DRAFT, JSON.stringify({ ...emptyFilmStart(), genre: "情感", subgenre: "犯罪推理",
    pace: "旧选项", endingRequirement: "不存在的结局", authorScript: "隐藏的剧本" }));
  render(<NewFilm />);
  const toggle = await screen.findByRole("switch");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /生成第 1 集剧本.*最多 8 次/ }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]!.body).toMatchObject({ revisionRounds: 0, callBudget: 8, constraints: { genre: "情感", endingRequirement: "" } });
  expect(writes[1]!.body.constraints).not.toHaveProperty("subgenre");
  expect(writes[1]!.body.constraints).not.toHaveProperty("pace");
  expect(JSON.stringify(writes)).not.toContain("隐藏的剧本");
});

it("rechecks the server revision limit before the first write", async () => {
  let max = 2;
  mountApi(false, null, () => ({ ...ffOptions, revisionRounds: { max } }));
  render(<NewFilm />);
  const button = await screen.findByRole("button", { name: /生成第 1 集剧本.*最多 12 次/ });
  max = 1;
  fireEvent.click(button);
  await screen.findByText(/编剧配置有变化/);
  expect(writes).toEqual([]);
});

it("keeps the visible limit when a typed value becomes valid after enabling review", async () => {
  render(<NewFilm />);
  const toggle = await screen.findByRole("switch");
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: /调用设置/ }));
  fireEvent.change(screen.getByLabelText("最多调用（次）"), { target: { value: "9" } });
  fireEvent.click(screen.getByRole("button", { name: /生成第 1 集剧本/ }));
  expect(screen.getByRole("alert").textContent).toContain("6–8");
  expect(writes).toEqual([]);
  fireEvent.click(toggle);
  expect(screen.queryByRole("alert")).toBeNull();
  cleanup();
  render(<NewFilm />);
  expect(await screen.findByRole("button", { name: /生成第 1 集剧本.*最多 9 次/ })).toBeTruthy();
  expect(writes).toEqual([]);
});

const workspaceQuota = {
  ...ffOptions, maxActiveRuns: 1, maxCallsPerDay: 30,
  writingAvailability: { mode: "fixed", remainingCalls: 3, activeRuns: 0, requiredCalls: 6, readyAt: "2026-12-25T12:41:59.999Z" },
};

it("shows the rolling deficit in Beijing time and enables unlimited without raising the single-run cap", async () => {
  let unlimited = false;
  mountApi(false, null, () => unlimited ? { ...workspaceQuota, writingAvailability: {
    ...workspaceQuota.writingAvailability, mode: "unlimited", remainingCalls: null, readyAt: null,
  } } : workspaceQuota);
  render(<NewFilm />);
  await screen.findByText(/还差 3 次。预计.*20:42/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText("故事灵感"), { target: { value: "窗外有个陌生人。" } });
  unlimited = true;
  fireEvent.click(screen.getByRole("button", { name: "重新检查额度" }));
  await screen.findByText(/工作区不限调用次数/);
  const start = screen.getByRole("button", { name: /AI 自动生成/ });
  expect(start.hasAttribute("disabled")).toBe(false);
  expect(start.textContent).toContain("最多 12 次");
  expect((screen.getByLabelText("故事灵感") as HTMLTextAreaElement).value).toBe("窗外有个陌生人。");
  expect(writes).toEqual([]);
});

it.each([
  { quota: null, text: /无法核实编剧额度/ },
  { quota: { ...workspaceQuota.writingAvailability, remainingCalls: -5 }, text: /无法核实编剧额度/ },
  { quota: { ...workspaceQuota.writingAvailability, activeRuns: 1, remainingCalls: null, mode: "unlimited" }, text: /并发上限为 1/ },
])("blocks unsafe quota and full concurrency before creating a project", async ({ quota, text }) => {
  mountApi(false, null, () => ({ ...workspaceQuota, writingAvailability: quota }));
  render(<NewFilm />);
  await screen.findByText(text);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
});

it("checks quota again at click time before writing a project or journaling a start", async () => {
  let calls = 0;
  mountApi(false, null, () => ++calls === 1 ? ffOptions : workspaceQuota);
  render(<NewFilm />);
  fireEvent.click(await screen.findByRole("button", { name: /AI 自动生成.*同意/ }));
  await screen.findByText(/还差 3 次/);
  expect(writes).toEqual([]);
  expect(readNewFilmRequest()).toBeNull();
  expect(screen.queryByText(/上次启动尚未确认/)).toBeNull();
});

it.each(["AUTO_CREATION_DAILY_QUOTA_LOW", "AUTO_CREATION_ACTIVE_RUN_CAP", "RATE_LIMITED"])(
  "only discards the pending identity on a known 429 refusal %s", async code => {
    const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const baseFetch = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) =>
      init?.method === "POST" && path.endsWith("/auto-runs")
        ? json({ error: { code, message: "服务端拒绝，本次未发出调用。" } }, 429) : baseFetch(path, init));
    render(<NewFilm />);
    fireEvent.click(await screen.findByRole("button", { name: /AI 自动生成.*同意/ }));
    if (code === "RATE_LIMITED") {
      await screen.findByText(/未收到完整回执/);
      expect(readNewFilmRequest()?.projectId).toBe(projectId);
      expect(navigate).not.toHaveBeenCalled();
    } else {
      await screen.findByText(/服务端拒绝/);
      expect(readNewFilmRequest()).toBeNull();
      expect(navigate).toHaveBeenCalledWith(`/projects/${projectId}/film`);
      expect(sessionStorage.getItem(`ads-workbench-draft:film:start:${projectId}:refusal`)).toContain("本次未发出调用");
    }
  });

it("allows the initial pass when a complete three-round revision is tight", async () => {
  mountApi(false, null, () => ({ ...workspaceQuota, writingAvailability: {
    ...workspaceQuota.writingAvailability, remainingCalls: 8, readyAt: null,
  } }));
  render(<NewFilm />);
  await screen.findByText(/剩余 8 次，可以启动。完成全部修订和复审预计需要 12 次/);
  expect(screen.getByRole("button", { name: /AI 自动生成/ }).hasAttribute("disabled")).toBe(false);
  expect(writes).toEqual([]);
});

it("does not promise all revisions when a multi-episode draft would exceed the task ceiling", async () => {
  mountApi(false, null, () => ({ ...workspaceQuota, writingAvailability: {
    ...workspaceQuota.writingAvailability, remainingCalls: 8, readyAt: null,
  } }));
  render(<NewFilm existing={{ id: projectId, title: "多集剧本", episodeCount: 3, targetEpisodeSeconds: 60 }} />);
  await screen.findByText(/剩余 8 次，可以启动。多集任务最多调用 12 次/);
  expect(screen.getByText(/预算不足一轮修改和复审时停止/)).toBeTruthy();
  expect(screen.queryByText(/完成全部修订和复审/)).toBeNull();
  expect(writes).toEqual([]);
});
