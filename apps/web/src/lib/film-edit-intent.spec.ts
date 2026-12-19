import { afterEach, describe, expect, it, vi } from "vitest";
import type { FilmShot } from "@ai-drama/contracts";
import { defaults, updatePlan } from "./film-edit-plan";
import { editIntent, type IntentContext } from "./film-edit-intent";

function shot(shotNo: number, sceneId: string, title: string, characterIds: string[] = []): FilmShot {
  return {
    shotNo, sceneId, title, characterIds, shotId: "s" + shotNo, episodeNo: 1, purpose: "铺垫",
    action: title, camera: "远景", environment: "雨夜", dialogue: [], durationMs: 3000, imagePrompt: "站台",
  };
}
const context: IntentContext = {
  currentId: "s3", scope: "本场", characters: [{ id: "lin", name: "林夏" }],
  shots: [shot(1, "a", "林夏回头", ["lin"]), shot(2, "b", "周屿呼喊"), shot(3, "b", "林夏回头", ["lin"]), shot(4, "b", "林夏离开", ["lin"])],
  locks: { video: false, music: false, sfx: false, voice: false, subtitle: false },
};
const initial = context.shots.map(s => defaults(s.shotId));
const intent = (text: string, options?: Partial<IntentContext>) => editIntent(text, { ...context, ...options }, new AbortController().signal);
const apply = async (text: string, options?: Partial<IntentContext>) => {
  const plan = await intent(text, options);
  if ("error" in plan) throw new Error(plan.error);
  return updatePlan({ shots: initial, aspectRatio: "16:9" }, plan.ids, plan.patch, context.locks).shots;
};
afterEach(() => { vi.unstubAllGlobals(); });
describe("剪辑要求和范围", () => {
  it("按本场编号和角色动作限定，保持其他镜头不变", async () => {
    const result = await apply("@镜头 02 林夏回头时压低雨声，让对白更清晰。");
    expect(result[2]).toMatchObject({ sfx: "rain", sfxGain: 65, voiceGain: 115, ducking: true });
    for (const i of [0, 1, 3]) expect(result[i]).toBe(initial[i]);
    expect(await intent("林夏的对白调高")).toMatchObject({ ids: ["s3", "s4"] });
    expect(await intent("第1场第1镜添加脚步声", { scope: "本集" })).toMatchObject({ ids: ["s1"] });
    expect(await intent("林夏回头时压低雨声")).toMatchObject({ ids: ["s3"] });
  });
  it("能调整五个轨道并接受明确的百分比", async () => {
    const result = await apply("音乐调到 60%，调低配音，添加脚步声，黄色字幕，镜头缓推，柔和叠化");
    expect(result[1]).toMatchObject({ musicGain: 60, voiceGain: 65, sfx: "steps", subtitle: "yellow", transition: "dissolve", pushIn: true });
    expect(result[0]).toBe(initial[0]);
    expect(await intent("")).toMatchObject({ ids: ["s2", "s3", "s4"], patch: {}, mode: "" });
  });
  it.each(["@镜头 99 调低音乐", "第1场调低音乐", "第1镜第2镜调低音乐", "林夏奔跑时调高音乐", "本集全部调低音乐",
    "调低音乐，删除镜头", "音乐调到201%", "不要压低雨声", "删除画面", "调低音乐，调高音乐", "配音提前3秒"])("拒绝越界、冲突或不支持的要求 %s", async text => {
    expect(await intent(text)).toHaveProperty("error");
  });
  it("标签与选定范围取交集，避免越界或改动锁住的轨道", async () => {
    expect(await intent("压低雨声", { scope: "当前镜头", referenceId: "s2" })).toHaveProperty("error");
    expect(await intent("调低音乐，添加脚步声", { locks: { ...context.locks, sfx: true } })).toMatchObject({ error: expect.stringContaining("锁定") });
  });
  it("只使用本机已就绪的中文模型", async () => {
    const create = vi.fn();
    const availability = vi.fn().mockResolvedValue("downloadable");
    vi.stubGlobal("LanguageModel", { availability, create });
    expect(await intent("压低雨声")).toMatchObject({ mode: "本地规则匹配" });
    expect(create).not.toHaveBeenCalled();
    expect(availability).toHaveBeenCalledWith({ expectedInputs: [{ type: "text", languages: ["zh"] }], expectedOutputs: [{ type: "text", languages: ["zh"] }] });
    availability.mockResolvedValue("available");
    const prompt = vi.fn().mockResolvedValue('["调低音乐"]');
    const destroy = vi.fn();
    create.mockResolvedValue({ prompt, destroy });
    expect(await intent("音乐别盖住演员", { referenceId: "s2" })).toMatchObject({ mode: "端侧模型", ids: ["s2"] });
    expect(destroy).toHaveBeenCalledOnce();
    prompt.mockResolvedValue('["调低音乐", "s1"]');
    expect(await intent("音乐别盖住演员")).toHaveProperty("error");
    prompt.mockResolvedValue('["添加脚步声"]');
    expect(await intent("压低雨声")).toMatchObject({ mode: "本地规则匹配" });
    prompt.mockRejectedValue(new Error("无法加载本机模型"));
    expect(await intent("压低雨声")).toMatchObject({ mode: "本地规则匹配" });
    expect(destroy).toHaveBeenCalledTimes(4);
  });
});
