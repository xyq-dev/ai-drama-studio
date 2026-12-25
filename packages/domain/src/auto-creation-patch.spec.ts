import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_BIBLE_SCHEMA, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_EPISODE_SCHEMA, AUTO_CREATION_OUTLINE_SCHEMA,
  AUTO_CREATION_PROMPT_VERSION, AUTO_CREATION_REVIEW_SCHEMA, AUTO_REVIEW_DIMENSIONS, autoCreationConstraintsSchema,
  type AutoCreationFrozenInput, type AutoEpisode, type AutoRevisionPatch,
} from "@ai-drama/contracts";
import { type AutoCreationContext, automaticStoryRevision, buildAutoCreationPrompt, validateAutoStageOutputWithRecovery } from "./auto-creation";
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
