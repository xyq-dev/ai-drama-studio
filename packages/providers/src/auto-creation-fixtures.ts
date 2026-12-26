import {
  AUTO_CREATION_BIBLE_SCHEMA,
  AUTO_CREATION_DIRECTIONS_SCHEMA,
  AUTO_CREATION_EPISODE_SCHEMA,
  AUTO_CREATION_OUTLINE_SCHEMA,
  AUTO_CREATION_PROMPT_V18,
  AUTO_CREATION_PROMPT_V19,
  AUTO_CREATION_PROMPT_V20,
  AUTO_CREATION_PROMPT_V21,
  AUTO_CREATION_PROMPT_V22,
  AUTO_CREATION_PROMPT_VERSION,
  AUTO_CREATION_PROMPT_V23, AUTO_CREATION_PROMPT_V24,
  AUTO_CREATION_RESEARCH_ANSWER_SCHEMA,
  AUTO_CREATION_RESEARCH_SCHEMA,
  AUTO_CREATION_RESEARCH_SCHEMA_V1,
  AUTO_CREATION_RESEARCH_SCHEMA_V2,
  AUTO_CREATION_RESEARCH_SCHEMA_V3,
  AUTO_CREATION_REVIEW_SCHEMA,
  AUTO_REVIEW_DIMENSIONS,
  type AutoBible,
  type AutoDirections,
  type AutoEpisode,
  type AutoOutline,
  type AutoReferenceEntry,
  type AutoResearchAnswer,
  type AutoResearchLimitedAnswer,
  type AutoResearchV1,
  type AutoResearchV2,
  type AutoResearchV3,
  type AutoReview,
  type AutoRevisionPatch,
  type AutoViewingDurationReason,
} from "@ai-drama/contracts";
import { AUTO_REFERENCE_CATALOG_BLOCK } from "@ai-drama/domain";
import { AUTO_XIANXIA_STORY_PROSE, fixtureAutoXianxiaBible, fixtureAutoXianxiaDirections,
  fixtureAutoXianxiaEpisode, fixtureAutoXianxiaOutline } from "./auto-creation-xianxia-fixture";
import { ANTHROPIC_MESSAGES_URL, DEEPSEEK_CHAT_COMPLETIONS_URL, ffApiWritingAdapter, type WritingTransport } from "./text-writing";

/**
 * Controllable model double for automatic creation (tests and stubbed acceptances only; the runtime never wires it).
 * Every text says it is the double's sample. Stages are recognised from the provider-neutral prompt text.
 */

export type AutoFixtureStage = "research" | "directions" | "bible" | "outline" | `episode:${number}` | `revise:${number}:episode:${number}` | `review:${number}`;

const asksStoryProse = (user: string) => /^storyProse：/mu.test(user);

export function autoFixtureStageOf(user: string): AutoFixtureStage {
  if (user.includes("任务：基于资料完成研究与创作定位") || user.includes("任务：创作定位与待验证假设")) return "research";
  if (user.includes("任务：提出 2–3 个")) return "directions";
  if (user.includes("任务：按选定方向写故事设定档案")) return "bible";
  if (user.includes("任务：把故事分成") || asksStoryProse(user)) return "outline";
  const review = /审阅轮次：第 (\d) 轮/.exec(user)?.[1];
  if (review) return `review:${review}` as AutoFixtureStage;
  const revise = /任务：定向修改第 (\d) 集（第 (\d) 轮修改）/.exec(user);
  if (revise) return `revise:${revise[2]!}:episode:${revise[1]!}` as AutoFixtureStage;
  // User-initiated multi-artifact revise (phase 0): same stage key space, different task line.
  const userRevise = /任务：(?:用户发起的一致性改稿|自动一致性修订)（[^）]+），修改第 (\d) 集（第 (\d) 轮）/.exec(user);
  if (userRevise) return `revise:${userRevise[2]!}:episode:${userRevise[1]!}` as AutoFixtureStage;
  const episode = /任务：写第 (\d) 集剧本/.exec(user)?.[1];
  if (episode) return `episode:${episode}` as AutoFixtureStage;
  throw new Error("unrecognised auto creation prompt");
}

/** The research contract a prompt asks for: limited (AI creative planning) or sourced. */
export function autoFixtureResearchMode(user: string): "limited" | "sourced" {
  return user.includes("任务：创作定位与待验证假设") ? "limited" : "sourced";
}

/** The research ids a directions prompt allows (evidenceIds 只能引用研究里实际存在的编号：H1、H2), or null for an older prompt. */
export function autoFixtureAllowedIds(user: string): string[] | null {
  const line = /evidenceIds 只能引用研究里实际存在的编号：([^；\n]*)；/u.exec(user)?.[1];
  return line === undefined ? null : line === "无" ? [] : line.split("、");
}

export function autoFixtureEpisodeCount(user: string): number {
  return Number(/集数：(\d) 集；/.exec(user)?.[1] ?? "1");
}

export function autoFixtureEpisodeSeconds(user: string): number {
  return Number(/每集目标时长约 (\d+) 秒/.exec(user)?.[1] ?? "60");
}

/** The double's hypotheses of the durations plan (synthetic samples, not a real model's answer). */
export function fixtureAutoDurationHypotheses(kind: "creative" | "viewing", seconds: number): AutoResearchAnswer["hypotheses"] {
  if (kind === "viewing") {
    return [{ id: "H1", statement: `模型替身样例：观众通常观看${String(seconds)}秒后退出。`, howToVerify: "上线后用真实观看数据验证。" }];
  }
  return [
    { id: "H1", statement: `待验证观众是否喜欢本剧${String(seconds)}秒的紧凑叙事。`, howToVerify: "计划比较两个版本的试看反馈。" },
    { id: "H2", statement: `待验证：观众能否在${String(seconds)}秒内理解人物冲突。`, howToVerify: "计划邀请试看者复述人物关系。" },
  ];
}

/** The JSON of a data block the prompt carries, e.g. the issues a revision must answer. */
export function autoFixtureBlock(user: string, label: string): unknown {
  const start = user.indexOf(`<<<${label}\n`);
  if (start < 0) return null;
  const from = start + label.length + 4;
  const end = user.indexOf(`\n${label}>>>`, from);
  return JSON.parse(user.slice(from, end)) as unknown;
}

/** Story quantities of the double the checks cannot place (no_role): kept as unverified notices since checks v5. */
export const AUTO_FIXTURE_UNPLACED = { money: "主角只剩五十元，必须在午夜前讨回工资。", puzzle: "失踪者留下三块拼图，主角逐场拼出真相。" } as const;

/**
 * A limited-mode research answer that counts its own story and plans the way checks v3 accept (两个互不信任的人, 三次误会,
 * 拟比较两个版本, 上线后观察七天). hiddenStatistic puts one unsourced share inside the verification plan instead.
 * unplaced adds story quantities with no recognised role (五十元, 三块拼图); statisticAfterUnplaced adds, after them in
 * the same opportunity, an unsourced share (refused even so).
 */
