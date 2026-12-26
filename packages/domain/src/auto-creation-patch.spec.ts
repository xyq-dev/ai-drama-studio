import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_BIBLE_SCHEMA, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_EPISODE_SCHEMA, AUTO_CREATION_OUTLINE_SCHEMA,
  AUTO_CREATION_PROMPT_V19, AUTO_CREATION_PROMPT_V20, AUTO_CREATION_PROMPT_V22, AUTO_CREATION_PROMPT_V23, AUTO_CREATION_PROMPT_VERSION, AUTO_CREATION_CHECKS_V24,
  AUTO_CREATION_REVIEW_SCHEMA, AUTO_REVIEW_DIMENSIONS, autoCreationConstraintsSchema,
  type AutoCreationFrozenInput, type AutoEpisode, type AutoReview, type AutoReviewOutput, type AutoRevisionPatch,
} from "@ai-drama/contracts";
import { type AutoCreationContext, automaticStoryRevision, buildAutoCreationPrompt, deterministicFindings, openIssues, revisionTargets,
  validateAutoStageOutputWithRecovery } from "./auto-creation";
import { mergeAutoRevision } from "./auto-creation-patch";

const input: AutoCreationFrozenInput = {
  schema: "ads.auto-creation.input.v1", promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION,
  selectionRules: "ads.auto-creation.selection-rules.v1", idea: "旧手机", constraints: autoCreationConstraintsSchema.parse({}),
  materials: [], referenceUrls: [], researchFetch: false, episodeCount: 1, episodeSeconds: 60, revisionRounds: 2, callBudget: 12,
  maxOutputTokens: 4096, providerKey: "deepseek", model: "mock",
  authorization: { mode: "auto", proof: "site_session", initiatedBy: "a", executor: "auto-creation-engine" },
};
const episode: AutoEpisode = {
  schema: AUTO_CREATION_EPISODE_SCHEMA, episodeNo: 1, title: "免提",
  scenes: Array.from({ length: 3 }, (_, i) => ({
    sceneNo: i + 1, locationId: "L1", timeOfDay: "夜", characterIds: ["C1"],
    action: "林晚按停录音。", dialogue: [{ characterId: "C1", line: "是我挂的。", delivery: "轻声" }],
    sound: "一声轻嗒。", assetNeeds: ["旧手机"],
    shots: [1, 2].map(shotNo => ({ shotNo, framing: "近景", description: "看向母亲。", seconds: 10 })),
  })), handoffFacts: ["林晚把纸放在桌上。"],
};
const change = { issueId: "R1", change: "用反问点出三年的沉默。" };
const edit = { target: "scene.2.dialogue.1.line", text: "那后来呢？我烧了三年吗？" };
function context(sync = false): AutoCreationContext {
  const ctx: AutoCreationContext = {
    episodes: new Map([[1, { stageKey: "episode:1", episode }]]),
    bible: {
      schema: AUTO_CREATION_BIBLE_SCHEMA, title: "免提", logline: "一通电话。", synopsis: "林晚重听录音。",
      story: { protagonistId: "C1", desire: "找到妹妹", weakness: "自责", goal: "查清", stakes: "交接", obstacles: ["沉默"],
        keyChoices: [{ choice: "重听", consequence: "听见真相" }], twist: { reveal: "断线", setups: ["声响"] },
        payoffs: ["真相"], ending: "签字", causalChain: ["重听", "质问", "认错"] },
      characters: [{ id: "C1", name: "林晚", identity: "姐姐", goal: "查明真相", weakness: "自责", motivation: "找妹妹", voice: "低", presence: "on_screen" }],
      relationships: [], props: [], locations: [{ id: "L1", name: "家", intExt: "INT", timeOfDay: "夜", layout: "桌前", productionNotes: "室内" }],
    },
    outline: {
      schema: AUTO_CREATION_OUTLINE_SCHEMA, storyProse: ["录音", "沉默", "签字"].map(word => word.repeat(50)),
      episodes: [{ episodeNo: 1, title: "免提", opening: "开门", goal: "查明", obstacle: "沉默", action: "重听",
        turn: "轻嗒", result: "签字", newInformation: "断线", emotionShift: "醒悟", handoff: "交接", characterIds: ["C1"], locationIds: ["L1"] }],
      resolution: "承认。",
    },
    reviews: [{ stageKey: "review:1", review: {
      schema: AUTO_CREATION_REVIEW_SCHEMA, checksVersion: input.checksVersion, verdict: "revise", passed: false, reviewed: {},
      dimensions: AUTO_REVIEW_DIMENSIONS.map(key => ({ key, assessment: "待修改", internalScore: 2 })), deterministic: [],
      issues: [{ id: "R1", dimension: "motivation", severity: "high", target: sync ? "bible" : "episode:1", evidenceVerified: true,
        evidence: sync ? "找妹妹" : "是我挂的。", problem: "动机不清", suggestion: "揭示隐瞒的代价" }],
    } }],
  };
  if (sync) ctx.userRevise = automaticStoryRevision(input, ctx.reviews[0]!.review)!;
  return ctx;
}
const validate = (ctx: AutoCreationContext, answer: unknown) =>
  validateAutoStageOutputWithRecovery("revise:1:episode:1", JSON.stringify(answer), input, ctx);
