import { useEffect, useRef, type ReactNode } from "react";
import { BoardIcon } from "./board-navigation";
import css from "./storyboard-header.module.css";

export type StoryboardMode = "shots" | "assets" | "cast";

export function StoryboardHeader({ projectId, writingId, title, mode, onBack, onAssets, onShots, onCast, onBatch, missing, mobileActions }: {
  projectId: string; writingId: string; title: string; mode: StoryboardMode;
  onBack: () => void; onAssets: () => void; onShots: () => void; onCast: () => void;
  onBatch?: () => void; missing?: number; mobileActions?: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const url = "/projects/" + encodeURIComponent(projectId);
  const script = url + "/film?view=script&writing=" + encodeURIComponent(writingId);
  useEffect(() => {
    function close(e: Event) {
      if (menu.current && e.target instanceof Node && !menu.current.contains(e.target)) menu.current.open = false;
    }
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("focusin", close); };
  }, []);
  const links = <>
    <a href={script}>剧本</a>
    <button aria-current={mode === "cast" ? "page" : undefined} onClick={onCast}>角色</button>
    <button aria-current={mode !== "cast" ? "page" : undefined} onClick={onShots}>分镜图</button>
    <a href={url + "/board?view=dubbing"}>配音</a>
    <a href={url + "/film?view=delivery"}>成片</a>
  </>;
  return <header className={css.head} aria-label="工作区页眉">
    <div className={css.identity}>
      {mode === "shots" ? <a href={script} className={css.returnTo} aria-label="返回剧本"><BoardIcon name="left" size={16} /></a>
        : mode === "assets" && <button className={css.returnTo} aria-label="返回分镜图" onClick={onBack}><BoardIcon name="left" size={16} /></button>}
      <a className={css.brand} href="/studio" aria-label="红果创作，返回我的作品">
        <span><BoardIcon name="play" size={17} /></span><strong>红果创作</strong>
      </a>
      <details ref={menu} className={css.menu} onKeyDown={e => {
        if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); }
      }}>
        <summary><span title={title}>{title}</span><BoardIcon name="down" size={16} /></summary>
        <nav aria-label="作品菜单" onClick={() => { if (menu.current) menu.current.open = false; }}>
          <a href="/studio">我的作品</a><button onClick={onAssets}>本集素材</button>
          <div className={css.mobile}>{links}</div>
        </nav>
      </details>
    </div>
    <nav className={css.tabs} aria-label="创作导航">{links}</nav>
    <div className={css.actions}>
      {mode === "shots" ? <>
        <button className={css.outline} onClick={onAssets}>本集素材</button>
        <button className={css.batch} onClick={onBatch} disabled={!missing || !onBatch}>
          <BoardIcon name="spark" size={17} />补齐缺图（{missing ?? 0}）
        </button>
      </> : <>
        <button className={css.back} data-mode={mode} onClick={onBack}><BoardIcon name="left" size={16} />返回{mode === "cast" ? "本集素材" : "分镜"}</button>
        {mobileActions && <div className={css.mobile}>{mobileActions}</div>}
      </>}
    </div>
  </header>;
}
