// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilmArtifact, FilmMediaObject, FilmProductionRun, FilmProductionStart, FilmVideoPrompt, FilmVideoUpload } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmMakeArtifact } from "@ai-drama/domain";
import { FilmProductionClient, rememberFilmPending } from "../lib/film-production-client";
import { StudioClient } from "../lib/studio-client";
import { FilmProductionWorkspace } from "./film-production-workspace";
import { FilmProductionStartForm } from "./film-production-start";
import { FilmShotWorkspace } from "./film-shot-workspace";
import { FilmVideoReturns } from "./film-video-returns";
import { FilmDelivery } from "./film-delivery";
import { readFilmScreenplay } from "../lib/film-screenplay-edit";
import { filmFixtureArtifact, filmFixtureId, filmFixtureMedia, filmFixtureOptions, filmFixtureRun, FILM_TEST_DATE, FILM_TEST_PROJECT } from "./film-production.test-fixtures";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path.endsWith("/auto-runs/latest")) return json({ run: null });
    if (path.endsWith("/script-workbench")) return json({ project: { id: FILM_TEST_PROJECT }, episodes: [] });
    return json({ enabled: true, authenticated: true, role: "creator", username: "隔离验收" });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

function fixtureClient(config: { empty?: boolean; blocked?: boolean; loseStart?: boolean; initialRun?: FilmProductionRun; startRun?: FilmProductionRun } = {}) {
  let run = config.empty ? null : config.initialRun ?? filmFixtureRun();
  let starts = 0;
  const writes: Array<{ path: string; body: Record<string, unknown>; key: string | null }> = [];
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path.endsWith("/options")) return json({ ...filmFixtureOptions(), ...(config.blocked ? { enabled: false, executorReady: false, blockers: [{ code: "FILM_EXECUTOR_UNAVAILABLE", message: "图像服务尚未配置。" }] } : {}) });
      if (path === `/api/v1/projects/${FILM_TEST_PROJECT}`) return json({ id: FILM_TEST_PROJECT, title: "雨夜便利店 · 隔离验收示例", version: 1 });
      if (path.endsWith("/media")) return json(filmFixtureMedia(run!));
      return json({ run });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push({ path, body, key: new Headers(init?.headers).get("Idempotency-Key") });
    if (path.endsWith("/film-runs")) {
      starts++;
      if (config.loseStart && starts === 1) throw new TypeError("连接中断，回执未收到");
      run = config.startRun ?? filmFixtureRun();
      return json({ run });
    }
    if (path.endsWith("/revisions")) {
      const previous = run!.artifacts.find((artifact) => path.includes(artifact.id))!;
      run = { ...run!, rowVersion: run!.rowVersion + 1, artifacts: [...run!.artifacts, { ...previous, id: filmFixtureId(500), revisionNo: 2, current: false, acceptance: "generated", validation: { status: "not_checked", checks: [] }, content: body.content as Record<string, unknown> }] };
      return json({ run });
    }
    return json({ run });
  });
  return { client: new FilmProductionClient(new StudioClient(fetcher)), writes, fetcher };
}

it("shows the real unavailable reason and never starts a task while capability is blocked", async () => {
  const fixture = fixtureClient({ empty: true, blocked: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  await screen.findByText("图像服务尚未配置。");
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  expect(fixture.writes).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "生成视频" })).toBeNull();
  expect(screen.queryByRole("button", { name: "收起侧栏" })).toBeNull();
});

it("recovers an uncertain start with the same body/key and retains the typed setup", async () => {
  const fixture = fixtureClient({ empty: true, loseStart: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  const idea = await screen.findByRole("textbox", { name: "故事想法" });
  fireEvent.change(idea, { target: { value: "一封来自明天的信。" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "10.00" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  const startButton = screen.getByRole("button", { name: "开始自动制作" });
  expect(Array.from((startButton.closest("form") as HTMLFormElement).elements).filter((e) => "checkValidity" in e && !(e as HTMLInputElement).checkValidity()).map((e) => ({ field: e.closest("label")?.textContent, value: (e as HTMLInputElement).value, validation: (e as HTMLInputElement).validationMessage, stepMismatch: (e as HTMLInputElement).validity.stepMismatch }))).toEqual([]);
  fireEvent.submit(startButton.closest("form")!);
  await screen.findByText(/连接中断，回执未收到/);
  expect(screen.getByRole("textbox", { name: "故事想法" }).getAttribute("value") ?? (idea as HTMLTextAreaElement).value).toBe("一封来自明天的信。");
  fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(2));
  await screen.findByText("自动制作任务已受理。");
  expect(fixture.writes[0]?.key).toBe(fixture.writes[1]?.key);
  expect(fixture.writes[0]?.body).toEqual(fixture.writes[1]?.body);
  expect(screen.queryByRole("region", { name: "请求待核实" })).toBeNull();
});

it.each(["16:9", "1:1"] as const)("keeps an unsupported %s draft unchanged until an explicit supported selection", async ratio => {
  const fixture = fixtureClient({ empty: true }), draft = filmFixtureRun().input;
  draft.settings.aspectRatio = ratio;
  const key = `ads-workbench-draft:film:start:${FILM_TEST_PROJECT}`;
  sessionStorage.setItem(key, JSON.stringify(draft));
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  const select = await screen.findByRole("combobox", { name: "画幅" }) as HTMLSelectElement;
  expect(select.value).toBe(ratio);
  expect(JSON.parse(sessionStorage.getItem(key)!).settings.aspectRatio).toBe(ratio);
  expect(screen.getByText("当前自动制作支持 9:16 竖屏，请改选。")).toBeTruthy();
  expect(Array.from(select.options).filter(option => !option.disabled).map(option => option.value)).toEqual(["9:16"]);
  const start = screen.getByRole("button", { name: "开始自动制作" });
  expect(start.hasAttribute("disabled")).toBe(true);
  fireEvent.submit(start.closest("form")!);
  expect(fixture.writes).toHaveLength(0);
  fireEvent.change(select, { target: { value: "9:16" } });
  expect(screen.queryByText("当前自动制作支持 9:16 竖屏，请改选。")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.click(start);
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body.settings).toMatchObject({ aspectRatio: "9:16" });
});

it.each(["idea", "script"] as const)("preserves an unsupported source aspect and allows a separate %s task after explicit mode selection", async entry => {
  const historical = filmFixtureRun(); historical.input.settings.aspectRatio = "16:9";
  const fixture = fixtureClient({ initialRun: historical });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.click(await screen.findByRole("button", { name: "新建接力任务" }));
  expect((screen.getByRole("combobox", { name: "画幅" }) as HTMLSelectElement).value).toBe("16:9");
  expect(screen.getByText("当前自动制作支持 9:16 竖屏，请从想法或原稿新建。")).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "画幅" }).hasAttribute("disabled")).toBe(true);
  expect(historical.input.settings.aspectRatio).toBe("16:9");
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(true);
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  expect(fixture.writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: entry === "idea" ? /一句话创作/ : /已有完整剧本/ }));
  expect(screen.getByRole("combobox", { name: "画幅" }).hasAttribute("disabled")).toBe(false);
  expect((screen.getByRole("combobox", { name: "画幅" }) as HTMLSelectElement).value).toBe("16:9");
  fireEvent.change(screen.getByRole("combobox", { name: "画幅" }), { target: { value: "9:16" } });
  fireEvent.change(screen.getByRole("textbox", { name: entry === "idea" ? "故事想法" : "完整作者剧本" }), { target: { value: "独立新任务的故事原文。" } });
  if (entry === "script") fireEvent.click(screen.getByRole("checkbox", { name: /我拥有此剧本的使用权限/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ })); fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]!.body).toMatchObject({ entry, settings: { aspectRatio: "9:16" }, sourceArtifacts: [] });
  expect(fixture.writes[0]!.body).not.toHaveProperty("sourceRunId");
  expect(historical.input.settings.aspectRatio).toBe("16:9");
});

