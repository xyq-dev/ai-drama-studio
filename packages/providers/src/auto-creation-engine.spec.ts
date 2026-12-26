import { describe, expect, it, vi } from "vitest";
import {
  AUTO_CREATION_CHECKS_VERSION,
  AUTO_CREATION_EPISODE_SCHEMA,
  AUTO_CREATION_LEGACY_PROMPT_VERSION,
  AUTO_CREATION_PROMPT_V18,
  AUTO_CREATION_PROMPT_V19,
  AUTO_CREATION_PROMPT_V20,
  AUTO_CREATION_PROMPT_V21,
  AUTO_CREATION_PROMPT_V22,
  AUTO_CREATION_PROMPT_V23,
  AUTO_CREATION_PROMPT_V24,
  AUTO_CREATION_CHECKS_V25,
  AUTO_CREATION_CHECKS_V24,
  AUTO_CREATION_CHECKS_V23,
  AUTO_CREATION_PROMPT_VERSION,
  AUTO_CREATION_RESEARCH_ANSWER_SCHEMA,
  AUTO_VIEWING_DURATION_REASONS,
  autoCreationHardCap,
  autoCreationNormalCalls,
  autoCreationWorstCalls,
  autoCreationInitialStageKeys,
  autoCreationConstraintsSchema,
  autoBibleSchema,
  autoErrorParts,
  autoRevisionPatchSchema,
  autoRevisionSchema,
  type AutoCreationConstraints,
  type AutoCreationFrozenInput,
  type AutoDirectionsOutput,
  type AutoOutline,
  type AutoResearch,
  type TitleWritingProviderKey,
} from "@ai-drama/contracts";
import { AUTO_DRAFT_BANNER, autoContextFromStages, autoPackageJson, autoPackageMarkdown, AUTO_CREATION_SYSTEM_PROMPTS, validateAutoStageOutput } from "@ai-drama/domain";
import { titleWritingProviderConfigs, type WritingProviderConfig } from "./text-writing";
import { encodeUserReviseDepends, planAutoUserRevise } from "@ai-drama/domain";
import { AutoCreationEngine, InMemoryAutoCreationStore, autoRunView, autoScriptsOf, autoUncertainCallIds, hashAutoCreationInput, hashAutoResume, hashAutoUserRevise, newAutoRun, type AutoCreationEngineDeps } from "./auto-creation-engine";
import {
  AUTO_FIXTURE_UNPLACED, autoFixtureBlock, autoFixtureTransport, fixtureAutoCreativeDirections, fixtureAutoBible, fixtureAutoEpisode, fixtureAutoOutline, fixtureAutoResearchV1, fixtureAutoResearchV2,
  fixtureAutoReview, fixtureAutoStoryProse, type AutoFixtureExchange, type AutoFixturePlan,
} from "./auto-creation-fixtures";
import { chatCompletionsAnswer, messagesAnswer } from "./title-writing-fixtures";

const WS = "11111111-1111-4111-8111-111111111111";
const P1 = "22222222-2222-4222-8222-222222222222";
const FROZEN_V19 = { promptVersion: "ads.auto-creation.prompt.v17", checksVersion: "ads.auto-creation.checks.v19" } as const;
const FROZEN_V20 = { promptVersion: "ads.auto-creation.prompt.v17", checksVersion: "ads.auto-creation.checks.v20" } as const;
const START = Date.parse("2026-10-18T00:00:00Z");

function providers(): Record<TitleWritingProviderKey, WritingProviderConfig> {
  return titleWritingProviderConfigs({ ANTHROPIC_API_KEY: "sk-ant-api03-test-secret-0123456789", TITLE_WRITING_ANTHROPIC_MODELS: "m-1" });
}

interface Setup {
  episodeCount?: number;
  autoStoryboardAfterScripts?: boolean;
  idea?: string;
  constraints?: Partial<AutoCreationConstraints>;
  revisionRounds?: number;
  callBudget?: number;
  plan?: AutoFixturePlan;
  providers?: Record<TitleWritingProviderKey, WritingProviderConfig>;
  providerKey?: AutoCreationFrozenInput["providerKey"];
  model?: string;
  featureCredential?: AutoCreationEngineDeps["featureCredential"];
  versions?: Pick<AutoCreationFrozenInput, "promptVersion" | "checksVersion">;
  maxCallsPerDay?: number;
  onMembershipSignal?: AutoCreationEngineDeps["onMembershipSignal"];
  override?: NonNullable<Parameters<typeof autoFixtureTransport>[0]>["override"];
  leaseMs?: number;
}

async function setup(options: Setup = {}) {
  let now = START;
  const clock = () => new Date(now);
  const advance = (ms: number) => { now += ms; };
  const store = new InMemoryAutoCreationStore();
  const episodeCount = options.episodeCount ?? 1;
  const rounds = options.revisionRounds ?? 2;
  store.addProject(WS, P1, episodeCount);
  const run = newAutoRun({
    workspaceId: WS, projectId: P1, actorId: "server-owner", idempotencyKey: "key-1",
    idea: options.idea ?? "", constraints: autoCreationConstraintsSchema.parse(options.constraints ?? {}), materials: [], referenceUrls: [],
    researchFetch: false, episodeCount, episodeSeconds: 60, revisionRounds: rounds,
    autoStoryboardAfterScripts: options.autoStoryboardAfterScripts,
    callBudget: options.callBudget ?? autoCreationHardCap(episodeCount, rounds, options.versions?.promptVersion), providerKey: options.providerKey ?? "anthropic", model: options.model ?? "m-1",
    ...(options.featureCredential ? { writingCredential: "feature" as const } : {}),
    versions: options.versions,
    authorization: { mode: "auto", proof: "site_session", initiatedBy: "server-owner", executor: "auto-creation-engine" }, now: clock(),
  });
  const created = await store.createRun(run, autoCreationInitialStageKeys(episodeCount), {
    maxActiveRuns: 1, sinceIso: new Date(now - 86_400_000).toISOString(), maxCallsPerDay: 100, requiredCalls: autoCreationNormalCalls(episodeCount),
  });
  expect(created.kind).toBe("created");
  const seen: AutoFixtureExchange[] = [];
  const engine = new AutoCreationEngine({
    workspaceId: WS, store, providers: options.providers ?? providers(), maxCallsPerDay: options.maxCallsPerDay ?? 100, clock,
    featureCredential: options.featureCredential,
    onMembershipSignal: options.onMembershipSignal,
    transport: autoFixtureTransport({ plan: options.plan, seen, override: options.override }), leaseMs: options.leaseMs ?? 240_000,
  });
  const view = async () => autoRunView((await store.getRunById(WS, run.id))!);
  return { store, run, engine, seen, view, advance, clock };
}

