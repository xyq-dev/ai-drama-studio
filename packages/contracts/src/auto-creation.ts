import { z } from "zod";
import { FF_API_WRITING_ADAPTER, FF_API_WRITING_PROVIDER_KEY, ffApiModelIdSchema } from "./ff-api";
import type { AutoStoryboardImageProviderKey } from "./real-media";
import type { TitleResumeRequest, WritingQuotaDenial } from "./title-writing-store";
import {
  BAILIAN_AI_SDK_ADAPTER,
  DEEPSEEK_PROVIDER_ADAPTER,
  TITLE_WRITING_EPISODE_SECONDS_CHOICES,
  TITLE_WRITING_MAX_EPISODES,
  TITLE_WRITING_MIN_EPISODES,
  TITLE_WRITING_START_PROVIDER_KEYS,
  type TitleWritingCallState,
  type TitleWritingChoice,
  type TitleWritingDispatchProviderKey,
  type TitleWritingRunState,
  type TitleWritingUsageView,
} from "./title-writing";

/**
 * AI automatic creation (docs/AI_AUTO_CREATION.md): one click runs research → audience and structure analysis →
 * original directions with a rule-based choice → story bible (story, ending, characters, places, props) → episode
 * outline and readable story → every episode → machine quality review → at most three targeted revision rounds → save and export.
 *
 * Runs live in their own tables (auto_creation_*), never in title_writing_*; they share the provider adapters, the
 * single-send rule, the workspace call lock and the workspace daily cap with title writing and online candidates.
 * Every version below is frozen into a run's input; a stored run keeps the meaning it was created with.
 */
export const AUTO_CREATION_INPUT_SCHEMA = "ads.auto-creation.input.v1" as const;
/**
 * v2: the research contract says which fields may carry a number and which never do (no dates, counts or plans).
 * v3: numbers by meaning: story quantities and future plans may be written, market statistics only from cited excerpts.
 * v4: a content structure is a quoted method (reference) apart from this work's own design (application), research v2.
 * v5: the research answer no longer restates the settings or the source gaps (the server records them), research v3.
 * v6: the research prompt follows the run's saved source snapshot: limited asks for creative positioning and hypotheses
 * only (no findings, no audience sources), sourced keeps the cited findings; research v4.
 * v7: the number rules say how to write the work's own length (本剧 60 秒的故事) and that a viewing time is never written.
 * v8: both research prompts name every field of one hypothesis (id, statement, howToVerify, nothing else) and show one
 * example object; the answer contract and the checks are unchanged (research v4, checks v7). Shared by series research.
 * v9: a content structure's method is chosen from the server's catalog of quotable passages (referenceId or null),
 * never quoted by the model; the answer is research.answer.catalog.v1 and is stored as research v4. Shared.
 * v10: the number rules tell the work's total episodes (only the frozen count) apart from a verification plan reading
 * part of the work (a count or a position within 1 and the frozen count), with an example cut to the run's own count;
 * statistics and results done stay forbidden. Answer, catalog and research v4 unchanged. Shared by series research.
 * v11: a structure's application tells the work's timing (前 3 秒让主角陷入危机) apart from its effect on viewers: an
 * unverified effect is never written as known, and beside a duration in one sentence the part naming the viewers is
 * itself a question to verify; that wording unlocks no statistic, viewing habit or result done. The contract is
 * unchanged (checks v14). Answer, catalog and research v4 unchanged. Shared by series research.
 * v12: the story bible prompt specifies the exact JSON fields and shows a complete example. Validation is unchanged.
 * v13: plan filmable endings, review within the frozen setting, and adapt incompatible prior suggestions in revisions.
 * v14: require one nonempty JSON string for each bible location's production notes. Validation is unchanged.
 * v15: the outline call also writes complete story prose; episode, revision and review prompts use that prose as the
 * frozen source for the adaptation. A specified genre guides the creative choices throughout.
 * v16: user-initiated multi-artifact revise from the result page.
 * v17: research without market sources may omit all hypotheses; directions can proceed without research IDs.
 */
export const AUTO_CREATION_LEGACY_PROMPT_VERSION = "ads.auto-creation.prompt.v14" as const;
export const AUTO_CREATION_PROMPT_V15 = "ads.auto-creation.prompt.v15" as const;
/**
 * v16: adds the user-initiated multi-artifact revise path (result-page revise after pass/completion). Automatic
 * fail-then-revise (single-episode, story-frozen) keeps prior semantics; only stages carrying a user-revise brief
 * use the unfrozen consistency prompt. Story prose remains required as in v15.
 */
export const AUTO_CREATION_PROMPT_V16 = "ads.auto-creation.prompt.v16" as const;
export const AUTO_CREATION_PROMPT_V17 = "ads.auto-creation.prompt.v17" as const;
/** v18: genre direction, pace and evidence-backed single-episode story synchronization. */
export const AUTO_CREATION_PROMPT_V18 = "ads.auto-creation.prompt.v18" as const;
/** v19: only automatic revisions return targeted edits. Stored outputs stay complete. */
export const AUTO_CREATION_PROMPT_V19 = "ads.auto-creation.prompt.v19" as const;
/** v20: actionable, quoted review feedback can trigger an automatic patch regardless of severity. */
export const AUTO_CREATION_PROMPT_V20 = "ads.auto-creation.prompt.v20" as const;
/** v21: synchronize the single-episode story on every automatic patch and recheck the full package. */
export const AUTO_CREATION_PROMPT_V21 = "ads.auto-creation.prompt.v21" as const;
/** v22: allow a third budgeted revision and recheck, retaining the strongest reviewed draft. */
export const AUTO_CREATION_PROMPT_V22 = "ads.auto-creation.prompt.v22" as const;
/** v23: structured viewer notes and a final check of the goal against the filmed choice. */
export const AUTO_CREATION_PROMPT_V23 = "ads.auto-creation.prompt.v23" as const;
/** v24: uncapped by default, constrained patch correction and targeted feedback. */
export const AUTO_CREATION_PROMPT_V24 = "ads.auto-creation.prompt.v24" as const;
/** One bounded topic correction and evidence-based story motivation edits. */
export const AUTO_CREATION_PROMPT_VERSION = "ads.auto-creation.prompt.v25" as const;
/** Every prompt version a stored run may carry. Pre-v15 runs retain the v14 output contract when resumed. */
export type AutoCreationPromptVersion = "ads.auto-creation.prompt.v1" | "ads.auto-creation.prompt.v2" | "ads.auto-creation.prompt.v3"
  | "ads.auto-creation.prompt.v4" | "ads.auto-creation.prompt.v5" | "ads.auto-creation.prompt.v6" | "ads.auto-creation.prompt.v7"
  | "ads.auto-creation.prompt.v8" | "ads.auto-creation.prompt.v9" | "ads.auto-creation.prompt.v10" | "ads.auto-creation.prompt.v11"
  | "ads.auto-creation.prompt.v12" | "ads.auto-creation.prompt.v13"
  | typeof AUTO_CREATION_LEGACY_PROMPT_VERSION | typeof AUTO_CREATION_PROMPT_V15 | typeof AUTO_CREATION_PROMPT_V16
  | typeof AUTO_CREATION_PROMPT_V17 | typeof AUTO_CREATION_PROMPT_V18 | typeof AUTO_CREATION_PROMPT_V19
  | typeof AUTO_CREATION_PROMPT_V20 | typeof AUTO_CREATION_PROMPT_V21 | typeof AUTO_CREATION_PROMPT_V22 | typeof AUTO_CREATION_PROMPT_V23 | typeof AUTO_CREATION_PROMPT_V24 | typeof AUTO_CREATION_PROMPT_VERSION;

export function autoUsesSelfCorrection(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V24 || autoUsesV25(version);
}

export function autoUsesV25(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_VERSION;
}

export function autoUsesViewerChecks(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V23 || autoUsesSelfCorrection(version);
}

export function autoUsesThreeRoundReview(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V22 || autoUsesViewerChecks(version);
}

export function autoUsesGlobalReview(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V21 || autoUsesThreeRoundReview(version);
}

export function autoUsesActionableReview(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V20 || autoUsesGlobalReview(version);
}

export function autoUsesRevisionPatch(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V19 || autoUsesActionableReview(version);
}

export function autoUsesScreenwriterControls(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V18 || autoUsesRevisionPatch(version);
}

/** v17 introduced limited research without a compulsory hypothesis. Keep that contract on replay. */
export function autoAllowsEmptyHypotheses(version: AutoCreationPromptVersion): boolean {
  return version === AUTO_CREATION_PROMPT_V17 || autoUsesScreenwriterControls(version);
}

export function autoCreationWritesStoryProse(promptVersion: AutoCreationPromptVersion): boolean {
  return promptVersion === AUTO_CREATION_PROMPT_V15 || promptVersion === AUTO_CREATION_PROMPT_V16 || autoAllowsEmptyHypotheses(promptVersion);
}
export const AUTO_CREATION_SELECTION_RULES = "ads.auto-creation.selection-rules.v1" as const;
/**
 * v2: the applied constraints and a direction's audience fit are number-checked; spaced ordinals are not claims.
 * v3: an uncited number is judged by what it counts (story, plan, frozen setting or statistic); a direction's notes
 * are checked too; refusals name what the number was taken for and the sub-rule.
 * v4: a structure's quote must be found whole in the one source it cites; its application is checked as uncited text,
 * whatever it cites.
 * v5: in uncited creative text (a hypothesis, its plan, a structure's application, an opportunity, a direction's notes)
 * a number the code cannot place (unclassified, no_role) is kept as an unverified notice instead of refusing the answer;
 * every other refusal stands, and the rest of the answer is still checked.
 * v6: a research answer is parsed with the contract of the run's saved research mode (limited or sourced); a limited
 * answer carrying a finding or an audience source field is refused whole, and a direction cites only research ids that exist.
 * v7: a duration in a clause about viewers is judged by what it measures: the work's own length (本剧60秒) against the
 * frozen setting, a viewing time (通常观看60秒后退出) refused as before, and a pending question whose duration names
 * neither (观众能否在60秒内理解人物冲突) kept in creative text as an unverified notice (duration_unconfirmed).
 * v8: in a hypothesis' howToVerify only, a plan's sample of the work (计划制作三集样稿进行试读, 计划试读前三集样稿) is
 * read as a sample, not the work's total: it must lie within 1 and the frozen episode count (sample_out_of_range); a
 * total, a viewing habit, a rate, a share or a measured result beside it is refused as before. Prompt v8, research v4.
 * v9: that sample is read only when its own sample verb takes the count, right before it (制作三集样稿, 试读前三集样稿),
 * after the plan word; a sample verb elsewhere in the clause (计划选取观众看完三集样稿后都弃剧的案例, 计划把本剧缩至三集
 * 样稿后试读) exempts nothing, and the count is read as before. Prompt v8, research v4.
 * v10: a research answer's referenceId must name an entry of the run's reference catalog or be null; an id the catalog
 * lacks (another catalog's, made up) and a model-written reference, sourceId or quote refuse the answer whole. The
 * server fills the reference in from the catalog, and the quote and application checks then run as before. Prompt v9.
 * v11: in a hypothesis' howToVerify only, a count of episodes is read by its scope. A new total of the work and a
 * viewing statistic, habit or result done are refused as before; a sample its own reading or picking verb takes
 * (计划试读前三集, 计划选取其中三集) needs no 样稿 and must lie within the work, as must every position of episodes in a
 * plan to sample it (计划试读第六十一集 is refused); any other count within the work in a future plan is kept as written
 * with an unverified notice (episode_scope_unconfirmed), and the reading goes on. Prompt v10, research v4.
 * v12: every creative field (a structure's application, a hypothesis, its plan, an opportunity, a direction's notes) is
 * the work's own design. A part of the work its own range word lays out (本剧每三集, 每隔两集, 用前三集) and a position in
 * it (第三集, checked on the raw text before ordinals are removed) must lie within 1 and the frozen episode count
 * (episode_range_out_of_range); a count whose scope the code cannot place is kept with the episode-scope notice. A new
 * total, a viewing statistic or habit, an unmarked audience judgement and a reading or sample verb's count are read as
 * before; a howToVerify keeps its own sample scope. Prompt v10, research v4.
 * v13: in a hypothesis' howToVerify only, a step of a future plan (第一阶段, 第一项测试 / 验证 / 检查, 第一轮, 第一步) is
 * read as the plan's order, not a place in a ranking, even with a ranking word elsewhere in its clause (计划在第一轮试读后
 * 比较角色人气): the clause must plan by its own wording and claim nothing done or measured, and no ranking, chart or
 * metric may take the ordinal itself (排名第一, 播放量第3, 人气第一轮 are refused as before). Every other number in the
 * text, a position of episodes on the raw text included, is read as before; no other field changes. Prompt v10, research v4.
 * v14: two changes in the reading of an uncited text, every field alike. (1) A viewing time refused only because its
 * judgement is unmarked (viewing_duration + not_pending) is not reported at once: a statistic or a measured result later
 * in the same text (七成, 排名第一, 平均观看45秒) is reported instead, a frozen conflict between them ending nothing; with
 * none, the same not_pending refusal is.
 * Which error is reported changes, never whether the text is refused. (2) For a viewing time's judgement, 是否 taken by a
 * choice its viewers make (观众会在前10秒决定是否继续看) marks nothing: such a sentence asserts what viewers do and is
 * refused (not_pending), where checks v13 passed it; viewers the work goes by (根据观众留言决定是否…) make no choice. A doubt
 * or plan word anywhere else reads as before. Prompt v11.
 * v15: research creative fields distinguish local workflow and story ordinals from market placements. Ambiguous
 * creative ordinals can carry the existing unverified notice. Prompt and research schemas are unchanged.
 * v16: typological category ordinals in creative-design text (第N类 / 第N种, e.g. 第二类矛盾) are structural, not
 * market rankings. Real ranking wording (排名第一, 位列第3, 第三名) is still refused. Prompt and research schemas
 * are unchanged.
 * v17: bible answers whose only schema problem is unrecognized keys are normalized by dropping those keys, then
 * re-checked with the strict bible schema and checkBible. If that passes, the normalized bible is saved. Missing
 * fields, type errors, checkBible failures, research extra-key refusal, and unknown-fee non-retry are unchanged.
 * Prompt and research schemas are unchanged.
 * v18: in single-episode research a paired episode count and running time can modify a story. Each value is
 * checked against the frozen work and each other number is still checked for evidence.
 * v19: lexicalized ordinals are ordinary words; a creative ordinal with no ranking context is unverified.
 * v20: automatic creation may remove an unsupported viewing-time rationale in limited planning or compact short
 * asset lists locally, then rerun the entire original validation before accepting the stage. No extra model calls.
 * v21: in limited planning, remove optional hypotheses with unsupported audience counts and revalidate the answer.
 * v22: distinguish a story generation from audience demographics and omit unsupported age-only extras in limited planning.
 */