export function fixtureAutoCreativeResearch(options: { hiddenStatistic?: boolean; episodeCount?: number; unplaced?: boolean; statisticAfterUnplaced?: boolean } = {}): AutoResearchAnswer {
  const base = fixtureAutoResearch({ citeCraft: false });
  return {
    ...base,
    // The test-site refusal's shape, now split: the method as quoted (no count in it) and this work's two reversals.
    contentStructure: [
      { reference: { sourceId: "S-KB-CRAFT", quote: AUTO_FIXTURE_CRAFT_SENTENCE },
        application: { pattern: "模型替身样例：计划用两次反转推动主角主动选择。", why: "这是本作品的创作设计。" } },
      { reference: null, application: { pattern: "模型替身样例：三名骑手被迫合作，三天内找出真相。", why: "自主创作设计，没有对应的方法资料。" } },
      ...(options.unplaced || options.statisticAfterUnplaced
        ? [{ reference: null, application: { pattern: AUTO_FIXTURE_UNPLACED.puzzle, why: "自主创作设计：用实物线索推动主角行动。" } }] : []),
    ],
    hypotheses: [
      { id: "H1", statement: "模型替身样例：两个互不信任的人被迫共同寻找真相，这种设定可能带来悬念。",
        howToVerify: options.hiddenStatistic ? "拟比较两个版本，女性观众占比约六成。" : "受众是否喜欢这种结尾，计划比较两个版本后再判断。" },
      { id: "H2", statement: "模型替身样例：通过三次误会逐步揭露人物动机，是本故事拟采用的创作方案。", howToVerify: "计划上线后观察七天，待验证观众是否更喜欢两次反转的版本。" },
    ],
    audience: { ...base.audience, primary: "模型替身样例：拟面向通勤时刷剧的成年观众（待验证，不是平台真实用户画像）" },
    opportunities: [
      `主角二十八岁，三天内必须讨回工资，开场前 3 秒抛出冲突，共 ${String(options.episodeCount ?? 1)} 集，每集约 60 秒`,
      ...(options.statisticAfterUnplaced ? [`${AUTO_FIXTURE_UNPLACED.money}七成观众偏爱反转。`] : options.unplaced ? [AUTO_FIXTURE_UNPLACED.money] : []),
    ],
  };
}

/** Fields a limited answer may not carry; the double adds them only when a plan says so (each refused whole). */
export type AutoFixtureLimitedInjection = "facts" | "observations" | "audience.basis" | "audience.sourceIds";

/**
 * A research answer as the double writes it for a limited prompt: the same creative parts, none of the sourced
 * contract's fields. inject adds the named ones back with empty or default values (the strict schema refuses each).
 */
export function fixtureAutoLimitedResearch(answer: AutoResearchAnswer, inject: readonly AutoFixtureLimitedInjection[] = []): AutoResearchLimitedAnswer & Record<string, unknown> {
  const { primary, viewingNeeds, emotionalAppeals } = answer.audience;
  return {
    schema: answer.schema,
    ...(inject.includes("facts") ? { facts: [] } : {}),
    ...(inject.includes("observations") ? { observations: [] } : {}),
    hypotheses: answer.hypotheses,
    audience: { primary, viewingNeeds, emotionalAppeals,
      ...(inject.includes("audience.basis") ? { basis: "hypothesis" } : {}), ...(inject.includes("audience.sourceIds") ? { sourceIds: [] } : {}) },
    contentStructure: answer.contentStructure,
    opportunities: answer.opportunities,
  };
}

/** Craft wording no source has: a quote the checks refuse (never dropped or set to null to pass). */
export const AUTO_FIXTURE_FORGED_QUOTE = "反转次数以两次为最佳";
/** The craft entry's sentence the double cites as a method: one passage of the reference catalog, word for word. */
export const AUTO_FIXTURE_CRAFT_SENTENCE = "关键结果来自主角的选择和行动，不靠旁人突然解围。";
/** An id no catalog lists (made up by the double). */
export const AUTO_FIXTURE_UNKNOWN_REFERENCE_ID = "R-0123456789";

/**
 * A research answer (stored form) as the double writes it for a prompt v9 research: each quoted method becomes the id
 * of the catalog passage it is, a null reference stays null, and the schema names the model answer. A quote the catalog
 * does not list (a forged one) is written as the old reference object, by the model itself: the strict answer schema
 * refuses that whole. referenceId replaces the first structure's id with one the catalog may not have; serverField adds
 * a server field beside the id.
 */
export function fixtureAutoCatalogAnswer(answer: Record<string, unknown> & { contentStructure: AutoResearchAnswer["contentStructure"] },
  catalog: readonly AutoReferenceEntry[], options: { referenceId?: string; serverField?: "quote" | "sourceId" } = {}): Record<string, unknown> {
  return {
    ...answer,
    schema: AUTO_CREATION_RESEARCH_ANSWER_SCHEMA,
    contentStructure: answer.contentStructure.map((item, index) => {
      const entry = item.reference && catalog.find((candidate) => candidate.sourceId === item.reference!.sourceId && candidate.quote === item.reference!.quote);
      if (item.reference && !entry) return { reference: item.reference, application: item.application };
      const referenceId = index === 0 && options.referenceId !== undefined ? options.referenceId : entry ? entry.referenceId : null;
      const extra = index === 0 && options.serverField && item.reference ? { [options.serverField]: item.reference[options.serverField] } : {};
      return { referenceId, ...extra, application: item.application };
    }),
  };
}

export function fixtureAutoResearch(options: { fabricatedNumber?: boolean; citeCraft?: boolean; forgedQuote?: boolean; structureStatistic?: boolean } = {}): AutoResearchAnswer {
  return {
    schema: AUTO_CREATION_RESEARCH_SCHEMA,
    facts: options.citeCraft === false ? [] : [{
      id: "F1",
      statement: "项目知识库的写作方法要求关键结果来自主角的选择和行动。",
      sourceIds: ["S-KB-CRAFT"],
      evidence: "关键结果来自主角的选择和行动，不靠旁人突然解围。",
    }],
    observations: [],
    hypotheses: [{
      id: "H1",
      statement: options.fabricatedNumber ? "模型替身样例：约 70% 的观众偏爱逆袭题材。" : "模型替身样例：通勤碎片时间的观众可能偏爱一集内有明确兑现的故事。",
      howToVerify: "用真实投放或观看数据验证。",
    }],
    audience: {
      primary: "模型替身样例：通勤和睡前刷短剧的成年观众（假设）",
      viewingNeeds: ["一集内看到结果"],
      emotionalAppeals: ["被看见", "扳回一局"],
      basis: "hypothesis",
      sourceIds: [],
    },
    contentStructure: [{
      reference: { sourceId: "S-KB-CRAFT", quote: options.forgedQuote ? AUTO_FIXTURE_FORGED_QUOTE : AUTO_FIXTURE_CRAFT_SENTENCE },
      application: { pattern: options.structureStatistic ? "模型替身样例：约三成观众偏爱两次反转，所以主角主动选择。" : "主角主动选择推动结果",
        why: "知识库要求关键结果来自主角的行动。" },
    }],
    opportunities: ["小人物在一个夜晚完成一次反击"],
  };
}

/**
 * A structure as research before prompt v9 stored it: a quote the model copied out of the craft entry itself (part of a
 * sentence, not a catalog passage). History only.
 */
const LEGACY_STRUCTURE = (): AutoResearchAnswer["contentStructure"] => fixtureAutoResearch().contentStructure.map((item) => ({ ...item,
  reference: item.reference && { sourceId: item.reference.sourceId, quote: "关键结果来自主角的选择和行动" } }));

/** What research before v3 had the model write (the gaps and the settings): history only. */
const LEGACY_RESEARCH_FIELDS = { limitations: ["官方入口页面没有读到正文，受众判断都是假设。"], appliedConstraints: ["单集、约一分钟"] };