describe("FF API automatic creation", () => {
  const providerKey = "ff-api" as const;
  const model = "vendor/writer-v1";
  const binding = { apiKey: "synthetic-ff-secret", models: [model], url: "https://api.playhubs.cn/v1/chat/completions" };
  const ffReply = (value: unknown, finish = "stop") => ({ status: 200, body: { ...chatCompletionsAnswer(value, finish), model } });

  describe("V25 topic recovery", () => {
    // Synthetic wording reproduces the diagnostic from the first 静音之后 attempt. No rejected answer was retained.
    const unsourced = "观众会在前10秒决定是否继续看。";
    const invalid = fixtureAutoCreativeDirections();
    invalid.candidates[0]!.differentiation = unsourced;
    const topicRun = (options: Setup = {}, repeat = false) => setup({ providerKey, model, featureCredential: async () => binding,
      override(stage, attempt) {
        if (stage === "directions" && (attempt === 1 || repeat)) return ffReply(invalid);
      }, ...options });

    it.each([undefined, 7])("reuses research and spends one extra attempt through review with cap %s", async callBudget => {
      const { engine, run, store, seen, view } = await topicRun({ callBudget });
      await engine.drive(run.id);
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "completed", quality: "passed", callsUsed: 7, revisionRoundsUsed: 0 });
      expect(seen.map(item => item.stage)).toEqual(["research", "directions", "directions", "bible", "outline", "episode:1", "review:1"]);
      expect(store.calls.slice(1, 3)).toMatchObject([
        { state: "rejected", attemptNo: 1, errorCode: "unsourced_number@candidates[0].differentiation:digits+market_statistic+viewing_duration+not_pending" },
        { state: "completed", attemptNo: 2 },
      ]);
      expect(seen[1]!.user).toContain("单集目标时长仅用于创作设计");
      expect(seen[2]!.user).toContain("上次选题含无依据的统计数字");
      expect(store.calls[1]!.requestHash).not.toBe(store.calls[2]!.requestHash);
      expect(JSON.stringify([seen, store.calls, store.stages])).not.toContain(unsourced);
    });

    it.each([
      { name: "second refusal", options: {}, count: 3 },
      { name: "no room for review", options: { callBudget: 6 }, count: 2 },
      { name: "corrections disabled", options: { revisionRounds: 0 }, count: 2 },
      { name: "workspace quota", options: { maxCallsPerDay: 2 }, count: 2 },
      { name: "V24", options: { versions: { promptVersion: AUTO_CREATION_PROMPT_V24, checksVersion: AUTO_CREATION_CHECKS_V25 } }, count: 2 },
    ])("stops on $name without looping", async ({ options, count }) => {
      const { engine, run, seen, view } = await topicRun(options, true);
      await engine.drive(run.id);
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "partial", callsUsed: count });
      expect(seen).toHaveLength(count);
      expect(seen.at(-1)!.stage).toBe("directions");
      if (options.versions) expect(seen[1]!.user).not.toContain("单集目标时长仅用于创作设计");
    });

    it.each(["invalid", "unknown"])("does not retry %s topic responses", async outcome => {
      const { engine, run, seen, store } = await topicRun({ override(stage) {
        if (stage === "directions") return outcome === "unknown" ? "throw" : ffReply({ candidates: [] });
      } });
      await engine.drive(run.id);
      expect(seen).toHaveLength(2);
      expect(store.calls[1]?.state).toBe(outcome === "unknown" ? "unknown" : "rejected");
    });
  });

  it("corrects a missing motivation edit once and reviews the merged story", async () => {
    const oldDesire = "徒弟说喊过停机，她盼着能给他做个旁证。";
    const fixed = "徒弟说开机前喊过‘别开’，她盼着能给他做个旁证。";
    const issue = { id: "R1", target: "bible", dimension: "motivation", severity: "low", evidence: "徒弟说喊过停机",
      problem: "动机混淆警告时点。", suggestion: "明确开机前就曾警告。" };
    const { engine, run, store, seen, view } = await setup({ providerKey, model, featureCredential: async () => binding,
      override(stage, attempt) {
        if (stage === "bible") {
          const bible = fixtureAutoBible();
          return ffReply({ ...bible, story: { ...bible.story, desire: oldDesire } });
        }
        if (stage === "review:1") return ffReply({ ...fixtureAutoReview(1, {}, true), issues: [issue] });
        if (stage === "revise:1:episode:1") return ffReply({ episodeNo: 1, changes: [{ issueId: "R1", change: issue.suggestion }],
          edits: [attempt === 1 ? { target: "scene.1.sound", text: "门口风声。" } : { target: "bible.desire", text: fixed }] });
      } });
    await engine.drive(run.id);
    expect(store.calls[6]).toMatchObject({ state: "rejected", errorCode: "invalid_output@edits:desire_omitted" });
    expect(seen[7]!.user).toContain("请同时修正审稿明确指出的 story.desire");
    expect(seen[8]!.stage).toBe("review:2");
    expect(seen[8]!.user).toContain(fixed);
    expect(await view()).toMatchObject({ state: "completed", quality: "passed", callsUsed: 9, revisionRoundsUsed: 1 });
  });

  it("sends every stage to the frozen FF model without storing the key in the run", async () => {
    const featureCredential = vi.fn(async () => binding);
    const { engine, run, store, view, seen } = await setup({ providerKey, model, featureCredential });
    expect(run.input).toMatchObject({ providerAdapter: "ff-api.chat-completions.v1", writingCredential: "feature" });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", storySave: "saved", providerKey, model, callsUsed: 6 });
    expect(featureCredential).toHaveBeenCalledWith({ id: run.id, providerKey, model });
    expect(seen).toHaveLength(6);
    for (const request of seen) {
      expect(request).toMatchObject({ model, url: binding.url, authorization: "Bearer " + binding.apiKey });
    }
    expect(JSON.stringify(await store.getRunById(WS, run.id))).not.toContain(binding.apiKey);
  });

  describe("《别看我的》— actionable review notes despite a model pass", () => {
    const scene = (sceneNo: number, action: string, sound: string, ...shots: [number, string][]) => ({
      sceneNo, locationId: "L1", timeOfDay: "深夜", characterIds: ["C1", "C2"], action, sound,
      dialogue: sceneNo === 1 ? [{ characterId: "C1", line: "别看我的，您听。", delivery: "低声" }] : [],
      shots: shots.map(([seconds, description], i) => ({ shotNo: i + 1, seconds, framing: "近景", description })), assetNeeds: [],
    });
    const draft = {
      schema: AUTO_CREATION_EPISODE_SCHEMA, episodeNo: 1, title: "别看我的", handoffFacts: ["林素擦去自己写的四个字。"],
      scenes: [
        scene(1, "林素盖住稿纸。", "一声“妈”，尾音骤断，紧跟纸边轻轻一声“沙”。", [7, "林素的手盖住纸。"]),
        scene(2, "周宁敲空格起播。“妈”刚完，林素按停，推纸。", "键响。", [10, "两只手和键盘同框。"]),
        scene(3, "周宁把试听起点往前挪两秒。他点播放。林素照旧按停、推纸。", "稿纸擦到桌缝。", [8, "鼠标左移。"], [8, "播放头在人声前。"]),
        scene(4, "周宁从头放完，写下“听不清”。", "四下擦字声。", [12, "从周宁点播放起不切。"], [15, "林素擦去“别怪自己”。"]),
      ],
    };
    const timing = { id: "R1", target: "episode:1", dimension: "causality", severity: "medium",
      evidence: "尾音骤断，紧跟纸边轻轻一声“沙”。", problem: "首场与第二场按停的落点不同，观众会误以为录音被剪过。",
      suggestion: "首场让“妈”完整落音再按停，与第二场的停点一致。" } as const;
    const cue = { id: "R2", target: "episode:1", dimension: "twistSetup", severity: "medium",
      evidence: "他点播放。林素照旧按停、推纸。", problem: "林素低头时缺少起播信号，按早两秒显得巧合。",
      suggestion: "第三场让周宁像第二场一样敲空格起播，林素听见键响后默数。" } as const;
    const reset = { id: "R3", target: "episode:1", dimension: "feasibility", severity: "low",
      evidence: "从周宁点播放起不切。", problem: "播放头还停在人声前，长镜头漏掉了回到文件头的动作。",
      suggestion: "第四场让周宁先用鼠标点回文件头再按空格播放，长镜头从复位动作开始。" } as const;
    const edits = {
      R1: { target: "scene.1.sound", text: "一声“妈”完整落音，按停后纸边沙响。" },
      R2: { target: "scene.3.action", text: "周宁把起点往前挪两秒，敲空格起播。林素听到键响，默数后按停、推纸。" },
      R3: { target: "scene.4.shot.1.description", text: "周宁点回文件头，再按播放，全程不切。" },
    };
    type Note = (typeof timing | typeof cue | typeof reset) | (Omit<typeof timing, "evidence" | "severity"> & { evidence: string; severity: "high" });
    const setupNotes = (rounds: Note[][], options: Pick<Setup, "versions" | "revisionRounds" | "callBudget"> = {}) =>
      setup({ ...options, providerKey, model, featureCredential: async () => binding, override(stage) {
        if (stage === "episode:1") return ffReply(draft);
        if (!stage.startsWith("review:") && !stage.startsWith("revise:")) return;
        const round = Number(stage.split(":")[1]);
        const issues = rounds[round - 1] ?? [];
        if (stage.startsWith("review:")) return ffReply({ ...fixtureAutoReview(round, {}, !options.versions), verdict: "pass", issues });
        return ffReply({ episodeNo: 1,
          edits: issues.map(issue => edits[issue.id]),
          changes: issues.map(issue => ({ issueId: issue.id, change: issue.suggestion })) });
      } });

    const overlong = "退回的音效说明不能回显。" + "室外汽车驶过，键响仍可分辨。".repeat(7);
    const repairRun = (options: Pick<Setup, "versions" | "callBudget" | "maxCallsPerDay"> = {}, repeat = false) => {
      let attempt = 0;
      const issues = [timing, cue, reset];
      return setup({ ...options, providerKey, model, featureCredential: async () => binding, revisionRounds: 3, override(stage) {
        if (stage === "episode:1") return ffReply(draft);
        if (!stage.startsWith("review:") && !stage.startsWith("revise:")) return;
        const round = Number(stage.split(":")[1]);
        const note = issues[round - 1];
        if (stage.startsWith("review:")) return ffReply({ ...fixtureAutoReview(round, {}, true), verdict: "pass", issues: note ? [note] : [] });
        const edit = round === 1 && (++attempt === 1 || repeat) ? { target: "scene.1.sound", text: overlong } : edits[note!.id];
        return ffReply({ episodeNo: 1, edits: [edit], changes: [{ issueId: note!.id, change: note!.suggestion }] });
      } });
    };

    it("V24 retries only the refused patch with a safe field hint, then finishes review on call 13", async () => {
      const { engine, run, seen, view, store } = await repairRun();
      await engine.drive(run.id);
      await engine.drive(run.id);
      const result = await view();
      expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 13, callCap: null, revisionRoundsUsed: 3 });
      expect(seen).toHaveLength(13);
      expect(seen[7]!.user).toContain("第1场声音说明超过80字");
      expect(seen[7]!.user).not.toContain(overlong);
      expect(JSON.stringify(result)).not.toContain(overlong);
      expect(seen.at(-1)!.stage).toBe("review:4");
      expect(store.calls.slice(6, 8)).toMatchObject([
        { state: "rejected", errorCode: "invalid_output@scenes[0].sound:too_big", attemptNo: 1 },
        { state: "completed", attemptNo: 2 },
      ]);
      expect(store.calls[6]!.requestHash).not.toBe(store.calls[7]!.requestHash);
      expect(new Set(store.calls.map(call => call.id)).size).toBe(13);
    });

    it.each([
      { name: "same defect twice", options: {}, total: 8 },
      { name: "not enough for correction and review", options: { callBudget: 8 }, total: 7 },
      { name: "workspace quota", options: { maxCallsPerDay: 7 }, total: 7 },
      { name: "V23", options: { versions: { promptVersion: AUTO_CREATION_PROMPT_V23, checksVersion: AUTO_CREATION_CHECKS_V24 } }, total: 7 },
    ])("V24 stops on $name and never bills an unreviewed loop", async ({ options, total }) => {
      const { engine, run, seen, view } = await repairRun(options, true);
      await engine.drive(run.id);
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "partial", callsUsed: total, currentEpisodes: { "episode:1": "episode:1" } });
      expect(seen).toHaveLength(total);
      expect(seen.slice(6).every(request => request.stage === "revise:1:episode:1")).toBe(true);
    });

    it("merges three notes in one patch and rechecks the whole episode while preserving the original", async () => {
      const { engine, run, seen, view } = await setupNotes([[timing, cue, reset]]);
      await engine.drive(run.id);
      const result = await view();
      expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 8, callCap: null, revisionRoundsUsed: 1 });
      expect(seen.slice(5).map(s => s.stage)).toEqual(["review:1", "revise:1:episode:1", "review:2"]);
      expect(seen[6]!.system).toContain("auto_revision_patch");
      for (const note of [timing, cue, reset]) expect(seen[6]!.user).toContain(note.suggestion);
      const merged = structuredClone(draft);
      merged.scenes[0]!.sound = edits.R1.text;
      merged.scenes[2]!.action = edits.R2.text;
      merged.scenes[3]!.shots[0]!.description = edits.R3.text;
      expect(result.stages.find(s => s.stageKey === "episode:1")!.output).toEqual(draft);
      expect(result.stages.find(s => s.stageKey === "revise:1:episode:1")!.output).toMatchObject(merged);
      expect(autoFixtureBlock(seen[7]!.user, "待审：episode:1")).toEqual(merged);
    });

    it("frozen V21 keeps its two-round limit and original selection rules", async () => {
      const { engine, run, seen, view } = await setupNotes([[reset], [timing], [cue]], {
        versions: { promptVersion: AUTO_CREATION_PROMPT_V21, checksVersion: AUTO_CREATION_CHECKS_VERSION },
      });
      await engine.drive(run.id);
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "completed", callsUsed: 10, callCap: 12, revisionRoundsUsed: 2,
        quality: "needs_work", errorCode: "revision_rounds_exhausted", openIssues: [{ id: cue.id }] });
      expect(seen.slice(6).map(s => s.stage)).toEqual(["revise:1:episode:1", "review:2", "revise:2:episode:1", "review:3"]);
    });

    it.each([true, false])("spends exactly twelve calls through the third patch and fourth review (frozen V22: %s)", async legacy => {
      const { engine, run, seen, view } = await setupNotes([[timing], [cue], [reset]], { revisionRounds: 3,
        ...(legacy && { versions: { promptVersion: AUTO_CREATION_PROMPT_V22, checksVersion: AUTO_CREATION_CHECKS_V23 } }) });
      expect(run.input.revisionRounds).toBe(3);
      await engine.drive(run.id);
      await engine.drive(run.id);
      const result = await view();
      expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 12, callCap: legacy ? 12 : null, revisionRoundsUsed: 3,
        openIssues: [], currentEpisodes: { "episode:1": "revise:3:episode:1" } });
      expect(seen.slice(-2).map(s => s.stage)).toEqual(["revise:3:episode:1", "review:4"]);
      for (const request of seen.filter(s => s.stage.startsWith("review:"))) {
        expect(request.user.includes("viewerChecks")).toBe(!legacy);
        expect(request.system.includes("viewerChecks")).toBe(!legacy);
      }
      const merged = structuredClone(draft);
      merged.scenes[0]!.sound = edits.R1.text;
      merged.scenes[2]!.action = edits.R2.text;
      expect(autoFixtureBlock(seen[10]!.user, "当前剧本")).toEqual(merged);
      merged.scenes[3]!.shots[0]!.description = edits.R3.text;
      expect(autoFixtureBlock(seen[11]!.user, "待审：episode:1")).toEqual(merged);
      expect(seen).toHaveLength(12);
      expect(JSON.stringify({ result, seen })).not.toContain("storyCheckpoint");
    });

    it("stops before a third edit if only one call remains", async () => {
      const { engine, run, seen, view } = await setupNotes([[timing], [cue], [reset]], { revisionRounds: 3, callBudget: 11 });
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ callsUsed: 10, quality: "needs_work", errorCode: "revision_budget_exhausted",
        revisionRoundsUsed: 2, openIssues: [{ id: reset.id }] });
      expect(seen.at(-1)?.stage).toBe("review:3");
    });

    it("keeps the best reviewed episode when the third patch makes the remaining problems worse", async () => {
      const { engine, run, seen, view, store } = await setupNotes([[timing], [cue], [reset], [
        { ...timing, severity: "high", evidence: edits.R1.text },
      ]], { revisionRounds: 3 });
      await engine.drive(run.id);
      const result = await view();
      expect(result).toMatchObject({ callsUsed: 12, quality: "needs_work", errorCode: "revision_regressed",
        revisionRoundsUsed: 3, currentEpisodes: { "episode:1": "revise:2:episode:1" }, openIssues: [{ id: reset.id }] });
      expect(result.stages.find(s => s.stageKey === "review:4")?.output).toMatchObject({ retainedReviewKey: "review:3" });
      expect(result.stages.find(s => s.stageKey === "revise:3:episode:1")).toMatchObject({ supersededBy: "revise:2:episode:1" });
      expect(result.stages.find(s => s.stageKey === "revise:2:episode:1")).toMatchObject({ supersededBy: null, upstreamChanged: false });
      expect(seen).toHaveLength(12);
      const bundle = (await store.getRunById(WS, run.id))!;
      expect(autoScriptsOf(bundle)[0]?.stageKey).toBe("revise:2:episode:1");
    });

    it("keeps a frozen v20 episode-only patch actionable without granting it v21 setting edits", async () => {
      const { engine, run, seen, view } = await setupNotes([[timing]], {
        versions: { promptVersion: AUTO_CREATION_PROMPT_V20, checksVersion: "ads.auto-creation.checks.v22" },
      });
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "completed", quality: "passed", callsUsed: 8, revisionRoundsUsed: 1 });
      expect(seen[6]!.user).toContain("设定、大纲、故事正文均已冻结");
      expect(autoFixtureBlock(seen[7]!.user, "待审：设定档案 bible")).toEqual(fixtureAutoBible());
      expect(autoFixtureBlock(seen[7]!.user, "待审：分集大纲 outline")).toEqual(autoFixtureBlock(seen[5]!.user, "待审：分集大纲 outline"));
    });

    it.each([
      { versions: { promptVersion: AUTO_CREATION_PROMPT_V19, checksVersion: AUTO_CREATION_CHECKS_VERSION } },
      { revisionRounds: 0 },
      { callBudget: 7 },
    ])("keeps the draft and spends no extra calls for %o", async settings => {
      const { engine, run, seen, view } = await setupNotes([[timing, cue, reset]], settings);
      await engine.drive(run.id);
      const result = await view();
      expect(result).toMatchObject({ state: "completed", callsUsed: 6, revisionRoundsUsed: 0, currentEpisodes: { "episode:1": "episode:1" } });
      if (settings.versions) expect(result.quality).toBe("passed");
      if (settings.callBudget === 7) expect(result).toMatchObject({ quality: "needs_work", errorCode: "revision_budget_exhausted" });
      expect(seen).toHaveLength(6);
    });
  });

  it.each([true, false])("《眉毛接上了》 recomputes pacing while preserving the ending (frozen V23: %s)", async frozen => {
    // Offline, abbreviated reproduction of the V22 cut. The transport supplies model answers, never a live request.
    const title = "眉毛接上了";
    const goal = "把自己整个人圈进选区，让母亲看过删人预览，亲口确认再出片。";
    const newGoal = "让母亲看过删人预览，她不亲自确认，就不出独照。";
    const bible = {
      schema: fixtureAutoBible().schema, title, logline: "母亲要删掉合照里的陌生人。", synopsis: "女儿误会了母亲的意思。",
      story: { protagonistId: "C1", desire: "留下合照", weakness: "在意旧疤", goal, stakes: "从合照里消失",
        obstacles: ["母亲要求删人"], keyChoices: [{ choice: "递笔", consequence: "母亲拒接" }],
        twist: { reveal: "母亲要留下旧疤", setups: ["指尖只走半截眉"] }, payoffs: ["停指"], ending: "两人都在照片上。",
        causalChain: ["补眉", "预览独照", "留下旧疤"] },
      characters: ["许禾", "周芸"].map((name, i) => ({ id: `C${i + 1}`, name, identity: i ? "母亲" : "修图师",
        goal: "取合照", weakness: "嘴硬", motivation: "留念", voice: "轻声", presence: "on_screen" })),
      props: [{ id: "P1", name: "修图笔", purpose: "请取片人点确认", ownerId: "C1", change: "递出又收回" }],
      relationships: [], locations: [{ id: "L1", name: "照相馆", intExt: "INT", timeOfDay: "傍晚", layout: "柜台", productionNotes: "屏幕可转" }],
    };
    const outline = {
      schema: fixtureAutoOutline(1).schema, resolution: bible.story.ending,
      episodes: [{ episodeNo: 1, title, opening: bible.logline, goal: newGoal, obstacle: "母亲不接笔", action: "删人预览",
        turn: "举片对眉", result: "留下旧疤", newInformation: "女儿把眉毛补好了", emotionShift: "委屈到释然",
        handoff: "留下合照", characterIds: ["C1", "C2"], locationIds: ["L1"] }],
      storyProse: [
        "营业灯刚灭，周芸的手指落在样片里那个年轻女人的眉毛上。她说要把这个陌生人修掉。柜台后的许禾抬头看着母亲，照片上那个被她指着的年轻人，就是自己。她不愿意那道疤跟着上墙，才把左眉补好。",
        "许禾低头，拿笔沿着自己的轮廓走了一圈。她将屏幕转向母亲。屏幕上只剩下周芸一个人，手指仍然弯着，却没了可搭的肩膀。许禾把笔递到柜沿，等母亲亲自确认。母亲没有接，却把样片举到了她的身边。",
        "纸上那道眉顺顺当当，真人的左眉却断在母亲刚刚停手的地方。许禾摸摸自己的眉缺，转回屏幕，退出预览，撤掉选区，关掉补眉图层。纸走完了，许禾把新片盖在旧片上，周芸的食指又沿着女儿的左眉走了半截，没盖住那道疤。",
      ],
    };
    const scene = (sceneNo: number, action: string, ...shots: [number, string][]) => ({
      sceneNo, action, characterIds: ["C1", "C2"], locationId: "L1", timeOfDay: "傍晚", assetNeeds: ["样片"], sound: "纸响",
      dialogue: sceneNo === 1 ? [{ characterId: "C2", line: "把这个陌生人修掉。", delivery: "像在下单" },
        { characterId: "C1", line: "妈，修掉可就剩你了。", delivery: "停顿" }] : [],
      shots: shots.map(([seconds, description], i) => ({ shotNo: i + 1, seconds, framing: "近景", description })),
    });
    const slow = "许禾圈住自己，笔尖反复描边。";
    const draft = { schema: AUTO_CREATION_EPISODE_SCHEMA, title, episodeNo: 1, handoffFacts: ["留住合照"], scenes: [
      scene(1, "周芸指着照片要删人。", [3, "指尖只走半截眉。"], [8, "女儿抬眼。"], [13, slow]),
      scene(2, "许禾递笔。", [6, "屏幕转向母亲。"], [3, "周芸不接笔。"], [10, "举片对眉，许禾摸到旧疤。"]),
      scene(3, "保留旧疤。", [3, "许禾转回屏幕。"], [5, "只关补眉图层。"], [4, "新片出纸。"], [4, "叠放样片。"], [1, "指尖停在疤前。"]),
    ] };
    const notes = { hook: "母亲要修掉的竟是女儿。", emotion: "递笔交出删人决定。", dialogue: "称呼妈揭示关系。",
      retention: "首场第三镜反复描边，压力停滞。", payoff: "指尖回到原处，留住疤。" };
    const revisedNotes = { ...notes, retention: "圈选绕开母亲的手，母亲的表情交代新信息。" };
    const { engine, run, seen, view, store } = await setup({
      ...(frozen && { versions: { promptVersion: AUTO_CREATION_PROMPT_V23, checksVersion: AUTO_CREATION_CHECKS_V24 } }),
      revisionRounds: 3, providerKey, model, featureCredential: async () => binding, constraints: { genre: "悬疑", subgenre: "心理悬疑" },
      override(stage) {
        if (stage === "bible") return ffReply(bible);
        if (stage === "outline") return ffReply(outline);
        if (stage === "episode:1") return ffReply(draft);
        if (stage === "review:1") return ffReply({ ...fixtureAutoReview(1), viewerChecks: notes, issues: [
          { id: "R1", dimension: "originality", target: "episode:1", severity: "medium", evidence: slow,
            problem: "描边反复，观众等不到母亲的反应。", suggestion: "圈选时绕开母亲的手，挪两秒给转屏时的反应。" },
          { id: "R2", dimension: "goalStakes", target: "bible", severity: "low", evidence: goal,
            problem: "要求口头确认和递笔点确认相悖。", suggestion: newGoal },
        ] });
        if (stage === "revise:1:episode:1") return ffReply({ episodeNo: 1, edits: [
          { target: "scene.1.shot.3.description", text: "笔尖绕过母亲的手，选区合拢。" },
          { target: "scene.1.shot.3.seconds", text: "11" }, { target: "scene.2.shot.1.seconds", text: "8" },
          { target: "scene.2.shot.1.description", text: "屏幕转向母亲，周芸看着自己悬空的手，手指收紧。" },
          { target: "bible.goal", text: newGoal },
        ], changes: [{ issueId: "R1", change: "给母亲的反应留时间。" }, { issueId: "R2", change: "确认方式与递笔一致。" }] });
        if (stage === "review:2") return ffReply({ ...fixtureAutoReview(2), viewerChecks: revisedNotes });
      },
    });
    await engine.drive(run.id);
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", revisionRoundsUsed: 1, callsUsed: 8, callCap: frozen ? 12 : null,
      promptVersion: frozen ? AUTO_CREATION_PROMPT_V23 : AUTO_CREATION_PROMPT_VERSION, checksVersion: frozen ? AUTO_CREATION_CHECKS_V24 : AUTO_CREATION_CHECKS_VERSION });
    expect(seen).toHaveLength(8);
    expect(seen[0]!.user).not.toContain("viewerChecks");
    expect(seen[4]!.user).toContain("试读每句对白");
    expect(seen[5]!.user).toContain("时长本身不算问题");
    expect(seen[6]!.user).toContain("bible.goal");
    const timing = (i: number) => autoFixtureBlock(seen[i]!.user, "逐集长镜核对（起止秒，仅供定位）");
    expect(timing(5)).toEqual([{ episode: 1, total: 60, longest: [expect.objectContaining({ at: "1场3镜", start: 11, end: 24, seconds: 13 }), expect.anything()] }]);
    expect(timing(7)).toEqual([{ episode: 1, total: 60, longest: [{ at: "1场3镜", start: 11, end: 22, seconds: 11 },
      { at: "2场3镜", start: 33, end: 43, seconds: 10 }] }]);
    expect(autoFixtureBlock(seen[7]!.user, "待审：设定档案 bible")).toMatchObject({ story: { goal: newGoal } });
    const merged = autoFixtureBlock(seen[7]!.user, "待审：episode:1") as typeof draft;
    expect(merged.scenes.flatMap(scene => scene.shots)).toHaveLength(11);
    expect(merged.scenes[2]).toEqual(draft.scenes[2]);
    expect(result.stages.find(stage => stage.stageKey === "episode:1")?.output).toEqual(draft);
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: run.input, quality: result.quality, state: result.state,
      callsUsed: 8, callCap: 12, revisionRoundsUsed: 1, storySave: "saved", generatedAt: new Date(START).toISOString() };
    expect(autoPackageJson(meta, bundle.stages)).toMatchObject({ reviews: [{ viewerChecks: notes }, { viewerChecks: revisedNotes }] });
    expect(autoPackageMarkdown(meta, bundle.stages)).toContain(revisedNotes.retention);
  });

  it("《替我读一遍》 catches a stale ending despite an FF pass and repairs only the setting in round two", async () => {
    // Condensed synthetic scenes, preserving the 14 + 15 + 31 second cut and the original timing conflict.
    const title = "替我读一遍";
    const stale = "末秒固定贴地近景，核对鞋印、翻正黄卡、按住“别开”。";
    const fixed = "末镜固定贴地近景，核对鞋印，再翻正黄卡。最后一秒，“别开”两字完整不动。";
    const bible = {
      schema: fixtureAutoBible().schema, title, logline: "锁匠在门外听见自己的声音。", synopsis: "锁匠请屋主再递一次卡，发现有人想掩盖她拒绝开门的意思。",
      story: {
        protagonistId: "C1", desire: "帮到屋主", weakness: "怕耽误时间", goal: "确认开门意愿", stakes: "开错门会伤害屋主",
        obstacles: ["屋主失语"], keyChoices: [{ choice: "请她再递一次卡", consequence: "拆穿谎言" }],
        twist: { reveal: "屋主拒绝开门", setups: ["黄卡背面的灰印"] }, payoffs: ["鞋印吻合"], ending: stale,
        causalChain: ["听见录音", "看见鞋尖挡卡", "等到黄卡翻正"],
      },
      characters: ["锁匠", "丈夫", "屋主"].map((name, i) => ({
        id: `C${i + 1}`, name, identity: name, goal: ["核对", "进门", "拒绝"][i],
        weakness: "心急", motivation: "维护自身安全", voice: "低声", presence: "on_screen",
      })),
      relationships: [{ from: "C2", to: "C3", relation: "夫妻", change: "分歧暴露" }],
      locations: [{ id: "L1", name: "楼道", intExt: "INT", timeOfDay: "夜", layout: "门下有缝", productionNotes: "留足低机位空间" }],
      props: [{ id: "P1", name: "黄卡", ownerId: "C3", purpose: "沟通", change: "背面留下灰印" }],
    };
    const outline = {
      schema: fixtureAutoOutline(1).schema, resolution: stale,
      episodes: [{ episodeNo: 1, title, opening: bible.logline, goal: "核对意愿", obstacle: "丈夫阻拦", action: "再次递卡",
        turn: "鞋印吻合", result: "拒绝开门", newInformation: "卡上写着别开", emotionShift: "疑惑到警觉", handoff: "门没开",
        characterIds: ["C1", "C2", "C3"], locationIds: ["L1"] }],
      storyProse: [
        "锁匠在楼道里放下工具袋，刚要伸手碰锁，门内就响起她自己的声音。她想起上次来这里时，失语的屋主请她帮忙录过几句常用的话，供自己按键播放。门外的丈夫说她只是按错了键，又指着脚边那盒没拆封的药催促锁匠。",
        "屋主从门下送出一张黄卡，背面朝上。锁匠还没看清，丈夫已经用鞋尖把卡推了回去。他说妻子手不稳，刚才伸手拿卡时碰到了旁边的按键。锁匠记得那双手的确不太灵活，却也留意到他鞋底的花纹缺了一角。",
        "锁匠把袋子拉好，俯身对门内说，请再递一次卡。过了好一会儿，黄卡才沿着原来的砖缝慢慢挪出来。丈夫又要伸脚，锁匠拿工具袋挡住他。鞋底和旧灰印缺角吻合。屋主把卡翻过来，锁匠读清了上面的字，没有开门。",
      ],
    };
    const scene = (sceneNo: number, action: string, ...shots: [number, string][]) => ({
      sceneNo, action, characterIds: ["C1", "C2", "C3"], locationId: "L1", timeOfDay: "夜", assetNeeds: ["黄卡"], sound: "楼道底噪",
      dialogue: sceneNo === 3 ? [{ characterId: "C1", line: "请再递一次卡。", delivery: "轻声" }] : [],
      shots: shots.map(([seconds, description], i) => ({ shotNo: i + 1, seconds, framing: "近景", description })),
    });
    const draft = { schema: AUTO_CREATION_EPISODE_SCHEMA, title, episodeNo: 1, handoffFacts: ["门没开"], scenes: [
      scene(1, "锁匠停手。", [3, "门内响起录音。"], [4, "丈夫指向药盒。"], [7, "锁匠认出自己的声音。"]),
      scene(2, "鞋尖把卡送回。", [6, "鞋底花纹缺角。"], [5, "锁匠低头。"], [4, "药盒还没拆。"]),
      scene(3, "锁匠等来黄卡。", [3, "拉好工具袋。"], [8, "锁匠俯身请屋主递卡。"], [11, "静候。"], [5, "黄卡再次伸出。"], [4, stale]),
    ] };
    const { engine, run, seen, view } = await setup({
      revisionRounds: 3, providerKey, model, featureCredential: async () => binding, constraints: { genre: "悬疑", subgenre: "心理悬疑" },
      override(stage) {
        if (stage === "bible") return ffReply(bible);
        if (stage === "outline") return ffReply(outline);
        if (stage === "episode:1") return ffReply(draft);
        if (stage === "review:1") return ffReply({ ...fixtureAutoReview(1, {}, true), verdict: "revise", issues: [{
          id: "R1", target: "episode:1", dimension: "feasibility", severity: "high", evidence: stale,
          problem: "最后一秒要完成多个动作，来不及读清卡面。", suggestion: "把等待缩短两秒，提前翻卡，留一秒定格。",
        }] });
        if (stage === "revise:1:episode:1") return ffReply({ episodeNo: 1, edits: [
          { target: "scene.3.shot.3.seconds", text: "9" }, { target: "scene.3.shot.5.seconds", text: "6" },
          { target: "scene.3.shot.5.description", text: fixed }, { target: "outline.resolution", text: fixed },
        ], changes: [{ issueId: "R1", change: "末镜改为六秒。" }] });
        if (stage === "revise:2:episode:1") {
          const issues = autoFixtureBlock(seen.at(-1)!.user, "需要解决的问题") as { target: string; ids: string[] }[];
          const issueId = issues.find(issue => issue.target === "bible")?.ids[0];
          return ffReply({ episodeNo: 1, edits: [{ target: "bible.ending", text: fixed }], changes: [{ issueId, change: "同步设定结尾。" }] });
        }
      },
    });
    await engine.drive(run.id);
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 10, callCap: null, revisionRoundsUsed: 2,
      storySave: "saved", openIssues: [], currentEpisodes: { "episode:1": "revise:2:episode:1" } });
    expect(seen.map(s => s.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1",
      "revise:1:episode:1", "review:2", "revise:2:episode:1", "review:3"]);
    const output = (key: string) => result.stages.find(stage => stage.stageKey === key)!.output;
    expect(output("review:2")).toMatchObject({ verdict: "pass", issues: [], passed: false,
      deterministic: expect.arrayContaining([expect.objectContaining({ severity: "high", target: "bible" })]) });
    expect(output("review:3")).toMatchObject({ passed: true });
    const revised = structuredClone(draft);
    const shots = revised.scenes[2]!.shots;
    shots[2]!.seconds = 9;
    shots[4]!.seconds = 6;
    shots[4]!.description = fixed;
    expect(output("episode:1")).toEqual(draft);
    expect(output("revise:1:episode:1")).toMatchObject(revised);
    expect(output("revise:2:episode:1")).toMatchObject(revised);
    expect(output("bible")).toEqual({ ...bible, story: { ...bible.story, ending: fixed } });
    expect(output("outline")).toEqual({ ...outline, resolution: fixed });
    expect(autoFixtureBlock(seen[7]!.user, "待审：设定档案 bible")).toEqual(bible);
    expect(autoFixtureBlock(seen[9]!.user, "待审：设定档案 bible")).toEqual(output("bible"));
    for (const review of [seen[7]!, seen[9]!]) {
      expect(autoFixtureBlock(review.user, "待审：分集大纲 outline")).toEqual(output("outline"));
      expect(autoFixtureBlock(review.user, "待审：episode:1")).toEqual(revised);
    }
  });

  it("retains the reviewed package atomically, including its setting, story, open findings and export", async () => {
    const { engine, run, store, seen, view } = await setup({
      providerKey, model, featureCredential: async () => binding, revisionRounds: 3,
      plan: { review: { bibleIssueRounds: [1, 2], highIssueRounds: [2] } },
      override(stage) {
        if (stage !== "revise:1:episode:1") return;
        return ffReply({ episodeNo: 1, edits: [
          { target: "bible.ending", text: "赵强扔掉了所有签收记录。" },
          { target: "outline.resolution", text: "餐盒被丢在路边，手写单不见了。" },
          { target: "scene.1.action", text: "陈默把餐盒放在门口，丢掉手写单。" },
        ], changes: [{ issueId: "R3", change: "改写站长和手写单的结局。" }] });
      },
    });
    await engine.drive(run.id);
    await engine.drive(run.id);
    const result = await view();
    const stage = (key: string) => result.stages.find(s => s.stageKey === key)!;
    expect(result).toMatchObject({ state: "completed", callsUsed: 8, revisionRoundsUsed: 1, errorCode: "revision_regressed",
      quality: "needs_work", currentEpisodes: { "episode:1": "episode:1" }, openIssues: [{ id: "R3" }],
      selectableFindings: [{ id: "R3" }] });
    expect(stage("review:2").output).toMatchObject({ retainedReviewKey: "review:1", passed: false });
    expect(stage("revise:1:episode:1")).toMatchObject({ supersededBy: "episode:1", upstreamChanged: true });
    expect(stage("episode:1").upstreamChanged).toBe(false);
    expect(stage("outline").upstreamChanged).toBe(false);
    expect(stage("bible").output).toEqual(autoFixtureBlock(seen[5]!.user, "待审：设定档案 bible"));
    expect(stage("outline").output).toEqual(autoFixtureBlock(seen[5]!.user, "待审：分集大纲 outline"));
    expect(autoFixtureBlock(seen[7]!.user, "待审：设定档案 bible")).toMatchObject({ story: { ending: "赵强扔掉了所有签收记录。" } });
    const bundle = structuredClone((await store.getRunById(WS, run.id))!);
    expect(autoRunView(bundle)).toEqual(result);
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: result.quality, state: result.state,
      callsUsed: 8, callCap: 12, revisionRoundsUsed: 1, storySave: "saved", generatedAt: new Date(START).toISOString() };
    const json = autoPackageJson(meta, bundle.stages);
    expect(json).toMatchObject({ bible: stage("bible").output, outline: stage("outline").output,
      episodes: [{ version: "episode:1" }] });
    expect(JSON.stringify([json, result, seen])).not.toContain("storyCheckpoint");
    expect(autoPackageMarkdown(meta, bundle.stages)).toContain("沿用 review:1");
    expect(store.projects.get(P1)?.stories[0]?.text).not.toContain("手写单不见了");
    expect(autoScriptsOf(bundle)[0]?.text).not.toContain("丢掉手写单");
    expect(planAutoUserRevise(bundle, { findingIds: ["R1"], instruction: "" })).toMatchObject({ ok: false });
    expect(planAutoUserRevise(bundle, { findingIds: ["R3"], instruction: "" })).toMatchObject({ ok: true });
  });

  it("stops before sending an FF request if V22 storage is not ready", async () => {
    const { engine, run, store, view, seen } = await setup({ providerKey, model, revisionRounds: 3, featureCredential: async () => binding });
    store.revisionStorageReady = async () => false;
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "needs_attention", errorCode: "revision_storage_unavailable", callsUsed: 0 });
    expect(seen).toHaveLength(0);
  });

  it("rejects an extra round even when a caller supplies a valid 12-call budget", async () => {
    await expect(setup({ revisionRounds: 4, callBudget: 12 })).rejects.toThrow("Invalid auto-creation revision rounds");
    await expect(setup({ versions: { promptVersion: AUTO_CREATION_PROMPT_V21, checksVersion: AUTO_CREATION_CHECKS_VERSION },
      revisionRounds: 3, callBudget: 12 })).rejects.toThrow("Invalid auto-creation revision rounds");
  });

  it("repairs a verified motive with the single episode and reviews the synced story on the same FF binding", async () => {
    const constraints = { genre: "悬疑", subgenre: "心理悬疑", pace: "紧凑", endingRequirement: "反转" };
    const { engine, run, seen, view } = await setup({ providerKey, model, featureCredential: async () => binding,
      constraints, callBudget: 8, plan: { review: { bibleIssueRounds: [1], highIssueRounds: [1], joinedBibleEvidenceRounds: [1] } } });
    await engine.drive(run.id);
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 8, callCap: 8, revisionRoundsUsed: 1,
      providerKey, model, constraints, storySave: "saved", currentEpisodes: { "episode:1": "revise:1:episode:1" } });
    expect(seen.map(s => s.stage).slice(5)).toEqual(["review:1", "revise:1:episode:1", "review:2"]);
    for (const item of seen) {
      expect(item).toMatchObject({ model, url: binding.url });
      expect(item.user).toContain("细分方向：心理悬疑");
      expect(item.user).toContain("叙事节奏：紧凑");
      expect(item.user).toContain("结局要求：反转");
    }
    expect(seen[4]!.user).toContain("公平线索");
    expect(seen[5]!.user).toContain("开场前3秒");
    expect(seen[6]!.user).toContain("自动一致性修订");
    expect(seen[6]!.system).toContain("auto_revision_patch");
    expect(seen[6]!.system).toContain('"story.2"');
    expect(seen[6]!.system).not.toContain('"story.9"');
    const example = seen[6]!.system.split("EXAMPLE JSON OUTPUT:\n")[1]!;
    const echoed: unknown = JSON.parse(example);
    expect(echoed).toMatchObject({ episodeNo: 1, changes: [{ issueId: "R1" }] });
    expect(autoRevisionPatchSchema.safeParse(echoed).success).toBe(false);
    expect(seen[6]!.system).not.toContain('"storyProse"');
    expect(seen[6]!.user).toContain("ads.auto-creation.patch.v1");
    expect(seen[6]!.user).toContain("补充赵强的压力来源");
    expect(seen[6]!.user).not.toContain("跨字段拼接");
    expect(seen[7]!.user).toContain("争房产或拖延签字");
    const stage = (key: string) => result.stages.find(s => s.stageKey === key)!;
    expect(stage("research").output).toMatchObject({ serverRecord: { settings: { items: expect.arrayContaining([
      { key: "subgenre", label: "细分方向", value: "心理悬疑" }, { key: "pace", label: "叙事节奏", value: "紧凑" },
    ]) } } });
    expect(stage("episode:1")).toMatchObject({ supersededBy: "revise:1:episode:1" });
    expect(stage("revise:1:episode:1")).toMatchObject({ upstreamChanged: false, output: { changes: [
      { issueId: "R1" }, { issueId: "R3" },
    ] } });
    const draft = fixtureAutoEpisode(1);
    expect(stage("episode:1").output).toEqual(draft);
    const { changes: _changes, ...merged } = autoRevisionSchema(1).parse(stage("revise:1:episode:1").output);
    expect(merged.scenes[0]!.action).not.toBe(draft.scenes[0]!.action);
    expect(merged.scenes.slice(1)).toEqual(draft.scenes.slice(1));
    const revisedOutline = stage("outline").output as AutoOutline;
    expect(revisedOutline.storyProse![1]).toContain("争房产或拖延签字");
    expect(revisedOutline.storyProse![0]).toBe(fixtureAutoStoryProse(false)[0]);
    expect(autoFixtureBlock(seen[7]!.user, "待审：分集大纲 outline")).toEqual(revisedOutline);
    expect(autoFixtureBlock(seen[7]!.user, "待审：设定档案 bible")).toEqual(stage("bible").output);
    expect(autoFixtureBlock(seen[7]!.user, "待审：episode:1")).toEqual(merged);
  });

  it.each(["length", "invented character"])("discards the entire FF edit on %s, keeps the draft and waits for explicit resume", async reason => {
    const { engine, run, store, seen, view } = await setup({
      providerKey, model, featureCredential: async () => binding, callBudget: 12,
      constraints: { genre: "悬疑", subgenre: "心理悬疑" }, plan: { review: { bibleIssueRounds: [1] } },
      override(stage, attempt) {
        if (stage !== "revise:1:episode:1" || attempt !== 1) return;
        // Even a parseable patch must never be committed if FF explicitly reports a truncated answer.
        return ffReply({ episodeNo: 1, edits: [
          { target: "scene.1.action", text: "禁止落库的局部编辑。" },
          { target: "outline.obstacle", text: "禁止落库的设定。" },
          { target: reason === "length" ? "bible.character.C2.motivation" : "bible.character.C8.motivation", text: "怕被开除。" },
        ], changes: [{ issueId: "R3", change: "调整动机。" }] }, reason === "length" ? "length" : "stop");
      },
    });
    await engine.drive(run.id);
    await engine.maintain();
    await engine.drive(run.id);
    const stopped = await view();
    expect(stopped).toMatchObject({ state: "partial", callsUsed: 7, callCap: 12,
      currentEpisodes: { "episode:1": "episode:1" } });
    if (reason === "length") expect(stopped.errorCode).toBe("truncated");
    expect(seen).toHaveLength(7);
    expect(stopped.stages.find(s => s.stageKey === "revise:1:episode:1")).toMatchObject({ state: "rejected", output: null });
    expect(stopped.stages.find(s => s.stageKey === "episode:1")!.output).toEqual(fixtureAutoEpisode(1));
    expect(stopped.stages.find(s => s.stageKey === "bible")!.output).toEqual(fixtureAutoBible());
    expect(stopped.stages.find(s => s.stageKey === "outline")!.output).toMatchObject({ storyProse: fixtureAutoStoryProse(false) });
    expect(JSON.stringify(await store.getRunById(WS, run.id))).not.toContain("禁止落库");

    const resume = await store.prepareResume(WS, P1, run.id, { resumeKey: "retry-once", requestHash: hashAutoResume(run.id, []),
      confirmedCallIds: [], maxActiveRuns: 1, providerReady: true, blocked: false }, new Date(START).toISOString());
    expect(resume.kind).toBe("ok");
    await engine.drive(run.id);
    expect(seen.slice(7).map(s => s.stage)).toEqual(["revise:1:episode:1", "review:2"]);
    expect(seen[7]).toEqual(seen[6]);
    expect(await view()).toMatchObject({ state: "completed", quality: "passed", callsUsed: 9, revisionRoundsUsed: 1 });
  });

  it("merges the second FF edit into the latest draft and preserves both earlier versions", async () => {
    const { engine, run, seen, view } = await setup({
      providerKey, model, featureCredential: async () => binding, callBudget: 12,
      plan: { review: { highIssueRounds: [1, 2] } },
      override(stage) {
        if (stage !== "revise:2:episode:1") return;
        return ffReply({ episodeNo: 1, edits: [{ target: "scene.1.dialogue.2.line", text: "麻烦写上时间，系统漏单了。" }],
          changes: [{ issueId: "R1", change: "说明请顾客签名的理由。" }] });
      },
    });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 10, revisionRoundsUsed: 2 });
    const output = (key: string) => result.stages.find(s => s.stageKey === key)!.output;
    const original = fixtureAutoEpisode(1);
    expect(output("episode:1")).toEqual(original);
    const { changes: _firstChanges, ...first } = autoRevisionSchema(1).parse(output("revise:1:episode:1"));
    expect(first.scenes[0]!.action).not.toBe(original.scenes[0]!.action);
    expect(first.scenes[0]!.dialogue).toEqual(original.scenes[0]!.dialogue);
    expect(autoFixtureBlock(seen[8]!.user, "当前剧本")).toEqual(first);
    const expected = structuredClone(first);
    expected.scenes[0]!.dialogue[1]!.line = "麻烦写上时间，系统漏单了。";
    expect(output("revise:2:episode:1")).toMatchObject(expected);
    expect(autoFixtureBlock(seen[9]!.user, "待审：episode:1")).toEqual(expected);
  });

  it.each([
    { revisionRounds: 0, callBudget: 6, code: "revision_rounds_exhausted" },
    { revisionRounds: 2, callBudget: 6, code: "revision_budget_exhausted" },
    { revisionRounds: 2, callBudget: 7, code: "revision_budget_exhausted" },
  ])("will not start a partial or disabled consistency round: %o", async ({ code, ...settings }) => {
    const { engine, run, seen, view } = await setup({ ...settings, plan: { review: { bibleIssueRounds: [1] } } });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", quality: "needs_work", errorCode: code, callsUsed: 6, revisionRoundsUsed: 0 });
    expect(seen.at(-1)!.stage).toBe("review:1");
  });

  it("only rewrites the single episode for a verified outline conflict, then rechecks it", async () => {
    const { engine, run, seen, view } = await setup({ override(stage) {
      if (stage !== "review:1") return;
      const review = fixtureAutoReview(1, { lowIssueRounds: [1] }, true);
      return { status: 200, body: messagesAnswer({ ...review, verdict: "revise", issues: [{ ...review.issues[1]!, evidence: "赵强否认", severity: "high" }] }) };
    } });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ quality: "passed", callsUsed: 8, revisionRoundsUsed: 1 });
    expect(seen[6]!.user).toContain("同步大纲与正文动机");
    expect(seen[7]!.stage).toBe("review:2");
  });

  it("keeps the frozen v18 full revision protocol and rejects an invented character without modifying the draft", async () => {
    const { engine, run, view, seen } = await setup({ versions: { promptVersion: AUTO_CREATION_PROMPT_V18, checksVersion: AUTO_CREATION_CHECKS_VERSION },
      plan: { review: { bibleIssueRounds: [1] } }, override(stage) {
      if (stage !== "revise:1:episode:1") return;
      const outline = fixtureAutoOutline(1);
      outline.storyProse = fixtureAutoStoryProse(false).map(line => "发生了新的矛盾。" + line);
      return { status: 200, body: messagesAnswer({ ...fixtureAutoEpisode(1), outline,
        changes: [{ issueId: "R3", change: "改写动机" }], bibleSync: { motivations: [{ characterId: "C8", motivation: "失约" }] } }) };
    } });
    await engine.drive(run.id);
    const result = await view();
    expect(seen[6]!.user).toContain("自动一致性修订");
    expect(seen[6]!.user).not.toContain("ads.auto-creation.patch.v1");
    expect(result).toMatchObject({ state: "partial", callsUsed: 7, currentEpisodes: { "episode:1": "episode:1" } });
    expect(result.stages.find(s => s.stageKey === "revise:1:episode:1")!.errorCode).toContain("bibleSync.motivations");
    expect(result.stages.find(s => s.stageKey === "bible")!.output).toEqual(fixtureAutoBible());
    expect(JSON.stringify(result.stages.find(s => s.stageKey === "outline")!.output)).not.toContain("发生了新的矛盾");
  });

  it.each(["marker", "adapter", "missing", "key", "model", "url", "storage"])(
    "blocks an invalid FF binding (%s) before reserving calls without using the default provider", async reason => {
      const featureCredential = async () => reason === "missing" ? null : {
        ...binding,
        ...(reason === "key" ? { apiKey: "bad" } : {}),
        ...(reason === "model" ? { models: ["other"] } : {}),
        ...(reason === "url" ? { url: "https://other.invalid/v1/chat/completions" } : {}),
      };
      const { engine, run, store, view, seen } = await setup({ providerKey, model, featureCredential });
      const stored = store.runs.find(item => item.id === run.id)!;
      if (reason === "marker") delete stored.input.writingCredential;
      if (reason === "adapter") delete stored.input.providerAdapter;
      if (reason === "storage") vi.spyOn(store, "providerStorageReady").mockResolvedValue(false);
      await engine.drive(run.id);
      expect(await view()).toMatchObject({ state: "needs_attention", errorCode: "provider_unconfigured", callsUsed: 0 });
      expect(seen).toHaveLength(0);
    },
  );

  it("does not switch providers if a credential becomes unavailable after the first call", async () => {
    const featureCredential = vi.fn<NonNullable<Setup["featureCredential"]>>().mockResolvedValueOnce(binding).mockResolvedValue(null);
    const { engine, run, view, seen } = await setup({ providerKey, model, featureCredential });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ errorCode: "provider_unconfigured", callsUsed: 1 });
    expect(seen).toHaveLength(1);
  });

  it("rejects an FF answer from a different model without resending", async () => {
    const { engine, run, view, seen } = await setup({
      providerKey, model, featureCredential: async () => binding,
      override: () => ({ status: 200, body: {
        object: "chat.completion", model: "other", choices: [{ message: { role: "assistant", content: "{}" } }],
      } }),
    });
    await engine.drive(run.id);
    expect(seen).toHaveLength(1);
    expect((await view()).calls[0]).toMatchObject({ state: "rejected" });
  });
});

