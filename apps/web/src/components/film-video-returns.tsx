"use client";

import { useEffect, useRef, useState } from "react";
import { FILM_VIDEO_MAX_BYTES, type FilmArtifact, type FilmMediaView, type FilmProductionRun, type FilmVideoUploadStart } from "@ai-drama/contracts";
import { ApiError } from "../lib/studio-client";
import { FilmProductionClient, filmRequestDefinitivelyRejected } from "../lib/film-production-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { filmContentUrl } from "./film-shot-workspace";
import { FilmUploadIcon } from "./film-icons";
import styles from "./film-production.module.css";

interface UploadJournal { runId: string; projectId: string; key: string; completeKey: string; body: FilmVideoUploadStart; uploadId: string | null; transferred: boolean }
const journalKey = (projectId: string, runId: string) => `ads-workbench-draft:film:upload:${projectId}:${runId}`;
function readJournal(projectId: string, runId: string): UploadJournal | null {
  try {
    const raw = sessionStorage.getItem(journalKey(projectId, runId));
    const value = raw ? JSON.parse(raw) as UploadJournal : null;
    if (value?.projectId === projectId && value.runId === runId && value.key && value.completeKey && value.body?.packageArtifactId && value.body.unitId) return value;
  } catch { /* Storage is optional on read. Writes are required before a transfer starts. */ }
  return null;
}
const uploadLabels = { CREATED: "等待传输", UPLOADING: "传输中", UPLOADED: "传输完成，待校验", VALIDATING: "正在校验", READY: "校验通过", STALE: "来源过期，已存历史", FAILED: "校验失败" };
const expiredUploadNotice = "上次上传会话已过期，已结束该会话。请重新选择文件开始新上传。";

