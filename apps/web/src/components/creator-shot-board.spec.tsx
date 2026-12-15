// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreatorShotBoard } from "./creator-shot-board";
import type { BoardLine, BoardShot, CreatorBoard } from "../lib/creator-board";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const EP1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const EP2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const SHOT1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const SHOT2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const SHOT3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";
const LINE1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const LINE2 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
const LINE3 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";
const ASSET1 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const ASSET2 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
const IMAGE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";

function spoken(partial: Partial<BoardLine> & Pick<BoardLine, "key" | "shotRevisionId" | "episodeId" | "status">): BoardLine {
  return {
    lineId: partial.key, lineInputRevisionId: partial.key, speakerId: "lin", speakerName: "林夏", delivery: "",
    text: "师傅，这封信是谁放的？", assetId: null, durationMs: 2900, ...partial,
  };
}

function shot(partial: Partial<BoardShot> & Pick<BoardShot, "shotRevisionId" | "episodeId" | "episodeNo" | "ordinal">): BoardShot {
  return {
    shotId: partial.shotRevisionId, sceneHeading: "雨夜上车", label: "红色信封", shotType: "近景", camera: "固定",
    action: "她打开红色信封", sceneDescription: "末班车 · 雨夜上车", durationLabel: "10 秒", ambience: null,
    scenePrompt: "雨夜车厢，红色信封", videoPrompt: "雨夜车厢，红色信封，镜头缓推", imageAssetId: null, imageStatus: "missing",
    characters: ["林夏"], location: "末班车", lines: [], ...partial,
  };
}

