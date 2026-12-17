// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BAILIAN_TTS_MODEL } from "@ai-drama/contracts";
import type { BoardShot, CreatorBoard } from "../lib/creator-board";
import { accessDraft } from "../lib/dubbing-storage";
import { DubbingDirector } from "./dubbing-director";

vi.mock("../lib/dubbing-storage", async original => ({
  ...await original<typeof import("../lib/dubbing-storage")>(),
  accessDraft: vi.fn(async (_key, next) => next ?? { revision: 0, voices: {}, cues: {} }),
}));
const shot: BoardShot = {
  shotRevisionId: "s", shotId: "shot", episodeId: "e", episodeNo: 1, ordinal: 1,
  sceneHeading: "", label: "", shotType: "", camera: "", action: "", sceneDescription: "",
  durationLabel: "", ambience: null, scenePrompt: "", videoPrompt: "", imageAssetId: null,
  imageStatus: "missing", characters: [], location: null, lines: [{
    key: "k", lineId: "l", lineInputRevisionId: "r", episodeId: "e", shotRevisionId: "s",
    speakerId: "narrator", speakerName: "旁白", delivery: "", text: "听，风停了。", status: "missing",
    assetId: null, durationMs: null,
  }],
};
const board: CreatorBoard = { title: "灯塔", shots: [shot], voiceAvailable: false, voiceNote: null, voices: [] };
const voiceId = "longanlingxin_v3.1";
const catalog = {
  accountId: "actor", available: true, recommendationEnabled: false, generationEnabled: true,
  reasonCode: null, catalogVersion: BAILIAN_TTS_MODEL,
  voices: [{
    name: "龙安灵心", description: "自然明快", locale: "zh-CN", voiceId, catalogVoiceId: voiceId,
    providerConfigurationId: "11111111-1111-4111-8111-111111111111", providerConfigurationVersion: "1",
    providerKey: "bailian-tts", model: BAILIAN_TTS_MODEL, modelVersion: BAILIAN_TTS_MODEL, rightsRef: "fixture",
    speedMin: 0.7, speedMax: 1.4, capabilities: { emotions: ["neutral"], speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160 },
  }],
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
function open() {
  render(<DubbingDirector projectId="project" board={board} selected={shot} error={null}
    onView={vi.fn()} onShot={vi.fn()} onRetry={vi.fn()} />);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("Director feature permissions", () => {
  it("preserves manual voices, samples and drafts when recommendation and generation are toggled independently", async () => {
    const get = vi.fn().mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ ...catalog, recommendationEnabled: true, generationEnabled: false }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", get);
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    open();
    const picker = await screen.findByLabelText<HTMLSelectElement>("更换音色");
    expect(button("AI 推荐").disabled).toBe(true);
    expect(button("一键配音").disabled).toBe(false);
    expect(picker.disabled).toBe(false);
    fireEvent.change(picker, { target: { value: voiceId } });
    await waitFor(() => expect(vi.mocked(accessDraft)).toHaveBeenCalledTimes(3));
    expect(button("试听样音").disabled).toBe(false);
    fireEvent.focus(window);
    await screen.findByText("一键配音已关闭");
    expect(picker.value).toBe(voiceId);
    expect(accessDraft).toHaveBeenCalledTimes(3);
    expect(button("AI 推荐").disabled).toBe(false);
    expect(button("一键配音").disabled).toBe(true);
    fireEvent.click(button("一键配音"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("导入录音").disabled).toBe(false);
    fireEvent.click(button("试听样音"));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(get).toHaveBeenCalledTimes(4);
  });
  it("does not reuse the open account's draft under a different account when refocusing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ ...catalog, accountId: "another" }))
      .mockResolvedValueOnce(Response.json({})));
    open();
    await screen.findByLabelText("更换音色");
    fireEvent.focus(window);
    await screen.findByText("账号或作品权限已变化，请重新读取。");
    expect(accessDraft).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("一键配音")).toBeNull();
    expect(button("导出方案").disabled).toBe(true);
  });
});

