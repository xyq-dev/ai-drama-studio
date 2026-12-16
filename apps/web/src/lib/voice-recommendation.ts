import { playable, type BoardLine, type CatalogVoiceChoice } from "./creator-board";

export type RecommendationVoice = CatalogVoiceChoice & { description?: string; emotions?: readonly string[] };

export interface RecommendationInput {
  line: BoardLine;
  lines: readonly BoardLine[];
  voices: readonly RecommendationVoice[];
  profile?: string;
  instruction?: string;
  speed?: number;
  currentVoiceId?: string;
}

// Sparse semantic features shared by the role query and the active catalog.
// Do not infer the speaker from the relatives addressed in the dialogue.
const features = {
  清亮: /清亮|清澈|清脆|清朗|清晰|透亮|明亮|明快|清新|bright|clear/iu,
  温柔: /温柔|温暖|温和|柔软|轻柔|亲切|亲近|细腻|柔和|轻声|gentle|soft|warm/iu,
  活泼: /活泼|轻快|欢快|俏皮|开心|欢喜|快乐|笑意|雀跃|happy|cheerful/iu,
  沉稳: /沉稳|稳重|冷静|克制|平静|从容|沉着|镇定|calm/iu,
  低沉: /低沉|低音|低声|低哑|沙哑|压低|深沉|deep/iu,
  浑厚: /浑厚|厚重|敦厚|雄厚|宽厚|醇厚/iu,
  有力: /有力|坚定|果断|紧急|急促|短而急|大喊|高喊|警告|快跑|救命|angry|urgent/iu,
  舒缓: /轻缓|舒缓|缓慢|慢慢|放慢|低缓|平缓/iu,
  叙述: /旁白|叙事|叙述|讲述|解说|narrat/iu,
  悲伤: /悲伤|难过|哭腔|哽咽|伤感|悲痛|sad/iu,
  童声: /童声|儿童|小孩|孩童|小朋友|child/iu,
  年轻: /年轻|少年|少女|青年|青春|稚气|青涩|young/iu,
  成熟: /成熟|中年|中老年|老年|年迈|苍老|mature/iu,
  女声: /女声|女性|女人|女主|女孩|少女|女士|姑娘|\bfemale\b/iu,
  男声: /男声|男性|男人|男主|男孩|少年|先生|小伙|\bmale\b/iu,
};

type Feature = keyof typeof features;
const labels = Object.keys(features) as Feature[];
const vocalIdentity = (tag: Feature) => tag === "男声" || tag === "女声";
const roleLabel = (name: string) => {
  if (/^(父亲|爸爸|老爸|爷爷|外公|叔叔|哥哥|弟弟|儿子)$/u.test(name)) return "男声";
  if (/^(母亲|妈妈|老妈|奶奶|外婆|阿姨|姐姐|妹妹|女儿)$/u.test(name)) return "女声";
  return name;
};

function positiveText(text: string) {
  return text.replace(/(?:不要|别太|避免|拒绝|不宜|不像|无需)[^，。！、；,;\s]{1,12}/gu, "");
}

function traits(text: string) {
  const positive = positiveText(text);
  return labels.filter(tag => features[tag].test(positive));
}

// Original, balanced micro-corpus for a local multinomial Naive Bayes classifier.
// It estimates delivery style only. No role, provider voice ID or user text enters training.
const corpus = {
  温柔: ["靠在我肩上，安心睡吧", "别怕，我会一直陪着你", "轻轻哄她，像在耳边安慰", "慢慢来，我等你，不着急"],
  活泼: ["太好了，终于放假啦", "猜猜看，我有惊喜给你", "蹦跳着欢呼，尾音上扬", "哈哈，你快看，我成功啦"],
  沉稳: ["先听我说，我们还有时间", "把事情经过说清楚再决定", "不慌不忙，语调平稳", "大家先坐下，按计划来"],
  有力: ["快躲开，马上离开这里", "不许动，立刻停下", "冲着远处喊，短促地示警", "快走，危险，别过来"],
  清亮: ["早上好，欢迎收听今天的节目", "像清晨的风，带着朝气", "咬字干净，把每个字说清楚", "大家好，这是今天的天气预报"],
  低沉: ["他再也回不来了", "我真的累了，让我一个人待着", "声音压在喉咙里，几乎听不见", "那一夜，我们失去了一切"],
} satisfies Partial<Record<Feature, string[]>>;