/**
 * Research as the v3 code stored it (one answer contract in every mode, a craft fact in a limited run, the server's
 * record without an answer contract or market evidence): history only, never a new answer.
 */
export function fixtureAutoResearchV3(): AutoResearchV3 {
  return {
    ...fixtureAutoResearch(),
    contentStructure: LEGACY_STRUCTURE(),
    schema: AUTO_CREATION_RESEARCH_SCHEMA_V3,
    serverRecord: {
      origin: "server_record",
      executedWith: { promptVersion: "ads.auto-creation.prompt.v5", checksVersion: "ads.auto-creation.checks.v5", researchSchema: AUTO_CREATION_RESEARCH_SCHEMA_V3 },
      settings: { origin: "user_setting", items: [{ key: "episodes", label: "集数", value: "共 1 集" }] },
      material: { origin: "source_snapshot", researchMode: "limited",
        read: [{ sourceId: "S-KB-CRAFT", title: "短剧写作方法（项目知识库，改编自 drama-skills MIT 版本）", readScope: "full_text", topic: "craft", note: "只涉及写作方法。" }],
        unread: [{ sourceId: "S-OE-1", title: "巨量引擎帮助中心条目（标题未能读取）", status: "unreadable", note: "没有读取正文。" }],
        gaps: ["没有可读取的近期市场资料（v3 历史样本）。"] },
    },
    unverified: [],
  };
}

/** Research as the v2 code stored it (the model restated the gaps and settings): history only, never a new answer. */
export function fixtureAutoResearchV2(): AutoResearchV2 {
  return { ...fixtureAutoResearch(), contentStructure: LEGACY_STRUCTURE(), ...LEGACY_RESEARCH_FIELDS, schema: AUTO_CREATION_RESEARCH_SCHEMA_V2 };
}

/** Research as the v1 code stored it (pattern, why and sourceIds in one item): history only, never a new answer. */
export function fixtureAutoResearchV1(): AutoResearchV1 {
  const { contentStructure: _structure, ...rest } = fixtureAutoResearch();
  return { ...rest, ...LEGACY_RESEARCH_FIELDS, schema: AUTO_CREATION_RESEARCH_SCHEMA_V1,
    contentStructure: [{ pattern: "主角主动选择推动结果", why: "知识库要求关键结果来自主角的行动。", sourceIds: ["S-KB-CRAFT"] }] };
}

export function fixtureAutoDirections(): AutoDirections {
  const base = {
    protagonist: "外卖骑手陈默", goal: "在午夜前拿回被扣的工资", obstacle: "站长掌握他的考勤记录", stakes: "失去工作和房租",
    coreEmotion: "憋屈后的扬眉吐气", differentiation: "用一张手写送餐单反击", difficultyNote: "两处室内场景",
    audienceFit: "符合一集内兑现的假设 H1", evidenceIds: ["F1", "H1"],
  };
  return {
    schema: AUTO_CREATION_DIRECTIONS_SCHEMA,
    candidates: [
      { id: "D1", title: "午夜工资单", logline: "模型替身样例：骑手用一张手写送餐单在午夜前拿回工资。", productionDifficulty: "low",
        ratings: { audienceFit: 4, conflictStrength: 4, originality: 3, feasibility: 5, constraintFit: 5 }, ...base },
      { id: "D2", title: "雨夜的差评", logline: "模型替身样例：骑手为一条恶意差评追到顾客家门口。", productionDifficulty: "medium",
        ratings: { audienceFit: 3, conflictStrength: 4, originality: 4, feasibility: 3, constraintFit: 4 }, ...base },
      { id: "D3", title: "天台上的订单", logline: "模型替身样例：骑手在天台拦下一份写着求救的订单。", productionDifficulty: "high",
        ratings: { audienceFit: 4, conflictStrength: 5, originality: 4, feasibility: 2, constraintFit: 3 }, ...base },
    ],
  };
}

/**
 * Directions whose notes count their own story (两次反转, 两处室内场景, 3 个人物) and whose audience fit is a marked judgement.
 * unplaced: the chosen direction's difference also counts something the checks cannot place (三块拼图).
 */
export function fixtureAutoCreativeDirections(options: { unplaced?: boolean } = {}): AutoDirections {
  const directions = fixtureAutoDirections();
  return {
    ...directions,
    candidates: directions.candidates.map((candidate, index) => ({ ...candidate,
      differentiation: options.unplaced && index === 0 ? "用两次反转和三块拼图代替常见的三角恋" : "用两次反转代替常见的三角恋", difficultyNote: "只需两处室内场景和 3 个人物",
      audienceFit: "两次反转可能契合想看小人物扳回一局的观众，待验证 H1", evidenceIds: ["H1"] })),
  };
}

export function fixtureAutoBible(): AutoBible {
  return {
    schema: AUTO_CREATION_BIBLE_SCHEMA,
    title: "午夜工资单",
    logline: "模型替身样例：被克扣工资的骑手陈默，用一张手写送餐单在午夜前当众拿回工资。",
    synopsis: "模型替身样例：站长赵强篡改考勤扣下陈默的工资。陈默翻出自己每单手写的送餐记录，在站点例会上对质，最终拿回工资并让赵强的造假被总部看见。",
    story: {
      protagonistId: "C1",
      desire: "拿回自己挣的钱，交上房租",
      weakness: "不敢和上级争",
      goal: "午夜前拿回被扣的工资",
      stakes: "交不上房租会被赶出出租屋",
      obstacles: ["赵强掌握系统考勤", "同事不敢作证"],
      keyChoices: [{ choice: "陈默决定当众拿出手写送餐单", consequence: "他和赵强彻底撕破脸" }],
      twist: { reveal: "手写单上的顾客签名正是总部巡查员", setups: ["开场陈默请顾客在单子上签名"] },
      payoffs: ["陈默第一次当众说出不公平"],
      ending: "陈默拿回工资，巡查员当场让赵强停职，陈默把手写单折好放回口袋。",
      causalChain: ["赵强篡改考勤", "陈默发现工资被扣", "陈默翻出手写单", "巡查员认出自己的签名", "赵强被停职"],
    },
    characters: [
      { id: "C1", name: "陈默", identity: "外卖骑手", goal: "拿回工资", weakness: "不敢顶撞上级", motivation: "要交房租", voice: "话少，句子短", presence: "on_screen" },
      { id: "C2", name: "赵强", identity: "站长", goal: "掩盖克扣", weakness: "爱面子", motivation: "完成虚报的指标", voice: "官腔，爱打断人", presence: "on_screen" },
      { id: "C3", name: "林姐", identity: "总部巡查员", goal: "查清站点账目", weakness: "不轻易表态", motivation: "核实投诉", voice: "平静，问得具体", presence: "on_screen" },
      { id: "C4", name: "房东", identity: "陈默的房东", goal: "收房租", weakness: "急躁", motivation: "自己也要还贷", voice: "电话里催促", presence: "mentioned" },
    ],
    relationships: [
      { from: "C1", to: "C2", relation: "下属与站长", change: "从忍气吞声到当面对质" },
      { from: "C3", to: "C1", relation: "顾客与骑手", change: "从陌生人到证人" },
    ],
    locations: [
      { id: "L1", name: "站点办公室", intExt: "INT", timeOfDay: "夜", layout: "一张长桌，墙上挂考勤屏", productionNotes: "一盏顶灯即可" },
      { id: "L2", name: "小区楼道", intExt: "INT", timeOfDay: "夜", layout: "狭窄楼道，门口放餐盒", productionNotes: "注意收音" },
    ],
    props: [{ id: "P1", name: "手写送餐单", ownerId: "C1", purpose: "记录每单签名", change: "从被嘲笑的废纸到关键证据" }],
  };
}

