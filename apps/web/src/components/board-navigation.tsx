import { useEffect, useRef, useState, type ReactNode } from "react";
import { assetContentUrl, type BoardShot } from "../lib/creator-board";
import { useModalKeyboard } from "../lib/modal-keyboard";
import styles from "./creator-shot-board.module.css";

const PATHS = {
  wave: "M3 10v4m4-9v14m5-17v20m5-16v12m4-8v4",
  reset: "M3 4v6h6M3.5 10a9 9 0 1 1 1.7 8",
  headphone: "M3 16v-4a9 9 0 1 1 18 0v4M3 14h5v7H5a2 2 0 0 1-2-2Zm18 0h-5v7h3a2 2 0 0 0 2-2Z",
  upload: "M12 16V3m-6 6 6-6 6 6M3 16v5h18v-5",
  volume: "M3 9h4l5-5v16l-5-5H3ZM16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12",
  spark: "m10 3 2.2 6.8L19 12l-6.8 2.2L10 21l-2.2-6.8L1 12l6.8-2.2ZM20 1v6m-3-3h6",
  check: "m4 12 5 5L20 6",
  close: "M5 5l14 14M5 19 19 5",
  down: "m6 9 6 6 6-6",
  download: "M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5",
  image: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 3 3 5-6 5 5M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0",
  video: "M3 3h18v18H3ZM7 3v18M17 3v18M3 12h18M3 7h4m10 0h4M3 17h4m10 0h4",
  mic: "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1m-7 8v4",
  expand: "M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5",
  left: "m15 6-6 6 6 6",
  right: "m9 6 6 6-6 6",
  copy: "M9 3h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V5q0-2 2-2ZM3 8v11q0 2 2 2h11",
  edit: "M4 16 17 3l4 4-13 13-5 1zM14 6l4 4",
  sliders: "M3 7h4m6 0h8M7 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 17h8m6 0h4m-10 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  play: "M6 3v18l15-9z",
  pause: "M6 4h4v16H6zM14 4h4v16h-4z",
};