describe("Dubbing task recovery", () => {
  const line = { episodeId: "e", lineId: "k", status: "pending", text: "听，风停了。", billing: "open" };
  const pending = { id: "current", status: "cancelled", engine: "bailian", model: BAILIAN_TTS_MODEL, lines: [line] };
  const job = (billing: string) => ({ ...pending, lines: [{ ...line, billing, status: "failed" }] });
  function prepare(jobs: Array<typeof pending>, limit = 20) {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const post = vi.fn(async (_url: string, _body: string | null) => Response.json({ error: { message: "操作失败" } }, { status: 409 }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return post(url, typeof init.body === "string" ? init.body : null);
      if (url.endsWith("/dubbing-studio")) return Response.json({
        engine: "kokoro", available: true, generationEnabled: true, perTaskLimit: limit, voices: [],
      });
      if (url.endsWith("/dubbing-jobs")) return Response.json({ jobs });
      if (url.endsWith("/dubbing-takes")) return Response.json({ takes: [] });
      if (url.endsWith("/bailian-speech")) return Response.json(catalog);
      return Response.json({});
    }));
    return { confirm, post };
  }

  it("uses only the selected episode, explains the frozen cloud engine and requires confirmation before resuming", async () => {
    const otherLine = { ...line, episodeId: "other" };
    const { confirm, post } = prepare([
      { ...pending, id: "other", status: "running", lines: [otherLine] },
      { ...pending, id: "mixed", status: "running", lines: [otherLine, line] },
      { ...pending, id: "unscoped", status: "running", lines: [{ ...line, episodeId: "" }] },
      { ...pending, lines: [line, { ...line, lineId: "k2", status: "failed", billing: "submitted" }] },
    ]);
    const props = { projectId: "project", board, selected: shot, error: null, onView: vi.fn(), onShot: vi.fn(), onRetry: vi.fn() };
    const view = render(<DubbingDirector {...props} />);
    await screen.findByText("配音任务 已停止");
    expect(screen.getByText(/原任务引擎 阿里云百炼.*qwen.*待发送 1 句/)).toBeTruthy();
    expect(screen.getByText(/当前默认引擎已切换为 Kokoro.*本任务仍使用阿里云百炼/)).toBeTruthy();
    fireEvent.click(button("继续未完成任务"));
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/百炼.*发送 1 句.*费用/));
    expect(post).not.toHaveBeenCalled();
    confirm.mockReturnValueOnce(true);
    fireEvent.click(button("继续未完成任务"));
    await screen.findByText("操作失败");
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/v1/projects/project/dubbing-jobs/current/resume", '{"confirmed":true}');
    const next = { ...shot, episodeId: "new", lines: shot.lines.map(row => ({ ...row, episodeId: "new" })) };
    view.rerender(<DubbingDirector {...props} selected={next} board={{ ...board, shots: [next] }} />);
    expect(screen.queryByText("继续未完成任务")).toBeNull();
    await waitFor(() => expect(vi.mocked(accessDraft).mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(screen.queryByText("继续未完成任务")).toBeNull();
  });

  it.each(["submitted", "unarchived"])("never authorizes another payment for %s audio recovery", async billing => {
    const { confirm, post } = prepare([{ ...job(billing), status: "partial" }]);
    open();
    await screen.findByText(/待发送 0 句/);
    expect(screen.getByText(/只尝试恢复录音，不再次计费/)).toBeTruthy();
    fireEvent.click(button("继续未完成任务"));
    await screen.findByText("操作失败");
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/v1/projects/project/dubbing-jobs/current/resume", '{"confirmed":false}');
  });

  it("blocks over-limit resumes, distinguishes cancel from resume and only displays a confirmed stop", async () => {
    const active = { ...pending, status: "running", detached: true, lines: [line, { ...line, lineId: "k2" }] };
    const { post } = prepare([active], 1);
    open();
    await screen.findByText(/待发送台词超过当前单次任务上限 1 句/);
    expect(button("继续未完成任务").disabled).toBe(true);
    fireEvent.click(button("取消任务"));
    await screen.findByText("操作失败");
    expect(screen.queryByText("配音任务 已停止")).toBeNull();
    post.mockResolvedValueOnce(Response.json({ ...active, status: "cancelled", detached: false }));
    fireEvent.click(button("取消任务"));
    await screen.findByText("配音任务 已停止");
    expect(screen.queryByText("取消任务")).toBeNull();
  });
});

describe("Cross-episode voice memory", () => {
  it("removes an unlocked actor without removing the other cast and ignores stale memory on another browser", async () => {
    const locked = { id: voiceId, name: "龙安灵心", locked: true };
    const original = { narrator: locked, other: locked };
    const memory = { revision: 0, voices: { ...original }, cues: {} };
    let serverLocked = true;
    vi.mocked(accessDraft).mockImplementation(async (key, next) => {
      if (!key.startsWith('["voices"')) return next ?? { revision: 0, voices: {}, cues: {} };
      if (next) Object.assign(memory, next);
      return memory;
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/bailian-speech")) return Response.json(catalog);
      if (url.endsWith("/dubbing-studio")) return Response.json({ ...catalog, engine: "bailian", lockEnabled: true, voices: [{ voiceId, name: "灯塔旁白", description: "沉稳温和" }] });
      if (url.endsWith("/dubbing-voices")) {
        if (init?.method === "PUT") serverLocked = JSON.parse(String(init.body)).locked;
        return Response.json({ voices: [{ characterId: "narrator", voiceId, locked: serverLocked }] });
      }
      return Response.json({ jobs: [], takes: [] });
    }));
    open();
    const toggle = await screen.findByRole<HTMLInputElement>("switch", { name: "跨集锁定音色" });
    expect(toggle.checked).toBe(true);
    expect(screen.getByRole("option", { name: "灯塔旁白 · 沉稳温和" })).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(memory.voices).toEqual({ other: locked }));
    expect(serverLocked).toBe(false);
    cleanup();
    memory.voices = { ...original };
    open();
    expect((await screen.findByRole<HTMLInputElement>("switch", { name: "跨集锁定音色" })).checked).toBe(false);
    expect(screen.getByLabelText<HTMLSelectElement>("更换音色").value).not.toBe(voiceId);
  });
});
