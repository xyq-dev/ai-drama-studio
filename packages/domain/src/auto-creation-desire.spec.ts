import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_BIBLE_SCHEMA, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_CHECKS_V25,
  AUTO_CREATION_EPISODE_SCHEMA, AUTO_CREATION_OUTLINE_SCHEMA, AUTO_CREATION_PROMPT_VERSION,
  AUTO_CREATION_PROMPT_V24, AUTO_CREATION_REVIEW_SCHEMA, AUTO_REVIEW_DIMENSIONS, autoCreationConstraintsSchema,
  type AutoCreationFrozenInput, type AutoReview, type AutoReviewOutput, type AutoRevisionPatch,
} from "@ai-drama/contracts";
import {
  type AutoCreationContext, automaticStoryRevision, buildAutoCreationPrompt, openIssues, validateAutoStageOutputWithRecovery,
} from "./auto-creation";

const input: AutoCreationFrozenInput = {
  schema: "ads.auto-creation.input.v1", promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION,
  selectionRules: "ads.auto-creation.selection-rules.v1", idea: "悬疑", constraints: autoCreationConstraintsSchema.parse({}),
  materials: [], referenceUrls: [], researchFetch: false, episodeCount: 1, episodeSeconds: 60, revisionRounds: 3, callBudget: null,
  maxOutputTokens: 4096, providerKey: "ff-api", model: "mock",
  authorization: { mode: "auto", proof: "site_session", initiatedBy: "a", executor: "auto-creation-engine" },
};
const legacy = { ...input, promptVersion: AUTO_CREATION_PROMPT_V24, checksVersion: AUTO_CREATION_CHECKS_V25 } as const;
const original = "徒弟说喊过停机，她盼着能给他做个旁证，也好过自己一直答不上来。";
const desire = { target: "bible.desire", text: "徒弟说开机前喊过‘别开’，她盼着能给他做个旁证。" };
const goal = { target: "outline.goal", text: "查清开机前是否有人喊了‘别开’" };
const prose = { target: "story.1", text: "她想确认开机前的那句‘别开’。" + "她重放了录音。".repeat(14) };
const motivation: AutoReview["issues"][number] = {
  id: "R1", severity: "low", dimension: "motivation", target: "bible", evidence: "徒弟说喊过停机",
  problem: "动机把开机前的警告写成运转后才喊停机。", suggestion: "改为徒弟说开机前喊过‘别开’，保留她想作证的动机。",
};
const outline = { ...motivation, id: "R2", target: "outline", evidence: "核实停机口令", suggestion: "将分集目标改为查清开机前的警告。" };

function context(): AutoCreationContext {
  return {
    reviews: [],
    bible: {
      schema: AUTO_CREATION_BIBLE_SCHEMA, title: "静音之后", logline: "复听录音。", synopsis: "师傅为徒弟作证。",
      story: { protagonistId: "C1", desire: original, weakness: "自责", goal: "核实录音", stakes: "责任", obstacles: ["杂音"],
        keyChoices: [{ choice: "重听", consequence: "听清" }], twist: { reveal: "有人警告", setups: ["录音"] },
        payoffs: ["作证"], ending: "签字", causalChain: ["重听", "查证", "签字"] },
      characters: [{ id: "C1", name: "林姐", identity: "师傅", goal: "查清", weakness: "自责", motivation: "还原事实", voice: "低", presence: "on_screen" }],
      relationships: [], props: [], locations: [{ id: "L1", name: "工厂", intExt: "INT", timeOfDay: "夜", layout: "桌前", productionNotes: "室内" }],
    },
    outline: {
      schema: AUTO_CREATION_OUTLINE_SCHEMA, storyProse: ["她核实停机口令。" + "底噪".repeat(50), "复听".repeat(50), "签字".repeat(50)],
      episodes: [{ episodeNo: 1, title: "静音之后", opening: "进厂", goal: "核实停机口令", obstacle: "杂音", action: "复听",
        turn: "听清", result: "作证", newInformation: "有人警告", emotionShift: "释然", handoff: "签字", characterIds: ["C1"], locationIds: ["L1"] }],
      resolution: "她作证。",
    },
    episodes: new Map([[1, { stageKey: "episode:1", episode: {
      schema: AUTO_CREATION_EPISODE_SCHEMA, episodeNo: 1, title: "静音之后", handoffFacts: ["她签了字。"],
      scenes: [{ sceneNo: 1, locationId: "L1", timeOfDay: "夜", characterIds: ["C1"], action: "林姐签字。",
        dialogue: [{ characterId: "C1", line: "开机前他说了‘别开’。", delivery: "低声" }], sound: "底噪", assetNeeds: [],
        shots: [1, 2, 3, 4].map(shotNo => ({ shotNo, framing: "近景", description: "林姐听录音。", seconds: 15 })) }],
    } }]]),
  };
}

