// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import type { BoardShot, CreatorBoard } from "../lib/creator-board";
import { emptyScript } from "../lib/script-workbench-model";
import { BoardLibrary } from "./board-library";

const projectId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const path = `/projects/${projectId}`;
const people = [{ id: "rider", name: "陈默" }, { id: "manager", name: "赵强" }];
const shot: BoardShot = {
  shotId: "shot", shotRevisionId: "current-shot", episodeId: "e1", episodeNo: 1, ordinal: 3,
  sceneHeading: "站点对质", label: "陈默按住签收单", shotType: "近景", camera: "固定", action: "按住签收单",
  sceneDescription: "办公室", durationLabel: "10 秒", ambience: null, scenePrompt: "", videoPrompt: "",
  imageAssetId: null, imageStatus: "missing", characters: ["陈默", "赵强"], characterOptions: people,
  location: "办公室", lines: people.map((person, index) => ({
    key: person.id, lineId: person.id, lineInputRevisionId: person.id, shotRevisionId: "current-shot", episodeId: "e1",
    speakerId: person.id, speakerName: person.name, delivery: "", text: "台词", assetId: "audio", durationMs: 1000,
    status: index ? "stale" : "ready",
  })),
};
const board: CreatorBoard = { title: "午夜工资单", voiceAvailable: true, voiceNote: null, voices: [],
  shots: [shot], voiceNames: { rider: "沉稳男声" } };
const props = { projectId, selected: shot, board, onShot: vi.fn(), onVoice: vi.fn() };

function revision(content: unknown, id = "current") {
  return { id, content, revisionNo: 3, reviewStatus: "IN_REVIEW", freshnessStatus: "CURRENT" };
}
function episode(no: number, content?: unknown) {
  return { episodeNo: no, id: `e${no}`, title: `分集${no}`, currentScriptRevisionId: content ? "current" : null,
    script: content ? revision(content) : null };
}
const snapshot = { project: { id: projectId }, story: null, episodes: [episode(1)] };
function draft(save = "pending") {
  return { projectId, runId, episodeCount: 1, currentEpisodes: { "episode:1": "revise:1:episode:1" }, stages: [
    { stageKey: "research", output: { text: "市场调研内容" } },
    { stageKey: "bible", state: "completed", output: fixtureAutoBible() },
    { stageKey: "episode:1", state: "completed", output: fixtureAutoEpisode(1, { tag: "初稿内容" }), scriptSave: save },
    { stageKey: "revise:1:episode:1", state: "completed", output: { ...fixtureAutoEpisode(1, { tag: "修订内容" }), changes: [] } },
  ] };
}

