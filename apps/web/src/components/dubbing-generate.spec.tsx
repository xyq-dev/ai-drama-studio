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
    expect(props.onGenerated).toHaveBeenCalledExactlyOnceWith(line, wav, expect.objectContaining({ engine: "bailian", model: expect.any(String), voiceId: option.voiceId }));
    click("返回试听");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("creates one server task for the episode and saves each recording before the next download", async () => {
    const props = fixture(), storage = defer<void>();
    const calls: string[] = [];
    const requests: Array<{ lines: { instruction?: string }[] }> = [];
    const job = { engine: "bailian", model: "tts", status: "done", lines: [
      { episodeId: "episode", lineId: "1", status: "done", takeId: "take-1" },
      { episodeId: "episode", lineId: "2", status: "done", takeId: "take-2" },
    ] };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (String(url).includes("/dubbing-takes/")) return new Response(wav, { status: 200, headers: { "Content-Type": "audio/wav" } });
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ id: JSON.parse(String(init?.body)).idempotencyKey, ...job });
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
    expect(requests[0]?.lines.map(item => item.instruction)).toEqual([option.instruction, option.instruction]);
    expect(props.onGenerated).toHaveBeenCalledWith(line, expect.any(Blob), expect.objectContaining({
      engine: "bailian", model: "tts", voiceId: option.voiceId,
    }), "take-1");
    expect(synth).not.toHaveBeenCalled();
  });

  it("checks cancellation, then asks before resuming unsent paid lines on the same task", async () => {
    const calls: string[] = [];
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    const created = defer<Response>();
    const job = { id: "", engine: "bailian", model: "tts", status: "running", lines: [
      { episodeId: "episode", lineId: "1", status: "failed", text: line.text, billing: "submitted" },
      { episodeId: "episode", lineId: "2", status: "pending", text: other.text, billing: "open" },
    ] };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (method === "POST" && url.endsWith("/dubbing-jobs")) {
        job.id = JSON.parse(String(init?.body)).idempotencyKey;
        return created.promise;
      }
      if (url.endsWith("/cancel")) {
        if (calls.filter(call => call.endsWith("/cancel")).length === 1) {
          return Response.json({ error: { message: "任务仍在执行" } }, { status: 409 });
        }
        job.status = "cancelled";
        return Response.json(job);
      }
      if (url.endsWith("/resume")) {
        expect(JSON.parse(String(init?.body))).toEqual({ confirmed: true });
        return Response.json({ ...job, status: "done", lines: job.lines.map(row => ({ ...row, status: "done" })) });
      }
      return Response.json(job);
    }));
    render(<DubbingGenerate {...fixture()} />);
    click("本集缺音");
    click("开始生成 2 句");
    await screen.findByText("已保存 0 / 2 句");
    click("停止生成");
    await screen.findByText("任务仍在执行");
    expect(screen.queryByText("已停止")).toBeNull();
    click("停止生成");
    await screen.findByText("已停止");
    expect(screen.getByText("台词共 5 个计费字符")).toBeTruthy();
    click("继续生成 2 句");
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/百炼.*tts.*发送 1 句.*费用/)));
    expect(calls.filter(call => call.endsWith("/resume"))).toHaveLength(0);
    click("继续生成 2 句");
    await screen.findByText("生成完成");
    expect(calls.filter(call => call.startsWith("POST") && call.endsWith("/dubbing-jobs"))).toHaveLength(1);
    expect(calls.filter(call => call.endsWith("/resume"))).toHaveLength(1);
    expect(synth).not.toHaveBeenCalled();
  });

  it("honours the studio limit and preview switch for the displayed quote and actual submission", async () => {
    const submit = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ id: body.idempotencyKey, status: "done", engine: "bailian", model: "tts",
        lines: body.lines.map((row: object) => ({ ...row, status: "skipped" })) });
    });
    vi.stubGlobal("fetch", submit);
    render(<DubbingGenerate {...fixture()} perTaskLimit={1} showBatchPreview={false} />);
    expect(screen.getByText(/预计费用/)).toBeTruthy();
    click("本集缺音");
    expect(screen.queryByText(/预计费用/)).toBeNull();
    expect(screen.getByText(/确认承担百炼配音费用/)).toBeTruthy();
    expect(screen.getByText(/单次任务最多 1 句/)).toBeTruthy();
    click("开始生成 1 句");
    await screen.findByText("生成完成");
    expect(JSON.parse(String(submit.mock.calls[0]?.[1]?.body))).toMatchObject({ confirmed: true, lines: [{ lineId: "1" }] });
  });

  it("keeps performance guidance out of the local engine", async () => {
    const requests: Array<{ lines: { instruction?: string }[] }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({ error: { message: "测试结束" } }, { status: 409 });
    }));
    render(<DubbingGenerate {...fixture()} local />);
    click("本集缺音");
    click("开始生成 2 句");
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.lines.every(line => !("instruction" in line))).toBe(true);
  });

  it("caps at 40 lines and does not authorize a cloud call for a local task", async () => {
    const submit = vi.fn(async () => Response.json({ error: { message: "配音引擎已切换" } }, { status: 409 }));
    vi.stubGlobal("fetch", submit);
    render(<DubbingGenerate {...fixture()} local perTaskLimit={100} lines={Array.from({ length: 41 }, (_, n) => cue(String(n + 1)))} />);
    click("本集缺音");
    click("开始生成 40 句");
    await screen.findByText("配音引擎已切换");
    expect(submit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"confirmed":false') }));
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