describe("automatic creation engine", () => {
  it.each([false, true])("keeps storyboard preference %s out of the writing run and preserves old request identity", async (preference) => {
    const { store, run, engine, view, seen } = await setup({ episodeCount: 2, revisionRounds: 0, autoStoryboardAfterScripts: preference });
    const { autoStoryboardAfterScripts: _preference, ...historical } = run.input;
    expect(run.input.autoStoryboardAfterScripts).toBe(preference);
    if (preference) expect(run.inputHash).not.toBe(hashAutoCreationInput(P1, historical));
    else expect(run.inputHash).toBe(hashAutoCreationInput(P1, historical));
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(autoRunView({ ...bundle, run: { ...bundle.run, input: historical } }).autoStoryboardAfterScripts).toBe(false);
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", storySave: "saved", autoStoryboardAfterScripts: preference });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "episode:2", "review:1"]);
  });

  it("writes a genre-specific complete narrative once and uses its frozen outline for every episode on budget", async () => {
    const { store, run, engine, seen, view } = await setup({ constraints: { genre: "玄幻修仙" }, episodeCount: 2,
      revisionRounds: 0, callBudget: autoCreationNormalCalls(2) });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", quality: "passed", callsUsed: 7, callCap: 7, storySave: "saved" });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "episode:2", "review:1"]);
    expect(seen.every(({ user }) => user.includes("题材已锁定为「玄幻修仙」"))).toBe(true);
    const stored = (await store.getRunById(WS, run.id))!;
    const outlineStage = stored.stages.find(({ stageKey }) => stageKey === "outline")!;
    const proof = "井壁深处传来三声空响";
    const outline = outlineStage.output as AutoOutline;
    expect(outline.storyProse).toHaveLength(3);
    expect(outline.storyProse![0]).toContain(proof);
    expect(outline.storyProse!.at(-1)).toContain("沈禾没有去捡那块名牌");
    for (const episodeNo of [1, 2]) {
      const stageKey = `episode:${String(episodeNo)}`;
      expect(autoFixtureBlock(seen.find(({ stage }) => stage === stageKey)!.user, "故事正文（已冻结）")).toEqual(outline.storyProse);
      expect(stored.stages.find((stage) => stage.stageKey === stageKey)?.dependsOn?.outline).toBe(outlineStage.outputHash);
    }
    expect(JSON.stringify(stored.stages.find(({ stageKey }) => stageKey === "episode:1")?.output)).toContain(proof);
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT", text: expect.stringContaining(proof) });
  });

  it("a legacy v14 run resumes the outline without prose and keeps its saved stages and call budget", async () => {
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 0, callBudget: 7,
      versions: { promptVersion: AUTO_CREATION_LEGACY_PROMPT_VERSION, checksVersion: "ads.auto-creation.checks.v14" },
      override: (stage, attempt) => stage === "outline" && attempt === 1 ? { status: 400, body: { error: "bad" } } : undefined });
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "partial", callsUsed: 4 });
    const stopped = (await store.getRunById(WS, run.id))!;
    expect((await store.prepareResume(WS, P1, run.id, { resumeKey: "resume-v14", requestHash: hashAutoResume(run.id, []),
      confirmedCallIds: [], maxActiveRuns: 1, providerReady: true, blocked: false }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", callsUsed: 7, callCap: 7, promptVersion: AUTO_CREATION_LEGACY_PROMPT_VERSION });
    expect(seen.slice(4).map(({ stage }) => stage)).toEqual(["outline", "episode:1", "review:1"]);
    expect(seen[4]!.user).not.toContain("storyProse：");
    expect(autoFixtureBlock(seen[5]!.user, "故事正文（已冻结）")).toBeNull();
    const finished = (await store.getRunById(WS, run.id))!;
    expect(finished.stages.slice(0, 4)).toEqual(stopped.stages.slice(0, 4));
    expect(finished.run.input).toEqual(stopped.run.input);
    expect(finished.stages.find(({ stageKey }) => stageKey === "outline")?.output).not.toHaveProperty("storyProse");
  });

  it.each(["omit", "short"] as const)("rejects a v15 outline with %s prose and sends no adaptation or review", async (storyProse) => {
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 0, plan: { storyProse } });
    await engine.drive(run.id);
    await engine.maintain();
    expect(await view()).toMatchObject({ state: "partial", callsUsed: 4, errorCode: "invalid_output", storySave: "pending" });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline"]);
    const outline = (await store.getRunById(WS, run.id))!.stages.find(({ stageKey }) => stageKey === "outline");
    expect(outline).toMatchObject({ state: "rejected", output: null, outputHash: null, errorCode: expect.stringContaining("storyProse") });
    expect(store.projects.get(P1)!.stories).toHaveLength(0);
  });

  it("an empty idea runs research, a rule-based choice and one sixty-second episode to a saved machine draft", async () => {
    const { store, run, engine, seen, view } = await setup();
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.quality).toBe("passed");
    expect(result.stages.map((stage) => [stage.stageKey, stage.state])).toEqual([
      ["sources", "completed"], ["research", "completed"], ["directions", "completed"], ["bible", "completed"], ["outline", "completed"],
      ["episode:1", "completed"], ["review:1", "completed"],
    ]);
    // The snapshot sends nothing: six paid calls for one episode, the normal count.
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(result.callsUsed).toBe(autoCreationNormalCalls(1));
    expect(result.researchMode).toBe("limited");
    const directions = result.stages.find((stage) => stage.stageKey === "directions")!.output as { selection: { chosenId: string; reasons: string[] } };
    expect(directions.selection.chosenId).toBe("D1");
    expect(directions.selection.reasons.join("")).toContain("不代表真实市场成功概率");
    // The reviewer has its own prompt; the writers never see it.
    expect(seen.find((item) => item.stage === "review:1")!.system).toBe(AUTO_CREATION_SYSTEM_PROMPTS.review);
    expect(seen.filter((item) => item.stage !== "review:1").every((item) => item.system !== AUTO_CREATION_SYSTEM_PROMPTS.review)).toBe(true);
    // Saved as a machine draft, never approved, never under a person's name.
    const project = store.projects.get(P1)!;
    expect(project.stories).toHaveLength(1);
    expect(project.stories[0]).toMatchObject({ reviewStatus: "DRAFT", createdBy: `auto-creation:${run.id}` });
    expect(project.stories[0]!.text.startsWith(AUTO_DRAFT_BANNER)).toBe(true);
    expect(project.approvedStoryId).toBeNull();
    expect(result).toMatchObject({ storySave: "saved", packageStatus: "ready", videoStatus: "not_started" });
    expect(result.calls.every((call) => call.billingStatus === "unknown")).toBe(true);
    // Running maintenance afterwards sends nothing and saves nothing again.
    await engine.maintain();
    expect(seen).toHaveLength(6);
    expect(project.stories).toHaveLength(1);
  });

  it("an idea and hard constraints are in every prompt; a bible over the character limit is refused, not stored", async () => {
    const { run, engine, seen, view } = await setup({ idea: "一个骑手在午夜前讨回工资", constraints: { maxCharacters: 2, forbiddenThemes: ["复仇"] } });
    await engine.drive(run.id);
    expect(seen.every((item) => item.user.includes("一个骑手在午夜前讨回工资"))).toBe(true);
    expect(seen.every((item) => item.user.includes("出场人物：最多 2 人") && item.user.includes("禁止题材或元素：复仇"))).toBe(true);
    const result = await view();
    expect(result.state).toBe("partial");
    expect(result.stages.find((stage) => stage.stageKey === "bible")).toMatchObject({ state: "rejected", errorCode: "constraint_violation", output: null });
    // Nothing after the refused stage was sent.
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible"]);
  });

  it("gives the model a valid bible example and strips unrecognized top-level keys without a model retry (checks.v17)", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { run, engine, seen, view } = await setup({
      providers: deepseek, providerKey: "deepseek", versions: { promptVersion: "ads.auto-creation.prompt.v11", checksVersion: "ads.auto-creation.checks.v14" },
      override: (stage, attempt) => stage === "bible" && attempt === 1
        ? { status: 200, body: chatCompletionsAnswer({ ...fixtureAutoBible(), unexpectedModelField: "未保存的原始内容", ending: "合成顶层结局" }) }
        : undefined,
    });
    await engine.drive(run.id);
    await engine.maintain();
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    const prompt = seen[2]!.user;
    expect(prompt).toContain("提示版本：ads.auto-creation.prompt.v14");
    expect(prompt).toContain("顶层只允许且必须包含这些键：schema、title、logline、synopsis、story、characters、relationships、locations、props");
    expect(prompt).toContain("结局字段固定为 story.ending");
    const example = /^故事设定档案 JSON 示例[^：]+：(.+)$/mu.exec(prompt)?.[1];
    expect(example).toBeDefined();
    expect(autoBibleSchema.safeParse(JSON.parse(example!)).success).toBe(true);

    const completed = await view();
    expect(completed).toMatchObject({ state: "completed", storySave: "saved", callsUsed: 6, promptVersion: "ads.auto-creation.prompt.v11" });
    const bibleStage = completed.stages.find((stage) => stage.stageKey === "bible")!;
    expect(bibleStage).toMatchObject({ state: "completed", errorCode: null });
    expect(bibleStage.output).toEqual(fixtureAutoBible());
    expect(bibleStage.output).not.toHaveProperty("unexpectedModelField");
    expect(bibleStage.output).not.toHaveProperty("ending");
    // Dropped key values are never retained on the run view or package.
    expect(JSON.stringify(completed)).not.toMatch(/unexpectedModelField|未保存的原始内容|合成顶层结局/u);
    // One bible call only: no automatic format-repair resend.
    expect(seen.filter((item) => item.stage === "bible")).toHaveLength(1);
  });

  it("requires a string for bible production notes and resumes without rerunning research or selection", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const productionNotes = "用窗边自然光，现场收音";
    const { store, run, engine, seen, view } = await setup({
      providers: deepseek, providerKey: "deepseek", versions: { promptVersion: "ads.auto-creation.prompt.v13", checksVersion: "ads.auto-creation.checks.v14" },
      override: (stage, attempt) => {
        if (stage !== "bible") return undefined;
        const bible = fixtureAutoBible();
        const [first, ...rest] = bible.locations;
        return { status: 200, body: chatCompletionsAnswer({ ...bible, locations: [
          { ...first, productionNotes: attempt === 1 ? ["用窗边自然光", "现场收音"] : productionNotes }, ...rest,
        ] }) };
      },
    });

    await engine.drive(run.id);
    await engine.maintain();
    const stopped = await view();
    expect(stopped).toMatchObject({ state: "partial", errorCode: "invalid_output", callsUsed: 3 });
    expect(stopped.stages.find((stage) => stage.stageKey === "bible")).toMatchObject({
      state: "rejected", errorCode: "invalid_output@locations[0].productionNotes:invalid_type", output: null,
    });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible"]);
    const savedStages = stopped.stages.slice(0, 3);
    expect(savedStages.map((stage) => [stage.stageKey, stage.state])).toEqual([
      ["sources", "completed"], ["research", "completed"], ["directions", "completed"],
    ]);

    expect((await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 1, providerReady: true, blocked: false }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const resumed = await view();
    expect(resumed).toMatchObject({ state: "completed", storySave: "saved", callsUsed: 7, promptVersion: "ads.auto-creation.prompt.v13" });
    expect(resumed.stages.slice(0, 3)).toEqual(savedStages);
    expect(resumed.stages.find((stage) => stage.stageKey === "bible")).toMatchObject({
      state: "completed", output: { locations: [{ productionNotes }, fixtureAutoBible().locations[1]] },
    });
    expect(resumed.calls).toHaveLength(7);
    expect(resumed.calls.every((call) => call.billingStatus === "unknown")).toBe(true);
    expect(seen.slice(3).map((item) => item.stage)).toEqual(["bible", "outline", "episode:1", "review:1"]);
    for (const { user } of seen.filter(({ stage }) => stage === "bible")) {
      expect(user).toContain("提示版本：ads.auto-creation.prompt.v14");
      expect(user).toContain("每个 locations[].productionNotes 都必填，必须是 1–120 字符的非空 JSON 字符串");
      expect(user).toContain("多条备注合并为同一个字符串");
      expect(user).toContain('没有额外限制时填 "无额外制作限制"');
    }
  });

  it("a research answer with a number no source contains is refused (no invented market data)", async () => {
    const { run, engine, seen, view } = await setup({ plan: { fabricatedNumber: true } });
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("failed");
    // The stage and its call name the rule, the field and the kind of token; the run keeps the bare rule.
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({
      state: "rejected", errorCode: "unsourced_number@hypotheses[0].statement:percent+market_statistic+proportion", output: null });
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]!.errorCode).toBe("unsourced_number@hypotheses[0].statement:percent+market_statistic+proportion");
    expect(result.errorCode).toBe("unsourced_number");
    // The refused text is kept nowhere in the view.
    expect(JSON.stringify(result)).not.toContain("70%");
    expect(seen).toHaveLength(1);
    // Maintenance afterwards sends nothing: no retry, no format repair.
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  it.each([
    { name: "no market hypothesis", hypotheses: [] },
    { name: "a third-party narrator", hypotheses: [{
      id: "H1", statement: "是否比加入旁白或第三方叙述更适合竖屏短时长表达。", howToVerify: "请试看者复述归还照片的经过。",
    }] },
    { name: "the project's creative parameters", hypotheses: [{
      id: "H1", statement: "待验证：1 集、约 1 分钟的故事是否能让观众理解司机的选择？",
      howToVerify: "请试看者复述司机收到照片后的反应。",
    }] },
  ])("finishes one episode without market sources or a second research call: $name", async ({ hypotheses }) => {
    const answer = {
      schema: AUTO_CREATION_RESEARCH_ANSWER_SCHEMA, hypotheses,
      audience: { primary: "喜欢温情故事的观众", viewingNeeds: ["看到人物作出选择"], emotionalAppeals: ["物归原主"] },
      contentStructure: [{ referenceId: null, application: { pattern: "先让司机误会少年", why: "归还照片时揭开误会。" } }],
      opportunities: ["用归还全家福的动作收束故事"],
    };
    const { run, engine, seen, view } = await setup({
      idea: "雨夜，少年追上末班车，把司机遗失的全家福还给他", revisionRounds: 0, callBudget: 6,
      override: (stage) => stage === "research" ? { status: 200, body: messagesAnswer(answer) } : undefined,
    });
    await engine.drive(run.id);
    await engine.maintain();
    const result = await view();
    expect(result.stages.find(({ stageKey }) => stageKey === "research")?.errorCode).toBeNull();
    expect(result).toMatchObject({ state: "completed", researchMode: "limited", callsUsed: 6, storySave: "saved" });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(autoFixtureBlock(seen[1]!.user, "研究结论")).toMatchObject({ hypotheses });
    const directions = result.stages.find(({ stageKey }) => stageKey === "directions")!.output as AutoDirectionsOutput;
    for (const { evidenceIds } of directions.candidates) {
      expect(evidenceIds.every((id) => hypotheses.some((hypothesis) => hypothesis.id === id))).toBe(true);
    }
  });

  it("DeepSeek, one sixty-second episode, no revision rounds and a budget of six: every stage, a DRAFT, the package", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { store, run, engine, seen, view } = await setup({ providers: deepseek, providerKey: "deepseek", revisionRounds: 0, callBudget: 6 });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 6, callCap: 6, storySave: "saved", packageStatus: "ready" });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(new Set(seen.map((item) => item.url))).toEqual(new Set(["https://api.deepseek.com/chat/completions"]));
    // The research prompt states the number contract that the check enforces (the limited one: no market material).
    expect(seen[0]!.user).toContain("本次没有市场资料：受众人数、年龄或年龄段");
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT" });
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: "passed", state: "completed", callsUsed: 6, callCap: 6,
      revisionRoundsUsed: 0, storySave: "saved", generatedAt: "2026-10-18T00:00:00.000Z" };
    expect(autoPackageJson(meta, bundle.stages)).toMatchObject({ status: { scriptPackage: "ready" } });
    expect(autoPackageMarkdown(meta, bundle.stages)).toContain("AI 创作策划（市场证据不可用");
  });

  it("checks v3: research and directions that count their own story and plans complete the budget-six run to a DRAFT", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { store, run, engine, seen, view } = await setup({ providers: deepseek, providerKey: "deepseek", revisionRounds: 0, callBudget: 6,
      plan: { creativeQuantities: true } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 6, callCap: 6, storySave: "saved", packageStatus: "ready", errorCode: null });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    // The accepted research kept its quantities word for word: nothing was cut or rewritten to pass.
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as { hypotheses: Array<{ statement: string; howToVerify: string }> };
    expect(research.hypotheses[0]!.statement).toContain("两个互不信任的人");
    expect(research.hypotheses[1]!.howToVerify).toContain("观察七天");
    expect((result.stages.find((stage) => stage.stageKey === "directions")!.output as { candidates: Array<{ difficultyNote: string }> }).candidates[0]!.difficultyNote)
      .toContain("3 个人物");
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT" });
    await engine.maintain();
    expect(seen).toHaveLength(6);
  });

  it("checks v3: a share hidden in a verification plan is refused at research with its field and rule; nothing after it is sent", async () => {
    const { run, engine, seen, view } = await setup({ revisionRounds: 0, callBudget: 6, plan: { hiddenStatistic: true } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    const code = "unsourced_number@hypotheses[0].howToVerify:percent+market_statistic+proportion";
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain("六成");
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // checks v8 (synthetic plans, not a real refused answer): a verification plan's sample of the work is no total.
  it("checks v8: a plan to read a three-episode sample passes research in a three-episode run and is kept as written", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "sample" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null });
    expect(seen[0]!.stage).toBe("research");
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as { hypotheses: Array<{ howToVerify: string }>; serverRecord: { executedWith: Record<string, string> } };
    expect(research.hypotheses[0]!.howToVerify).toBe("模型替身样例：计划制作三集样稿进行试读并收集反馈。");
    expect(research.serverRecord.executedWith).toMatchObject({ checksVersion: AUTO_CREATION_CHECKS_VERSION });
  });

  it.each([
    ["a share after the sample", "statistic", "unsourced_number@hypotheses[0].howToVerify:percent+market_statistic+proportion", "七成"],
    ["the work cut to two", "total", "constraint_violation@hypotheses[0].howToVerify:chinese_numeral+frozen_conflict+episode_count", "改为两集"],
  ] as const)("checks v8: %s in a verification plan is refused at research after one send; nothing after it, its text kept nowhere", async (_label, sample, code, text) => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: sample } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: code.split("@")[0], callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain(text);
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // checks v11 (synthetic plans, not a real refused answer): the scope of a count of episodes in a verification plan.
  it("checks v11: a plan to read the first three episodes passes with no notice; the three-episode flow (8 calls) completes", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "reading" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    expect(seen).toHaveLength(8);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.hypotheses[0]!.howToVerify).toBe("模型替身样例：计划试读前三集并收集反馈。");
    expect(research.unverified).toEqual([]);
  });

  it("checks v11: a count of episodes the code cannot place is kept with a notice, given to the next stage, and the three-episode flow (8 calls) completes", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "unconfirmed" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.hypotheses[0]!.howToVerify).toBe("模型替身样例：计划请试看者看完前三集再收集反馈。");
    expect(research.unverified).toEqual([{ origin: "server_check", field: "hypotheses[0].howToVerify", token: "三集", semantic: "unclassified",
      rule: "episode_scope_unconfirmed", note: "程序无法确认集数描述的作用范围，未核实" }]);
    expect(seen[1]!.stage).toBe("directions");
    expect(seen[1]!.user).toContain("第1条假设（H1）的验证计划中的「三集」：程序无法确认集数描述的作用范围，未核实；");
  });

  it("checks v11: a reading of an episode past the work is refused at research after one send; nothing after it, its text kept nowhere", async () => {
    const code = "constraint_violation@hypotheses[0].howToVerify:chinese_numeral+frozen_conflict+sample_out_of_range";
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "outside" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "constraint_violation", callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain("第六十一集");
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // checks v12 (synthetic designs, not a real refused answer): a count or position of episodes in the work's own design.
  it("checks v12: a local design (the first two episodes, a two-episode period) passes as written with no notice; the three-episode flow (8 calls) completes", async () => {
    const { store, run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { creativeEpisodeScope: "local" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    expect(seen).toHaveLength(8);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.contentStructure[0]!.application).toEqual({ pattern: "模型替身样例：用前两集建立主角与对手的冲突。", why: "模型替身样例：每两集推进一个阶段目标。" });
    expect(research.unverified).toEqual([]);
    expect(research.serverRecord.executedWith).toMatchObject({ promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION });
    const directions = result.stages.find((stage) => stage.stageKey === "directions")!.output as AutoDirectionsOutput;
    expect(directions.candidates[0]!.difficultyNote).toBe("模型替身样例：本剧每两集设置一个小高潮。");
    expect(directions.unverified).toEqual([]);
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT" });
  });

  it("checks v12: a count the code cannot place in a design is kept with notices, given to the directions prompt and the package; the flow (8 calls) completes", async () => {
    const { store, run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { creativeEpisodeScope: "unconfirmed" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.contentStructure[0]!.application.why).toBe("模型替身样例：在两集内完成第一次反击。");
    const notice = { origin: "server_check", token: "两集", semantic: "unclassified", rule: "episode_scope_unconfirmed", note: "程序无法确认集数描述的作用范围，未核实" };
    expect(research.unverified).toEqual([{ ...notice, field: "contentStructure[0].application.why" }]);
    expect(seen[1]!.stage).toBe("directions");
    expect(seen[1]!.user).toContain("「两集」：程序无法确认集数描述的作用范围，未核实；");
    expect(seen[1]!.user).not.toContain("程序无法确认时长含义");
    const directions = result.stages.find((stage) => stage.stageKey === "directions")!.output as AutoDirectionsOutput;
    expect(directions.candidates[0]!.difficultyNote).toBe("模型替身样例：两集一个反转。");
    expect(directions.unverified).toEqual([{ ...notice, field: "candidates[0].difficultyNote" }]);
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: "passed", state: "completed", callsUsed: 8, callCap: 8,
      revisionRoundsUsed: 0, storySave: "saved", generatedAt: "2026-10-18T00:00:00.000Z" };
    const markdown = autoPackageMarkdown(meta, bundle.stages);
    expect(markdown).toContain("模型替身样例：在两集内完成第一次反击。");
    expect(markdown).toContain("程序无法确认集数描述的作用范围，未核实");
    expect(markdown).not.toContain("程序无法确认时长含义");
    const json = autoPackageJson(meta, bundle.stages) as { research: { analysis: AutoResearch } };
    expect(json.research.analysis.unverified).toEqual(research.unverified);
  });

  it("checks v12: a design placing a reveal in episode 61 is refused at research after one send; nothing after it, its text kept nowhere", async () => {
    const code = "constraint_violation@contentStructure[0].application.pattern:chinese_numeral+frozen_conflict+episode_range_out_of_range";
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { creativeEpisodeScope: "outside" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "constraint_violation", callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain("第六十一集");
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // checks v13 (synthetic plans, not a real refused answer): a verification plan's step is no ranking.
  it("checks v13: a plan's first round before a popularity word passes as written with no notice; the three-episode flow (8 calls) completes", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "step" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    expect(seen).toHaveLength(8);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.hypotheses[0]!.howToVerify).toBe("模型替身样例：计划在第一轮试读后比较角色人气。");
    expect(research.unverified).toEqual([]);
    expect(research.serverRecord.executedWith).toMatchObject({ promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION });
    expect(seen[1]!.stage).toBe("directions");
  });

  it("a run frozen at checks v12 retains its input and records the legacy research checks it executed", async () => {
    const { store, run, engine, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "step" } });
    const stored = store.runs.find((item) => item.id === run.id)!;
    Object.assign(stored.input, { checksVersion: "ads.auto-creation.checks.v12" });
    const frozen = JSON.stringify(stored.input);
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    expect(JSON.stringify(store.runs.find((item) => item.id === run.id)!.input)).toBe(frozen);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.serverRecord.executedWith).toMatchObject({ checksVersion: "ads.auto-creation.checks.v17" });
  });

  it("refuses a ranking after a legal round with one send and stores only a bounded diagnostic outside the output and ledger", async () => {
    const code = "unsourced_number@hypotheses[0].howToVerify:rank+market_statistic+ranking";
    const { store, run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { verificationSample: "ranking" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify({ result, runs: store.runs, calls: store.calls })).not.toContain("排名第一");
    const retained = store.stages.find((stage) => stage.runId === run.id && stage.stageKey === "research");
    expect(retained).toMatchObject({ output: null, outputHash: null, dependsOn: null,
      rejectionDiagnostic: { excerpt: "模型替身样例：计划在第一轮试读后比较排名第一的作品。", truncated: false } });
    expect(store.stages.filter((stage) => stage.runId === run.id && stage.stageKey !== "sources" && stage.stageKey !== "research")
      .every((stage) => stage.state === "pending" && stage.output === null)).toBe(true);
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // Only the unqualified rationale is recoverable in v20. Preserve its original rejection under frozen v19.
  it.each(AUTO_VIEWING_DURATION_REASONS)("viewing time %s in application.why: sent once, the branch kept in the code, no text or detail stored, nothing after it", async (reason) => {
    const { store, run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { viewingDurationWhy: reason },
      versions: reason === "not_pending" ? FROZEN_V19 : undefined });
    await engine.drive(run.id);
    const result = await view();
    const code = `unsourced_number@contentStructure[0].application.why:digits+market_statistic+viewing_duration+${reason}`;
    expect(result).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    expect(store.stages.find((stage) => stage.runId === run.id && stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(store.calls.filter((call) => call.runId === run.id).map((call) => call.errorCode)).toEqual([code]);
    expect(autoErrorParts(code).reason).toBe(reason);
    const kept = JSON.stringify({ result, runs: store.runs, stages: store.stages, calls: store.calls });
    expect(kept).not.toContain("模型替身样例：");
    expect(kept).not.toContain('"detail"');
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  // checks v14 (synthetic texts, not a real refused answer): a choice viewers make, and a statistic after an unmarked time.
  it("checks v14: a design time with the viewers' effect asked as a question passes as written with no notice; the three-episode flow (8 calls) completes", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { viewingDurationBoundary: "pending" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", errorCode: null, callsUsed: 8 });
    expect(seen).toHaveLength(8);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    expect(research.contentStructure[0]!.application.why).toBe("模型替身样例：前3秒让主角陷入危机，待验证观众是否因此想继续看。");
    expect(research.unverified).toEqual([]);
    expect(research.serverRecord.executedWith).toMatchObject({ promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION });
  });

  it.each([
    ["choice", "unsourced_number@contentStructure[0].application.why:digits+market_statistic+viewing_duration+not_pending", "决定是否继续看"],
    ["masked", "unsourced_number@contentStructure[0].application.why:percent+market_statistic+proportion", "七成观众"],
  ] as const)("rejects %s at research after one send, without saving the text or retrying", async (boundary, code, text) => {
    const { store, run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 0, plan: { viewingDurationBoundary: boundary },
      versions: boundary === "choice" ? FROZEN_V19 : undefined });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    expect(store.stages.find((stage) => stage.runId === run.id && stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(store.calls.filter((call) => call.runId === run.id).map((call) => call.errorCode)).toEqual([code]);
    expect(store.stages.filter((stage) => stage.runId === run.id && stage.stageKey !== "sources" && stage.stageKey !== "research")
      .every((stage) => stage.state === "pending" && stage.output === null)).toBe(true);
    expect(JSON.stringify({ result, runs: store.runs, stages: store.stages, calls: store.calls })).not.toContain(text);
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    await engine.drive(run.id);
    expect(seen).toHaveLength(1);
    expect((await view()).callsUsed).toBe(1);
  });

  it("checks v20: limited planning and the revised fourth scene recover locally, then the revised script passes its second review", async () => {
    const assets = ["手写单", "长桌", "签字笔", "考勤屏", "手机"];
    const { store, run, engine, seen, view } = await setup({ versions: FROZEN_V20, revisionRounds: 1, callBudget: 8,
      plan: { unplacedQuantities: true, viewingDurationBoundary: "choice", review: { highIssueRounds: [1] }, revisionScene4Assets: assets } });
    await engine.drive(run.id);
    await engine.maintain();
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", researchMode: "limited", callsUsed: 8, callCap: 8,
      storySave: "saved", revisionRoundsUsed: 1, packageStatus: "ready", currentEpisodes: { "episode:1": "revise:1:episode:1" } });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1", "revise:1:episode:1", "review:2"]);
    expect(result.calls.every((call) => call.state === "completed" && call.attemptNo === 1 && call.errorCode === null)).toBe(true);
    const research = result.stages.find(({ stageKey }) => stageKey === "research")!.output as AutoResearch;
    expect(research.serverRecord.executedWith).toMatchObject({ checksVersion: "ads.auto-creation.checks.v20", promptVersion: "ads.auto-creation.prompt.v17", answerContract: "limited" });
    const safeWhy = "本项仅用于叙事设计，实际观众反馈待验证。";
    expect(research.contentStructure[0]!.application.why).toBe("这是本作品的创作设计。");
    expect(research.contentStructure[2]!.application).toEqual({ pattern: AUTO_FIXTURE_UNPLACED.puzzle, why: safeWhy });
    expect(seen[1]!.user).toContain(safeWhy);
    expect(result.stages.filter((stage) => stage.recovery).map(({ stageKey, recovery }) => [stageKey, recovery])).toEqual([
      ["research", { kind: "research_planning" }], ["revise:1:episode:1", { kind: "asset_needs_compacted", sceneNos: [4] }],
    ]);
    const revision = result.stages.find(({ stageKey }) => stageKey === "revise:1:episode:1")!;
    expect(revision.upstreamChanged).toBe(false);
    const { changes, ...episode } = autoRevisionSchema(1).parse(revision.output);
    expect(changes).toEqual([expect.objectContaining({ issueId: "R1" })]);
    expect(episode.scenes[3]!.assetNeeds).toHaveLength(4);
    expect(episode.scenes[3]!.assetNeeds.join("、")).toBe(assets.join("、"));
    expect(autoFixtureBlock(seen.at(-1)!.user, "待审：episode:1")).toEqual(episode);
    expect(JSON.stringify({ result, seen, runs: store.runs, stages: store.stages, calls: store.calls })).not.toContain("观众会在前10秒决定是否继续看");
  });

  // The original rejected text was not retained. This sample reproduces the field and rule, not the prose.
  it.each([false, true])("a fourth unsupported audience count never reaches directions or bills a retry (frozen v20: %s)", async (frozen) => {
    const kept = ["H1", "H2", "H3"].map((id) => ({ id, statement: "待验证观众是否理解主角的误会。", howToVerify: "试读后复述经过。" }));
    const refused = { id: "H4", statement: "三名学生观众更喜欢反转。", howToVerify: "核对问卷原文。" };
    const answer = {
      schema: AUTO_CREATION_RESEARCH_ANSWER_SCHEMA, hypotheses: [...kept, refused],
      audience: { primary: "喜欢悬疑的观众", viewingNeeds: ["理解误会"], emotionalAppeals: ["真相揭晓"] },
      contentStructure: [{ referenceId: null, application: { pattern: "先抛出误会", why: "用角色选择揭开真相。" } }],
      opportunities: ["在车站发生的误会"],
    };
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { store, run, engine, seen, view } = await setup({
      providers: deepseek, providerKey: "deepseek", revisionRounds: 0, callBudget: 6, versions: frozen ? FROZEN_V20 : undefined,
      override: (stage) => stage === "research" ? { status: 200, body: chatCompletionsAnswer(answer) } : undefined,
    });
    await engine.drive(run.id);
    await engine.maintain();
    const result = await view();
    const stored = (await store.getRunById(WS, run.id))!;
    const research = result.stages.find(({ stageKey }) => stageKey === "research")!;
    expect(seen.filter(({ stage }) => stage === "research")).toHaveLength(1);
    expect(JSON.stringify({ result, stored, seen })).not.toMatch(/三名学生观众|核对问卷原文/u);
    if (frozen) {
      expect(research).toMatchObject({ state: "rejected", output: null,
        errorCode: "unsourced_number@hypotheses[3].statement:chinese_numeral+market_statistic+audience_count" });
      expect(result).toMatchObject({ state: "failed", callsUsed: 1 });
      expect(seen).toHaveLength(1);
      return;
    }
    const recovery = { kind: "research_hypotheses_removed", rationaleRemoved: false };
    expect(research).toMatchObject({ state: "completed", output: { hypotheses: kept }, recovery });
    expect(result).toMatchObject({ state: "completed", callsUsed: 6, storySave: "saved", quality: "passed" });
    expect(seen.map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(autoFixtureBlock(seen[1]!.user, "研究结论")).toMatchObject({ hypotheses: kept });
    const meta = { runId: run.id, projectId: P1, input: run.input, quality: result.quality, state: result.state, callsUsed: 6,
      callCap: 6, revisionRoundsUsed: 0, storySave: result.storySave, generatedAt: new Date(START).toISOString() };
    expect(autoPackageJson(meta, stored.stages)).toMatchObject({ recoveries: [{ stageKey: "research", ...recovery }] });
    expect(autoPackageMarkdown(meta, stored.stages)).toContain("已移除缺少依据的观众人数假设");
  });

  it("checks v20: the same viewing time in the design itself cannot be replaced as a rationale", async () => {
    const answer = {
      schema: AUTO_CREATION_RESEARCH_ANSWER_SCHEMA, hypotheses: [],
      audience: { primary: "喜欢温情故事的观众", viewingNeeds: ["看到人物作出选择"], emotionalAppeals: ["物归原主"] },
      contentStructure: [{ referenceId: null, application: { pattern: "观众会在前10秒决定是否继续看。", why: "归还照片时揭开误会。" } }],
      opportunities: ["用归还全家福的动作收束故事"],
    };
    const { run, engine, seen, view } = await setup({
      override: (stage) => stage === "research" ? { status: 200, body: messagesAnswer(answer) } : undefined,
    });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", callsUsed: 1 });
    expect(result.stages.find(({ stageKey }) => stageKey === "research")).toMatchObject({ state: "rejected", output: null,
      errorCode: "unsourced_number@contentStructure[0].application.pattern:digits+market_statistic+viewing_duration+not_pending" });
    expect(seen.map(({ stage }) => stage)).toEqual(["research"]);
  });

  it("checks v20: a second unsupported statistic still blocks research after a recoverable rationale", async () => {
    const { store, run, engine, seen, view } = await setup({ plan: { statisticAfterUnplaced: true, viewingDurationBoundary: "choice" } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", errorCode: "unsourced_number", callsUsed: 1 });
    expect(result.stages.find(({ stageKey }) => stageKey === "research")).toMatchObject({ state: "rejected", output: null,
      errorCode: "unsourced_number@opportunities[1]:percent+market_statistic+proportion" });
    expect(result.stages.some((stage) => stage.recovery)).toBe(false);
    expect(seen.map(({ stage }) => stage)).toEqual(["research"]);
    expect(JSON.stringify({ result, runs: store.runs, stages: store.stages, calls: store.calls })).not.toMatch(/七成观众|决定是否继续看/u);
  });

  it("checks v19: a frozen revision still rejects a fifth asset and keeps the original draft current", async () => {
    const { run, engine, seen, view } = await setup({ versions: FROZEN_V19, revisionRounds: 1,
      plan: { review: { highIssueRounds: [1] }, revisionScene4Assets: ["手写单", "长桌", "签字笔", "考勤屏", "手机"] } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "partial", callsUsed: 7, errorCode: "invalid_output", currentEpisodes: { "episode:1": "episode:1" } });
    expect(result.stages.find(({ stageKey }) => stageKey === "revise:1:episode:1")).toMatchObject({
      state: "rejected", output: null, errorCode: "invalid_output@scenes[3].assetNeeds:too_big" });
    expect(result.stages.some((stage) => stage.recovery)).toBe(false);
    expect(seen.at(-1)!.stage).toBe("revise:1:episode:1");
  });

  it("research v2 on: a quoted method and this work's two reversals apart complete the budget-six run; later prompts name the two apart", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { store, run, engine, seen, view } = await setup({ providers: deepseek, providerKey: "deepseek", revisionRounds: 0, callBudget: 6,
      plan: { creativeQuantities: true } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 6, callCap: 6, storySave: "saved", errorCode: null });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(seen[0]!.user).toContain(`提示版本：${AUTO_CREATION_PROMPT_VERSION}`);
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as { schema: string; contentStructure: unknown[] };
    expect(research.schema).toBe("ads.auto-creation.research.v4");
    // The double chose the craft sentence by its catalog id; the server filled the quote in word for word.
    expect(research.contentStructure).toEqual([
      { reference: { sourceId: "S-KB-CRAFT", quote: "关键结果来自主角的选择和行动，不靠旁人突然解围。" },
        application: { pattern: "模型替身样例：计划用两次反转推动主角主动选择。", why: "这是本作品的创作设计。" } },
      { reference: null, application: { pattern: "模型替身样例：三名骑手被迫合作，三天内找出真相。", why: "自主创作设计，没有对应的方法资料。" } },
    ]);
    for (const stage of ["directions", "bible"]) {
      const user = seen.find((item) => item.stage === stage)!.user;
      expect(user).toContain("\"参考方法原文\":{\"sourceId\":\"S-KB-CRAFT\"");
      expect(user).toContain("\"参考方法原文\":\"无（自主创作设计）\"");
      expect(user).toContain("\"本剧应用设计\":{\"pattern\":\"模型替身样例：计划用两次反转推动主角主动选择。\"");
    }
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT" });
  });

  it.each([
    [{ forgedQuote: true }, "invalid_output@contentStructure[0].reference:unrecognized_keys", "反转次数以两次为最佳"],
    [{ structureStatistic: true }, "unsourced_number@contentStructure[0].application.pattern:percent+market_statistic+proportion", "约三成"],
  ] as const)("research v2: a refused structure (%o) stops at research; nothing is dropped, nothing after it is sent", async (plan, code, text) => {
    const { run, engine, seen, view } = await setup({ revisionRounds: 0, callBudget: 6, plan });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain(text);
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  it("a run whose research was completed as v1 continues without resending it; later prompts and the package read it as history", async () => {
    let failDirections = true;
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 0,
      override: (stage) => stage === "directions" && failDirections ? { status: 400, body: { error: "bad" } } : undefined });
    await engine.drive(run.id);
    expect((await view()).stages.find((stage) => stage.stageKey === "directions")!.state).toBe("rejected");
    // As the v1 code left it: its versions frozen, its research stored in the old shape. Neither is rewritten below.
    const stored = store.runs.find((item) => item.id === run.id)!;
    Object.assign(stored.input, { promptVersion: "ads.auto-creation.prompt.v3", checksVersion: "ads.auto-creation.checks.v3" });
    const researchStage = store.stages.find((stage) => stage.runId === run.id && stage.stageKey === "research")!;
    researchStage.output = fixtureAutoResearchV1();
    const frozen = JSON.stringify(stored.input);
    failDirections = false;
    const sent = seen.length;
    const resumed = await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date(START).toISOString());
    expect(resumed.kind).toBe("ok");
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved" });
    expect(seen.slice(sent).map((item) => item.stage)).toEqual(["directions", "bible", "outline", "episode:1", "review:1"]);
    expect(seen.slice(sent)[0]!.user).toContain("\"历史版本\":{\"pattern\":\"主角主动选择推动结果\"");
    expect(seen.slice(sent)[0]!.user).not.toContain("参考方法原文\":");
    expect(result.stages.find((stage) => stage.stageKey === "research")!.output).toEqual(fixtureAutoResearchV1());
    expect(JSON.stringify(store.runs.find((item) => item.id === run.id)!.input)).toBe(frozen);
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: bundle.run.quality, state: bundle.run.state, callsUsed: bundle.run.callsUsed,
      callCap: bundle.run.callCap, revisionRoundsUsed: 0, storySave: bundle.run.storySave, generatedAt: new Date(START).toISOString() };
    expect(autoPackageMarkdown(meta, bundle.stages)).toContain("（历史版本，未区分参考原文与本剧应用）：主角主动选择推动结果");
    expect((autoPackageJson(meta, bundle.stages) as { research: { analysis: unknown } }).research.analysis).toEqual(fixtureAutoResearchV1());
  });

  it("checks v5: numbers the checks cannot place stay as written with unverified notices; the budget-six run completes to a DRAFT", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const { store, run, engine, seen, view } = await setup({ providers: deepseek, providerKey: "deepseek", revisionRounds: 0, callBudget: 6,
      constraints: { maxCharacters: 3 }, plan: { unplacedQuantities: true } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", callsUsed: 6, callCap: 6, storySave: "saved", errorCode: null });
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    // The research prompt no longer asks the model for the settings or the gaps; the limited one names its five fields only.
    expect(seen[0]!.user).toContain("回答只包含 schema、hypotheses、audience、contentStructure、opportunities 五个字段");
    expect(seen[0]!.user).toContain("由服务端按冻结设定和资料快照记录");
    const research = result.stages.find((stage) => stage.stageKey === "research")!.output as AutoResearch;
    // The model's text is kept word for word; the notices are the server's, apart from it.
    expect(research.opportunities).toContain(AUTO_FIXTURE_UNPLACED.money);
    expect(research.contentStructure.map((item) => item.application.pattern)).toContain(AUTO_FIXTURE_UNPLACED.puzzle);
    expect(research.unverified).toEqual([
      { origin: "server_check", field: "contentStructure[2].application.pattern", token: "三块", semantic: "unclassified", rule: "no_role", note: "程序未能判定数字含义，未核实" },
      { origin: "server_check", field: "opportunities[1]", token: "五十元", semantic: "unclassified", rule: "no_role", note: "程序未能判定数字含义，未核实" },
    ]);
    expect(research).not.toHaveProperty("limitations");
    expect(research).not.toHaveProperty("appliedConstraints");
    expect(research.serverRecord).toMatchObject({ origin: "server_record",
      executedWith: { promptVersion: AUTO_CREATION_PROMPT_VERSION, checksVersion: AUTO_CREATION_CHECKS_VERSION, researchSchema: "ads.auto-creation.research.v4",
        answerContract: "limited" },
      marketEvidence: { origin: "source_snapshot", status: "unavailable" },
      settings: { origin: "user_setting", items: [{ key: "episodes", value: "共 1 集" }, { key: "seconds" }, { key: "maxCharacters", value: "最多 3 人" }] },
      material: { origin: "source_snapshot", researchMode: "limited" } });
    const directions = result.stages.find((stage) => stage.stageKey === "directions")!.output as { unverified: unknown[] };
    expect(directions.unverified).toEqual([{ origin: "server_check", field: "candidates[0].differentiation", token: "三块", semantic: "unclassified",
      rule: "no_role", note: "程序未能判定数字含义，未核实" }]);
    // Later prompts carry each notice as unverified, never as a finding.
    const directionsPrompt = seen.find((item) => item.stage === "directions")!.user;
    expect(directionsPrompt).toContain("\"未核实提示\":[\"第3条内容结构的本剧应用设计中的「三块」：程序未能判定数字含义，未核实；只属于创作假设或设计，不是有来源的事实或市场结论。\"");
    expect(directionsPrompt).toContain("第2条机会中的「五十元」：程序未能判定数字含义，未核实");
    expect(directionsPrompt).toContain("不是 AI 调研结论");
    const biblePrompt = seen.find((item) => item.stage === "bible")!.user;
    expect(biblePrompt).toContain("<<<选定方向的未核实提示（只属于创作设计，不是事实）");
    expect(biblePrompt).toContain("方向 D1 的差异点中的「三块」：程序未能判定数字含义，未核实");
    expect(biblePrompt).toContain("第3条内容结构的本剧应用设计中的「三块」");
    expect(store.projects.get(P1)!.stories[0]).toMatchObject({ reviewStatus: "DRAFT" });
    // The package shows them apart and never as verified.
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: bundle.run.quality, state: bundle.run.state, callsUsed: bundle.run.callsUsed,
      callCap: bundle.run.callCap, revisionRoundsUsed: 0, storySave: bundle.run.storySave, generatedAt: new Date(START).toISOString() };
    const markdown = autoPackageMarkdown(meta, bundle.stages);
    expect(markdown).toContain("**用户设定与资料记录**（来自用户设定和服务端记录，不是 AI 调研结论）");
    expect(markdown).toContain("- 用户设定｜出场人物上限：最多 3 人");
    expect(markdown).toContain("- 第2条机会中的「五十元」：程序未能判定数字含义，未核实");
    expect(markdown).toContain(`${AUTO_FIXTURE_UNPLACED.money}〔含未核实数字，见下方未核实提示〕`);
    expect(markdown).toContain("- 未核实提示：方向 D1 的差异点中的「三块」");
    // Nothing calls them verified; the one 已验证 is the disclaimer saying they are not.
    expect(markdown.replaceAll("或已验证的市场结论", "")).not.toMatch(/已验证|已核实/u);
    const json = autoPackageJson(meta, bundle.stages) as { research: { analysis: { unverified: unknown[] }; identity: Record<string, string> } };
    expect(json.research.analysis.unverified).toEqual(research.unverified);
    expect(json.research.identity.unverified).toContain("未核实");
  });

  it.each([
    [{ statisticAfterUnplaced: true }, "unsourced_number@opportunities[1]:percent+market_statistic+proportion", "七成"],
    [{ serverFieldsInAnswer: true }, "invalid_output@limitations:unrecognized_keys+limited_contract+forbidden_field", "官方入口页面没有读到正文"],
  ] as const)("checks v5: %o is refused at research once; nothing stored, nothing after it sent", async (plan, code, text) => {
    const { run, engine, seen, view } = await setup({ revisionRounds: 0, callBudget: 6, plan });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "failed", callsUsed: 1 });
    expect(result.stages.find((stage) => stage.stageKey === "research")).toMatchObject({ state: "rejected", errorCode: code, output: null });
    expect(result.calls.map((call) => call.errorCode)).toEqual([code]);
    expect(JSON.stringify(result)).not.toContain(text);
    expect(JSON.stringify(result)).not.toContain("五十元");
    expect(seen.map((item) => item.stage)).toEqual(["research"]);
    await engine.maintain();
    expect(seen).toHaveLength(1);
  });

  it("an older run resumed into its research uses research v4 and records that version; its frozen versions and hash stay", async () => {
    let failResearch = true;
    // The default budget: the hard cap, which keeps room for a resend a person confirms.
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 0, plan: { unplacedQuantities: true },
      override: (stage) => stage === "research" && failResearch ? { status: 400, body: { error: "bad" } } : undefined });
    await engine.drive(run.id);
    expect((await view()).stages.find((stage) => stage.stageKey === "research")!.state).toBe("rejected");
    const stored = store.runs.find((item) => item.id === run.id)!;
    Object.assign(stored.input, { promptVersion: "ads.auto-creation.prompt.v4", checksVersion: "ads.auto-creation.checks.v4" });
    const frozen = JSON.stringify(stored.input);
    const hash = stored.inputHash;
    failResearch = false;
    expect((await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", storySave: "saved", promptVersion: "ads.auto-creation.prompt.v4" });
    expect(seen.filter((item) => item.stage === "research").at(-1)!.user).toContain("提示版本：ads.auto-creation.prompt.v14");
    expect(result.stages.find((stage) => stage.stageKey === "research")!.output).toMatchObject({ schema: "ads.auto-creation.research.v4",
      serverRecord: { executedWith: { promptVersion: "ads.auto-creation.prompt.v14", checksVersion: "ads.auto-creation.checks.v17", answerContract: "limited" } } });
    expect(JSON.stringify(store.runs.find((item) => item.id === run.id)!.input)).toBe(frozen);
    expect(store.runs.find((item) => item.id === run.id)!.inputHash).toBe(hash);
  });

  it("a run whose research was completed as v2 continues without resending it; prompts and the package read its own limits as history", async () => {
    let failDirections = true;
    const { store, run, engine, seen } = await setup({ revisionRounds: 0,
      override: (stage) => stage === "directions" && failDirections ? { status: 400, body: { error: "bad" } } : undefined });
    await engine.drive(run.id);
    store.stages.find((stage) => stage.runId === run.id && stage.stageKey === "research")!.output = fixtureAutoResearchV2();
    failDirections = false;
    const sent = seen.length;
    expect((await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    expect(seen.slice(sent).map((item) => item.stage)).toEqual(["directions", "bible", "outline", "episode:1", "review:1"]);
    expect(seen.slice(sent)[0]!.user).toContain("\"appliedConstraints\":[\"单集、约一分钟\"]");
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(bundle.stages.find((stage) => stage.stageKey === "research")!.output).toEqual(fixtureAutoResearchV2());
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: bundle.run.quality, state: bundle.run.state, callsUsed: bundle.run.callsUsed,
      callCap: bundle.run.callCap, revisionRoundsUsed: 0, storySave: bundle.run.storySave, generatedAt: new Date(START).toISOString() };
    const markdown = autoPackageMarkdown(meta, bundle.stages);
    expect(markdown).toContain("**局限**（AI 填写，历史版本）：官方入口页面没有读到正文，受众判断都是假设。");
    expect(markdown).toContain("**采用的约束**（AI 复述，历史版本）：单集、约一分钟");
    expect(markdown).not.toContain("**用户设定与资料记录**");
    expect((autoPackageJson(meta, bundle.stages) as { research: { analysis: unknown } }).research.analysis).toEqual(fixtureAutoResearchV2());
  });

  it("checks v3: three episodes with creative research, one revision round, within budget and through the second review", async () => {
    const { run, engine, seen, view } = await setup({ episodeCount: 3, revisionRounds: 2, plan: { creativeQuantities: true, review: { highIssueRounds: [1] } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "passed", revisionRoundsUsed: 1, callsUsed: autoCreationNormalCalls(3) + 2 });
    expect(result.callCap).toBeNull();
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "episode:2", "episode:3", "review:1",
      "revise:1:episode:1", "review:2"]);
    expect(Object.keys(result.currentEpisodes).sort()).toEqual(["episode:1", "episode:2", "episode:3"]);
  });

  it("the source snapshot records the official entries as unread and claims no video viewing", async () => {
    const { run, engine, view } = await setup();
    await engine.drive(run.id);
    const sources = (await view()).stages[0]!.output as { sources: Array<{ sourceId: string; status: string; readScope: string; excerpt: string }>; notes: string[] };
    const official = sources.sources.filter((item) => item.sourceId.startsWith("S-OE-"));
    expect(official).toHaveLength(3);
    expect(official.every((item) => item.status === "unreadable" && item.readScope === "none" && item.excerpt === "")).toBe(true);
    expect(sources.notes.join("")).toContain("没有观看任何视频");
    expect(sources.notes.join("")).toContain("AI 创作策划");
  });

  it.each([3, 6])("%i episodes: each episode reads the earlier episodes' handoff facts and the run completes", async (count) => {
    const { run, engine, seen, view } = await setup({ episodeCount: count });
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.callsUsed).toBe(autoCreationNormalCalls(count));
    const last = seen.find((item) => item.stage === `episode:${String(count)}`)!;
    expect(last.user).toContain(`第 ${String(count - 1)} 集结束时陈默拿到了巡查员的签名。`);
    expect(last.user).toContain("这是最后一集");
    expect(seen.find((item) => item.stage === "episode:1")!.user).toContain("这不是最后一集");
  });

  it("a verified high issue gets one targeted revision and a second review, and the episode's current version moves", async () => {
    const { run, engine, seen, view } = await setup({ plan: { review: { highIssueRounds: [1] } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.quality).toBe("passed");
    expect(seen.map((item) => item.stage).slice(-3)).toEqual(["review:1", "revise:1:episode:1", "review:2"]);
    expect(seen.find((item) => item.stage === "revise:1:episode:1")!.user).toContain("R1");
    expect(result.revisionRoundsUsed).toBe(1);
    expect(result.callsUsed).toBe(autoCreationNormalCalls(1) + 2);
    expect(result.currentEpisodes).toEqual({ "episode:1": "revise:1:episode:1" });
    expect(result.stages.find((stage) => stage.stageKey === "episode:1")!.supersededBy).toBe("revise:1:episode:1");
    // The revision itself is current: its own earlier version being replaced is no upstream change.
    expect(result.stages.find((stage) => stage.stageKey === "revise:1:episode:1")!.upstreamChanged).toBe(false);
  });

  it("a revised episode marks the later episodes built from its old version as needing review", async () => {
    const { run, engine, view } = await setup({ episodeCount: 3, plan: { review: { highIssueRounds: [1] } } });
    await engine.drive(run.id);
    const result = await view();
    const flag = (key: string) => result.stages.find((stage) => stage.stageKey === key)!.upstreamChanged;
    expect([flag("episode:1"), flag("episode:2"), flag("episode:3"), flag("revise:1:episode:1")]).toEqual([false, true, true, false]);
  });

  it("a deterministic length finding (six scenes in sixty seconds) is revised without the model naming it", async () => {
    const { run, engine, view } = await setup({ plan: { longEpisodes: [1] } });
    await engine.drive(run.id);
    const result = await view();
    const review = result.stages.find((stage) => stage.stageKey === "review:1")!.output as { passed: boolean; deterministic: Array<{ check: string }> };
    expect(review.passed).toBe(false);
    expect(review.deterministic.map((item) => item.check)).toContain("scene_count");
    expect(result.quality).toBe("passed");
    expect(result.currentEpisodes["episode:1"]).toBe("revise:1:episode:1");
  });

  it("still failing after two rounds stays at needs work with its open issues; it is never marked passed", async () => {
    const { run, engine, seen, view } = await setup({ plan: { review: { highIssueRounds: [1, 2, 3] } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.quality).toBe("needs_work");
    expect(result.errorCode).toBe("revision_rounds_exhausted");
    expect(result.revisionRoundsUsed).toBe(2);
    expect(seen.map((item) => item.stage).slice(-5)).toEqual(["review:1", "revise:1:episode:1", "review:2", "revise:2:episode:1", "review:3"]);
    expect(result.callsUsed).toBe(10);
    expect(result.callsUsed).toBeLessThan(autoCreationWorstCalls(1, 2));
    expect(result.openIssues.map((item) => item.id)).toEqual(["R1"]);
    expect(result.packageStatus).toBe("ready");
  });

  it("a budget that cannot cover a whole revision round plans none and stops within the budget", async () => {
    const { run, engine, seen, view } = await setup({ callBudget: autoCreationNormalCalls(1) + 1, plan: { review: { highIssueRounds: [1] } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "needs_work", errorCode: "revision_budget_exhausted", revisionRoundsUsed: 0 });
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
    expect(result.callsUsed).toBeLessThanOrEqual(result.callCap);
  });

  it.each([
    { name: "daily quota blocks the first reservation", setup: { maxCallsPerDay: 0 }, calls: 0, outcome: "unsent" },
    { name: "the provider returns fabricated market data", setup: { plan: { fabricatedNumber: true } }, calls: 1, outcome: "sent" },
    { name: "the research response is lost", setup: { override: () => "throw" as const }, calls: 1, outcome: "unknown" },
  ])("settles membership from provider calls when $name", async ({ setup: options, calls, outcome }) => {
    const onMembershipSignal = vi.fn().mockResolvedValue(undefined);
    const { run, engine, view, seen } = await setup({ ...options, onMembershipSignal });
    await engine.drive(run.id);
    const result = await view();
    expect(result.stages.find(({ stageKey }) => stageKey === "sources")?.state).toBe("completed");
    expect(result.calls).toHaveLength(calls);
    expect(seen).toHaveLength(calls);
    expect(onMembershipSignal.mock.calls).toEqual([[{ runId: run.id, outcome }]]);
  });

  it("leaves the quota hold to the winning executor when finalization loses ownership", async () => {
    const onMembershipSignal = vi.fn().mockResolvedValue(undefined);
    const { run, engine, store, seen } = await setup({ maxCallsPerDay: 0, onMembershipSignal });
    vi.spyOn(store, "finishRun").mockResolvedValue(false);
    await engine.drive(run.id);
    expect(seen).toHaveLength(0);
    expect(onMembershipSignal).not.toHaveBeenCalled();
  });

  it("the workspace daily cap, shared with title writing, stops the run before the next reservation", async () => {
    const { store, run, engine, seen, view } = await setup({ maxCallsPerDay: 10 });
    for (let index = 0; index < 7; index += 1) store.otherCalls.push({ workspaceId: WS, createdAt: new Date(START).toISOString() });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "partial", errorCode: "AUTO_CREATION_DAILY_CAP" });
    expect(seen).toHaveLength(3);
    expect(store.calls.length + store.otherCalls.length).toBe(10);
  });

  it("a configured provider that is not usable stops the run without sending to another provider", async () => {
    const { run, engine, seen, view } = await setup({ providers: titleWritingProviderConfigs({ OPENAI_API_KEY: "sk-openai-test-0123456789", TITLE_WRITING_OPENAI_MODELS: "o-1" }) });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "needs_attention", errorCode: "provider_unconfigured", callsUsed: 0 });
    expect(seen).toHaveLength(0);
  });

  it("a DeepSeek run without the adapter mark is never sent for", async () => {
    const { store, run, engine, seen, view } = await setup();
    const stored = store.runs.find((item) => item.id === run.id)!;
    stored.input = { ...stored.input, providerKey: "deepseek" } as AutoCreationFrozenInput;
    delete (stored.input as { providerAdapter?: string }).providerAdapter;
    await engine.drive(run.id);
    expect((await view()).errorCode).toBe("legacy_provider_run");
    expect(seen).toHaveLength(0);
  });

  it("an uncertain call is never resent automatically; resume needs the exact confirmation and replays once", async () => {
    const { store, run, engine, seen, view } = await setup({ override: (stage, attempt) => stage === "bible" && attempt === 1 ? "throw" : undefined });
    await engine.drive(run.id);
    let result = await view();
    expect(result).toMatchObject({ state: "needs_attention", errorCode: "disconnected" });
    await engine.maintain();
    expect(seen.filter((item) => item.stage === "bible")).toHaveLength(1);
    const bundle = (await store.getRunById(WS, run.id))!;
    const uncertain = autoUncertainCallIds(bundle.stages, bundle.calls);
    expect(uncertain).toHaveLength(1);
    const request = (confirmed: string[], key: string) => ({ resumeKey: key, requestHash: hashAutoResume(run.id, confirmed), confirmedCallIds: confirmed,
      maxActiveRuns: 1, providerReady: true, blocked: false });
    expect((await store.prepareResume(WS, P1, run.id, request([], "r-0"), new Date(START).toISOString())).kind).toBe("needs_confirmation");
    expect((await store.prepareResume(WS, P1, run.id, request(uncertain, "r-1"), new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    // Same key, same content: answered from the stored resume, nothing reset or sent.
    expect((await store.prepareResume(WS, P1, run.id, request(uncertain, "r-1"), new Date(START).toISOString())).kind).toBe("replayed");
    result = await view();
    expect(result.state).toBe("completed");
    expect(seen.filter((item) => item.stage === "bible")).toHaveLength(2);
    expect(result.calls.filter((call) => call.stageKey === "bible").map((call) => call.state)).toEqual(["unknown", "completed"]);
  });

  it("an expired lease: a submitted call becomes unknown, a late answer is dropped and nothing is resent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let parked = false;
    const ctx = await setup({ leaseMs: 1000 });
    const inner = autoFixtureTransport({ seen: ctx.seen });
    const engine = new AutoCreationEngine({ workspaceId: WS, store: ctx.store, providers: providers(), maxCallsPerDay: 100, clock: ctx.clock, leaseMs: 1000,
      transport: async (request) => {
        const answer = await inner(request);
        if (ctx.seen.at(-1)?.stage === "outline") { parked = true; await gate; }
        return answer;
      } });
    const driving = engine.drive(ctx.run.id);
    while (!parked) await new Promise((resolve) => setTimeout(resolve, 1));
    ctx.advance(5000);
    expect(await ctx.store.recoverExpired(WS, ctx.clock().toISOString())).toBe(1);
    release();
    await driving;
    const result = await ctx.view();
    expect(result.state).toBe("needs_attention");
    expect(result.stages.find((stage) => stage.stageKey === "outline")).toMatchObject({ state: "unknown", output: null, errorCode: "executor_lost" });
    ctx.advance(5000);
    await engine.maintain();
    expect(ctx.seen.filter((item) => item.stage === "outline")).toHaveLength(1);
  });

  it("a cancel committed before the send closes the reservation; nothing is sent", async () => {
    const { store, run, view, seen } = await setup();
    const onMembershipSignal = vi.fn().mockResolvedValue(undefined);
    const engine = new AutoCreationEngine({ workspaceId: WS, store, providers: providers(), maxCallsPerDay: 100,
      onMembershipSignal, transport: autoFixtureTransport({ seen }),
      send: async () => { throw new Error("must not send"); } });
    const original = store.markCallSubmitted.bind(store);
    store.markCallSubmitted = async (...args) => {
      await store.requestCancel(WS, P1, run.id, new Date().toISOString());
      return original(...args);
    };
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("canceled");
    expect(seen).toHaveLength(0);
    expect(onMembershipSignal.mock.calls).toEqual([[{ runId: run.id, outcome: "unsent" }]]);
    expect(result.calls[0]).toMatchObject({ state: "rejected", errorCode: "canceled_before_send" });
  });

  it("a story a person saved during the run is kept; the run reports the conflict and keeps its package", async () => {
    const { store, run, engine, view } = await setup();
    const original = store.saveStory.bind(store);
    store.saveStory = async (...args) => {
      store.writeHumanStory(P1, "人工写的故事");
      return original(...args);
    };
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "needs_attention", errorCode: "story_conflict", storySave: "conflict", packageStatus: "ready" });
    expect(store.projects.get(P1)!.stories.map((item) => item.text)).toEqual(["人工写的故事"]);
    // The downloaded package says the same as the view: every stage completed, so the script package is ready.
    const bundle = (await store.getRunById(WS, run.id))!;
    const json = autoPackageJson({ runId: run.id, projectId: P1, input: bundle.run.input, quality: bundle.run.quality, state: bundle.run.state,
      callsUsed: bundle.run.callsUsed, callCap: bundle.run.callCap, revisionRoundsUsed: bundle.run.revisionRoundsUsed, storySave: bundle.run.storySave,
      generatedAt: new Date().toISOString() }, bundle.stages) as { status: { scriptPackage: string } };
    expect(json.status.scriptPackage).toBe("ready");
  });

  it("scripts are written only after a person approves the story; a person's script is never overwritten; a repeat writes nothing", async () => {
    const { store, run, engine } = await setup({ episodeCount: 3 });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const scripts = autoScriptsOf(bundle);
    expect((await store.placeScripts(WS, P1, run.id, scripts, { acceptStoryChanged: false }, "server-owner", new Date().toISOString())).kind).toBe("story_not_approved");
    store.approveCurrentStory(P1);
    store.writeHumanScript(P1, 2, "人工写的第二集");
    const placed = await store.placeScripts(WS, P1, run.id, scripts, { acceptStoryChanged: false }, "server-owner", new Date().toISOString());
    expect(placed.kind).toBe("ok");
    const episodes = store.projects.get(P1)!.episodes;
    expect(episodes.get(2)!.scripts.map((item) => item.text)).toEqual(["人工写的第二集"]);
    expect(episodes.get(1)!.scripts).toHaveLength(1);
    await store.placeScripts(WS, P1, run.id, scripts, { acceptStoryChanged: false }, "server-owner", new Date().toISOString());
    expect(episodes.get(1)!.scripts).toHaveLength(1);
    const placedBundle = (await store.getRunById(WS, run.id))!;
    const view = autoRunView(placedBundle);
    expect(view.stages.filter((stage) => stage.kind === "episode").map((stage) => stage.scriptSave)).toEqual(["saved", "conflict", "saved"]);
    // The exported package now records the person's approval that placement required.
    const meta = { runId: run.id, projectId: P1, input: placedBundle.run.input, quality: placedBundle.run.quality, state: placedBundle.run.state,
      callsUsed: placedBundle.run.callsUsed, callCap: placedBundle.run.callCap, revisionRoundsUsed: placedBundle.run.revisionRoundsUsed,
      storySave: placedBundle.run.storySave, generatedAt: new Date().toISOString() };
    expect((autoPackageJson(meta, placedBundle.stages) as { status: { humanReview: string } }).status.humanReview).toBe("approved_before_script_placement");
    expect(autoPackageMarkdown(meta, placedBundle.stages)).toContain("故事已由人工审核通过");
  });

  it("a cast over the limit caused by one episode is revised in that episode, not stopped as a setting problem", async () => {
    // Valid setting: C1 on screen, C2 only mentioned, at most one person. The draft puts C2 on screen.
    const { run, engine, seen, view } = await setup({ constraints: { maxCharacters: 1 }, plan: { soloCast: true } });
    await engine.drive(run.id);
    const result = await view();
    const firstReview = result.stages.find((stage) => stage.stageKey === "review:1")!.output as { deterministic: Array<{ check: string; target: string }> };
    expect(firstReview.deterministic.map((item) => [item.check, item.target])).toEqual([["mentioned_on_screen", "episode:1"], ["character_count", "episode:1"]]);
    expect(seen.map((item) => item.stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1", "revise:1:episode:1", "review:2"]);
    expect(result).toMatchObject({ state: "completed", quality: "passed", errorCode: null, revisionRoundsUsed: 1, storySave: "saved" });
    expect(result.callCap).toBeNull();
  });

  it("resumes a second-round revision within the frozen setting after an old review suggested an unlisted scene", async () => {
    const deepseek = titleWritingProviderConfigs({ DEEPSEEK_API_KEY: "sk-deepseek-test-0123456789", TITLE_WRITING_DEEPSEEK_MODELS: "m-1" });
    const base = fixtureAutoBible();
    const bible = {
      ...base,
      characters: [
        { ...base.characters[0]!, name: "小满" },
        { ...base.characters[1]!, name: "阿岚" },
        { ...base.characters[2]!, name: "母亲", presence: "mentioned" },
      ],
      locations: [{ ...base.locations[0]!, name: "合租房客厅" }],
      story: { ...base.story, ending: "小满在母亲进手术室前把怀表交到她手中。" },
    };
    const outline = fixtureAutoOutline(1);
    const episode = fixtureAutoEpisode(1);
    const before = {
      ...episode,
      scenes: episode.scenes.map((scene) => ({ ...scene, locationId: "L1", characterIds: ["C1", "C2"],
        action: "小满接过怀表。", dialogue: [{ characterId: "C1", line: "我这就送去。", delivery: "" }] })),
      handoffFacts: [bible.story.ending],
    };
    const oldSuggestion = "加一个医院镜头，让母亲出场接过怀表。";
    const { store, run, engine, seen, view } = await setup({
      providers: deepseek, providerKey: "deepseek", callBudget: 12,
      versions: { promptVersion: "ads.auto-creation.prompt.v12", checksVersion: "ads.auto-creation.checks.v14" },
      override(stage, attempt) {
        const reply = (value: unknown) => ({ status: 200, body: chatCompletionsAnswer(value) });
        const changes = [{ issueId: "R1", change: "用现有地点交代怀表送达。" }];
        if (stage === "bible") return reply(bible);
        if (stage === "outline") return reply({ ...outline, episodes: [{ ...outline.episodes[0]!, characterIds: ["C1", "C2"] }] });
        if (stage === "episode:1") return reply(before);
        if (stage === "review:1" || stage === "review:2") {
          const review = fixtureAutoReview(1, { highIssueRounds: [1] });
          return reply({ ...review, issues: [{ ...review.issues[0]!, evidence: before.handoffFacts[0],
            problem: "观众看不到怀表已经送达。", suggestion: stage === "review:2" ? oldSuggestion : "让送表目标更明确。" }] });
        }
        if (stage === "revise:1:episode:1") return reply({ ...before, changes });
        if (stage === "revise:2:episode:1") {
          const lastScene = before.scenes.at(-1)!;
          const revisedScene = attempt === 1
            ? { ...lastScene, locationId: "L2", action: "不应保存的医院镜头。" }
            : { ...lastScene, action: "客厅里，阿岚收到小满发来的消息：怀表已交给妈妈。她松了口气。" };
          return reply({ ...before, scenes: [...before.scenes.slice(0, -1), revisedScene], changes });
        }
        return undefined;
      },
    });
    await engine.drive(run.id);
    await engine.maintain();
    const stopped = await view();
    expect(stopped).toMatchObject({ state: "partial", errorCode: "dangling_reference", callsUsed: 9 });
    expect(stopped.currentEpisodes["episode:1"]).toBe("revise:1:episode:1");
    expect(stopped.stages.find((stage) => stage.stageKey === "revise:2:episode:1")).toMatchObject({
      state: "rejected", errorCode: "dangling_reference@scenes[2].locationId", output: null,
    });
    expect(stopped.calls.at(-1)?.errorCode).toBe("dangling_reference@scenes[2].locationId");
    expect(JSON.stringify(stopped)).not.toContain("不应保存的医院镜头");
    expect(seen).toHaveLength(9);
    const reviewPrompt = seen.find((item) => item.stage === "review:2")!;
    expect(reviewPrompt.system).toContain("若必须改设定或大纲，问题归到 bible 或 outline");
    expect(reviewPrompt.user).toContain('{"locationIds":["L1"],"characterIds":["C1","C2"]}');
    const saved = (await store.getRunById(WS, run.id))!;
    const context = autoContextFromStages(saved.stages);
    const firstScene = before.scenes[0]!;
    const candidate = { ...before, changes: [{ issueId: "R1", change: "补足结尾。" }] };
    for (const [answer, field] of [
      [{ ...candidate, scenes: [{ ...firstScene, characterIds: ["C8"] }, ...before.scenes.slice(1)] }, "scenes[0].characterIds[0]"],
      [{ ...candidate, scenes: [{ ...firstScene, dialogue: [{ ...firstScene.dialogue[0]!, characterId: "C3" }] }, ...before.scenes.slice(1)] }, "scenes[0].dialogue[0].characterId"],
      [{ ...candidate, changes: [{ issueId: "R10", change: "修订。" }] }, "changes[0].issueId"],
    ] as const) {
      expect(validateAutoStageOutput("revise:2:episode:1", JSON.stringify(answer), saved.run.input, context))
        .toMatchObject({ ok: false, code: "dangling_reference", field });
    }

    expect((await store.prepareResume(WS, P1, run.id, { resumeKey: "revision-resume", requestHash: hashAutoResume(run.id, []),
      confirmedCallIds: [], maxActiveRuns: 1, providerReady: true, blocked: false }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const resumed = await view();
    expect(seen.slice(9).map((item) => item.stage)).toEqual(["revise:2:episode:1", "review:3"]);
    const retry = seen[9]!;
    expect(retry.user).toContain("提示版本：ads.auto-creation.prompt.v14");
    expect(retry.user).toContain("冻结设定优先于本轮和历史审阅建议");
    expect(retry.user).toContain(oldSuggestion);
    expect(retry.user).toContain("locationId 仅 L1；characterIds 和对白 characterId 仅 C1、C2");
    expect(retry.system).toContain('"locationId":{"type":"string","enum":["L1"]}');
    expect(retry.system).toContain('"characterId":{"type":"string","enum":["C1","C2"]}');
    expect(retry.system).toContain('"characterIds":{"type":"array","minItems":1,"maxItems":8,"items":{"type":"string","enum":["C1","C2"]}}');
    expect(retry.system).toContain('"issueId":{"type":"string","enum":["R1"]}');
    expect(resumed).toMatchObject({ state: "completed", quality: "passed", storySave: "saved", callsUsed: 11, promptVersion: "ads.auto-creation.prompt.v12" });
    const after = (await store.getRunById(WS, run.id))!;
    expect(after.run.inputHash).toBe(saved.run.inputHash);
    for (const stage of saved.stages.filter((item) => item.state === "completed")) {
      expect(after.stages.find((item) => item.stageKey === stage.stageKey))
        .toMatchObject({ output: stage.output, outputHash: stage.outputHash, attemptNo: stage.attemptNo });
    }
    expect(resumed.currentEpisodes["episode:1"]).toBe("revise:2:episode:1");
  });

  it.each([{ versions: FROZEN_V20 }, { episodeCount: 2 }])("keeps older or multi-episode settings frozen: %o", async options => {
    const { run, engine, seen, view } = await setup({ ...options, plan: { review: { highIssueRounds: [1, 2, 3], bibleIssueRounds: [1] } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({ state: "completed", quality: "needs_work", errorCode: "unrevisable_issues", revisionRoundsUsed: 0 });
    expect(seen.some((item) => item.stage.startsWith("revise:"))).toBe(false);
    expect(result.openIssues.map((item) => item.target)).toContain("bible");
  });

  it("a run ended without a save still records its final review quality", async () => {
    const { store, run, engine } = await setup();
    await store.claimRun(WS, run.id, engine.executorId, new Date(START).toISOString(), new Date(START + 60_000).toISOString());
    await store.finishRun(WS, run.id, engine.executorId, "needs_attention", "story_too_large", new Date(START).toISOString(), "needs_work");
    expect(store.runs.find((item) => item.id === run.id)).toMatchObject({ quality: "needs_work", errorCode: "story_too_large" });
  });

  it("scripts of an incomplete package (its review never completed) are never placed", async () => {
    const { store, run, engine } = await setup({ episodeCount: 1, override: (stage) => stage === "review:1" ? { status: 400, body: { error: "bad" } } : undefined });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(bundle.run.state).toBe("partial");
    store.writeHumanStory(P1, "人工写的故事");
    store.approveCurrentStory(P1);
    const placed = await store.placeScripts(WS, P1, run.id, autoScriptsOf(bundle), { acceptStoryChanged: true }, "server-owner", new Date().toISOString());
    expect(placed.kind).toBe("not_ready");
    expect(store.projects.get(P1)!.episodes.get(1)!.scripts).toHaveLength(0);
  });

  /** Every stage completed and nothing saved: the save is lost once, then the run is ended the way the engine ends it. */
  async function endedBeforeSave(state: "needs_attention" | "canceled", errorCode: string | null) {
    const context = await setup();
    const { store, run, engine } = context;
    const save = store.saveStory.bind(store);
    store.saveStory = async () => "lost";
    await engine.drive(run.id);
    store.saveStory = save;
    expect(await store.finishRun(WS, run.id, engine.executorId, state, errorCode, new Date(START).toISOString(), state === "canceled" ? undefined : "passed")).toBe(true);
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(bundle.stages.every((stage) => stage.state === "completed")).toBe(true);
    expect(bundle.run).toMatchObject({ storySave: "pending", storyRevisionId: null });
    return { ...context, bundle };
  }

  it("a story too large to save is final: a resume is refused before any record or reset, and the package stays readable", async () => {
    const { store, run, seen, bundle, view } = await endedBeforeSave("needs_attention", "story_too_large");
    const before = JSON.stringify(bundle);
    for (const key of ["r1", "r2"]) {
      const resumed = await store.prepareResume(WS, P1, run.id, { resumeKey: key, requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
        maxActiveRuns: 5, providerReady: true, blocked: false }, new Date().toISOString());
      expect(resumed.kind).toBe("not_resumable");
    }
    expect(store.resumes).toHaveLength(0);
    expect(JSON.stringify(await store.getRunById(WS, run.id))).toBe(before);
    expect((await view()).packageStatus).toBe("ready");
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
  });

  it("a run stopped after its last stage but before the save resumes into the save alone, with no send", async () => {
    const { store, run, engine, seen, view } = await endedBeforeSave("canceled", null);
    const resumed = await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date().toISOString());
    expect(resumed.kind).toBe("ok");
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", storySave: "saved" });
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
  });

  it("scripts are never attached to another approved story when the run's own story was never saved", async () => {
    const tooLarge = await endedBeforeSave("needs_attention", "story_too_large");
    tooLarge.store.writeHumanStory(P1, "人工写的故事");
    tooLarge.store.approveCurrentStory(P1);
    for (const acceptStoryChanged of [false, true]) {
      const placed = await tooLarge.store.placeScripts(WS, P1, tooLarge.run.id, autoScriptsOf(tooLarge.bundle), { acceptStoryChanged }, "server-owner", new Date().toISOString());
      expect(placed.kind).toBe("story_not_saved");
    }
    expect(tooLarge.store.projects.get(P1)!.episodes.get(1)!.scripts).toHaveLength(0);
    expect((await tooLarge.store.getRunById(WS, tooLarge.run.id))!.stages.every((stage) => stage.scriptSave === null || stage.scriptSave === "pending")).toBe(true);

    // A story conflict is the same: the person's story was kept and the run's own story was never saved.
    const { store, run, engine } = await setup();
    store.writeHumanStory(P1, "人工写的故事");
    await engine.drive(run.id);
    store.approveCurrentStory(P1);
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(bundle.run.storySave).toBe("conflict");
    const placed = await store.placeScripts(WS, P1, run.id, autoScriptsOf(bundle), { acceptStoryChanged: true }, "server-owner", new Date().toISOString());
    expect(placed.kind).toBe("story_not_saved");
    expect(store.projects.get(P1)!.episodes.get(1)!.scripts).toHaveLength(0);
  });

  it("a resume that would need a send is refused once the frozen budget is spent; nothing is reset", async () => {
    const { store, run, engine, seen } = await setup({ callBudget: autoCreationNormalCalls(1), override: (stage) => stage === "review:1" ? "throw" : undefined });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    expect(bundle.run).toMatchObject({ state: "needs_attention", callsUsed: autoCreationNormalCalls(1), callCap: autoCreationNormalCalls(1) });
    const uncertain = autoUncertainCallIds(bundle.stages, bundle.calls);
    const resumed = await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, uncertain), confirmedCallIds: uncertain,
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date().toISOString());
    expect(resumed.kind).toBe("budget_exhausted");
    expect(store.resumes).toHaveLength(0);
    expect((await store.getRunById(WS, run.id))!.stages.find((stage) => stage.stageKey === "review:1")!.state).toBe("unknown");
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
  });

  it("a stopped run is not resumed while a title writing run is active on the same work", async () => {
    const { store, run } = await setup();
    await store.requestCancel(WS, P1, run.id, new Date().toISOString());
    const engine = new AutoCreationEngine({ workspaceId: WS, store, providers: providers(), maxCallsPerDay: 100, transport: autoFixtureTransport() });
    await engine.drive(run.id);
    store.titleRunning.set(P1, "title-run");
    const resumed = await store.prepareResume(WS, P1, run.id, { resumeKey: "r", requestHash: hashAutoResume(run.id, []), confirmedCallIds: [],
      maxActiveRuns: 5, providerReady: true, blocked: false }, new Date().toISOString());
    expect(resumed.kind).toBe("active");
  });

  it("an episode whose script would exceed the editor's limit is refused, never cut", async () => {
    const long = "很".repeat(299);
    const big = fixtureAutoEpisode(1);
    big.scenes = Array.from({ length: 10 }, (_, index) => ({ ...big.scenes[1]!, sceneNo: index + 1, action: long,
      dialogue: Array.from({ length: 8 }, () => ({ characterId: "C1", line: "很".repeat(80), delivery: "压着火" })),
      shots: Array.from({ length: 6 }, (_, shot) => ({ shotNo: shot + 1, framing: "近景", description: "很".repeat(120), seconds: 1 })),
      assetNeeds: ["很".repeat(60), "很".repeat(60), "很".repeat(60), "很".repeat(60)] }));
    const { run, engine, view } = await setup({ override: (stage) => stage === "episode:1"
      ? { status: 200, body: messagesAnswer(big) } : undefined });
    await engine.drive(run.id);
    const result = await view();
    expect(result.stages.find((stage) => stage.stageKey === "episode:1")).toMatchObject({ state: "rejected", errorCode: "too_large", output: null });
  });

  it("deterministic finding ids past K99 can still be answered by a revision", () => {
    expect(autoRevisionSchema(1).shape.changes.element.shape.issueId.safeParse("K120").success).toBe(true);
    expect(autoRevisionSchema(1).shape.changes.element.shape.issueId.safeParse("X1").success).toBe(false);
  });

  it("an issue whose quote is not in the text is kept but never blocks or drives a revision", async () => {
    const { run, engine, view, seen } = await setup({ plan: { review: { unverifiedIssue: true } } });
    await engine.drive(run.id);
    const result = await view();
    expect(result.quality).toBe("passed");
    expect(seen.some((item) => item.stage.startsWith("revise:"))).toBe(false);
    const review = result.stages.find((stage) => stage.stageKey === "review:1")!.output as { issues: Array<{ id: string; evidenceVerified: boolean }> };
    expect(review.issues).toEqual([expect.objectContaining({ id: "R2", evidenceVerified: false })]);
  });

  it("the package carries research limits, the choice, the bible, the episodes, checks, revisions and separate statuses", async () => {
    const { store, run, engine } = await setup({ plan: { review: { highIssueRounds: [1] } } });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const meta = { runId: run.id, projectId: P1, input: bundle.run.input, quality: bundle.run.quality, state: bundle.run.state, callsUsed: bundle.run.callsUsed,
      callCap: bundle.run.callCap, revisionRoundsUsed: bundle.run.revisionRoundsUsed, storySave: bundle.run.storySave, generatedAt: new Date().toISOString() };
    const json = autoPackageJson(meta, bundle.stages) as { status: Record<string, string>; episodes: Array<{ version: string }>; revisions: unknown[]; production: { shots: unknown[] } };
    expect(json.status).toEqual({ scriptPackage: "ready", video: "not_started", humanReview: "not_confirmed", publication: "not_allowed_without_human_review" });
    expect(json.episodes.map((item) => item.version)).toEqual(["revise:1:episode:1"]);
    expect(json.revisions).toHaveLength(1);
    expect(json.production.shots.length).toBeGreaterThan(0);
    const markdown = autoPackageMarkdown(meta, bundle.stages);
    expect(markdown).toContain("已包含：地点设定、人物设定、文字镜头设计、计划秒数、素材需求");
    const bibleOnly = autoPackageMarkdown(meta, bundle.stages.filter(({ stageKey }) => stageKey === "bible"));
    expect(bibleOnly).toContain("已生成：地点设定、人物设定");
    expect(bibleOnly).toContain("尚缺：文字镜头设计、计划秒数、素材需求");
    expect(bibleOnly).not.toContain("已包含");
    const empty = autoPackageMarkdown(meta, []);
    expect(empty).toContain("尚缺：地点设定、人物设定、文字镜头设计、计划秒数、素材需求");
    expect(empty).not.toContain("已包含");
    for (const heading of ["## 研究资料与限制", "## AI 创作策划（受众待验证·市场证据不可用）", "## 选题比较与最终方向", "## 故事、人物、地点与分集大纲", "## 逐集剧本", "## 检查与修改记录", "## 生产准备"]) {
      expect(markdown).toContain(heading);
    }
    expect(markdown).toContain("视频成片：未开始");
    expect(markdown).toContain("AI 创作策划（市场证据不可用");
  });

  it("user-initiated revise after pass syncs outline/bible and does not reuse the frozen single-episode path", async () => {
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    expect((await view()).state).toBe("completed");
    expect((await view()).quality).toBe("passed");
    expect(seen.some((item) => item.stage.startsWith("revise:"))).toBe(false);
    const before = seen.length;
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, {
      findingIds: [],
      instruction: "把阻碍者动机改成误以为争房产，并写清开门前的可见犹豫",
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const prepared = await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-1",
      requestHash: hashAutoUserRevise(run.id, {
        findingIds: planned.brief.findingIds,
        instruction: planned.brief.instruction,
        confirmUncertainCallIds: [],
      }),
      confirmedCallIds: [],
      maxActiveRuns: 5,
      providerReady: true,
      findingIds: planned.brief.findingIds,
      instruction: planned.brief.instruction,
      stageKeys: [`revise:1:episode:1`, "review:2"],
      round: 1,
      briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString());
    expect(prepared.kind).toBe("ok");
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.revisionRoundsUsed).toBe(1);
    expect(seen.slice(before).map((item) => item.stage)).toEqual(["revise:1:episode:1", "review:2"]);
    const revisePrompt = seen.find((item) => item.stage === "revise:1:episode:1")!;
    expect(revisePrompt.user).toContain("ads.auto-creation.user-revise.v1");
    expect(revisePrompt.user).not.toContain("ads.auto-creation.patch.v1");
    expect(revisePrompt.user).not.toContain("故事正文（已冻结）");
    expect(revisePrompt.user).toContain("当前故事正文（可按意见修改动机与相应描写）");
    const outline = result.stages.find((stage) => stage.stageKey === "outline")!.output as AutoOutline;
    expect(outline.episodes[0]!.obstacle).toContain("争房产");
    const bible = result.stages.find((stage) => stage.stageKey === "bible")!.output as { story: { obstacles: string[] } };
    expect(bible.story.obstacles[0]).toContain("争房产");
    expect(result.storyUpdateConflict).toBe(false);
  });

  it("user revise does not overwrite a human-edited story and flags conflict while keeping the package", async () => {
    const { store, run, engine, view } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const project = store.projects.get(P1)!;
    const current = project.stories.find((story) => story.id === project.currentStoryId)!;
    current.text = "人工改过的故事正文";
    current.createdBy = "human-editor";
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "只改动机" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-conflict",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "只改动机", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "只改动机",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const result = await view();
    expect(result.state).toBe("completed");
    expect(result.errorCode).toBe("story_update_conflict");
    expect(result.storyUpdateConflict).toBe(true);
    expect(result.packageStatus).toBe("ready");
    expect(project.stories.find((story) => story.id === project.currentStoryId)!.text).toBe("人工改过的故事正文");
  });

  it("frozen v20 automatic fail-then-revise still uses the frozen story path", async () => {
    const { engine, seen, view, run } = await setup({ plan: { review: { highIssueRounds: [1] } },
      versions: { promptVersion: AUTO_CREATION_PROMPT_V20, checksVersion: "ads.auto-creation.checks.v22" } });
    await engine.drive(run.id);
    const revise = seen.find((item) => item.stage === "revise:1:episode:1")!;
    expect(revise.user).toContain("故事正文（已冻结）");
    expect(revise.user).not.toContain("ads.auto-creation.user-revise.v1");
    expect((await view()).quality).toBe("passed");
  });

  it("UNKNOWN on a user-revise stage stops without auto-resend", async () => {
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "改动机" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-unknown",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "改动机", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "改动机",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString())).kind).toBe("ok");
    const before = seen.length;
    const hanging = new AutoCreationEngine({
      workspaceId: WS, store, providers: providers(), maxCallsPerDay: 100, clock: () => new Date(START),
      transport: autoFixtureTransport({
        seen,
        override: (stage) => stage === "revise:1:episode:1" ? "hang" : undefined,
      }),
      leaseMs: 50,
      timeoutMs: 30,
    });
    await hanging.drive(run.id);
    const stopped = await view();
    expect(stopped.state).toBe("needs_attention");
    expect(seen.slice(before).filter((item) => item.stage === "revise:1:episode:1")).toHaveLength(1);
    expect(seen.some((item) => item.stage === "review:2")).toBe(false);
  });

  it("keeps the user-revise brief on unknown/reject and resumes on the multi-artifact path", async () => {
    const { store, run, engine, seen, view } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "改动机并同步大纲" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const briefDepends = encodeUserReviseDepends(planned.brief);
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-keep-brief",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "改动机并同步大纲", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "改动机并同步大纲",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends,
    }, new Date(START).toISOString())).kind).toBe("ok");
    const hanging = new AutoCreationEngine({
      workspaceId: WS, store, providers: providers(), maxCallsPerDay: 100, clock: () => new Date(START),
      transport: autoFixtureTransport({
        seen,
        override: (stage) => stage === "revise:1:episode:1" ? "hang" : undefined,
      }),
      leaseMs: 50,
      timeoutMs: 30,
    });
    await hanging.drive(run.id);
    const stoppedBundle = (await store.getRunById(WS, run.id))!;
    const unknown = stoppedBundle.stages.find((stage) => stage.stageKey === "revise:1:episode:1")!;
    expect(unknown.state).toBe("unknown");
    expect(unknown.dependsOn).toEqual(briefDepends);
    const uncertain = autoUncertainCallIds(stoppedBundle.stages, stoppedBundle.calls);
    expect(uncertain.length).toBeGreaterThan(0);
    const before = seen.length;
    expect((await store.prepareResume(WS, P1, run.id, {
      resumeKey: "user-revise-keep-brief-resume", requestHash: hashAutoResume(run.id, uncertain),
      confirmedCallIds: uncertain, maxActiveRuns: 5, providerReady: true, blocked: false,
    }, new Date(START).toISOString())).kind).toBe("ok");
    const pending = (await store.getRunById(WS, run.id))!.stages.find((stage) => stage.stageKey === "revise:1:episode:1")!;
    expect(pending.state).toBe("pending");
    expect(pending.dependsOn).toEqual(briefDepends);
    await engine.drive(run.id);
    expect(await view()).toMatchObject({ state: "completed", revisionRoundsUsed: 1 });
    const resumed = seen.slice(before).find((item) => item.stage === "revise:1:episode:1")!;
    expect(resumed.user).toContain("ads.auto-creation.user-revise.v1");
    expect(resumed.user).not.toContain("故事正文（已冻结）");
  });

  it("persists bible and outline with the revise stage; a failed companion write cannot complete with stale companions", async () => {
    const { store, run, engine } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "改动机" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-atomic",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "改动机", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "改动机",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const after = (await store.getRunById(WS, run.id))!;
    const bible = after.stages.find((stage) => stage.stageKey === "bible")!.output as { story: { obstacles: string[] } };
    const outline = after.stages.find((stage) => stage.stageKey === "outline")!.output as AutoOutline;
    expect(bible.story.obstacles[0]).toContain("争房产");
    expect(outline.episodes[0]!.obstacle).toContain("争房产");

    // Re-open a submitted revise call: a missing companion must refuse without completing the revise stage.
    const prior = after.calls.find((item) => item.stageKey === "revise:1:episode:1" && item.state === "completed")!;
    const reopen = { ...prior, id: "crash-call", state: "submitted" as const, finishedAt: null, errorCode: null };
    store.calls.push(reopen);
    const reviseStage = store.stages.find((stage) => stage.runId === after.run.id && stage.stageKey === "revise:1:episode:1")!;
    const bibleBefore = structuredClone(store.stages.find((stage) => stage.stageKey === "bible")!.output);
    const outlineStage = store.stages.find((stage) => stage.runId === after.run.id && stage.stageKey === "outline")!;
    Object.assign(reviseStage, { state: "submitted", output: null, outputHash: null });
    Object.assign(outlineStage, { state: "pending" });
    Object.assign(after.run, { state: "running", executorId: prior.executorId, leaseUntil: new Date(START + 60_000).toISOString() });
    expect(await store.finishCall(WS, reopen.id, prior.executorId!, {
      state: "completed", errorCode: null, output: fixtureAutoEpisode(1), outputHash: "h".repeat(64),
      dependsOn: {}, providerRequestId: null, responseModel: null,
      usage: { status: "present", inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      companionStages: [
        { stageKey: "bible", output: bibleBefore as never, outputHash: "b".repeat(64) },
        { stageKey: "outline", output: outline, outputHash: "o".repeat(64) },
      ],
    }, new Date(START).toISOString())).toBe(false);
    expect(reviseStage.state).toBe("submitted");
    expect(reviseStage.output).toBeNull();
    expect(store.stages.find((stage) => stage.stageKey === "bible")!.output).toEqual(bibleBefore);
  });

  it("after story_update_conflict placeScripts requires an explicit inconsistency ack", async () => {
    const { store, run, engine, view } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const project = store.projects.get(P1)!;
    const current = project.stories.find((story) => story.id === project.currentStoryId)!;
    current.text = "人工改过的故事正文";
    current.createdBy = "human-editor";
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "只改动机" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-place-gate",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "只改动机", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "只改动机",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString())).kind).toBe("ok");
    await engine.drive(run.id);
    const result = await view();
    expect(result).toMatchObject({
      state: "completed", errorCode: "story_update_conflict", storySave: "conflict", packageStatus: "ready",
    });
    const scripts = autoScriptsOf((await store.getRunById(WS, run.id))!);
    expect((await store.placeScripts(WS, P1, run.id, scripts, { acceptStoryChanged: false }, "server-owner", new Date().toISOString())).kind)
      .toBe("story_changed");
    store.approveCurrentStory(P1);
    expect((await store.placeScripts(WS, P1, run.id, scripts, { acceptStoryChanged: true }, "server-owner", new Date().toISOString())).kind)
      .toBe("ok");
  });

  it("user-revise validation runs semantic checkOutline against the post-sync bible", async () => {
    const { store, run, engine } = await setup({ revisionRounds: 2 });
    await engine.drive(run.id);
    const bundle = (await store.getRunById(WS, run.id))!;
    const planned = planAutoUserRevise(bundle, { findingIds: [], instruction: "改动机" });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect((await store.prepareUserRevise(WS, P1, run.id, {
      resumeKey: "user-revise-outline-check",
      requestHash: hashAutoUserRevise(run.id, { findingIds: [], instruction: "改动机", confirmUncertainCallIds: [] }),
      confirmedCallIds: [], maxActiveRuns: 5, providerReady: true, findingIds: [], instruction: "改动机",
      stageKeys: ["revise:1:episode:1", "review:2"], round: 1, briefDepends: encodeUserReviseDepends(planned.brief),
    }, new Date(START).toISOString())).kind).toBe("ok");
    const pending = (await store.getRunById(WS, run.id))!;
    const context = {
      ...autoContextFromStages(pending.stages.filter((stage) => stage.state === "completed")),
      userRevise: planned.brief,
    };
    const episode = fixtureAutoEpisode(1);
    const outline = {
      ...fixtureAutoOutline(1),
      storyProse: ["开场".repeat(50), "中段".repeat(50), "收束".repeat(50)],
      episodes: fixtureAutoOutline(1).episodes.map((item) => ({ ...item, characterIds: ["C4"], locationIds: ["L1"] })),
    };
    const answer = {
      ...episode,
      changes: [{ issueId: "U1", change: "按说明修改。" }],
      outline,
      bibleSync: null,
    };
    expect(validateAutoStageOutput("revise:1:episode:1", JSON.stringify(answer), pending.run.input, context))
      .toMatchObject({ ok: false, code: "dangling_reference", detail: "episode:1" });
  });
});