function review(ctx: AutoCreationContext, issues: AutoReview["issues"], settings = input) {
  const answer: AutoReview = {
    schema: AUTO_CREATION_REVIEW_SCHEMA, verdict: "pass", issues,
    viewerChecks: { hook: "录音", emotion: "自责", dialogue: "警告", retention: "杂音", payoff: "签字" },
    dimensions: AUTO_REVIEW_DIMENSIONS.map(key => ({ key, assessment: "已审阅", internalScore: 3 })),
  };
  const stageKey = `review:${String(ctx.reviews.length + 1)}`;
  const result = validateAutoStageOutputWithRecovery(stageKey, JSON.stringify(answer), settings, ctx);
  if (!result.ok) throw Error(result.code);
  const output = result.output as AutoReviewOutput;
  ctx.reviews.push({ stageKey, review: output });
  const brief = automaticStoryRevision(settings, output);
  if (brief) ctx.userRevise = brief;
  return output;
}

const stage = "revise:1:episode:1";
function revise(ctx: AutoCreationContext, edits: AutoRevisionPatch["edits"], settings = input) {
  const changes = ctx.userRevise?.findingIds.map(issueId => ({ issueId, change: "核对警告时点。" })) ?? [];
  return validateAutoStageOutputWithRecovery(stage, JSON.stringify({ episodeNo: 1, edits, changes }), settings, ctx);
}

