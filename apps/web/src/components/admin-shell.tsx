"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import {
  AI_MODELS_CATALOG_HREF,
  AI_MODELS_HOME_HREF,
  AI_MODELS_QUOTA_HREF,
  AI_MODEL_CHANNELS,
  channelFeatures,
  isAiModelsPath,
  isFeatureConfigPath,
} from "../lib/ai-model-vendors";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { loginUrl, logout, readSession } from "../lib/site-session";
import styles from "./admin-shell.module.css";

type LiveLink = { href: string; label: string; icon: string };

const MAIN_LINKS: LiveLink[] = [
  { href: "/admin/works", label: "作品管理", icon: "/design/tailadmin-v2/icon-clapperboard.svg" },
  { href: "/admin/casting", label: "肖像授权", icon: "/design/tailadmin-v2/icon-users-round.svg" },
  { href: "/admin/jobs", label: "生成任务", icon: "/design/tailadmin-v2/icon-list-video.svg" },
  { href: "/admin/usage", label: "调用记录", icon: "/design/tailadmin-v2/icon-chart.svg" },
  { href: "/admin/users", label: "用户与权限", icon: "/design/tailadmin-v2/icon-users-round.svg" },
  { href: "/admin/membership", label: "会员管理", icon: "/design/tailadmin-v2/icon-users-round.svg" },
];

const MORE_LINKS: LiveLink[] = [
  { href: "/admin/assets", label: "素材库", icon: "/design/tailadmin-v2/icon-images.svg" },
  { href: "/admin/logs", label: "操作日志", icon: "/design/tailadmin-v2/icon-clipboard-list.svg" },
  { href: "/settings/storage", label: "对象存储", icon: "/design/tailadmin-v2/icon-settings.svg" },
];

