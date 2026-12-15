"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { projectEpisodeNumbers, type EpisodeRecord, type ProjectRecord } from "../lib/project-base";
import { writingStatus } from "./workbench-writing";
import { ProjectCostSummary } from "./project-cost-summary";

export type WorkbenchFocus =
  | { kind: "story" }
  | { kind: "script"; episodeNo: number }
  | { kind: "episode-compose"; episodeNo: number }
  | { kind: "character"; characterId?: string }
  | { kind: "location" }
  | { kind: "scene"; episodeNo: number; sceneId: string }
  | { kind: "shot"; episodeNo: number; sceneId: string; shotId: string };

export function WorkbenchBadge({ status }: { status?: string | null }) {
  return <span className="wb-badge" data-status={status}>{status ? writingStatus(status) : "待写入"}</span>;
}

const paths = {
  back: "m15 18-6-6 6-6", chevron: "m6 9 6 6 6-6", close: "m6 6 12 12M18 6 6 18",
  menu: "M3 6h18M3 12h18M3 18h18", tasks: "M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  panel: "M3 4h18v16H3zM15 4v16", modes: "M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3",
} as const;

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" className="wb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function DirectoryItem(props: { label: string; detail?: string; current?: boolean; disabled?: boolean; onClick: () => void; badge?: ReactNode }) {
  const description = useId();
  return <button className="wb-dir-item" type="button" disabled={props.disabled}
    aria-label={props.label} aria-describedby={props.detail || props.badge ? description : undefined}
    aria-current={props.current ? "page" : undefined} onClick={props.onClick}>
    <span>{props.label}</span>
    <span className="wb-dir-description" id={description}>
      {props.detail && <small>{props.detail}</small>}{props.badge && <span className="wb-dir-badge">{props.badge}</span>}
    </span>
  </button>;
}

function WorkModes({ projectId }: { projectId: string }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (ref.current?.open && event.target instanceof Node && !ref.current.contains(event.target)) ref.current.open = false;
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);
  return <details className="wb-modes" ref={ref}
    onKeyDown={event => { if (event.key === "Escape" && ref.current?.open) { ref.current.open = false; ref.current.querySelector("summary")?.focus(); } }}>
    <summary className="wb-ctl" aria-label="其他工作方式"><Icon name="modes"/><span className="wb-control-label">其他工作方式</span><span className="wb-control-label"><Icon name="chevron"/></span></summary>
    <div className="wb-modes-menu">
      <a href={`/projects/${projectId}/film`}>自动制作</a>
      <a href={`/projects/${projectId}/script`}>剧本工作台</a>
      <a href={`/projects/${projectId}/create`}>新手模式</a>
    </div>
  </details>;
}

interface WorkbenchFrameProps {
  projectId: string;
  project: ProjectRecord | null;
  episodes: EpisodeRecord[];
  storyStatus?: string;
  storyReady: boolean;
  focus: WorkbenchFocus;
  focusLabel: string;
  saveState: string;
  characters: string;
  locations: string;
  activeTasks: number;
  inspectVisible: boolean;
  wide: boolean;
  loading: boolean;
  error: string | null;
  refreshFailed: boolean;
  refreshPaused: boolean;
  onRetry: () => void;
  onTasks: () => void;
  onInspect: () => void;
  onChoose: (focus: WorkbenchFocus) => void;
  children: ReactNode;
}

