import { describe, expect, it } from "vitest";
import {
  SCRIPT_BREAKDOWN_INPUT_SCHEMA,
  SCRIPT_BREAKDOWN_OUTPUT_SCHEMA,
  SCRIPT_BREAKDOWN_PROMPT_VERSION,
  SCRIPT_WORKBENCH_SCHEMA,
  scriptBreakdownJsonSchema,
  type ScriptWorkbenchScript,
  type ScriptBreakdownFrozenInput,
  type ScriptBreakdownOutput,
} from "@ai-drama/contracts";
import {
  breakdownDialogueText,
  breakdownShotPromptText,
  breakdownShotVideoPrompt,
  buildScriptBreakdownPrompt,
  lineInScript,
  normalizeForMatch,
  plannedTotalSeconds,
  scriptTextOf,
  validateScriptBreakdownOutput,
} from "./script-breakdown";
import { workbenchScriptText } from "./script-workbench";

const SCRIPT = [
  "第 2 集 监控之外",
  "场 1 便利店 夜",
  "林夏盯着监控屏幕。",
  "林夏：这不是我。",
  "场 2 天台 夜",
  "周野推开铁门。",
  "周野：“你终于来了。”",
].join("\n");

function workbenchScript(): ScriptWorkbenchScript {
  return { title: "门外", previousRevisionId: null, previousHandoff: "", openingHook: "门响", change: "发现来客", endingHandoff: "她打开门",
    characterKnowledge: "R01 知道来客身份", unresolvedThreads: "无", scenes: [{ id: "s1", heading: "门口", interiorExterior: "INT", timeOfDay: "NIGHT", characterIds: ["R01"], beats: [
      { id: "a1", kind: "action", text: "她走向门口", seconds: 2 }, { id: "d1", kind: "dialogue", characterId: "R01", text: "等我。", seconds: 1 },
      { id: "sound1", kind: "sound", text: "门铃响", seconds: 1 }, { id: "pause1", kind: "pause", text: "", seconds: 2 },
    ] }], review: { identityClear: true, goalClear: true, obstacleClear: true, continuityChecked: true, lockedMaterialsChecked: true, note: "已核对" } };
}

function workbenchContent() {
  const script = workbenchScript();
  return { text: workbenchScriptText(script), workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, script } };
}

function workbenchStory() {
  return { text: "计划", workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, plan: {
    brief: { genre: "悬疑", audience: "大众", productionConstraints: "一处场景", logline: "门外来客", targetEpisodeSeconds: 27, dialogueQuota: 4 },
    bible: { ending: "她打开门", openThreads: "无", characters: [{ id: "R01", name: "青", appearance: "青衣", voice: "低声", aliases: "阿青", knownInformation: "来客身份" }] },
    outline: { episodes: [{ episodeNo: 1, title: "门外", openingHook: "门响", change: "发现来客", endingHandoff: "她打开门" }] },
  } } };
}

function input(overrides: Partial<ScriptBreakdownFrozenInput> = {}): ScriptBreakdownFrozenInput {
  return {
    schema: SCRIPT_BREAKDOWN_INPUT_SCHEMA,
    promptVersion: SCRIPT_BREAKDOWN_PROMPT_VERSION,
    episodeId: "33333333-3333-4333-8333-333333333333",
    episodeNo: 2,
    scriptRevisionId: "44444444-4444-4444-8444-444444444444",
    scriptRevisionNo: 3,
    scriptContentHash: "a".repeat(64),
    scriptText: SCRIPT,
    targetEpisodeSeconds: 60,
    characters: [
      { key: "C1", characterId: "55555555-5555-4555-8555-555555555555", revisionId: "66666666-6666-4666-8666-666666666666", name: "林夏" },
      { key: "C2", characterId: "77777777-7777-4777-8777-777777777777", revisionId: "88888888-8888-4888-8888-888888888888", name: "周野" },
    ],
    replace: { scenes: [], shots: [] },
    providerKey: "qwen",
    model: "q-1",
    ...overrides,
  };
}