/** A setting with one person on screen (C1) and one only mentioned (C2), for a one-person cast limit. */
export function fixtureAutoSoloBible(): AutoBible {
  const bible = fixtureAutoBible();
  return {
    ...bible,
    characters: [bible.characters[0]!, { ...bible.characters[3]!, id: "C2" }],
    relationships: [{ from: "C1", to: "C2", relation: "租客与房东", change: "从拖欠到交上房租" }],
  };
}

/** A setting with one person on screen (C1) and seven only mentioned (C2–C8), for many repeated check results. */
export function fixtureAutoCrowdedBible(): AutoBible {
  const bible = fixtureAutoBible();
  const mentioned = ["赵强", "林姐", "房东", "老周", "小吴", "阿梅", "表哥"].map((name, index) => ({
    id: `C${String(index + 2)}`, name, identity: "被提及的人", goal: "不出场", weakness: "无", motivation: "无", voice: "无", presence: "mentioned" as const,
  }));
  return {
    ...bible,
    characters: [bible.characters[0]!, ...mentioned],
    relationships: [{ from: "C1", to: "C2", relation: "下属与站长", change: "从忍气吞声到当面对质" }],
  };
}

export function fixtureAutoOutline(count: number): AutoOutline {
  return {
    schema: AUTO_CREATION_OUTLINE_SCHEMA,
    episodes: Array.from({ length: count }, (_, index) => ({
      episodeNo: index + 1,
      title: count === 1 ? "午夜工资单" : `午夜工资单（${String(index + 1)}）`,
      opening: "模型替身样例：陈默发现工资被扣。",
      goal: "拿回工资",
      obstacle: "赵强否认",
      action: "陈默拿出手写单",
      turn: "签名人是巡查员",
      result: index + 1 === count ? "陈默拿回工资" : "陈默找到证人",
      newInformation: "手写单签名的主人身份",
      emotionShift: "憋屈到扬眉吐气",
      handoff: index + 1 === count ? "结局：赵强停职，陈默交上房租" : "陈默要说服证人出面",
      characterIds: ["C1", "C2", "C3"],
      locationIds: ["L1"],
    })),
    resolution: "陈默拿回工资，赵强停职。",
  };
}

export function fixtureAutoStoryProse(soloCast: boolean): string[] {
  if (soloCast) return [
    "夜里最后一盏楼道灯熄灭时，骑手陈默才看到自己的工资少了一截。他把房东催款的消息按灭，提着空餐箱回到站点。办公室的人都走了，挂在墙上的考勤屏还亮着，明明是他跑过的那条路线，系统却留下一串整齐的空白。",
    "陈默把那叠被同事笑话的手写送餐单铺在桌上。每一笔都记着下单时刻和签收位置，有一页还压着屏幕里的订单号。他本想把纸塞回口袋等明天再说，却看到系统上的考勤争议即将关闭，便拍下两份记录，把不一致的地方一处处标了出来。",
    "他没有在申诉里写求情的话，只把自己跑过的路线逐段解释清楚，随后看着提交页面从待核对变成已受理。天快亮时，手机里传来补发通知。陈默把房租转过去，重新折好那张沾过雨水的送餐单。考勤屏上次日名单刚刚刷新，他这一次没有低头绕开。",
  ];
  return [
    "夜间的楼道只亮着一盏感应灯，骑手陈默把餐盒放在门边，请屋里伸手接餐的林姐在手写送餐单上签名。关门声刚落，他就看见工资到账的通知。金额少得不对，他往上翻，发现自己刚送完的订单也被记成了缺勤。房东在催房租，他决定趁站点的灯还亮着去问个清楚。",
    "站点办公室里，赵强把考勤屏转向他，指着缺勤栏叫他认账。陈默习惯性地把反驳咽下去，手指却碰到口袋里那张还没干透的送餐单。他把单子摊在长桌上，指出签收时间和系统上的空白重合。赵强伸手去拿纸，他用掌心压住单角，要求把签收人请进来核对。",
    "签收人认出了自己的笔迹。陈默这才知道，林姐正是来核查站点投诉的总部巡查员。她调出原始记录，给了他当众说清工资差额的机会。陈默说完，手机收到了补发的通知，赵强的操作权限被暂停。他把纸重新折好搁进口袋，低头给房东转完房租，推门时终于不再攥着拳头。",
  ];
}

/** A sixty-second episode within every limit, or one with six scenes when tooManyScenes (a deterministic finding). */
export function fixtureAutoEpisode(episodeNo: number, options: { tooManyScenes?: boolean; tag?: string; scene4Assets?: string[] } = {}): AutoEpisode {
  const tag = options.tag ?? "模型替身样例";
  const scene = (sceneNo: number, seconds: number) => ({
    sceneNo,
    locationId: sceneNo === 1 ? "L2" : "L1",
    timeOfDay: "夜",
    characterIds: sceneNo === 1 ? ["C1", "C3"] : ["C1", "C2", "C3"],
    action: sceneNo === 1 ? `${tag}：陈默把餐盒放在门口，请顾客在手写单上签名。` : `${tag}：第 ${String(sceneNo)} 场，陈默把手写单拍在长桌上。`,
    dialogue: sceneNo === 1
      ? [{ characterId: "C3", line: "签哪儿？", delivery: "平静" }, { characterId: "C1", line: "这里，谢谢。", delivery: "" }]
      : [{ characterId: "C1", line: `第 ${String(episodeNo)} 集第 ${String(sceneNo)} 场：这是我每一单的记录。`, delivery: "压着火" }],
    sound: sceneNo === 1 ? "楼道感应灯咔嗒一声" : "",
    shots: Array.from({ length: Math.ceil(seconds / 10) }, (_, index) => ({ shotNo: index + 1, framing: index === 0 ? "近景" : "中景",
      description: index === 0 ? "手写单特写" : "陈默与对手的反应", seconds: Math.min(10, seconds - index * 10) })),
    assetNeeds: sceneNo === 1 ? ["手写送餐单道具"] : sceneNo === 4 ? options.scene4Assets ?? [] : [],
  });
  const count = options.tooManyScenes ? 6 : options.scene4Assets ? 4 : 3;
  return {
    schema: AUTO_CREATION_EPISODE_SCHEMA,
    episodeNo,
    title: "午夜工资单",
    scenes: Array.from({ length: count }, (_, index) => scene(index + 1, Math.round(60 / count))),
    handoffFacts: [`第 ${String(episodeNo)} 集结束时陈默拿到了巡查员的签名。`],
  };
}

/** The solo setting's episode: only C1 speaks; the draft also puts the mentioned C2 on screen when mentionedOnScreen. */
export function fixtureAutoSoloEpisode(episodeNo: number, options: { mentionedOnScreen?: boolean; tag?: string } = {}): AutoEpisode {
  const episode = fixtureAutoEpisode(episodeNo, { tag: options.tag });
  return {
    ...episode,
    scenes: episode.scenes.map((scene) => ({
      ...scene,
      characterIds: options.mentionedOnScreen && scene.sceneNo === 2 ? ["C1", "C2"] : ["C1"],
      dialogue: [{ characterId: "C1", line: `第 ${String(episodeNo)} 集第 ${String(scene.sceneNo)} 场：这是我每一单的记录。`, delivery: "" }],
    })),
  };
}