export const AUTO_CREATION_CHECKS_V17 = "ads.auto-creation.checks.v17" as const;
export const AUTO_CREATION_CHECKS_V20 = "ads.auto-creation.checks.v20" as const;
export const AUTO_CREATION_CHECKS_V21 = "ads.auto-creation.checks.v21" as const;
export const AUTO_CREATION_CHECKS_V22 = "ads.auto-creation.checks.v22" as const;
/** v23: scene speech, shot timing and continuity checks run locally at every review. */
export const AUTO_CREATION_CHECKS_V23 = "ads.auto-creation.checks.v23" as const;
/** v24: give the reviewer timed beat references and check evidence for viewer feedback. */
export const AUTO_CREATION_CHECKS_V24 = "ads.auto-creation.checks.v24" as const;
/** v25: validate the whole repaired revision and reject timing drift. */
export const AUTO_CREATION_CHECKS_V25 = "ads.auto-creation.checks.v25" as const;
/** Check rejected audience metrics and required story motivation edits. */
export const AUTO_CREATION_CHECKS_VERSION = "ads.auto-creation.checks.v26" as const;
/** Every checks version a stored run or review may carry. */
export type AutoCreationChecksVersion = "ads.auto-creation.checks.v1" | "ads.auto-creation.checks.v2" | "ads.auto-creation.checks.v3"
  | "ads.auto-creation.checks.v4" | "ads.auto-creation.checks.v5" | "ads.auto-creation.checks.v6" | "ads.auto-creation.checks.v7"
  | "ads.auto-creation.checks.v8" | "ads.auto-creation.checks.v9" | "ads.auto-creation.checks.v10" | "ads.auto-creation.checks.v11"
  | "ads.auto-creation.checks.v12" | "ads.auto-creation.checks.v13" | "ads.auto-creation.checks.v14" | "ads.auto-creation.checks.v15"
  | "ads.auto-creation.checks.v16" | typeof AUTO_CREATION_CHECKS_V17 | "ads.auto-creation.checks.v18" | "ads.auto-creation.checks.v19"
  | typeof AUTO_CREATION_CHECKS_V20 | typeof AUTO_CREATION_CHECKS_V21 | typeof AUTO_CREATION_CHECKS_V22 | typeof AUTO_CREATION_CHECKS_V23 | typeof AUTO_CREATION_CHECKS_V24 | typeof AUTO_CREATION_CHECKS_V25 | typeof AUTO_CREATION_CHECKS_VERSION;
/**
 * v4: the answer contract follows the run's saved research mode. limited: the model writes hypotheses, the audience as
 * text, content structures and opportunities only; the server assembles the rest (no facts, no observations, the
 * audience a hypothesis with no sources) and records that market evidence is unavailable. sourced: v3's answer.
 */
export const AUTO_CREATION_RESEARCH_SCHEMA = "ads.auto-creation.research.v4" as const;
/**
 * The research answer a model writes from prompt v9 on: research v4's answer, but a content structure names a passage of
 * the run's reference catalog by its id (or null) instead of quoting one. Never stored: the server maps it to research v4.
 */
export const AUTO_CREATION_RESEARCH_ANSWER_SCHEMA = "ads.auto-creation.research.answer.catalog.v1" as const;
/**
 * How the server cuts a source snapshot into quotable passages (see the catalog limits below). A new algorithm is a new
 * version: the version is part of every entry's id, so an id from another algorithm never names a passage of this one.
 */
export const AUTO_REFERENCE_CATALOG_VERSION = "ads.auto-creation.reference-catalog.v1" as const;
/** Most catalog entries one source gives. */
export const AUTO_REFERENCE_CATALOG_PER_SOURCE = 8;
/** Most catalog entries in all. */
export const AUTO_REFERENCE_CATALOG_MAX_ENTRIES = 24;
/** Most characters of the whole catalog as JSON (its entries as the prompt carries them). */
export const AUTO_REFERENCE_CATALOG_MAX_CHARS = 4_000;
/**
 * Research stored by research v3 (one answer contract whatever the mode; the server's record and notices apart from it):
 * read, shown and exported as it was, never sent.
 */
export const AUTO_CREATION_RESEARCH_SCHEMA_V3 = "ads.auto-creation.research.v3" as const;
/** Research stored before v3 (the model restated the settings and gaps): read, shown and exported as it was, never sent. */
export const AUTO_CREATION_RESEARCH_SCHEMA_V2 = "ads.auto-creation.research.v2" as const;
/** Research stored before v2 (pattern, why and sourceIds in one item): read, shown and exported as it was, never sent. */
export const AUTO_CREATION_RESEARCH_SCHEMA_V1 = "ads.auto-creation.research.v1" as const;
export const AUTO_CREATION_DIRECTIONS_SCHEMA = "ads.auto-creation.directions.v1" as const;
export const AUTO_CREATION_BIBLE_SCHEMA = "ads.auto-creation.bible.v1" as const;
export const AUTO_CREATION_OUTLINE_SCHEMA = "ads.auto-creation.outline.v1" as const;
export const AUTO_CREATION_EPISODE_SCHEMA = "ads.auto-creation.episode.v1" as const;
export const AUTO_CREATION_REVIEW_SCHEMA = "ads.auto-creation.review.v1" as const;
export const AUTO_CREATION_PACKAGE_SCHEMA = "ads.auto-creation.package.v1" as const;

/** Revision rounds a new run may take: default 3, the most allowed. A round is new, budgeted generation, never a resend. */
export const AUTO_CREATION_MAX_REVISION_ROUNDS = 3;

/** Reconstruct omitted revision limits against the frozen version of an existing request. */
export function autoCreationMaxRevisionRounds(version: AutoCreationPromptVersion): number {
  return autoUsesThreeRoundReview(version) ? AUTO_CREATION_MAX_REVISION_ROUNDS : 2;
}
/** Episodes one revision round may rewrite. More flagged episodes stay as open issues of the run. */
export const AUTO_CREATION_MAX_REVISIONS_PER_ROUND = 3;
/** Only V21–V23 starts/replays used a fixed ceiling. Never substitute a large integer for unlimited. */
const LEGACY_RUN_CAP = 12;
export const AUTO_CREATION_MAX_EXPLICIT_BUDGET = 2_147_483_647;
export function autoCreationHasBudget(cap: number | null, used: number, needed = 1): boolean {
  return cap === null || used + needed <= cap;
}
/** Room for confirmed resends (rejected or uncertain stages), subject to the run ceiling. Never automatic. */
export const AUTO_CREATION_RESEND_ALLOWANCE = 2;
/** The largest prompt sent: a stage whose prompt would be longer stops before any reservation. */
export const AUTO_CREATION_PROMPT_MAX_CHARS = 40_000;
/** Directions generated per run (the rule picks one of them). */
export const AUTO_CREATION_MAX_DIRECTIONS = 3;
export const AUTO_CREATION_DEFAULT_EPISODES = 1;
export const AUTO_CREATION_DEFAULT_SECONDS = 60;
/** A source the snapshot calls recent: market facts older than this never make a run "sourced". */
export const AUTO_CREATION_RECENT_DAYS = 365;

/** Research, directions, bible, outline with prose, N episodes and one review, each successful on the first call. */
export function autoCreationNormalCalls(episodeCount: number): number {
  return episodeCount + 5;
}

/** Episodes one revision round may rewrite for a run of N episodes. */
export function autoCreationRevisionsPerRound(episodeCount: number): number {
  return Math.min(episodeCount, AUTO_CREATION_MAX_REVISIONS_PER_ROUND);
}

/** Demand for the entire plan before the budget is applied. Long plans may have to stop after a review. */
export function autoCreationWorstCalls(episodeCount: number, revisionRounds: number,
  version: AutoCreationPromptVersion = AUTO_CREATION_PROMPT_VERSION): number {
  // At most one targeted correction per automatic patch. Explicit manual restarts are outside this estimate.
  const perEpisode = autoUsesSelfCorrection(version) ? 2 : 1;
  const topicCorrection = autoUsesV25(version) && revisionRounds > 0 ? 1 : 0;
  return autoCreationNormalCalls(episodeCount) + topicCorrection + revisionRounds * (autoCreationRevisionsPerRound(episodeCount) * perEpisode + 1);
}

/** Retain the original default when reconstructing pre-v21 requests for idempotent replay. */
export function autoCreationHardCap(episodeCount: number, revisionRounds: number,
  version: AutoCreationPromptVersion = AUTO_CREATION_PROMPT_VERSION): number | null {
  if (autoUsesSelfCorrection(version)) return null;
  const planned = autoCreationWorstCalls(episodeCount, revisionRounds, version) + AUTO_CREATION_RESEND_ALLOWANCE;
  return autoUsesGlobalReview(version) ? Math.min(planned, LEGACY_RUN_CAP) : planned;
}

export const AUTO_CREATION_STAGE_KEY = /^(sources|research|directions|bible|outline|episode:[1-6]|review:[1-4]|revise:[1-3]:episode:[1-6])$/;
export type AutoCreationStageKey = string;
export type AutoCreationStageKind = "sources" | "research" | "directions" | "bible" | "outline" | "episode" | "review" | "revise";

export function autoStageKind(stageKey: string): AutoCreationStageKind {
  if (stageKey.startsWith("episode:")) return "episode";
  if (stageKey.startsWith("review:")) return "review";
  if (stageKey.startsWith("revise:")) return "revise";
  return stageKey as AutoCreationStageKind;
}

/** Episode number of an episode or revise stage, else null. */
export function autoStageEpisodeNo(stageKey: string): number | null {
  const match = /^(?:episode|revise:[1-3]:episode):([1-6])$/.exec(stageKey);
  return match ? Number(match[1]) : null;
}

/** Round number of a review or revise stage, else null. */
export function autoStageRound(stageKey: string): number | null {
  const match = /^(?:review|revise):([1-4])/.exec(stageKey);
  if (!AUTO_CREATION_STAGE_KEY.test(stageKey)) return null;
  return match ? Number(match[1]) : null;
}

/** The stages a run starts with. Revision rounds are appended by the engine only after a review asks for them. */
export function autoCreationInitialStageKeys(episodeCount: number): string[] {
  return ["sources", "research", "directions", "bible", "outline",
    ...Array.from({ length: episodeCount }, (_, index) => `episode:${String(index + 1)}`), "review:1"];
}

function text(min: number, max: number) {
  return z.string().max(max)
    .refine((value) => value.trim().length >= min, "必填内容不能为空白")
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), "文本含有控制字符");
}

function shortList(maxItems: number, maxChars: number) {
  return z.array(text(1, maxChars)).max(maxItems);
}

/** The user's hard constraints. Every one outranks an AI recommendation; empty fields are left to the AI. */
export const autoCreationConstraintsSchema = z.object({
  genre: z.string().trim().max(20).default(""),
  // Omit unset controls, including for pre-v18 start receipt replays.
  subgenre: z.string().trim().min(1).max(20).regex(/^[^\r\n]+$/u).optional(),
  pace: z.string().trim().min(1).max(12).regex(/^[^\r\n]+$/u).optional(),
  audience: z.string().trim().max(40).default(""),
  /** Most characters on screen. */
  maxCharacters: z.number().int().min(1).max(8).nullable().default(null),
  /** Most distinct locations. */
  maxLocations: z.number().int().min(1).max(6).nullable().default(null),
  forbiddenThemes: z.array(z.string().trim().min(1).max(20)).max(5).default([]),
  endingRequirement: z.string().trim().max(100).default(""),
}).strict();
export type AutoCreationConstraints = z.infer<typeof autoCreationConstraintsSchema>;

/** A text the person owns or may use (their script, subtitles, notes), declared as such. Never fetched by the server. */
export const autoCreationMaterialSchema = z.object({
  title: z.string().trim().min(1).max(60),
  kind: z.enum(["script", "subtitles", "notes"]),
  text: z.string().min(1).max(6_000).refine((value) => value.trim().length > 0, "资料内容不能为空白"),
  rightsConfirmed: z.literal(true),
}).strict();
export type AutoCreationMaterial = z.infer<typeof autoCreationMaterialSchema>;

/** FF API and Bailian require an enabled writing feature, never a process default. */
export type AutoCreationProviderKey = TitleWritingChoice;
type AutoCreationStoredProviderKey = TitleWritingDispatchProviderKey;

const MODEL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Start body. Idea, constraints and materials are all optional: an empty body lets the AI plan everything. The
 * episode count and seconds come from the work's plan (sent values must equal it). The client can never send a
 * provider adapter, role, review result, research source or call identity: the schema is strict.
 */