function output(overrides: Partial<ScriptBreakdownOutput> = {}): ScriptBreakdownOutput {
  return {
    schema: SCRIPT_BREAKDOWN_OUTPUT_SCHEMA,
    episodeNo: 2,
    scenes: [
      { key: "S1", heading: "便利店", timeOfDay: "夜", description: "林夏发现监控画面里的人不是自己。" },
      { key: "S2", heading: "天台", timeOfDay: "夜", description: "周野在天台等林夏。" },
    ],
    shots: [
      { key: "S1-1", sceneKey: "S1", shotType: "中景", camera: "缓慢推近监控屏幕", action: "林夏盯着监控屏幕", firstFrame: "林夏的脸映在屏幕左侧", dialogue: [], characterKeys: ["C1"], plannedSeconds: 4 },
      { key: "S1-2", sceneKey: "S1", shotType: "近景", camera: "固定机位", action: "林夏后退半步", firstFrame: "前景是林夏紧攥的手", dialogue: [{ speaker: "林夏", line: "这不是我。" }], characterKeys: ["C1"], plannedSeconds: 3 },
      { key: "S2-1", sceneKey: "S2", shotType: "全景", camera: "从铁门后跟拍", action: "周野推开铁门", firstFrame: "铁门仍关着，周野的手扶住门把", dialogue: [{ speaker: "周野", line: "你终于来了。" }], characterKeys: ["C2"], plannedSeconds: 5 },
    ],
    ...overrides,
  };
}

const check = (value: unknown, frozen = input()) => validateScriptBreakdownOutput(typeof value === "string" ? value : JSON.stringify(value), frozen);

describe("script breakdown prompt", () => {
  it("is built only from the frozen copy: the script text, its episode, the character keys and the bounds", () => {
    const prompt = buildScriptBreakdownPrompt(input());
    expect(prompt.user).toContain("把第 2 集剧本拆成场景和镜头");
    expect(prompt.user).toContain(`剧本正文（开始）\n${SCRIPT}\n剧本正文（结束）`);
    expect(prompt.user).toContain("C1：林夏");
    expect(prompt.user).toContain("C2：周野");
    expect(prompt.user).toContain("每集目标约 60 秒");
    expect(prompt.user).toContain("场景 1–8 场");
    expect(prompt.user).toContain("镜头共 1–24 镜");
    expect(prompt.user).toContain("逐字摘自剧本正文");
    expect(prompt.system).toContain("预计时长是计划，不是成片时长");
    // Another script gives another prompt: nothing is cached across sources.
    expect(buildScriptBreakdownPrompt(input({ scriptText: "场 1 码头\n老周：走。" })).user).not.toContain("便利店");
  });

  it("requires the first frame on the wire and on receipt, while a v1 replay keeps its original contract", () => {
    const answer = output();
    delete answer.shots[0]!.firstFrame;
    expect(check(answer)).toEqual({ ok: false, code: "invalid_output" });
    for (const shot of answer.shots) delete shot.firstFrame;
    const old = input({ promptVersion: "ads.script-breakdown.prompt.v1" });
    expect(check(answer, old)).toEqual({ ok: true, output: answer });
    expect(buildScriptBreakdownPrompt(old).user).not.toContain("firstFrame");
    expect(buildScriptBreakdownPrompt(input()).user).toContain("firstFrame");
    expect(JSON.stringify(scriptBreakdownJsonSchema(2, old.promptVersion))).not.toContain("firstFrame");
    expect(JSON.stringify(scriptBreakdownJsonSchema(2))).toContain("firstFrame");
  });

  it("tells the model to reference no character when the work has none, and says when no target was recorded", () => {
    const prompt = buildScriptBreakdownPrompt(input({ characters: [], targetEpisodeSeconds: null }));
    expect(prompt.user).toContain("characterKeys 一律输出空数组");
    expect(prompt.user).toContain("作品没有记录每集目标时长");
  });

  it("gives OpenAI a strict schema pinned to the episode", () => {
    const schema = scriptBreakdownJsonSchema(4).schema as { properties: { episodeNo: { enum: number[] } }; required: string[] };
    expect(schema.properties.episodeNo.enum).toEqual([4]);
    expect(schema.required).toEqual(["schema", "episodeNo", "scenes", "shots"]);
  });
});

