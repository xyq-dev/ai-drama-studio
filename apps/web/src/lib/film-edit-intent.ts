import type { FilmEditShot, FilmShot } from "@ai-drama/contracts";
import { defaults, type EditLocks, type EditPatch, type EditTrack } from "./film-edit-plan";
import { classifyLocally } from "./film-edit-intent-model";

export type EditScope = "本集" | "本场" | "当前镜头";
export type IntentContext = {
  shots: FilmShot[]; currentId: string; scope: EditScope; referenceId?: string;
  characters: { id: string; name: string }[]; locks: EditLocks;
};
type Result = { error: string } | { ids: string[]; patch: EditPatch; label: string; mode: string };

export function inScope({ shots, currentId, scope }: Pick<IntentContext, "shots" | "currentId" | "scope">) {
  const current = shots.find(shot => shot.shotId === currentId);
  if (!current) return [];
  return shots.filter(shot => scope === "本集" || (scope === "本场" ? shot.sceneId === current.sceneId : shot.shotId === currentId));
}

// Resolve identity and scope ourselves. Never ask the language model for shot IDs or parameter values.
function resolve(text: string, context: IntentContext): { error: string } | { ids: string[]; clauses: string[] } {
  const { shots, currentId, referenceId, characters } = context;
  const current = shots.find(shot => shot.shotId === currentId);
  let targets = inScope(context);
  if (!current || !targets.length) return { error: "请选择要剪辑的镜头。" };
  let input = text.normalize("NFKC").replace(/[ \t]/g, "").trim();
  const sceneIds = [...new Set(shots.map(shot => shot.sceneId))];
  const scene = input.match(/^第(\d+)场/);
  const sceneId = scene ? sceneIds[Number(scene[1]) - 1] : current.sceneId;
  if (scene) {
    targets = targets.filter(s => s.sceneId === sceneId);
    input = input.slice(scene[0].length);
  }
  const ref = input.match(/^(?:@?镜头(\d+)|第(\d+)镜(?:头)?)/);
  if (ref) {
    const shot = shots.filter(s => s.sceneId === sceneId)[Number(ref[1] ?? ref[2]) - 1];
    targets = targets.filter(s => s === shot);
    input = input.slice(ref[0].length);
  }
  if (referenceId) targets = targets.filter(s => s.shotId === referenceId);
  if (!targets.length) return { error: "镜头不存在或超出剪辑范围，请重新引用镜头。" };
  if (/@|镜头\d|第.+[镜场集]|本集|全剧|全部|所有/.test(input)) return { error: "请用上方的剪辑范围，每次只引用一个镜头。" };

  const named = characters.filter(c => c.name && input.includes(c.name)).sort((a, b) => b.name.length - a.name.length);
  for (const { id, name } of named) {
    if (!input.includes(name)) continue;
    targets = targets.filter(s => s.characterIds.includes(id) || s.dialogue.some(d => d.characterId === id)
      || s.title.includes(name) || s.action.includes(name));
    input = input.replaceAll(name, "");
  }
  // A timing phrase identifies a shot, never a guessed offset within the clip.
  const when = input.match(/^([^,。\n]{1,24}?)(?:的时候|(?<!同)时)/);
  if (when) {
    const action = when[1]!;
    targets = targets.filter(s => [s.title, s.action, s.environment, ...s.dialogue.map(d => d.text)].some(t => t.includes(action)));
    input = input.slice(when[0].length);
  }
  if (!targets.length) return { error: "范围内未找到符合角色或动作的镜头，请直接引用镜头。" };
  return { ids: targets.map(s => s.shotId), clauses: input.split(/[,;。!、\n]|并且|同时/).filter(Boolean) };
}

type Change = Partial<FilmEditShot>;
type Command = { title: string; match: RegExp; change: (shot: FilmEditShot) => Change };
const command = (title: string, match: RegExp, patch: Change): Command => ({ title, match, change: () => patch });
const commands: Command[] = [
  command("白字描边", /^(?:开启|显示|添加|打开)?(?:自动)?字幕$|^(?:字幕)?白字(?:描边)?(?:字幕)?$/, { subtitle: "white" }),
  command("黄色字幕", /^(?:字幕)?黄(?:色|字)(?:字幕|描边)?$/, { subtitle: "yellow" }),
  command("关闭字幕", /^(?:关闭|关掉|隐藏|去掉)(?:自动)?字幕$/, { subtitle: "none" }),
  command("柔和叠化", /^(?:柔和)?(?:叠化|交叉淡化)(?:转场)?$/, { transition: "dissolve" }),
  command("淡入", /^淡入(?:转场)?$/, { transition: "fade" }),
  command("硬切", /^(?:硬切|关闭转场|去掉转场)$/, { transition: "cut" }),
  command("缓推", /^(?:镜头|画面)?(?:缓推|慢推|缓慢推进)$/, { pushIn: true }),
  command("关闭缓推", /^关闭缓推$/, { pushIn: false }),
  command("开启对白避让", /^(?:开启)?(?:对白避让|音乐避让对白)$/, { ducking: true }),
  command("关闭对白避让", /^关闭对白避让$/, { ducking: false }),
  { title: "对白更清晰", match: /^(?:对白|台词|人声|配音)(?:更)?(?:清晰|突出|清楚)(?:一点)?$|^突出(?:对白|人声|台词)$/,
    change: s => ({ voiceGain: Math.min(200, s.voiceGain + 15), ducking: true }) },
  { title: "雨夜回声", match: /^(?:配乐|音乐)?雨夜回声$/, change: s => ({ music: "night", musicGain: s.musicGain || 100 }) },
  { title: "晨光序曲", match: /^(?:配乐|音乐)?晨光序曲$/, change: s => ({ music: "day", musicGain: s.musicGain || 100 }) },
  { title: "自动配乐", match: /^自动(?:匹配)?(?:配乐|音乐|背景音乐)$/, change: s => ({ music: "auto", musicGain: s.musicGain || 100 }) },
];