it("blocks form submission when the server removes aspect capability after consent without changing the draft", () => {
  const draft = filmFixtureRun().input, onStart = vi.fn(async () => undefined), onChange = vi.fn();
  const props = { value: draft, onChange, onStart, sourceRun: null, busy: false };
  const view = render(<FilmProductionStartForm {...props} options={filmFixtureOptions()} />);
  expect(screen.queryByText(/当前自动制作支持/)).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(false);
  view.rerender(<FilmProductionStartForm {...props} options={{ ...filmFixtureOptions(), supportedAspectRatios: [] }} />);
  expect(screen.getByText("暂无可用画幅，请稍后重新读取配置。")).toBeTruthy();
  expect((screen.getByRole("combobox", { name: "画幅" }) as HTMLSelectElement).value).toBe("9:16");
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(true);
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  expect(onStart).not.toHaveBeenCalled(); expect(onChange).not.toHaveBeenCalled();
  view.rerender(<FilmProductionStartForm {...props} options={null} />);
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  expect(onStart).not.toHaveBeenCalled(); expect(onChange).not.toHaveBeenCalled();
});

it("recovers an already-sent horizontal start with its original body and key despite narrower new-start capability", async () => {
  const historical = filmFixtureRun(); historical.input.settings.aspectRatio = "16:9";
  const fixture = fixtureClient({ initialRun: historical, startRun: historical });
  const pending = fixture.client.startRequest(FILM_TEST_PROJECT, historical.input);
  rememberFilmPending(sessionStorage, pending);
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  await screen.findByText("上次请求的结果尚未确认");
  fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]).toMatchObject({ body: pending.body, key: pending.key });
  expect(fixture.writes[0]?.body.settings).toMatchObject({ aspectRatio: "16:9" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "请求待核实" })).toBeNull());
  expect(historical.input.settings.aspectRatio).toBe("16:9");
});