const patch = (edits: AutoRevisionPatch["edits"]): AutoRevisionPatch => ({ episodeNo: 1, edits, changes: [change] });

describe("V24 integrated patch validation", () => {
  it("persists the repair note only after a complete validated merge and keeps the V23 rejection", () => {
    const note = "只保留室内底噪。".repeat(11) + "录音里，她说：“我听见了。”";
    const answer = patch([{ target: "scene.2.sound", text: note }, { target: "scene.2.shot.1.seconds", text: "9" }]);
    const result = validate(context(), answer);
    expect(result).toMatchObject({ ok: true, recovery: { kind: "revision_adjusted", soundEdits: 1, timingEdits: 1 } });
    if (!result.ok) throw Error(result.code);
    const updated = result.output as AutoEpisode;
    expect(updated.scenes[1]!.shots.map(s => s.seconds)).toEqual([9, 11]);
    expect(updated.scenes[1]!.sound).toBe("只留室内底噪。录音里，她说：“我听见了。”");
    expect(episode.scenes[1]!.shots.map(s => s.seconds)).toEqual([10, 10]);
    expect(validateAutoStageOutputWithRecovery("revise:1:episode:1", JSON.stringify(answer),
      { ...input, promptVersion: AUTO_CREATION_PROMPT_V23, checksVersion: AUTO_CREATION_CHECKS_V24 }, context()))
      .toMatchObject({ ok: false, field: "scenes[1].sound", category: "too_big" });
    expect(validate(context(), { ...answer, changes: [{ ...change, issueId: "R9" }] })).toMatchObject({ ok: false, code: "dangling_reference" });
  });

  it("refuses an unbalanced change to the target without inventing extra seconds", () => {
    expect(validate(context(), patch([{ target: "scene.2.shot.1.seconds", text: "7" }])))
      .toMatchObject({ ok: false, code: "invalid_output", field: "edits", category: "timing_drift" });
  });
});