function server(routes: Record<string, unknown | (() => Promise<Response>)> = {}) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const key = url.slice("/api/v1".length);
    const values: Record<string, unknown> = {
      [path + "/script-workbench"]: snapshot, [path + "/characters"]: { items: [] },
      [path + "/auto-runs/latest"]: { run: draft() }, ...routes,
    };
    const value = values[key];
    if (init?.method !== "GET" || value === undefined) throw new Error("Unexpected request " + url);
    return typeof value === "function" ? value() : Response.json(value);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("board library", () => {
  it("reads the saved, selected episode before the pending draft and scopes shots and editing to its ID", async () => {
    const fetcher = server({ [path + "/script-workbench"]: { ...snapshot, episodes: [
      episode(1, { text: "第 1 集\u3000夜班\n场 1\u3000内景\u3000站点\u3000夜\n出场：陈默\n△ 按住单子" }), episode(2),
    ] } });
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
    render(<BoardLibrary {...props} view="script" />);
    expect(await screen.findByText("△ 按住单子")).toBeTruthy();
    expect(screen.queryByText(/修订内容/)).toBeNull();
    expect(screen.getByRole("link", { name: "编辑与审核" }).getAttribute("href")).toBe(path + "?focus=script&episode=1");
    fireEvent.click(screen.getByRole("button", { name: /站点 · 内景/ }));
    expect(scroll).toHaveBeenCalledWith({ block: "start" });
    fireEvent.click(screen.getByRole("button", { name: /前往第 1 集镜头 03/ }));
    expect(props.onShot).toHaveBeenCalledWith("current-shot");
    fireEvent.click(screen.getByRole("button", { name: /分集2/ }));
    expect(screen.queryByText("△ 按住单子")).toBeNull();
    expect(screen.getByRole("link", { name: "编写剧本" }).getAttribute("href")).toBe(path + "/script?episode=2");
    expect(screen.queryByRole("button", { name: /前往/ })).toBeNull();
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("reads the current structured script with its own plan, skipping unrelated automatic creation", async () => {
    const plan = {
      brief: { genre: "", audience: "", productionConstraints: "", logline: "", targetEpisodeSeconds: 60, dialogueQuota: 10 },
      bible: { ending: "", openThreads: "", characters: [{ id: "C1", name: "林夏", appearance: "蓝衣", voice: "低声", aliases: "", knownInformation: "" }] },
      outline: { episodes: [] },
    };
    const script = { ...emptyScript("车站"), scenes: [{ id: "scene1", heading: "站台", timeOfDay: "NIGHT", interiorExterior: "EXT",
      characterIds: ["C1"], beats: [{ id: "b", kind: "dialogue", characterId: "C1", text: "车来了。", seconds: 2 }] }] };
    const fetcher = server({ [path + "/script-workbench"]: { ...snapshot,
      story: revision({ workbench: { schema: "script-workbench.v1", plan } }),
      episodes: [episode(1, { workbench: { schema: "script-workbench.v1", script } })],
    } });
    const page = render(<BoardLibrary {...props} view="script" />);
    expect(await screen.findByText("林夏：车来了。")).toBeTruthy();
    expect(screen.getByRole("link", { name: "编辑与审核" }).getAttribute("href")).toBe(path + "/script?episode=1");
    page.rerender(<BoardLibrary {...props} view="cast" board={null} selected={null} />);
    expect(await screen.findByText("蓝衣")).toBeTruthy();
    expect(screen.queryByText(/外卖骑手/)).toBeNull();
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/auto-runs/latest"))).toBe(false);
  });

  it("shows only current unsaved episode text without shots, research, or the previous draft", async () => {
    server({
      [path + "/script-workbench"]: { ...snapshot, story: revision({ text: "待审故事" }) },
      [path + "/auto-runs/latest"]: { run: { ...draft(), storyRevisionId: "current" } },
    });
    render(<BoardLibrary {...props} view="script" board={null} selected={null} />);
    await screen.findByText("自动创作稿 · 未写入剧本");
    expect(document.body.textContent).toContain("修订内容");
    expect(document.body.textContent).not.toMatch(/初稿内容|市场调研内容/);
    expect(screen.getByRole("link", { name: "审核故事" }).getAttribute("href")).toBe(path + "/create?step=story");
    expect(screen.getByRole("link", { name: "查看创作稿" }).getAttribute("href")).toBe(path + "/auto?run=" + runId + "#auto-episodes-title");
    expect(screen.queryByRole("button", { name: /前往/ })).toBeNull();
  });

  it.each(["conflict", "saved"])("does not resurrect a %s original when its script is missing", async status => {
    server({ [path + "/auto-runs/latest"]: { run: draft(status) } });
    render(<BoardLibrary {...props} view="script" />);
    await screen.findByText("这集还没有可读的正文。");
    expect(document.body.textContent).not.toContain("修订内容");
  });

  it("uses exact speaker and revision IDs, suppresses stale audio and keeps roles without shots", async () => {
    server();
    render(<BoardLibrary {...props} view="cast" />);
    await screen.findByText("话少，句子短");
    expect(screen.getByText("沉稳男声")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "试听台词" }));
    expect(props.onVoice).toHaveBeenCalledWith("current-shot", "rider");
    fireEvent.click(screen.getByRole("button", { name: /赵强/ }));
    expect(screen.getByText("掩盖克扣")).toBeTruthy();
    expect(screen.getByRole("button", { name: "试听台词" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /房东/ }));
    expect(screen.getByText("暂无关联镜头。")).toBeTruthy();
    expect(screen.getByRole("link", { name: "查看设定" }).getAttribute("href")).toBe(path + "/auto?run=" + runId + "#auto-bible-title");
  });

  it("prefers the exact saved character revision, keeps duplicate names separate and ignores a late response", async () => {
    const first = { entityId: "rider", name: "陈默", currentRevisionId: "a" };
    const second = { entityId: "double", name: "陈默", currentRevisionId: "b" };
    let complete!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { complete = resolve; });
    server({
      [path + "/auto-runs/latest"]: { run: null },
      [path + "/characters"]: { items: [first], nextCursor: "2+" },
      [path + "/characters?cursor=2%2B"]: { items: [second] },
      [path + "/characters/rider/revisions"]: () => late,
      [path + "/characters/double/revisions"]: { aggregate: second, items: [
        { id: "a", content: { text: "错误版本" } }, { id: "b", content: { text: "第二位陈默" } },
      ] },
    });
    render(<BoardLibrary {...props} view="cast" />);
    await screen.findByText("正在读取角色设定…");
    const list = within(screen.getByRole("region", { name: "角色列表" }));
    fireEvent.click(list.getByRole("button", { name: /陈默.*0 个镜头/ }));
    expect(await screen.findByText("第二位陈默")).toBeTruthy();
    await act(async () => complete(Response.json({ aggregate: first, items: [{ id: "a", content: { text: "第一位陈默" } }] })));
    expect(document.body.textContent).not.toMatch(/错误版本|第一位陈默/);
    expect(screen.getByRole("button", { name: "试听台词" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("link", { name: "编辑角色" }).getAttribute("href")).toBe(path + "?focus=character&character=double");
  });

  it("fails closed and retries a snapshot of a different project", async () => {
    const read = vi.fn().mockResolvedValueOnce(Response.json({ ...snapshot, project: { id: "other" }, episodes: [episode(1, { text: "别的作品" })] }))
      .mockResolvedValueOnce(Response.json({ ...snapshot, episodes: [] }));
    server({ [path + "/script-workbench"]: read });
    render(<BoardLibrary {...props} view="script" />);
    expect((await screen.findByRole("alert")).textContent).toContain("剧本暂时无法读取");
    expect(document.body.textContent).not.toContain("别的作品");
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await screen.findByText("还没有分集。");
  });
});
