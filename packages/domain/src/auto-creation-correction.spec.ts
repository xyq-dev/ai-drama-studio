import { describe, expect, it } from "vitest";
import { AUTO_CREATION_EPISODE_SCHEMA, autoRevisionPatchSchema, autoRevisionSchema, type AutoEpisode } from "@ai-drama/contracts";
import { correctRevisionPatch } from "./auto-creation-correction";
import { mergeAutoRevision } from "./auto-creation-patch";

const replay = "她把播放头往前拖过片尾入点，松手。先听见她自己：“铃响了半截？”播放头越过入点，才听见许师傅：“铃响了半截。”";
const initial: AutoEpisode = {
  schema: AUTO_CREATION_EPISODE_SCHEMA, episodeNo: 1, title: "请读背面", handoffFacts: ["保留原问答素材，交片成功。"],
  scenes: [[3, 7, 8], [4, 7, 5, 10], [5, 5, 6]].map((durations, s) => ({
    sceneNo: s + 1, locationId: "L1", timeOfDay: "日", characterIds: ["C1", "C2"],
    action: "罗青按停平板。", dialogue: [{ characterId: "C2", line: "刚才那句，你问我第二遍。", delivery: "轻声" }],
    sound: "补录时只有室内底噪。", assetNeeds: ["平板"],
    shots: durations.map((seconds, i) => ({
      shotNo: i + 1, framing: "近景", seconds, description: s === 1 && i === 1 ? replay : "罗青看着屏幕。",
    })),
  })),
};
// Deliberately overlong synthetic version of the second scene's recording note.
const longSound = "原素材中的问答从平板的扬声器外放。按下补录按钮之后，收罗青现场重问的人声。问完，听见她吸气。静三秒，只保留室内的底噪。许师傅的两句话都收清：“我只认得这件衣服。刚才怕你白来。”";
const sound = (text: unknown) => ({ target: "scene.2.sound", text });
const timing = (text: unknown, scene = 2, shot = 1) => ({ target: `scene.${scene}.shot.${shot}.seconds`, text });
const patch = (...edits: { target: string; text: unknown }[]) => ({
  episodeNo: 1, edits, changes: [{ issueId: "R1", change: "校正原问答和补录。" }],
});
function unchanged(value: unknown, episode = initial, seconds = 60) {
  const corrected = correctRevisionPatch(value, episode, seconds);
  expect(corrected.value).toBe(value);
  expect(corrected).toMatchObject({ soundEdits: 0, timingEdits: 0 });
}
function complete(value: unknown) {
  const parsed = autoRevisionPatchSchema.parse(value);
  const candidate = mergeAutoRevision({ episode: initial }, parsed, 0)!;
  return autoRevisionSchema(1).parse({ ...candidate.episode, changes: parsed.changes });
}