function matchesPath(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

function MenuLink({ link, pathname }: { link: LiveLink; pathname: string }) {
  return (
    <li>
      <a
        className={styles.navLink}
        href={link.href}
        aria-current={matchesPath(pathname, link.href) ? "page" : undefined}
      >
        <img src={link.icon} width={20} height={20} alt="" />
        {link.label}
      </a>
    </li>
  );
}

function MoreManagement({ pathname, visible }: { pathname: string; visible: boolean }) {
  const linksId = useId();
  const links = useRef<HTMLUListElement>(null);
  const [expanded, setExpanded] = useState(() =>
    MORE_LINKS.some((item) => matchesPath(pathname, item.href)),
  );

  useEffect(() => {
    if (!visible || !expanded || !links.current) return;
    const current = links.current.querySelector<HTMLElement>('[aria-current="page"]');
    (current ?? links.current).scrollIntoView?.({ block: "nearest" });
  }, [visible, expanded]);

  return (
    <div className={styles.more}>
      <button
        type="button"
        className={styles.navLink}
        aria-controls={linksId}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <img src="/design/tailadmin-v2/icon-more.svg" width={20} height={20} alt="" />
        更多管理
        <img className={styles.chevron} src="/design/tailadmin-v2/icon-chevron-right.svg" width={16} height={16} alt="" />
      </button>
      <ul ref={links} id={linksId} className={styles.navList} hidden={!expanded}>
        {MORE_LINKS.map((link) => <MenuLink key={link.href} link={link} pathname={pathname} />)}
      </ul>
    </div>
  );
}

function crumbFor(pathname: string): string[] {
  if (pathname === AI_MODELS_QUOTA_HREF) return ["管理后台", "AI 大模型", "调用额度"];
  if (isFeatureConfigPath(pathname)) return ["管理后台", "AI 大模型", "功能配置"];
  if (pathname === AI_MODELS_CATALOG_HREF) return ["管理后台", "AI 大模型", "渠道与密钥"];
  if (isAiModelsPath(pathname)) {
    const vendor = AI_MODEL_CHANNELS.find((item) => pathname === item.href);
    return ["管理后台", "AI 大模型", vendor?.shortLabel ?? "渠道与密钥"];
  }
  if (pathname.startsWith("/admin/works")) return ["管理后台", "创作内容", "作品管理"];
  if (pathname.startsWith("/admin/casting")) return ["管理后台", "创作内容", "肖像授权"];
  if (pathname.startsWith("/admin/assets")) return ["管理后台", "创作内容", "素材库"];
  if (pathname.startsWith("/admin/jobs")) return ["管理后台", "任务与用量", "生成任务"];
  if (pathname.startsWith("/admin/usage")) return ["管理后台", "任务与用量", "调用记录"];
  if (pathname.startsWith("/admin/users")) return ["管理后台", "系统管理", "用户与权限"];
  if (pathname.startsWith("/admin/membership")) return ["管理后台", "系统管理", "会员管理"];
  if (pathname.startsWith("/admin/logs")) return ["管理后台", "系统管理", "操作日志"];
  if (pathname.startsWith("/settings/storage")) return ["管理后台", "系统管理", "对象存储"];
  return ["管理后台", "AI 大模型", "功能配置"];
}

type ShellAccess = "loading" | "operator" | "creator" | "signed-out" | "open" | "failed";

/** Shown outside the operator chrome. Never names the visitor as 平台管理员. */
function AccessHold({
  access,
  pathname,
}: {
  access: Exclude<ShellAccess, "operator" | "open">;
  pathname: string;
}) {
  const loginHref = loginUrl(pathname, "signed-out");
  useEffect(() => {
    if (access === "creator") window.location.assign("/studio");
    if (access === "signed-out") window.location.assign(loginHref);
  }, [access, loginHref]);
  const copy =
    access === "creator"
      ? {
          title: "没有后台权限",
          body: "当前账号不能进入运营管理后台。请返回创作中心。",
          href: "/studio",
          action: "返回创作中心",
        }
      : access === "signed-out"
        ? {
            title: "请先登录",
            body: "进入运营管理后台前需要先登录。",
            href: loginHref,
            action: "前往登录",
          }
        : access === "failed"
          ? {
              title: "暂时无法确认身份",
              body: "没有读到登录状态。请刷新后再试。",
              href: "",
              action: "",
            }
          : { title: "正在确认身份", body: "正在核对登录身份，请稍候。", href: "", action: "" };
  return (
    <main className={styles.hold} data-ui="admin-access-hold" data-access={access}>
      <div className={styles.holdCard}>
        <h1>{copy.title}</h1>
        <p>{copy.body}</p>
        {copy.href ? <a href={copy.href}>{copy.action}</a> : null}
      </div>
    </main>
  );
}

function Brand() {
  return (
    <a className={styles.brand} href={AI_MODELS_HOME_HREF}>
      <img
        className={styles.brandMark}
        src="/design/tailadmin-v2/brand-hongguo.svg"
        width={42}
        height={42}
        alt=""
      />
      <span>
        红果
        <small>运营管理后台</small>
      </span>
    </a>
  );
}

export function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/admin/features";
  const isWorksList = pathname === "/admin/works";
  const crumb = crumbFor(pathname);
  const category = crumb[1] ?? "AI 大模型";
  const inModels = isFeatureConfigPath(pathname) || isAiModelsPath(pathname);
  const vendorDetail = AI_MODEL_CHANNELS.some((item) => pathname === item.href);
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(true);
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState<ShellAccess>("loading");
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const sidebarId = useId();
  const accountMenuId = useId();
  const drawerOpen = open && !wide;

  useModalKeyboard(drawerOpen, panel, () => setOpen(false));

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(min-width: 1024px)");
    const sync = () => {
      setWide(query.matches);
      if (query.matches) setOpen(false);
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    let live = true;
    setAccess("loading");
    readSession()
      .then((session) => {
        if (!live) return;
        if (!session.enabled) setAccess("open");
        else if (!session.authenticated) setAccess("signed-out");
        else if (session.role === "operator") setAccess("operator");
        else setAccess("creator");
      })
      .catch(() => {
        if (live) setAccess("failed");
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (drawerOpen) {
      wasOpen.current = true;
      panel.current?.querySelector<HTMLElement>("button, a")?.focus();
    } else if (wasOpen.current) {
      wasOpen.current = false;
      opener.current?.focus();
    }
  }, [drawerOpen]);

  async function signOut() {
    if (busy) return;
    setBusy(true);
    try {
      await logout();
      window.location.assign(loginUrl("/admin/features", "signed-out"));
    } catch {
      setBusy(false);
    }
  }

  const navigation = (
    <nav
      aria-label="管理菜单"
      className={styles.navigation}
      onClick={(event) => {
        if (drawerOpen && event.target instanceof Element && event.target.closest("a[href]"))
          setOpen(false);
      }}
    >
      <ul className={styles.navList}>
        <li>
          <a
            className={styles.navLink}
            href={AI_MODELS_HOME_HREF}
            aria-current={inModels ? "page" : undefined}
          >
            <img src="/design/tailadmin-v2/icon-ai-models.svg" width={20} height={20} alt="" />
            AI 大模型
          </a>
          {vendorDetail && (
            <ul className={styles.subnav} aria-label="供应商">
              {AI_MODEL_CHANNELS.filter((vendor) => pathname === vendor.href || channelFeatures(vendor.id).length > 0).map((vendor) => (
                <li key={vendor.id}>
                  <a
                    className={styles.subnavLink}
                    href={vendor.href}
                    aria-current={pathname === vendor.href ? "page" : undefined}
                  >
                    {vendor.label}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </li>
        {MAIN_LINKS.map((link) => <MenuLink key={link.href} link={link} pathname={pathname} />)}
      </ul>
      <MoreManagement key={pathname} pathname={pathname} visible={wide || drawerOpen} />
    </nav>
  );

  const showAccountMenu = wide && isWorksList && access === "operator";
  const accountActions = (
    <>
      <a className={styles.footerLink} href="/studio">返回创作中心</a>
      <button type="button" className={styles.footerLink} onClick={() => void signOut()} disabled={busy}>
        {busy ? "正在退出…" : "退出"}
      </button>
    </>
  );
  const adminFooter = (
    <div className={styles.adminFooter}>
      <div className={styles.adminIdentity}>
        {wide || drawerOpen ? (
          <>
            <span className={styles.adminAvatar} aria-hidden="true">
              管
            </span>
            <span>
              <strong>平台管理员</strong>
              <small>已登录</small>
            </span>
          </>
        ) : null}
      </div>
      {!showAccountMenu && <div className={styles.adminActions}>{accountActions}</div>}
    </div>
  );

  if (access !== "operator" && access !== "open") {
    return <AccessHold access={access} pathname={pathname} />;
  }

  return (
    <div className={`${styles.shell}${isWorksList ? ` ${styles.worksShell}` : ""}`} data-ui="hongguo-admin" data-models={inModels && !vendorDetail ? "true" : undefined}>
      {drawerOpen ? (
        <div className={styles.backdrop} aria-hidden="true" onClick={() => setOpen(false)} />
      ) : null}
      <aside
        ref={panel}
        id={sidebarId}
        className={`${styles.sidebar} ${drawerOpen ? styles.drawer : ""}`}
        hidden={!wide && !open}
        role={drawerOpen ? "dialog" : undefined}
        aria-modal={drawerOpen ? true : undefined}
        aria-label={drawerOpen ? "管理导航" : undefined}
      >
        <div className={styles.sidebarHead}>
          <Brand />
          {drawerOpen ? (
            <button
              className={styles.close}
              type="button"
              aria-label="关闭菜单"
              onClick={() => setOpen(false)}
            >
              关闭
            </button>
          ) : null}
        </div>
        {navigation}
        {adminFooter}
      </aside>
      <div className={styles.page}>
        <header className={styles.topbar} aria-label="管理控制台页眉">
          <div className={styles.headerMain}>
            {wide ? (
              <nav className={styles.breadcrumbs} aria-label="面包屑">
                <img
                  src="/design/tailadmin-v2/icon-panels-top-left.svg"
                  width={20}
                  height={20}
                  alt=""
                />
                {crumb.map((item, index) => (
                  <span key={`${item}-${index}`} className={styles.crumbItem}>
                    {index > 0 ? (
                      <span className={styles.crumbSlash} aria-hidden="true">
                        /
                      </span>
                    ) : null}
                    {index === crumb.length - 1 ? <strong>{item}</strong> : item}
                  </span>
                ))}
              </nav>
            ) : (
              <a className={styles.mobileBrand} href={AI_MODELS_HOME_HREF}>
                <img src="/design/tailadmin-v2/brand-hongguo.svg" width={28} height={28} alt="" />
                <span>红果运营后台</span>
              </a>
            )}
          </div>
          {showAccountMenu ? (
            <>
              <button type="button" className={styles.accountToggle} popoverTarget={accountMenuId}>
                账户<img src="/design/tailadmin-v2/icon-chevron.svg" width={15} height={15} alt="" />
              </button>
              <div id={accountMenuId} popover="auto" className={styles.accountPopover} aria-label="账户操作">
                {accountActions}
              </div>
            </>
          ) : wide ? null : (
            <button
              ref={opener}
              type="button"
              className={styles.directory}
              aria-controls={sidebarId}
              aria-label={`打开${category}目录`}
              aria-expanded={open}
              onClick={() => setOpen(true)}
            >
              <img src="/design/tailadmin-v2/icon-menu.svg" width={18} height={18} alt="" />
              {inModels ? "目录" : category}
            </button>
          )}
        </header>
        <div className={styles.content}>{children}</div>
      </div>
    </div>
  );
}