/**
 * The crowded setting's episode: five short scenes, every one listing all eight people although only C1 is on screen.
 * Valid output (schema and references); each scene yields seven "mentioned on screen" check results, and from the second
 * episode on one "repeated line" result: 235 results over six episodes.
 */
export function fixtureAutoCrowdedEpisode(episodeNo: number, options: { tag?: string; padding?: number } = {}): AutoEpisode {
  const tag = options.tag ?? "模型替身样例";
  const pad = "夜".repeat(options.padding ?? 0);
  return {
    schema: AUTO_CREATION_EPISODE_SCHEMA,
    episodeNo,
    title: `午夜工资单（${String(episodeNo)}）`,
    scenes: Array.from({ length: 5 }, (_, index) => ({
      sceneNo: index + 1,
      locationId: "L1",
      timeOfDay: "夜",
      characterIds: ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"],
      action: `${tag}：第 ${String(episodeNo)} 集第 ${String(index + 1)} 场，陈默把手写单拍在长桌上。${index === 0 ? pad : ""}`,
      // The same line in every episode: episodes 2–6 each repeat episode 1 (a medium check result per scene).
      dialogue: [{ characterId: "C1", line: `第 ${String(index + 1)} 场：这是我每一单的记录。`, delivery: "压着火" }],
      sound: "",
      shots: [{ shotNo: 1, framing: "中景", description: "陈默与长桌", seconds: 12 }],
      assetNeeds: [],
    })),
    handoffFacts: [`第 ${String(episodeNo)} 集结束时陈默还在等工资。`],
  };
}

export interface AutoReviewPlan {
  /** Verified high-severity issue on episode 1 in these rounds (a revision is then due). */
  highIssueRounds?: number[];
  /** Low-severity feedback. The mock reviewer's verdict is still pass. */
  lowIssueRounds?: number[];
  /** Optional editorial preference available for manual selection. */
  preferenceRounds?: number[];
  /** An issue whose quote is not in the text (kept, never acted on). */
  unverifiedIssue?: boolean;
  /** A verified high-severity issue on the bible in these rounds (no episode revision can fix it). */
  bibleIssueRounds?: number[];
  /** A high issue on episode 1 quoting a dialogue line joined to its delivery (two fields, so no quote). */
  joinedEvidenceRounds?: number[];
  /** A high issue on the bible quoting the end of the desire joined to the start of the weakness. */
  joinedBibleEvidenceRounds?: number[];
}

export function fixtureAutoReview(round: number, plan: AutoReviewPlan = {}, viewer = false): AutoReview {
  const issues: AutoReview["issues"] = [];
  if (plan.highIssueRounds?.includes(round)) {
    issues.push({ id: "R1", dimension: "conflictAction", severity: "high", target: "episode:1",
      evidence: "陈默把餐盒放在门口", problem: "开场动作没有体现陈默的主动选择。", suggestion: "让陈默主动请求签名并说明理由。" });
  }
  if (plan.lowIssueRounds?.includes(round)) {
    issues.push({ id: "R1", dimension: "conflictAction", severity: "low", target: "episode:1",
      evidence: "陈默把餐盒放在门口", problem: "开门前缺少可见权衡。", suggestion: "写清可见犹豫。" });
    issues.push({ id: "R2", dimension: "motivation", severity: "low", target: "outline",
      evidence: "赵强要求补签名", problem: "阻碍者动机可改为误以为争房产。", suggestion: "同步大纲与正文动机。" });
  }
  if (plan.preferenceRounds?.includes(round)) {
    issues.push({ id: "R9", dimension: "conflictAction", severity: "low", target: "episode:1",
      evidence: "陈默把餐盒放在门口", problem: "个人偏好，留一些表演空间。", suggestion: "仅供参考：开门前多停一拍。" });
  }
  if (plan.bibleIssueRounds?.includes(round)) {
    issues.push({ id: "R3", dimension: "motivation", severity: "high", target: "bible",
      evidence: "完成虚报的指标", problem: "反派动机单薄。", suggestion: "补充赵强的压力来源。" });
  }
  if (plan.joinedEvidenceRounds?.includes(round)) {
    issues.push({ id: "R4", dimension: "dialogue", severity: "high", target: "episode:1",
      evidence: "签哪儿？平静", problem: "（替身）跨字段拼接的引用。", suggestion: "无" });
  }
  if (plan.joinedBibleEvidenceRounds?.includes(round)) {
    issues.push({ id: "R5", dimension: "characters", severity: "high", target: "bible",
      evidence: "交上房租不敢和上级争", problem: "（替身）跨字段拼接的引用。", suggestion: "无" });
  }
  if (plan.unverifiedIssue) {
    issues.push({ id: "R2", dimension: "dialogue", severity: "high", target: "episode:1",
      evidence: "这句话并不在剧本里", problem: "（替身）编造的引用。", suggestion: "无" });
  }
  return {
    schema: AUTO_CREATION_REVIEW_SCHEMA,
    ...(viewer ? { viewerChecks: {
      hook: "替身：开场放下餐盒，引出欠款。", emotion: "替身：签名使压力升级。", dialogue: "替身：问签名符合送餐人身份。",
      retention: "替身：回执出现后局势变化。", payoff: "替身：手写单回应开场。",
    } } : {}),
    verdict: issues.some((item) => item.severity === "high") ? "revise" : "pass",
    dimensions: AUTO_REVIEW_DIMENSIONS.map((key) => ({ key, assessment: `模型替身样例：${key} 检查说明。`, internalScore: 4 })),
    issues,
  };
}

