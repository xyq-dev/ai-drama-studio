// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardLine } from "../lib/creator-board";
import { synthesizeLocal } from "../lib/local-speech";
import { DubbingGenerate } from "./dubbing-generate";

vi.mock("../lib/local-speech", async original => ({
  ...await original<typeof import("../lib/local-speech")>(),
  synthesizeLocal: vi.fn(),
}));
const synth = vi.mocked(synthesizeLocal);
const wav = new Blob(["offline-fixture"], { type: "audio/wav" });
const cue = (key: string): BoardLine => ({
  key, lineId: key, lineInputRevisionId: "rev-" + key, episodeId: "episode", shotRevisionId: "shot",
  speakerId: "cast", speakerName: "阿满", text: "台词" + key, delivery: "", assetId: null, durationMs: null, status: "missing",
});
const line = cue("1"), other = cue("2");
const option = { voiceId: "kokoro:zf_005", voiceName: "清亮女声", speed: 1.12, hasAudio: false, full: false };
function fixture() {
  return {
    projectId: "project", line, lines: [line, other], available: true,
    settings: vi.fn((_line: BoardLine) => option),
    onGenerated: vi.fn(async (_line: BoardLine, _blob: Blob) => {}), onChanged: vi.fn(), onClose: vi.fn(),
  };
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string) => fireEvent.click(button(name));
function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}

beforeEach(() => { synth.mockReset().mockResolvedValue(wav); });
afterEach(cleanup);
describe("dubbing generation dialog", () => {
  it("opens without starting inference, explains disabled state and blocks a third take", async () => {
    const props = fixture();
    const view = render(<DubbingGenerate {...props} available={false} />);
    expect(screen.getByText(/本地配音暂未启用/)).toBeTruthy();
    expect(screen.queryByText("开始生成本句")).toBeNull();
    props.settings.mockReturnValue({ ...option, full: true, hasAudio: true });
    view.rerender(<DubbingGenerate {...props} />);
    expect(button("开始生成本句").disabled).toBe(true);
    expect(screen.getByText(/请先移除一版/)).toBeTruthy();
    props.settings.mockReturnValue({ ...option, hasAudio: true });
    view.rerender(<DubbingGenerate {...props} />);
    expect(screen.getByText(/保留已有录音/)).toBeTruthy();
    expect(synth).not.toHaveBeenCalled();
    click("开始生成本句");
    await screen.findByText("生成完成");
    expect(synth).toHaveBeenCalledExactlyOnceWith("project", { voiceId: option.voiceId, text: line.text, speed: option.speed }, expect.any(AbortSignal));
    expect(props.onGenerated).toHaveBeenCalledExactlyOnceWith(line, wav);
    click("返回试听");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("deduplicates within the episode, excludes recorded or unusable lines, waits for storage before sending the next", async () => {
    const props = fixture(), storage = defer<void>();
    props.lines.push(other, { ...cue("3"), episodeId: "other" }, { ...cue("4"), assetId: "asset", status: "ready" },
      cue("5"), cue("6"), { ...cue("7"), status: "generating" }, { ...cue("8"), text: "长".repeat(161) });
    props.settings.mockImplementation(item => ({ ...option, voiceId: item.key === "5" ? "" : option.voiceId, hasAudio: item.key === "6" }));
    props.onGenerated.mockImplementationOnce(() => storage.promise);
    render(<DubbingGenerate {...props} />);
    click("本集缺音");
    expect(screen.getByText("已有录音 2 句")).toBeTruthy();
    expect(screen.getByText("另有 3 句将跳过")).toBeTruthy();
    expect(screen.getByText(/请先分配音色/)).toBeTruthy();
    expect(synth).not.toHaveBeenCalled();
    click("开始生成 2 句");
    await waitFor(() => expect(props.onGenerated).toHaveBeenCalledOnce());
    expect(synth).toHaveBeenCalledOnce();
    expect(button("仅本句").disabled).toBe(true);
    await act(async () => storage.resolve());
    await screen.findByText("已保存 2 / 2 句");
    expect(props.onGenerated.mock.calls.map(([item]) => item.key)).toEqual(["1", "2"]);
    expect(props.onChanged).toHaveBeenCalledOnce();
  });

  it("aborts on stop, discards a late response, and resumes only unsaved lines", async () => {
    const props = fixture(), pending = defer<Blob>();
    synth.mockResolvedValueOnce(wav).mockImplementationOnce(() => pending.promise);
    render(<DubbingGenerate {...props} />);
    click("本集缺音");
    click("开始生成 2 句");
    await waitFor(() => expect(synth).toHaveBeenCalledTimes(2));
    click("停止生成");
    expect(synth.mock.calls[1]![2]?.aborted).toBe(true);
    await act(async () => pending.resolve(wav));
    await screen.findByText("已停止");
    expect(props.onGenerated).toHaveBeenCalledOnce();
    click("继续生成 1 句");
    await screen.findByText("生成完成");
    expect(synth.mock.calls.map(([, input]) => "text" in input && input.text)).toEqual(["台词1", "台词2", "台词2"]);
    expect(props.onGenerated).toHaveBeenCalledTimes(2);
  });

  it("stops on failed inference, awaits explicit retry and retries persistence using the same blob", async () => {
    const props = fixture();
    synth.mockRejectedValueOnce(new Error("引擎忙"));
    props.onGenerated.mockRejectedValueOnce(new Error("存储已满"));
    render(<DubbingGenerate {...props} />);
    click("开始生成本句");
    await screen.findByText("引擎忙");
    expect(synth).toHaveBeenCalledOnce();
    click("继续生成 1 句");
    await screen.findByText("存储已满");
    click("重试保存并继续");
    await screen.findByText("生成完成");
    expect(synth).toHaveBeenCalledTimes(2);
    expect(props.onGenerated).toHaveBeenCalledTimes(2);
    expect(props.onGenerated.mock.calls[0]![1]).toBe(props.onGenerated.mock.calls[1]![1]);
  });

  it("does not attach a delayed response to different settings or a different project", async () => {
    const props = fixture(), pending = defer<Blob>(), switched = defer<Blob>();
    synth.mockImplementationOnce(() => pending.promise).mockImplementationOnce(() => switched.promise);
    const view = render(<DubbingGenerate {...props} />);
    click("开始生成本句");
    props.settings.mockReturnValue({ ...option, speed: 0.99 });
    view.rerender(<DubbingGenerate {...props} />);
    await act(async () => pending.resolve(wav));
    await screen.findByText(/已变化/);
    view.rerender(<DubbingGenerate {...props} projectId="two" />);
    click("开始生成本句");
    view.rerender(<DubbingGenerate {...props} projectId="three" />);
    expect(synth.mock.calls[1]![2]?.aborted).toBe(true);
    await act(async () => switched.resolve(wav));
    expect(props.onGenerated).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledOnce();
  });
});
