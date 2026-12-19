import { randomUUID } from "node:crypto";
import { z } from "zod";
import { autoBibleSchema, autoEpisodeSchema, autoStageEpisodeNo, type AutoCreationRunView,
  type FrameAsset, type FrameBoard, type FrameShot } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { filmHash } from "@ai-drama/domain";

const id = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const text = (max: number) => z.string().trim().min(1).max(max).refine(v => !v.includes("\0"));
const ids = z.array(id).max(60).refine(list => new Set(list).size === list.length);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const editSchema = z.object({
  version: hash, targetId: id, description: text(500).optional(), locked: z.boolean().optional(),
  assetIds: ids.optional(), imagePrompt: text(1600).optional(), videoPrompt: text(2000).optional(),
  framing: text(20).optional(), angle: text(20).optional(),
}).strict();
export const addSchema = z.object({
  version: hash, name: text(40), description: text(500), kind: z.enum(["location","prop"]), shotIds: ids,
}).strict();
export const adoptSchema = z.object({ version: hash, targetId: id, imageId: z.string().uuid() }).strict();
export const planSchema = z.object({
  version: hash, targetIds: z.array(id).min(1).max(12), mode: z.enum(["missing","single","vision"]),
  prompt: text(1600).optional(), authorApproved: z.literal(true),
}).strict();
export const submitSchema = planSchema.extend({ quoteHash: hash, confirmed: z.literal(true) });
export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const checked = schema.safeParse(input);
  if (!checked.success) invalid("请确认分镜参数、使用权和输入长度后重试。");
  return checked.data;
}
export function invalid(message: string, code = "VALIDATION_ERROR"): never { throw new PersistenceError(code, message); }
export function changed(): never { invalid("分镜、参考图或报价已变化，请刷新后重新确认。", "REVISION_CONFLICT"); }
export function targetOf(board: FrameBoard, targetId: string): FrameShot | FrameAsset {
  const target = board.shots.find(s => s.id === targetId) ?? board.assets.find(a => a.id === targetId);
  if (!target) invalid("未找到本集镜头或素材。", "NOT_FOUND");
  return target;
}

function requireUnique(list: string[]) {
  if (new Set(list).size !== list.length) invalid("分镜素材或镜头编号重复。");
}
function syncLinks(board: FrameBoard) {
  for (const asset of board.assets) asset.shotIds = board.shots.filter(s => s.assetIds.includes(asset.id)).map(s => s.id);
}

