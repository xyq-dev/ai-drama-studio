// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { checkedFilmOptions, FilmProductionClient, readFilmPending, rememberFilmPending } from "../lib/film-production-client";
import { readNewFilmRequest } from "../lib/film-creation";
import { NewFilm } from "./film-creation";
import { FilmProductionWorkspace } from "./film-production-workspace";
import { filmProgress } from "./film-auto-progress";
import { filmFixtureArtifact, filmFixtureMedia, filmFixtureOptions, filmFixtureRun, FILM_TEST_PROJECT as projectId } from "./film-production.test-fixtures";

const config = { maximumAmount: "68.00", currency: "CNY" as const, maxCalls: 80, configVersion: "2026-12-test" };
const options = { ...filmFixtureOptions(), videoGenerationEnabled: true, autoVideo: config };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const writes: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
function api(ready: boolean) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method !== "POST") return json({ authenticated: true });
    writes.push({ path, key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
    if (path.endsWith("/film-runs/preflight")) return json({ ready });
    if (path.endsWith("/projects")) return json({ id: projectId }, 201);
    return json({}, 502);
  }));
}
beforeEach(() => {
  writes.length = 0;
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  api(true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

it("requires a priced, versioned capability and never creates a project on an incomplete preflight", async () => {
  expect(checkedFilmOptions(options)).toEqual(options);
  expect(() => checkedFilmOptions({ ...options, autoVideo: { ...config, maximumAmount: "0" } })).toThrow();
  api(false);
  render(<NewFilm initialOptions={options} />);
  fireEvent.click(await screen.findByText("AI 自动生成"));
  expect((await screen.findByRole("alert")).textContent).toContain("尚未创建作品");
  expect(writes).toHaveLength(1);
  expect(readNewFilmRequest()).toBeNull();
});

it("preflights the exact blank one-click start and reuses the saved run identity after a lost receipt", async () => {
  render(<NewFilm initialOptions={options} />);
  const start = await screen.findByText("AI 自动生成");
  fireEvent.click(start); fireEvent.click(start);
  await screen.findByText(/未收到完整回执/);
  expect(writes.map(w => w.path.replace("/api/v1", ""))).toEqual(["/film-runs/preflight", "/projects", "/projects/" + projectId + "/film-runs"]);
  expect(writes[0]!.body).toEqual(writes[2]!.body);
  expect(writes[1]!.body).toMatchObject({ writingStart: true, episodeCount: 1, targetEpisodeSeconds: 60 });
  expect(writes[2]!.body).toMatchObject({ entry: "idea", idea: "", settings: { aspectRatio: "9:16" },
    policy: { autoVideo: true, autoAccept: true, autoPostprocess: true, maximumAmount: "68.00", maxCalls: 80, allowUnpricedCalls: false, autoConfigVersion: config.configVersion } });
  expect(readNewFilmRequest()?.projectId).toBe(projectId);
  cleanup();
  render(<NewFilm initialOptions={options} />);
  fireEvent.click(await screen.findByText(/按原请求重试/));
  await waitFor(() => expect(writes).toHaveLength(4));
  expect(writes[3]).toEqual(writes[2]);
});

it("excludes hidden ideas when importing a script and requires permission to use it", async () => {
  api(false);
  render(<NewFilm initialOptions={options} />);
  fireEvent.click(await screen.findByText("悬疑"));
  fireEvent.click(screen.getByText("心理悬疑"));
  fireEvent.change(screen.getByLabelText("剧情节奏"), { target: { value: "快节奏" } });
  fireEvent.change(screen.getByLabelText("结局方式"), { target: { value: "反转收尾" } });
  fireEvent.click(screen.getByText("给我灵感"));
  fireEvent.click(screen.getByText("导入剧本"));
  expect(screen.queryByRole("group", { name: "剧本类型" })).toBeNull();
  expect(screen.queryByLabelText("剧情节奏")).toBeNull();
  expect(screen.queryByLabelText("结局方式")).toBeNull();
  fireEvent.change(screen.getByLabelText("剧本原稿"), { target: { value: "第一场 雨夜。\n林晚转身。" } });
  fireEvent.change(screen.getByLabelText("单集时长"), { target: { value: "90" } });
  fireEvent.click(screen.getByText("AI 自动生成"));
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText("AI 自动生成"));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toMatchObject({ entry: "script", idea: "", authorScript: "第一场 雨夜。\n林晚转身。", settings: { episodeSeconds: 90 } });
});

it("uses adopted speech and matching media versions, without counting stale candidates", () => {
  const run = filmFixtureRun();
  run.currentStage = "postprocess"; run.state = "POSTPROCESSING";
  const media = filmFixtureMedia(run);
  const speech = { ...filmFixtureArtifact("postprocess", 401, ""), kind: "speech", content: { lineId: "L01" } };
  run.artifacts.push(speech, { ...speech, stale: true, content: { lineId: "L02" } });
  expect(filmProgress(run, media)).toMatchObject({ step: 4, ratio: 0.5, caption: "陈默 · 第 2 句「先别打开。」" });
  expect(filmProgress(run, { ...media, runVersion: 1 }).frames).toHaveLength(0);
});

it("shows the authorized stage and rejects an unknown pause stage", async () => {
  expect(() => checkedFilmOptions({ ...options, autoVideo: { ...config, pauseBefore: "other" } })).toThrow();
  render(<NewFilm initialOptions={{ ...options, autoVideo: { ...config, pauseBefore: "tts" } }} />);
  expect(await screen.findByText(/分镜图和提示词完成后暂停/)).toBeTruthy();
  expect(writes).toHaveLength(0);
});

it("reloads the next stage without sending a request and requires explicit versioned consent", async () => {
  const client = new FilmProductionClient(), run = filmFixtureRun();
  run.input.policy.autoVideo = true; run.state = "NEEDS_ATTENTION"; run.currentStage = "postprocess";
  run.blockers = [{ code: "FILM_AWAITING_TTS", message: "分镜图和提示词已保存。" }];
  run.calls = [];
  vi.spyOn(client, "latest").mockResolvedValue(run);
  vi.spyOn(client, "get").mockResolvedValue(run);
  vi.spyOn(client, "media").mockResolvedValue(filmFixtureMedia(run));
  vi.spyOn(client, "project").mockResolvedValue({ title: "夜", id: projectId });
  vi.spyOn(client, "options").mockResolvedValueOnce({ ...options, autoVideo: { ...config, pauseBefore: "tts" } })
    .mockResolvedValue({ ...options, autoVideo: { ...config, pauseBefore: "video", configVersion: "new-price" } });
  const submit = vi.spyOn(client, "submit").mockResolvedValue(run);
  render(<FilmProductionWorkspace projectId={projectId} client={client} />);
  await screen.findByText(/下一环节配置就绪后/);
  expect(screen.queryByText("继续生成")).toBeNull();
  fireEvent.click(screen.getByText("刷新进度"));
  const next = await screen.findByText("确认继续配音");
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(next);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0]).toMatchObject({ kind: "resume", runId: run.id,
    body: { expectedVersion: run.rowVersion, autoConfigVersion: "new-price" } });
});

