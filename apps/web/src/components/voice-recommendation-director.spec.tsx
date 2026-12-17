// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BAILIAN_TTS_MODEL, type DubbingAgentResult } from "@ai-drama/contracts";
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
  imageStatus: "missing", characters: [], location: null, lines: ["听，风停了。", "灯又亮了。"].map((text, i) => ({
    key: "k" + i, lineId: "l" + i, lineInputRevisionId: "r" + i, episodeId: "e", shotRevisionId: "s",
    speakerId: "narrator", speakerName: "旁白", delivery: "温柔", text, status: "missing",
    assetId: null, durationMs: null,
  })),
};
const board: CreatorBoard = { title: "灯塔", shots: [shot], voiceAvailable: false, voiceNote: null, voices: [] };
const gentle = "kokoro:zf_045";
const deep = "kokoro:zm_072";
const result: DubbingAgentResult = {
  characterId: "narrator", characterName: "旁白", analysisBasis: ["角色与台词"],
  voiceProfile: { ageFeeling: "", timbre: [], personality: [], speakingStyle: "" },
  directorAdvice: "以停顿制造悬念", sceneEmotion: "不安", warnings: [],
  recommendations: [
    { provider: "kokoro", voiceId: deep, reason: "低音凸显悬念", speed: 0.89, emotion: "克制", performanceGuide: "句尾收紧" },
    { provider: "kokoro", voiceId: gentle, reason: "柔和过渡", speed: 1.03, emotion: "期待", performanceGuide: "尾音上扬" },
  ],
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const speed = () => screen.getByRole<HTMLInputElement>("slider", { name: "语速" }).value;
const guide = () => screen.getByLabelText<HTMLTextAreaElement>("表演指令").value;
const analysisResponse = () => Response.json({ source: "text-model", result });
async function open(analyze: (request: RequestInit) => Response | Promise<Response>, locked = false) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith("/bailian-speech")) return Response.json({ accountId: "me", available: false, catalogVersion: BAILIAN_TTS_MODEL, voices: [] });
    if (path.endsWith("/dubbing-studio")) return Response.json({
      engine: "kokoro", available: true, voices: [{ voiceId: gentle, name: "温柔女声" }, { voiceId: deep, name: "低沉男声" }],
    });
    if (path.endsWith("/dubbing-voices")) return Response.json({ voices: locked ? [{ characterId: "narrator", voiceId: gentle, locked: true }] : [] });
    if (path.endsWith("/dubbing-jobs")) return Response.json({ jobs: [] });
    if (path.endsWith("/dubbing-takes")) return Response.json({ takes: [] });
    if (path.endsWith("/dubbing-director/analyze")) return analyze(init);
    throw new Error("unexpected request " + path);
  }));
  render(<DubbingDirector projectId="film" board={board} selected={shot} error={null}
    onView={vi.fn()} onShot={vi.fn()} onRetry={vi.fn()} />);
  return screen.findByLabelText<HTMLSelectElement>("更换音色");
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("Director voice recommendations", () => {
  it("ranks by the confirmed analysis, shows its source and applies only the chosen line settings on explicit selection", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const analyze = vi.fn((init: RequestInit) => JSON.parse(String(init.body)).confirmTextCost ? analysisResponse()
      : Response.json({ error: { code: "DUBBING_TEXT_CONFIRMATION" } }, { status: 409 }));
    const picker = await open(analyze);
    fireEvent.click(button("AI 推荐"));
    expect(screen.getByText(/本地匹配/)).toBeTruthy();
    expect(screen.getByRole("radio", { name: /温柔女声/, checked: true })).toBeTruthy();
    expect(analyze).not.toHaveBeenCalled();
    fireEvent.click(button("分析当前台词"));
    await screen.findByText(/文本模型推荐/);
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByText(/场景情绪 · 不安/)).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getAllByRole("radio")[0]).toBe(screen.getByRole("radio", { checked: true, name: /低音凸显悬念.*0.89×.*克制.*句尾收紧/ }));
    expect(picker.value).toBe("");
    expect(speed()).toBe("1");
    expect(guide()).toBe("温柔");
    expect(vi.mocked(accessDraft).mock.calls.filter(([, next]) => next)).toHaveLength(0);
    fireEvent.click(button("选择音色"));
    expect(picker.value).toBe(deep);
    expect(speed()).toBe("0.89");
    expect(guide()).toBe("克制，句尾收紧");
    fireEvent.click(screen.getByRole("button", { name: /灯又亮了/ }));
    expect(speed()).toBe("1");
    expect(guide()).toBe("温柔");
    expect(screen.queryByText(/以停顿制造悬念/)).toBeNull();
  });
  it("keeps the locked voice even when another voice is ranked first", async () => {
    const picker = await open(analysisResponse, true);
    fireEvent.click(button("分析视频"));
    await screen.findByText(/文本模型推荐/);
    expect(screen.getByRole("radio", { checked: true, name: /柔和过渡/ })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: /低沉男声/ }).disabled).toBe(true);
    fireEvent.click(button("选择音色"));
    expect(picker.value).toBe(gentle);
    expect(guide()).toBe("期待，尾音上扬");
    expect(screen.getByRole<HTMLInputElement>("switch", { name: "跨集锁定音色" }).checked).toBe(true);
  });
  it("labels a local result and rejects voice IDs for other engines or outside this catalog", async () => {
    const choice = result.recommendations[0]!;
    const picker = await open(() => Response.json({ source: "local-match", result: {
      ...result, recommendations: [
        { ...choice, voiceId: "unknown", reason: "错误音色" },
        { ...choice, provider: "bailian", voiceId: gentle, reason: "错误引擎" },
        { ...choice, emotion: "", performanceGuide: "" },
      ],
    } }));
    fireEvent.click(button("分析当前角色"));
    await screen.findByText(/本地匹配 · 确认选择后应用本句建议/);
    expect(screen.queryByText(/错误音色|错误引擎|文本模型推荐/)).toBeNull();
    fireEvent.click(button("选择音色"));
    expect(picker.value).toBe(deep);
    expect(guide()).toBe("温柔");
  });
  it("does not request a paid analysis when confirmation is declined", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const analyze = vi.fn(() => Response.json({ error: { code: "DUBBING_TEXT_CONFIRMATION" } }, { status: 409 }));
    await open(analyze);
    fireEvent.click(button("分析当前台词"));
    await screen.findByText(/分析后显示建议/);
    expect(confirm).toHaveBeenCalledOnce();
    expect(analyze).toHaveBeenCalledOnce();
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });
  it("discards a late analysis when another line of the same character becomes active", async () => {
    const pending = Promise.withResolvers<Response>();
    const analyze = vi.fn((_request: RequestInit) => pending.promise);
    await open(analyze);
    fireEvent.click(button("分析当前台词"));
    expect(button("分析视频").disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /灯又亮了/ }));
    expect(analyze.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    await act(async () => { pending.resolve(analysisResponse()); await pending.promise; });
    expect(screen.queryByText(/以停顿制造悬念/)).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(button("分析视频").disabled).toBe(false);
  });
});