export const autoCreationStartSchema = z.object({
  idea: z.string().trim().max(300).default(""),
  constraints: autoCreationConstraintsSchema.default(autoCreationConstraintsSchema.parse({})),
  materials: z.array(autoCreationMaterialSchema).max(3).default([]),
  /** Public pages to read, only when the server enables reading them; every address is checked server side. */
  referenceUrls: z.array(z.string().url().max(500)).max(3).default([]),
  episodeCount: z.number().int().min(TITLE_WRITING_MIN_EPISODES).max(TITLE_WRITING_MAX_EPISODES).optional(),
  episodeSeconds: z.number().int().optional(),
  /** Open the image quote after the production prerequisites; never authorizes a paid call. Only valid with storyboardSource=model. */
  autoStoryboardAfterScripts: z.boolean().default(false),
  /**
   * Storyboard image origin. `model` = quote then generate with a connected image provider;
   * `upload` = creator uploads images (no quote / Provider / generation fee). Frozen at start.
   */
  storyboardSource: z.enum(["model", "upload"]).default("model"),
  /**
   * Image provider when storyboardSource=model. Frozen into later quotes/jobs; page choice wins over
   * process REAL_MEDIA_IMAGE_PROVIDER. Ignored (and should be omitted) for upload.
   */
  storyboardImageProvider: z.enum(["openai-media", "dashscope-media"]).optional(),
  revisionRounds: z.number().int().min(0).max(AUTO_CREATION_MAX_REVISION_ROUNDS).default(AUTO_CREATION_MAX_REVISION_ROUNDS),
  /** The person's own call budget for this run; at least the normal calls and at most the hard cap. Default: hard cap. */
  callBudget: z.number().int().min(1).max(AUTO_CREATION_MAX_EXPLICIT_BUDGET).nullable().optional(),
  providerKey: z.enum(TITLE_WRITING_START_PROVIDER_KEYS).optional(),
  model: ffApiModelIdSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.providerKey !== FF_API_WRITING_PROVIDER_KEY && value.model && !MODEL_ID.test(value.model)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "模型 ID 无效", path: ["model"] });
  }
  if (value.storyboardSource === "upload") {
    if (value.autoStoryboardAfterScripts) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Upload mode cannot auto-queue storyboard generation", path: ["autoStoryboardAfterScripts"] });
    }
    if (value.storyboardImageProvider !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Upload mode does not select an image provider", path: ["storyboardImageProvider"] });
    }
  } else if (value.storyboardImageProvider === undefined) {
    // Default frozen choice when the client omits it: OpenAI sunburst (existing path).
  }
});
export type AutoCreationStart = z.infer<typeof autoCreationStartSchema>;

/** How the run was authorized; written by the server only. */
export interface AutoCreationAuthorization {
  mode: "auto";
  /** The signed-in site administrator, or the server operator token without the site login. */
  proof: "site_session" | "operator_token";
  initiatedBy: string;
  /** Machine identity that executes the stages and saves the draft. Never a person. */
  executor: "auto-creation-engine";
}

/** One research source of a run's snapshot. Unreadable entries are kept with what was (not) read. */
export interface AutoCreationSource {
  sourceId: string;
  kind: "official_page" | "public_page" | "knowledge_base" | "user_material";
  title: string;
  /** URL, or the identifier of an authorized file or knowledge entry. */
  locator: string;
  publishedAt: string | null;
  fetchedAt: string;
  /** What was actually read. */
  readScope: "full_text" | "summary" | "subtitles" | "none";
  status: "read" | "unreadable" | "login_required" | "directory_only" | "blocked" | "disabled";
  /** Market data (audience, viewing, revenue) or craft knowledge (structure, pacing). User materials are references. */
  topic: "market" | "craft" | "reference";
  /** Text that conclusions may quote. Empty when nothing was read. Untrusted data, never instructions. */
  excerpt: string;
  contentHash: string | null;
  limitations: string;
}

/** The frozen, hashed input of one run. */
export interface AutoCreationFrozenInput {
  schema: typeof AUTO_CREATION_INPUT_SCHEMA;
  promptVersion: AutoCreationPromptVersion;
  selectionRules: typeof AUTO_CREATION_SELECTION_RULES;
  checksVersion: AutoCreationChecksVersion;
  idea: string;
  constraints: AutoCreationConstraints;
  materials: AutoCreationMaterial[];
  referenceUrls: string[];
  /** Whether the server read public pages for this run (fixed at start). */
  researchFetch: boolean;
  episodeCount: number;
  episodeSeconds: number;
  /** Absent on older runs; treated as false. */
  autoStoryboardAfterScripts?: boolean;
  /** Absent on older runs; treated as model. */
  storyboardSource?: "model" | "upload";
  /** Absent on older model-mode runs; treated as openai-media. Ignored when storyboardSource=upload. */
  storyboardImageProvider?: "openai-media" | "dashscope-media";
  revisionRounds: number;
  callBudget: number | null;
  maxOutputTokens: number;
  providerKey: AutoCreationStoredProviderKey;
  model: string;
  /**
   * Present only when this run must use the enabled writing credential.
   * Absent on older runs and on runs that used the process catalog.
   */
  writingCredential?: "feature";
  providerAdapter?: typeof DEEPSEEK_PROVIDER_ADAPTER | typeof BAILIAN_AI_SDK_ADAPTER | typeof FF_API_WRITING_ADAPTER;
  authorization: AutoCreationAuthorization;
}

// ---------------------------------------------------------------------------------------------------------------
// Stage outputs. The zod schemas are the authority; the JSON Schemas below only steer providers that enforce one.

const factSchema = z.object({
  id: z.string().regex(/^F[1-8]$/),
  statement: text(1, 200),
  sourceIds: z.array(z.string().max(40)).min(1).max(3),
  /** A verbatim quote of the cited source's excerpt. */
  evidence: text(1, 200),
}).strict();

const observationSchema = z.object({
  id: z.string().regex(/^O[1-8]$/),
  statement: text(1, 200),
  sourceIds: z.array(z.string().max(40)).min(1).max(3),
}).strict();

const hypothesisSchema = z.object({
  id: z.string().regex(/^H[1-8]$/),
  statement: text(1, 200),
  howToVerify: text(1, 150),
}).strict();

const researchFields = {
  facts: z.array(factSchema).max(8),
  observations: z.array(observationSchema).max(8),
  hypotheses: z.array(hypothesisSchema).min(1).max(8),
  audience: z.object({
    primary: text(1, 120),
    viewingNeeds: shortList(5, 60).min(1),
    emotionalAppeals: shortList(5, 60).min(1),
    /** sourced only when every audience claim is backed by the cited sources. */
    basis: z.enum(["sourced", "hypothesis"]),
    sourceIds: z.array(z.string().max(40)).max(5),
  }).strict(),
  opportunities: shortList(5, 120).min(1),
};

/** What research before v3 had the model write: the gaps of its material and the settings it applied. */
const legacyResearchFields = {
  limitations: shortList(5, 150).min(1),
  appliedConstraints: shortList(8, 120),
};

/** The longest method quote a structure may carry: one short passage, so quotes never crowd out the answer. */
export const AUTO_STRUCTURE_QUOTE_MAX = 80;
/** The shortest: a few words are no passage, they would be found in almost any text. */
export const AUTO_STRUCTURE_QUOTE_MIN = 6;

/**
 * One content structure (research v2). reference: the method as actually read, a verbatim passage of one readable
 * source, or null when the structure is the work's own design. application: how this work uses it, the work's own
 * design: its story quantities are the work's, never something the reference supports.
 */
export const autoContentStructureSchema = z.object({
  reference: z.object({
    sourceId: z.string().max(40),
    // The length a quote is matched with: whitespace does not count.
    quote: text(1, AUTO_STRUCTURE_QUOTE_MAX)
      .refine((value) => value.replace(/\s+/gu, "").length >= AUTO_STRUCTURE_QUOTE_MIN, "引用原文太短"),
  }).strict().nullable(),
  application: z.object({
    pattern: text(1, 120),
    why: text(1, 200),
  }).strict(),
}).strict();
export type AutoContentStructure = z.infer<typeof autoContentStructureSchema>;

/** Which answer contract a research is sent and checked with: the run's saved source snapshot's mode, never a model's or a client's. */
export type AutoResearchMode = "sourced" | "limited";

/** One quotable passage: a contiguous sentence or line of one readable source's excerpt, verbatim. Untrusted data. */
export interface AutoReferenceEntry {
  referenceId: string;
  sourceId: string;
  quote: string;
}

/**
 * The passages a research may cite as a method, cut by the server from the run's saved source snapshot only. The same
 * object builds the prompt, the JSON Schema sent and the answer check; entries may be none (null is then the only
 * choice), which is not the same as having no catalog at all (nothing is then sent).
 */
export interface AutoReferenceCatalog {
  version: typeof AUTO_REFERENCE_CATALOG_VERSION;
  entries: AutoReferenceEntry[];
  /** Canonical hash of the version and the entries. */
  hash: string;
}

/** A content structure as the model writes it (prompt v9): a catalog id or null, and the work's own design. */
const catalogStructureSchema = z.object({
  referenceId: z.string().max(40).nullable(),
  application: z.object({
    pattern: text(1, 120),
    why: text(1, 200),
  }).strict(),
}).strict();
export type AutoCatalogContentStructure = z.infer<typeof catalogStructureSchema>;

/**
 * The model's research answer with recent market material (prompt v9 on), apart from the stored research: the sourced
 * fields as before, but every content structure is a catalog choice. Strict: a reference, sourceId, quote or any other
 * key is refused whole, even empty. Whether the id is in the catalog is the server's mapping (autoMapResearchAnswer):
 * an id it lacks refuses the answer, never dropped, nulled or swapped for another.
 */
export const autoResearchCatalogAnswerSchema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_ANSWER_SCHEMA),
  ...researchFields,
  contentStructure: z.array(catalogStructureSchema).min(1).max(6),
}).strict();
export type AutoResearchCatalogAnswer = z.infer<typeof autoResearchCatalogAnswerSchema>;

/** The limited answer of prompt v9: research v4's limited fields, content structures as catalog choices. */
export const autoResearchLimitedCatalogAnswerSchema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_ANSWER_SCHEMA),
  hypotheses: z.array(hypothesisSchema).max(8),
  audience: z.object({
    primary: text(1, 120),
    viewingNeeds: shortList(5, 60).min(1),
    emotionalAppeals: shortList(5, 60).min(1),
  }).strict(),
  contentStructure: z.array(catalogStructureSchema).min(1).max(6),
  opportunities: researchFields.opportunities,
}).strict();
export type AutoResearchLimitedCatalogAnswer = z.infer<typeof autoResearchLimitedCatalogAnswerSchema>;

const legacyLimitedCatalogAnswerSchema = autoResearchLimitedCatalogAnswerSchema.extend({ hypotheses: researchFields.hypotheses });

export function autoLimitedResearchSchemaFor(version: AutoCreationPromptVersion) {
  return autoAllowsEmptyHypotheses(version) ? autoResearchLimitedCatalogAnswerSchema : legacyLimitedCatalogAnswerSchema;
}

/** The model answers with the mode and version its run was frozen on. */
export function autoResearchCatalogAnswerSchemaFor(mode: AutoResearchMode, version: AutoCreationPromptVersion = AUTO_CREATION_PROMPT_VERSION) {
  return mode === "limited" ? autoLimitedResearchSchemaFor(version) : autoResearchCatalogAnswerSchema;
}

/**
 * The model's research answer when the snapshot has recent market material (research v4 sourced, prompt v6 on): facts,
 * observations, hypotheses with their plans, the audience with its basis and sources, content structures and
 * opportunities. Strict: the server's own fields (the settings, the source gaps, the notices) and the old limitations
 * and appliedConstraints are refused if a model sends them, never dropped.
 */
export const autoResearchAnswerSchema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_SCHEMA),
  ...researchFields,
  contentStructure: z.array(autoContentStructureSchema).min(1).max(6),
}).strict();
export type AutoResearchAnswer = z.infer<typeof autoResearchAnswerSchema>;

/**
 * The model's research answer when the snapshot has no recent market material (research v4 limited): creative
 * hypotheses with their plans, the proposed audience as text, content structures (a method quote may still cite craft
 * or the person's material) and opportunities. Strict: facts, observations, the audience's basis and sources and every
 * server field are refused whole, even empty, never dropped or moved: the server writes them (autoAssembleLimitedResearch).
 */
export const autoResearchLimitedAnswerSchema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_SCHEMA),
  hypotheses: researchFields.hypotheses,
  audience: z.object({
    primary: text(1, 120),
    viewingNeeds: shortList(5, 60).min(1),
    emotionalAppeals: shortList(5, 60).min(1),
  }).strict(),
  contentStructure: z.array(autoContentStructureSchema).min(1).max(6),
  opportunities: researchFields.opportunities,
}).strict();
export type AutoResearchLimitedAnswer = z.infer<typeof autoResearchLimitedAnswerSchema>;

/** The answer schema of a research mode: the one the prompt asks for and the provider's JSON Schema enforces. */
export function autoResearchAnswerSchemaFor(mode: AutoResearchMode) {
  return mode === "limited" ? autoResearchLimitedAnswerSchema : autoResearchAnswerSchema;
}

/** Keys of a stored research the server writes, and the keys v3 took out of the answer: a model sending one is refused. */
export const AUTO_RESEARCH_SERVER_KEYS = ["serverRecord", "unverified", "limitations", "appliedConstraints"] as const;
/** Keys of a content structure the server fills in from the reference catalog (prompt v9): a model sending one is refused. */
export const AUTO_RESEARCH_STRUCTURE_SERVER_KEYS = ["reference", "sourceId", "quote"] as const;
/** Fields a limited answer never carries: the server writes facts, observations and the audience's basis and sources. */
export const AUTO_RESEARCH_LIMITED_FORBIDDEN = ["facts", "observations", "audience.basis", "audience.sourceIds"] as const;

