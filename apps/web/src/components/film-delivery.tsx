"use client";

import { useState } from "react";
import type { FilmMediaView, FilmProductionRun } from "@ai-drama/contracts";
import { filmContentUrl } from "./film-shot-workspace";
import styles from "./film-production.module.css";

const QUALITY_LABELS: Record<string, string> = { decoded: "解码检查", durationMs: "实际时长（毫秒）", hasAudio: "含音轨", subtitles: "字幕检查", passed: "自动检查" };
const FINDING_LABELS: Record<string, string> = { BLACK: "黑场", SILENCE: "静音", NO_VIDEO: "缺少画面", NO_AUDIO: "缺少音轨" };

export function FilmDelivery({ run, media }: { run: FilmProductionRun; media: FilmMediaView }) {
  const [selected, setSelected] = useState<string | null>(null);
  const delivery = media.deliveries.find((item) => item.artifactId === selected) ?? media.deliveries[0];
  const findings = Array.isArray(delivery?.quality.findings) ? delivery.quality.findings.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
  const qualityState = delivery?.quality.status;
  const source = delivery ? run.artifacts.find((item) => item.id === delivery.artifactId) : null;
  return <div className={styles.deliveryLayout}>
    <section className={styles.card}><div className={styles.cardHeader}><div><h2>成片预览</h2><p className={styles.muted}>候选成片保留完整来源与质量记录。</p></div>{delivery ? <span className={`${styles.badge} ${styles.warning}`}>候选成片</span> : null}</div>
      {delivery ? <>
        {media.deliveries.length > 1 ? <label className={styles.field} style={{ marginBottom: 16 }}>选择成片<select value={delivery.artifactId} onChange={(event) => setSelected(event.target.value)}>{media.deliveries.map((item) => <option key={item.artifactId} value={item.artifactId}>第 {item.episodeNo} 集</option>)}</select></label> : null}
        {filmContentUrl(delivery.contentUrl) ? <video className={styles.player} src={filmContentUrl(delivery.contentUrl)} controls preload="metadata" aria-label={`第 ${delivery.episodeNo} 集候选成片`} /> : <p className={styles.notice}>当前成片地址不可用，请刷新核实。</p>}
        <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 16 }}>第 {delivery.episodeNo} 集 · 实际时长 {delivery.object.durationMs ? `${(delivery.object.durationMs / 1000).toFixed(1)} 秒` : "待核实"} · {delivery.object.width ?? "—"} × {delivery.object.height ?? "—"}</p>
        {qualityState === "FAIL" ? <p className={styles.notice}>此候选有待复核的质量问题，可先播放查看；自动检查与人工审核分别记录。</p> : null}
      </> : <div className={styles.empty} style={{ minHeight: 400 }}><span className={styles.emptyIcon} aria-hidden="true">▷</span><h2>{run.state === "POSTPROCESSING" ? "正在制作候选成片" : "等待成片"}</h2><p>{run.state === "POSTPROCESSING" ? "正在按本次声音策略处理并合成镜头，完成后显示实际成片。" : "所需视频全部回传并通过检查后，按本次策略继续后期合成。"}</p></div>}
    </section>
    <aside><section className={styles.card}><h2>交付检查</h2><dl className={styles.statList}><div><dt>视频就绪</dt><dd>{media.shots.filter((shot) => shot.video).length} / {media.shots.length} 镜</dd></div><div><dt>声音策略</dt><dd>{run.input.policy.audioPolicy === "replace-dialogue" ? "重新配音" : "保留原声"}</dd></div><div><dt>已有候选</dt><dd>{media.deliveries.length} 集</dd></div></dl>
      <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 16 }}>{run.input.policy.audioPolicy === "replace-dialogue" ? "去除原视频音轨，字幕依据实测配音时长生成。" : "保留外部视频原声与内嵌字幕，本模式不自动转录或校准字幕。"}</p>
      {delivery ? <div style={{ marginTop: 20 }}><h3>质量记录</h3>{qualityState ? <p><span className={`${styles.badge} ${qualityState === "PASS" ? styles.success : styles.warning}`}>{qualityState === "PASS" ? "自动检查通过" : qualityState === "FAIL" ? "需要人工复核" : "检查尚未确认"}</span></p> : null}
        {Object.keys(delivery.quality).length ? <dl className={styles.statList}>{Object.entries(delivery.quality).filter(([key, value]) => key in QUALITY_LABELS && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")).map(([key, value]) => <div key={key}><dt>{QUALITY_LABELS[key]}</dt><dd>{typeof value === "boolean" ? value ? "通过" : "未通过" : String(value)}</dd></div>)}</dl> : <p className={styles.muted}>等待质量报告。</p>}
        {findings.length ? <ul className={styles.eventList}>{findings.map((finding, index) => <li key={index}><strong>{FINDING_LABELS[String(finding.code)] ?? "待复核问题"}</strong>{typeof finding.startMs === "number" && typeof finding.endMs === "number" ? <p className={styles.small}>{(finding.startMs / 1000).toFixed(1)}–{(finding.endMs / 1000).toFixed(1)} 秒</p> : null}</li>)}</ul> : qualityState === "PASS" ? <p className={`${styles.small} ${styles.muted}`}>未记录需复核的问题。</p> : null}
        {source ? <p className={`${styles.small} ${styles.muted}`}>版本 {source.revisionNo} · 绑定 {source.dependencies.length} 项来源</p> : null}
      </div> : null}
      <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 20 }}>自动检查通过与人工审核分别记录。本页不自动发布作品。</p>
    </section></aside>
  </div>;
}