it("omits an abandoned author script when switching to an idea and submitting the visible story", async () => {
  const fixture = fixtureClient({ empty: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.click(await screen.findByRole("button", { name: /已有完整剧本/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "完整作者剧本" }), { target: { value: "已经放弃的旧剧本：地下城里寻找王冠。" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我拥有此剧本/ }));
  fireEvent.click(screen.getByRole("button", { name: /一句话创作/ }));
  const idea = "全新的故事：一位退休厨师在海边开了间书店。";
  fireEvent.change(screen.getByRole("textbox", { name: "故事想法" }), { target: { value: idea } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "10.00" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body).toMatchObject({ entry: "idea", idea, sourceArtifacts: [] });
  expect(fixture.writes[0]?.body).not.toHaveProperty("authorScript");
  expect(fixture.writes[0]?.body).not.toHaveProperty("sourceRunId");
});

it("does not resurrect an abandoned script or rights consent when returning to script mode", async () => {
  const fixture = fixtureClient({ empty: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.change(await screen.findByRole("textbox", { name: "故事想法" }), { target: { value: "保留可见的故事想法" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "12.00" } });
  fireEvent.click(screen.getByRole("button", { name: /已有完整剧本/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "完整作者剧本" }), { target: { value: "待放弃的原稿" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我拥有此剧本/ }));
  // Clicking the already selected entry must not discard the currently visible input or its confirmation.
  fireEvent.click(screen.getByRole("button", { name: /已有完整剧本/ }));
  expect((screen.getByRole("textbox", { name: "完整作者剧本" }) as HTMLTextAreaElement).value).toBe("待放弃的原稿");
  expect((screen.getByRole("checkbox", { name: /我拥有此剧本/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /一句话创作/ }));
  expect((screen.getByRole("textbox", { name: "故事想法" }) as HTMLTextAreaElement).value).toBe("保留可见的故事想法");
  fireEvent.click(screen.getByRole("button", { name: /已有完整剧本/ }));
  expect((screen.getByRole("textbox", { name: "完整作者剧本" }) as HTMLTextAreaElement).value).toBe("");
  expect((screen.getByRole("checkbox", { name: /我拥有此剧本/ }) as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole("spinbutton", { name: "费用上限" }) as HTMLInputElement).value).toBe("12.00");
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(true);
  const freshScript = "  重新粘贴的原稿\n场一：海边，清晨。\n";
  fireEvent.change(screen.getByRole("textbox", { name: "完整作者剧本" }), { target: { value: freshScript } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我拥有此剧本/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body).toMatchObject({ entry: "script", idea: "", authorScript: freshScript });
});

it("omits inactive source fields at submit even when restoring an old mixed-mode browser draft", async () => {
  const fixture = fixtureClient({ empty: true }), source = filmFixtureRun();
  const idea = "恢复后当前可见的新想法";
  sessionStorage.setItem(`ads-workbench-draft:film:start:${FILM_TEST_PROJECT}`, JSON.stringify({ ...source.input, entry: "idea", idea,
    authorScript: "旧版本残留的隐藏原稿", sourceRunId: source.id,
    sourceArtifacts: [{ artifactId: source.artifacts[0]!.id, contentHash: source.artifacts[0]!.contentHash }] }));
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  expect((await screen.findByRole("textbox", { name: "故事想法" }) as HTMLTextAreaElement).value).toBe(idea);
  // No field change sanitizes the draft before this submit; the final payload guard must handle it itself.
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body).toMatchObject({ entry: "idea", idea, sourceArtifacts: [] });
  expect(fixture.writes[0]?.body).not.toHaveProperty("authorScript");
  expect(fixture.writes[0]?.body).not.toHaveProperty("sourceRunId");
});

it.each(["continue", "rework"] as const)("preserves the visible %s objective and selected sources in the start request", async entry => {
  const source = filmFixtureRun(), fixture = fixtureClient({ initialRun: source });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.click(await screen.findByRole("button", { name: "新建接力任务" }));
  fireEvent.click(screen.getByRole("button", { name: entry === "continue" ? /继续已有成果/ : /局部优化/ }));
  const instruction = "保留人物和结局，只把第一集对白改得更克制。";
  fireEvent.change(screen.getByRole("textbox", { name: "本次目标" }), { target: { value: instruction } });
  fireEvent.click(screen.getByRole("checkbox", { name: /编剧 · screenplay:1/ }));
  expect((screen.getByRole("textbox", { name: "本次目标" }) as HTMLTextAreaElement).value).toBe(instruction);
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  const artifact = source.artifacts.find(item => item.kind === "screenplay")!;
  expect(fixture.writes[0]?.body).toMatchObject({ entry, idea: instruction, sourceRunId: source.id,
    sourceArtifacts: [{ artifactId: artifact.id, contentHash: artifact.contentHash }],
    scope: entry === "rework" ? artifact.scope : { episodeNos: [], sceneIds: [], shotIds: [] } });
  expect(fixture.writes[0]?.body).not.toHaveProperty("authorScript");
});

const inheritedSettingChanges: Array<{ field: string; entry: "continue" | "rework"; settings: Partial<FilmProductionStart["settings"]>; sourceCount?: number; worldbuilding?: boolean }> = [
  { field: "episodeCount increase", entry: "continue", settings: { episodeCount: 2 } },
  { field: "episodeCount decrease", entry: "rework", sourceCount: 2, settings: { episodeCount: 1 } },
  { field: "episodeSeconds", entry: "continue", settings: { episodeSeconds: 30 } },
  { field: "aspectRatio", entry: "rework", settings: { aspectRatio: "1:1" } },
  { field: "style", entry: "continue", settings: { style: "水彩" } },
  { field: "language", entry: "rework", settings: { language: "en-US" } },
  { field: "imageProvider", entry: "continue", settings: { imageProvider: "other-image" } },
  { field: "visionModel", entry: "rework", settings: { visionModel: "other-vision" } },
  { field: "textModel", entry: "continue", settings: { textModel: "other-text" } },
  { field: "maxCharacters", entry: "rework", settings: { maxCharacters: 9 } },
  { field: "maxScenes", entry: "continue", settings: { maxScenes: 25 } },
  { field: "maxShots", entry: "rework", settings: { maxShots: 101 } },
  { field: "includeWorldbuilding", entry: "continue", settings: {}, worldbuilding: true },
];
it.each(inheritedSettingChanges)("preserves a $entry draft's changed $field until explicit restoration of creative settings", async ({ entry, sourceCount, settings, worldbuilding }) => {
  const source = filmFixtureRun(); source.input.settings.episodeCount = sourceCount ?? 1;
  const artifact = source.artifacts.find(item => item.kind === "screenplay")!;
  const draft: FilmProductionStart = { ...structuredClone(source.input), entry, idea: "保留我填写的目标和独立费用、后期策略。", sourceRunId: source.id,
    sourceArtifacts: [{ artifactId: artifact.id, contentHash: artifact.contentHash }], scope: structuredClone(artifact.scope),
    settings: { ...source.input.settings, ...settings }, policy: { ...source.input.policy, maximumAmount: "15.00", autoAccept: false,
      autoPostprocess: false, audioPolicy: "preserve-original", includeWorldbuilding: worldbuilding ?? source.input.policy.includeWorldbuilding } };
  const original = structuredClone(draft), change = vi.fn(), start = vi.fn(async () => undefined);
  const props = { value: draft, onChange: change, onStart: start, sourceRun: source, options: filmFixtureOptions(), busy: false };
  const view = render(<FilmProductionStartForm {...props} />);
  const count = screen.getByRole("spinbutton", { name: "集数" }) as HTMLInputElement;
  expect(count.value).toBe(String(draft.settings.episodeCount)); expect(count.readOnly).toBe(true);
  expect((screen.getByRole("spinbutton", { name: "单集目标时长（秒）" }) as HTMLInputElement).readOnly).toBe(true);
  expect((screen.getByRole("textbox", { name: "视觉风格" }) as HTMLInputElement).readOnly).toBe(true);
  expect(screen.getByRole("combobox", { name: "画幅" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("checkbox", { name: /需要独立世界观设定/ }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText("当前草稿与来源创作设置不一致。请沿用来源设置，或从想法、原稿新建任务。")).toBeTruthy();
  const submit = screen.getByRole("button", { name: "开始自动制作" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(count, { target: { value: "9" } }); fireEvent.submit(submit.closest("form")!);
  expect(change).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled(); expect(draft).toEqual(original);
  fireEvent.click(screen.getByRole("button", { name: "沿用来源创作设置" }));
  const restored = { ...original, settings: { ...source.input.settings }, policy: { ...original.policy, includeWorldbuilding: source.input.policy.includeWorldbuilding } };
  expect(change).toHaveBeenCalledExactlyOnceWith(restored);
  view.rerender(<FilmProductionStartForm {...props} value={restored} />);
  expect((screen.getByRole("spinbutton", { name: "集数" }) as HTMLInputElement).value).toBe(String(source.input.settings.episodeCount));
  expect(screen.queryByRole("button", { name: "沿用来源创作设置" })).toBeNull();
  expect((screen.getByRole("checkbox", { name: /我确认上述范围/ }) as HTMLInputElement).checked).toBe(false);
  expect(submit.hasAttribute("disabled")).toBe(true); fireEvent.click(submit); expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ })); fireEvent.click(submit);
  await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(restored));
});

it.each(["missing", "different"] as const)("does not start an inherited draft while its source task is %s", reason => {
  const source = filmFixtureRun(), artifact = source.artifacts[0]!, change = vi.fn(), start = vi.fn(async () => undefined);
  const draft = { ...source.input, entry: "continue" as const, sourceRunId: reason === "different" ? filmFixtureId(934) : source.id,
    sourceArtifacts: [{ artifactId: artifact.id, contentHash: artifact.contentHash }] };
  render(<FilmProductionStartForm value={draft} sourceRun={reason === "missing" ? null : source} options={filmFixtureOptions()} busy={false} onChange={change} onStart={start} />);
  expect(screen.getByText("尚未确认来源任务的创作设置，请重新选择已有成果。")).toBeTruthy();
  const button = screen.getByRole("button", { name: "开始自动制作" });
  expect(button.hasAttribute("disabled")).toBe(true); fireEvent.submit(button.closest("form")!);
  expect(change).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "沿用来源创作设置" })).toBeNull();
});

it("compares inherited settings after schema defaults and key ordering are normalized", () => {
  const source = filmFixtureRun(), artifact = source.artifacts[0]!, settings = { ...source.input.settings };
  delete (settings as Partial<typeof settings>).language; delete (settings as Partial<typeof settings>).maxCharacters;
  const draft = { ...source.input, entry: "continue" as const, sourceRunId: source.id,
    sourceArtifacts: [{ artifactId: artifact.id, contentHash: artifact.contentHash }], settings: Object.fromEntries(Object.entries(settings).reverse()) as typeof settings };
  render(<FilmProductionStartForm value={draft} sourceRun={source} options={filmFixtureOptions()} busy={false} onChange={vi.fn()} onStart={async () => undefined} />);
  expect(screen.queryByRole("button", { name: "沿用来源创作设置" })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(false);
});

it.each(["idea", "script"] as const)("keeps creative settings editable for an independent %s task", entry => {
  const change = vi.fn(), draft = { ...filmFixtureRun().input, entry };
  render(<FilmProductionStartForm value={draft} sourceRun={null} options={filmFixtureOptions()} busy={false} onChange={change} onStart={async () => undefined} />);
  const input = screen.getByRole("spinbutton", { name: "集数" }) as HTMLInputElement;
  expect(input.readOnly).toBe(false); fireEvent.change(input, { target: { value: "3" } });
  expect(change).toHaveBeenCalledOnce(); expect(change.mock.calls[0]![0].settings.episodeCount).toBe(3);
  expect((screen.getByRole("spinbutton", { name: "单集目标时长（秒）" }) as HTMLInputElement).readOnly).toBe(false);
  expect((screen.getByRole("textbox", { name: "视觉风格" }) as HTMLInputElement).readOnly).toBe(false);
  expect(screen.getByRole("combobox", { name: "画幅" }).hasAttribute("disabled")).toBe(false);
  const world = screen.getByRole("checkbox", { name: /需要独立世界观设定/ });
  expect(world.hasAttribute("disabled")).toBe(false); fireEvent.click(world);
  expect(change.mock.calls.at(-1)![0].policy.includeWorldbuilding).toBe(true);
});

it.each(["continue", "rework"] as const)("replays an uncertain %s creation with its original differing episode count and key", async entry => {
  const source = filmFixtureRun(), replay = filmFixtureRun(), artifact = source.artifacts.find(item => item.kind === "screenplay")!;
  replay.id = filmFixtureId(935); replay.input = { ...replay.input, entry, sourceRunId: source.id,
    sourceArtifacts: [{ artifactId: artifact.id, contentHash: artifact.contentHash }], scope: structuredClone(artifact.scope), settings: { ...replay.input.settings, episodeCount: 2 } };
  const f = fixtureClient({ initialRun: source, startRun: replay }), pending = f.client.startRequest(FILM_TEST_PROJECT, replay.input);
  const originalBody = structuredClone(pending.body); rememberFilmPending(sessionStorage, pending);
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={f.client} />);
  fireEvent.click(await screen.findByRole("button", { name: "核实原请求" }));
  await waitFor(() => expect(f.writes).toHaveLength(1));
  expect(f.writes[0]).toMatchObject({ body: originalBody, key: pending.key });
  expect(f.writes[0]!.body.settings).toMatchObject({ episodeCount: 2 });
  await waitFor(() => expect(screen.queryByRole("region", { name: "请求待核实" })).toBeNull());
  expect(pending.body).toEqual(originalBody); expect(source.input.settings.episodeCount).toBe(1);
});

it("saves authoritative scene changes and derived prose in one candidate without implicitly adopting it", async () => {
  const fixture = fixtureClient();
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} initialView="script" />);
  await screen.findByText(/第1集 · 雨夜来信/);
  fireEvent.click(screen.getByRole("button", { name: "编辑正文" }));
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场可拍动作" }), { target: { value: "林晚把信放入口袋，转身面对陈默。" } });
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场对白 1" }), { target: { value: "我知道你会来。" } });
  fireEvent.click(screen.getByRole("button", { name: "保存新候选" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  await screen.findByRole("button", { name: "采用此版本" });
  const original = readFilmScreenplay(filmFixtureRun().artifacts.find(artifact => artifact.kind === "screenplay")!.content)!;
  const saved = readFilmScreenplay(fixture.writes[0]!.body.content as Record<string, unknown>)!;
  expect(fixture.writes[0]?.body).toMatchObject({ expectedVersion: 8 });
  expect(saved.scenes[0]).toMatchObject({ sceneId: original.scenes[0]!.sceneId, heading: original.scenes[0]!.heading, ending: original.scenes[0]!.ending,
    action: "林晚把信放入口袋，转身面对陈默。", dialogue: [{ lineId: "L01", characterId: "LINWAN", text: "我知道你会来。" }] });
  expect(saved.scenes[1]).toEqual(original.scenes[1]);
  expect(saved.body).toContain("林晚把信放入口袋，转身面对陈默。");
  expect(saved.body).toContain("林晚：我知道你会来。");
  expect(saved.body).not.toContain("这么晚了，会是谁？");
  expect(fixture.writes[0]?.path).toMatch(/\/revisions$/);
  expect(screen.getByRole("button", { name: "采用此版本" }).hasAttribute("disabled")).toBe(true);
});

it.each([
  { stage: "synopsis", kind: "synopsis", label: "概念" },
  { stage: "characters", kind: "characters", label: "角色" },
  { stage: "worldbuilding", kind: "worldbuilding", label: "世界观" },
  { stage: "assets", kind: "asset_catalog", label: "资产" },
] as const)("explicitly reworks all configured episodes for a shared $kind through its labeled button", async ({ stage, kind, label }) => {
  const run = filmFixtureRun(); run.input.settings.episodeCount = 3; run.currentStage = stage; run.state = "PAUSED";
  const artifact = run.artifacts.find(item => item.stage === stage)!;
  artifact.kind = kind; artifact.key = kind; artifact.scope = { episodeNos: [], sceneIds: [], shotIds: [] };
  const fixture = fixtureClient({ initialRun: run });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  const button = await screen.findByRole("button", { name: `重做全部 3 集的${label}` });
  expect(screen.getByText("此成果由本任务全部 3 集共用，将生成新候选并保留历史版本。调用计入本次预算。")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "修改意见" }), { target: { value: "统一强化三集的悬念。" } });
  expect(button.hasAttribute("disabled")).toBe(false);
  fireEvent.click(button);
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]).toMatchObject({ path: `/api/v1/projects/${run.projectId}/film-runs/${run.id}/rework`, body: {
    expectedVersion: run.rowVersion, stage, instruction: "统一强化三集的悬念。", scope: { episodeNos: [1, 2, 3], sceneIds: [], shotIds: [] },
  } });
  expect(artifact.scope).toEqual({ episodeNos: [], sceneIds: [], shotIds: [] });
});

it("preserves an explicit artifact scope instead of expanding a shared kind to all episodes", async () => {
  const run = filmFixtureRun(); run.input.settings.episodeCount = 3; run.currentStage = "characters"; run.state = "PAUSED";
  const artifact = run.artifacts.find(item => item.stage === "characters")!;
  const scope = { episodeNos: [2], sceneIds: ["S02"], shotIds: ["S02-SH01"] };
  artifact.scope = scope;
  const fixture = fixtureClient({ initialRun: run });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  const button = await screen.findByRole("button", { name: "按意见重做本阶段" });
  fireEvent.change(screen.getByRole("textbox", { name: "修改意见" }), { target: { value: "只调整这段的角色动机。" } });
  fireEvent.click(button);
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body).toEqual({ expectedVersion: run.rowVersion, stage: "characters", instruction: "只调整这段的角色动机。", scope });
  expect(screen.queryByRole("button", { name: /^重做全部/ })).toBeNull();
});