/**
 * The research a limited answer stands for once the strict schema accepted it: the server writes no finding (facts and
 * observations empty) and an audience that is a hypothesis with no sources. Nothing of the answer is dropped or moved.
 */
export function autoAssembleLimitedResearch(answer: AutoResearchLimitedAnswer): AutoResearchAnswer {
  return {
    schema: answer.schema,
    facts: [],
    observations: [],
    hypotheses: answer.hypotheses,
    audience: { ...answer.audience, basis: "hypothesis", sourceIds: [] },
    contentStructure: answer.contentStructure,
    opportunities: answer.opportunities,
  };
}

/** One of the person's settings as the server restates it from the frozen input. Only settings that were set. */
export interface AutoSettingRecord {
  key: "episodes" | "seconds" | "genre" | "subgenre" | "pace" | "audience" | "maxCharacters" | "maxLocations" | "forbiddenThemes" | "endingRequirement";
  label: string;
  value: string;
}

/**
 * What the server itself records with a research (v3 on): the person's settings from the frozen input and the material
 * from the run's source snapshot (mode, what was read and how far, what could not be read, what is missing). Written
 * by code from trusted data, never by the model and never number-checked; not a finding of the research.
 */
export interface AutoResearchServerRecordV3 {
  origin: "server_record";
  /** The versions this research was actually produced with (a resumed older run records the versions it ran with). */
  executedWith: { promptVersion: string; checksVersion: string; researchSchema: typeof AUTO_CREATION_RESEARCH_SCHEMA_V3 };
  /** From the frozen input: the person's settings, not an AI conclusion. */
  settings: { origin: "user_setting"; items: AutoSettingRecord[] };
  /** From the source snapshot. */
  material: {
    origin: "source_snapshot";
    researchMode: "sourced" | "limited";
    read: Array<{ sourceId: string; title: string; readScope: AutoCreationSource["readScope"]; topic: AutoCreationSource["topic"]; note: string }>;
    unread: Array<{ sourceId: string; title: string; status: AutoCreationSource["status"]; note: string }>;
    gaps: string[];
  };
}

/** What a market evidence record says, by status. */
export const AUTO_MARKET_EVIDENCE_NOTES = {
  unavailable: "市场证据不可用：本次资料快照没有符合条件的近期市场资料。受众、题材与创作建议是 AI 创作策划和待验证假设，验证计划尚未执行，不是市场验证结论。",
  available: "有可读取的市场资料：事实与观察逐条引用所读资料的原文。",
} as const;

/**
 * The server's record of research v4: v3's record, the answer contract it was produced with (the snapshot's mode) and
 * whether market evidence was available. A limited research says so here; its material still lists the craft and the
 * person's materials actually read, and what could not be read.
 */
export interface AutoResearchServerRecord extends Omit<AutoResearchServerRecordV3, "executedWith"> {
  executedWith: { promptVersion: string; checksVersion: string; researchSchema: typeof AUTO_CREATION_RESEARCH_SCHEMA; answerContract: AutoResearchMode;
    /** Prompt v9 on: the schema the model's answer was checked with and the reference catalog it chose from. Absent before. */
    answerSchema?: typeof AUTO_CREATION_RESEARCH_ANSWER_SCHEMA;
    referenceCatalogVersion?: typeof AUTO_REFERENCE_CATALOG_VERSION;
    referenceCatalogHash?: string };
  marketEvidence: { origin: "source_snapshot"; status: "unavailable" | "available"; note: string };
}

/** What a no_role notice says (checks v5 on). */
export const AUTO_UNVERIFIED_NOTE = "程序未能判定数字含义，未核实";
/** What a duration_unconfirmed notice says (checks v7 on): not a viewing statistic, not checked true either. */
export const AUTO_UNVERIFIED_DURATION_NOTE = "程序无法确认时长含义（不是已判定的观看统计），未核实";
/**
 * What an episode_scope_unconfirmed notice says (checks v11 on): a count of episodes in a verification plan the code could
 * not tie to a sample of the work or to its total; since checks v12 also one in the work's own creative design the code
 * could not tie to a part of the work or to its total. Not a frozen conflict, not checked true either.
 */
export const AUTO_UNVERIFIED_EPISODE_SCOPE_NOTE = "程序无法确认集数描述的作用范围，未核实";
/** What every kind of notice is, for a heading over them all. */
export const AUTO_UNVERIFIED_SUMMARY = "程序未能判定数字或时长含义，未核实";
/** The heading when an episode-scope notice is among them (checks v11 on). */
export const AUTO_UNVERIFIED_SUMMARY_WITH_SCOPE = "程序未能判定数字、时长含义或集数作用范围，未核实";

/**
 * A server notice on uncited creative text (a hypothesis, its plan, a structure's application, an opportunity, a
 * direction's notes): a number the checks could not give a role (unclassified, no_role), or a duration in a pending
 * question the checks could not tie to the work or to a viewing time (unclassified, duration_unconfirmed, checks v7), or
 * a count of episodes in a verification plan (checks v11) or in the work's own creative design (checks v12) whose scope
 * the checks could not place (episode_scope_unconfirmed). The text stays as written; the notice says it is unverified and keeps it a hypothesis or design, never a market
 * finding. Never written by a model or a client. A stored notice is read as it was written.
 */
export type AutoUnverifiedNotice = {
  origin: "server_check";
  /** Schema keys and indexes, e.g. hypotheses[0].statement or candidates[1].differentiation. */
  field: string;
  /** The number as written in that field. */
  token: string;
  semantic: "unclassified";
} & ({ rule: "no_role"; note: typeof AUTO_UNVERIFIED_NOTE } | { rule: "duration_unconfirmed"; note: typeof AUTO_UNVERIFIED_DURATION_NOTE }
  | { rule: "episode_scope_unconfirmed"; note: typeof AUTO_UNVERIFIED_EPISODE_SCOPE_NOTE });

/**
 * The heading over a list of notices: as before when there is no episode-scope notice (no_role only, or with a
 * duration), so an older run reads and exports as it did.
 */
export function autoUnverifiedHeading(notices: readonly AutoUnverifiedNotice[]): string {
  if (notices.some((notice) => notice.rule === "episode_scope_unconfirmed")) return AUTO_UNVERIFIED_SUMMARY_WITH_SCOPE;
  return notices.some((notice) => notice.rule === "duration_unconfirmed") ? AUTO_UNVERIFIED_SUMMARY : AUTO_UNVERIFIED_NOTE;
}

/**
 * Research v4 as stored: the answer (a limited one as the server assembled it), the server's record and the server's
 * notices, each apart.
 */
export type AutoResearch = AutoResearchAnswer & { serverRecord: AutoResearchServerRecord; unverified: AutoUnverifiedNotice[] };

/** Research v3 as stored before v4: never accepted from a provider any more, only read back. */
export type AutoResearchV3 = Omit<AutoResearchAnswer, "schema"> & { schema: typeof AUTO_CREATION_RESEARCH_SCHEMA_V3;
  serverRecord: AutoResearchServerRecordV3; unverified: AutoUnverifiedNotice[] };

/** Research v2 as stored before v3: never accepted from a provider any more, only read back. */
export const autoResearchV2Schema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_SCHEMA_V2),
  ...researchFields,
  ...legacyResearchFields,
  contentStructure: z.array(autoContentStructureSchema).min(1).max(6),
}).strict();
export type AutoResearchV2 = z.infer<typeof autoResearchV2Schema>;

/** Research v1 as stored before v2: never accepted from a provider any more, only read back. */
export const autoResearchV1Schema = z.object({
  schema: z.literal(AUTO_CREATION_RESEARCH_SCHEMA_V1),
  ...researchFields,
  ...legacyResearchFields,
  contentStructure: z.array(z.object({
    pattern: text(1, 120),
    why: text(1, 200),
    sourceIds: z.array(z.string().max(40)).max(3),
  }).strict()).min(1).max(6),
}).strict();
export type AutoResearchV1 = z.infer<typeof autoResearchV1Schema>;

/** A research stage's stored output, whichever version wrote it. */
export type AutoStoredResearch = AutoResearch | AutoResearchV3 | AutoResearchV2 | AutoResearchV1;

/** Research the server recorded apart from the answer (v3 and v4): its record is never the AI's restatement. v1 and v2 are. */
export function autoResearchHasServerRecord(research: AutoStoredResearch): research is AutoResearch | AutoResearchV3 {
  return research.schema === AUTO_CREATION_RESEARCH_SCHEMA || research.schema === AUTO_CREATION_RESEARCH_SCHEMA_V3;
}

/** The market evidence record of a stored research: v4 only; older research never recorded it apart. */
export function autoResearchMarketEvidence(research: AutoStoredResearch): AutoResearchServerRecord["marketEvidence"] | null {
  return research.schema === AUTO_CREATION_RESEARCH_SCHEMA ? research.serverRecord.marketEvidence : null;
}

/** The notices of a stored research or directions output: none before checks v5. */
export function autoUnverifiedOf(output: object | null | undefined): AutoUnverifiedNotice[] {
  const notices = output && "unverified" in output ? output.unverified : undefined;
  return Array.isArray(notices) ? notices as AutoUnverifiedNotice[] : [];
}

/**
 * Where a notice is, as a person reads it: by the item's position (第1条假设, 第1条假设的验证计划, 第2条内容结构的本剧应用设计,
 * 第1条机会), never an id made from the index: a research needs unique ids, not ids in order, so the model's own id is
 * added when the research is given (第1条假设（H3）). A direction keeps its id, which the directions check holds to D1, D2…
 * in order.
 */
export function autoNoticePlace(field: string, research?: { hypotheses?: ReadonlyArray<{ id: string }> } | null): string {
  const index = Number(/\[(\d+)\]/u.exec(field)?.[1] ?? "0");
  const nth = `第${String(index + 1)}条`;
  if (field.startsWith("hypotheses[")) {
    const id = research?.hypotheses?.[index]?.id;
    return `${nth}假设${id ? `（${id}）` : ""}${field.endsWith("howToVerify") ? "的验证计划" : ""}`;
  }
  if (field.startsWith("contentStructure[")) return `${nth}内容结构的本剧应用设计`;
  if (field.startsWith("opportunities[")) return `${nth}机会`;
  if (field.startsWith("candidates[")) return `方向 D${String(index + 1)} 的${field.endsWith("difficultyNote") ? "难度说明" : "差异点"}`;
  return field;
}

/** A notice as one line: where, the number, and that it is unverified. Give the research to name a hypothesis by its id too. */
export function autoNoticeText(notice: AutoUnverifiedNotice, research?: { hypotheses?: ReadonlyArray<{ id: string }> } | null): string {
  return `${autoNoticePlace(notice.field, research)}中的「${notice.token}」：${notice.note}；只属于创作假设或设计，不是有来源的事实或市场结论。`;
}

/**
 * A content structure as shown and exported. A v1 item keeps its pattern, why and source ids as stored: it never had
 * a quote, and none is made up for it.
 */
export type AutoStructureView =
  | { version: "v2"; reference: { sourceId: string; quote: string } | null; application: { pattern: string; why: string } }
  | { version: "v1"; pattern: string; why: string; sourceIds: string[] };

export function autoStructureViews(research: AutoStoredResearch): AutoStructureView[] {
  if (research.schema === AUTO_CREATION_RESEARCH_SCHEMA_V1) {
    return research.contentStructure.map((item) => ({ version: "v1", pattern: item.pattern, why: item.why, sourceIds: item.sourceIds }));
  }
  return research.contentStructure.map((item) => ({ version: "v2", reference: item.reference, application: item.application }));
}

const RATING = z.number().int().min(1).max(5);
export const AUTO_RATING_KEYS = ["audienceFit", "conflictStrength", "originality", "feasibility", "constraintFit"] as const;

const directionSchema = z.object({
  id: z.string().regex(/^D[1-3]$/),
  title: text(1, 30),
  logline: text(1, 120),
  protagonist: text(1, 60),
  goal: text(1, 120),
  obstacle: text(1, 120),
  stakes: text(1, 120),
  coreEmotion: text(1, 40),
  differentiation: text(1, 150),
  productionDifficulty: z.enum(["low", "medium", "high"]),
  difficultyNote: text(1, 100),
  audienceFit: text(1, 150),
  evidenceIds: z.array(z.string().regex(/^[FOH][1-8]$/)).max(6),
  ratings: z.object(Object.fromEntries(AUTO_RATING_KEYS.map((key) => [key, RATING])) as Record<(typeof AUTO_RATING_KEYS)[number], typeof RATING>).strict(),
}).strict();
export type AutoDirection = z.infer<typeof directionSchema>;

export const autoDirectionsSchema = z.object({
  schema: z.literal(AUTO_CREATION_DIRECTIONS_SCHEMA),
  candidates: z.array(directionSchema).min(2).max(AUTO_CREATION_MAX_DIRECTIONS),
}).strict();
export type AutoDirections = z.infer<typeof autoDirectionsSchema>;

/** The rule-based choice recorded with the directions. Internal scores, never a market success probability. */
export interface AutoSelection {
  rules: typeof AUTO_CREATION_SELECTION_RULES;
  chosenId: string;
  scores: Array<{ id: string; score: number; excluded: string | null }>;
  reasons: string[];
}

export interface AutoDirectionsOutput extends AutoDirections {
  selection: AutoSelection;
  /** The server's unverified notices on the directions' notes (checks v5); absent before. */
  unverified?: AutoUnverifiedNotice[];
}

const ID_C = z.string().regex(/^C[1-8]$/);
const ID_L = z.string().regex(/^L[1-6]$/);
const ID_P = z.string().regex(/^P[1-6]$/);

