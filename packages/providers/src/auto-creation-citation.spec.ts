import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_BIBLE_SCHEMA, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_EPISODE_SCHEMA, AUTO_CREATION_OUTLINE_SCHEMA,
  AUTO_CREATION_PROMPT_V21, AUTO_CREATION_PROMPT_VERSION, AUTO_CREATION_REVIEW_SCHEMA, AUTO_REVIEW_DIMENSIONS,
  autoCreationConstraintsSchema, type AutoCreationFrozenInput, type AutoEpisode, type AutoReview, type AutoReviewOutput,
} from "@ai-drama/contracts";
import {
  type AutoCreationContext, automaticStoryRevision, buildAutoCreationPrompt, openIssues, validateAutoStageOutputWithRecovery,
} from "@ai-drama/domain";
import { autoCreationInitialStageKeys } from "@ai-drama/contracts";
import { AutoCreationEngine, InMemoryAutoCreationStore, autoRunView, newAutoRun } from "./auto-creation-engine";
import { autoFixtureTransport, fixtureAutoReview, type AutoFixtureExchange } from "./auto-creation-fixtures";
import { titleWritingProviderConfigs } from "./text-writing";
import { chatCompletionsAnswer } from "./title-writing-fixtures";

// Condensed, offline reproduction of the two open findings after two rounds on the 23 + 17 + 20 s cut.
const title = "签在扣印上";
const oldProof = "今晚，她本人到店送衣";
const proof = "今晚，小穗本人到店送衣";
const stale = "衣领先递到她手边，她伸向纸的动作才改变这声锁响的含义。";
const payoff = "衣领递到手边，她没接，抵着纸边的两指反而往回一抽。";
const input: AutoCreationFrozenInput = {
  schema: "ads.auto-creation.input.v1", promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION,
  selectionRules: "ads.auto-creation.selection-rules.v1", idea: "雨夜", constraints: autoCreationConstraintsSchema.parse({ genre: "悬疑", subgenre: "心理悬疑" }),
  materials: [], referenceUrls: [], researchFetch: false, episodeCount: 1, episodeSeconds: 60, revisionRounds: 3, callBudget: 12,
  maxOutputTokens: 4096, providerKey: "ff-api", model: "mock",
  authorization: { mode: "auto", proof: "site_session", initiatedBy: "a", executor: "auto-creation-engine" },
};
const scene = (sceneNo: number, action: string, ...shots: [number, string][]) => ({
  sceneNo, action, characterIds: ["C1", "C2"], locationId: "L1", timeOfDay: "雨夜", assetNeeds: ["红外套", "复写纸"], sound: "雨声",
  dialogue: sceneNo === 1 ? [{ characterId: "C1", line: "他们不往这儿找了。", delivery: "气还没喘匀" }] : [],
  shots: shots.map(([seconds, description], i) => ({ shotNo: i + 1, seconds, framing: "近景", description })),
});
function current(): AutoCreationContext {
  const episode: AutoEpisode = {
    schema: AUTO_CREATION_EPISODE_SCHEMA, title, episodeNo: 1, handoffFacts: [oldProof], scenes: [
      scene(1, "吴敏把纸推回扣上，两指没离开过那条纸边。", [3, "两指抵住上两层。"], [5, "吴敏看向大衣。"],
        [5, "许宁翻亮袖扣。"], [6, "纸停稳，露出还衣人一栏。"], [4, "许宁写了姓，末笔被扣顶弯。"]),
      scene(2, "许宁压住纸，拧锁，递出衣领。", [4, "玻璃里眼睛跟着笔走。"], [3, "压实袖扣，反锁。"],
        [6, "吴敏看向旋钮。"], [4, "许宁用指腹接压底页侧角，送出衣领。"]),
      scene(3, "吴敏舍衣抽纸。", [8, "吴敏两指把上两层朝自己抽开半寸。"], [12, `底页写着“${oldProof}”。蓝色的许字末笔弯在扣印上。`]),
    ],
  };
  return {
    episodes: new Map([[1, { stageKey: "revise:2:episode:1", episode }]]), reviews: [],
    bible: {
      schema: AUTO_CREATION_BIBLE_SCHEMA, title, logline: "失踪女孩的母亲雨夜来认领红外套。", synopsis: "店员识破了复写签条的用意。",
      story: { protagonistId: "C1", desire: "找女儿", weakness: "急切", goal: "找目击者", stakes: "找不到女儿", obstacles: ["无人目击"],
        keyChoices: [{ choice: "让店员签字", consequence: "被识破" }], twist: { reveal: "底层是目击证明", setups: ["露出的蓝边"] },
        payoffs: [stale], ending: "店员停笔。", causalChain: ["推纸", "反锁", "抽纸"] },
      characters: ["吴敏", "许宁", "小穗"].map((name, i) => ({ id: `C${i + 1}`, name, identity: ["母亲", "店员", "女儿"][i]!,
        goal: "找回家人", weakness: "急切", motivation: "寻人", voice: "低声", presence: i === 2 ? "mentioned" : "on_screen" })),
      relationships: [], props: [{ id: "P1", name: "底页", purpose: "作为目击证明", ownerId: "C1", change: `预填“${oldProof}”` }],
      locations: [{ id: "L1", name: "洗衣店", intExt: "INT", timeOfDay: "雨夜", layout: "门边折衣台", productionNotes: "同期声" }],
    },
    outline: {
      schema: AUTO_CREATION_OUTLINE_SCHEMA, resolution: "签字末笔弯在扣印上。",
      episodes: [{ episodeNo: 1, title, opening: "进店", goal: "认衣", obstacle: "无人见过小穗", action: "请店员签字",
        turn: "店员反锁", result: "识破骗签", newInformation: oldProof, emotionShift: "惊惧到恍然", handoff: "店员停笔", characterIds: ["C1", "C2"], locationIds: ["L1"] }],
      storyProse: [
        "雨夜，洗衣店即将打烊，吴敏冒着大雨进门。她女儿小穗失踪了，大家已经不往这条街上找了。红外套的领子就在她手边，她却没有去拿。她先说起衣袖里那颗缝反的扣子。许宁翻开袖口，扣子果然贴在手腕那一面。",
        "吴敏让她签在还衣人一栏。许宁刚写下姓，末笔就让纸下的硬扣给顶弯了。她从门上的玻璃反光里看见吴敏的目光一直追着自己的笔尖。她没有再写，一手压住纸，一手把店门反锁。吴敏看着门锁，一时没有说话。",
        `许宁把衣领递过去。吴敏的两根手指从一开始就没有离开纸边，这时往回一抽，露出半个蓝字。许宁揭起复写层。底页写的是“${oldProof}”，旁边印下了她那个没能写完的签名。弯曲的末笔恰好落在那枚扣子的浅印上。`,
      ],
    },
  };
}
const issues: AutoReview["issues"] = [
  { id: "R1", dimension: "goalStakes", severity: "medium", target: "episode:1", evidence: oldProof,
    problem: "底页离店后无法指明是谁露面。", suggestion: `统一预填行为“${proof}”，不增加对白。` },
  { id: "R2", dimension: "causality", severity: "medium", target: "bible", evidence: stale,
    problem: "两指一直压住纸边，再次伸手会多一次松手。", suggestion: payoff },
];
function review(ctx: AutoCreationContext, round: number, notes: AutoReview["issues"]) {
  const reply: AutoReview = { ...fixtureAutoReview(round, {}, true), schema: AUTO_CREATION_REVIEW_SCHEMA, verdict: "pass", issues: notes,
    dimensions: AUTO_REVIEW_DIMENSIONS.map(key => ({ key, assessment: "已核对", internalScore: 4 })) };
  const stageKey = `review:${round}`;
  const checked = validateAutoStageOutputWithRecovery(stageKey, JSON.stringify(reply), input, ctx);
  if (!checked.ok) throw new Error(checked.code);
  const output = checked.output as AutoReviewOutput;
  ctx.reviews.push({ stageKey, review: output });
  return output;
}