export interface AutoFixturePlan {
  review?: AutoReviewPlan;
  /** An outline reply breaks the story prose contract by omitting it or writing only a one-line synopsis. */
  storyProse?: "omit" | "short";
  /** The first draft of these episodes has six scenes (over the sixty-second limit). */
  longEpisodes?: number[];
  /** Every revision still has six scenes (so the run ends at needs work). */
  revisionsStayLong?: boolean;
  /** Use a four-scene revision with these raw asset needs on its final scene. */
  revisionScene4Assets?: string[];
  fabricatedNumber?: boolean;
  /** A structure quote found in no source, written by the double itself (refused at research by the strict answer schema). */
  forgedQuote?: boolean;
  /** The first structure's referenceId: an id the catalog may not list (another catalog's, made up). Refused whole. */
  referenceId?: string;
  /** The first structure's own quote or source beside a valid id (refused whole by the strict answer schema). */
  structureServerField?: "quote" | "sourceId";
  /** A share in a structure's application beside a real quote (refused at research). */
  structureStatistic?: boolean;
  /** Research and directions that count their own story and plans (checks v3 accepts them). */
  creativeQuantities?: boolean;
  /** Like creativeQuantities, with an unsourced share hidden in a verification plan (refused). */
  hiddenStatistic?: boolean;
  /** Synthetic second viewing need. The real rejected text was never stored. */
  secondViewingNeed?: string;
  /** Like creativeQuantities, with story quantities the checks cannot place (五十元, 三块拼图): unverified notices, not refusals. */
  unplacedQuantities?: boolean;
  /** Like unplacedQuantities, with 七成观众偏爱反转 after 五十元 in the same opportunity (refused: the notice opens nothing). */
  statisticAfterUnplaced?: boolean;
  /** A research answer that also writes the server's appliedConstraints and limitations (refused by the strict answer schema). */
  serverFieldsInAnswer?: boolean;
  /** For a limited prompt: fields of the sourced contract the double adds anyway, empty or default (refused whole). */
  limitedInjection?: AutoFixtureLimitedInjection[];
  /** For a limited prompt: answer with the sourced contract's whole research (the craft fact F1 and all) instead. */
  ignoreLimitedContract?: boolean;
  /** Every structure is this work's own design (reference null): for a snapshot with nothing readable to quote. */
  noReferences?: boolean;
  /** The craft fact quotes wording its source does not have (refused in a sourced run). */
  forgedFactEvidence?: boolean;
  /** The craft fact also states a share its source does not carry (refused in a sourced run). */
  unsourcedFactNumber?: boolean;
  /**
   * Research hypotheses with the prompt's own episode length (checks v7). creative: the work's length (本剧60秒的紧凑叙事)
   * and a pending question whose duration the checks cannot place (an unverified notice). viewing: an actual viewing
   * time as a habit (refused).
   */
  durations?: "creative" | "viewing";
  /**
   * Four hypotheses, the fourth with a synthetic `extra` field (prompt v8 says never to add one; the strict schema refuses
   * the answer whole at hypotheses[3]). The key a real refused answer carried was never kept: this is not its text.
   */
  extraHypothesisField?: boolean;
  /**
   * The first hypothesis' howToVerify counts a sample of the work (checks v8; synthetic, not a real refused answer).
   * sample: 三集样稿 for a reading (passes in a run of at least three episodes). statistic: the same sample, then 七成观众
   * (refused, proportion). total: the work cut to two episodes (refused, frozen episode count). checks v11: reading, the
   * first three episodes read with no 样稿 (passes); unconfirmed, testers asked to watch the first three, a scope the code
   * cannot place (passes with an episode-scope notice); outside, a reading of episode 61 (refused, sample out of range).
   * checks v13: step, a plan's first round followed by a popularity word (passes, no notice); ranking, the same round,
   * then a work ranked first (refused, ranking).
   */
  verificationSample?: "sample" | "statistic" | "total" | "reading" | "unconfirmed" | "outside" | "step" | "ranking";
  /**
   * The work's own design counts or places episodes (checks v12; synthetic, not a real refused answer). local: the first
   * structure lays out the first two episodes and a two-episode period, the first direction a two-episode climax (passes
   * in a run of at least two episodes). unconfirmed: a count the code cannot place, in the first structure's why and the
   * first direction's difficulty note (passes with episode-scope notices). outside: the first structure places a reveal
   * in episode 61 (refused, a range outside the work).
   */
  creativeEpisodeScope?: "local" | "unconfirmed" | "outside";
  /**
   * The first structure's application.why carries a viewing time that one named check refuses (synthetic, one per
   * branch; not the refused answer of any real run, which was never kept).
   */
  viewingDurationWhy?: AutoViewingDurationReason;
  /**
   * checks v14 (synthetic, not the refused answer of any real run, which was never kept): the last structure's
   * application.why. pending: a design time, the viewers' effect asked as a question (passes, no notice). choice: a
   * choice viewers make within a time (refused, not_pending). masked: an unmarked design time, then a share of viewers
   * (refused, proportion, not the time before it).
   */
  viewingDurationBoundary?: "pending" | "choice" | "masked";
  /** One person on screen and one mentioned; the first drafts put the mentioned one on screen, revisions do not. */
  soloCast?: boolean;
  /** One person on screen, seven mentioned, and every scene of every draft lists all eight (hundreds of check results). */
  crowdedCast?: boolean;
  /** Extra characters in the first scene of every crowded draft (a longer, still valid episode). */
  crowdedPadding?: number;
}

/** Hypotheses the double adds to reach four (synthetic samples). */
const FIXTURE_MORE_HYPOTHESES: AutoResearchAnswer["hypotheses"] = [
  { id: "H2", statement: "模型替身样例：误会在结尾解开，可能比中途解开更有悬念。", howToVerify: "计划比较两种解开时机的试看反馈。" },
  { id: "H3", statement: "模型替身样例：反派有可理解的动机，可能让冲突更可信。", howToVerify: "计划请试看者说出反派想要什么。" },
  { id: "H4", statement: "模型替身样例：结尾留一个小悬念，可能让观众想看下一集。", howToVerify: "计划询问试看者是否想知道后续。" },
];

/** The first hypothesis' plan for each verificationSample (synthetic samples). */
const FIXTURE_SAMPLE_PLANS: Readonly<Record<NonNullable<AutoFixturePlan["verificationSample"]>, string>> = {
  sample: "模型替身样例：计划制作三集样稿进行试读并收集反馈。",
  statistic: "模型替身样例：计划制作三集样稿进行试读，七成观众会喜欢。",
  total: "模型替身样例：计划将本剧改为两集再验证。",
  reading: "模型替身样例：计划试读前三集并收集反馈。",
  unconfirmed: "模型替身样例：计划请试看者看完前三集再收集反馈。",
  outside: "模型替身样例：计划试读第六十一集并收集反馈。",
  step: "模型替身样例：计划在第一轮试读后比较角色人气。",
  ranking: "模型替身样例：计划在第一轮试读后比较排名第一的作品。",
};

/** The first structure's application and the first direction's difficulty note for each creativeEpisodeScope (synthetic samples). */
const FIXTURE_CREATIVE_EPISODES: Readonly<Record<NonNullable<AutoFixturePlan["creativeEpisodeScope"]>, { pattern?: string; why?: string; difficultyNote?: string }>> = {
  local: { pattern: "模型替身样例：用前两集建立主角与对手的冲突。", why: "模型替身样例：每两集推进一个阶段目标。", difficultyNote: "模型替身样例：本剧每两集设置一个小高潮。" },
  unconfirmed: { why: "模型替身样例：在两集内完成第一次反击。", difficultyNote: "模型替身样例：两集一个反转。" },
  outside: { pattern: "模型替身样例：第六十一集揭开反派身份。" },
};

/** The first structure's application.why for each viewingDurationWhy (synthetic samples). */
const FIXTURE_VIEWING_DURATION_WHY: Readonly<Record<AutoViewingDurationReason, string>> = {
  viewing_habit: "模型替身样例：观众通常在30秒后退出。",
  leaving_after: "模型替身样例：观众在30秒后退出。",
  viewing_the_work: "模型替身样例：待验证观众观看本剧60秒后的反应。",
  viewing_verb_before: "模型替身样例：待验证观众看了30秒是否被吸引。",
  over_episode_length: "模型替身样例：待验证观众能否在90秒内理解冲突。",
  not_pending: "模型替身样例：观众能在30秒内理解冲突。",
  not_observation_unit: "模型替身样例：计划观察观众3小时内的反馈。",
  no_plan_verb: "模型替身样例：观众7天内会追完。",
};