describe("evidence-backed automatic revisions", () => {
  const note: AutoReview["issues"][number] = {
    id: "R1", target: "episode:1", severity: "low", dimension: "causality", evidence: "林晚按停录音。",
    problem: "录音没有开始就被按停。", suggestion: "先让林晚按播放，听见杂音后再按停。",
  };
  const score = (issues: AutoReview["issues"], settings = input) => {
    const ctx = context();
    ctx.reviews = [];
    for (let n = 2; n <= settings.episodeCount; n++) {
      ctx.episodes.set(n, { stageKey: `episode:${n}`, episode: { ...episode, episodeNo: n } });
    }
    const answer: AutoReview = { schema: AUTO_CREATION_REVIEW_SCHEMA, verdict: "pass", issues,
      ...(settings.promptVersion === AUTO_CREATION_PROMPT_VERSION ? { viewerChecks: {
        hook: "按停录音。", emotion: "按停后有犹豫。", dialogue: "反问自然。", retention: "动作推进。", payoff: "录音回收。",
      } } : {}),
      dimensions: AUTO_REVIEW_DIMENSIONS.map(key => ({ key, assessment: "已审阅", internalScore: 3 })) };
    const checked = validateAutoStageOutputWithRecovery("review:1", JSON.stringify(answer), settings, ctx);
    if (!checked.ok) throw new Error(checked.code);
    const review = checked.output as AutoReviewOutput;
    ctx.reviews.push({ stageKey: "review:1", review });
    return { ctx, review };
  };

  it.each([
    { evidence: "是我挂的。轻声" }, { evidence: "C1" }, { evidence: "不存在的台词" },
    { target: "bible", evidence: "姐姐" }, { target: "outline", evidence: "L1" },
    { suggestion: "仅供参考：把对白换成方言。" }, { suggestion: "建议再优化一下。" },
    { suggestion: "让剧情更精彩。" }, { suggestion: "建议改为「林晚按停录音。」" },
    { suggestion: "暂无具体建议。" }, { problem: "没有问题。" }, { suggestion: note.problem },
  ])("keeps non-actionable feedback visible without starting a round: %o", fields => {
    const { review } = score([{ ...note, ...fields }]);
    expect(review.passed).toBe(true);
    expect(review.issues).toMatchObject([{ ...fields, requiresRevision: false }]);
    expect(openIssues(review)).toEqual([]);
    expect(revisionTargets(review, 1)).toEqual([]);
  });

  it.each(["提高观众留存率", "增强开场吸引力", "让对白更自然", "再提升情绪张力", "增强反转冲击力"])(
    "does not spend a round on a vague viewing preference: %s", suggestion => {
      expect(score([{ ...note, suggestion }]).review.passed).toBe(true);
    });

  it("keeps the goal frozen for unquoted changes, old tasks and multiple episodes", () => {
    const goal = { ...note, dimension: "goalStakes" as const, target: "bible", evidence: "查清",
      problem: "目标未点明要核实的事。", suggestion: "写清要核实录音时间。" };
    const editGoal = patch([{ target: "bible.goal", text: "查清录音的时间" }]);
    const current = score([goal]);
    expect(current.review.passed).toBe(false);
    current.ctx.userRevise = automaticStoryRevision(input, current.review)!;
    expect(validate(current.ctx, editGoal)).toMatchObject({ ok: true, userReviseApply: { bible: { story: { goal: "查清录音的时间" } } } });
    expect(validate(current.ctx, patch([{ target: "bible.goal", text: "字".repeat(151) }])).ok).toBe(false);
    for (const opts of [{ ...input, promptVersion: AUTO_CREATION_PROMPT_V22 }, { ...input, episodeCount: 2 }]) {
      const { review, ctx } = score([goal], opts);
      expect(review.passed).toBe(true);
      expect(validateAutoStageOutputWithRecovery("revise:1:episode:1", JSON.stringify(editGoal), opts, ctx).ok).toBe(false);
    }
    const ctx = context(true);
    expect(buildAutoCreationPrompt("revise:1:episode:1", input, ctx).revisionReferences?.patchTargets).not.toContain("bible.goal");
    expect(validate(ctx, editGoal)).toMatchObject({ ok: false, field: "edits" });
  });

  it("reviews a cited ending in v21 while leaving v20 feedback display-only", () => {
    const issue = { ...note, target: "bible", evidence: "签字", problem: "结局的签字没有交代是谁做的。", suggestion: "说明是林晚在交接单上签字。" };
    expect(openIssues(score([issue]).review)).toMatchObject([{ id: "R1", target: "bible" }]);
    expect(openIssues(score([issue], { ...input, promptVersion: AUTO_CREATION_PROMPT_V20 }).review)).toEqual([]);
  });

  it("does not let model output decide whether another call is needed", () => {
    const forged = { ...note, requiresRevision: true };
    expect(() => score([forged])).toThrow();
  });

  it("only admits issue IDs chosen for the patch, including after saving and reloading", () => {
    const { ctx, review } = score([note, { ...note, id: "R2", severity: "medium", suggestion: "润色一下。" },
      { ...note, id: "R3", severity: "high", evidence: "是我挂的。轻声" }]);
    expect(review.passed).toBe(false);
    expect(openIssues(JSON.parse(JSON.stringify(review)) as AutoReviewOutput).map(item => item.id)).toEqual(["R1"]);
    const prompt = buildAutoCreationPrompt("revise:1:episode:1", input, ctx);
    expect(prompt.revisionReferences?.issueIds).toContain("R1");
    expect(prompt.revisionReferences?.issueIds).not.toContain("R2");
    expect(prompt.revisionReferences?.issueIds).not.toContain("R3");
    expect(validate(ctx, { ...patch([edit]), changes: [{ ...change, issueId: "R2" }] }))
      .toMatchObject({ ok: false, code: "dangling_reference" });
  });

  it("synchronizes actionable story notes only when the whole story can be updated in one episode", () => {
    const notes = [{ ...note, target: "bible", evidence: "找妹妹", suggestion: "补充母亲隐瞒妹妹下落的动机。" },
      { ...note, id: "R2", target: "outline", evidence: "轻嗒", suggestion: "补上林晚按停止键发出的轻嗒声。" }];
    const { review } = score(notes);
    expect(automaticStoryRevision(input, review)).toMatchObject({ automatic: true, findingIds: ["R1", "R2"] });
    const multi = score([...notes, { ...note, id: "R3", target: "episode:2" }], { ...input, episodeCount: 2 });
    expect(openIssues(multi.review).map(item => item.id)).toEqual(["R3"]);
    expect(revisionTargets(multi.review, 2)).toEqual([2]);
  });

  it("reserves capped slots for higher severities before dispatching episodes in story order", () => {
    const levels = ["low", "medium", "low", "high", "high"] as const;
    const { review } = score(levels.map((severity, i) => ({
      ...note, id: `R${i + 1}`, severity, target: `episode:${i + 1}`,
    })), { ...input, episodeCount: levels.length });
    expect(revisionTargets(review, levels.length)).toEqual([2, 4, 5]);
  });

  it("keeps v19 high-only triggers and accompanying medium notes on the original patch contract", () => {
    const legacy = { ...input, promptVersion: AUTO_CREATION_PROMPT_V19 };
    const { ctx, review } = score([note, { ...note, id: "R2", severity: "medium" },
      { ...note, id: "R3", severity: "high" }], legacy);
    expect(review.issues[0]).not.toHaveProperty("requiresRevision");
    expect(openIssues(review).map(item => item.id)).toEqual(["R3"]);
    const refs = buildAutoCreationPrompt("revise:1:episode:1", legacy, ctx).revisionReferences!;
    expect(refs.patchEpisodeNo).toBe(1);
    expect(refs.issueIds.filter(id => id.startsWith("R"))).toEqual(["R2", "R3"]);
  });
});