it("does not invent a range for an unscoped artifact outside the shared-stage allowlist", async () => {
  const run = filmFixtureRun(); run.currentStage = "assets"; run.state = "PAUSED";
  const artifact = run.artifacts.find(item => item.stage === "assets")!;
  artifact.kind = "asset_image"; artifact.scope = { episodeNos: [], sceneIds: [], shotIds: [] };
  const fixture = fixtureClient({ initialRun: run });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  await screen.findByText("此成果缺少可定位的集、场或镜头范围，暂不能重做。");
  fireEvent.change(screen.getByRole("textbox", { name: "修改意见" }), { target: { value: "重做这张图。" } });
  const button = screen.getByRole("button", { name: "按意见重做本阶段" });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(fixture.writes).toHaveLength(0);
});

it("keeps the unscoped author original read-only without exposing all-episode rework", async () => {
  const run = filmFixtureRun(); run.currentStage = "screenplay"; run.state = "PAUSED";
  const author = run.artifacts.find(item => item.stage === "screenplay")!;
  author.kind = "author_script"; author.key = "author-script"; author.source = "author";
  author.scope = { episodeNos: [], sceneIds: [], shotIds: [] };
  const fixture = fixtureClient({ initialRun: run });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  await screen.findByText("作者原稿已完整保留，仅供查阅。请在有明确集、场范围的编剧成果中生成独立候选版本。");
  expect(screen.queryByRole("button", { name: "编辑正文" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^重做全部/ })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "修改意见" }), { target: { value: "不能把原稿推定为全项目范围。" } });
  const button = screen.getByRole("button", { name: "按意见重做本阶段" });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(fixture.writes).toHaveLength(0);
});

