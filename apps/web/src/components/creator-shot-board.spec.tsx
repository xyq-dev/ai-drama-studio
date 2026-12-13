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
        spoken({ key: LINE1, shotRevisionId: SHOT1, episodeId: EP1, status: "ready", assetId: ASSET1, speakerId: "lin", speakerName: "林夏" }),
        spoken({ key: LINE2, shotRevisionId: SHOT1, episodeId: EP1, status: "stale", text: "你妈。", speakerId: "driver", speakerName: "司机", durationMs: 2500 }),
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

function renderBoard() {
  return render(createElement(CreatorShotBoard, {
    projectId: PROJECT,
    initial: board,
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

  it("plays an existing line, pauses it, and stops it when another line starts", async () => {
    renderBoard();
    const audio = screen.getByLabelText("对白播放器") as HTMLAudioElement;
    fireEvent.click(screen.getByRole("button", { name: "播放 2.9 秒" }));
    expect(audio.getAttribute("src")).toBe(`/api/v1/assets/${ASSET1}/content`);
    await waitFor(() => expect(screen.getByRole("button", { name: "暂停 2.9 秒" }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "暂停 2.9 秒" }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "继续播放 2.9 秒" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "语音已失效" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /03/ }));
    fireEvent.click(screen.getByRole("button", { name: "播放 2.9 秒" }));
    expect(audio.getAttribute("src")).toBe(`/api/v1/assets/${ASSET2}/content`);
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

  it("copies prompts and applies a voice to the current episode only", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "复制场景提示词" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("雨夜车厢，红色信封");
    fireEvent.click(screen.getByRole("button", { name: "复制视频提示词" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("雨夜车厢，红色信封，镜头缓推");
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const dialog = screen.getByRole("dialog", { name: "角色配音" });
    fireEvent.click(within(dialog).getByRole("button", { name: "低沉男声" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "应用到本集" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: /第二集|01/ }));
    fireEvent.click(screen.getByRole("button", { name: "配音设置" }));
    const next = screen.getByRole("dialog", { name: "角色配音" });
    expect(within(next).getByRole("button", { name: "低沉男声" }).getAttribute("aria-pressed")).toBe("false");
    expect(within(next).getByRole("button", { name: "温暖女声" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("asks before opening the paid voice confirmation", () => {
    renderBoard();
    fireEvent.click(screen.getAllByRole("button", { name: "重新生成这一句" })[0]!);
    expect(screen.queryByText("配音确认")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "继续确认费用" }));
    expect(screen.getByText("配音确认")).toBeTruthy();
  });
});