describe("V24 · 请读背面 local revision repair", () => {
  it("compresses only the long sound note and compensates a 4/7 → 3/8 replay in the same 60 seconds", () => {
    const request = patch(sound(longSound), timing("3 秒"), { target: "scene.1.dialogue.1.line", text: "刚才那句，你再问我一遍。" });
    const before = structuredClone({ initial, request });
    const result = correctRevisionPatch(request, initial, 60);
    expect(result).toMatchObject({ timingEdits: 2, soundEdits: 1 });
    const merged = complete(result.value);
    expect(merged.scenes[0]!.dialogue[0]!.line).toBe("刚才那句，你再问我一遍。");
    expect(merged.scenes[1]!.sound).toBe("原素材问答由平板外放。按补录后，收罗青现场重问的人声。问完，听见她吸气。静三秒，只留室内底噪。许师傅的两句话都收清：“我只认得这件衣服。刚才怕你白来。”");
    expect(merged.scenes[1]!.shots[1]!.description).toBe(replay);
    expect(merged.scenes.flatMap(s => s.shots.map(h => h.seconds))).toEqual([3, 7, 8, 3, 8, 5, 10, 5, 5, 6]);
    expect({ initial, request }).toEqual(before);
    unchanged(result.value);
  });

  it("preserves quotes, negation, repeated events and the final cue while removing repeated static instructions", () => {
    const line = "不要加配乐。".repeat(7) + "敲门。敲门。不能提前说话。她说：“原素材中的问答。  原素材中的问答。”不再补录。";
    expect(line.length).toBeGreaterThan(80);
    const result = correctRevisionPatch(patch(sound(line)), initial, 60);
    expect(complete(result.value).scenes[1]!.sound).toBe("不要加配乐。敲门。敲门。不能提前说话。她说：“原素材中的问答。  原素材中的问答。”不再补录。");
    for (const quote of ['"清晰地收录"', "「只保留室内的底噪」", "‘按下补录按钮之后’", "『清晰地收录』"]) {
      const value = patch(sound("无配乐。".repeat(22) + quote));
      expect(complete(correctRevisionPatch(value, initial, 60).value).scenes[1]!.sound).toBe("无配乐。" + quote);
    }
  });

  it("preserves a valid sound unchanged and never cuts an irreducible cue or an unmatched quote to fit", () => {
    unchanged(patch(sound("字".repeat(75) + "按下补录后")));
    unchanged(patch(sound("风".repeat(78) + "不许出声。")));
    unchanged(patch(sound("“" + "不要加配乐。".repeat(20))));
    unchanged(patch(sound("风".repeat(81)), timing("3秒")));
    expect(complete(correctRevisionPatch(patch(sound("风".repeat(77) + "      。")), initial, 60).value).scenes[1]!.sound)
      .toBe("风".repeat(77) + "。");
  });

  it.each([3, "3秒", "3 秒钟", " 3 ", "3s"])("canonicalizes %s without adding a second compensation", text => {
    const result = correctRevisionPatch(patch(timing(text), timing("8", 2, 2)), initial, 60);
    expect(result).toEqual({ value: patch(timing("3"), timing("8", 2, 2)), timingEdits: 1, soundEdits: 0 });
  });
  it.each([0, 16, -1, 3.5, "3.5秒", "两秒", "3秒后", "约3秒", "13/4", true, null])(
    "rejects unsafe coercion of %s", text => unchanged(patch(timing(text), sound(longSound))),
  );

  it("never guesses another scene, modifies an explicit timing, or shortens a spoken replay", () => {
    for (const description of ["停顿三秒。", "保持 4s", "回到 00:11。", "最后定格。"]) {
      const protectedShot = structuredClone(initial);
      protectedShot.scenes[1]!.shots[1]!.description = description;
      unchanged(patch(timing("3")), protectedShot);
    }
    unchanged(patch(timing("3"), { target: "scene.2.shot.2.framing", text: "特写" }));
    unchanged(patch(timing("5")));
    unchanged(patch(timing("6", 2, 2))); // two equally plausible neighbours
    unchanged(patch(timing("2"))); // too large a transfer
    unchanged(patch(timing("3")), initial, 61); // pre-existing discrepancy
    unchanged(patch(timing("3"), timing("10", 2, 4)));
  });

  it("leaves timing conflicts to the reviewer, including locks outside a shot description", () => {
    const draft = structuredClone(initial);
    draft.scenes[1]!.action = "第二镜保持七秒。";
    unchanged(patch(timing("3")), draft);
    draft.scenes[1]!.action = initial.scenes[1]!.action;
    draft.scenes[1]!.shots[0]!.framing = "4秒停格";
    unchanged(patch(timing("3")), draft);
    unchanged(patch(timing("3"), { target: "scene.2.sound", text: "第 2 镜长 7 秒，先听她再听他。" }));
    unchanged({ ...patch(timing("3")), changes: [{ issueId: "R1", change: "其他镜头时长不变。" }] });
  });

  it("protects the opening and final shot and rejects transfers outside the safe range", () => {
    const draft = structuredClone(initial);
    draft.scenes[0]!.shots[2]!.description = "停留两秒。";
    draft.scenes[2]!.shots[0]!.description = "停留两秒。";
    unchanged(patch(timing("6", 1, 2)), draft);
    unchanged(patch(timing("4", 3, 2)), draft);
    draft.scenes[1]!.shots[1]!.seconds = 15;
    unchanged(patch(timing("3")), draft, 68);
    draft.scenes[1]!.shots[1]!.seconds = 3;
    draft.scenes[1]!.shots[1]!.description = "她翻过厂照。";
    unchanged(patch(timing("5")), draft, 56);
    expect(correctRevisionPatch(patch(timing("6", 3, 1)), initial, 60).value)
      .toEqual(patch(timing("6", 3, 1), timing("4", 3, 2)));
  });

  it("does not bypass unknown or duplicate targets, change bounds or cross-episode checks", () => {
    for (const bad of [null, "not a patch", { ...patch(timing(3)), episodeNo: 2 }, { ...patch(timing(3)), rogue: true },
      { ...patch(timing(3)), changes: [] }, patch({ ...timing(3), target: "scene.1.shot.1.description" }),
      patch(timing(3), timing("3")), patch(timing(3), { target: "__proto__.anything", text: "x" }),
      patch(timing(3), { target: "scene.1.remove", text: "true" }), patch(timing(3, 8)), patch(timing(3, 1, 4)),
      patch({ target: "scene.1.dialogue.2.line", text: "新角色" }, timing(3)), patch(sound(33)),
      patch({ target: "scene.3.sound", text: "字".repeat(901) }, timing(3))]) {
      unchanged(bad);
    }
    const valid = [
      ...[1, 3].flatMap(scene => [1, 2, 3].flatMap(shot =>
        ["description", "framing"].map(field => `scene.${scene}.shot.${shot}.${field}`))),
      "title", "handoff.1", "scene.1.action", "scene.1.timeOfDay", "scene.1.sound",
      "scene.1.dialogue.1.line", "scene.1.dialogue.1.delivery",
    ].map(target => ({ target, text: "不影响回放。" }));
    unchanged(patch(timing("3"), ...valid));
    unchanged(patch(timing(3), sound(longSound), ...valid));
  });
});