function finalPatch(ctx: AutoCreationContext) {
  const replacements = [
    { target: "bible.prop.P1.change", text: `预填“${proof}”` },
    { target: "bible.payoffs.1", text: payoff },
    { target: "story.3", text: ctx.outline!.storyProse![2]!.replace(oldProof, proof) },
    { target: "outline.newInformation", text: proof },
    { target: "scene.3.shot.2.description", text: `底页写着“${proof}”。蓝色的许字末笔弯在扣印上。` },
    { target: "handoff.1", text: proof },
  ];
  return { episodeNo: 1, edits: replacements, changes: [
    { issueId: "R1", change: "明确底页所指人物。" }, { issueId: "R2", change: "指尖保持在纸边。" },
  ] };
}

describe("V23 《签在扣印上》", () => {
  it("runs three revisions on a simulated FF channel and ends at 12 with the bottom sheet and timing repaired", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const store = new InMemoryAutoCreationStore();
    store.addProject(workspaceId, projectId);
    const ctx = current();
    const draft = structuredClone(ctx.episodes.get(1)!.episode);
    const first = draft.scenes[0]!.dialogue[0]!;
    const second = draft.scenes[1]!;
    const line = first.line;
    const action = second.action;
    first.line = "这件，让我认认。";
    second.action = "许宁递出衣领。";
    const now = new Date("2026-12-26T00:00:00Z");
    const model = "vendor/writer-v1";
    const run = newAutoRun({ ...input, workspaceId, projectId, actorId: "server-owner", idempotencyKey: "receipt",
      now, providerKey: "ff-api", model, writingCredential: "feature" });
    await store.createRun(run, autoCreationInitialStageKeys(1), {
      maxActiveRuns: 1, sinceIso: now.toISOString(), maxCallsPerDay: 100, requiredCalls: 6,
    });
    const seen: AutoFixtureExchange[] = [];
    const reply = (value: unknown) => ({ status: 200, body: { ...chatCompletionsAnswer(value), model } });
    const engine = new AutoCreationEngine({
      workspaceId, store, providers: titleWritingProviderConfigs({}), maxCallsPerDay: 100, clock: () => now,
      featureCredential: async () => ({ apiKey: "synthetic-ff-secret", models: [model], url: "https://api.playhubs.cn/v1/chat/completions" }),
      transport: autoFixtureTransport({ seen, override(stage) {
        if (stage === "bible") return reply(ctx.bible);
        if (stage === "outline") return reply(ctx.outline);
        if (stage === "episode:1") return reply(draft);
        if (stage === "review:1" || stage === "review:2") {
          const opening = stage === "review:1";
          return reply({ ...fixtureAutoReview(opening ? 1 : 2, {}, true), issues: [{ id: "R1", severity: "high", target: "episode:1",
            dimension: opening ? "motivation" : "causality", evidence: opening ? first.line : second.action,
            problem: opening ? "找衣服的动机不明。" : "少了压纸和反锁的动作。", suggestion: opening ? line : action }] });
        }
        if (stage === "revise:1:episode:1" || stage === "revise:2:episode:1") {
          const opening = stage === "revise:1:episode:1";
          return reply({ episodeNo: 1, edits: [opening ? { target: "scene.1.dialogue.1.line", text: line }
            : { target: "scene.2.action", text: action }], changes: [{ issueId: "R1", change: opening ? "补动机。" : "补动作。" }] });
        }
        if (stage === "review:3") return reply({ ...fixtureAutoReview(3, {}, true), issues });
        if (stage === "revise:3:episode:1") return reply(finalPatch(ctx));
      } }),
    });
    await engine.drive(run.id);
    await engine.drive(run.id);
    const result = autoRunView((await store.getRunById(workspaceId, run.id))!);
    expect(result).toMatchObject({ callsUsed: 12, callCap: 12, revisionRoundsUsed: 3, quality: "passed",
      state: "completed", storySave: "saved", currentEpisodes: { "episode:1": "revise:3:episode:1" } });
    expect(seen).toHaveLength(12);
    expect(seen.at(-1)?.stage).toBe("review:4");
    const last = seen.at(-1)!.user;
    expect(last).toContain(proof);
    expect(last).toContain(payoff);
    expect(last).not.toContain(oldProof);
    expect(last).not.toContain(stale);
    expect(store.projects.get(projectId)?.stories[0]?.text).toContain(proof);
  });

  it("locates the verified lines across documents, assembles the third patch and rechecks the complete cut", () => {
    const ctx = current();
    const source = structuredClone(ctx);
    const before = review(ctx, 3, issues);
    expect(openIssues(before).map(i => i.id)).toEqual(["R1", "R2"]);
    ctx.userRevise = automaticStoryRevision(input, before)!;
    const stage = "revise:3:episode:1";
    const request = buildAutoCreationPrompt(stage, input, ctx);
    const locations = request.user.slice(request.user.indexOf("<<<已核验引文"));
    const answer = finalPatch(ctx);
    for (const { target } of answer.edits) expect(locations).toContain(`"${target}"`);
    const result = validateAutoStageOutputWithRecovery(stage, JSON.stringify(answer), input, ctx);
    if (!result.ok) throw new Error(result.code);
    const { changes: _changes, ...episode } = result.output as AutoEpisode & { changes: unknown };
    const after: AutoCreationContext = { ...result.userReviseApply, episodes: new Map([[1, { stageKey: stage, episode }]]), reviews: ctx.reviews };
    const prompt = buildAutoCreationPrompt("review:4", input, after);
    expect(prompt.user).not.toContain("<<<已核验引文");
    expect(prompt.user).toContain(payoff);
    expect(prompt.user.split(proof).length - 1).toBe(5);
    expect(prompt.user).not.toContain(oldProof);
    const shots = episode.scenes.flatMap(s => s.shots);
    expect(shots).toHaveLength(11);
    expect(shots.reduce((n, shot) => n + shot.seconds, 0)).toBe(60);
    expect(episode.scenes.slice(0, 2)).toEqual(source.episodes.get(1)!.episode.scenes.slice(0, 2));
    expect(review(after, 4, [])).toMatchObject({ deterministic: [], passed: true });
    expect(ctx.episodes).toEqual(source.episodes);
    expect(ctx.bible).toEqual(source.bible);
    expect(ctx.outline).toEqual(source.outline);
  });

  it("locates the same line in dialogue and shot, but never leaks addresses from another episode", () => {
    const ctx = current();
    const draft = ctx.episodes.get(1)!.episode;
    const line = draft.scenes[0]!.dialogue[0]!.line;
    draft.scenes[0]!.shots[1]!.description = `许宁说“${line}”`;
    ctx.episodes.set(2, { stageKey: "episode:2", episode: { ...draft, episodeNo: 2, handoffFacts: [line] } });
    const note = { ...issues[0]!, dimension: "dialogue" as const, evidence: line, problem: "说话者错位。", suggestion: "改为吴敏说，保留原台词。" };
    review(ctx, 1, [note, { ...note, id: "R2", target: "episode:2" }]);
    const request = buildAutoCreationPrompt("revise:1:episode:1", { ...input, episodeCount: 2 }, ctx);
    const locations = request.user.slice(request.user.indexOf("<<<已核验引文"));
    expect(locations).toContain('"scene.1.dialogue.1.line"');
    expect(locations).toContain('"scene.1.shot.2.description"');
    expect(locations).not.toContain('"handoff.1"');
    expect(locations).not.toContain('"R2"');
  });

  it("points reviewers to remaining matches after partial repair without inferring a new defect or exposing unverified notes", () => {
    const ctx = current();
    review(ctx, 2, [...issues, { ...issues[0]!, id: "R3", evidence: "红外套复写纸", problem: "这句拼接了两个字段。" }]);
    ctx.episodes.get(1)!.episode.scenes[2]!.shots[1]!.description = proof;
    const prompt = buildAutoCreationPrompt("review:3", input, ctx).user;
    expect(prompt).not.toContain("这句拼接了两个字段。");
    expect(prompt).toContain('"bible.prop.P1.change"');
    expect(prompt).not.toContain('"scene.3.shot.2.description"');
    expect(review(ctx, 3, []).passed).toBe(true);
    const legacy = { ...input, promptVersion: AUTO_CREATION_PROMPT_V21, revisionRounds: 2 };
    const oldPrompt = buildAutoCreationPrompt("review:3", legacy, { ...ctx, reviews: ctx.reviews.slice(0, 1) }).user;
    expect(oldPrompt).toContain("全局一致性核对");
    expect(oldPrompt).not.toContain("<<<已核验引文");
    expect(oldPrompt).toContain("这句拼接了两个字段。");
  });
});