it("retains a prompt draft after its image changes and blocks copying/saving stale text", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), save = vi.fn(async () => true), regenerate = vi.fn(async () => true), download = vi.fn(async () => {});
  const view = render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={save} onRegenerate={regenerate} onDownload={download} />);
  const input = screen.getByRole("textbox", { name: "视频提示词正文" });
  fireEvent.change(input, { target: { value: "手动编辑，保持人物背影。" } });
  const changed = structuredClone(media);
  changed.shots[0]!.frame!.artifactId = filmFixtureId(600);
  changed.shots[0]!.prompt!.stale = true;
  changed.shots[0]!.state = "stale";
  view.rerender(<FilmShotWorkspace run={{ ...run, rowVersion: 9 }} media={changed} busy={false} onSave={save} onRegenerate={regenerate} onDownload={download} />);
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe("手动编辑，保持人物背影。");
  expect(screen.getByRole("button", { name: "保存提示词版本" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every((button) => button.hasAttribute("disabled"))).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("saves the same dirty prompt against a worker's newer run version when its exact sources are unchanged", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run);
  let serverVersion = run.rowVersion;
  const save = vi.fn(async (_shot: unknown, _text: string, expectedVersion: number) => expectedVersion === serverVersion);
  const props = { busy: false, onSave: save, onRegenerate: async () => true, onDownload: async () => {} };
  const view = render(<FilmShotWorkspace run={run} media={media} {...props} />);
  const draft = "保留我的动作描述，镜头缓慢推近。";
  fireEvent.change(screen.getByRole("textbox", { name: "视频提示词正文" }), { target: { value: draft } });
  const updated = structuredClone(media); serverVersion++;
  updated.runVersion = serverVersion;
  updated.shots[1]!.prompt!.artifactId = filmFixtureId(610);
  updated.shots[1]!.prompt!.value.text = "worker 完成另一镜的提示词";
  view.rerender(<FilmShotWorkspace run={{ ...run, rowVersion: serverVersion }} media={updated} {...props} />);
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe(draft);
  fireEvent.click(screen.getByRole("button", { name: "保存提示词版本" }));
  await screen.findByText("已保存提示词版本，采用状态以当前服务器记录为准。");
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(updated.shots[0], draft, serverVersion);
});

