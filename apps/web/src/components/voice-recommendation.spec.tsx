// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardLine } from "../lib/creator-board";
import { VoiceRecommendation } from "./voice-recommendation";

const line: BoardLine = {
  key: "line", lineId: "13", lineInputRevisionId: "rev", shotRevisionId: "shot", episodeId: "episode",
  speakerId: "aman", speakerName: "阿满", text: "爸？", delivery: "", assetId: null, durationMs: null, status: "missing",
};
const voices = ["清亮女声", "温柔女声", "浑厚男声", "活泼女声"].map((name, i) => ({
  name, catalogVoiceId: "v" + i, speedMin: 0.7, speedMax: 1.4,
}));
function props() {
  return { line, voices, lines: [], shots: [], projectId: "film", profile: "说话温柔的女孩", onClose: vi.fn(), onChoose: vi.fn() };
}

describe("VoiceRecommendation", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("matches the current project role revision by ID and emits a choice only on confirmation", async () => {
    const input = props();
    const role = { name: "阿满", entityId: "aman", currentRevisionId: "c1" };
    const get = vi.fn(async (url: string) => {
      if (url.endsWith("script-workbench")) return Response.json({ project: { id: "film", writingMode: "series" }, story: null, episodes: [] });
      if (url.endsWith("characters")) return Response.json({ items: [{ ...role, entityId: "other" }, role] });
      if (url.endsWith("/aman/revisions")) return Response.json({ aggregate: role, items: [
        { id: "c0", content: { voice: "男声" } }, { id: "c1", content: { voice: "女孩，讲话温柔" } },
      ] });
      throw new Error("unexpected URL");
    });
    vi.stubGlobal("fetch", get);
    render(<VoiceRecommendation {...input} profile={undefined} />);
    expect(screen.getByText("正在读取角色资料…")).toBeTruthy();
    expect(await screen.findByRole("radio", { checked: true, name: /温柔女声/ })).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    fireEvent.click(screen.getByText("查看全部音色"));
    fireEvent.click(screen.getByRole("radio", { name: /清亮女声/ }));
    expect(input.onChoose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("选择音色"));
    expect(input.onChoose).toHaveBeenCalledWith("v0");
    expect(get).toHaveBeenCalledTimes(3);
  });
  it("keeps offline matching on read failure, disables unavailable samples and safely handles an empty catalog", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const input = props();
    const ui = render(<VoiceRecommendation {...input} profile={undefined} />);
    await screen.findByText(/角色资料读取失败/);
    expect(screen.getByRole("button", { name: "暂无录音清亮女声" }).hasAttribute("disabled")).toBe(true);
    ui.rerender(<VoiceRecommendation {...input} voices={[]} />);
    expect(screen.getByText(/暂无可用音色/)).toBeTruthy();
    expect(screen.getByText("选择音色").hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(input.onClose).toHaveBeenCalledOnce();
    expect(input.onChoose).not.toHaveBeenCalled();
  });
  it("leaves a low-evidence result unselected and restores keyboard focus on cancel", () => {
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const input = props();
    const ui = render(<VoiceRecommendation {...input} profile="" />);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    expect(screen.getByText(/匹配信息不足/)).toBeTruthy();
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(screen.getByText("选择音色").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /活泼女声/ }));
    expect(screen.getByText("选择音色").hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByText("取消"));
    expect(input.onClose).toHaveBeenCalledOnce();
    expect(input.onChoose).not.toHaveBeenCalled();
    ui.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
  it("only plays an available recording or a requested sample and cancels late audio on unmount", async () => {
    const late = Promise.withResolvers<Blob>();
    const onPreview = vi.fn((_id: string, _signal: AbortSignal) => late.promise);
    const recorded: BoardLine = { ...line, status: "ready", assetId: "take", catalogVoiceId: "v1" };
    const ui = render(<VoiceRecommendation {...props()} lines={[recorded]} onPreview={onPreview} />);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "试听温柔女声" }));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "试听清亮女声" }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    expect(onPreview).toHaveBeenCalledWith("v0", expect.any(AbortSignal));
    ui.unmount();
    expect(onPreview.mock.calls[0]?.[1].aborted).toBe(true);
    late.resolve(new Blob(["sample"]));
    await late.promise;
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });
  it("reports failed playback and frees temporary URLs on retry and close", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sample");
    const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("audio"));
    const ui = render(<VoiceRecommendation {...props()} onPreview={async () => new Blob(["sample"])} />);
    fireEvent.click(screen.getByRole("button", { name: "试听清亮女声" }));
    await screen.findByRole("alert");
    expect(release).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "试听清亮女声" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    ui.unmount();
    expect(release).toHaveBeenCalledTimes(2);
  });
});
