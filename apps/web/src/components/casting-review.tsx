"use client";

import { useEffect, useRef, useState } from "react";
import { castingClient, castingPhoto, statusNames, useNames, type CastingReviewItem, type CastingStatus, type CastingUse } from "../lib/casting-client";
import { AdminGateView, useOperatorGate } from "./admin-access";
import styles from "./casting-workspace.module.css";

const tabs: CastingStatus[] = ["pending", "approved", "rejected", "revoked", "expired"];
const fields = ["image", "video", "commercial"] as const;
const labels = { ...statusNames, approved: "已通过" };

export function CastingReview() {
  const { gate, reload } = useOperatorGate();
  if (gate !== "ready") return <AdminGateView gate={gate} onRetry={reload} />;
  return <ReviewQueue />;
}

function ReviewQueue() {
  const [items, setItems] = useState<CastingReviewItem[]>();
  const [tab, setTab] = useState<CastingStatus>("pending");
  const [selected, select] = useState("");
  const [epoch, refresh] = useState(0);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const [reason, setReason] = useState("");
  const [checked, setChecked] = useState(false);
  const proof = useRef<HTMLElement>(null);
  const queue = items?.filter(item => item.status === tab);
  const current = queue?.find(item => item.id === selected) ?? queue?.[0];
  function reset(id = "") { select(id); setReason(""); setChecked(false); setError(""); setNote(""); }
  function reload() { reset(); setItems(undefined); refresh(n => n + 1); }
  useEffect(() => {
    let active = true;
    castingClient.reviews().then(queue => { if (active) setItems(queue.items); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [epoch]);

  async function review(decision: "approved" | "rejected" | "revoked") {
    if (!current || guard.current || !reason.trim() || (decision === "approved" && !checked)) return;
    if (decision === "revoked" && !window.confirm("撤销这份授权？关联画面将暂停使用和导出。")) return;
    guard.current = true;
    setBusy(true); setError(""); setNote("");
    try {
      await castingClient.review(current.id, decision, reason.trim());
      reload();
      setNote(current.actor.name + " · " + current.projectTitle + " " + labels[decision]);
    } catch (e) { setError(e instanceof Error ? e.message : "审核未确认，请刷新核对。"); }
    finally { guard.current = false; setBusy(false); }
  }
  return <div className={styles.review}>
    <div className={styles.title}>
      <h1>肖像授权审核</h1><span>仅展示提交到当前审核范围内的申请。</span>
      <button className="ui-button ui-button-secondary" type="button" disabled={busy} onClick={reload}>刷新</button>
    </div>
    {error && <p role="alert" className="ui-notice">{error}</p>}
    {note && <p role="status" className="ui-notice">{note}</p>}
    {!items && !error && <p role="status">正在读取申请…</p>}
    {items && <div className={styles.reviewGrid}>
      <section className={styles.panel}>
        <h2>授权申请</h2>
        <div className={styles.tabs}>{tabs.map(t => <button type="button" key={t} aria-pressed={tab === t}
          disabled={busy} onClick={() => { reset(); setTab(t); }}>{labels[t]}</button>)}</div>
        {!queue?.length && <p className={styles.muted}>暂无{labels[tab]}的申请。</p>}
        {queue?.map(item => <button key={item.id} className={styles.queueItem} disabled={busy} type="button"
          aria-pressed={current?.id === item.id} onClick={() => {
            reset(item.id); if (window.innerWidth < 960) proof.current?.scrollIntoView?.({ block: "start" });
          }}>
          <span className={styles.row}><b>{item.projectTitle}</b><small>{labels[item.status]}</small></span>
          <span>{item.actor.name}</span>
          <small>有效期至 {item.expiresOn} · {item.id.slice(-8)}</small>
        </button>)}
      </section>
      {current && <>
        <section className={styles.panel} ref={proof}>
          <h2>授权凭证</h2>
          <div className={styles.reviewActor}>
            {current.actor.photoIds.map((id, index) => <a key={id} target="_blank" rel="noreferrer" href={castingPhoto(id, current.id)}>
              <img alt={current.actor.name + " 照片 " + (index + 1)} src={castingPhoto(id, current.id)} />
            </a>)}
          </div>
          <b>{current.actor.name} · 《{current.projectTitle}》</b>
          {[["演员肖像授权", current.portraitProofId], ["照片使用许可", current.photoProofId]].map(([label, id]) =>
            <div className={styles.reviewProof} key={label}><b>{label}</b>
              <a className="ui-button ui-button-secondary" href={castingPhoto(id!, current.id)} target="_blank" rel="noreferrer"
                aria-label={"查看" + label + "原件"}>查看原件 ↗</a>
            </div>)}
          <h3>核验要点</h3>
          <p className={styles.muted}>核对照片对应的本人、权利来源、适用作品和有效期。两项凭证应覆盖申请用途，并确认演员已单独同意阿里云百炼（北京）处理相关图像。</p>
        </section>
        <section className={styles.panel}>
          <h2>申请范围</h2>
          {fields.map(u => <div className={styles.row} key={u}>{useNames[u]}<span>{current.uses.includes(u) ? "已申请" : "未申请"}</span></div>)}
          <div className={styles.row}>有效期至<span>{current.expiresOn}</span></div>
          {current.reason && <p className={styles.notice}>记录意见 {current.reason}</p>}
          {(tab === "pending" || tab === "approved") && <>
            <label className={styles.section}><h3>{tab === "pending" ? "审核意见" : "撤销原因"}</h3>
              <textarea rows={4} maxLength={500} placeholder="必填，退回时请列明需补充的材料" value={reason} disabled={busy} onChange={e => setReason(e.target.value)} />
            </label>
            {tab === "pending" && <>
              <p className={styles.notice}>通过后仅允许本作品使用，范围为{current.uses.map((use: CastingUse) => useNames[use]).join("、")}。</p>
              <label className={styles.check}><input type="checkbox" checked={checked} disabled={busy} onChange={e => setChecked(e.target.checked)} />已核验肖像授权及照片使用许可原件</label>
            </>}
            <div className={styles.actions}>
              {tab === "pending" ? <>
                <button className="ui-button ui-button-secondary" type="button" disabled={busy || !reason.trim()} onClick={() => void review("rejected")}>退回补充</button>
                <button className="ui-button ui-button-primary" type="button" disabled={busy || !reason.trim() || !checked} onClick={() => void review("approved")}>通过申请</button>
              </> : <button className="ui-button ui-button-secondary" type="button" disabled={busy || !reason.trim()} onClick={() => void review("revoked")}>撤销授权</button>}
            </div>
          </>}
        </section>
      </>}
    </div>}
  </div>;
}