it("keeps a dirty draft on its old source when a new ready prompt arrives until explicit reload", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), save = vi.fn(async () => true);
  const props = { busy: false, onSave: save, onRegenerate: async () => true, onDownload: async () => {} };
  const view = render(<FilmShotWorkspace run={run} media={media} {...props} />);
  const draft = "仍需保留的人工编辑";
  fireEvent.change(screen.getByRole("textbox", { name: "视频提示词正文" }), { target: { value: draft } });
  const newer = structuredClone(media); newer.runVersion = run.rowVersion + 1;
  newer.shots[0]!.prompt!.artifactId = filmFixtureId(611);
  newer.shots[0]!.prompt!.value.text = "服务器新采用的提示词";
  view.rerender(<FilmShotWorkspace run={{ ...run, rowVersion: newer.runVersion }} media={newer} {...props} />);
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe(draft);
  expect(screen.getByRole("button", { name: "保存提示词版本" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "保存提示词版本" }));
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "放弃旧编辑，读取新版本" }));
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe("服务器新采用的提示词");
  fireEvent.change(screen.getByRole("textbox", { name: "视频提示词正文" }), { target: { value: "基于新版本继续修改" } });
  fireEvent.click(screen.getByRole("button", { name: "保存提示词版本" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledWith(newer.shots[0], "基于新版本继续修改", newer.runVersion);
});

it("does not overwrite a recovered dirty draft's source before detecting a newer prompt", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), shot = media.shots[0]!, save = vi.fn(async () => true);
  sessionStorage.setItem(`ads-workbench-draft:film:prompt:${run.id}:${shot.shot.shotId}`, JSON.stringify({ text: "恢复后仍要保留的旧稿", baseline: {
    frameId: shot.frame!.artifactId, frameHash: shot.frame!.object.checksumSha256, promptId: shot.prompt!.artifactId, version: run.rowVersion,
  } }));
  shot.prompt!.artifactId = filmFixtureId(612); shot.prompt!.value.text = "服务器已更新";
  media.runVersion = run.rowVersion + 1;
  render(<FilmShotWorkspace run={{ ...run, rowVersion: media.runVersion }} media={media} busy={false} onSave={save} onRegenerate={async () => true} onDownload={async () => {}} />);
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe("恢复后仍要保留的旧稿");
  expect(screen.getByRole("button", { name: "保存提示词版本" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "放弃旧编辑，读取新版本" })).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
});

it("separates transfer from validation and queries the same upload on completion retry", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), client = new FilmProductionClient();
  const upload: FilmVideoUpload = { id: filmFixtureId(700), runId: run.id, packageArtifactId: media.packages[0]!.artifactId, unitId: media.packages[0]!.manifest.units[0]!.unitId, fileName: "scene-1.mp4", byteSize: 32, receivedBytes: 32, contentType: "video/mp4", state: "UPLOADED", error: null, probe: null, videoArtifactId: null, createdAt: FILM_TEST_DATE, expiresAt: FILM_TEST_DATE };
  const create = vi.spyOn(client, "createVideoUpload").mockResolvedValue({ ...upload, state: "CREATED", receivedBytes: 0 });
  const transfer = vi.spyOn(client, "putVideoObject").mockResolvedValue();
  const complete = vi.spyOn(client, "completeVideoUpload").mockResolvedValueOnce(upload).mockResolvedValueOnce({ ...upload, state: "READY", videoArtifactId: filmFixtureId(701) });
  render(<FilmVideoReturns run={run} media={media} client={client} blocked={false} onRefresh={async () => {}} onDownload={async () => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "上传视频" }));
  expect(within(screen.getByRole("combobox", { name: "覆盖镜头" })).getAllByRole("option")[0]?.textContent).toContain("2 镜");
  const file = new File([new Uint8Array(32)], "scene-1.mp4", { type: "video/mp4" });
  fireEvent.change(screen.getByLabelText("选择回传视频"), { target: { files: [file] } });
  fireEvent.click(screen.getByRole("button", { name: "开始上传" }));
  await screen.findByText("传输完成，待校验");
  expect(screen.getByText("0 / 3 镜已就绪")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "核实视频校验" }));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
  expect(create).toHaveBeenCalledTimes(1);
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(complete.mock.calls[0]).toEqual(complete.mock.calls[1]);
  expect(screen.queryByRole("dialog", { name: "回传镜头视频" })).toBeNull();
});

it("requires separate informed consent for unpriced calls and never silently drops an amount cap", async () => {
  const fixture = fixtureClient({ empty: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.change(await screen.findByRole("textbox", { name: "故事想法" }), { target: { value: "一封来自明天的信。" } });
  expect((screen.getByRole("combobox", { name: "费用控制方式" }) as HTMLSelectElement).value).toBe("amount");
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "12.00" } });
  fireEvent.change(screen.getByRole("combobox", { name: "费用控制方式" }), { target: { value: "calls" } });
  expect((screen.getByRole("checkbox", { name: /我同意按调用次数执行/ }) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  await screen.findByText("请明确确认按调用次数执行，费用未知且本次不设金额上限。");
  expect(fixture.writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("checkbox", { name: /我同意按调用次数执行/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body.policy).toMatchObject({ allowUnpricedCalls: true, maxCalls: 40 });
  expect(fixture.writes[0]?.body.policy).not.toHaveProperty("maximumAmount");
});

it("traps upload dialog focus and returns it to the opener on Escape", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run);
  render(<FilmVideoReturns run={run} media={media} client={new FilmProductionClient()} blocked={false} onRefresh={async () => {}} onDownload={async () => {}} />);
  const opener = screen.getByRole("button", { name: "上传视频" });
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog", { name: "回传镜头视频" });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "关闭上传窗口" }));
  fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(within(dialog).getByLabelText("选择回传视频"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(opener.closest("[inert]")).toBeNull();
});

it("previews an unadopted frame without offering the old frame's prompt or export", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), shot = media.shots[0]!;
  const original = { ...filmFixtureArtifact("cinedance", 100, ""), kind: "frame", key: `frame:${shot.shot.shotId}`, content: { object: shot.frame!.object } };
  const candidate = { ...original, id: filmFixtureId(800), revisionNo: 2, current: false, acceptance: "validated" as const };
  run.artifacts.push(original, candidate);
  const accept = vi.fn(async () => true);
  render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={async () => true} onRegenerate={async () => true} onDownload={async () => {}} onAccept={accept} />);
  fireEvent.change(screen.getByRole("combobox", { name: "分镜图版本" }), { target: { value: candidate.id } });
  expect(screen.getByRole("img", { name: "镜头 1 的分镜图候选" }).getAttribute("src")).toContain(candidate.id);
  expect(screen.queryByRole("button", { name: "复制视频提示词" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every((button) => button.hasAttribute("disabled"))).toBe(true);
  expect(original.current).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "采用这张分镜图" }));
  expect(accept).toHaveBeenCalledWith(candidate);
});

it("offers explicit adoption for a prompt candidate bound to the current frame", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), shot = media.shots[0]!;
  const candidate = { ...filmFixtureArtifact("cinedance", 810, ""), kind: "video_prompt", key: `video_prompt:${shot.shot.shotId}`, current: false, acceptance: "validated" as const, content: { ...shot.prompt!.value, text: "新的人工候选提示词" } };
  run.artifacts.push(candidate); const accept = vi.fn(async () => true);
  render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={async () => true} onRegenerate={async () => true} onDownload={async () => {}} onAccept={accept} />);
  fireEvent.click(screen.getByRole("button", { name: "采用提示词候选" }));
  expect(accept).toHaveBeenCalledWith(candidate);
});

