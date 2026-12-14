"use client";

import { useEffect, useRef, useState } from "react";
import { formatShanghai } from "../lib/admin-directory-date";
import { withSession } from "../lib/site-session";
import { SelectionCheckbox } from "./project-bulk-actions";
import { AdminWorkActionDialog, type WorkOperation, type WorkResult } from "./admin-work-action-dialog";
import styles from "./admin-work-management.module.css";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
interface WorkIdentity { id: string; title: string; ownerName: string }
export interface WorkItem extends WorkIdentity {
  updatedAt: string; productionLabel: string; ownerLegacy: boolean;
  episodeProgress: string; recentTask: string; reviewHref: string;
  genre?: string | null; episodeCount?: number | null; coverHref?: string | null; premise?: string;
}
export interface TrashedWork extends WorkIdentity {
  deletedAt: string; deletedBy: string | null; reason: string | null; version: number;
}
export type ManagedWork = WorkItem | TrashedWork;
type Tab = "active" | "trash";
type Page = {
  items: ManagedWork[]; total: number; nextCursor: string | null;
  owners?: Array<{ id: string; name: string }>; canManageWorks?: boolean;
};
const WORK_STATUS = [["all", "全部状态"], ["draft", "草稿"], ["script_review", "剧本待审"], ["storyboard", "分镜中"], ["producing", "制作中"], ["finished", "已完结"], ["unknown", "未知"]];

function ProductionBadge({ label }: { label: string }) {
  return <span className={styles.badge} data-status={label}>{label}</span>;
}

function WorkTitle({ row }: { row: ManagedWork }) {
  const cover = "coverHref" in row ? row.coverHref : null;
  return <span className={styles.workTitle}>
    {cover ? <img className={styles.cover} src={cover} alt="" /> : <span className={styles.cover} data-placeholder="true" aria-hidden="true">{row.title.slice(0, 1) || "作"}</span>}
    <span>{row.title}</span>
  </span>;
}

