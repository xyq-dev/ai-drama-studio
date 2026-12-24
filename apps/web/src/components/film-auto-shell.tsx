"use client";

import type { ReactNode } from "react";
import { CreatorShell } from "./creator-shell";
import { AccountControl } from "./account-control";
import styles from "./film-auto.module.css";

const paths = {
  play: "M6 3 20 12 6 21Z",
  sparkle: "M10 3 12 10 19 12 12 14 10 21 8 14 1 12 8 10ZM19 1 20 4 23 5 20 6 19 9 18 6 15 5 18 4Z",
  folder: "M3 19V5a1 1 0 0 1 1-1h5l2 3h9v3M3 19l3-9h16l-3 9H3",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2M12 17h.01",
  clip: "M20 11 12 19a6 6 0 1 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 1 1-3-3l8-8",
  bulb: "M9 16c0-3-3-3-3-8a6 6 0 0 1 12 0c0 5-3 5-3 8M9 19h6M11 22h2",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l3 2",
  film: "M3 3h18v18H3ZM7 3v18M17 3v18M3 8h4M3 12h4M3 16h4M17 8h4M17 12h4M17 16h4",
  phone: "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2M12 18h.01",
  script: "M14 22H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9l4 4M13 2v5h3M11 15l6-6 3 3-6 6-4 1Z",
  roles: "M15 9a5 5 0 1 1-10 0 5 5 0 1 1 10 0M2 21a8 8 0 0 1 16 0M17 4q7 4 1 10 4 2 4 7",
  picture: "M8 3h14v14H8ZM4 8H2v14h14v-2M8 15l4-4 2 2 4-4 4 4M12 7h.01",
  prompt: "M2 19 18 3l3 3L5 22ZM13 8l3 3M4 3v4M2 5h4M19 14v6M16 17h6M9 1v1",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3",
  clap: "M3 11h18v10H3ZM3 11 2 6l17-4 1 5ZM7 5l4 4M13 4l4 4",
  shield: "M12 2q4 3 8 3v7q0 6-8 10-8-4-8-10V5q4 0 8-3ZM9 12l2 2 4-4",
  check: "M4 12 9 17 20 6",
  done: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 5-6",
  pause: "M5 3h4v18H5ZM15 3h4v18h-4Z",
  loading: "M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M5 19l3-3m8-8 3-3",
};

export function FilmIcon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7"
    fill={name === "play" || name === "sparkle" ? "currentColor" : "none"} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

export const FILM_STEPS = [
  ["script", "剧本"], ["roles", "角色定妆"], ["picture", "分镜图"],
  ["prompt", "提示词"], ["mic", "角色配音"], ["clap", "视频合成"],
] as const;

export function FilmAutoShell({ children, workbenchHeader }: { children: ReactNode; workbenchHeader?: ReactNode }) {
  return <CreatorShell activePath="/create" navigationMode="top" workbenchHeader={workbenchHeader ??
    <header className={styles.header}>
      <a href="/create" className={styles.brand}><span><FilmIcon name="play" /></span>红果创作</a>
      <a className={styles.active} href="/create" aria-current="page">自动创作</a>
      <a href="/studio" className={styles.works}><FilmIcon name="folder" />我的作品</a>
      <a href="/help" className={styles.help}><FilmIcon name="help" />帮助</a>
      <details className={styles.account} onKeyDown={e => { if (e.key === "Escape") e.currentTarget.open = false; }}>
        <summary>我的账号⌄</summary><div><AccountControl variant="drawer" /><a href="/account">打开账号与用量</a></div>
      </details>
    </header>}>
    {children}
  </CreatorShell>;
}
