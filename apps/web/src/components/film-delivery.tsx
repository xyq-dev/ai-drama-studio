"use client";

import { useState } from "react";
import { filmMediaObjectSchema, type FilmArtifact, type FilmMediaView, type FilmProductionRun } from "@ai-drama/contracts";
import { filmContentUrl } from "./film-shot-workspace";
import { FILM_RUN_LABELS } from "./film-stage-panel";
import styles from "./film-production.module.css";

const QUALITY_LABELS: Record<string, string> = { decoded: "解码检查", durationMs: "实际时长（毫秒）", hasAudio: "含音轨", subtitles: "字幕检查", passed: "自动检查" };
const FINDING_LABELS: Record<string, string> = { BLACK: "黑场", SILENCE: "静音", NO_VIDEO: "缺少画面", NO_AUDIO: "缺少音轨" };

export function FilmDelivery({ run, media, busy = false, canContinue = false, onAccept, onContinue }: {
  run: FilmProductionRun; media: FilmMediaView; busy?: boolean; canContinue?: boolean;
  onAccept?: (artifact: FilmArtifact) => Promise<boolean>; onContinue?: () => Promise<boolean>;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const pending = run.artifacts.filter(artifact => artifact.runId === run.id && artifact.stage === "postprocess"
    && ["speech", "delivery"].includes(artifact.kind) && artifact.generation === run.generation && !artifact.current && !artifact.stale && !artifact.adoption);
  const candidates = pending.flatMap(artifact => {
    if (artifact.stale || artifact.validation.status !== "passed" || !artifact.validation.checks.length || artifact.validation.checks.some(check => !check.passed)
      || new Set(artifact.dependencies.map(ref => ref.artifactId)).size !== artifact.dependencies.length
      || !artifact.dependencies.every(ref => run.artifacts.some(source => source.runId === run.id && source.id === ref.artifactId
        && source.current && !source.stale && source.contentHash === ref.contentHash
        && (["policy_accepted", "human_approved"].includes(source.acceptance) || source.kind === "configuration" && source.adoption?.mode === "configuration-lock")))) return [];
    const object = filmMediaObjectSchema.safeParse(artifact.content.object);
    if (!object.success || (artifact.kind === "speech" ? object.data.mimeType !== "audio/wav" : !["video/mp4", "video/webm"].includes(object.data.mimeType))) return [];
    return [{ artifact, object: object.data, contentUrl: `/api/v1/projects/${encodeURIComponent(run.projectId)}/film-runs/${encodeURIComponent(run.id)}/media/${encodeURIComponent(artifact.id)}/content` }];
  });
  const speech = candidates.filter(item => item.artifact.kind === "speech");
  const deliveries: FilmMediaView["deliveries"] = [...candidates.filter(item => item.artifact.kind === "delivery").map(item => ({
    artifactId: item.artifact.id, episodeNo: Number(item.artifact.content.episodeNo ?? item.artifact.scope.episodeNos[0]), object: item.object, contentUrl: item.contentUrl,
    quality: item.artifact.content.quality && typeof item.artifact.content.quality === "object" ? item.artifact.content.quality as Record<string, unknown> : {},
  })), ...media.deliveries];
  const delivery = deliveries.find((item) => item.artifactId === selected) ?? deliveries[0];
  const candidateDelivery = candidates.find(item => item.artifact.id === delivery?.artifactId)?.artifact;
  const findings = Array.isArray(delivery?.quality.findings) ? delivery.quality.findings.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
  const qualityState = delivery?.quality.status;
  const source = delivery ? run.artifacts.find((item) => item.id === delivery.artifactId) : null;
  const stopped = run.currentStage === "postprocess" && ["PAUSED", "NEEDS_ATTENTION"].includes(run.state);
  const allDeliveriesAccepted = Array.from({ length: run.input.settings.episodeCount }, (_, index) => index + 1).every(episodeNo => media.deliveries.some(item => item.episodeNo === episodeNo));
  const blocked = busy || run.state === "CANCELED";
  return <div className={styles.deliveryLayout}>
    <div>
    {speech.length ? <section className={styles.card} aria-labelledby="film-speech-candidates"><div className={styles.cardHeader}><div><h2 id="film-speech-candidates">后期待采用</h2><p className={styles.muted}>先试听配音，采用后再继续后期制作。</p></div><span className={`${styles.badge} ${styles.warning}`}>{speech.length} 份配音</span></div>
      {speech.map(({ artifact, object, contentUrl }) => {
        const shot = media.shots.find(item => item.shot.shotId === artifact.content.shotId)?.shot;
        return <article key={artifact.id} aria-label={`待采用配音 ${artifact.content.lineId ?? artifact.id}`} style={{ marginTop: 20 }}>
          <h3>{shot ? `第 ${shot.episodeNo} 集 · 镜头 ${String(shot.shotNo).padStart(2, "0")} 配音` : "配音候选"}</h3>
          {typeof artifact.content.text === "string" ? <p>{artifact.content.text}</p> : null}
          <audio controls preload="metadata" src={contentUrl} aria-label={`配音候选：${artifact.content.text ?? "试听"}`} style={{ display: "block", width: "100%" }} />
          <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 12 }}>实测 {object.durationMs ? `${(object.durationMs / 1000).toFixed(1)} 秒` : "时长待核实"} · 版本 {artifact.revisionNo} · 绑定 {artifact.dependencies.length} 项来源</p>
          <button type="button" className={styles.primary} disabled={blocked || !onAccept} onClick={() => { if (onAccept) void onAccept(artifact); }}>采用配音</button>
        </article>;
      })}
    </section> : null}
    {pending.length > candidates.length ? <p className={styles.notice} role="status">有后期候选的检查、来源或文件信息需要核实，暂不能采用或继续。</p> : null}
    {delivery || !speech.length ? <section className={styles.card}><div className={styles.cardHeader}><div><h2>{candidateDelivery ? "待采用成片" : "成片预览"}</h2><p className={styles.muted}>成片保留完整来源与质量记录。</p></div>{delivery ? <span className={`${styles.badge} ${candidateDelivery ? styles.warning : styles.success}`}>{candidateDelivery ? "候选成片未采用" : "已采用成片"}</span> : null}</div>
      {delivery ? <>
        {deliveries.length > 1 ? <label className={styles.field} style={{ marginBottom: 16 }}>选择成片<select value={delivery.artifactId} onChange={(event) => setSelected(event.target.value)}>{deliveries.map((item) => <option key={item.artifactId} value={item.artifactId}>第 {item.episodeNo} 集 · {candidates.some(candidate => candidate.artifact.id === item.artifactId) ? "待采用" : "已采用"}</option>)}</select></label> : null}
        {filmContentUrl(delivery.contentUrl) ? <video className={styles.player} style={candidateDelivery ? { maxHeight: "min(50vh, 520px)" } : undefined} src={filmContentUrl(delivery.contentUrl)} controls preload="metadata" aria-label={`第 ${delivery.episodeNo} 集${candidateDelivery ? "待采用" : "候选"}成片`} /> : <p className={styles.notice}>当前成片地址不可用，请刷新核实。</p>}
        <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 16 }}>第 {delivery.episodeNo} 集 · 实际时长 {delivery.object.durationMs ? `${(delivery.object.durationMs / 1000).toFixed(1)} 秒` : "待核实"} · {delivery.object.width ?? "—"} × {delivery.object.height ?? "—"}</p>
        {qualityState === "FAIL" ? <p className={styles.notice}>此候选有待复核的质量问题，可先播放查看；自动检查与人工审核分别记录。</p> : null}
        {candidateDelivery ? <button type="button" className={styles.primary} disabled={blocked || !onAccept} onClick={() => { if (onAccept) void onAccept(candidateDelivery); }}>采用成片</button> : null}
      </> : <div className={styles.empty} style={{ minHeight: stopped ? 220 : 400 }}><span className={styles.emptyIcon} aria-hidden="true">▷</span><h2>{run.state === "POSTPROCESSING" ? "正在制作候选成片" : stopped ? "等待继续后期" : "等待成片"}</h2><p>{run.state === "POSTPROCESSING" ? "正在按本次声音策略处理并合成镜头，完成后显示实际成片。" : stopped ? "已采用的配音与视频会保留，继续后期后处理剩余步骤。" : "所需视频全部回传并通过检查后，按本次策略继续后期合成。"}</p></div>}
    </section> : null}
    </div>
    <aside>{run.currentStage === "postprocess" ? <section className={styles.card}><div className={styles.cardHeader}><h2>后期制作</h2><span className={`${styles.badge} ${styles.warning}`}>{FILM_RUN_LABELS[run.state]}</span></div>
      <p className={`${styles.muted} ${styles.small}`}>{pending.length ? "请先预览并采用待确认结果。采用不会自动继续，也不会改变本次声音策略。" : allDeliveriesAccepted ? "所有集数的成片已采用，继续后期仅完成状态汇总。" : "点击继续后期制作将执行剩余步骤，调用计入本次预算。"}</p>
      {stopped ? <button type="button" className={styles.primary} disabled={blocked || !!pending.length || !canContinue || !onContinue} onClick={() => { if (onContinue) void onContinue(); }}>继续后期制作</button> : null}
    </section> : null}<section className={styles.card}><h2>交付检查</h2><dl className={styles.statList}><div><dt>视频就绪</dt><dd>{media.shots.filter((shot) => shot.video).length} / {media.shots.length} 镜</dd></div><div><dt>声音策略</dt><dd>{run.input.policy.audioPolicy === "replace-dialogue" ? "重新配音" : "保留原声"}</dd></div><div><dt>已采用成片</dt><dd>{media.deliveries.length} 集</dd></div></dl>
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