describe("script breakdown output checks", () => {
  it("accepts a valid answer with variable numbers of scenes and shots, as given", () => {
    const result = check(output());
    expect(result).toEqual({ ok: true, output: output() });
    if (!result.ok) return;
    expect(plannedTotalSeconds(result.output)).toBe(12);
    const one = output({ scenes: [output().scenes[0]!], shots: [{ ...output().shots[0]!, plannedSeconds: 6 }] });
    expect(check(one).ok).toBe(true);
  });

  it("refuses an empty answer, invalid JSON and a truncated JSON answer as invalid_json", () => {
    expect(check("")).toEqual({ ok: false, code: "invalid_json" });
    expect(check("not json")).toEqual({ ok: false, code: "invalid_json" });
    const full = JSON.stringify(output());
    expect(check(full.slice(0, Math.floor(full.length * 0.7)))).toEqual({ ok: false, code: "invalid_json" });
    expect(check("[1,2]")).toEqual({ ok: false, code: "invalid_json" });
  });

  it("refuses an answer for another episode", () => {
    expect(check(output({ episodeNo: 3 }))).toEqual({ ok: false, code: "episode_mismatch" });
    expect(check({ ...output(), episodeNo: 3, extra: true })).toEqual({ ok: false, code: "episode_mismatch" });
  });

  it("refuses schema violations: extra fields, a wrong schema name, too many shots, durations outside 2–10 seconds", () => {
    expect(check({ ...output(), extra: 1 })).toEqual({ ok: false, code: "invalid_output" });
    expect(check({ ...output(), schema: "other" })).toEqual({ ok: false, code: "invalid_output" });
    const many = Array.from({ length: 25 }, (_, index) => ({ ...output().shots[0]!, key: `S1-${String((index % 8) + 1)}` }));
    expect(check(output({ shots: many }))).toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ shots: [{ ...output().shots[0]!, plannedSeconds: 11 }, ...output().shots.slice(1)] }))).toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ shots: [{ ...output().shots[0]!, plannedSeconds: 1 }, ...output().shots.slice(1)] }))).toEqual({ ok: false, code: "invalid_output" });
  });

  it("refuses duplicate scene keys and duplicate shot keys", () => {
    expect(check(output({ scenes: [output().scenes[0]!, { ...output().scenes[1]!, key: "S1" }] }))).toEqual({ ok: false, code: "duplicate_key" });
    expect(check(output({ shots: [output().shots[0]!, { ...output().shots[1]!, key: "S1-1" }, output().shots[2]!] }))).toEqual({ ok: false, code: "duplicate_key" });
  });

  it("refuses missing references: an unknown scene, an unknown character and a scene without shots", () => {
    expect(check(output({ shots: [...output().shots.slice(0, 2), { ...output().shots[2]!, sceneKey: "S3" }] }))).toEqual({ ok: false, code: "missing_reference" });
    expect(check(output({ shots: [{ ...output().shots[0]!, characterKeys: ["C3"] }, ...output().shots.slice(1)] }))).toEqual({ ok: false, code: "missing_reference" });
    expect(check(output({ shots: output().shots.slice(0, 2) }))).toEqual({ ok: false, code: "missing_reference" });
    expect(check(output(), input({ characters: [] }))).toEqual({ ok: false, code: "missing_reference" });
  });

  it("refuses shots that are not grouped in scene order", () => {
    const [a, b, c] = output().shots;
    expect(check(output({ shots: [a!, c!, b!] }))).toEqual({ ok: false, code: "invalid_output" });
  });

  it("refuses keys that do not match their scene and position: S1, S2, … and S<scene>-1, S<scene>-2, … with nothing renamed", () => {
    const [a, b, c] = output().shots;
    // A shot keyed for S2 placed under S1, and the reverse.
    expect(check(output({ shots: [a!, { ...b!, key: "S2-1" }, { ...c!, key: "S2-2" }] }))).toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ shots: [a!, b!, { ...c!, key: "S1-3" }] }))).toEqual({ ok: false, code: "invalid_output" });
    // Wrong, skipped or swapped ordinals inside a scene.
    expect(check(output({ shots: [{ ...a!, key: "S1-2" }, { ...b!, key: "S1-1" }, c!] }))).toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ shots: [a!, { ...b!, key: "S1-3" }, c!] }))).toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ shots: [a!, b!, { ...c!, key: "S2-2" }] }))).toEqual({ ok: false, code: "invalid_output" });
    // Scene keys out of order or skipped (shots follow their scenes, so only the scene keys are wrong).
    const [s1, s2] = output().scenes;
    expect(check(output({ scenes: [{ ...s1!, key: "S2" }, { ...s2!, key: "S1" }],
      shots: [{ ...a!, key: "S2-1", sceneKey: "S2" }, { ...b!, key: "S2-2", sceneKey: "S2" }, { ...c!, key: "S1-1", sceneKey: "S1" }] })))
      .toEqual({ ok: false, code: "invalid_output" });
    expect(check(output({ scenes: [s1!, { ...s2!, key: "S3" }], shots: [a!, b!, { ...c!, key: "S3-1", sceneKey: "S3" }] })))
      .toEqual({ ok: false, code: "invalid_output" });
  });

  it("accepts a valid answer of three scenes with one, three and two shots, keys exactly as given", () => {
    const script = [SCRIPT, "场 3 码头 晨", "周野：走吧。"].join("\n");
    const shot = (key: string, sceneKey: string) => ({ key, sceneKey, shotType: "中景", camera: "固定机位", action: "动作", firstFrame: "人物在门边", dialogue: [], characterKeys: [], plannedSeconds: 3 });
    const three = output({
      scenes: [...output().scenes, { key: "S3", heading: "码头", timeOfDay: "晨", description: "两人离开。" }],
      shots: [shot("S1-1", "S1"), shot("S2-1", "S2"), shot("S2-2", "S2"), shot("S2-3", "S2"), shot("S3-1", "S3"),
        { ...shot("S3-2", "S3"), dialogue: [{ speaker: "周野", line: "走吧。" }], characterKeys: ["C2"] }],
    });
    expect(check(three, input({ scriptText: script }))).toEqual({ ok: true, output: three });
  });

  it("requires the key of the frozen character who speaks a line; another character's key does not count", () => {
    const [a, b, c] = output().shots;
    // S1-2: 林夏 (C1) speaks. Missing key, or only 周野's key: refused.
    expect(check(output({ shots: [a!, { ...b!, characterKeys: [] }, c!] }))).toEqual({ ok: false, code: "missing_reference" });
    expect(check(output({ shots: [a!, { ...b!, characterKeys: ["C2"] }, c!] }))).toEqual({ ok: false, code: "missing_reference" });
    expect(check(output({ shots: [a!, b!, { ...c!, characterKeys: ["C1"] }] }))).toEqual({ ok: false, code: "missing_reference" });
    // The speaker's key alongside others passes; the spoken name is matched as the dialogue rules match it.
    expect(check(output({ shots: [a!, { ...b!, characterKeys: ["C2", "C1"] }, c!] })).ok).toBe(true);
    expect(check(output({ shots: [a!, { ...b!, dialogue: [{ speaker: "林 夏", line: "这不是我。" }], characterKeys: ["C1"] }, c!] })).ok).toBe(true);
  });

  it("asks nothing of a speaker who is not a frozen character, and takes no guess between characters of one name", () => {
    const [a, b, c] = output().shots;
    // 周野 is not a frozen character here: his line needs no key (and none is invented).
    const onlyLinXia = input({ characters: [input().characters[0]!] });
    expect(check(output({ shots: [a!, b!, { ...c!, characterKeys: [] }] }), onlyLinXia).ok).toBe(true);
    // Two characters named 林夏: the line needs one of them, chosen by the answer; none is refused, either one passes.
    const twins = input({ characters: [input().characters[0]!, { ...input().characters[1]!, name: "林夏" }] });
    const linXiaShots = (keys: string[]) => output({ shots: [{ ...a!, characterKeys: [] }, { ...b!, characterKeys: keys }, { ...c!, characterKeys: [] }] });
    // 周野's line in S2-1 now has no frozen character, so only S1-2 matters.
    expect(check(linXiaShots([]), twins)).toEqual({ ok: false, code: "missing_reference" });
    expect(check(linXiaShots(["C1"]), twins).ok).toBe(true);
    expect(check(linXiaShots(["C2"]), twins).ok).toBe(true);
  });

  it("refuses dialogue or a speaker that is not in the frozen script, ignoring only whitespace and outer quotes", () => {
    const invented = output({ shots: [output().shots[0]!, { ...output().shots[1]!, dialogue: [{ speaker: "林夏", line: "这真的不是我。" }] }, output().shots[2]!] });
    expect(check(invented)).toEqual({ ok: false, code: "dialogue_not_in_script" });
    const stranger = output({ shots: [output().shots[0]!, { ...output().shots[1]!, dialogue: [{ speaker: "路人", line: "这不是我。" }] }, output().shots[2]!] });
    expect(check(stranger)).toEqual({ ok: false, code: "dialogue_not_in_script" });
    const spaced = output({ shots: [output().shots[0]!, { ...output().shots[1]!, dialogue: [{ speaker: "林 夏", line: "「这不是 我。」" }] }, output().shots[2]!] });
    expect(check(spaced).ok).toBe(true);
    // The same answer against another script is refused: lines must come from the frozen source.
    expect(check(output(), input({ scriptText: "场 1 便利店 夜\n林夏盯着监控屏幕。" }))).toEqual({ ok: false, code: "dialogue_not_in_script" });
  });

  it.each([
    { speaker: "林夏", line: "你终于来了。" },
    { speaker: "林夏", line: "周野推开铁门。" },
    { speaker: "铁门", line: "你终于来了。" },
  ])("refuses a mismatched dialogue attribution $speaker: $line even when both substrings occur", (dialogue) => {
    const answer = output();
    answer.shots[1]!.dialogue = [dialogue];
    expect(check(answer)).toEqual({ ok: false, code: "dialogue_not_in_script" });
  });

  it.each([
    "林夏：这不是我。",
    '林夏: "这不是我。"',
    "林夏（低声）：『这不是我。』",
    " 林 夏 ( 低声 ) : “这不是 我。”",
    "林夏：\n“这不是我。”",
  ])("accepts an explicitly attributed line with supported punctuation: %s", (line) => {
    expect(check(output(), input({ scriptText: SCRIPT.replace("林夏：这不是我。", line) })).ok).toBe(true);
  });

  it("accepts explicitly marked narration without requiring a character entry", () => {
    const answer = output();
    answer.shots[1]!.dialogue = [{ speaker: "旁白", line: "夜幕落下。" }];
    expect(check(answer, input({ scriptText: `${SCRIPT}\n旁白：夜幕落下。` })).ok).toBe(true);
  });

  it("does not infer attribution from unmarked prose or a later action line", () => {
    const answer = output();
    answer.shots[1]!.dialogue = [{ speaker: "林夏", line: "周野推开铁门。" }];
    expect(check(answer, input({ scriptText: `${SCRIPT}\n林夏：\n周野推开铁门。` })))
      .toEqual({ ok: false, code: "dialogue_not_in_script" });
  });

  it.each([21, 24])("accepts %s ten-second shots with legal scene grouping, up to the 240-second boundary", shotCount => {
    const scenes = Array.from({ length: Math.ceil(shotCount / 8) }, (_, n) => ({ ...output().scenes[0]!, key: `S${n + 1}` }));
    const shots = Array.from({ length: shotCount }, (_, n) => ({ ...output().shots[0]!, key: `S${Math.floor(n / 8) + 1}-${n % 8 + 1}`,
      sceneKey: `S${Math.floor(n / 8) + 1}`, plannedSeconds: 10 }));
    const answer = output({ scenes, shots });
    expect(check(answer, input({ targetEpisodeSeconds: shotCount * 10 }))).toEqual({ ok: true, output: answer });
    expect(plannedTotalSeconds(answer)).toBe(shotCount * 10);
    const prompt = buildScriptBreakdownPrompt(input({ targetEpisodeSeconds: shotCount * 10 }));
    expect(prompt.user).toContain(`每集目标约 ${shotCount * 10} 秒`);
    expect(prompt.user).toContain("全集合计 5–240 秒");
  });

  it("refuses output above 240 seconds without relaxing the ten-second shot or 24-shot limits", () => {
    const scenes = Array.from({ length: 4 }, (_, n) => ({ ...output().scenes[0]!, key: `S${n + 1}` }));
    const shots = Array.from({ length: 25 }, (_, n) => ({ ...output().shots[0]!, key: `S${Math.floor(n / 8) + 1}-${n % 8 + 1}`,
      sceneKey: `S${Math.floor(n / 8) + 1}`, plannedSeconds: 10 }));
    expect(check(output({ scenes, shots }))).toEqual({ ok: false, code: "invalid_output" });
    shots.pop(); scenes.pop(); shots[23]!.plannedSeconds = 11;
    expect(check(output({ scenes, shots }))).toEqual({ ok: false, code: "invalid_output" });
  });

  it("refuses unsafe text and a total planned duration below five seconds", () => {
    expect(check(output({ scenes: [{ ...output().scenes[0]!, description: "见 https://example.com" }, output().scenes[1]!] }))).toEqual({ ok: false, code: "unsafe_content" });
    const short = output({ scenes: [output().scenes[0]!], shots: [{ ...output().shots[0]!, plannedSeconds: 2 }, { ...output().shots[1]!, plannedSeconds: 2 }] });
    expect(check(short)).toEqual({ ok: false, code: "duration_out_of_range" });
  });
});