const board: CreatorBoard = {
  title: "末班车暗号",
  voiceAvailable: true,
  voiceNote: null,
  voices: [
    { catalogVoiceId: "warm", name: "温暖女声", speedMin: 0.8, speedMax: 1.2 },
    { catalogVoiceId: "low", name: "低沉男声", speedMin: 0.8, speedMax: 1.2 },
  ],
  shots: [
    shot({
      shotRevisionId: SHOT1, episodeId: EP1, episodeNo: 1, ordinal: 2, imageAssetId: IMAGE, imageStatus: "ready",
      lines: [
        spoken({ key: LINE1, shotRevisionId: SHOT1, episodeId: EP1, status: "ready", assetId: ASSET1, speakerId: "lin", speakerName: "林夏", catalogVoiceId: "warm" }),
        spoken({ key: LINE2, shotRevisionId: SHOT1, episodeId: EP1, status: "stale", text: "你妈。", speakerId: "driver", speakerName: "司机", durationMs: 2500, catalogVoiceId: "low" }),
      ],
    }),
    shot({
      shotRevisionId: SHOT2, episodeId: EP1, episodeNo: 1, ordinal: 3, sceneHeading: "槐树巷站",
      lines: [spoken({ key: LINE3, shotRevisionId: SHOT2, episodeId: EP1, status: "ready", assetId: ASSET2, text: "车要开了。", speakerId: "lin", speakerName: "林夏" })],
    }),
    shot({ shotRevisionId: SHOT3, episodeId: EP2, episodeNo: 2, ordinal: 1, sceneHeading: "下一集", lines: [
      spoken({ key: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4", shotRevisionId: SHOT3, episodeId: EP2, status: "missing", speakerId: "lin", speakerName: "林夏", text: "第二集对白" }),
    ] }),
  ],
};

function renderBoard(initial = board) {
  return render(createElement(CreatorShotBoard, {
    projectId: PROJECT,
    initial,
    renderVoiceEditor: () => createElement("p", null, "配音确认"),
  }));
}

describe("creator shot board", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => undefined) } });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens the exact scene in the editor, keeps episode boundaries and restores focus after zoom", () => {
    const shots = board.shots.map((shot, i) => ({ ...shot, sceneNo: i + 1, sceneId: "scene-" + i, sceneHeading: "同名场" }));
    renderBoard({ ...board, shots });
    expect(screen.getByRole("link", { name: "视频回传" }).getAttribute("href")).toBe(`/projects/${PROJECT}/film?view=videos`);
    expect(screen.getByRole("link", { name: "成片" }).getAttribute("href")).toBe(`/projects/${PROJECT}/film?view=delivery`);
    const zoom = screen.getByRole("button", { name: "放大图片" });
    fireEvent.click(zoom);
    expect(screen.getByRole("dialog", { name: "大图预览" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(zoom);
    fireEvent.click(screen.getByRole("button", { name: "下一镜" }));
    expect(screen.getByRole("link", { name: "编辑本镜" }).getAttribute("href")).toBe(
      `/projects/${PROJECT}?focus=shot&episode=1&scene=scene-1&shot=${SHOT2}`);
    expect(screen.getByRole("button", { name: "下一镜" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "放大图片" }).hasAttribute("disabled")).toBe(true);
  });

  it("keeps the selected shot across sections and never starts a generation when reading a script", async () => {
    const calls = vi.fn(async () => json({ project: { id: PROJECT, writingMode: "short" }, episodes: [], story: null }));
    vi.stubGlobal("fetch", calls);
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /03 红色信封/ }));
    fireEvent.click(screen.getByRole("button", { name: "剧本" }));
    await screen.findByText("还没有分集。");
    fireEvent.click(screen.getByRole("button", { name: "分镜与配音" }));
    expect(screen.getByRole("button", { name: /03 红色信封/ }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "完整剧本" }));
    const dialog = await screen.findByRole("dialog", { name: "完整剧本" });
    expect(dialog.textContent).toContain("第1集 镜头3 红色信封");
    expect(dialog.textContent).toContain("视频提示词：雨夜车厢");
    expect(calls).toHaveBeenCalledTimes(2);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("keeps the editor after saving a new plan but never carries it across shot revisions", async () => {
    const unassigned = spoken({ key: "unassigned:" + SHOT1, episodeId: EP1, shotRevisionId: SHOT1, status: "unassigned", speakerId: "" });
    const display = (shots: BoardShot[]) => createElement(CreatorShotBoard, {
      projectId: PROJECT,
      load: async () => ({ ...board, shots }),
      renderVoiceEditor: (_shot: BoardShot, line: BoardLine) => createElement("p", null, "配音编辑 " + line.key),
    });
    const current = board.shots[0]!;
    const ui = render(display([{ ...current, lines: [unassigned] }]));
    fireEvent.click(await screen.findByRole("button", { name: "整理对白" }));
    expect(screen.getByText("配音编辑 " + unassigned.key)).toBeTruthy();
    ui.rerender(display([current]));
    expect(await screen.findByText("配音编辑 " + LINE1)).toBeTruthy();
    ui.rerender(display([{ ...current, shotRevisionId: SHOT2, label: "新版镜头" }]));
    await screen.findByRole("heading", { name: "新版镜头" });
    expect(screen.queryByText(/^配音编辑 /)).toBeNull();
  });

  it("plays an existing line, pauses it, and stops it when another line starts", async () => {
    renderBoard();
    const audio = screen.getByLabelText("对白播放器") as HTMLAudioElement;
    fireEvent.click(screen.getByRole("button", { name: "播放 2.9 秒" }));
    expect(audio.getAttribute("src")).toBe(`/api/v1/real-media/assets/${ASSET1}/content`);
    await waitFor(() => expect(screen.getByRole("button", { name: "暂停 2.9 秒" }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "暂停 2.9 秒" }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "继续播放 2.9 秒" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "语音已失效" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /03/ }));
    fireEvent.click(screen.getByRole("button", { name: "播放 2.9 秒" }));
    expect(audio.getAttribute("src")).toBe(`/api/v1/real-media/assets/${ASSET2}/content`);
    expect(screen.queryByText("配音确认")).toBeNull();
  });

  it("continues through the episode and keeps a missing image from pretending to be generated", async () => {
    renderBoard();
    const audio = screen.getByLabelText("对白播放器") as HTMLAudioElement;
    fireEvent.click(screen.getByRole("button", { name: "本集连播" }));
    expect(audio.getAttribute("src")).toContain(ASSET1);
    await screen.findByRole("button", { name: "暂停 2.9 秒" });
    fireEvent.ended(audio);
    expect(audio.getAttribute("src")).toContain(ASSET2);
    fireEvent.click(screen.getByRole("button", { name: /03/ }));
    expect(screen.getByText("剧情图待补。剧本和对白仍保留，这里不会用示例图代替。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "下载图片" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("copies prompts and saves audition preferences for this episode only", () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "复制场景提示词" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("雨夜车厢，红色信封");
    fireEvent.click(screen.getByRole("button", { name: "复制视频提示词" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("雨夜车厢，红色信封，镜头缓推");
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const dialog = screen.getByRole("dialog", { name: "角色配音" });
    fireEvent.click(within(dialog).getByRole("button", { name: "低沉男声" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "记住试听偏好" }));
    expect(within(dialog).getByText("已记住该角色的本集试听偏好。")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    expect(screen.getByRole("button", { name: "低沉男声" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.change(screen.getByRole("combobox", { name: "切换集数" }), { target: { value: SHOT3 } });
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const next = screen.getByRole("dialog", { name: "角色配音" });
    expect(within(next).getByRole("button", { name: "低沉男声" }).getAttribute("aria-pressed")).toBe("false");
    expect(within(next).getByRole("button", { name: "温暖女声" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("offers the creation progress link instead of an inert setup button on an empty project", () => {
    renderBoard({ ...board, shots: [], voiceAvailable: false, voiceNote: "配音服务暂未启用，请联系管理员。" });
    expect(screen.getByRole("button", { name: "配音设置" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("link", { name: "查看创作进度" }).getAttribute("href")).toBe(`/projects/${PROJECT}/auto`);
    expect(screen.queryByText(/对白已保留/)).toBeNull();
  });

  it("keeps existing recordings playable if the service is offline but does not offer a paid retry", () => {
    const voiceNote = "配音服务暂未启用，请联系管理员。";
    renderBoard({ ...board, voices: [], voiceAvailable: false, voiceNote });
    expect(screen.getByText(voiceNote)).toBeTruthy();
    expect(screen.getByRole("button", { name: "播放 2.9 秒" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByRole("button", { name: "重新生成这一句" }).every((item) => item.hasAttribute("disabled"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(voiceNote)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "试听" })).toBeNull();
  });

  it("only previews matching recordings, stops on switching voice and leaves the shot untouched", async () => {
    renderBoard();
    const trigger = screen.getByRole("button", { name: "配音设置" });
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog"));
    const audio = dialog.getByLabelText("音色试听播放器") as HTMLAudioElement;
    fireEvent.change(dialog.getByRole("slider"), { target: { value: "1.2" } });
    fireEvent.click(dialog.getByRole("button", { name: "试听" }));
    await dialog.findByRole("button", { name: "停止试听" });
    expect(audio.getAttribute("src")).toBe(`/api/v1/real-media/assets/${ASSET1}/content`);
    expect(audio.playbackRate).toBe(1.2);
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    fireEvent.click(dialog.getByRole("button", { name: "低沉男声" }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(dialog.getByText(/本集没有这个音色/)).toBeTruthy();
    expect(dialog.getByRole("button", { name: "试听" }).hasAttribute("disabled")).toBe(true);
    expect(dialog.getByLabelText("音色试听播放器").getAttribute("src")).toBeNull();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole("button", { name: /02 红色信封/ }).getAttribute("aria-current")).toBe("true");
  });

  it("links to the official editor for an unassigned shot without claiming an audition or starting generation", () => {
    const line = spoken({ key: "unassigned", shotRevisionId: SHOT1, episodeId: EP1, speakerId: "", status: "unassigned" });
    renderBoard({ ...board, shots: [{ ...board.shots[0]!, lines: [line] }] });
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/还没有分配说话人/)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "试听" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "整理本镜对白" }));
    expect(screen.getByText("配音确认")).toBeTruthy();
    expect(screen.getByText(/换声可能影响其他集/)).toBeTruthy();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("asks before opening the paid voice confirmation", () => {
    renderBoard();
    fireEvent.click(screen.getAllByRole("button", { name: "重新生成这一句" })[0]!);
    expect(screen.queryByText("配音确认")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "继续确认费用" }));
    expect(screen.getByText("配音确认")).toBeTruthy();
  });

  it("locks one shot while filling its video prompt and does not move the result to another shot", async () => {
    let release: (value: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => { release = resolve; });
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      keys.push(String(new Headers(init?.headers).get("Idempotency-Key")));
      return held;
    }));
    const empty = shot({ shotRevisionId: SHOT2, shotId: SHOT2, episodeId: EP1, episodeNo: 1, ordinal: 3, videoPrompt: "" });
    const other = shot({ shotRevisionId: SHOT3, shotId: SHOT3, episodeId: EP1, episodeNo: 1, ordinal: 4, videoPrompt: "" });
    render(createElement(CreatorShotBoard, {
      projectId: PROJECT,
      initial: { ...board, shots: [empty, other] },
      load: async () => { throw new Error("read failed"); },
    }));
    fireEvent.click(screen.getByRole("button", { name: /03/ }));
    const fill = screen.getByRole("button", { name: "补齐视频提示词" });
    fireEvent.click(fill);
    fireEvent.click(fill);
    expect(keys).toHaveLength(1);
    expect((screen.getByRole("button", { name: "正在补齐…" }) as HTMLButtonElement).disabled).toBe(true);
    release(json({ prompt: "镜头缓推，她打开红色信封" }));
    await screen.findByText("视频提示词已补齐");
    expect(screen.getByText("镜头缓推，她打开红色信封")).toBeTruthy();
    await screen.findByText(/重新读取失败/);
    expect(screen.queryByText(/待生成/)).toBeNull();
    expect(screen.queryByText("分镜暂时没有载入")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(keys).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /04/ }));
    expect(screen.queryByText("视频提示词已补齐")).toBeNull();
    expect(screen.getByText(/待生成/)).toBeTruthy();
  });

  it("keeps a later shot's saved prompt when an earlier refresh finishes last", async () => {
    const reads: Array<(value: CreatorBoard) => void> = [];
    let writes = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      writes += 1;
      return json({ prompt: writes === 1 ? "甲镜提示词" : "乙镜提示词", created: true });
    }));
    const first = shot({ shotRevisionId: SHOT2, shotId: SHOT2, episodeId: EP1, episodeNo: 1, ordinal: 3, videoPrompt: "" });
    const second = shot({ shotRevisionId: SHOT3, shotId: SHOT3, episodeId: EP1, episodeNo: 1, ordinal: 4, videoPrompt: "" });
    render(createElement(CreatorShotBoard, {
      projectId: PROJECT,
      initial: { ...board, shots: [first, second] },
      load: () => new Promise<CreatorBoard>((resolve) => { reads.push(resolve); }),
    }));
    fireEvent.click(screen.getByRole("button", { name: /03/ }));
    fireEvent.click(screen.getByRole("button", { name: "补齐视频提示词" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: /04/ }));
    fireEvent.click(screen.getByRole("button", { name: "补齐视频提示词" }));
    await waitFor(() => expect(reads).toHaveLength(2));
    reads[1]!({ ...board, shots: [
      { ...first, videoPrompt: "甲镜提示词" },
      { ...second, videoPrompt: "乙镜提示词" },
    ] });
    reads[0]!({ ...board, shots: [
      { ...first, videoPrompt: "甲镜提示词" },
      { ...second, videoPrompt: "" },
    ] });
    await screen.findByText("乙镜提示词");
    expect(screen.queryByRole("button", { name: "补齐视频提示词" })).toBeNull();
    expect(screen.queryByText(/待生成/)).toBeNull();
  });
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}