export function FilmVideoReturns({ run, media, client, blocked, onRefresh, onDownload, onAccept }: {
  run: FilmProductionRun; media: FilmMediaView; client: FilmProductionClient; blocked: boolean;
  onRefresh: () => Promise<void>; onDownload: (artifactId: string) => Promise<void>;
  onAccept?: (artifact: FilmArtifact) => Promise<boolean>;
}) {
  const [packageId, setPackageId] = useState<string | null>(null);
  const [unitId, setUnitId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState<UploadJournal | null>(null);
  const [phase, setPhase] = useState<"idle" | "creating" | "uploading" | "validating">("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);
  const wasOpen = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const activePackages = media.packages.filter((pack) => !pack.stale);
  const newestUploads = [...media.uploads].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selectedPackage = (pending ? media.packages : activePackages).find((pack) => pack.artifactId === (pending?.body.packageArtifactId ?? packageId)) ?? (pending ? undefined : activePackages[0]);
  const selectedUnit = selectedPackage?.manifest.units.find((unit) => unit.unitId === (pending?.body.unitId ?? unitId)) ?? selectedPackage?.manifest.units[0];
  const readyShots = media.shots.filter((shot) => !!shot.video).length;
  const working = phase !== "idle";
  useModalKeyboard(modalOpen, dialog, () => setModalOpen(false));
  useEffect(() => {
    if (modalOpen) { wasOpen.current = true; dialog.current?.querySelector<HTMLElement>("button, select, input")?.focus(); }
    else if (wasOpen.current) { wasOpen.current = false; opener.current?.focus(); }
  }, [modalOpen]);
  useEffect(() => { setPending(readJournal(run.projectId, run.id)); }, [run.id, run.projectId]);
  useEffect(() => () => { controller.current?.abort(); }, []);
  useEffect(() => {
    if (!pending?.uploadId || working) return;
    const upload = media.uploads.find((item) => item.id === pending.uploadId);
    // Only server evidence retires a session. A local clock deadline does not settle an unknown request.
    if (upload && (["READY", "STALE", "FAILED"].includes(upload.state) || upload.error?.code === "FILM_UPLOAD_EXPIRED")) {
      try { sessionStorage.removeItem(journalKey(run.projectId, run.id)); } catch { /* server evidence is authoritative */ }
      setPending(null); setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setNotice(upload.error?.code === "FILM_UPLOAD_EXPIRED" ? expiredUploadNotice : upload.state === "READY" ? "视频已通过校验，已绑定制作包中的镜头。" : upload.error?.message ?? uploadLabels[upload.state]);
    }
  }, [media.uploads, pending, run.id, run.projectId, working]);
  function remember(value: UploadJournal) {
    sessionStorage.setItem(journalKey(run.projectId, run.id), JSON.stringify(value));
    setPending(value);
  }
  async function transfer() {
    if (blocked || working || (!pending && (!selectedPackage || !selectedUnit))) return;
    setError(null); setNotice(null);
    let held = pending;
    try {
      if (!held?.transferred) {
        if (!file) throw new Error("请选择要回传的视频文件。");
        if (!["video/mp4", "video/webm"].includes(file.type) || file.size < 1 || file.size > FILM_VIDEO_MAX_BYTES) throw new Error("请选择不超过 512 MiB 的 MP4 或 WebM 视频。");
        if (held && (file.name !== held.body.fileName || file.size !== held.body.byteSize || file.type !== held.body.contentType)) throw new Error("上次上传尚未核实，请重新选择相同名称、大小和格式的文件以继续原会话。");
      }
      if (!held) {
        held = { projectId: run.projectId, runId: run.id, key: crypto.randomUUID(), completeKey: crypto.randomUUID(), uploadId: null, transferred: false,
          body: { expectedVersion: run.rowVersion, packageArtifactId: selectedPackage!.artifactId, manifestHash: selectedPackage!.manifest.manifestHash, unitId: selectedUnit!.unitId,
            fileName: file!.name, byteSize: file!.size, contentType: file!.type as "video/mp4" | "video/webm" } };
        remember(held);
      }
      if (!held.uploadId) {
        setPhase("creating");
        const upload = await client.createVideoUpload(run.projectId, run.id, held.body, held.key);
        held = { ...held, uploadId: upload.id, transferred: ["UPLOADED", "VALIDATING", "READY", "STALE"].includes(upload.state) };
        remember(held);
      }
      if (!held.transferred) {
        setPhase("uploading"); controller.current = new AbortController();
        await client.putVideoObject(run.projectId, run.id, held.uploadId!, file!, controller.current.signal);
        held = { ...held, transferred: true }; remember(held);
      }
      setPhase("validating");
      const result = await client.completeVideoUpload(run.projectId, run.id, held.uploadId!, held.completeKey);
      if (["READY", "STALE", "FAILED"].includes(result.state)) {
        sessionStorage.removeItem(journalKey(run.projectId, run.id)); setPending(null); setFile(null);
        if (fileInput.current) fileInput.current.value = "";
        if (result.state === "READY") setModalOpen(false);
      }
      setNotice(result.state === "READY" ? "视频已通过校验，后续按本次制作策略继续。" : uploadLabels[result.state]);
      await onRefresh();
    } catch (caught) {
      const expired = caught instanceof ApiError && caught.code === "FILM_UPLOAD_EXPIRED" && filmRequestDefinitivelyRejected(caught);
      if (held && (expired || !held.uploadId && filmRequestDefinitivelyRejected(caught))) {
        try { sessionStorage.removeItem(journalKey(run.projectId, run.id)); } catch { /* leave recovery data if storage is blocked */ }
        setPending(null);
        if (expired) {
          setFile(null);
          if (fileInput.current) fileInput.current.value = "";
          setNotice(expiredUploadNotice);
        }
        await onRefresh();
      }
      setError(expired ? null : caught instanceof ApiError ? caught.detail : caught instanceof Error && caught.name === "AbortError" ? "已停止传输。原会话保留，可重新选择同一文件继续。" : caught instanceof Error ? caught.message : "回传没有完成，原上传会话已保留。");
    } finally { setPhase("idle"); controller.current = null; }
  }
  return <>
    <div className={styles.videoLayout}>
      <section className={styles.card}>
        <div className={styles.cardHeader}><div><h2>本集视频</h2><span className={`${styles.badge} ${readyShots === media.shots.length && readyShots > 0 ? styles.success : styles.warning}`}>{readyShots} / {media.shots.length} 镜已就绪</span></div><button ref={opener} type="button" className={styles.primary} disabled={blocked || (!activePackages.length && !pending)} onClick={() => setModalOpen(true)}>{working ? "查看上传进度" : pending ? "继续上次上传" : "上传视频"}</button></div>
        {activePackages.length || pending ? <>
          <div className={styles.uploadGuide}><FilmUploadIcon /><div><strong>选择制作包对应的视频</strong><p>支持单镜或同一生成单元的连续多镜；上传后验证来源版本。</p></div></div>
          {working ? <p className={styles.notice} role="status">{phase === "uploading" ? "视频正在传输，可查看上传进度。" : phase === "creating" ? "正在建立上传会话。" : "视频正在校验，传输完成尚不代表可用。"}</p> : null}
          {pending && !working ? <p className={styles.notice}>上次回传尚未确认，请继续原上传会话。已传输的文件不会按每个镜头重复存储。</p> : null}
          <div className={styles.videoRows}>{activePackages.flatMap((pack) => pack.manifest.units.map((unit, index) => {
            const shots = unit.shots.map((ref) => media.shots.find((item) => item.shot.shotId === ref.shotId)).filter((item) => !!item);
            const upload = newestUploads.find((item) => item.packageArtifactId === pack.artifactId && item.unitId === unit.unitId);
            const ready = shots.length === unit.shots.length && shots.every((item) => !!item.video);
            const packArtifact = run.artifacts.find(artifact => artifact.id === pack.artifactId);
            const candidate = upload?.state === "READY" && packArtifact ? run.artifacts.find(artifact => artifact.id === upload.videoArtifactId
              && artifact.kind === "external_video" && !artifact.current && !artifact.stale && !artifact.adoption
              && artifact.generation === run.generation && artifact.validation.status === "passed"
              && artifact.dependencies.some(source => source.artifactId === packArtifact.id && source.contentHash === packArtifact.contentHash)) : undefined;
            return <article className={styles.uploadUnit} key={`${pack.artifactId}:${unit.unitId}`}><h3>镜头 {shots.map((item) => String(item.shot.shotNo).padStart(2, "0")).join("、")} · {unit.shots.length > 1 ? "连续生成单元" : "单镜头"}</h3><p>{shots[0]?.shot.title ?? `视频段 ${index + 1}`} · {(unit.durationMs / 1000).toFixed(1)} 秒</p><span className={`${styles.badge} ${ready && !candidate ? styles.success : styles.warning}`}>{candidate ? "新视频待采用" : ready ? "视频已就绪" : upload ? uploadLabels[upload.state] : "等待上传"}</span>{upload?.error ? <p className={styles.error} style={{ marginTop: 12, marginBottom: 0 }}>{upload.error.message}</p> : null}
              {candidate ? <div className={styles.actions} style={{ marginTop: 12 }}><a className={styles.secondary} href={`/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${candidate.id}/content`} target="_blank" rel="noreferrer">预览待采用视频</a><button type="button" className={styles.primary} disabled={blocked || working || !onAccept} onClick={() => { if (onAccept) void onAccept(candidate); }}>采用视频</button></div> : null}</article>;
          }))}</div>
        </> : <div className={styles.empty}><h3>等待可用制作包</h3><p>分镜图与视频提示词就绪后，可下载制作包，在外部生成视频，再回到这里上传。</p></div>}
        {!modalOpen && error ? <p className={styles.error} role="alert" style={{ marginTop: 16 }}>{error}</p> : null}
        {!modalOpen && notice ? <p className={styles.notice} role="status" style={{ marginTop: 16 }}>{notice}</p> : null}
        {media.uploads.length ? <details style={{ marginTop: 24 }}><summary>回传记录（{media.uploads.length}）</summary><div className={styles.videoRows} style={{ marginTop: 12 }}>{newestUploads.map((upload) => {
          const shot = media.shots.find((item) => item.video?.artifactId === upload.videoArtifactId);
          return <article key={upload.id} className={styles.videoRow}><div className={styles.videoThumb}>{filmContentUrl(shot?.frame?.contentUrl) ? <img src={filmContentUrl(shot?.frame?.contentUrl)} alt="对应分镜图" /> : <span aria-hidden="true">▷</span>}</div><div><h3>{upload.fileName}</h3><p>{(upload.byteSize / 1024 / 1024).toFixed(1)} MiB</p><span className={`${styles.badge} ${upload.state === "READY" ? styles.success : upload.state === "FAILED" || upload.state === "STALE" ? styles.warning : ""}`}>{uploadLabels[upload.state]}</span>{upload.error ? <p style={{ color: "var(--studio-error)" }}>{upload.error.message}</p> : null}</div>
            <div className={styles.actions}>{filmContentUrl(shot?.video?.contentUrl) ? <a className={styles.secondary} href={filmContentUrl(shot?.video?.contentUrl)} target="_blank" rel="noreferrer">查看视频</a> : null}</div></article>;
        })}</div></details> : null}
      </section>
      <aside>
        <section className={styles.card}><h2>回传与后期</h2><dl className={styles.statList}><div><dt>原视频声音</dt><dd>{run.input.policy.audioPolicy === "replace-dialogue" ? "关闭，重新配音" : "保留，不重复配音"}</dd></div><div><dt>后期接续</dt><dd>{run.input.policy.autoPostprocess ? "校验就绪后自动继续" : "等待手动继续"}</dd></div><div><dt>字幕策略</dt><dd>{run.input.policy.audioPolicy === "replace-dialogue" ? "按实测配音时长制作" : "保留视频内嵌字幕"}</dd></div></dl><div className={styles.infoCard}><h3>上传完成后仍需校验</h3><p>时长、画幅、解码或来源冲突会显示原因，未通过的文件不会进入后期。</p></div><div className={styles.infoCard}><h3>全部必需镜头就绪后继续</h3><p>{run.input.policy.audioPolicy === "replace-dialogue" ? "去除原视频音轨，按本次策略配音、字幕和合成。" : "保留外部视频原声及内嵌字幕；本模式不自动转录或重新校准字幕。"}任务可暂停，已接收文件保留。</p></div></section>
        <section className={styles.card}><h2>制作包</h2>{media.packages.length ? <ul className={styles.eventList}>{media.packages.map((pack) => <li key={pack.artifactId}><strong>{pack.manifest.shots[0]?.shot.title ?? "本场"}</strong><p className={`${styles.muted} ${styles.small}`}>{pack.manifest.shots.length} 镜 · {pack.manifest.units.length} 段视频{pack.stale ? " · 来源已过期" : ""}</p><button type="button" className={styles.textButton} disabled={pack.stale || blocked} onClick={() => { void onDownload(pack.artifactId); }}>下载制作包</button></li>)}</ul> : <p className={styles.muted}>尚未生成制作包。</p>}</section>
      </aside>
    </div>
    {modalOpen ? <div className={styles.modalBackdrop} onClick={(event) => { if (event.target === event.currentTarget) setModalOpen(false); }}><div ref={dialog} className={styles.uploadDialog} role="dialog" aria-modal="true" aria-labelledby="film-video-upload-title" aria-describedby="film-video-upload-description">
          <div className={styles.cardHeader}><h2 id="film-video-upload-title">回传镜头视频</h2><button className={styles.closeDialog} aria-label="关闭上传窗口" type="button" onClick={() => setModalOpen(false)}>×</button></div><p id="film-video-upload-description" className={styles.muted}>选择本视频对应的制作包和镜头。上传后校验真实媒体与来源版本。</p>
          <div className={styles.fieldRow} style={{ gridTemplateColumns: "1fr 1fr" }}>
            <label className={styles.field}>对应制作包<select value={selectedPackage?.artifactId ?? ""} disabled={working || !!pending || blocked} onChange={(event) => { setPackageId(event.target.value); setUnitId(null); }}>{(pending ? media.packages : activePackages).map((pack, index) => <option key={pack.artifactId} value={pack.artifactId}>制作包 {index + 1} · {pack.manifest.shots[0]?.shot.title ?? "本场"}</option>)}</select></label>
            <label className={styles.field}>覆盖镜头<select value={selectedUnit?.unitId ?? ""} disabled={working || !!pending || blocked} onChange={(event) => setUnitId(event.target.value)}>{selectedPackage?.manifest.units.map((unit, index) => <option key={unit.unitId} value={unit.unitId}>视频段 {index + 1} · {unit.shots.length} 镜 · {(unit.durationMs / 1000).toFixed(1)} 秒</option>)}</select></label>
          </div>
          {selectedUnit ? <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 12 }}>本视频绑定：{selectedUnit.shots.map((shot) => `镜头 ${media.shots.find((item) => item.shot.shotId === shot.shotId)?.shot.shotNo ?? "—"}（${(shot.startMs / 1000).toFixed(1)}–${(shot.endMs / 1000).toFixed(1)} 秒）`).join("、")}</p> : null}
          <div className={styles.uploadBox}><span className={styles.emptyIcon}><FilmUploadIcon /></span><strong>{working ? phase === "creating" ? "正在建立上传会话" : phase === "uploading" ? "正在传输视频" : "正在校验视频" : pending ? "继续上次上传" : "选择外部生成的视频"}</strong><p className={`${styles.muted} ${styles.small}`}>MP4 / WebM，最多 512 MiB。文件名不会用于猜测镜头归属。</p>
            {!pending?.transferred ? <><label className={styles.secondary}>选择视频文件<input ref={fileInput} className={styles.screenreader} type="file" accept="video/mp4,video/webm" aria-label="选择回传视频" disabled={working || blocked} onChange={(event) => { setFile(event.target.files?.[0] ?? null); setError(null); }} /></label>{file ? <p className={styles.small}>{file.name} · {(file.size / 1024 / 1024).toFixed(1)} MiB</p> : null}</> : <p className={styles.small}>{pending.body.fileName} · 已传输，等待核实校验结果</p>}
            {working ? <progress className={styles.progress} aria-label={phase === "uploading" ? "视频传输进度" : "视频校验进度"} /> : null}
            <div className={styles.actions}><button type="button" className={styles.primary} disabled={working || blocked || (!file && !pending?.transferred)} onClick={() => { void transfer(); }}>{pending?.transferred ? "核实视频校验" : pending ? "继续原上传" : "开始上传"}</button>
              {phase === "uploading" ? <button type="button" className={styles.secondary} onClick={() => controller.current?.abort()}>停止传输</button> : null}</div>
          </div>
          {pending && !working ? <p className={styles.notice} style={{ marginTop: 16 }}>上次回传尚未确认，请继续原上传会话。已传输的文件不会按每个镜头重复存储。</p> : null}
        {error ? <p className={styles.error} role="alert" style={{ marginTop: 16 }}>{error}</p> : null}
        {notice ? <p className={styles.notice} role="status" style={{ marginTop: 16 }}>{notice}</p> : null}
      </div></div> : null}
  </>;
}