function bigrams(text: string) {
  return Array.from(text.matchAll(/(?=([\p{Script=Han}]{2}))/gu), match => match[1]!);
}

const vocabulary = new Set<string>();
const model = Object.entries(corpus).map(([style, examples]) => {
  const tokens = examples.flatMap(bigrams);
  const counts = new Map<string, number>();
  for (const token of tokens) {
    vocabulary.add(token);
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return { style: style as Feature, counts, total: tokens.length };
});

function inferStyle(text: string): Feature | undefined {
  const tokens = [...new Set(bigrams(positiveText(text)))].filter(token => vocabulary.has(token));
  if (tokens.length < 2) return;
  const ranked = model.map(({ style, counts, total }) => ({
    style,
    logLikelihood: tokens.reduce((sum, token) =>
      sum + Math.log((1 + (counts.get(token) ?? 0)) / (total + vocabulary.size)), 0),
  })).sort((a, b) => b.logLikelihood - a.logLikelihood);
  // Abstain on ambiguous lines instead of presenting a fabricated confidence percentage.
  if (ranked[0]!.logLikelihood - ranked[1]!.logLikelihood >= Math.log(3)) return ranked[0]!.style;
}

/** Local content-based recommendation. The candidate catalog, not a fixed list, defines the vocabulary weights. */
export function recommendVoices(input: RecommendationInput) {
  const { line, lines, voices, profile, speed, instruction } = input;
  const episode = lines.filter(item => item.episodeId === line.episodeId);
  const others = episode.filter(item => line.speakerId && item.speakerId === line.speakerId && item.key !== line.key);
  const query = new Map<Feature, number>();
  function add(text: string, weight: number, allowIdentity = false) {
    for (const tag of traits(text)) {
      if (allowIdentity || !vocalIdentity(tag)) query.set(tag, Math.max(query.get(tag) ?? 0, weight));
    }
  }
  add(roleLabel(line.speakerName), 4, true);
  add(profile ?? "", 3, true);
  add(instruction ?? "", 3, true);
  add(line.delivery, 2);
  add(line.text, 1);
  add(others.map(item => item.delivery).join(" "), 1);

  const style = inferStyle([instruction, line.delivery, line.text].join(" "));
  const inferred = style && !query.has(style) ? style : undefined;
  if (inferred) query.set(inferred, 1.5);

  const candidates = voices.filter(voice => speed === undefined || (speed >= voice.speedMin && speed <= voice.speedMax))
    .map(voice => ({ voice, tags: traits([voice.name, voice.description, ...(voice.emotions ?? [])].join(" ")) }));
  const idf = new Map(labels.map(tag => [
    tag, 1 + Math.log((1 + candidates.length) / (1 + candidates.filter(item => item.tags.includes(tag)).length)),
  ]));
  const queryLength = Math.hypot(...Array.from(query, ([tag, weight]) => weight * idf.get(tag)!));
  return candidates.map(({ voice, tags }) => {
    const matched = tags.filter(tag => query.has(tag));
    const product = matched.reduce((sum, tag) => sum + query.get(tag)! * idf.get(tag)! ** 2, 0);
    const length = Math.hypot(...tags.map(tag => idf.get(tag)!));
    const similarity = queryLength && length ? product / (queryLength * length) : 0;
    const conflict = tags.some(tag => vocalIdentity(tag) && !query.has(tag) && query.has(tag === "男声" ? "女声" : "男声"));
    const used = others.some(item => item.catalogVoiceId === voice.catalogVoiceId && playable(item));
    const current = voice.catalogVoiceId === (input.currentVoiceId ?? line.catalogVoiceId);
    const sample = episode.find(item => item.catalogVoiceId === voice.catalogVoiceId && playable(item));
    // Prefer continuity on close matches, but never manufacture a match for an undescribed voice.
    const score = conflict ? -1 : similarity + (used ? 0.12 : 0) + (current && similarity ? 0.02 : 0);
    const direct = matched.filter(tag => tag !== inferred);
    const summary = [
      direct.length ? "匹配" + direct.slice(0, 3).join("、") : "",
      inferred && matched.includes(inferred) ? "语气偏" + inferred : "",
    ].filter(Boolean).join(" · ");
    const reason = (!conflict && summary) || voice.description || "可选音色";
    return { voice, score, reason, sample, used, current };
  }).sort((a, b) => b.score - a.score);
}