export function BoardIcon({ name, size = 20 }: { name: keyof typeof PATHS; size?: number }) {
  const solid = name === "play" || name === "pause";
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={solid ? "currentColor" : "none"} stroke="currentColor"
    strokeWidth={solid ? 0 : 1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

export type BoardView = "script" | "cast" | "shots" | "dubbing";

export function BoardHeader({ projectId, title, view, onView, actions }: {
  projectId: string; title: string; view: BoardView; onView: (view: BoardView) => void; actions: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: Event) => {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);
  return <header className={styles.header} aria-label="工作区页眉">
    <div className={styles.identity}>
      <a className={styles.brand} href="/studio" aria-label="红果创作，返回我的作品"><span><BoardIcon name="play" size={17} /></span>红果创作</a>
      <details ref={menu} className={styles.menu} onKeyDown={(event) => {
        if (event.key === "Escape" && menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus(); }
      }}>
        <summary><span title={title}>{title}</span><BoardIcon name="down" /></summary>
        <nav aria-label="作品菜单">
          <a href="/studio">我的作品</a><a href="/">创作中心</a>
          <a href={`/projects/${projectId}/auto`}>创作进度</a><a href={`/projects/${projectId}`}>高级编辑</a>
          <a href="/account">账号与用量</a>
        </nav>
      </details>
    </div>
    <nav aria-label="创作导航" className={styles.nav}>
      {([["script", "剧本"], ["cast", "角色"], ["shots", "分镜"], ["dubbing", "配音"]] as const).map(([key, text]) =>
        <button type="button" key={key} aria-current={view === key ? "page" : undefined} onClick={() => onView(key)}>{text}</button>)}
      <a href={`/projects/${projectId}/film?view=videos`}>视频回传</a>
      <a href={`/projects/${projectId}/film?view=delivery`}>成片</a>
    </nav>
    <div className={styles.exports}>{actions}</div>
  </header>;
}

const IMAGE_STATUS = { ready: "已生成", pending: "待确认", failed: "生成失败", missing: "剧情图待补" } as const;
const twoDigits = (n: number) => String(n).padStart(2, "0");

function ShotImage({ shot, small = false }: { shot: BoardShot; small?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (shot.imageAssetId && !failed) {
    return <img src={assetContentUrl(shot.imageAssetId, shot.imageStorage)} alt={small ? "" : `${shot.label}的剧情图片`} loading={small ? "lazy" : "eager"} onError={() => setFailed(true)} />;
  }
  return <span className={styles.placeholder}>
    <BoardIcon name="image" size={small ? 24 : 42} />
    {!small && <p>{failed ? "图片暂时无法读取" : IMAGE_STATUS[shot.imageStatus]}。剧本和对白仍保留，这里不会用示例图代替。</p>}
    {!small && failed && <button type="button" className={styles.secondary} onClick={() => setFailed(false)}>重试图片</button>}
  </span>;
}

export function BoardFrames({ shots, selected, onSelect }: {
  shots: BoardShot[]; selected: BoardShot; onSelect: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const modal = useRef<HTMLDivElement>(null);
  const expandTrigger = useRef<HTMLButtonElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  useModalKeyboard(expanded, modal, () => setExpanded(false));
  useEffect(() => {
    if (!expanded) return;
    const trigger = expandTrigger.current;
    modal.current?.querySelector("button")?.focus();
    return () => trigger?.focus();
  }, [expanded]);
  useEffect(() => {
    // Scroll the list only. Native scrollIntoView would also move the entire phone page.
    const item = current.current;
    const list = strip.current;
    if (!item || !list) return;
    const box = item.getBoundingClientRect(), bounds = list.getBoundingClientRect();
    if (box.top < bounds.top || box.bottom > bounds.bottom) list.scrollTop += box.top - bounds.top - 40;
    if (list.scrollWidth > list.clientWidth) list.scrollLeft += box.left - bounds.left - (bounds.width - box.width) / 2;
  }, [selected]);
  const episodes = new Map<string, BoardShot>();
  for (const shot of shots) if (!episodes.has(shot.episodeId)) episodes.set(shot.episodeId, shot);
  const episode = shots.filter((shot) => shot.episodeId === selected.episodeId);
  const index = episode.indexOf(selected);
  const duration = episode.every((s) => s.plannedDurationMs && s.plannedDurationMs > 0)
    ? episode.reduce((total, s) => total + (s.plannedDurationMs ?? 0), 0) : null;
  const scenes = new Map<string, BoardShot[]>();
  for (const shot of episode) {
    const id = shot.sceneId ?? shot.sceneHeading;
    if (!scenes.has(id)) scenes.set(id, []);
    scenes.get(id)!.push(shot);
  }
  const sceneNo = selected.sceneNo ?? [...scenes.keys()].indexOf(selected.sceneId ?? selected.sceneHeading) + 1;
  const previous = episode[index - 1], next = episode[index + 1];
  return <>
    <aside className={`${styles.column} ${styles.directory}`} aria-label="分镜目录">
      <div className={styles.episode}>
        {episodes.size > 1 ? <select aria-label="切换集数" value={episodes.get(selected.episodeId)?.shotRevisionId}
          onChange={(event) => onSelect(event.target.value)}>
          {[...episodes.values()].map((shot) => <option key={shot.episodeId} value={shot.shotRevisionId}>第 {shot.episodeNo} 集</option>)}
        </select> : <h2>第 {selected.episodeNo} 集</h2>}
        <span>{episode.length} 镜{duration !== null ? ` · ${Number((duration / 1000).toFixed(1))} 秒` : ""}</span>
      </div>
      <div className={styles.strip} ref={strip}>
        {[...scenes.entries()].map(([id, group], i) => <div key={id} className={styles.scene}>
          <h3 title={group[0]?.sceneHeading}>场 {twoDigits(group[0]?.sceneNo ?? i + 1)} {group[0]?.sceneHeading}</h3>
          {group.map((shot) => <button key={shot.shotRevisionId} className={styles.shotButton}
            ref={shot === selected ? current : undefined} type="button" aria-current={shot === selected} onClick={() => onSelect(shot.shotRevisionId)}>
            <span className={styles.thumb}><ShotImage key={shot.imageAssetId} small shot={shot} /></span>
            <span className={styles.caption}><strong>{twoDigits(shot.ordinal)} {shot.label}</strong><span>{shot.shotType} · {shot.durationLabel}</span></span>
          </button>)}
        </div>)}
      </div>
    </aside>
    <section className={`${styles.column} ${styles.preview}`} aria-label="剧情图片">
      <div className={styles.frameHead}>
        <h2>第 {selected.episodeNo} 集 / 第 {sceneNo} 场 / 镜头 {twoDigits(selected.ordinal)}</h2>
        <span>9:16</span>
        <button ref={expandTrigger} aria-label="放大图片" type="button" disabled={!selected.imageAssetId}
          onClick={() => setExpanded(true)}><BoardIcon name="expand" /></button>
      </div>
      <div className={styles.frame}><ShotImage key={selected.imageAssetId} shot={selected} /></div>
      <div className={styles.playerBar}>
        <button type="button" className={styles.secondary} disabled={!previous} onClick={() => previous && onSelect(previous.shotRevisionId)}><BoardIcon name="left" size={16} />上一镜</button>
        <span>{index + 1} / {episode.length}</span>
        <button type="button" className={styles.secondary} disabled={!next} onClick={() => next && onSelect(next.shotRevisionId)}>下一镜<BoardIcon name="right" size={16} /></button>
        {selected.imageAssetId ? <a className={styles.secondary} href={assetContentUrl(selected.imageAssetId, selected.imageStorage)} download aria-label="下载图片"><BoardIcon name="download" /><span>下载图片</span></a>
          : <button className={styles.secondary} type="button" aria-label="下载图片" disabled><BoardIcon name="download" /><span>下载图片</span></button>}
      </div>
      {expanded && <div className={styles.dialog} role="presentation" onClick={() => setExpanded(false)}>
        <div className={styles.zoom} role="dialog" aria-modal="true" aria-label="大图预览" ref={modal} onClick={(event) => event.stopPropagation()}>
          <ShotImage key={selected.imageAssetId} shot={selected} />
          <button type="button" className={styles.secondary} onClick={() => setExpanded(false)}>关闭</button>
        </div>
      </div>}
    </section>
  </>;
}