/** The last structure's application.why for each viewingDurationBoundary (synthetic samples, checks v14). */
const FIXTURE_DURATION_BOUNDARY_WHY: Readonly<Record<NonNullable<AutoFixturePlan["viewingDurationBoundary"]>, string>> = {
  pending: "模型替身样例：前3秒让主角陷入危机，待验证观众是否因此想继续看。",
  choice: "模型替身样例：观众会在前10秒决定是否继续看。",
  masked: "模型替身样例：开场10秒内交代主角目标，七成观众会因此留下。",
};

/** The double's answer for one prompt. */
export function autoFixtureAnswer(user: string, plan: AutoFixturePlan = {}): unknown {
  const stage = autoFixtureStageOf(user);
  const count = autoFixtureEpisodeCount(user);
  const current = [AUTO_CREATION_PROMPT_V19, AUTO_CREATION_PROMPT_V20, AUTO_CREATION_PROMPT_V21, AUTO_CREATION_PROMPT_V22, AUTO_CREATION_PROMPT_V23, AUTO_CREATION_PROMPT_V24, AUTO_CREATION_PROMPT_VERSION].some(version => user.includes(`提示版本：${version}\n`));
  const xianxia = (current || user.includes(`提示版本：${AUTO_CREATION_PROMPT_V18}\n`)) && user.includes("\n- 题材：玄幻修仙\n");
  if (stage === "research") {
    const research = plan.creativeQuantities || plan.hiddenStatistic || plan.unplacedQuantities || plan.statisticAfterUnplaced
      ? fixtureAutoCreativeResearch({ hiddenStatistic: plan.hiddenStatistic, episodeCount: count, unplaced: plan.unplacedQuantities,
        statisticAfterUnplaced: plan.statisticAfterUnplaced })
      : fixtureAutoResearch({ fabricatedNumber: plan.fabricatedNumber, forgedQuote: plan.forgedQuote, structureStatistic: plan.structureStatistic });
    const adjusted: AutoResearchAnswer = {
      ...research,
      facts: research.facts.map((fact) => ({ ...fact,
        ...(plan.forgedFactEvidence ? { evidence: "知识库里没有这句话" } : {}),
        ...(plan.unsourcedFactNumber ? { statement: `${fact.statement}七成观众偏爱这种写法。` } : {}) })),
      contentStructure: plan.noReferences ? research.contentStructure.map((item) => ({ ...item, reference: null })) : research.contentStructure,
      ...(plan.durations ? { hypotheses: fixtureAutoDurationHypotheses(plan.durations, autoFixtureEpisodeSeconds(user)) } : {}),
      ...(plan.extraHypothesisField ? { hypotheses: [...research.hypotheses, ...FIXTURE_MORE_HYPOTHESES.filter((item) => !research.hypotheses.some((own) => own.id === item.id))].slice(0, 4)
        .map((item, index) => index === 3 ? { ...item, extra: "模型替身样例：合成多余字段" } : item) } : {}),
    };
    if (plan.secondViewingNeed) adjusted.audience.viewingNeeds.push(plan.secondViewingNeed);
    if (plan.verificationSample) {
      adjusted.hypotheses = adjusted.hypotheses.map((item, index) => index === 0 ? { ...item, howToVerify: FIXTURE_SAMPLE_PLANS[plan.verificationSample!] } : item);
    }
    if (plan.creativeEpisodeScope) {
      const { pattern, why } = FIXTURE_CREATIVE_EPISODES[plan.creativeEpisodeScope];
      adjusted.contentStructure = adjusted.contentStructure.map((item, index) => index === 0
        ? { ...item, application: { pattern: pattern ?? item.application.pattern, why: why ?? item.application.why } } : item);
    }
    if (plan.viewingDurationWhy) {
      const why = FIXTURE_VIEWING_DURATION_WHY[plan.viewingDurationWhy];
      adjusted.contentStructure = adjusted.contentStructure.map((item, index) => index === 0 ? { ...item, application: { ...item.application, why } } : item);
    }
    if (plan.viewingDurationBoundary) {
      const why = FIXTURE_DURATION_BOUNDARY_WHY[plan.viewingDurationBoundary];
      adjusted.contentStructure = adjusted.contentStructure.map((item, index, all) => index === all.length - 1 ? { ...item, application: { ...item.application, why } } : item);
    }
    // The double follows the contract the prompt asks for, unless a plan says to break it: a method is the id of the
    // catalog passage the prompt lists (prompt v9).
    const limited = autoFixtureResearchMode(user) === "limited" && !plan.ignoreLimitedContract
      ? fixtureAutoLimitedResearch(adjusted, plan.limitedInjection) : adjusted;
    const catalog = (autoFixtureBlock(user, AUTO_REFERENCE_CATALOG_BLOCK) as AutoReferenceEntry[] | null) ?? [];
    const answer = fixtureAutoCatalogAnswer(limited, catalog, { referenceId: plan.referenceId, serverField: plan.structureServerField });
    return plan.serverFieldsInAnswer ? { ...answer, ...LEGACY_RESEARCH_FIELDS } : answer;
  }
  if (stage === "directions") {
    const written = xianxia ? fixtureAutoXianxiaDirections() : plan.creativeQuantities || plan.unplacedQuantities
      ? fixtureAutoCreativeDirections({ unplaced: plan.unplacedQuantities }) : fixtureAutoDirections();
    const note = plan.creativeEpisodeScope ? FIXTURE_CREATIVE_EPISODES[plan.creativeEpisodeScope].difficultyNote : undefined;
    const directions = note ? { ...written, candidates: written.candidates.map((candidate, index) => index === 0 ? { ...candidate, difficultyNote: note } : candidate) } : written;
    // A direction cites only the ids the prompt lists (a limited research has H ids only).
    const allowed = autoFixtureAllowedIds(user);
    return allowed === null ? directions
      : { ...directions, candidates: directions.candidates.map((candidate) => ({ ...candidate, evidenceIds: candidate.evidenceIds.filter((id) => allowed.includes(id)) })) };
  }
  if (stage === "bible") return xianxia ? fixtureAutoXianxiaBible()
    : plan.soloCast ? fixtureAutoSoloBible() : plan.crowdedCast ? fixtureAutoCrowdedBible() : fixtureAutoBible();
  if (stage === "outline") {
    const limitedCast = !xianxia && Boolean(plan.soloCast || plan.crowdedCast);
    const outline = xianxia ? fixtureAutoXianxiaOutline(count) : fixtureAutoOutline(count);
    if (limitedCast) outline.episodes = outline.episodes.map((episode) => ({ ...episode, characterIds: ["C1"] }));
    if (asksStoryProse(user) && plan.storyProse !== "omit") {
      outline.storyProse = plan.storyProse === "short" ? [outline.resolution] : xianxia ? AUTO_XIANXIA_STORY_PROSE : fixtureAutoStoryProse(limitedCast);
    }
    return outline;
  }
  if (stage.startsWith("review:")) return fixtureAutoReview(Number(stage.split(":")[1]), plan.review,
    user.includes(`提示版本：${AUTO_CREATION_PROMPT_V23}\n`) || user.includes(`提示版本：${AUTO_CREATION_PROMPT_V24}\n`) || user.includes(`提示版本：${AUTO_CREATION_PROMPT_VERSION}\n`));
  const episodeNo = Number(stage.split(":").at(-1));
  if (stage.startsWith("revise:")) {
    // Each entry names the issue ids it covers (repeated check results are grouped); an older prompt used one id.
    const issues = (autoFixtureBlock(user, "需要解决的问题") as Array<{ id?: string; ids?: string[]; target?: string }> | null) ?? [];
    const ids = issues.flatMap((issue) => issue.ids ?? (issue.id ? [issue.id] : [])).slice(0, 10);
    const changes = ids.map((issueId) => ({ issueId, change: "按问题定向修改。" }));
    if (user.includes("ads.auto-creation.patch.v1")) {
      const round = stage.split(":")[1]!;
      const edits = [{ target: "scene.1.action", text: `模型替身样例（第${round}轮修订）：陈默把餐盒放在门口，拿出手写单，请顾客留下签收时间。` }];
      if (plan.soloCast) edits.push({ target: "scene.2.characterIds", text: "C1" });
      if (plan.longEpisodes?.includes(episodeNo) && !plan.revisionsStayLong && round === "1") {
        edits.push({ target: "scene.6.remove", text: "true" });
      }
      if (plan.revisionScene4Assets) edits.push({ target: "scene.4.assetNeeds", text: plan.revisionScene4Assets.join("\n") });
      if (user.includes("任务：自动一致性修订") && issues.some(item => item.target === "bible" || item.target === "outline")) {
        const motive = "赵强怕考核不达标，拿上次客户争房产或拖延签字的纠纷作借口。";
        edits.push({ target: "outline.obstacle", text: motive },
          { target: "story.2", text: motive + fixtureAutoStoryProse(false)[1]! });
        if (ids.includes("R3")) edits.push({ target: "bible.character.C2.motivation", text: "怕完不成虚报的指标，丢掉站长职位" });
      }
      return { episodeNo, edits, changes } satisfies AutoRevisionPatch;
    }
    const revised = xianxia ? fixtureAutoXianxiaEpisode(episodeNo, count, autoFixtureEpisodeSeconds(user))
      : plan.soloCast ? fixtureAutoSoloEpisode(episodeNo, { tag: "模型替身样例（修订）" })
      : plan.crowdedCast ? fixtureAutoCrowdedEpisode(episodeNo, { tag: "模型替身样例（修订）", padding: plan.crowdedPadding })
        : fixtureAutoEpisode(episodeNo, { tooManyScenes: plan.revisionsStayLong, tag: "模型替身样例（修订）", scene4Assets: plan.revisionScene4Assets });
    const base = { ...revised, changes };
    // User-initiated multi-artifact path: also return outline + pointed bible sync (not the frozen single-episode path).
    if (user.includes("ads.auto-creation.user-revise.v1") || user.includes("用户发起的一致性改稿")) {
      const outline = xianxia ? fixtureAutoXianxiaOutline(count) : fixtureAutoOutline(count);
      outline.storyProse = xianxia ? AUTO_XIANXIA_STORY_PROSE : fixtureAutoStoryProse(Boolean(plan.soloCast || plan.crowdedCast));
      // Synthetic R2-style motive sync in outline/body so tests can assert the unfrozen path ran.
      if (outline.episodes[0]) {
        outline.episodes[0] = {
          ...outline.episodes[0],
          obstacle: "对方误以为她是来争房产或拖延签字，隔着门逼她说清真正来意。",
          action: "她没有哀求，隔着门说清自己只是要取回遗物、补上没能说完的告别。",
        };
      }
      if (outline.storyProse[1]) {
        outline.storyProse = [...outline.storyProse];
        outline.storyProse[1] = `${outline.storyProse[1]!.slice(0, 80)}他误以为她是来争房产或拖延签字，隔着门逼她说清真正来意。${outline.storyProse[1]!.slice(80)}`.slice(0, 360);
      }
      return {
        ...base,
        outline,
        bibleSync: {
          obstacles: ["对方已换锁，误以为她是来争房产或拖延签字，隔着门不肯放行"],
          keyChoices: [{ choice: "说清来意而不是哀求", consequence: "对方放下清空清单并开门" }],
        },
      };
    }
    return base;
  }
  if (xianxia) return fixtureAutoXianxiaEpisode(episodeNo, count, autoFixtureEpisodeSeconds(user));
  if (plan.soloCast) return fixtureAutoSoloEpisode(episodeNo, { mentionedOnScreen: true });
  if (plan.crowdedCast) return fixtureAutoCrowdedEpisode(episodeNo, { padding: plan.crowdedPadding });
  // A patch may edit the fourth scene's asset list only if that scene already exists.
  return fixtureAutoEpisode(episodeNo, { tooManyScenes: plan.longEpisodes?.includes(episodeNo),
    scene4Assets: current && plan.revisionScene4Assets ? [] : undefined });
}

