// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Home from "../app/page";
import Create from "../app/create/page";
import { AutoCreationClient, normalizeAutoOptions } from "../lib/auto-creation-client";
import { FilmProductionClient } from "../lib/film-production-client";
import { readNewFilmRequest, retainRequest, submitNewFilm, writingOnly, writingRequest } from "../lib/film-creation";
import { FilmWritingHistory, NewFilm } from "./film-creation";
import { emptyFilmStart } from "./film-production-start";
import { filmFixtureOptions, FILM_TEST_PROJECT as projectId, FILM_TEST_RUN as runId } from "./film-production.test-fixtures";

const archive = { ...filmFixtureOptions(), enabled: false, executorReady: false, blockers: [{ code: "FILM_DISABLED", message: "新创作流程尚未启用。" }] };
const textOptions = { enabled: true, storageReady: true, code: "AUTO_CREATION_READY", defaultProvider: "deepseek",
  providers: [{ providerKey: "deepseek", label: "DeepSeek", ready: true, models: ["deepseek-v4-pro"], defaultModel: "deepseek-v4-pro" }],
  operatorTokenRequired: false, viewerIsCreator: false, episodePlanReady: true, research: {}, media: { mockOnly: true, missing: [], realProviders: [] }, revisionRounds: { max: 2 } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const session = { enabled: true, authenticated: true, username: "体验" };
const writes: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
function mountApi(creator = false, denial: string | null = null) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      writes.push({ path, key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
      return path.endsWith("/projects") ? json({ id: projectId }, 201) : json({ run: { runId, projectId } }, 202);
    }
    if (path.endsWith("/film-runs/options")) return json(archive);
    if (path.endsWith("/auto-runs/options")) return json({ ...textOptions, viewerIsCreator: creator });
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

it.each([Home, Create])("keeps only the four film modes on the public entry, including old bookmarks", async Page => {
  window.history.replaceState({}, "", "/create#manual-start");
  render(<Page />);
  expect(await screen.findByRole("heading", { name: "自动创作" })).toBeTruthy();
  await screen.findByRole("button", { name: "生成剧本" });
  expect(screen.queryByText(/高级编辑|开始构思|手动创建|编剧助手|剧本工作台/)).toBeNull();
  for (const name of [/已有完整剧本/, /继续已有成果/, /局部优化/, /一句话创作/]) {
    fireEvent.click(screen.getByRole("button", { name }));
    expect(screen.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
  }
  expect(writes).toEqual([]);
});

it("submits a single writing job only after explicit cost consent, without media", async () => {
  mountApi(true);
  const navigate = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  render(<NewFilm />);
  const start = await screen.findByRole("button", { name: "生成剧本" });
  await waitFor(() => expect(screen.getByLabelText("故事想法").hasAttribute("disabled")).toBe(false));
  fireEvent.change(screen.getByLabelText("故事想法"), { target: { value: "三年前，便利店里有人留下了一封来自明天的信。" } });
  expect(start.hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText(/费用控制方式/), { target: { value: "calls" } });
  fireEvent.click(screen.getByLabelText(/我同意按调用次数/));
  expect(start.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByLabelText(/我确认本次只生成剧本/));
  expect(writes).toEqual([]);
  fireEvent.click(start); fireEvent.click(start);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/projects/${projectId}/film?view=script&writing=${runId}`));
  expect(writes.map(w => w.path)).toEqual(["/api/v1/projects", `/api/v1/projects/${projectId}/auto-runs`]);
  expect(writes[0]!.body).toMatchObject({ writingStart: true, episodeCount: 1, targetEpisodeSeconds: 60 });
  expect(writes[1]!.body).toMatchObject({ providerKey: "deepseek", model: "deepseek-v4-pro", autoStoryboardAfterScripts: false, storyboardSource: "upload" });
  expect(writes[0]!.key).not.toBe(writes[1]!.key);
  expect(readNewFilmRequest()).toBeNull();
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
  expect(screen.getByRole("button", { name: "生成剧本" }).hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
});

it("reconciles a lost receipt with the original run key and already created work", async () => {
  const input = { ...emptyFilmStart(), idea: "她从三年前收到一封信。" };
  input.policy.allowUnpricedCalls = true;
  const request = { input, writing: writingRequest(input, normalizeAutoOptions(textOptions)!), projectId: null,
    projectKey: crypto.randomUUID(), runKey: crypto.randomUUID(), creator: false };
  retainRequest(request);
  const writer = new AutoCreationClient();
  vi.spyOn(writer, "start").mockRejectedValueOnce(new Error("断线"));
  const launch = () => submitNewFilm(readNewFilmRequest()!, new FilmProductionClient(), writer, () => {}, () => true);
  await expect(launch()).rejects.toThrow("断线");
  expect(readNewFilmRequest()?.projectId).toBe(projectId);
  await expect(launch()).resolves.toContain(runId);
  expect(writes.map(w => w.key)).toEqual([request.projectKey, request.runKey]);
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
