"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { AccountControl } from "./account-control";
import styles from "./creator-shell.module.css";

/**
 * Creator navigation: 我的作品 (+ categories via workspaceNavigation), then 界面示例 / 服务状态 / 设置.
 */
const LINKS = [
  { href: "/studio", label: "我的作品", icon: "works" as const },
] as const;

const MORE_LINKS = [
  { href: "/preview", label: "界面示例" },
  { href: "/status", label: "服务状态" },
  { href: "/settings", label: "设置" },
] as const;

function NavIcon({ icon }: { icon: "works" }) {
  return <img src={`/design/tailadmin-v2/nav-icon.svg`} width={20} height={20} alt="" data-icon={icon} />;
}

function Brand({ compact = false }: { compact?: boolean }) {
  return <a className={`${styles.brand} ${compact ? styles.compactBrand : ""}`} href="/studio">
    <span className={styles.brandMark} aria-hidden="true"><img src="/design/tailadmin-v2/icon-works.svg" width={24} height={24} alt="" /></span>
    <span>红果创作<small>HONGGUO STUDIO</small></span>
  </a>;
}

type CreatorShellProps = {
  children: ReactNode;
  activePath?: string;
  workspaceNavigation?: ReactNode;
  headerContent?: ReactNode;
  /** Full-width production workspaces share this shell without the works/category sidebar. */
  navigationMode?: "sidebar" | "top";
  topNavigation?: ReactNode;
};

/** Presentation frame only. The existing editors own all project state and business actions. */
export function CreatorShell({ children, activePath, workspaceNavigation, headerContent, navigationMode = "sidebar", topNavigation }: CreatorShellProps) {
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const sidebarId = useId();
  const account = useRef<HTMLDetailsElement>(null);
  const drawerOpen = open && !wide;
  const sidebarHidden = wide ? collapsed : !open;
  const currentSection = LINKS.find((link) => link.href === activePath)?.label
    ?? (activePath === "/create" ? "开始创作" : activePath === "/help" ? "创作指南" : activePath === "/studio/trash" ? "回收站" : "创作中心");
  useModalKeyboard(drawerOpen, panel, () => setOpen(false));

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(min-width: 1024px)");
    const sync = () => { setWide(query.matches); if (query.matches) setOpen(false); };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (drawerOpen) {
      wasOpen.current = true;
      panel.current?.querySelector<HTMLElement>("button, a")?.focus();
    } else if (wasOpen.current) {
      wasOpen.current = false;
      // A category action can replace the drawer with its own dialog in the same
      // render. Let that dialog keep focus instead of returning it to the menu.
      const anotherDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (!anotherDialog) opener.current?.focus();
    }
  }, [drawerOpen]);

  useEffect(() => {
    if (navigationMode !== "top") return;
    const closeOutside = (event: PointerEvent) => {
      if (account.current?.open && event.target instanceof Node && !account.current.contains(event.target)) account.current.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [navigationMode]);

  const navigation = <nav aria-label="主导航" className={styles.navigation} onClick={(event) => {
    if (drawerOpen && event.target instanceof Element && event.target.closest("a[href], button:not([disabled])")) setOpen(false);
  }}><ul>
    {LINKS.map((link) => <li key={link.href}>
      <span className={styles.navSection} aria-hidden="true">创作工作区</span>
      <a className={styles.navLink} href={link.href} aria-current={activePath === link.href ? "page" : undefined}>
        <NavIcon icon={link.icon} />{link.label}
      </a>
      {workspaceNavigation}
    </li>)}
  </ul>
  <div className={styles.more}>
    <span className={styles.navSection} aria-hidden="true">更多</span>
    <ul>
      {MORE_LINKS.map((link) => <li key={link.href}>
        <a className={styles.navLink} href={link.href} aria-current={activePath === link.href ? "page" : undefined}>{link.label}</a>
      </li>)}
    </ul>
  </div></nav>;

  if (navigationMode === "top") return <div className={`creator-app ${styles.shell} ${styles.topShell}`} data-ui="hongguo" data-navigation="top">
    <a className={styles.skip} href="#main">跳到正文</a>
    <header className={styles.productionHeader} aria-label="工作区页眉">
      <div className={styles.productionIdentity}><a className={styles.productionBrand} href="/studio" aria-label="红果，返回我的作品">红果</a><a className={styles.backToWorks} href="/studio"><span aria-hidden="true">←</span>返回作品</a></div>
      <div className={styles.productionTitle}>{headerContent}</div>
      <details ref={account} className={styles.productionAccount} onKeyDown={(event) => { if (event.key === "Escape" && account.current) { account.current.open = false; account.current.querySelector("summary")?.focus(); } }}>
        <summary>我的账号</summary><div className={styles.accountMenu}><AccountControl variant="drawer" /><a href="/account">打开账号与用量</a></div>
      </details>
    </header>
    {topNavigation ? <div className={styles.productionNavigation}>{topNavigation}</div> : null}
    <div id="main" tabIndex={-1}>{children}</div>
  </div>;

  return <div className={`creator-app ${styles.shell} ${collapsed ? styles.collapsed : ""}`} data-ui="hongguo">
    <a className={styles.skip} href="#main">跳到正文</a>
    {drawerOpen ? <div className={styles.backdrop} aria-hidden="true" onClick={() => setOpen(false)} /> : null}
    <aside ref={panel} id={sidebarId} className={`${styles.sidebar} ${drawerOpen ? styles.drawer : ""}`}
      hidden={sidebarHidden} role={drawerOpen ? "dialog" : undefined} aria-modal={drawerOpen ? true : undefined} aria-label={drawerOpen ? "导航" : undefined}>
      {drawerOpen ? <button className={styles.close} type="button" onClick={() => setOpen(false)}>关闭菜单 <span aria-hidden="true">×</span></button> : null}
      <Brand />{navigation}
      <p className={styles.footer}><span>把故事，做成短剧</span>每个好故事，都值得慢慢见。</p>
      {drawerOpen ? <AccountControl variant="drawer" /> : null}
    </aside>
    <div className={styles.page}>
      <header className={styles.topbar} aria-label="工作区页眉">
        <div className={styles.headerMain}>
          <button ref={opener} type="button" className={styles.menu} aria-controls={sidebarId}
            aria-label={wide ? collapsed ? "展开侧栏" : "收起侧栏" : "打开导航"}
            aria-expanded={wide ? !collapsed : open} onClick={() => wide ? setCollapsed((value) => !value) : setOpen(true)}>
            <img src="/design/tailadmin-v2/icon-menu.svg" width={20} height={20} alt="" />
          </button>
          <div className={styles.headerContent}>{headerContent ?? <p className={styles.breadcrumb}>创作工作区<span aria-hidden="true">/</span><strong>{currentSection}</strong></p>}</div>
          <div className={styles.mobileBrand}><Brand compact /></div>
        </div>
        <div className={styles.topbarActions}><a className={styles.guide} href="/help">创作指南<span aria-hidden="true"> ↗</span></a><AccountControl variant="header" /></div>
      </header>
      <div id="main" tabIndex={-1}>{children}</div>
    </div>
  </div>;
}