export function worksCsv(works: WorkItem[]) {
  function field(value: string) {
    // Quoting alone does not stop spreadsheet programs from evaluating formulas.
    // Include Unicode format/control characters that a spreadsheet may ignore before the formula.
    const leading = value.replace(/^[\s\p{Cc}\p{Cf}]+/u, "");
    const safe = /^[=+@\-＝＋＠－]/u.test(leading) || /^[\t\n\r]/u.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
  return "\uFEFF" + [["作品名称", "创作者", "制作状态", "更新时间（北京时间）", "题材", "总集数", "最近任务"],
    ...works.map(work => [work.title, work.ownerName, work.productionLabel, formatShanghai(work.updatedAt, "full"),
      work.genre || "未标注", work.episodeCount == null ? "" : String(work.episodeCount), work.recentTask || ""])]
    .map(row => row.map(field).join(",")).join("\r\n") + "\r\n";
}

function downloadWorks(works: WorkItem[]) {
  const url = URL.createObjectURL(new Blob([worksCsv(works)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "作品清单.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AdminWorkManagement({ wide, fetchImpl, onWork }: {
  wide: boolean; fetchImpl: FetchLike; onWork: (work: WorkItem) => void;
}) {
  const [tab, setTab] = useState<Tab>("active");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [owner, setOwner] = useState("all");
  const [history, setHistory] = useState<string[]>([]);
  const [epoch, setEpoch] = useState(0);
  const [canManage, setCanManage] = useState(false);
  const initialViewChecked = useRef(false);
  const [owners, setOwners] = useState<Page["owners"]>([]);
  const [loaded, setLoaded] = useState<{ key: string; page: Page } | null>(null);
  const [failed, setFailed] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [operation, setOperation] = useState<WorkOperation | null>(null);
  const [report, setReport] = useState<WorkResult | null>(null);
  const [exportError, setExportError] = useState("");
  const opener = useRef<HTMLElement | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (tab === "active" && status !== "all") params.set("status", status);
  if (tab === "active" && owner !== "all") params.set("owner", owner);
  const cursor = history.at(-1);
  if (cursor) params.set("cursor", cursor);
  const path = "/api/v1/admin/works" + (tab === "trash" ? "/trash" : "") + (params.size ? "?" + params : "");
  const key = path + "|" + epoch;
  const page = loaded?.key === key ? loaded.page : null;

  useEffect(() => {
    const controller = new AbortController();
    const read = async () => {
      try {
        const res = await withSession(fetchImpl)(path, {
          headers: { Accept: "application/json" }, credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (res.status === 401 || res.status === 403) {
          setCanManage(false);
          setLoaded(null);
          setOperation(null);
          setSelected(new Set());
          setReport(null);
        }
        if (!res.ok) throw new Error();
        const body = await res.json() as Page;
        if (controller.signal.aborted) return;
        if (!Array.isArray(body.items)) throw new Error();
        if (tab === "active") {
          setCanManage(body.canManageWorks === true);
          setOwners(body.owners ?? []);
          // Resolve the deep link once, only after the server confirms management access.
          if (!initialViewChecked.current) {
            initialViewChecked.current = true;
            if (new URLSearchParams(window.location.search).get("tab") === "trash") {
              if (body.canManageWorks === true) setTab("trash");
              else setReport({ summary: "回收站暂不可用，请确认管理权限和审计服务状态。", details: [] });
            }
          }
        }
        setFailed("");
        setLoaded({ key, page: body });
      } catch {
        if (!controller.signal.aborted) setFailed(key);
      }
    };
    void read();
    return () => controller.abort();
  }, [fetchImpl, path, key, tab]);

  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [key]);

  function resetFilter() {
    setHistory([]);
    setSelected(new Set());
    setReport(null);
    setExportError("");
  }
  function switchTab(next: Tab) {
    if (next === tab) return;
    const url = new URL(window.location.href);
    if (next === "trash") url.searchParams.set("tab", "trash");
    else url.searchParams.delete("tab");
    window.history.replaceState(window.history.state, "", url);
    resetFilter();
    setQ(""); setStatus("all"); setOwner("all"); setTab(next);
  }
  function turnPage(next: string[]) {
    setHistory(next); setSelected(new Set()); setReport(null); setExportError("");
  }
  function toggle(id: string) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  const rows = page?.items ?? [];
  const chosen = rows.filter(row => selected.has(row.id));
  const all = rows.length > 0 && chosen.length === rows.length;
  function toggleAll() { setSelected(new Set(all ? [] : rows.map(row => row.id))); }
  function openAction(mode: WorkOperation["mode"], works: ManagedWork[], trigger: HTMLElement) {
    if (!canManage || !works.length) return;
    opener.current = trigger;
    setOperation({ mode, works });
  }
  function closeAction(result?: WorkResult) {
    setOperation(null);
    if (result) {
      setReport(result); setSelected(new Set()); setHistory([]); setEpoch(n => n + 1);
    }
    requestAnimationFrame(() => {
      const previous = opener.current;
      if (!result && previous?.isConnected && !previous.closest("details:not([open])")) previous.focus();
      else search.current?.focus();
    });
  }
  function exportRows(works: WorkItem[]) {
    try { downloadWorks(works); setExportError(""); }
    catch {
      setExportError("清单导出失败，请重试。");
      if (viewport.current) viewport.current.scrollTop = 0;
    }
  }
  function check(row: ManagedWork) {
    return <SelectionCheckbox className={styles.checkbox} label={`选择《${row.title}》`} checked={selected.has(row.id)} onChange={() => toggle(row.id)} />;
  }
  function selectAll() {
    return <SelectionCheckbox className={styles.checkbox} label="全选当前页" checked={all} mixed={chosen.length > 0 && !all}
      disabled={!rows.length} onChange={toggleAll} />;
  }
  function actions(row: ManagedWork) {
    if ("deletedAt" in row) {
      return canManage && <button type="button" className={styles.linkButton}
        onClick={e => openAction("restore", [row], e.currentTarget)}>恢复作品</button>;
    }
    return <div className={styles.actions}>
      <button type="button" className={styles.linkButton} onClick={() => onWork(row)}>查看详情</button>
      {canManage && <details className={styles.menu} name="admin-work-actions" onToggle={e => {
        const menu = e.currentTarget;
        if (!menu.open || !viewport.current) return;
        const bounds = viewport.current.getBoundingClientRect();
        const trigger = menu.getBoundingClientRect();
        const roomBelow = bounds.bottom - trigger.bottom;
        const menuHeight = menu.querySelector("div")!.offsetHeight;
        menu.dataset.above = String(roomBelow < menuHeight && trigger.top - bounds.top > roomBelow);
      }} onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
      }} onKeyDown={e => {
        if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); }
      }}>
        <summary aria-label={`《${row.title}》更多操作`}>
          <img src="/design/tailadmin-v2/icon-more.svg" width={18} height={18} alt="" />
        </summary>
        <div>
          <button type="button" onClick={e => { e.currentTarget.closest("details")!.open = false; exportRows([row]); }}>导出清单</button>
          <button type="button" onClick={e => {
            const menu = e.currentTarget.closest("details")!;
            menu.open = false;
            openAction("trash", [row], menu.querySelector("summary")!);
          }}>移入回收站</button>
        </div>
      </details>}
    </div>;
  }

  return <>
    <div className={styles.tabs} role="group" aria-label="作品列表视图">
      <button type="button" aria-pressed={tab === "active"} onClick={() => switchTab("active")}>全部作品</button>
      {(canManage || tab === "trash") && <button type="button" aria-pressed={tab === "trash"} onClick={() => switchTab("trash")}>回收站</button>}
    </div>
    <section className={styles.panel} aria-label={tab === "active" ? "作品列表" : "已移入回收站的作品"}>
      <div className={styles.viewport} ref={viewport} tabIndex={0} role="region" aria-label="可滚动作品列表">
        <form role="search" className={styles.filters} onSubmit={e => e.preventDefault()}>
          <label className={styles.search}>
            <img src="/design/tailadmin-v2/icon-search.svg" width={18} height={18} alt="" />
            <input ref={search} aria-label="搜索作品或创作者" placeholder="搜索作品或创作者" maxLength={200} value={q}
              onChange={e => { resetFilter(); setQ(e.target.value); }} />
          </label>
          {tab === "active" && <div className={styles.selects}>
            <select aria-label="制作状态" value={status} onChange={e => { resetFilter(); setStatus(e.target.value); }}>
              {WORK_STATUS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select aria-label="所属创作者" value={owner} onChange={e => { resetFilter(); setOwner(e.target.value); }}>
              <option value="all">全部创作者</option>
              {owners?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              <option value="legacy">归属待确认</option>
            </select>
          </div>}
        </form>
        {report && <div className={styles.report} role="status"><strong>{report.summary}</strong>
          {report.details.length > 0 && <ul>{report.details.map(line => <li key={line.id}>《{line.title}》 {line.message}</li>)}</ul>}
        </div>}
        {exportError && <p role="alert" className={styles.report}>{exportError}</p>}
        {!page && (failed === key ? <div className={styles.state} role="alert">
          <h2>{tab === "active" ? "作品列表加载失败" : "回收站加载失败"}</h2>
          <button type="button" className={styles.outline} onClick={() => setEpoch(n => n + 1)}>重新加载</button>
        </div> : <div className={styles.state} role="status"><h2>{tab === "active" ? "正在加载作品列表" : "正在读取回收站"}</h2></div>)}
        {page && !rows.length && <div className={styles.state}><h2>{q || owner !== "all" || status !== "all" ? "没有符合当前筛选的作品" : tab === "active" ? "还没有作品" : "回收站是空的"}</h2></div>}
        {rows.length > 0 && (wide ? <table className={styles.table} data-selectable={canManage} data-view={tab}>
          <thead><tr>{canManage && <th scope="col" title="全选当前页">{selectAll()}</th>}
            <th scope="col">作品</th><th scope="col">所属创作者</th>
            {tab === "active" ? <><th scope="col">题材</th><th scope="col">总集数</th><th scope="col">制作阶段</th><th scope="col">最近任务</th><th scope="col">更新时间</th></> : <><th scope="col">移入时间</th><th scope="col">操作人</th><th scope="col">操作原因</th></>}
            <th scope="col">操作</th></tr></thead>
          <tbody>{rows.map(row => <tr key={row.id} data-selected={selected.has(row.id)}>
            {canManage && <td>{check(row)}</td>}
            <td className={styles.title}><WorkTitle row={row} /></td><td>{row.ownerName}</td>
            {"deletedAt" in row ? <><td>{formatShanghai(row.deletedAt, "full")}</td><td>{row.deletedBy ?? "未记录"}</td><td>{row.reason ?? "未记录"}</td></>
              : <><td>{row.genre || "未标注"}</td><td>{row.episodeCount == null ? "—" : `${row.episodeCount} 集`}</td><td><ProductionBadge label={row.productionLabel} /></td><td>{row.recentTask || "尚无生成任务"}</td><td className={styles.date}>{formatShanghai(row.updatedAt, "full")}</td></>}
            <td>{actions(row)}</td></tr>)}</tbody>
        </table> : <>
          {canManage && <label className={styles.selectAll}>{selectAll()}全选当前页</label>}
          {rows.map(row => <article className={styles.card} key={row.id} data-selected={selected.has(row.id)}>
            <div className={styles.cardHead}>
              <div><WorkTitle row={row} /><small>创作者 · {row.ownerName}</small>
                {"deletedAt" in row ? null : <small>{row.genre || "未标注"} · {row.episodeCount == null ? "集数未记录" : `${row.episodeCount} 集`} · {row.recentTask || "尚无生成任务"}</small>}</div>
              {canManage && check(row)}
            </div>
            {"deletedAt" in row ? <>
              <div className={styles.audit}><small>移入时间 · {formatShanghai(row.deletedAt, "full")}</small>
                <small>操作人 · {row.deletedBy ?? "未记录"}</small><small>操作原因 · {row.reason ?? "未记录"}</small></div>
              {actions(row)}
            </> : <div className={styles.cardFoot}>
              <div className={styles.meta}><ProductionBadge label={row.productionLabel} /><span aria-hidden="true">·</span>
                <time dateTime={row.updatedAt} className={styles.date}>{formatShanghai(row.updatedAt, "full")}</time></div>
              {actions(row)}
            </div>}
          </article>)}
        </>)}
      </div>
      {page && <footer className={styles.pager}>
        <span>当前显示 <b>{rows.length}</b> 部，共 <b>{page.total}</b> 部</span>
        <div className={styles.pageButtons}>
          <button type="button" className={styles.outline} disabled={history.length === 0} onClick={() => turnPage(history.slice(0, -1))}>
            <img src="/design/tailadmin-v2/icon-chevron-right.svg" width={14} height={14} alt="" className={styles.previous} />上一页
          </button>
          <button type="button" className={styles.outline} disabled={!page.nextCursor} onClick={() => page.nextCursor && turnPage([...history, page.nextCursor])}>
            下一页<img src="/design/tailadmin-v2/icon-chevron-right.svg" width={14} height={14} alt="" />
          </button>
        </div>
      </footer>}
    </section>
    {canManage && chosen.length > 0 && <div className={styles.bulk} role="group" aria-label="批量操作">
      <strong aria-live="polite" className={styles.count}><span>已选 <b>{chosen.length}</b> 部</span></strong>
      {tab === "active" && <button type="button" className={styles.outline} onClick={() => exportRows(chosen as WorkItem[])}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3v12m-4-4 4 4 4-4M4.5 16v3a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-3" />
        </svg>导出清单
      </button>}
      <button type="button" className={`${styles.outline} ${tab === "active" ? styles.danger : ""}`}
        onClick={e => openAction(tab === "active" ? "trash" : "restore", chosen, e.currentTarget)}>
        {tab === "active" ? "移入回收站" : "恢复作品"}
      </button>
      <button type="button" className={styles.linkButton} onClick={() => {
        viewport.current?.querySelector<HTMLInputElement>('input[type="checkbox"]:checked')?.focus({ preventScroll: true });
        setSelected(new Set());
      }}>取消选择</button>
    </div>}
    {operation && canManage && <AdminWorkActionDialog operation={operation} fetchImpl={fetchImpl} onClose={closeAction} />}
  </>;
}