describe("V25 single-story motivation consistency", () => {
  it("keeps both findings open, synchronizes the affected fields and rechecks the actual merged draft", () => {
    const ctx = context();
    const first = review(ctx, [motivation, outline]);
    expect(first.passed).toBe(false);
    expect(openIssues(first).map(issue => issue.id)).toEqual(["R1", "R2"]);
    const prompt = buildAutoCreationPrompt(stage, input, ctx);
    expect(prompt.revisionReferences?.patchTargets).toEqual(expect.arrayContaining(["bible.desire", "outline.goal", "story.1"]));
    expect(prompt.revisionReferences?.patchTargets).not.toContain("bible.goal");
    expect(prompt.user).toContain('"locations":["bible.desire"]');
    const before = structuredClone(ctx);
    const fixed = revise(ctx, [desire, goal, prose]);
    if (!fixed.ok || !fixed.userReviseApply) throw Error("expected synchronized revision");
    expect(fixed.userReviseApply.bible.story).toEqual({ ...ctx.bible!.story, desire: desire.text });
    expect(fixed.userReviseApply.outline.episodes[0]?.goal).toBe(goal.text);
    expect(fixed.userReviseApply.outline.storyProse?.[0]).toBe(prose.text);
    expect(fixed.output).toMatchObject(ctx.episodes.get(1)!.episode);
    expect(ctx).toEqual(before);
    delete ctx.userRevise;
    Object.assign(ctx, fixed.userReviseApply);
    expect(review(ctx, [motivation, outline])).toMatchObject({ passed: true, issues: [
      { evidenceVerified: false, requiresRevision: false }, { evidenceVerified: false, requiresRevision: false },
    ] });
  });

  it("reopens a still verified motivation on re-review even when the model says pass and the outline was fixed", () => {
    const ctx = context();
    review(ctx, [motivation, outline]);
    delete ctx.userRevise;
    ctx.outline!.episodes[0]!.goal = goal.text;
    ctx.outline!.storyProse![0] = prose.text;
    expect(buildAutoCreationPrompt("review:2", input, ctx).user).toContain('"locations":["bible.desire"]');
    const second = review(ctx, [motivation]);
    expect(second).toMatchObject({ passed: false, issues: [{ evidenceVerified: true, requiresRevision: true }] });
    expect(automaticStoryRevision(input, second)?.findingIds).toEqual(["R1"]);
  });

  it("refuses an outline-only fix or punctuation-only change when the desire itself is a required target", () => {
    const ctx = context();
    review(ctx, [motivation, outline]);
    for (const edits of [[goal], [goal, { ...desire, text: original.replace("。", "！") }]]) {
      expect(revise(ctx, edits)).toMatchObject({ ok: false, code: "invalid_output", field: "edits", category: "desire_omitted" });
    }
    expect(ctx.bible!.story.desire).toBe(original);
    expect(ctx.outline!.episodes[0]!.goal).toBe(outline.evidence);
  });

  it("enforces the full merged schema and permits retaining a quotation in a corrected context", () => {
    const ctx = context();
    review(ctx, [motivation]);
    expect(revise(ctx, [{ ...desire, text: "字".repeat(151) }]).ok).toBe(false);
    const clarified = { ...desire, text: "她一度误以为徒弟说喊过停机，其实他开机前喊的是‘别开’。她想作证。" };
    const fixed = revise(ctx, [clarified]);
    if (!fixed.ok || !fixed.userReviseApply) throw Error("expected clarified motivation");
    delete ctx.userRevise;
    Object.assign(ctx, fixed.userReviseApply);
    expect(review(ctx, []).passed).toBe(true);
  });

  it.each([legacy, { ...input, checksVersion: AUTO_CREATION_CHECKS_V25 }, { ...input, episodeCount: 2 }])(
    "does not grant the field on older or multi-episode paths (%o)", settings => {
      const ctx = context();
      const result = review(ctx, [motivation, outline], settings);
      expect(result.issues[0]?.requiresRevision).toBe(false);
      expect(buildAutoCreationPrompt(stage, settings, ctx).revisionReferences?.patchTargets).not.toContain("bible.desire");
      expect(revise(ctx, [desire], settings).ok).toBe(false);
    });

  it.each([{ evidence: "并不存在的字句" }, { target: "outline" }, { evidence: "停" }, { suggestion: "仅供参考：换成方言。" },
    { suggestion: "让剧情更精彩。" }, { evidence: "徒弟说喊过停机，她盼着能给他做个旁证，也好过自己一直答不上来。自责" }])(
    "does not open the field or bill a round for an unsupported suggestion (%o)", fields => {
      const ctx = context();
      expect(review(ctx, [{ ...motivation, ...fields }]).passed).toBe(true);
      expect(ctx.userRevise).toBeUndefined();
      const other = context();
      review(other, [{ ...motivation, ...fields }, outline]);
      expect(buildAutoCreationPrompt(stage, input, other).revisionReferences?.patchTargets).not.toContain("bible.desire");
      expect(revise(other, [desire]).ok).toBe(false);
    });

  it("keeps the field frozen for ambiguous quotes, unrelated findings and manual revisions", () => {
    const ctx = context();
    ctx.bible!.synopsis = motivation.evidence;
    review(ctx, [motivation]);
    expect(revise(ctx, [desire]).ok).toBe(false);
    const manual = context();
    review(manual, [motivation]);
    delete manual.userRevise!.automatic;
    expect(buildAutoCreationPrompt(stage, input, manual).revisionReferences?.patchTargets).toBeUndefined();
    expect(revise(manual, [desire]).ok).toBe(false);
  });
});