const effects = {
  雨声: "rain", 车流声: "traffic", 风声: "wind", 水声: "water", 室内声: "room", 脚步声: "steps", 刹车声: "brake", 敲门声: "knock",
} as const;
for (const [name, effect] of Object.entries(effects)) {
  commands.push({ title: "添加" + name, match: new RegExp("^(?:加上|加入|添加|播放|开启|打开)" + name + "$"),
    change: s => ({ sfx: effect, sfxGain: s.sfxGain || 100 }) });
}
const audio = [
  ["音乐", "musicGain", /背景音乐|配乐|音乐|BGM/i],
  ["对白", "voiceGain", /对白|配音|人声|台词/],
  ["音效", "sfxGain", /场景音效|环境音|音效/],
  ...Object.keys(effects).map(name => [name, "sfxGain", new RegExp(name)] as const),
] as const;
const volumes = [
  ["调低", /调低|压低|降低|减小|小一点|轻一点|调小/, (gain: number) => Math.round(gain * .65)],
  ["调高", /调高|提高|增强|增大|大一点|调大|放大/, (gain: number) => Math.min(200, gain + 20)],
  ["关闭", /关闭|去掉|关掉|静音/, () => 0],
  ["开启", /开启|打开|恢复/, () => 100],
] as const;
for (const [name, key, subject] of audio) {
  const sfx = effects[name as keyof typeof effects];
  for (const [action, match, adjust] of volumes) {
    if (sfx && action === "开启") continue;
    const noun = "(?:" + subject.source + ")", verb = "(?:" + match.source + ")";
    commands.push({ title: action + name, match: new RegExp("^(" + noun + verb + "|" + verb + noun + ")$", "i"),
      change: s => ({ [key]: adjust(s[key]), ...(sfx && action !== "关闭" ? { sfx } : {}) }) });
  }
}

function parse(clause: string): Command | undefined {
  const text = clause.replace(/^(?:请|帮我|把|让|将|给|的)+/, "").replace(/改成|换成|设为|设置为|音量|的/g, "");
  const value = text.match(/^(.*?)(?:调到|调至)?(\d+)%$/);
  if (value) {
    const track = audio.find(([, , subject]) => value[1]?.match(subject)?.[0] === value[1]);
    if (!track || Number(value[2]) > 200) return;
    const [name, key] = track;
    const sfx = effects[name as keyof typeof effects];
    return command(name + value[2] + "%", /^$/, { [key]: Number(value[2]), ...(sfx ? { sfx } : {}) });
  }
  return commands.find(c => c.match.test(text));
}

const tracks = {
  video: ["transition", "pushIn"], subtitle: ["subtitle"], voice: ["voiceGain"],
  music: ["music", "musicGain", "ducking"], sfx: ["sfx", "sfxGain", "ducking"],
} as const;
const trackNames = { video: "画面", subtitle: "字幕", voice: "配音", music: "音乐", sfx: "音效" };

export async function editIntent(text: string, context: IntentContext, signal: AbortSignal): Promise<Result> {
  if (text.length > 300) return { error: "剪辑要求最多 300 个字，请分次调整。" };
  const target = resolve(text, context);
  if ("error" in target) return target;
  const { ids, clauses } = target;
  if (!clauses.length) return text.trim() ? { error: "请补充引用镜头的剪辑要求。" } :
    { ids, patch: {}, mode: "", label: "按当前设置预览" };
  if (clauses.length > 8) return { error: "每次最多 8 项要求，请分次调整。" };
  const rules = clauses.map(parse);
  if (clauses.some((c, i) => /\d|%/.test(c) && !rules[i])) return { error: "请用 0%–200% 指定音量，例如「音乐调到 60%」。" };
  const classified = clauses.some(c => /\d/.test(c)) ? undefined :
    await classifyLocally(clauses, commands.map(c => c.title), signal);
  const local = classified?.map(title => commands.find(c => c.title === title));
  const useModel = local?.every((c, i) => c && (!rules[i] || rules[i] === c));
  const selected = useModel && local ? local : rules;
  const actions: Command[] = [];
  for (const [index, action] of selected.entries()) {
    if (!action) return { error: "未识别「" + clauses[index]?.slice(0, 24) + "」，请参考常用指令。" };
    actions.push(action);
  }
  const mode = useModel ? "端侧模型" : "本地规则匹配";
  const patch = (shot: FilmEditShot) => Object.assign({}, ...actions.map(action => action.change(shot))) as Change;
  const fields = new Set<string>();
  const sample = defaults(ids[0]!);
  for (const action of actions) {
    for (const key of Object.keys(action.change(sample))) {
      if (fields.has(key)) return { error: "同一参数只需设置一次，请合并重复要求。" };
      fields.add(key);
    }
  }
  for (const track of Object.keys(tracks) as EditTrack[]) {
    if (context.locks[track] && tracks[track].some(key => fields.has(key))) return { error: trackNames[track] + "轨道已锁定，请先解锁或修改要求。" };
  }
  return { ids, patch, mode, label: mode + " · " + actions.map(a => a.title).join("、") + "（" + ids.length + " 镜）" };
}