/** Stable IDs always refer to the writing schema, not to an actor's name or visual position. */
export function initialBoard(run: AutoCreationRunView, episodeNo: number): FrameBoard {
  const key = run.currentEpisodes["episode:" + episodeNo];
  const current = (name: string | undefined) => run.stages.find(stage => stage.stageKey === name
    && stage.state === "completed" && !stage.supersededBy && !stage.upstreamChanged);
  const bible = autoBibleSchema.strip().safeParse(current("bible")?.output);
  const stage = current(key);
  const episode = autoEpisodeSchema(run.episodeCount).strip().safeParse(stage?.output);
  if (!key || !stage || !["episode","revise"].includes(stage.kind) || autoStageEpisodeNo(key) !== episodeNo
    || run.state !== "completed" || run.packageStatus !== "ready" || !bible.success || !episode.success || episode.data.episodeNo !== episodeNo)
    invalid("本集编剧稿未完成或已更新，请返回剧本页面。", "AUTO_STORYBOARD_SOURCE_NOT_READY");
  const { scenes, title } = episode.data;
  const { characters, locations, props } = bible.data;
  const asset = (id: string, kind: FrameAsset["kind"], name: string, description: string): FrameAsset =>
    ({ id, kind, name, description, locked: false, images: [], adoptedId: null, shotIds: [] });
  const cast = characters.filter(c => c.presence === "on_screen" && scenes.some(s => s.characterIds.includes(c.id)));
  const assets = [
    ...cast.map(c => asset(c.id, "character", c.name, c.identity)),
    ...locations.filter(l => scenes.some(s => s.locationId === l.id)).map(l => asset(l.id, "location", l.name, l.layout + "。" + l.productionNotes)),
    ...props.map(p => asset(p.id, "prop", p.name, p.purpose + "。" + p.change)),
  ];
  requireUnique(assets.map(a => a.id));
  const shots: FrameShot[] = [];
  const style = /画面比例9:16。(?: 风格：(.+)。)?$/u.exec(run.idea)?.[1] ?? "";
  for (const scene of scenes) {
    const place = locations.find(l => l.id === scene.locationId);
    if (!place || scene.characterIds.some(id => !characters.some(c => c.id === id))) invalid("剧本引用了未知角色或场景。");
    const location = [place.name, place.intExt === "EXT" ? "外景" : "内景", scene.timeOfDay].join(" · ");
    const names = scene.characterIds.filter(id => cast.some(c => c.id === id));
    requireUnique(names);
    for (const shot of scene.shots) {
      const needed = [scene.action, shot.description, ...scene.assetNeeds].join("\n");
      const propIds = props.filter(p => needed.includes(p.name)).map(p => p.id);
      shots.push({ id: "s" + scene.sceneNo + "-" + shot.shotNo, number: String(shots.length + 1).padStart(2, "0"),
        sceneNo: scene.sceneNo, framing: shot.framing, angle: "平视", seconds: shot.seconds, description: shot.description,
        action: scene.action, location,
        dialogue: scene.dialogue.map(d => (characters.find(c => c.id === d.characterId)?.name ?? d.characterId) + "：" + d.line),
        assetIds: [...names, place.id, ...propIds], images: [], adoptedId: null,
        imagePrompt: [style, location, shot.description, "取动作开始时的画面，保持人物站位和光线连贯，不加字幕、水印。"].filter(Boolean).join("。"),
        videoPrompt: "",
      });
    }
  }
  requireUnique(shots.map(s => s.id));
  const version = filmHash({ project: run.projectId, run: run.runId, key, bible: bible.data, episode: episode.data, style });
  const board: FrameBoard = { version, projectTitle: bible.data.title,
    episodeNumbers: Object.keys(run.currentEpisodes).filter(k => /^episode:[1-6]$/.test(k)).map(k => Number(k.slice(8))).sort(),
    title, episodeNo, assets, shots, pending: [], issues: [], blocker: null };
  syncLinks(board);
  return board;
}

export function editBoard(board: FrameBoard, edit: z.infer<typeof editSchema>) {
  const target = targetOf(board, edit.targetId);
  if ("kind" in target) {
    if (edit.assetIds || edit.imagePrompt || edit.videoPrompt || edit.framing || edit.angle) invalid("素材不支持这些镜头设置。");
    if (edit.description) target.description = edit.description;
    if (edit.locked !== undefined) {
      if (edit.locked && !target.adoptedId) invalid("请先采用参考图，再锁定。");
      target.locked = edit.locked;
    }
    return;
  }
  if (edit.locked !== undefined || (edit.description?.length ?? 0) > 120) invalid("请检查镜头描述和锁定设置。");
  if (edit.assetIds) {
    if (!edit.assetIds.every(id => board.assets.some(a => a.id === id))) invalid("引用了本集以外的素材。");
    target.assetIds = edit.assetIds;
    syncLinks(board);
  }
  if (edit.imagePrompt) target.imagePrompt = edit.imagePrompt;
  if (edit.description) target.description = edit.description;
  if (edit.framing) target.framing = edit.framing;
  if (edit.angle) target.angle = edit.angle;
  if (edit.videoPrompt) {
    if (!target.adoptedId) invalid("请先采用首帧，再保存视频提示词。");
    target.videoPrompt = edit.videoPrompt;
  }
}

export function addAsset(board: FrameBoard, input: z.infer<typeof addSchema>) {
  if (board.assets.length >= 48 || !input.shotIds.every(id => board.shots.some(s => s.id === id))) invalid("素材过多或关联镜头无效。");
  const id = "custom-" + randomUUID();
  board.assets.push({ id, kind: input.kind, name: input.name, description: input.description, images: [], adoptedId: null, locked: false, shotIds: input.shotIds });
  for (const shot of board.shots) if (input.shotIds.includes(shot.id)) shot.assetIds.push(id);
}