export function WorkbenchFrame(props: WorkbenchFrameProps) {
  const [drawer, setDrawer] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const previouslyOpen = useRef(false);
  const panelId = useId();
  const { project, focus } = props;
  const numbers = project ? projectEpisodeNumbers(project) : [];
  const episode = "episodeNo" in focus ? props.episodes.find(row => row.episodeNo === focus.episodeNo) : null;
  const writing = focus.kind === "story" || focus.kind === "script";
  const saveBadge = <span className="wb-save" data-state={props.saveState} role="status">{props.saveState}</span>;
  const status = focus.kind === "story" ? props.storyStatus : episode?.currentScriptReviewStatus;
  useModalKeyboard(drawer, panel, () => setDrawer(false));
  useEffect(() => {
    if (drawer) {
      previouslyOpen.current = true;
      close.current?.focus();
      if (typeof window.matchMedia !== "function") return;
      const desktop = window.matchMedia("(min-width: 1024px)");
      const resize = () => { if (desktop.matches) setDrawer(false); };
      desktop.addEventListener("change", resize);
      return () => desktop.removeEventListener("change", resize);
    }
    if (previouslyOpen.current) {
      trigger.current?.focus();
      previouslyOpen.current = false;
    }
  }, [drawer]);
  function choose(next: WorkbenchFocus) {
    setDrawer(false);
    props.onChoose(next);
  }
  return <div className="wb-frame" data-writing={writing || undefined}>
    <header className="wb-title">
      <a href="/studio" className="wb-back"><Icon name="back"/>我的作品</a>
      {project && <>
        <div className="wb-name"><h1>{project.title}</h1><span className="wb-title-note"><Icon name="lock"/>标题和梗概创建后不可修改</span></div>
        <p className="wb-premise">{project.premise}</p>
        <div className="wb-meta">
          <span>{project.writingMode === "series" ? "系列剧" : "短剧"}</span><span>本作品共 {numbers.length} 集</span>
          {project.targetEpisodeSeconds && <span>每集约 {project.targetEpisodeSeconds} 秒</span>}
          {!props.wide && saveBadge}
        </div>
        <div className="wb-cost"><ProjectCostSummary projectId={project.id} closedLabel="查看已记录成本"/></div>
      </>}
    </header>
    {project && <div className="wb-tools">
      {props.wide && saveBadge}
      <button ref={trigger} className="wb-ctl wb-location" type="button" aria-label="打开作品目录" aria-controls={panelId}
        aria-haspopup="dialog" aria-expanded={drawer} onClick={() => setDrawer(true)}>
        <Icon name="menu"/><span className="wb-location-text">{focus.kind === "script" && episode ? `第 ${episode.episodeNo} 集 · ${episode.title}` : props.focusLabel}</span>
        {writing && <WorkbenchBadge status={status}/>}<Icon name="chevron"/>
      </button>
      <WorkModes projectId={project.id}/>
      <button type="button" className="wb-ctl wb-tasks" aria-label={props.activeTasks ? `任务，${props.activeTasks} 个进行中` : "任务"} onClick={props.onTasks}>
        <Icon name="tasks"/><span className="wb-control-label">任务</span>{props.activeTasks > 0 && <span className="wb-count">{props.activeTasks}</span>}
      </button>
      <button type="button" className="wb-ctl wb-inspect" aria-label="检查" title={props.inspectVisible ? "收起检查面板" : "展开检查面板"} aria-expanded={props.inspectVisible} onClick={props.onInspect}><Icon name="panel"/></button>
    </div>}
    {props.loading && <div className="wb-loading" role="status"><span>正在读取作品</span><div aria-hidden="true"/><div aria-hidden="true"/></div>}
    {props.error && <div className="wb-message wb-error" role="alert"><strong>作品读取失败</strong><span>{props.error}</span><button type="button" className="wb-ctl" onClick={props.onRetry}>重新读取</button></div>}
    {props.refreshFailed && project && <div className="wb-message wb-warning" role="alert"><span>刷新失败，当前显示上次读取的内容。你可以继续编辑。</span>{props.refreshPaused && <button type="button" className="wb-ctl" onClick={props.onRetry}>重新读取</button>}</div>}
    {project && <div className="wb-body">
      <div ref={panel} id={panelId} className="wb-directory" data-open={drawer || undefined} role={drawer ? "dialog" : undefined} aria-modal={drawer || undefined} aria-label={drawer ? "作品目录" : undefined}>
        {drawer && <><div className="wb-scrim" aria-hidden="true" onClick={() => setDrawer(false)} /><div className="wb-sheet-header"><strong>作品目录</strong><button ref={close} type="button" className="wb-ctl" aria-label="关闭目录" onClick={() => setDrawer(false)}><Icon name="close"/></button></div></>}
        <nav aria-label="创作步骤">
          <h2>故事与剧本</h2>
          <DirectoryItem label="故事" current={focus.kind === "story"} badge={<WorkbenchBadge status={props.storyStatus}/>} onClick={() => choose({kind:"story"})}/>
          {numbers.map(no => {
            const item = props.episodes.find(row => row.episodeNo === no);
            const locked = !props.storyReady;
            return <DirectoryItem key={no} label={`第 ${no} 集`} current={focus.kind === "script" && focus.episodeNo === no}
              disabled={locked || !item} detail={locked ? "故事通过后可写" : item?.title || "等待创建本集"}
              badge={locked ? <Icon name="lock"/> : <WorkbenchBadge status={item?.currentScriptReviewStatus}/>}
              onClick={() => choose({kind:"script", episodeNo:no})}/>;
          })}
          <h2>角色与场地</h2>
          <DirectoryItem label="角色" current={focus.kind === "character"} badge={<span className="wb-badge">{props.characters}</span>} onClick={() => choose({kind:"character"})}/>
          <DirectoryItem label="场地" current={focus.kind === "location"} badge={<span className="wb-badge">{props.locations}</span>} onClick={() => choose({kind:"location"})}/>
          <h2>分镜</h2><p>在各集剧本里进入场景和镜头。</p>
          {props.episodes.length > 0 && <><h2>合成与导出</h2>
            {numbers.filter(no => props.episodes.some(item => item.episodeNo === no)).map(no =>
              <DirectoryItem key={no} label={`多镜编排 · 第 ${no} 集`} current={focus.kind === "episode-compose" && focus.episodeNo === no}
                onClick={() => choose({kind:"episode-compose",episodeNo:no})}/>)}</>}
        </nav>
      </div>
      <section className="wb-content">{props.children}
        {writing && <details className="wb-mobile-premise"><summary>梗概 <small>创建后不可修改</small></summary><p>{project.premise || "暂无梗概"}</p><ProjectCostSummary projectId={project.id} closedLabel="查看已记录成本"/></details>}
      </section>
    </div>}
  </div>;
}
