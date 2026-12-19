// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { episodeCuts } from "../lib/film-auto-workbench";
import { defaults } from "../lib/film-edit-plan";
import { FilmEditAssistant } from "./film-edit-assistant";

function setup() {
  const shots = ["雨夜站台", "车站", "林夏回头"].map((title, i) => ({
    shotId: "shot" + i, sceneId: i ? "second" : "first", shotNo: i + 1, episodeNo: 1,
    title, purpose: "开场", durationMs: 5000, imagePrompt: "雨", action: title, camera: "远景",
    environment: "车站", characterIds: [], dialogue: [],
  }));
  const props = {
    cuts: episodeCuts(shots.map(shot => ({ shot, frame: null, prompt: null, video: null, state: "ready",
      planningArtifactId: "plan", scriptArtifactId: "script" })), 1),
    currentId: "shot2", edits: shots.map(shot => defaults(shot.shotId)),
    sources: { current: [], candidates: [], replayable: [], characters: [], voices: [], scripts: [], byId: new Map(), plans: [], speech: [] },
    locks: { voice: false, music: false, sfx: false, video: false, subtitle: true },
    onEdit: vi.fn(), onGenerate: vi.fn(), onHistory: vi.fn(), onListen: vi.fn(), busy: false, disabled: false, hasMusic: false, hasSfx: false,
  } satisfies ComponentProps<typeof FilmEditAssistant>;
  const { rerender } = render(<FilmEditAssistant {...props} />);
  return { ...props, rerender };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("AI 剪辑助手", () => {
  it("应用范围、即时调整、试听、锁定和调用记录", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("checkbox", { name: "智能配音" }));
    expect(props.onEdit).toHaveBeenCalledWith(["shot1", "shot2"], expect.any(Function), "关闭智能配音");
    expect(props.onEdit.mock.calls[0]?.[1](props.edits[1])).toEqual({ voiceGain: 0 });
    click("本集");
    fireEvent.change(screen.getByLabelText("背景音乐设置"), { target: { value: "night" } });
    expect(props.onEdit).toHaveBeenLastCalledWith(["shot0", "shot1", "shot2"], expect.any(Function), "背景音乐 · 雨夜回声");
    expect(screen.queryByRole("option", { name: "导入音乐" })).toBeNull();
    click("试听按画面匹配");
    expect(props.onListen).toHaveBeenCalledWith("auto");
    expect(screen.getByRole("checkbox", { name: "自动字幕" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "调整记录" })[0]!);
    expect(props.onHistory).toHaveBeenCalledOnce();
  });
  it("引用本场镜头、填入常用指令并一次性生成", async () => {
    const props = setup();
    click("引用镜头");
    click(/镜头 02 林夏回头/);
    click("常用指令");
    click("压低雨声，让对白更清晰");
    click("生成剪辑预览");
    await waitFor(() => expect(props.onGenerate).toHaveBeenCalledOnce());
    const [ids, patch] = props.onGenerate.mock.calls[0]!;
    expect(ids).toEqual(["shot2"]);
    expect(patch(props.edits[2])).toEqual({ voiceGain: 115, sfx: "rain", sfxGain: 65, ducking: true });
    expect(props.onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("本地规则匹配");
  });
  it("参数入稿后重试不重复压低音量", async () => {
    const { rerender, ...props } = setup();
    fireEvent.change(screen.getByLabelText("补充剪辑要求"), { target: { value: "调低音乐" } });
    click("生成剪辑预览");
    await waitFor(() => expect(props.onGenerate).toHaveBeenCalledOnce());
    const edits = props.edits.map(shot => ({ ...shot, musicGain: 65 }));
    rerender(<FilmEditAssistant {...props} edits={edits} />);
    click("生成剪辑预览");
    await waitFor(() => expect(props.onGenerate).toHaveBeenCalledTimes(2));
    const [, patch] = props.onGenerate.mock.calls[1]!;
    expect(patch(edits[2])).toEqual({ musicGain: 65 });
  });
  it("保留未识别的输入，未指定指令时直接生成", async () => {
    const props = setup();
    const input = screen.getByLabelText("补充剪辑要求");
    fireEvent.change(input, { target: { value: "删除整集" } });
    click("生成剪辑预览");
    expect((await screen.findByRole("alert")).textContent).toContain("未识别");
    expect((input as HTMLTextAreaElement).value).toBe("删除整集");
    expect(props.onGenerate).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "" } });
    click("当前镜头");
    click("生成剪辑预览");
    await waitFor(() => expect(props.onGenerate).toHaveBeenCalledWith(["shot2"], {}, "按当前设置预览"));
  });
});
