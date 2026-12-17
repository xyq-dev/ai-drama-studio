// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/studio-client";
import type { BoardLine } from "../lib/creator-board";
import { synthesizeBailian } from "../lib/bailian-speech";
import { DubbingGenerate } from "./dubbing-generate";

vi.mock("../lib/bailian-speech", async original => ({
  ...await original<typeof import("../lib/bailian-speech")>(),
  synthesizeBailian: vi.fn(),
}));
const synth = vi.mocked(synthesizeBailian);
const wav = new Blob(["cloud-fixture"], { type: "audio/wav" });
const cue = (key: string): BoardLine => ({
  key, lineId: key, lineInputRevisionId: "rev-" + key, episodeId: "episode", shotRevisionId: "shot",
  speakerId: "cast", speakerName: "阿满", text: "台词" + key, delivery: "", assetId: null, durationMs: null, status: "missing",
});
const line = cue("1"), other = cue("2");
const option = { voiceId: "longanlingxin_v3.1", voiceName: "龙安灵心", speed: 1.12, instruction: "语气急促", hasAudio: false, full: false };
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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe("dubbing generation dialog", () => {
  it("opens without starting inference, explains disabled state and blocks a third take", async () => {
    const props = fixture();
    const view = render(<DubbingGenerate {...props} available={false} />);
    expect(screen.getByText(/阿里云百炼配音未启用/)).toBeTruthy();
    expect(screen.queryByText("开始生成本句")).toBeNull();
    props.settings.mockReturnValue({ ...option, full: true, hasAudio: true });
    view.rerender(<DubbingGenerate {...props} />);
    expect(button("开始生成本句").disabled).toBe(true);
    expect(screen.getByText(/请先移除一版/)).toBeTruthy();
    props.settings.mockReturnValue({ ...option, hasAudio: true });
    view.rerender(<DubbingGenerate {...props} />);
    expect(screen.getByText(/保留已有录音/)).toBeTruthy();
    expect(synth).not.toHaveBeenCalled();
    expect(screen.getByText("台词共 5 个计费字符")).toBeTruthy();
    expect(screen.getByText("预计费用 <¥0.01")).toBeTruthy();
    expect(screen.getByText(/台词和表演指令发送至阿里云百炼/)).toBeTruthy();
    expect(screen.getByText(/¥1.40/)).toBeTruthy();
    click("开始生成本句");
    await screen.findByText("生成完成");
    expect(synth).toHaveBeenCalledExactlyOnceWith("project",
      { voiceId: option.voiceId, text: line.text, speed: option.speed, instruction: option.instruction, confirmed: true }, expect.any(AbortSignal));
    expect(props.onGenerated).toHaveBeenCalledExactlyOnceWith(line, wav);
    click("返回试听");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("creates one server task for the episode and saves each recording before the next download", async () => {
    const props = fixture(), storage = defer<void>();
    const calls: string[] = [];
    const job = { status: "done", lines: [
      { lineId: "1", status: "done", takeId: "take-1" },
      { lineId: "2", status: "done", takeId: "take-2" },
    ] };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (String(url).includes("/dubbing-takes/")) return new Response(wav, { status: 200, headers: { "Content-Type": "audio/wav" } });
      return new Response(JSON.stringify(job), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    props.lines.push(other, { ...cue("3"), episodeId: "other" }, { ...cue("4"), assetId: "asset", status: "ready" },
      cue("5"), cue("6"), { ...cue("7"), status: "generating" }, { ...cue("8"), text: "长".repeat(161) });
    props.settings.mockImplementation(item => ({ ...option, voiceId: item.key === "5" ? "" : option.voiceId, hasAudio: item.key === "6" }));
    props.onGenerated.mockImplementationOnce(() => storage.promise);
    render(<DubbingGenerate {...props} />);
    click("本集缺音");
    expect(screen.getByText("已有录音 2 句")).toBeTruthy();
    expect(screen.getByText("另有 3 句将跳过")).toBeTruthy();
    expect(screen.getByText("台词共 10 个计费字符")).toBeTruthy();
    expect(screen.getByText(/请先分配音色/)).toBeTruthy();
    expect(synth).not.toHaveBeenCalled();
    click("开始生成 2 句");
    await waitFor(() => expect(props.onGenerated).toHaveBeenCalledOnce());
    expect(calls.filter(call => call.startsWith("POST") && call.endsWith("/dubbing-jobs"))).toHaveLength(1);
    expect(button("仅本句").disabled).toBe(true);
    await act(async () => storage.resolve());
    await screen.findByText("已保存 2 / 2 句");
    expect(props.onGenerated.mock.calls.map(([item]) => item.key)).toEqual(["1", "2"]);
    expect(props.onChanged).toHaveBeenCalledOnce();
    expect(synth).not.toHaveBeenCalled();
  });

  it("cancels the server task and resumes it without creating another", async () => {
    const props = fixture();
    const calls: string[] = [];
    let release: (() => void) | undefined;
    const done = { status: "done", lines: [
      { lineId: "1", status: "done", takeId: "take-1" },
      { lineId: "2", status: "done", takeId: "take-2" },
    ] };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (method === "POST" && String(url).endsWith("/dubbing-jobs")) {
        await new Promise<void>(resolve => { release = resolve; });
        return new Response(JSON.stringify({ status: "cancelled", lines: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).endsWith("/cancel")) { release?.(); return new Response("{}", { status: 200 }); }
      if (method === "POST" && String(url).endsWith("/resume")) return new Response(JSON.stringify(done), { status: 200, headers: { "Content-Type": "application/json" } });
      if (String(url).includes("/dubbing-takes/")) return new Response(wav, { status: 200, headers: { "Content-Type": "audio/wav" } });
      return new Response(JSON.stringify({ status: "running", lines: [{ lineId: "1", status: "pending" }, { lineId: "2", status: "pending" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    render(<DubbingGenerate {...props} />);
    click("本集缺音");
    click("开始生成 2 句");
    await screen.findByText("已保存 0 / 2 句");
    click("停止生成");
    await screen.findByText("已停止");
    expect(calls.some(call => call.includes("/cancel"))).toBe(true);
    click("继续生成 2 句");
    await screen.findByText("生成完成");
    expect(calls.filter(call => call.startsWith("POST") && call.endsWith("/dubbing-jobs"))).toHaveLength(1);
    expect(calls.filter(call => call.endsWith("/resume"))).toHaveLength(1);
    expect(synth).not.toHaveBeenCalled();
  });

  it("stops on failed inference, awaits explicit retry and retries persistence using the same blob", async () => {
    const props = fixture();
    synth.mockRejectedValueOnce(new ApiError(429, "BAILIAN_SPEECH_BUSY", "引擎忙"));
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

  it("requires explicit reauthorization after an ambiguous outcome and blocks duplicate or over-limit submissions", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    synth.mockRejectedValueOnce(new ApiError(502, "BAILIAN_SPEECH_UNKNOWN", "未收到录音"))
      .mockRejectedValueOnce(new ApiError(409, "BAILIAN_SPEECH_DUPLICATE", "请勿重复提交"))
      .mockRejectedValueOnce(new ApiError(429, "BAILIAN_SPEECH_LIMIT", "额度不足"));
    const ui = render(<DubbingGenerate {...fixture()} />);
    click("开始生成本句");
    await screen.findByText("未收到录音");
    click("继续生成 1 句");
    expect(synth).toHaveBeenCalledOnce();
    click("继续生成 1 句");
    await screen.findByText("请勿重复提交");
    expect(button("继续生成 1 句").disabled).toBe(true);
    ui.unmount();
    render(<DubbingGenerate {...fixture()} />);
    click("开始生成本句");
    await screen.findByText("额度不足");
    expect(button("继续生成 1 句").disabled).toBe(true);
    expect(synth).toHaveBeenCalledTimes(3);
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