describe("server-only revision assembly", () => {
  it("keeps every untouched field, including identical lines in other scenes; the saved output is a full revision", () => {
    const ctx = context();
    const expected = structuredClone(episode);
    expected.scenes[1]!.dialogue[0]!.line = edit.text;
    expect(validate(ctx, patch([edit]))).toEqual({ ok: true, output: { ...expected, changes: [change] } });
    expect(ctx).toEqual(context());
  });

  it("changes just the pointed prose, outline and motive alongside the dialogue", () => {
    const ctx = context(true);
    const prose = "她把笔推向母亲。".repeat(13);
    const expected = structuredClone(ctx);
    expected.outline!.storyProse![1] = prose;
    expected.outline!.episodes[0]!.turn = "母亲接过笔。";
    expected.bible!.characters[0]!.motivation = "为妹妹追问真相。";
    const result = validate(ctx, patch([edit, { target: "story.2", text: prose },
      { target: "outline.turn", text: "母亲接过笔。" }, { target: "bible.character.C1.motivation", text: "为妹妹追问真相。" }]));
    expect(result.ok && result.userReviseApply).toEqual({ bible: expected.bible, outline: expected.outline });
    expect(ctx).toEqual(context(true));
  });

  it.each([
    patch([]), patch([edit, edit]), patch([{ ...edit, text: "是我挂的。" }]), patch([{ ...edit, text: " " }]),
    patch([edit, { target: "scene.3.shot.1.seconds", text: "16" }]), patch([edit, { target: "scene.2.locationId", text: "L6" }]),
    patch([edit, { target: "scene.2.dialogue.1.characterId", text: "C8" }]), patch([edit, { target: "story.1", text: "新".repeat(100) }]),
    patch([edit, { target: "scene.2.remove", text: "true" }]), patch([edit, { target: "scene.2.__proto__.name", text: "任意" }]),
    patch([edit, { target: "scene.4.action", text: "越界" }]), patch([edit, { target: "scene.3.dialogue.2.line", text: "越界" }]),
    { ...patch([edit]), episodeNo: 2 }, { ...patch([edit]), changes: [{ ...change, issueId: "R2" }] },
    { ...patch([edit]), scenes: [] }, { ...episode, changes: [change] }, patch([{ ...edit, text: "<script>" }]),
  ])("rejects an invalid envelope or a single bad change without partial application (#%#)", answer => {
    const ctx = context();
    expect(validate(ctx, answer).ok).toBe(false);
    expect(ctx).toEqual(context());
  });

  it("refuses a story paragraph duplicated after merge and an out-of-scope bible field", () => {
    const ctx = context(true);
    for (const target of ["story.2", "story.4", "outline.episodeNo", "bible.character.C1.name"]) {
      expect(validate(ctx, patch([edit, { target, text: ctx.outline!.storyProse![0]! }])).ok).toBe(false);
    }
    expect(ctx).toEqual(context(true));
  });

  it("allows complete consecutive extra shots only when existing shots cannot reach the minimum duration", () => {
    const ctx = context();
    const shortened = structuredClone(episode);
    shortened.scenes = shortened.scenes.slice(0, 1);
    ctx.episodes.set(1, { stageKey: "episode:1", episode: shortened });
    const targets = buildAutoCreationPrompt("revise:1:episode:1", input, ctx).revisionReferences!.patchTargets!;
    expect(targets).toContain("scene.1.shot.4.framing");
    expect(targets).not.toContain("scene.1.shot.5.framing");
    const shot = (n: number) => ["framing", "description", "seconds"].map((key, i) => ({
      target: `scene.1.shot.${n}.${key}`, text: ["近景", "林晚把笔推过去。", "15"][i]!,
    }));
    expect(validate(ctx, patch(shot(3).slice(1))).ok).toBe(false);
    expect(validate(ctx, patch(shot(4))).ok).toBe(false);
    expect(validate(context(), patch(shot(3))).ok).toBe(false);
    const revised = validate(ctx, patch([...shot(4), ...shot(3)]));
    expect(revised.ok && (revised.output as AutoEpisode).scenes[0]!.shots.map(s => s.shotNo)).toEqual([1, 2, 3, 4]);
    expect(shortened.scenes[0]!.shots).toHaveLength(2);
  });

  it("does not count a list that normalizes back to the same assets as a change", () => {
    const ctx = context();
    const before = structuredClone(episode);
    before.scenes[0]!.assetNeeds = ["甲、乙", "丙", "丁", "戊"];
    ctx.episodes.set(1, { stageKey: "episode:1", episode: before });
    expect(validate(ctx, patch([{ target: "scene.1.assetNeeds", text: "甲\n乙\n丙\n丁\n戊" }])).ok).toBe(false);
  });

  it("uses pre-edit scene numbers for an over-limit cut, and refuses conflicting writes in either order", () => {
    const base = { episode };
    const cut = { target: "scene.1.remove", text: "true" };
    const conflict = { target: "scene.1.action", text: "不可同时删除和修改" };
    expect(mergeAutoRevision(base, patch([cut, conflict]), 1)).toBeNull();
    expect(mergeAutoRevision(base, patch([conflict, cut]), 1)).toBeNull();
    const merged = mergeAutoRevision(base, patch([edit, cut]), 1)!;
    expect(merged.episode.scenes.map(s => s.sceneNo)).toEqual([1, 2]);
    expect(merged.episode.scenes[0]!.dialogue[0]!.line).toBe(edit.text);
  });
});

