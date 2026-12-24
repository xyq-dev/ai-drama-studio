import { useRef, type ReactNode } from "react";
import { autoEpisodeSchema, autoStageRound, type AutoBible, type AutoCreationRunView, type AutoRevision } from "@ai-drama/contracts";
import { AutoCreationClient } from "../lib/auto-creation-client";
import { BoardIcon } from "./board-navigation";
import nav from "./storyboard-header.module.css";
import css from "./film-writing-review.module.css";

const writer = new AutoCreationClient();

function Menu({ label, children }: { label: string; children: ReactNode }) {
  return <details className={nav.menu}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
    onKeyDown={e => {
      if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); }
    }}>
    <summary><span title={label}>{label}</span><BoardIcon name="down" size={16} /></summary>
    <nav aria-label={label + "菜单"} onClick={e => { e.currentTarget.closest("details")!.open = false; }}>{children}</nav>
  </details>;
}

export function ReviewHeader({ title, run, episode, shot, character, bible, onFlow }: {
  title: string; run: AutoCreationRunView; episode: number; shot: string; character?: string; bible: AutoBible; onFlow: () => void;
}) {
  const { projectId, runId } = run;
  const history = useRef<HTMLDialogElement>(null);
  const root = `/projects/${projectId}`;
  const script = `${root}/film?view=script&writing=${runId}`;
  const board = `${root}/storyboard?writing=${runId}&episode=${episode}&shot=${shot}`;
  const links = <>
    <a href={script} aria-current="page">剧本</a>
    {character && <a href={`${board}&character=${character}`}>角色</a>}
    <a href={board}>分镜图</a>
    <a href={root + "/board?view=dubbing"}>配音</a>
    <a href={root + "/film?view=delivery"}>成片</a>
  </>;
  const schema = autoEpisodeSchema(run.episodeCount).strip();
  const versions = run.stages.flatMap(stage => {
    if (stage.state !== "completed" || (stage.kind !== "episode" && stage.kind !== "revise")) return [];
    const parsed = schema.safeParse(stage.output);
    if (!parsed.success || parsed.data.episodeNo !== episode) return [];
    const changes = stage.kind === "revise" ? (stage.output as AutoRevision).changes : [];
    return [{ draft: parsed.data, changes, key: stage.stageKey, round: autoStageRound(stage.stageKey) ?? 0 }];
  }).sort((a, b) => b.round - a.round);
  return <>
    <header className={`${nav.head} ${css.header}`} aria-label="工作区页眉">
      <div className={nav.identity}>
        <a className={nav.brand} href="/studio" aria-label="红果创作，返回我的作品">
          <span><BoardIcon name="play" size={17} /></span><strong>红果创作</strong>
        </a>
        <Menu label={title || "当前作品"}>
          <button type="button" onClick={onFlow}>创作流程</button>
          <a href="/studio">我的作品</a>
          <a href="/account">我的账号</a>
          <div className={nav.mobile}>{links}</div>
        </Menu>
      </div>
      <nav className={nav.tabs} aria-label="创作导航">{links}</nav>
      <div className={css.tools}>
        <button type="button" onClick={() => history.current?.showModal()}>版本记录</button>
        <Menu label="导出剧本">
          <a download href={writer.packageUrl(projectId, runId, "markdown")}>下载剧本</a>
          <a download href={writer.packageUrl(projectId, runId, "json")}>下载 JSON</a>
        </Menu>
      </div>
    </header>
    <dialog ref={history} className={css.history} aria-label="版本记录">
      <div className={css.row}>
        <h2>第 {episode} 集 · 版本记录</h2>
        <button type="button" aria-label="关闭版本记录" onClick={() => history.current?.close()}><BoardIcon name="close" /></button>
      </div>
      {versions.map(({ draft, key, changes, round }) => <details key={key}>
        <summary>{round ? `第 ${round} 轮修改稿` : "初稿"} · {draft.title}
          {run.currentEpisodes[`episode:${episode}`] === key && <strong>（当前）</strong>}
        </summary>
        {changes?.map(({ change }, i) => <p className={css.update} key={i}>{change}</p>)}
        {draft.scenes.map(scene => <section key={scene.sceneNo}>
          <h3>第 {scene.sceneNo} 场 · {bible.locations.find(p => p.id === scene.locationId)?.name} · {scene.timeOfDay}</h3>
          <p>{scene.action}</p>
          {scene.dialogue.map((line, i) => <p key={i}>{bible.characters.find(p => p.id === line.characterId)?.name}
            {line.delivery && `（${line.delivery}）`}：{line.line}</p>)}
          {scene.sound && <p>【声音】{scene.sound}</p>}
        </section>)}
      </details>)}
    </dialog>
  </>;
}