function protectedReplacementFixture(kind: "frame" | "video_prompt") {
  const run = filmFixtureRun(), initialMedia = filmFixtureMedia(run), initialShot = initialMedia.shots[0]!;
  run.input.policy.autoAccept = true;
  const reference = (artifact: FilmArtifact) => ({ artifactId: artifact.id, contentHash: artifact.contentHash });
  const url = (artifact: FilmArtifact) => `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${artifact.id}/content`;
  const validation = { status: "passed" as const, checks: [{ code: "FIXTURE", passed: true, message: "Isolated candidate checks passed" }] };
  const adoptInitial = (artifactKind: string, key: string, id: string, content: Record<string, unknown>, dependencies: FilmArtifact["dependencies"] = []) => {
    const artifact = filmMakeArtifact(run, "cinedance", { kind: artifactKind, key, content, dependencies, validation, source: "external" }, FILM_TEST_DATE);
    artifact.id = id; run.artifacts.push(artifact);
    filmAdoptArtifact(run, id, null, "human_approved", artifact.contentHash, run.actorId, FILM_TEST_DATE);
    return artifact;
  };
  const frame = adoptInitial("frame", `frame:${initialShot.shot.shotId}`, initialShot.frame!.artifactId, { object: initialShot.frame!.object });
  const prompt = adoptInitial("video_prompt", `video_prompt:${initialShot.shot.shotId}`, initialShot.prompt!.artifactId, { ...initialShot.prompt!.value }, [reference(frame)]);
  const pack = adoptInitial("video_package", `video_package:${initialShot.shot.sceneId}`, initialMedia.packages[0]!.artifactId,
    { ...initialMedia.packages[0]!.manifest }, [reference(frame), reference(prompt)]);
  const old = kind === "frame" ? frame : prompt, assetId = filmFixtureId(930), replacementText = "保留人工构图，镜头缓慢推近信封。";
  let candidate: FilmArtifact | null = null;
  const appendCandidate = () => {
    // Match the server acknowledgement: save the checked candidate, preserving the human current and run state.
    candidate = filmMakeArtifact(run, "cinedance", { kind, key: old.key, dependencies: old.dependencies, validation, source: "external",
      content: kind === "frame" ? { object: { ...initialShot.frame!.object, objectKey: "fixture/replacement.png", checksumSha256: "e".repeat(64) }, uploadedAssetId: assetId }
        : { ...initialShot.prompt!.value, text: replacementText } }, FILM_TEST_DATE);
    run.artifacts.push(candidate); run.rowVersion++;
    return candidate;
  };
  const readMedia = () => {
    const media = structuredClone(initialMedia), shot = media.shots[0]!;
    media.runVersion = run.rowVersion; media.runState = run.state;
    const activeFrame = run.artifacts.find(artifact => artifact.key === frame.key && artifact.current && !artifact.stale)!;
    const activePrompt = run.artifacts.find(artifact => artifact.key === prompt.key && artifact.current && !artifact.stale);
    shot.frame = { artifactId: activeFrame.id, object: activeFrame.content.object as FilmMediaObject, contentUrl: url(activeFrame), acceptance: activeFrame.acceptance };
    shot.prompt = activePrompt ? { artifactId: activePrompt.id, value: activePrompt.content as FilmVideoPrompt, stale: false, manual: true } : null;
    shot.state = activePrompt ? "ready" : "stale";
    media.packages = media.packages.filter(item => item.artifactId !== pack.id || pack.current);
    return media;
  };
  const writes: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
  const client = new FilmProductionClient(new StudioClient(async (path, init) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path.endsWith("/options")) return json(filmFixtureOptions());
      if (path === `/api/v1/projects/${run.projectId}`) return json({ id: run.projectId, title: "人工采用版本保护", version: 1 });
      if (path.endsWith("/media")) return json(readMedia());
      return json({ run });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>; writes.push({ path, method, body });
    expect(body.expectedVersion).toBe(run.rowVersion);
    if (path.endsWith(`/shots/${initialShot.shot.shotId}/${kind === "frame" ? "frame" : "prompt"}`)) {
      expect(body).toEqual(kind === "frame" ? { expectedVersion: run.rowVersion, assetId }
        : { expectedVersion: run.rowVersion, frameArtifactId: frame.id, frameSha256: initialShot.frame!.object.checksumSha256, text: replacementText });
      appendCandidate();
    } else if (candidate && path.endsWith(`/artifacts/${candidate.id}/accept`)) {
      expect(body).toEqual({ expectedVersion: run.rowVersion, expectedCurrentArtifactId: old.id, contentHash: candidate.contentHash });
      // Use the actual adoption graph: descendants become stale only after this explicit request.
      filmAdoptArtifact(run, candidate.id, old.id, "human_approved", candidate.contentHash, run.actorId, FILM_TEST_DATE);
      run.generation++; run.currentStage = "cinedance"; run.stages.find(stage => stage.key === "cinedance")!.state = "pending";
      run.state = "NEEDS_ATTENTION"; run.blockers = [{ code: "FILM_SOURCE_CHANGED", message: "新版本已采用，点击继续同步受影响的生产成果。", stage: "cinedance" }];
      run.rowVersion++;
    } else throw new Error(`Unexpected write: ${method} ${path}`);
    return json({ run });
  }));
  return { run, frame, prompt, pack, old, assetId, replacementText, initialShot, url, readMedia, appendCandidate, candidate: () => candidate!, client, writes };
}