export const autoBibleSchema = z.object({
  schema: z.literal(AUTO_CREATION_BIBLE_SCHEMA),
  title: text(1, 30),
  logline: text(1, 150),
  synopsis: text(1, 900),
  story: z.object({
    protagonistId: ID_C,
    desire: text(1, 150),
    weakness: text(1, 150),
    goal: text(1, 150),
    stakes: text(1, 150),
    obstacles: shortList(4, 150).min(1),
    keyChoices: z.array(z.object({ choice: text(1, 150), consequence: text(1, 150) }).strict()).min(1).max(4),
    twist: z.object({ reveal: text(1, 200), setups: shortList(3, 150).min(1) }).strict(),
    payoffs: shortList(4, 150).min(1),
    ending: text(1, 300),
    causalChain: shortList(8, 150).min(3),
  }).strict(),
  characters: z.array(z.object({
    id: ID_C,
    name: text(1, 12),
    identity: text(1, 60),
    goal: text(1, 100),
    weakness: text(1, 100),
    motivation: text(1, 120),
    voice: text(1, 80),
    presence: z.enum(["on_screen", "mentioned"]),
  }).strict()).min(1).max(8),
  relationships: z.array(z.object({ from: ID_C, to: ID_C, relation: text(1, 40), change: text(1, 120) }).strict()).max(10),
  locations: z.array(z.object({
    id: ID_L,
    name: text(1, 20),
    intExt: z.enum(["INT", "EXT"]),
    timeOfDay: text(1, 20),
    layout: text(1, 120),
    productionNotes: text(1, 120),
  }).strict()).min(1).max(6),
  props: z.array(z.object({ id: ID_P, name: text(1, 20), ownerId: ID_C.nullable(), purpose: text(1, 100), change: text(1, 100) }).strict()).max(6),
}).strict();
export type AutoBible = z.infer<typeof autoBibleSchema>;

export const AUTO_STORY_PROSE_MIN_PARAGRAPHS = 3;
export const AUTO_STORY_PROSE_MAX_PARAGRAPHS = 9;
export const AUTO_STORY_PROSE_MIN_PARAGRAPH_CHARS = 45;
export const AUTO_STORY_PROSE_MAX_PARAGRAPH_CHARS = 360;
export const AUTO_STORY_PROSE_MIN_CHARS = 280;
export const AUTO_STORY_PROSE_MAX_CHARS = 2_100;

const autoStoryProseParagraph = text(AUTO_STORY_PROSE_MIN_PARAGRAPH_CHARS, AUTO_STORY_PROSE_MAX_PARAGRAPH_CHARS)
  .refine((paragraph) => !/^(?:[-*#]|\d+[.、]|(?:第\s*[\d一二三四五六七八九十]+\s*集|梗概|开场|冲突|转折|结局)[：:])/u.test(paragraph.trim()), "用连续叙事段落写正文");

const autoStoryProseSchema = z.array(autoStoryProseParagraph)
  .min(AUTO_STORY_PROSE_MIN_PARAGRAPHS).max(AUTO_STORY_PROSE_MAX_PARAGRAPHS)
  .refine((paragraphs) => {
    const normalized = paragraphs.map((paragraph) => paragraph.replace(/\s/g, ""));
    return normalized.join("").length >= AUTO_STORY_PROSE_MIN_CHARS && paragraphs.join("").length <= AUTO_STORY_PROSE_MAX_CHARS
      && new Set(normalized).size === paragraphs.length;
  }, "故事正文需要多个不同的叙事段落，并符合总字数限制");

export function autoOutlineSchema(episodeCount: number) {
  return z.object({
    schema: z.literal(AUTO_CREATION_OUTLINE_SCHEMA),
    // Historical outline records have no prose. New runs require it at the output boundary.
    storyProse: autoStoryProseSchema.optional(),
    episodes: z.array(z.object({
      episodeNo: z.number().int().min(1).max(episodeCount),
      title: text(1, 30),
      opening: text(1, 150),
      goal: text(1, 120),
      obstacle: text(1, 120),
      action: text(1, 150),
      turn: text(1, 150),
      result: text(1, 150),
      newInformation: text(1, 150),
      emotionShift: text(1, 80),
      handoff: text(1, 150),
      characterIds: z.array(ID_C).min(1).max(8),
      locationIds: z.array(ID_L).min(1).max(6),
    }).strict()).length(episodeCount),
    resolution: text(1, 300),
  }).strict();
}
export type AutoOutline = z.infer<ReturnType<typeof autoOutlineSchema>>;

export const AUTO_CREATION_SOUND_MAX_CHARS = 80;
const sceneSchema = z.object({
  sceneNo: z.number().int().min(1).max(10),
  locationId: ID_L,
  timeOfDay: text(1, 20),
  characterIds: z.array(ID_C).min(1).max(8),
  action: text(1, 300),
  dialogue: z.array(z.object({ characterId: ID_C, line: text(1, 80), delivery: z.string().max(20) }).strict()).max(8),
  sound: z.string().max(AUTO_CREATION_SOUND_MAX_CHARS),
  shots: z.array(z.object({
    shotNo: z.number().int().min(1).max(8),
    framing: text(1, 20),
    description: text(1, 120),
    seconds: z.number().int().min(1).max(15),
  }).strict()).min(1).max(6),
  assetNeeds: shortList(4, 60),
}).strict();

export function autoEpisodeSchema(episodeCount: number) {
  return z.object({
    schema: z.literal(AUTO_CREATION_EPISODE_SCHEMA),
    episodeNo: z.number().int().min(1).max(episodeCount),
    title: text(1, 30),
    scenes: z.array(sceneSchema).min(1).max(10),
    handoffFacts: shortList(6, 150).min(1),
  }).strict();
}
export type AutoEpisode = z.infer<ReturnType<typeof autoEpisodeSchema>>;

export function autoRevisionSchema(episodeCount: number) {
  return autoEpisodeSchema(episodeCount).extend({
    // R1–R10 from the AI review; K1… from the deterministic checks, which have no fixed count.
    changes: z.array(z.object({ issueId: z.string().regex(/^(R[1-9]|R10|K[1-9][0-9]{0,3})$/), change: text(1, 150) }).strict()).min(1).max(10),
  }).strict();
}
export type AutoRevision = z.infer<ReturnType<typeof autoRevisionSchema>>;

/** Wire only. A revision stage always stores a fully validated AutoRevision, never this envelope. */
export const AUTO_REVISION_EXAMPLE_MARKER = "【示例占位】";
export const AUTO_REVISION_MAX_EDITS = 20;
export const AUTO_REVISION_MAX_TEXT = 900;
export const AUTO_REVISION_MAX_TARGET = 48;
export const autoRevisionPatchSchema = z.object({
  episodeNo: z.number().int().min(1).max(6),
  edits: z.array(z.object({
    target: text(1, AUTO_REVISION_MAX_TARGET),
    text: text(1, AUTO_REVISION_MAX_TEXT),
  }).strict()).min(1).max(AUTO_REVISION_MAX_EDITS),
  changes: autoRevisionSchema(1).shape.changes,
}).strict().refine(patch => !patch.edits.some(edit => edit.text.includes(AUTO_REVISION_EXAMPLE_MARKER))
  && !patch.changes.some(change => change.change.includes(AUTO_REVISION_EXAMPLE_MARKER)), "不要照抄修订示例");
export type AutoRevisionPatch = z.infer<typeof autoRevisionPatchSchema>;

export const AUTO_REVIEW_DIMENSIONS = [
  "characters", "motivation", "goalStakes", "conflictAction", "causality", "twistSetup", "payoffEnding", "dialogue",
  "feasibility", "originality",
] as const;
export type AutoReviewDimension = (typeof AUTO_REVIEW_DIMENSIONS)[number];
export const AUTO_REVIEW_DIMENSION_LABELS: Readonly<Record<AutoReviewDimension, string>> = {
  characters: "人物是否值得关心",
  motivation: "动机是否成立",
  goalStakes: "目标与失败代价是否清楚",
  conflictAction: "冲突是否由人物行动推进",
  causality: "因果、人物认知与时间线是否一致",
  twistSetup: "反转是否有铺垫",
  payoffEnding: "情绪兑现与结局完整",
  dialogue: "台词是否自然",
  feasibility: "场面是否可执行",
  originality: "是否重复、注水或照搬参考",
};

const reviewTarget = z.string().regex(/^(bible|outline|episode:[1-6])$/);

export const autoReviewSchema = z.object({
  schema: z.literal(AUTO_CREATION_REVIEW_SCHEMA),
  verdict: z.enum(["pass", "revise"]),
  dimensions: z.array(z.object({
    key: z.enum(AUTO_REVIEW_DIMENSIONS),
    assessment: text(1, 150),
    internalScore: RATING,
  }).strict()).length(AUTO_REVIEW_DIMENSIONS.length),
  issues: z.array(z.object({
    id: z.string().regex(/^R([1-9]|10)$/),
    dimension: z.enum(AUTO_REVIEW_DIMENSIONS),
    severity: z.enum(["high", "medium", "low"]),
    target: reviewTarget,
    /** A verbatim quote of the target's text. Issues whose quote is not found are kept but never acted on. */
    evidence: text(1, 120),
    problem: text(1, 150),
    suggestion: text(1, 150),
  }).strict()).max(10),
}).strict();
// Separate editorial observations from the ten historical scores. No audience statistics or call decisions.
export const AUTO_VIEWER_CHECK_KEYS = ["hook", "emotion", "dialogue", "retention", "payoff"] as const;
export const AUTO_VIEWER_CHECK_LABELS: Record<(typeof AUTO_VIEWER_CHECK_KEYS)[number], string> = {
  hook: "开场吸引力", emotion: "情绪张力", dialogue: "对白自然度", retention: "观众留存风险", payoff: "反转与结尾冲击力",
};
export const AUTO_VIEWER_CHECK_MAX_CHARS = 100;
const viewerNote = text(1, AUTO_VIEWER_CHECK_MAX_CHARS);
const viewerChecksSchema = z.object({
  hook: viewerNote, emotion: viewerNote, dialogue: viewerNote, retention: viewerNote, payoff: viewerNote,
}).strict();
const viewerReviewSchema = autoReviewSchema.extend({ viewerChecks: viewerChecksSchema });
export function autoReviewSchemaFor(version: AutoCreationPromptVersion) {
  return autoUsesViewerChecks(version) ? viewerReviewSchema : autoReviewSchema;
}
export type AutoReview = z.infer<typeof autoReviewSchema> & { viewerChecks?: z.infer<typeof viewerChecksSchema> };

/** A finding of the deterministic checks (code, not a model). */
export interface AutoCheckFinding {
  id: string;
  check: string;
  target: string;
  severity: "high" | "medium";
  detail: string;
}

export interface AutoReviewIssue {
  id: string;
  dimension: AutoReviewDimension;
  severity: "high" | "medium" | "low";
  target: string;
  evidence: string;
  problem: string;
  suggestion: string;
  /** The quote was found in the target text. Unverified issues are shown but never block or drive a revision. */
  evidenceVerified: boolean;
  /** Server decision stored with a v20 review. Absent on earlier reviews. Never accepted from the model. */
  requiresRevision?: boolean;
}

/** A review stage's stored output: the model's review with verified evidence, and the code's own findings. */
export interface AutoReviewOutput {
  schema: typeof AUTO_CREATION_REVIEW_SCHEMA;
  checksVersion: AutoCreationChecksVersion;
  verdict: "pass" | "revise";
  dimensions: AutoReview["dimensions"];
  viewerChecks?: NonNullable<AutoReview["viewerChecks"]>;
  issues: AutoReviewIssue[];
  deterministic: AutoCheckFinding[];
  /** Episodes and their content hashes the review read. */
  reviewed: Record<string, string>;
  /** From V22. The candidate regressed; this completed review identifies the retained package. */
  retainedReviewKey?: string;
  /** Internal restart-safe snapshot for restoring single-episode rewrites. Excluded from views, exports and model inputs. */
  storyCheckpoint?: { bible: AutoBible; outline: AutoOutline };
  /** Server decision based on blocking checks and the frozen review policy. */
  passed: boolean;
}

export interface AutoSourcesOutput {
  schema: "ads.auto-creation.sources.v1";
  sources: AutoCreationSource[];
  /** sourced: at least one readable, recent market source; limited: planning on limited material. */
  researchMode: "sourced" | "limited";
  notes: string[];
}

export type AutoStageOutput = AutoSourcesOutput | AutoStoredResearch | AutoDirectionsOutput | AutoBible | AutoOutline | AutoEpisode
  | AutoRevision | AutoReviewOutput;

// ---------------------------------------------------------------------------------------------------------------
// Provider JSON Schemas (strict-mode keywords only). Built from the same limits as the zod schemas.

function str(maxLength: number) {
  return { type: "string", maxLength } as const;
}
function obj(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties } as const;
}
function arr(items: unknown, minItems: number, maxItems: number) {
  return { type: "array", minItems, maxItems, items } as const;
}
const strs = (maxItems: number, maxChars: number, minItems = 0) => arr(str(maxChars), minItems, maxItems);
const int = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum }) as const;
const enumOf = (values: readonly (string | number)[]) =>
  ({ type: typeof values[0] === "number" ? "integer" : "string", enum: [...values] }) as const;

export interface AutoRevisionReferences {
  locationIds: readonly string[];
  characterIds: readonly string[];
  issueIds: readonly string[];
  /** Server-derived for automatic revisions only. Manual revisions retain their full response. */
  patchEpisodeNo?: number;
  patchTargets?: readonly string[] | undefined;
}

/**
 * The JSON Schema sent with a stage. A research stage needs the run's saved research mode: the limited schema has no
 * facts, observations or audience basis and sources, so the provider is held to the same contract as the prompt and
 * the zod check. It also needs the run's reference catalog: a structure's referenceId is one of its ids or null (only
 * null when it has none). Without a mode or a catalog no research schema is built (the engine stops before reserving).
 * A revision sent by the engine has concrete reference choices from the same frozen setting and review as its prompt.
 */