describe("stored shot text", () => {
  it("keeps dialogue, camera, action and the composed prompt as separate values", () => {
    const shot = output().shots[1]!;
    expect(breakdownDialogueText(shot)).toBe("林夏：这不是我。");
    expect(breakdownDialogueText(output().shots[0]!)).toBeNull();
    expect(breakdownShotPromptText(output().scenes[0]!, shot)).toBe("便利店（夜）；近景；前景是林夏紧攥的手");
    expect(breakdownShotPromptText(output().scenes[0]!, { ...shot, firstFrame: undefined }))
      .toBe("便利店（夜）；近景；固定机位；林夏后退半步");
    const video = breakdownShotVideoPrompt(output().scenes[0]!, shot);
    const still = breakdownShotPromptText(output().scenes[0]!, shot);
    expect(video).not.toBe(still);
    expect(video).toContain("以本镜剧情图为第一帧");
    expect(video).toContain("林夏后退半步");
    expect(video).toContain("这不是我");
    expect(video).not.toContain("前景是林夏紧攥的手");
    expect(breakdownShotVideoPrompt(output().scenes[0]!, { ...shot, camera: "", action: "", dialogue: [] })).toBe("");
  });

  it("keeps the legacy editor's { text } shape and refuses arbitrary structures carrying text", () => {
    expect(scriptTextOf({ text: "abc" })).toBe("abc");
    expect(scriptTextOf({ text: "abc", scenes: [] })).toBeNull();
    expect(scriptTextOf("abc")).toBeNull();
    expect(scriptTextOf(null)).toBeNull();
  });

  it("resolves legacy workbench role IDs from the referenced story while retaining scene order and timing", () => {
    const content = workbenchContent();
    expect(content.text).toBe("门外\n\n开场3秒：门响\n\n当集改变：发现来客\n\n01 门口 内景·夜\n出场：R01\n动作：她走向门口（2秒）\nR01：等我。\n声音：门铃响（1秒）\n停顿：（2秒）\n\n集尾交接：她打开门");
    const namedText = workbenchScriptText(content.workbench.script, workbenchStory().workbench.plan.bible.characters);
    expect(scriptTextOf(content, workbenchStory())).toBe(namedText);
    expect(namedText).toContain("出场：青\n动作：她走向门口（2秒）\n青：等我。");
    expect(namedText).not.toContain("R01：");
    const frozen = input({ episodeNo: 1, scriptText: scriptTextOf(content, workbenchStory())!, characters: [] });
    expect(buildScriptBreakdownPrompt(frozen).user).toContain(`剧本正文（开始）\n${namedText}\n剧本正文（结束）`);
    expect(validateScriptBreakdownOutput(JSON.stringify({ schema: SCRIPT_BREAKDOWN_OUTPUT_SCHEMA, episodeNo: 1,
      scenes: [{ key: "S1", heading: "门口", timeOfDay: "夜", description: "她等候来客" }],
      shots: [{ key: "S1-1", sceneKey: "S1", shotType: "中景", camera: "固定", action: "她走向门口", firstFrame: "她立在门前", dialogue: [{ speaker: "青", line: "等我。" }], characterKeys: [], plannedSeconds: 6 }],
    }), frozen).ok).toBe(true);
  });

  it("reads the named canonical projection only with the matching frozen story, never a renamed current plan", () => {
    const content = workbenchContent();
    content.text = workbenchScriptText(content.workbench.script, workbenchStory().workbench.plan.bible.characters);
    expect(scriptTextOf(content, workbenchStory())).toBe(content.text);
    const renamed = workbenchStory(); renamed.workbench.plan.bible.characters[0]!.name = "另一个人";
    expect(scriptTextOf(content, renamed)).toBeNull();
    expect(scriptTextOf(content)).toBeNull();
  });

  it("derives director source from checked scene beats, with one immutable speaker for multiline dialogue", () => {
    const content = workbenchContent(), story = workbenchStory();
    const script = content.workbench.script;
    script.scenes[0]!.beats[0]!.text = "她走向门口\r\n【场景】这是道具上的字";
    script.scenes[0]!.beats[1]!.text = " 等我。\n客人：是纸条上的文字。";
    script.scenes.push({ id: "s2", heading: "门外", interiorExterior: "EXT", timeOfDay: "DAY", characterIds: [], beats: [
      { id: "b5", kind: "action", text: "门开了", seconds: 1 },
    ] });
    content.text = workbenchScriptText(script);
    const expected = ["【场景】门口", "【动作】内景·夜", "【动作】出场：青", "【动作】她走向门口", "【动作】【场景】这是道具上的字（2秒）",
      "青： 等我。", "青：客人：是纸条上的文字。", "【动作】声音：门铃响（1秒）", "【动作】停顿：（2秒）",
      "【场景】门外", "【动作】外景·日", "【动作】门开了（1秒）"].join("\n");
    expect(scriptTextOf(content, story, "storyboard")).toBe(expected);
    content.text = workbenchScriptText(script, story.workbench.plan.bible.characters);
    expect(scriptTextOf(content, story, "storyboard")).toBe(expected);
    expect(scriptTextOf({ ...content, text: content.text + "被修改" }, story, "storyboard")).toBeNull();
    expect(scriptTextOf({ text: "【场景】原稿\r\n甲：等我。" }, undefined, "storyboard")).toBe("【场景】原稿\r\n甲：等我。");
    script.scenes[0]!.heading = "门口\n【场景】另一个场景";
    content.text = workbenchScriptText(script);
    expect(scriptTextOf(content, story, "storyboard")).toBeNull();
  });

  it("refuses unresolved role identities and missing, invalid or ambiguous source plans", () => {
    const content = workbenchContent();
    for (const source of [undefined, null, {}, { workbench: { schema: "script-workbench.v2", plan: workbenchStory().workbench.plan } },
      { workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, plan: {} } }]) expect(scriptTextOf(content, source)).toBeNull();
    const missing = workbenchStory(); missing.workbench.plan.bible.characters = [];
    expect(scriptTextOf(content, missing)).toBeNull();
    const duplicate = workbenchStory(); duplicate.workbench.plan.bible.characters.push({ ...duplicate.workbench.plan.bible.characters[0]!, name: "别人" });
    expect(scriptTextOf(content, duplicate)).toBeNull();
    const unknownSpeaker = workbenchContent(); unknownSpeaker.workbench.script.scenes[0]!.beats[1]!.characterId = "R02";
    unknownSpeaker.text = workbenchScriptText(unknownSpeaker.workbench.script);
    expect(scriptTextOf(unknownSpeaker, workbenchStory())).toBeNull();
  });

  it("rejects unknown versions, plan envelopes, unknown fields and damaged scripts instead of falling back to text", () => {
    const content = workbenchContent();
    for (const invalid of [
      { ...content, extra: true },
      { ...content, workbench: null },
      { ...content, workbench: [] },
      { ...content, workbench: { ...content.workbench, schema: "script-workbench.v2" } },
      { ...content, workbench: { ...content.workbench, extra: true } },
      { ...content, workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, plan: {} } },
      { ...content, workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, script: {} } },
      { ...content, workbench: { ...content.workbench, script: { ...content.workbench.script, extra: true } } },
      { ...content, workbench: { ...content.workbench, script: { ...content.workbench.script, scenes: "broken" } } },
      { ...content, text: { value: content.text } },
      { ...content, text: "与已审核的结构化稿件不一致的正文" },
    ]) expect(scriptTextOf(invalid, workbenchStory())).toBeNull();
  });

  it("matches lines without whitespace", () => {
    expect(normalizeForMatch(" 林 夏\n：这\t不是我。")).toBe(normalizeForMatch("林夏：这不是我。"));
    expect(normalizeForMatch(" 林 夏\n：这\t不是我。")).not.toMatch(/\s/);
    expect(lineInScript("“你终于来了。”", normalizeForMatch(SCRIPT))).toBe(true);
    expect(lineInScript("", normalizeForMatch(SCRIPT))).toBe(false);
  });
});