function wire(url: string, value: unknown, model: unknown): unknown {
  const textValue = JSON.stringify(value);
  if (url === ffApiWritingAdapter.url) {
    return { id: "ff_auto_fixture", object: "chat.completion", model,
      choices: [{ index: 0, message: { role: "assistant", content: textValue } }],
      usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 } };
  }
  if (url === DEEPSEEK_CHAT_COMPLETIONS_URL) {
    return { id: "ds_auto_fixture", object: "chat.completion", model: "fixture-model",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: textValue } }],
      usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens: 200, total_tokens: 300 } };
  }
  if (url === ANTHROPIC_MESSAGES_URL) {
    return { id: "msg_auto_fixture", type: "message", role: "assistant", model: "fixture-model",
      content: [{ type: "text", text: textValue }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 200 } };
  }
  return { id: "resp_auto_fixture", model: "fixture-model", status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: textValue }] }],
    usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 } };
}

export interface AutoFixtureExchange {
  stage: AutoFixtureStage;
  url: string;
  user: string;
  system: string;
  model?: string;
  authorization?: string;
}

/** A transport speaking each endpoint's own wire format, answering every automatic creation stage. */
export function autoFixtureTransport(options: {
  plan?: AutoFixturePlan;
  seen?: AutoFixtureExchange[];
  override?: (stage: AutoFixtureStage, attempt: number) => { status: number; body: unknown } | "hang" | "throw" | undefined;
} = {}): WritingTransport {
  const attempts = new Map<string, number>();
  return async (request) => {
    const body = JSON.parse(request.body) as Record<string, unknown>;
    const messages = body.messages as Array<{ role: string; content: unknown }> | undefined;
    const contentText = (value: unknown): string => typeof value === "string" ? value
      : Array.isArray(value) ? value.map((part) => (part as { text?: string }).text ?? "").join("") : "";
    const user = contentText(messages?.find((message) => message.role === "user")?.content) || String(body.input ?? "");
    const system = contentText(messages?.find((message) => message.role === "system")?.content) || String(body.instructions ?? body.system ?? "");
    const stage = autoFixtureStageOf(user);
    const attempt = (attempts.get(stage) ?? 0) + 1;
    attempts.set(stage, attempt);
    const headers = request.headers as Record<string, string | undefined>;
    options.seen?.push({
      stage, url: request.url, user, system,
      model: typeof body.model === "string" ? body.model : "",
      authorization: headers.Authorization ?? headers.authorization ?? "",
    });
    const custom = options.override?.(stage, attempt);
    if (custom === "throw") throw new TypeError("fetch failed");
    if (custom === "hang") {
      return new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    const answer = custom ?? { status: 200, body: wire(request.url, autoFixtureAnswer(user, options.plan), body.model) };
    return {
      status: answer.status,
      headers: { get: (name: string) => name.toLowerCase() === "x-request-id" ? `auto-fixture-${stage}-${String(attempt)}` : null },
      body: new TextEncoder().encode(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body)),
    };
  };
}
