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