it.each(["frame", "video_prompt"] as const)("keeps an autoAccept %s replacement separate from the human current until explicit exact adoption", async kind => {
  const f = protectedReplacementFixture(kind), initialVersion = f.run.rowVersion;
  const originalState = { state: f.run.state, currentStage: f.run.currentStage, generation: f.run.generation, blockers: structuredClone(f.run.blockers) };
  await act(async () => { render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} initialView="shots" client={f.client} />); });
  const editor = await screen.findByRole("textbox", { name: "视频提示词正文" });
  expect(screen.getByRole("img", { name: "镜头 1 的分镜图" }).getAttribute("src")).toBe(f.url(f.frame));
  await waitFor(() => expect(screen.getByRole("button", { name: "复制视频提示词" }).hasAttribute("disabled")).toBe(false));
  if (kind === "frame") {
    const upload = vi.spyOn(f.client, "uploadFrameFile").mockResolvedValue(f.assetId);
    const file = new File(["isolated upload fixture"], "replacement.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传分镜图"), { target: { files: [file] } });
    await screen.findByRole("option", { name: "版本 2 · 待采用候选" });
    expect(upload).toHaveBeenCalledExactlyOnceWith(FILM_TEST_PROJECT, file);
  } else {
    fireEvent.change(editor, { target: { value: f.replacementText } });
    expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe(f.replacementText);
    fireEvent.click(screen.getByRole("button", { name: "保存提示词版本" }));
    await waitFor(() => expect(f.writes).toHaveLength(1));
    expect(f.writes[0]!.body).toEqual({ expectedVersion: initialVersion, frameArtifactId: f.frame.id, frameSha256: f.initialShot.frame!.object.checksumSha256, text: f.replacementText });
    await screen.findByText("已保存提示词版本，采用状态以当前服务器记录为准。");
  }
  const candidate = f.candidate();
  await waitFor(() => expect(screen.getByRole("button", { name: "复制视频提示词" }).hasAttribute("disabled")).toBe(false));
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0]).toMatchObject({ method: kind === "frame" ? "POST" : "PUT", body: { expectedVersion: initialVersion } });
  expect({ state: f.run.state, currentStage: f.run.currentStage, generation: f.run.generation, blockers: f.run.blockers }).toEqual(originalState);
  expect(candidate).toMatchObject({ current: false, stale: false, acceptance: "validated", adoption: null });
  expect(f.frame).toMatchObject({ current: true, acceptance: "human_approved", stale: false });
  expect(f.prompt).toMatchObject({ current: true, acceptance: "human_approved", stale: false });
  expect(f.pack).toMatchObject({ current: true, stale: false });
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe(f.initialShot.prompt!.value.text);
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every(button => !button.hasAttribute("disabled"))).toBe(true);
  if (kind === "frame") {
    fireEvent.change(screen.getByRole("combobox", { name: "分镜图版本" }), { target: { value: candidate.id } });
    expect(screen.getByRole("img", { name: "镜头 1 的分镜图候选" }).getAttribute("src")).toBe(f.url(candidate));
    expect(screen.queryByRole("button", { name: "复制视频提示词" })).toBeNull();
  } else {
    const preview = screen.getByRole("region", { name: "待采用的提示词" });
    fireEvent.click(within(preview).getByText("查看候选正文"));
    expect(within(preview).getByText(f.replacementText)).toBeTruthy();
  }
  expect(f.writes).toHaveLength(1); expect(f.old.current).toBe(true); expect(f.pack.stale).toBe(false);
  const accept = screen.getByRole("button", { name: kind === "frame" ? "采用这张分镜图" : "采用提示词候选" });
  expect(accept.hasAttribute("disabled")).toBe(false);
  fireEvent.click(accept);
  await screen.findByText("新版本已采用，点击继续同步受影响的生产成果。");
  await waitFor(() => expect(screen.queryByRole("button", { name: kind === "frame" ? "采用这张分镜图" : "采用提示词候选" })).toBeNull());
  expect(f.writes).toHaveLength(2);
  expect(f.writes[1]).toEqual({ method: "POST", path: `/api/v1/projects/${f.run.projectId}/film-runs/${f.run.id}/artifacts/${candidate.id}/accept`,
    body: { expectedVersion: initialVersion + 1, expectedCurrentArtifactId: f.old.id, contentHash: candidate.contentHash } });
  expect(f.old.current).toBe(false); expect(candidate).toMatchObject({ current: true, acceptance: "human_approved", adoption: { mode: "human" } });
  expect(f.pack).toMatchObject({ current: false, stale: true }); expect(f.run.input.policy.autoAccept).toBe(true);
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every(button => button.hasAttribute("disabled"))).toBe(true);
  if (kind === "frame") {
    expect(screen.getByRole("img", { name: "镜头 1 的分镜图" }).getAttribute("src")).toBe(f.url(candidate));
    expect(screen.queryByRole("textbox", { name: "视频提示词正文" })).toBeNull();
  } else expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe(f.replacementText);
  fireEvent.click(within(screen.getByRole("navigation", { name: "制作导航" })).getByRole("button", { name: "创作流程" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "继续任务" }).hasAttribute("disabled")).toBe(false));
  expect(f.writes).toHaveLength(2); // Viewing/adopting never implicitly submits resume or generation.
});

it.each([
  { kind: "frame", reason: "unchecked" }, { kind: "frame", reason: "stale" },
  { kind: "video_prompt", reason: "unchecked" }, { kind: "video_prompt", reason: "changed-frame" },
] as const)("blocks explicit adoption of an autoAccept $kind candidate when $reason", ({ kind, reason }) => {
  const f = protectedReplacementFixture(kind), candidate = f.appendCandidate(), accept = vi.fn(async () => true);
  if (reason === "unchecked") { candidate.validation.status = "not_checked"; candidate.acceptance = "generated"; }
  if (reason === "stale") candidate.stale = true;
  if (reason === "changed-frame") candidate.content.frameArtifactId = filmFixtureId(931);
  render(<FilmShotWorkspace run={f.run} media={f.readMedia()} busy={false} onSave={async () => true} onRegenerate={async () => true} onDownload={async () => {}} onAccept={accept} />);
  if (kind === "frame") fireEvent.change(screen.getByRole("combobox", { name: "分镜图版本" }), { target: { value: candidate.id } });
  const button = screen.getByRole("button", { name: kind === "frame" ? "采用这张分镜图" : "采用提示词候选" });
  expect(button.hasAttribute("disabled")).toBe(true); fireEvent.click(button);
  expect(accept).not.toHaveBeenCalled(); expect(f.old.current).toBe(true); expect(f.pack.stale).toBe(false);
});

it("keeps a failed quality candidate playable and identifies the measured interval", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), id = filmFixtureId(820);
  media.deliveries.push({ artifactId: id, episodeNo: 1, contentUrl: `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${id}/content`, object: { objectKey: "fixture/delivery.mp4", checksumSha256: "0".repeat(64), byteSize: 200, mimeType: "video/mp4", durationMs: 12000, width: 540, height: 960 }, quality: { status: "FAIL", findings: [{ code: "BLACK", startMs: 1000, endMs: 1800 }] } });
  render(<FilmDelivery run={run} media={media} />);
  expect(screen.getByLabelText("第 1 集候选成片").tagName).toBe("VIDEO");
  expect(screen.getByText("需要人工复核")).toBeTruthy();
  expect(screen.getByText("黑场")).toBeTruthy();
  expect(screen.getByText("1.0–1.8 秒")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /发布/ })).toBeNull();
});