it("restores the latest paused run and raises its versioned limits independently of resume", async () => {
  const client = new FilmProductionClient();
  const run = filmFixtureRun();
  run.input.policy.autoVideo = true; run.state = "PAUSED";
  run.budgetRevisions = [{ maximumAmount: "70", maxCalls: 90, actorId: run.actorId, at: run.updatedAt }];
  vi.spyOn(client, "latest").mockResolvedValue(run);
  vi.spyOn(client, "get").mockResolvedValue(run);
  vi.spyOn(client, "media").mockResolvedValue(filmFixtureMedia(run));
  vi.spyOn(client, "project").mockResolvedValue({ title: "夜", id: projectId });
  vi.spyOn(client, "options").mockResolvedValue(options);
  const submit = vi.spyOn(client, "submit").mockResolvedValue(run);
  render(<FilmProductionWorkspace projectId={projectId} client={client} />);
  fireEvent.click(await screen.findByText("提高预算上限"));
  fireEvent.change(screen.getByLabelText("最高费用（元）"), { target: { value: "100" } });
  fireEvent.click(screen.getByText("确认提高上限"));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  const request = submit.mock.calls[0]![0];
  expect(request).toMatchObject({ kind: "budget", body: { expectedVersion: run.rowVersion, maximumAmount: "100", maxCalls: 90 } });
  rememberFilmPending(sessionStorage, request);
  expect(readFilmPending(sessionStorage, projectId)).toEqual(request);
  expect(client.reworkRequest(run, { stage: "cinedance", instruction: "重配此句", scope: run.input.scope, targetKind: "speech", lineId: "L01", voiceId: "test", speed: 1 }).body)
    .toMatchObject({ expectedVersion: run.rowVersion, targetKind: "speech", lineId: "L01", voiceId: "test", speed: 1 });
});