describe("v21 global consistency", () => {
  const legacy = { ...input, promptVersion: AUTO_CREATION_PROMPT_V20, checksVersion: "ads.auto-creation.checks.v22" } as const;
  it("allows related fields in a single episode patch without a separate bible issue", () => {
    const ctx = context();
    const review = ctx.reviews[0]!.review;
    expect(automaticStoryRevision(legacy, review)).toBeNull();
    expect(automaticStoryRevision({ ...input, episodeCount: 2 }, review)).toBeNull();
    ctx.userRevise = automaticStoryRevision(input, review)!;
    ctx.bible!.props = [{ id: "P1", name: "录音笔", purpose: "交接", ownerId: "C1", change: "落在桌上" }];
    const prompt = buildAutoCreationPrompt("revise:1:episode:1", input, ctx);
    const edits = [edit,
      { target: "bible.ending", text: "林晚交还录音笔。" },
      { target: "bible.prop.P1.change", text: "交还录音笔" },
      { target: "bible.location.L1.productionNotes", text: "给交接动作一个近景" },
      { target: "bible.character.C1.goal", text: "确认录音的日期" },
      { target: "outline.result", text: "林晚把录音笔递回。" },
      { target: "story.2", text: "她决定把录音笔交还母亲。".repeat(8) },
      { target: "scene.3.shot.2.description", text: "交接录音笔。" },
    ];
    expect(prompt.revisionReferences?.patchTargets).toEqual(expect.arrayContaining(edits.map(item => item.target)));
    const before = structuredClone(ctx);
    expect(validate(ctx, patch(edits))).toMatchObject({ ok: true, userReviseApply: {
      bible: { story: { ending: edits[1]!.text }, props: [{ change: edits[2]!.text, ownerId: "C1" }] },
      outline: { episodes: [{ result: edits[5]!.text }] },
    } });
    for (const target of ["bible.prop.P1.ownerId", "bible.prop.P2.change", "bible.character.C1.identity",
      "bible.character.C1.name", "bible.location.L1.__proto__", "outline.episodeNo"]) {
      expect(validate(ctx, patch([...edits, { target, text: "C2" }]))).toMatchObject({ ok: false });
    }
    expect(validate(ctx, patch([...edits, { target: "bible.payoffs.1", text: "错".repeat(151) }]))).toMatchObject({ ok: false });
    expect(ctx).toEqual(before);
  });

  it("does not expand the field allowlist of an existing v20 sync", () => {
    const ctx = context(true);
    const answer = patch([{ target: "bible.ending", text: "末镜翻卡，末秒定格。" }]);
    expect(validateAutoStageOutputWithRecovery("revise:1:episode:1", JSON.stringify(answer), legacy, ctx))
      .toMatchObject({ ok: false, field: "edits" });
    expect(validate(ctx, answer)).toMatchObject({ ok: true, userReviseApply: { bible: { story: { ending: answer.edits[0]!.text } } } });
  });

  it("flags unfilmable local timings, including conflicts outside the episode, without changing pre-v21 checks", () => {
    const ctx = structuredClone(context());
    const draft = ctx.episodes.get(1)!.episode;
    const scene = draft.scenes[0]!;
    scene.shots[0]!.seconds = 1;
    scene.shots[1]!.seconds = 1;
    scene.shots[0]!.description = "定格三秒后切黑。";
    scene.dialogue[0]!.line = "给我一个重新来过的机会。".repeat(4);
    ctx.bible!.locations[0]!.productionNotes = "末秒固定近景，对纹、翻卡、按字。";
    ctx.outline!.resolution = "末镜时长为六秒。";
    const findings = deterministicFindings(input, ctx);
    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: "ending_continuity", target: "bible", detail: expect.stringContaining("productionNotes") }),
      expect.objectContaining({ check: "ending_continuity", target: "outline", detail: expect.stringContaining("分镜末镜为 10 秒") }),
      expect.objectContaining({ check: "scene_speech", target: "episode:1", severity: "high" }),
      expect.objectContaining({ check: "shot_timing", target: "episode:1", detail: expect.stringContaining("定格三秒") }),
    ]));
    expect(deterministicFindings(legacy, ctx).some(item => ["ending_continuity", "scene_speech", "shot_timing"].includes(item.check))).toBe(false);
    expect(buildAutoCreationPrompt("review:2", input, ctx).user).toContain("复审逐条回查");
    expect(buildAutoCreationPrompt("review:2", legacy, ctx).user).not.toContain("全局一致性核对");
  });

  it.each(["不要定格三秒，直接切黑。", "无需停顿三秒，立即推门。", "不能再静候 3 秒。", "不静止三秒。", "禁止画面停留三秒。"])(
    "ignores a negated hold and still checks the next actual hold: %s", instruction => {
      const ctx = structuredClone(context());
      const shot = ctx.episodes.get(1)!.episode.scenes[0]!.shots[0]!;
      shot.seconds = 1;
      shot.description = instruction + "定格一秒。";
      const timings = () => deterministicFindings(input, ctx).filter(item => item.check === "shot_timing");
      expect(timings()).toEqual([]);
      shot.description += "随后静默两秒。";
      expect(timings()).toMatchObject([{ detail: expect.stringContaining("静默两秒") }]);
    });

  it("checks the final shot's actual length after a rejected suggestion", () => {
    const ctx = structuredClone(context());
    ctx.bible!.story.ending = "不要在末秒翻卡、按字。取消末镜六秒的方案，末镜十秒。";
    expect(deterministicFindings(input, ctx)).toEqual([]);
    ctx.bible!.story.ending = "取消末镜六秒的方案，末镜八秒。";
    expect(deterministicFindings(input, ctx)).toMatchObject([{ detail: expect.stringContaining("末镜八秒") }]);
  });

  it("does not confuse a final hold with the preceding action or timing of an earlier episode", () => {
    const ctx = structuredClone(context());
    ctx.bible!.story.ending = "末镜十秒，先抬脚、翻卡、按住卡边。最后一秒，字迹完整不动。";
    ctx.outline!.resolution = "最后一镜共10秒。最后一秒前抬手、翻卡、按字。";
    ctx.episodes.get(1)!.episode.scenes[0]!.shots[0]!.description = "静候十秒。";
    expect(deterministicFindings(input, ctx)).toEqual([]);
    ctx.bible!.story.ending = "末镜六秒。";
    ctx.episodes.set(2, { stageKey: "episode:2", episode: { ...episode, episodeNo: 2 } });
    expect(deterministicFindings({ ...input, episodeCount: 2 }, ctx).some(item => item.target === "bible")).toBe(false);
  });
});
