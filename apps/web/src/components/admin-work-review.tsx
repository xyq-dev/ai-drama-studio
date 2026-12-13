"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatShanghai } from "../lib/admin-directory-date";
import { withSession } from "../lib/site-session";
import { useOperatorGate } from "./admin-access";
import gateStyles from "./admin-directory.module.css";
import styles from "./admin-work-detail.module.css";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type Tab = "overview" | "scripts" | "cast" | "board" | "progress" | "calls";
interface Episode {
  no: number; title: string; reviewStatus: string | null; revisionNo: number | null;
  text: string; source: "draft" | "generated" | "empty";
}
interface WorkDetail {
  id: string; title: string; updatedAt: string; ownerName: string; ownerLegacy: boolean;
  productionLabel: string; episodeProgress: string; recentTask: string;
  premise?: string; genre?: string | null; episodeCount?: number | null;
  access?: "own" | "readonly" | "pending"; continueHref?: string | null;
  canAssignOwnership?: boolean; viewerAccountId?: string;
  story?: { text: string; reviewStatus: string; saved: boolean } | null;
  episodes?: Episode[];
  characters?: Array<{ name: string; summary: string }>;
  locations?: Array<{ name: string; summary: string }>;
  shots?: Array<{ episodeNo: number; ordinal: number; description: string; prompt: string }>;
  calls?: Array<{ label: string; state: string; amountLabel: string }>;
  progress?: Array<{ key: string; label: string; state: string }>;
}

const REVIEW_LABEL: Record<string, string> = { DRAFT: "草稿", IN_REVIEW: "审核中", APPROVED: "已通过", REJECTED: "已退回" };