export function autoCreationJsonSchema(kind: AutoCreationStageKind, episodeCount: number, researchMode: AutoResearchMode | null = null,
  catalog: AutoReferenceCatalog | null = null, revisionReferences?: AutoRevisionReferences,
  includeStoryProse = false, userRevise = false, researchVersion: AutoCreationPromptVersion = AUTO_CREATION_PROMPT_VERSION): { name: string; schema: Record<string, unknown> } {
  const numbers = Array.from({ length: episodeCount }, (_, index) => index + 1);
  const references = kind === "revise" ? revisionReferences : undefined;
  const characterId = references?.characterIds.length ? enumOf(references.characterIds) : str(2);
  const locationId = references?.locationIds.length ? enumOf(references.locationIds) : str(2);
  const episode = obj({
    schema: enumOf([AUTO_CREATION_EPISODE_SCHEMA]),
    episodeNo: enumOf(numbers),
    title: str(30),
    scenes: arr(obj({
      sceneNo: int(1, 10), locationId, timeOfDay: str(20), characterIds: arr(characterId, 1, 8), action: str(300),
      dialogue: arr(obj({ characterId, line: str(80), delivery: str(20) }), 0, 8),
      sound: str(AUTO_CREATION_SOUND_MAX_CHARS),
      shots: arr(obj({ shotNo: int(1, 8), framing: str(20), description: str(120), seconds: int(1, 15) }), 1, 6),
      assetNeeds: strs(4, 60),
    }), 1, 10),
    handoffFacts: strs(6, 150, 1),
  });
  switch (kind) {
    case "research": {
      if (researchMode !== "limited" && researchMode !== "sourced") throw new Error("a research schema needs the run's saved research mode");
      if (!catalog) throw new Error("a research schema needs the run's reference catalog");
      const ids = catalog.entries.map((entry) => entry.referenceId);
      const minHypotheses = researchMode === "limited" && autoAllowsEmptyHypotheses(researchVersion) ? 0 : 1;
      const hypotheses = arr(obj({ id: str(2), statement: str(200), howToVerify: str(150) }), minHypotheses, 8);
      const contentStructure = arr(obj({
        referenceId: ids.length > 0 ? { anyOf: [enumOf(ids), { type: "null" }] } : { type: "null" },
        application: obj({ pattern: str(120), why: str(200) }),
      }), 1, 6);
      const opportunities = strs(5, 120, 1);
      if (researchMode === "limited") {
        return { name: "auto_research_limited", schema: obj({
          schema: enumOf([AUTO_CREATION_RESEARCH_ANSWER_SCHEMA]),
          hypotheses,
          audience: obj({ primary: str(120), viewingNeeds: strs(5, 60, 1), emotionalAppeals: strs(5, 60, 1) }),
          contentStructure,
          opportunities,
        }) };
      }
      return { name: "auto_research_sourced", schema: obj({
        schema: enumOf([AUTO_CREATION_RESEARCH_ANSWER_SCHEMA]),
        facts: arr(obj({ id: str(2), statement: str(200), sourceIds: strs(3, 40, 1), evidence: str(200) }), 0, 8),
        observations: arr(obj({ id: str(2), statement: str(200), sourceIds: strs(3, 40, 1) }), 0, 8),
        hypotheses,
        audience: obj({ primary: str(120), viewingNeeds: strs(5, 60, 1), emotionalAppeals: strs(5, 60, 1),
          basis: enumOf(["sourced", "hypothesis"]), sourceIds: strs(5, 40) }),
        contentStructure,
        opportunities,
      }) };
    }
    case "directions":
      return { name: "auto_directions", schema: obj({
        schema: enumOf([AUTO_CREATION_DIRECTIONS_SCHEMA]),
        candidates: arr(obj({
          id: enumOf(["D1", "D2", "D3"]), title: str(30), logline: str(120), protagonist: str(60), goal: str(120),
          obstacle: str(120), stakes: str(120), coreEmotion: str(40), differentiation: str(150),
          productionDifficulty: enumOf(["low", "medium", "high"]), difficultyNote: str(100), audienceFit: str(150),
          evidenceIds: strs(6, 2),
          ratings: obj(Object.fromEntries(AUTO_RATING_KEYS.map((key) => [key, int(1, 5)]))),
        }), 2, AUTO_CREATION_MAX_DIRECTIONS),
      }) };
    case "bible":
      return { name: "auto_bible", schema: obj({
        schema: enumOf([AUTO_CREATION_BIBLE_SCHEMA]),
        title: str(30), logline: str(150), synopsis: str(900),
        story: obj({
          protagonistId: str(2), desire: str(150), weakness: str(150), goal: str(150), stakes: str(150),
          obstacles: strs(4, 150, 1),
          keyChoices: arr(obj({ choice: str(150), consequence: str(150) }), 1, 4),
          twist: obj({ reveal: str(200), setups: strs(3, 150, 1) }),
          payoffs: strs(4, 150, 1), ending: str(300), causalChain: strs(8, 150, 3),
        }),
        characters: arr(obj({ id: str(2), name: str(12), identity: str(60), goal: str(100), weakness: str(100),
          motivation: str(120), voice: str(80), presence: enumOf(["on_screen", "mentioned"]) }), 1, 8),
        relationships: arr(obj({ from: str(2), to: str(2), relation: str(40), change: str(120) }), 0, 10),
        locations: arr(obj({ id: str(2), name: str(20), intExt: enumOf(["INT", "EXT"]), timeOfDay: str(20), layout: str(120),
          productionNotes: str(120) }), 1, 6),
        props: arr(obj({ id: str(2), name: str(20), ownerId: { type: ["string", "null"], maxLength: 2 }, purpose: str(100),
          change: str(100) }), 0, 6),
      }) };
    case "outline":
      return { name: "auto_outline", schema: obj({
        schema: enumOf([AUTO_CREATION_OUTLINE_SCHEMA]),
        ...(includeStoryProse ? { storyProse: arr({ ...str(AUTO_STORY_PROSE_MAX_PARAGRAPH_CHARS),
          minLength: AUTO_STORY_PROSE_MIN_PARAGRAPH_CHARS }, AUTO_STORY_PROSE_MIN_PARAGRAPHS, AUTO_STORY_PROSE_MAX_PARAGRAPHS) } : {}),
        episodes: arr(obj({
          episodeNo: enumOf(numbers), title: str(30), opening: str(150), goal: str(120), obstacle: str(120), action: str(150),
          turn: str(150), result: str(150), newInformation: str(150), emotionShift: str(80), handoff: str(150),
          characterIds: strs(8, 2, 1), locationIds: strs(6, 2, 1),
        }), episodeCount, episodeCount),
        resolution: str(300),
      }) };
    case "episode":
      return { name: "auto_episode", schema: episode };
    case "revise": {
      const changes = arr(obj({ issueId: references?.issueIds.length ? enumOf(references.issueIds) : str(5), change: str(150) }), 1, 10);
      if (autoUsesRevisionPatch(researchVersion) && (!userRevise || references?.patchEpisodeNo !== undefined)) {
        return { name: "auto_revision_patch", schema: obj({
          episodeNo: enumOf(references?.patchEpisodeNo === undefined ? numbers : [references.patchEpisodeNo]),
          edits: arr(obj({
            target: references?.patchTargets?.length ? enumOf(references.patchTargets) : str(AUTO_REVISION_MAX_TARGET),
            text: str(AUTO_REVISION_MAX_TEXT),
          }), 1, AUTO_REVISION_MAX_EDITS),
          changes,
        }) };
      }
      if (!userRevise) {
        return { name: "auto_revision", schema: { ...episode, required: [...episode.required, "changes"], properties: {
          ...episode.properties, changes } } };
      }
      const outline = obj({
        schema: enumOf([AUTO_CREATION_OUTLINE_SCHEMA]),
        storyProse: arr({ ...str(AUTO_STORY_PROSE_MAX_PARAGRAPH_CHARS), minLength: AUTO_STORY_PROSE_MIN_PARAGRAPH_CHARS },
          AUTO_STORY_PROSE_MIN_PARAGRAPHS, AUTO_STORY_PROSE_MAX_PARAGRAPHS),
        episodes: arr(obj({
          episodeNo: enumOf(numbers), title: str(30), opening: str(150), goal: str(120), obstacle: str(120), action: str(150),
          turn: str(150), result: str(150), newInformation: str(150), emotionShift: str(80), handoff: str(150),
          characterIds: strs(8, 2, 1), locationIds: strs(6, 2, 1),
        }), episodeCount, episodeCount),
        resolution: str(300),
      });
      // OpenAI strict Structured Outputs: every property must be required; optional values use nullable anyOf.
      const singleStory = autoUsesScreenwriterControls(researchVersion) && episodeCount === 1;
      const bibleSyncObject = obj({
        logline: { anyOf: [str(120), { type: "null" }] },
        synopsis: { anyOf: [str(600), { type: "null" }] },
        obstacles: { anyOf: [strs(singleStory ? 4 : 6, 120, 1), { type: "null" }] },
        keyChoices: { anyOf: [arr(obj({ choice: str(120), consequence: str(120) }), 1, singleStory ? 4 : 6), { type: "null" }] },
        ...(singleStory ? {
          causalChain: { anyOf: [strs(8, 150, 3), { type: "null" }] },
          motivations: { anyOf: [arr(obj({ characterId: str(2), motivation: str(120) }), 1, 8), { type: "null" }] },
        } : {}),
      });
      const bibleSync = { anyOf: [bibleSyncObject, { type: "null" }] } as const;
      return { name: "auto_user_revision", schema: { ...episode, required: [...episode.required, "changes", "outline", "bibleSync"], properties: {
        ...episode.properties, changes, outline, bibleSync } } };
    }
    case "review":
      return { name: "auto_review", schema: obj({
        schema: enumOf([AUTO_CREATION_REVIEW_SCHEMA]),
        verdict: enumOf(["pass", "revise"]),
        ...(autoUsesViewerChecks(researchVersion) ? {
          viewerChecks: obj(Object.fromEntries(AUTO_VIEWER_CHECK_KEYS.map(key => [key, str(AUTO_VIEWER_CHECK_MAX_CHARS)]))),
        } : {}),
        dimensions: arr(obj({ key: enumOf(AUTO_REVIEW_DIMENSIONS), assessment: str(150), internalScore: int(1, 5) }),
          AUTO_REVIEW_DIMENSIONS.length, AUTO_REVIEW_DIMENSIONS.length),
        issues: arr(obj({ id: str(3), dimension: enumOf(AUTO_REVIEW_DIMENSIONS), severity: enumOf(["high", "medium", "low"]),
          target: str(9), evidence: str(120), problem: str(150), suggestion: str(150) }), 0, 10),
      }) };
    default:
      throw new Error(`no provider schema for ${kind}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Storage records and views.

export type AutoCreationStageState = "pending" | "reserved" | "submitted" | "completed" | "rejected" | "unknown" | "canceled";
export type AutoCreationQuality = "pending" | "passed" | "needs_work";
export type AutoCreationStorySave = "pending" | "saved" | "conflict";
export type AutoCreationScriptSave = "pending" | "saved" | "conflict";

/** Server-only provenance, never part of the model answer, dependency hashes or call ledger. */
export type AutoStageRecovery =
  | { kind: "research_planning" }
  | { kind: "research_hypotheses_removed"; rationaleRemoved: boolean }
  | { kind: "research_age_removed"; rationaleRemoved: boolean; hypothesisRemoved: boolean }
  | { kind: "revision_adjusted"; soundEdits: number; timingEdits: number }
  | { kind: "asset_needs_compacted"; sceneNos: number[] };

/** Fixed display text for the run page and the downloadable record. No raw model rationale. */
export function autoRecoveryNote(stageKey: string, recovery: AutoStageRecovery): { title: string; text: string } {
  if (recovery.kind === "research_planning") {
    return { title: "研究与受众分析", text: "已移除缺少依据的观看时长判断，按创意策划继续。" };
  }
  if (recovery.kind === "research_age_removed") {
    const removed = ["受众年龄描述", ...(recovery.hypothesisRemoved ? ["观众人数假设"] : []),
      ...(recovery.rationaleRemoved ? ["观看时长判断"] : [])];
    return { title: "研究与受众分析", text: `已移除缺少依据的${removed.join("、")}，按创意策划继续。` };
  }
  if (recovery.kind === "research_hypotheses_removed") {
    const removed = recovery.rationaleRemoved ? "观众人数假设和观看时长判断" : "观众人数假设";
    return { title: "研究与受众分析", text: `已移除缺少依据的${removed}，按创意策划继续。` };
  }
  const round = autoStageRound(stageKey);
  const episode = `第 ${String(autoStageEpisodeNo(stageKey))} 集`;
  if (recovery.kind === "revision_adjusted") {
    const changes = [recovery.soundEdits ? "声音说明" : "", recovery.timingEdits ? "镜头时长" : ""].filter(Boolean);
    return { title: `第 ${String(round)} 轮修改 · ${episode}`, text: `已在本地调整${changes.join("和")}，这一步不消耗模型调用次数。` };
  }
  return {
    title: round === null ? `${episode}剧本` : `第 ${String(round)} 轮修改 · ${episode}`,
    text: `已整理第 ${recovery.sceneNos.join("、")} 场的素材需求，保留全部不同素材。`,
  };
}

/** Only report a local correction that matches this completed stage and its persisted output. */
export function readAutoStageRecovery(stageKey: string, state: AutoCreationStageState, output: AutoStageOutput | null,
  value: unknown): AutoStageRecovery | null {
  if (state !== "completed" || !output || !value || typeof value !== "object" || Array.isArray(value)
    || !Object.hasOwn(value, "kind")) return null;
  const { kind, sceneNos: raw } = value as Record<string, unknown>;
  if (kind === "research_planning" || kind === "research_hypotheses_removed" || kind === "research_age_removed") {
    if (stageKey !== "research" || output.schema !== AUTO_CREATION_RESEARCH_SCHEMA
      || output.serverRecord?.executedWith?.answerContract !== "limited" || output.serverRecord.marketEvidence?.status !== "unavailable") return null;
    if (kind === "research_planning") return Object.keys(value).length === 1 ? { kind } : null;
    const { rationaleRemoved, hypothesisRemoved } = value as Record<string, unknown>;
    if (!Object.hasOwn(value, "rationaleRemoved") || typeof rationaleRemoved !== "boolean") return null;
    const version = output.serverRecord.executedWith.checksVersion;
    const supportsAgeRemoval = version === AUTO_CREATION_CHECKS_V22 || version === AUTO_CREATION_CHECKS_V23 || version === AUTO_CREATION_CHECKS_V24 || version === AUTO_CREATION_CHECKS_V25 || version === AUTO_CREATION_CHECKS_VERSION;
    const canHaveRemovedHypothesis = Array.isArray(output.hypotheses) && output.hypotheses.length < 8;
    if (kind === "research_age_removed") {
      const lists = [output.audience?.viewingNeeds, output.audience?.emotionalAppeals];
      return supportsAgeRemoval && Object.keys(value).length === 3
        && Object.hasOwn(value, "hypothesisRemoved") && typeof hypothesisRemoved === "boolean"
        && (!hypothesisRemoved || canHaveRemovedHypothesis)
        && lists.every((list) => Array.isArray(list) && list.length > 0 && list.length <= 5) && lists.some((list) => list.length < 5)
        ? { kind, rationaleRemoved, hypothesisRemoved } : null;
    }
    return Object.keys(value).length === 2 && canHaveRemovedHypothesis
      && (version === AUTO_CREATION_CHECKS_V21 || supportsAgeRemoval) ? { kind, rationaleRemoved } : null;
  }
  const episodeNo = autoStageEpisodeNo(stageKey);
  if (kind === "revision_adjusted") {
    const valid = z.object({ kind: z.literal("revision_adjusted"), soundEdits: z.number().int().min(0).max(10),
      timingEdits: z.number().int().min(0).max(AUTO_REVISION_MAX_EDITS + 1) }).strict().safeParse(value);
    return valid.success && valid.data.soundEdits + valid.data.timingEdits > 0 && autoStageKind(stageKey) === "revise"
      && output.schema === AUTO_CREATION_EPISODE_SCHEMA && episodeNo === output.episodeNo
      && valid.data.soundEdits <= output.scenes.length ? valid.data : null;
  }
  if (kind !== "asset_needs_compacted" || Object.keys(value).length !== 2 || !Object.hasOwn(value, "sceneNos")
    || !Array.isArray(raw) || !raw.length || raw.length > 10 || episodeNo === null
    || output.schema !== AUTO_CREATION_EPISODE_SCHEMA || episodeNo !== output.episodeNo || !Array.isArray(output.scenes)) return null;
  const sceneNos: number[] = [];
  for (const n of raw) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 10 || output.scenes[n - 1]?.sceneNo !== n || sceneNos.includes(n)) return null;
    sceneNos.push(n);
  }
  return { kind: "asset_needs_compacted", sceneNos };
}

export const AUTO_RESEARCH_REJECTION_EXCERPT_MAX_CHARS = 72;

export interface AutoResearchRejectionDiagnostic {
  excerpt: string;
  truncated: boolean;
}

/** Shared with the validator so exclusions apply to the entire selected clause before clipping. */
export function isSafeAutoResearchRejectionClause(text: string): boolean {
  return /\p{Script=Han}/u.test(text) && !/[^\p{Script=Han}０-９0-9 \u3000，。！？、；：（）《》「」『』“”‘’…—,.!?;:()]/u.test(text)
    && !/密码|口令|密钥|凭据|验证码|令牌|会话标识|授权码|登录信息|账户信息|提示词|系统指令|系统提示|账号/u.test(text)
    && !/(?:[0-9０-９][ \u3000]*){7}/u.test(text);
}

/** Fail closed when reading persisted or wire data. The validator also checks the source clause before truncation. */
export function readAutoResearchRejectionDiagnostic(value: unknown): AutoResearchRejectionDiagnostic | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 2
    || !Object.hasOwn(value, "excerpt") || !Object.hasOwn(value, "truncated")) return null;
  const { excerpt, truncated } = value as Partial<AutoResearchRejectionDiagnostic>;
  if (typeof excerpt !== "string" || typeof truncated !== "boolean" || excerpt !== excerpt.trim()
    || [...excerpt].length > AUTO_RESEARCH_REJECTION_EXCERPT_MAX_CHARS || !isSafeAutoResearchRejectionClause(excerpt)) return null;
  return { excerpt, truncated };
}

export interface AutoRunRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  actorId: string;
  idempotencyKey: string;
  inputHash: string;
  input: AutoCreationFrozenInput;
  state: TitleWritingRunState;
  errorCode: string | null;
  cancelRequestedAt: string | null;
  executorId: string | null;
  leaseUntil: string | null;
  callCap: number | null;
  callsUsed: number;
  revisionRoundsUsed: number;
  quality: AutoCreationQuality;
  storySave: AutoCreationStorySave;
  storyRevisionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutoStageRecord {
  runId: string;
  stageKey: string;
  ordinal: number;
  state: AutoCreationStageState;
  attemptNo: number;
  errorCode: string | null;
  output: AutoStageOutput | null;
  outputHash: string | null;
  /** Output hashes of the stages this one was built from, recorded when it completed. */
  dependsOn: Record<string, string> | null;
  /** Separately stored detail for the current rejected research attempt. */
  rejectionDiagnostic?: AutoResearchRejectionDiagnostic;
  recovery?: AutoStageRecovery;
  scriptSave: AutoCreationScriptSave | null;
  scriptRevisionId: string | null;
  updatedAt: string;
}

export interface AutoCallRecord {
  id: string;
  runId: string;
  workspaceId: string;
  stageKey: string;
  attemptNo: number;
  providerKey: AutoCreationStoredProviderKey;
  model: string;
  requestHash: string;
  state: TitleWritingCallState;
  executorId: string;
  providerRequestId: string | null;
  responseModel: string | null;
  usage: TitleWritingUsageView;
  errorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface AutoRunBundle {
  run: AutoRunRecord;
  stages: AutoStageRecord[];
  calls: AutoCallRecord[];
}

export type AutoRunCreation =
  | { kind: "created" | "existing" | "conflict"; bundle: AutoRunBundle }
  | { kind: "active"; runKind: "auto" | "title" | "series" | "vimax" | "short_sequel"; runId: string }
  | { kind: "blocked"; code: "AUTO_CREATION_ACTIVE_RUN_CAP" }
  | { kind: "blocked"; code: "AUTO_CREATION_DAILY_QUOTA_LOW"; requiredCalls: number; remainingCalls: number }
  | { kind: "project_not_empty" };

export type AutoCallReservation =
  | { kind: "reserved" }
  | { kind: "lost" }
  | { kind: "canceled" }
  | { kind: "blocked"; code: "AUTO_CREATION_RUN_CAP" | "AUTO_CREATION_DAILY_CAP" };

export interface AutoCallFinish {
  /** Keep a rejected call in the ledger, atomically re-open just this stage for a single corrective request. */
  retryCorrection?: boolean;
  state: "completed" | "rejected" | "unknown";
  errorCode: string | null;
  output: AutoStageOutput | null;
  outputHash: string | null;
  dependsOn: Record<string, string> | null;
  /**
   * User-revise: bible/outline replacements applied in the same finishCall transaction as completing the revise
   * stage, so a crash cannot leave a completed revision with stale story artifacts.
   */
  companionStages?: ReadonlyArray<{ stageKey: string; output: AutoStageOutput; outputHash: string }>;
  /** Applied to the stage only, never the call ledger. */
  rejectionDiagnostic?: AutoResearchRejectionDiagnostic;
  recovery?: AutoStageRecovery;
  providerRequestId: string | null;
  responseModel: string | null;
  usage: TitleWritingUsageView;
}

/**
 * Stop reasons a resume cannot change: every stage completed and the stored outputs could only end the same way again
 * (the same story is formatted again and is still too large). Such a run is final; its package stays readable.
 */
export const AUTO_CREATION_FINAL_ERROR_CODES: readonly string[] = ["story_too_large"];

/**
 * Which check refused a number as a viewing time (market_statistic + viewing_duration), in the order the checks run:
 * a viewing habit word in its clause; a leaving action right after the duration; a viewing verb taking the work itself;
 * a viewing verb right before the duration; a duration longer than the frozen episode; a duration not marked as pending
 * or planned; a unit no observation period uses (in a clause about viewers); no plan verb for the observation. Fixed
 * slugs set by the server, never model text. They say which branch the program took, not whether the answer or the
 * check was right, and they do not restore the refused sentence.
 */
export const AUTO_VIEWING_DURATION_REASONS = [
  "viewing_habit", "leaving_after", "viewing_the_work", "viewing_verb_before",
  "over_episode_length", "not_pending", "not_observation_unit", "no_plan_verb",
] as const;
export type AutoViewingDurationReason = (typeof AUTO_VIEWING_DURATION_REASONS)[number];

/** A reason only on the rule it details, and only one of the fixed slugs; anything else is no reason. */
function viewingReason(rule: string | null | undefined, reason: string | null | undefined): AutoViewingDurationReason | null {
  return rule === "viewing_duration" && (AUTO_VIEWING_DURATION_REASONS as readonly string[]).includes(reason ?? "")
    ? reason as AutoViewingDurationReason : null;
}

/**
 * A refused answer's stored error: its rule, and where it is, as `code@field:category` (e.g.
 * `unsourced_number@limitations[0]:digits`), and since checks v3 for a number also what it was taken for and the
 * sub-rule: `unsourced_number@hypotheses[0].statement:chinese_numeral+market_statistic+audience_count`. A viewing time
 * also names the branch that refused it as a fourth part (`…:digits+market_statistic+viewing_duration+viewing_habit`),
 * from AUTO_VIEWING_DURATION_REASONS only. Field paths name schema keys and indexes only; the other parts are fixed
 * slugs. No model text goes in the error code. A run's own error keeps the bare rule.
 */
export function autoErrorCodeWith(code: string, field?: string, category?: string, semantic?: string, rule?: string, reason?: string): string {
  const slug = (value?: string) => value?.replace(/[^a-z_]/g, "").slice(0, 40) ?? "";
  const safeField = field?.replace(/[^A-Za-z0-9_.[\]]/g, "").slice(0, 80);
  const parts = [slug(category), slug(semantic), slug(rule)];
  const branch = parts[0] && parts[1] && parts[2] ? viewingReason(parts[2], reason) : null;
  const tail = parts[0] ? (parts[1] ? [...parts.filter(Boolean), ...(branch ? [branch] : [])].join("+") : parts[0]) : "";
  return `${code}${safeField ? `@${safeField}` : ""}${tail ? `:${tail}` : ""}`;
}

/**
 * The parts of a stored error code. A bare code (every code before checks v2) has no field or category; v2 codes no
 * semantic or rule; a code before the viewing-time branch, or with a part that is not one of its fixed slugs, no reason.
 */
export function autoErrorParts(stored: string): { code: string; field: string | null; category: string | null; semantic: string | null; rule: string | null;
  reason: AutoViewingDurationReason | null } {
  const match = /^([^@:]+)(?:@([^:]+))?(?::(.+))?$/.exec(stored);
  if (!match) return { code: stored, field: null, category: null, semantic: null, rule: null, reason: null };
  const [category, semantic, rule, reason] = (match[3] ?? "").split("+");
  return { code: match[1]!, field: match[2] ?? null, category: category || null, semantic: semantic || null, rule: rule || null, reason: viewingReason(rule, reason) };
}

/** The only kind of stage refusal that may carry an excerpt. */
export function isAutoResearchRankingRejection(stageKey: string, state: AutoCreationStageState, errorCode: string | null): boolean {
  return stageKey === "research" && state === "rejected" && errorCode !== null
    && /^unsourced_number@(?:hypotheses\[[0-9]+\]\.(?:statement|howToVerify)|contentStructure\[[0-9]+\]\.application\.(?:pattern|why)|opportunities\[[0-9]+\]):rank\+market_statistic\+ranking$/u.test(errorCode);
}

/** True when nothing is left to redo and the run's stop reason is final: a resume would only stop the same way. */
export function autoRunSettledForGood(run: { errorCode: string | null }, stages: ReadonlyArray<{ state: string }>): boolean {
  return run.errorCode !== null && AUTO_CREATION_FINAL_ERROR_CODES.includes(run.errorCode)
    && stages.length > 0 && stages.every((stage) => stage.state === "completed");
}

export interface AutoResumeRequest extends TitleResumeRequest {
  providerReady: boolean;
  blocked: boolean;
}

export type AutoResumePreparation =
  | { kind: "quota_denied"; denial: WritingQuotaDenial }
  | { kind: "ok" | "replayed"; bundle: AutoRunBundle }
  | { kind: "not_found" | "active" | "active_cap" | "needs_confirmation" | "stale_confirmation" | "key_conflict" | "not_resumable"
    | "provider_unconfigured" | "budget_exhausted" | "blocked" };

export type AutoUserRevisePreparation =
  | { kind: "ok" | "replayed"; bundle: AutoRunBundle }
  | { kind: "not_found" | "active" | "active_cap" | "key_conflict" | "not_eligible" | "empty" | "unknown_finding"
    | "rounds_exhausted" | "budget_exhausted" | "provider_unconfigured" | "needs_confirmation" | "stale_confirmation"
    | "blocked" };

/**
 * Why a stopped run cannot be continued as it stands, or null. prompt_too_large: the next stage's request, built from
 * the frozen input and the saved stages, is over the prompt limit (a resume would stop the same way, so none is
 * accepted); research_fetch_unavailable: the run froze a public page read the server no longer offers (a resume is
 * possible again once the read is back); story_too_large: the final stop of a run whose story cannot be saved;
 * research_sources_missing: the research is next but the run has no valid saved source snapshot to take its contract from.
 */
export type AutoResumeBlock = "prompt_too_large" | "research_fetch_unavailable" | "story_too_large" | "research_sources_missing";

export type AutoScriptPlacement =
  | { kind: "ok"; bundle: AutoRunBundle }
  | { kind: "not_found" | "not_ready" | "story_not_saved" | "story_not_approved" | "story_changed" | "plan_mismatch" };

/**
 * Storage of automatic creation runs. Every method is scoped to one workspace. Calls are reserved under the same
 * workspace call lock as title writing and online candidates and count against the same daily cap.
 */
export interface AutoCreationStore {
  storageReady(): Promise<boolean>;
  /** V22 and later need round three and review four. Historical receipts remain readable without this migration. */
  revisionStorageReady(): Promise<boolean>;
  callBudgetStorageReady(): Promise<boolean>;
  /** Whether a run of this provider can be stored (the provider CHECK of the new tables names it). */
  providerStorageReady(providerKey: AutoCreationProviderKey): Promise<boolean>;
  findRunByKey(workspaceId: string, actorId: string, idempotencyKey: string): Promise<AutoRunBundle | null>;
  /**
   * Key lookup, input comparison, the project checks (no current story, no running title or auto run), the shared
   * active-run cap, the start quota check and the insert of the run with its initial stages: one atomic step.
   */
  createRun(run: AutoRunRecord, stageKeys: readonly string[], limits: { maxActiveRuns: number; sinceIso: string; maxCallsPerDay: number; requiredCalls: number }): Promise<AutoRunCreation>;
  getRun(workspaceId: string, projectId: string, runId: string): Promise<AutoRunBundle | null>;
  getRunById(workspaceId: string, runId: string): Promise<AutoRunBundle | null>;
  latestRun(workspaceId: string, projectId: string): Promise<AutoRunBundle | null>;
  claimRun(workspaceId: string, runId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<boolean>;
  /** A stage that sends nothing (the source snapshot): completed under the executor's lease. */
  completeLocalStage(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean>;
  /** Appends a revision round's stages after the last one, under the executor's lease, and counts the round. */
  appendRound(workspaceId: string, runId: string, executorId: string, stageKeys: readonly string[], round: number, nowIso: string): Promise<boolean>;
  reserveCall(call: AutoCallRecord, limits: { sinceIso: string; maxCallsPerDay: number }, nowIso: string, leaseUntil: string): Promise<AutoCallReservation>;
  markCallSubmitted(workspaceId: string, callId: string, executorId: string, nowIso: string, leaseUntil: string): Promise<"submitted" | "canceled" | "lost">;
  finishCall(workspaceId: string, callId: string, executorId: string, patch: AutoCallFinish, nowIso: string): Promise<boolean>;
  /** Machine draft only: a DRAFT story revision when the project has no current story, recorded on the run atomically. */
  saveStory(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost">;
  /** Ends a run held by this executor. quality, when given, records the final review even though nothing was saved. */
  finishRun(workspaceId: string, runId: string, executorId: string, state: Exclude<TitleWritingRunState, "running">, errorCode: string | null, nowIso: string, quality?: Exclude<AutoCreationQuality, "pending">): Promise<boolean>;
  requestCancel(workspaceId: string, projectId: string, runId: string, nowIso: string): Promise<AutoRunBundle | null>;
  /** blocked: the caller found the run cannot be continued as it stands (AutoResumeBlock); refused before any write. */
  prepareResume(workspaceId: string, projectId: string, runId: string, request: AutoResumeRequest, nowIso: string): Promise<AutoResumePreparation>;
  /**
   * Peek at an existing auto_creation_resume row for idempotent replay before eligibility checks.
   * Returns the stored request hash, or null when no row exists for this key.
   */
  peekResume(workspaceId: string, runId: string, resumeKey: string): Promise<{ requestHash: string } | null>;
  /**
   * User-initiated revise after completion/pass: reopens the run, appends revise+review stages with the brief in
   * depends_on_json, and records the idempotency row (same auto_creation_resume table as 「继续」).
   */
  prepareUserRevise(workspaceId: string, projectId: string, runId: string, request: {
    resumeKey: string;
    requestHash: string;
    confirmedCallIds: readonly string[];
    maxActiveRuns: number;
    providerReady: boolean;
    findingIds: readonly string[];
    instruction: string;
    stageKeys: readonly string[];
    round: number;
    briefDepends: Record<string, string>;
  }, nowIso: string): Promise<AutoUserRevisePreparation>;
  /** Replaces a completed bible/outline stage output under the executor lease (user-revise sync; no new stage key). */
  replaceCompletedStageOutput(workspaceId: string, runId: string, executorId: string, stageKey: string, output: AutoStageOutput, outputHash: string, nowIso: string): Promise<boolean>;
  /**
   * After a user revise: if the work's current story is still this run's unreviewed AI draft, write a new DRAFT
   * revision; if a person already edited or approved it, leave it alone and report conflict.
   */
  refreshStoryDraft(workspaceId: string, runId: string, executorId: string, storyText: string, quality: Exclude<AutoCreationQuality, "pending">, nowIso: string): Promise<"saved" | "conflict" | "lost" | "unchanged">;
  recoverExpired(workspaceId: string, nowIso: string): Promise<number>;
  listClaimable(workspaceId: string, nowIso: string, limit: number): Promise<string[]>;
  /** After a person approved the story: each episode's current version into an episode without a script. */
  placeScripts(workspaceId: string, projectId: string, runId: string, scripts: ReadonlyArray<{ episodeNo: number; stageKey: string; text: string }>, options: { acceptStoryChanged: boolean }, actorId: string, nowIso: string): Promise<AutoScriptPlacement>;
}

export interface AutoCreationStageView {
  stageKey: string;
  kind: AutoCreationStageKind;
  state: AutoCreationStageState;
  attemptNo: number;
  errorCode: string | null;
  output: AutoStageOutput | null;
  /** Available only on authorized reads of the current rejected research stage. */
  rejectionDiagnostic?: AutoResearchRejectionDiagnostic;
  recovery?: AutoStageRecovery;
  /** The stage was built from an upstream version that a later revision replaced. */
  upstreamChanged: boolean;
  /** A later revision replaced this episode version; the current one is named. */
  supersededBy: string | null;
  scriptSave: AutoCreationScriptSave | null;
  scriptRevisionId: string | null;
}

export interface AutoCreationCallView {
  callId: string;
  stageKey: string;
  attemptNo: number;
  providerKey: AutoCreationStoredProviderKey;
  model: string;
  responseModel: string | null;
  providerRequestId: string | null;
  state: TitleWritingCallState;
  errorCode: string | null;
  usage: TitleWritingUsageView;
  billingStatus: "unknown";
  createdAt: string;
  finishedAt: string | null;
}

/** The plan a run was started with, as the page shows it before and after the start. */
export interface AutoCreationBudgetView {
  normalCalls: number;
  worstCalls: number;
  hardCap: number | null;
  callBudget: number | null;
  revisionRounds: number;
  revisionsPerRound: number;
  maxOutputTokensPerCall: number;
  maxPromptChars: number;
  billing: "unknown";
}

export interface AutoCreationRunView {
  runId: string;
  projectId: string;
  inputVersion: typeof AUTO_CREATION_INPUT_SCHEMA;
  promptVersion: string;
  /** Frozen on creation. Older API responses may omit it. */
  checksVersion?: AutoCreationChecksVersion;
  idea: string;
  constraints: AutoCreationConstraints;
  episodeCount: number;
  episodeSeconds: number;
  autoStoryboardAfterScripts?: boolean;
  storyboardSource?: "model" | "upload";
  storyboardImageProvider?: "openai-media" | "dashscope-media";
  providerKey: AutoCreationStoredProviderKey;
  model: string;
  authorization: AutoCreationAuthorization;
  researchFetch: boolean;
  researchMode: "sourced" | "limited" | null;
  state: TitleWritingRunState;
  errorCode: string | null;
  cancelRequested: boolean;
  budget: AutoCreationBudgetView;
  callsUsed: number;
  callCap: number | null;
  revisionRoundsUsed: number;
  quality: AutoCreationQuality;
  /** Open issues of the last review when quality is needs_work. */
  openIssues: Array<{ id: string; target: string; severity: string; detail: string }>;
  storySave: AutoCreationStorySave;
  storyRevisionId: string | null;
  /** The script package is complete (saved, viewable, downloadable). Never says anything about a video. */
  packageStatus: "in_progress" | "ready" | "incomplete";
  /** Video production is a separate chain; this feature never reports a finished video. */
  videoStatus: "not_started";
  /** Current version of each episode (episode:k or its latest revision). */
  currentEpisodes: Record<string, string>;
  stages: AutoCreationStageView[];
  calls: AutoCreationCallView[];
  legacyProviderRun: boolean;
  /** Set when this stopped run cannot be continued as it stands; the page then offers no resume. */
  resumeBlock: AutoResumeBlock | null;
  /**
   * After a user-initiated revise, the work's story was no longer this run's unreviewed AI draft, so the new package
   * was kept downloadable without overwriting the human-edited or approved story.
   */
  storyUpdateConflict?: boolean;
  /** Selectable findings of the latest completed review (including low), for the result-page revise UI. */
  selectableFindings?: Array<{ id: string; target: string; severity: string; detail: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface AutoCreationOptionsView {
  /** Require an explicit signal before a client may offer an uncapped run. */
  unlimitedCalls?: boolean;
  /** V25 can retry a rejected topic once when corrections are enabled. */
  directionRetry?: boolean;
  enabled: boolean;
  code: string;
  /** Only returned to a signed-in site operator while automatic creation is disabled. */
  disabledReasons?: Array<"auto_creation" | "title_writing" | "production_permission" | "site_login">;
  storageReady: boolean;
  operatorTokenRequired: boolean;
  /** Authenticated creator requests require writing quota before creating a work. */
  viewerIsCreator?: boolean;
  defaultProvider: AutoCreationProviderKey | null;
  providers: Array<{ providerKey: AutoCreationProviderKey; label: string; ready: boolean; models: string[]; defaultModel: string | null; missing: string[] }>;
  configurationPending?: boolean;
  /** Absence means the deployment predates quota previews. No actor or project data. */
  writingAvailability?: import("./writing-quota").WritingAvailability | null;
  maxCallsPerDay: number;
  maxActiveRuns: number;
  billing: "unknown";
  episodePlan: { minEpisodes: number; maxEpisodes: number; defaultEpisodes: number; secondsChoices: number[]; defaultSeconds: number };
  episodePlanReady: boolean;
  revisionRounds: { max: number; default: number };
  maxOutputTokensPerCall: number;
  maxPromptChars: number;
  research: {
    /** Whether the server reads public pages (the allowlisted hosts only). */
    fetchEnabled: boolean;
    allowedHosts: string[];
    /** The built-in snapshot: how many entries, and how many of them have readable market data. */
    builtInSources: number;
    readableMarketSources: number;
    expectedMode: "sourced" | "limited";
    visualAnalysis: false;
  };
  /**
   * Media chain behind the script package.
   * Explicit, capability-scoped routing. A vendor can serve both video and audio.
   * Legacy realProviders alone must not enable every capability of a vendor.
   * imageProviders reports each adapted image Provider separately (OpenAI sunburst and Bailian qwen-image-3.0);
   * never hard-code image capability as OpenAI-only or as mockOnly.
   */
  media: {
    realProviders: string[];
    mockOnly: boolean;
    missing: string[];
    /** Absent on older servers. An active binding takes precedence over client preferences. */
    defaultImageProvider?: AutoStoryboardImageProviderKey | null;
    lockedImageProvider?: AutoStoryboardImageProviderKey | null;
    voiceProvider?: { vendor: "bailian" | "minimax"; model: string; connected: boolean };
    imageProviders: Array<{
      providerKey: "openai-media" | "dashscope-media";
      model: string;
      connected: boolean;
      missing: string[];
      /** Null when not priced yet — UI shows 「尚未计价」. Never invent a selling price. */
      unitPrice: string | null;
      currency: "USD" | "CNY" | null;
    }>;
  };
}

export const autoCreationResumeSchema = z.object({
  confirmUncertainCallIds: z.array(z.string().uuid()).max(20).default([]),
}).strict();

/**
 * User-initiated revise from the result page. confirm=false (default) only quotes the call/round cost.
 * confirm=true starts the round (requires Idempotency-Key). findingIds and/or instruction must be non-empty.
 */
export const autoCreationUserReviseSchema = z.object({
  episodeNumber: z.number().int().min(TITLE_WRITING_MIN_EPISODES).max(TITLE_WRITING_MAX_EPISODES).optional(),
  findingIds: z.array(z.string().trim().min(1).max(12)).max(20).default([]),
  instruction: z.string().trim().max(2_000).default(""),
  confirm: z.boolean().default(false),
  confirmUncertainCallIds: z.array(z.string().uuid()).max(20).default([]),
}).strict();
export type AutoCreationUserReviseRequest = z.infer<typeof autoCreationUserReviseSchema>;

export const autoCreationPlaceSchema = z.object({ acceptStoryChanged: z.boolean().default(false) }).strict();

export const AUTO_CREATION_SECONDS_CHOICES = TITLE_WRITING_EPISODE_SECONDS_CHOICES;
