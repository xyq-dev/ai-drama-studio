import {
  autoBibleSchema, autoEpisodeSchema, autoStageEpisodeNo,
  type AutoBible, type AutoCreationRunView, type AutoEpisode,
} from "@ai-drama/contracts";
import { stageOf } from "./auto-creation-client";
import { clock, padded } from "./film-auto-workbench";

export const WRITING_PLAN_NOTICE = "分镜与提示词由本次编剧稿整理，尚未生成画面或校验实际首帧。正式制作时需结合首帧核对视频提示词。";

function episodePlan(episode: AutoEpisode, bible: AutoBible, style: string) {
  const { episodeNo, title, scenes } = episode;
  const cast = new Map(bible.characters.map(person => [person.id, person]));
  const name = (id: string) => cast.get(id)?.name ?? id;
  const locations = new Map(bible.locations.map(place => [place.id, place]));

  // Keep the handoff identical to domain.formatAutoEpisode. The domain root requires node:crypto.
  const lines = [`第 ${episodeNo} 集\u3000${title}`, ""];
  let seconds = 0;
  let sequence = 0;
  const shots = scenes.flatMap(scene => {
    const place = locations.get(scene.locationId);
    const setting = [place?.intExt === "EXT" ? "外景" : "内景", place?.name ?? scene.locationId, scene.timeOfDay];
    const dialogue = scene.dialogue.map(line => `${name(line.characterId)}${line.delivery ? `（${line.delivery}）` : ""}：${line.line}`);
    lines.push(`场 ${scene.sceneNo}\u3000${setting.join("\u3000")}`, `出场：${scene.characterIds.map(name).join("、")}`, `△ ${scene.action}`, ...dialogue);
    if (scene.sound.trim()) lines.push(`【声音】${scene.sound}`);
    lines.push(`镜头设计：${scene.shots.map(shot => `${shot.shotNo}. ${shot.framing}·${shot.description}（约 ${shot.seconds} 秒）`).join("；")}`);
    if (scene.assetNeeds.length) lines.push(`素材需求：${scene.assetNeeds.join("、")}`);
    lines.push("");

    const people = scene.characterIds.flatMap(id => {
      const person = cast.get(id);
      return person?.presence === "on_screen" ? [`${person.name}（${person.identity}）`] : [];
    });
    const location = setting.join(" · ");
    const context = [style, location, place?.layout, people.length && `本场人物参考为${people.join("、")}，按镜头内容取景`].filter(Boolean).join("。");
    return scene.shots.map((shot, index) => {
      const previous = scene.shots[index - 1];
      const continuity = previous ? `承接上镜「${previous.description}」，保持人物站位、视线与道具位置连贯。` : "建立本场空间关系。";
      const start = seconds;
      seconds += shot.seconds;
      const number = padded(++sequence);
      const timing = `${clock(start * 1000)}–${clock(seconds * 1000)}`;
      return {
        number, timing, location, scene, dialogue, shot,
        image: `${context}。${shot.framing}，取「${shot.description}」的起始画面。${continuity}不添加字幕或水印。`,
        video: `${context}。以核对后的首帧起拍，${shot.seconds} 秒，${shot.framing}。${continuity}本场动作参考「${scene.action}」，本镜仅表现「${shot.description}」。保持单镜连续，不添加字幕或水印。`,
      };
    });
  });
  lines.push(`交接事实：${episode.handoffFacts.join("；")}`);
  const script = lines.join("\n");
  const speakers = new Set(scenes.flatMap(scene => scene.dialogue.map(line => line.characterId)));
  const voices = bible.characters.filter(person => speakers.has(person.id)).map(person => `${person.name} · ${person.voice}`);
  const text = [
    "【AI 自动创作草稿 · 未经人工审核不得发布】", WRITING_PLAN_NOTICE, "", script, "",
    ...(voices.length ? ["【配音参考】", ...voices, ""] : []),
    `【分镜与提示词草案 · 共 ${shots.length} 镜 · 预计 ${seconds} 秒】`,
    ...shots.flatMap(item => ["", `镜头 ${item.number} · 第 ${item.scene.sceneNo} 场 · ${item.timing} · ${item.shot.framing} · ${item.shot.description}`,
      `【画面提示词】${item.image}`, `【视频提示词】${item.video}`]),
  ].join("\n");
  return { episodeNo, title, shots, seconds, sceneCount: scenes.length, script, voices, text,
    characters: bible.characters.filter(person => person.presence === "on_screen") };
}

export function filmWritingPlans(run: AutoCreationRunView) {
  if (run.packageStatus !== "ready" || run.state !== "completed") return [];
  const source = stageOf(run, "bible");
  if (source?.state !== "completed" || source.upstreamChanged || source.supersededBy) return [];
  const bible = autoBibleSchema.strip().safeParse(source.output);
  if (!bible.success) return [];
  // Only use the settings suffix written by writingRequest, never the story idea as a visual prompt.
  const style = /画面比例9:16。(?: 风格：(.+)。)?$/u.exec(run.idea);
  const look = style ? ["9:16 竖屏", style[1]].filter(Boolean).join("，") : "";
  const schema = autoEpisodeSchema(run.episodeCount).strip();
  return Object.entries(run.currentEpisodes).flatMap(([key, version]) => {
    const stage = stageOf(run, version);
    if (stage?.state !== "completed" || stage.supersededBy || stage.upstreamChanged
      || (stage.kind !== "episode" && stage.kind !== "revise")) return [];
    const result = schema.safeParse(stage.output);
    if (!result.success || key !== `episode:${result.data.episodeNo}` || autoStageEpisodeNo(version) !== result.data.episodeNo) return [];
    return [episodePlan(result.data, bible.data, look)];
  }).sort((a, b) => a.episodeNo - b.episodeNo);
}

export type FilmWritingEpisode = ReturnType<typeof episodePlan>;