export function AdminWorkReview({ id, fetchImpl }: { id: string; fromCreator?: boolean; fetchImpl?: FetchLike }) {
  const fetchRef = useRef(fetchImpl);
  fetchRef.current = fetchImpl;
  const impl = useCallback((input: string, init?: RequestInit) => (fetchRef.current ?? globalThis.fetch.bind(globalThis))(input, init), []);
  const { gate, reload } = useOperatorGate(impl);
  const [work, setWork] = useState<WorkDetail | null>(null);
  const [readError, setReadError] = useState<"forbidden" | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<Tab>("overview");
  const [episodeNo, setEpisodeNo] = useState<number | null>(null);
  const [assignTo, setAssignTo] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [assignError, setAssignError] = useState("");
  const [assigning, setAssigning] = useState(false);

  useEffect(() => {
    if (gate !== "ready") return;
    let live = true;
    setReadError(null);
    impl(`/api/v1/admin/works/${id}`, { headers: { Accept: "application/json" }, credentials: "same-origin", cache: "no-store" })
      .then(async (response) => {
        if (!live) return;
        if (!response.ok) { setReadError(response.status === 403 ? "forbidden" : "failed"); return; }
        const body = await response.json() as WorkDetail;
        setWork(body);
        setEpisodeNo(body.episodes?.[0]?.no ?? null);
      })
      .catch(() => { if (live) setReadError("failed"); });
    return () => { live = false; };
  }, [attempt, gate, id, impl]);

  const episodes = work?.episodes ?? [];
  const characters = work?.characters ?? [];
  const locations = work?.locations ?? [];
  const shots = work?.shots ?? [];
  const calls = work?.calls ?? [];
  const progress = work?.progress ?? [];
  const tabs: Array<[Tab, string]> = [
    ["overview", "作品概览"],
    ["scripts", "分集剧本"],
    ...(characters.length || locations.length ? [["cast", "人物与场景"] as [Tab, string]] : []),
    ...(shots.length ? [["board", "分镜与提示词"] as [Tab, string]] : []),
    ...(progress.length ? [["progress", "制作进度"] as [Tab, string]] : []),
    ...(calls.length ? [["calls", "调用记录"] as [Tab, string]] : []),
  ];
  const selected = episodes.find((episode) => episode.no === episodeNo) ?? episodes[0];
  const access = work?.access ?? (work?.ownerLegacy ? "pending" : "readonly");

  async function assign(ownerAccountId: string) {
    setAssignError("");
    setAssigning(true);
    try {
      const response = await withSession(impl)(`/api/v1/admin/works/${id}/ownership`, {
        method: "POST", credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true, ownerAccountId }),
      });
      if (!response.ok) { setAssignError("没有登记。请确认这是一部归属待确认的作品，并且目标账号可以接收。"); return; }
      setWork(await response.json() as WorkDetail);
      setConfirmed(false);
    } catch {
      setAssignError("没有登记。请稍后重试。");
    } finally {
      setAssigning(false);
    }
  }

  return (
    <div className={styles.page} data-page="work-review">
      {gate === "forbidden" || readError === "forbidden" ? (
        <section className={gateStyles.state} data-state="forbidden">
          <h2>没有作品管理权限</h2>
          <p>当前账号没有查看作品的权限。</p>
          <a className={gateStyles.primary} href="/studio">返回创作中心</a>
        </section>
      ) : null}
      {gate === "loading" || (gate === "ready" && !work && !readError) ? (
        <section className={gateStyles.state} data-state="loading"><h2>正在加载作品</h2><p>正在读取作品正文和进度。</p></section>
      ) : null}
      {gate === "unavailable" || gate === "failed" ? (
        <section className={gateStyles.state} data-state={gate}>
          <h2>{gate === "unavailable" ? "作品核对尚未就绪" : "作品加载失败"}</h2>
          <p>{gate === "unavailable" ? "登录尚未就绪，暂时不能查看作品。" : "暂时无法确认管理员身份，请重试。"}</p>
          <button type="button" className={gateStyles.primary} onClick={reload}>重新加载</button>
        </section>
      ) : null}
      {gate === "ready" && readError === "failed" ? (
        <section className={gateStyles.state} data-state="failed">
          <h2>作品加载失败</h2>
          <p>暂时无法读取这部作品，请重试。</p>
          <button type="button" className={gateStyles.primary} onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
        </section>
      ) : null}
      {work ? (
        <>
          <header className={styles.top}>
            <div>
              <a className={styles.back} href="/admin/works">返回作品列表</a>
              <h1 className={styles.heading}>{work.title}</h1>
              <p className={styles.meta}>
                <span>创作者 <b>{work.ownerLegacy ? "归属待确认" : work.ownerName}</b></span>
                <span>题材 <b>{work.genre || "未标注"}</b></span>
                <span>集数 <b>{work.episodeCount == null ? work.episodeProgress || "—" : `${work.episodeCount} 集`}</b></span>
                <span>状态 <b>{work.productionLabel}</b></span>
                <span>更新 <time dateTime={work.updatedAt}>{formatShanghai(work.updatedAt, "full")}</time></span>
              </p>
            </div>
            <div className={styles.actions}>
              {access === "own" && work.continueHref ? <a className={styles.primary} href={work.continueHref}>继续创作</a> : <span className={styles.secondary}>{access === "pending" ? "归属待确认 · 只读" : "只读查看"}</span>}
            </div>
          </header>
          {access === "pending" ? (
            <section className={styles.pending}>
              <h2>归属待确认</h2>
              <p>这部作品仍在历史归属上，没有自动认领。可以只读查看。登记归属每次只处理这一部。</p>
              {work.canAssignOwnership ? (
                <form onSubmit={(event) => { event.preventDefault(); if (confirmed && assignTo.trim()) void assign(assignTo.trim()); }}>
                  <label htmlFor="owner-account">接收账号</label>
                  <input id="owner-account" value={assignTo} onChange={(event) => setAssignTo(event.target.value)} placeholder="创作者账号编号" />
                  <label><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /> 我确认只登记这一部作品</label>
                  {assignError ? <p role="alert">{assignError}</p> : null}
                  <button className={styles.primary} type="submit" disabled={assigning || !confirmed || !assignTo.trim()}>{assigning ? "正在登记" : "登记归属"}</button>
                  {work.viewerAccountId ? <button className={styles.secondary} type="button" disabled={assigning || !confirmed} onClick={() => void assign(work.viewerAccountId!)}>登记为我的作品</button> : null}
                </form>
              ) : null}
            </section>
          ) : null}
          <div className={styles.tabs} role="tablist" aria-label="作品内容">
            {tabs.map(([key, label]) => (
              <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{label}</button>
            ))}
          </div>
          {tab === "overview" ? (
            <section className={styles.panel}>
              <dl className={styles.facts}>
                <div><dt>最近任务</dt><dd>{work.recentTask || "尚无生成任务"}</dd></div>
                <div><dt>分集进度</dt><dd>{work.episodeProgress || "—"}</dd></div>
              </dl>
              <h2>故事简介</h2>
              <p className={styles.prose}>{work.premise || work.story?.text || "还没有故事简介。"}</p>
              {work.story?.text && work.story.text !== work.premise ? <><h2>故事正文</h2><p className={styles.prose}>{work.story.text}</p></> : null}
            </section>
          ) : null}
          {tab === "scripts" ? (
            <section className={styles.panel}>
              {episodes.length === 0 ? <p className={styles.note}>还没有分集。任务里已生成但未写入草稿的正文，会在生成后出现在这里，并标明尚未入库。</p> : (
                <div className={styles.grid}>
                  <ul className={styles.list}>
                    {episodes.map((episode) => (
                      <li key={episode.no}><button type="button" aria-current={selected?.no === episode.no} onClick={() => setEpisodeNo(episode.no)}>第 {episode.no} 集 {episode.title}<br /><small>{episode.source === "draft" ? "已写入草稿" : episode.source === "generated" ? "已生成，尚未入库" : "尚无正文"}{episode.reviewStatus ? ` · ${REVIEW_LABEL[episode.reviewStatus] ?? episode.reviewStatus}` : ""}</small></button></li>
                    ))}
                  </ul>
                  {selected ? (
                    <article>
                      <h2>第 {selected.no} 集 {selected.title}</h2>
                      <p className={styles.note}>{selected.revisionNo ? `第 ${selected.revisionNo} 版` : "尚无正式版本"}{access !== "own" ? " · 只读" : ""}</p>
                      <p className={styles.prose}>{selected.text || "这一集还没有可阅读的正文。"}</p>
                    </article>
                  ) : null}
                </div>
              )}
            </section>
          ) : null}
          {tab === "cast" ? (
            <section className={styles.panel}>
              {characters.map((item) => <article className={styles.card} key={item.name}><h2>{item.name}</h2><p className={styles.prose}>{item.summary || "没有更多设定。"}</p></article>)}
              {locations.map((item) => <article className={styles.card} key={item.name}><h2>{item.name}</h2><p className={styles.prose}>{item.summary || "没有更多场景说明。"}</p></article>)}
            </section>
          ) : null}
          {tab === "board" ? (
            <section className={styles.panel}>
              {shots.map((shot) => (
                <article className={styles.shot} key={`${shot.episodeNo}-${shot.ordinal}`}>
                  <h2>第 {shot.episodeNo} 集 · 镜头 {shot.ordinal}</h2>
                  <p className={styles.prose}>{shot.description || "没有画面描述。"}</p>
                  {shot.prompt ? <p className={styles.prose}>提示词：{shot.prompt}</p> : <p className={styles.note}>还没有视频提示词。</p>}
                </article>
              ))}
            </section>
          ) : null}
          {tab === "progress" ? (
            <section className={styles.panel}><dl className={styles.facts}>{progress.map((item) => <div key={item.key}><dt>{item.label}</dt><dd>{item.state}</dd></div>)}</dl></section>
          ) : null}
          {tab === "calls" ? (
            <section className={styles.panel}><ul className={styles.list}>{calls.map((call, index) => <li className={styles.card} key={`${call.label}-${index}`}>{call.label} · {call.state} · {call.amountLabel}</li>)}</ul></section>
          ) : null}
          <div className={styles.bar}>
            <a className={styles.secondary} href="/admin/works">返回作品列表</a>
            {access === "own" && work.continueHref ? <a className={styles.primary} href={work.continueHref}>继续创作</a> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