it("keeps screenplay recovery and frame repair available after the revision limit with no new candidate", async () => {
  const client = new FilmProductionClient(), run = filmFixtureRun();
  run.input.policy.autoVideo = true; run.state = "NEEDS_ATTENTION"; run.currentStage = "screenplay";
  run.artifacts = run.artifacts.filter(a => a.current);
  run.blockers = [{ code: "FILM_REVISION_LIMIT", message: "请检查剧本。" }];
  vi.spyOn(client, "latest").mockResolvedValue(run);
  vi.spyOn(client, "media").mockResolvedValue(filmFixtureMedia(run));
  vi.spyOn(client, "project").mockResolvedValue({ title: "夜", id: projectId });
  vi.spyOn(client, "options").mockResolvedValue(options);
  const send = vi.spyOn(client, "submit");
  render(<FilmProductionWorkspace projectId={projectId} client={client} />);
  fireEvent.click(await screen.findByText("检查并修复创作阶段"));
  expect(screen.getByLabelText("八个创作阶段").querySelector('[aria-current="step"]')?.textContent).toContain("编剧");
  fireEvent.click(await screen.findByText("检查分镜图和视频提示词"));
  expect(screen.getByLabelText("上传分镜图")).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it.each(["", "修好一部旧手机"])("keeps the genre identical in preflight, video launch and same-key recovery %s", async idea => {
  render(<NewFilm initialOptions={options} />);
  fireEvent.click(await screen.findByText("悬疑"));
  fireEvent.click(screen.getByText("心理悬疑"));
  fireEvent.change(screen.getByLabelText("剧情节奏"), { target: { value: "慢热铺垫" } });
  fireEvent.change(screen.getByLabelText("结局方式"), { target: { value: "反转收尾" } });
  fireEvent.change(screen.getByLabelText("故事灵感"), { target: { value: idea } });
  fireEvent.click(screen.getByText("AI 自动生成"));
  await screen.findByText(/未收到完整回执/);
  expect(writes[0]!.body).toEqual(writes[2]!.body);
  expect(writes[0]!.body.idea).toContain("剧本类型：悬疑。细分题材：心理悬疑。剧情节奏：慢热铺垫。结局方式：反转收尾。");
  expect(writes[0]!.body.idea).toContain(idea);
  expect(writes[1]!.body.premise).toBe(idea);
  expect(readNewFilmRequest()?.genre).toBe("悬疑");
  cleanup();
  render(<NewFilm initialOptions={options} />);
  expect(screen.getByRole("button", { name: "悬疑" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(await screen.findByText(/按原请求重试/));
  await waitFor(() => expect(writes).toHaveLength(4));
  expect(writes[3]).toEqual(writes[2]);
});
