"use client";

import { useEffect, useState } from "react";
import type { FilmArtifact, FilmMediaShotView, FilmMediaView, FilmProductionRun } from "@ai-drama/contracts";
import { FilmUploadIcon } from "./film-icons";
import styles from "./film-production.module.css";

export function filmContentUrl(value: string | null | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex -- same-origin media paths must reject control characters
  return typeof value === "string" && value.startsWith("/api/v1/projects/") && !/[\\\u0000-\u001f]/u.test(value) ? value : undefined;
}
const shotState = { waiting_frame: "待生成分镜图", checking_frame: "正在核对画面", ready: "提示词已就绪", stale: "来源已更新", needs_attention: "需要处理" };
export function promptMatchesFrame(shot: FilmMediaShotView): boolean {
  return !!shot.frame && !!shot.prompt && !shot.prompt.stale && shot.state === "ready"
    && shot.prompt.value.frameArtifactId === shot.frame.artifactId
    && shot.prompt.value.frameSha256 === shot.frame.object.checksumSha256
    && shot.prompt.value.inputMode === "verified-image-bytes" && shot.prompt.value.conflicts.length === 0;
}
const promptDraftKey = (runId: string, shotId: string) => `ads-workbench-draft:film:prompt:${runId}:${shotId}`;
type PromptBaseline = { frameId: string | null; frameHash: string | null; promptId: string | null; version: number };
function baselineOf(run: FilmProductionRun, shot: FilmMediaShotView): PromptBaseline {
  return { frameId: shot.frame?.artifactId ?? null, frameHash: shot.frame?.object.checksumSha256 ?? null, promptId: shot.prompt?.artifactId ?? null, version: run.rowVersion };
}

function PromptEditor({ run, shot, busy, onSave, onRegenerate, onBack, onAccept }: {
  run: FilmProductionRun; shot: FilmMediaShotView; busy: boolean;
  onSave: (shot: FilmMediaShotView, text: string, expectedVersion: number) => Promise<boolean>;
  onRegenerate: (shot: FilmMediaShotView, kind: "image" | "prompt") => Promise<boolean>;
  onBack: () => void;
  onAccept?: (artifact: FilmArtifact) => Promise<boolean>;
}) {
  const [text, setText] = useState(shot.prompt?.value.text ?? "");
  const [baseline, setBaseline] = useState<PromptBaseline>(() => baselineOf(run, shot));
  const [dirty, setDirty] = useState(false);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const changed = baseline.frameId !== (shot.frame?.artifactId ?? null) || baseline.frameHash !== (shot.frame?.object.checksumSha256 ?? null) || baseline.promptId !== (shot.prompt?.artifactId ?? null);
  const promptReady = promptMatchesFrame(shot);
  const candidate = run.artifacts.filter((artifact) => artifact.kind === "video_prompt" && artifact.key === `video_prompt:${shot.shot.shotId}` && !artifact.current && !artifact.stale && ["generated", "validated"].includes(artifact.acceptance) && artifact.generation === run.generation && typeof artifact.content.text === "string").sort((a, b) => b.revisionNo - a.revisionNo)[0];
  const candidateMatches = candidate?.content.frameArtifactId === shot.frame?.artifactId && candidate?.content.frameSha256 === shot.frame?.object.checksumSha256;
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(promptDraftKey(run.id, shot.shot.shotId));
      const draft: unknown = raw ? JSON.parse(raw) : null;
      if (draft && typeof draft === "object" && "text" in draft && typeof draft.text === "string" && "baseline" in draft && draft.baseline && typeof draft.baseline === "object") {
        const stored = draft.baseline as PromptBaseline;
        if (typeof stored.version === "number" && (stored.frameId === null || typeof stored.frameId === "string")) {
          setText(draft.text); setBaseline(stored); setDirty(true); setNotice("已恢复尚未保存的提示词编辑。");
        }
      }
    } catch { /* Invalid recovery data never grants source eligibility. */ }
    setDraftLoaded(true);
  }, [run.id, shot.shot.shotId]);
  useEffect(() => {
    if (!draftLoaded) return;
    if (dirty) {
      // Another shot may advance the run while this draft's exact sources stay unchanged.
      if (!changed && run.rowVersion > baseline.version) setBaseline(current => ({ ...current, version: run.rowVersion }));
      return;
    }
    setText(shot.prompt?.value.text ?? ""); setBaseline(baselineOf(run, shot));
  }, [draftLoaded, dirty, changed, baseline.version, shot.prompt?.artifactId, shot.frame?.artifactId, shot.frame?.object.checksumSha256, run.rowVersion]);
  function change(value: string) {
    setText(value); setDirty(true);
    try { window.sessionStorage.setItem(promptDraftKey(run.id, shot.shot.shotId), JSON.stringify({ text: value, baseline })); }
    catch { setNotice("浏览器无法暂存编辑，请在离开前保存。"); }
  }
  function discard() {
    try { window.sessionStorage.removeItem(promptDraftKey(run.id, shot.shot.shotId)); } catch { /* optional local persistence */ }
    setDirty(false); setText(shot.prompt?.value.text ?? ""); setBaseline(baselineOf(run, shot)); setNotice("已读取当前提示词版本。");
  }
  async function copy() {
    if (!promptReady || dirty || busy) return;
    try { await navigator.clipboard.writeText(shot.prompt!.value.text); setNotice("视频提示词已复制。"); }
    catch { setNotice("暂时无法自动复制，请选中提示词文字后复制。"); }
  }
  async function save() {
    if (!promptReady || !dirty || changed || !text.trim()) return;
    if (await onSave(shot, text.trim(), baseline.version)) { discard(); setNotice("已保存提示词版本，采用状态以当前服务器记录为准。"); }
  }
  return <aside className={styles.promptPanel} aria-labelledby="film-prompt-title">
    <button className={`${styles.textButton} ${styles.mobileDetailBack}`} type="button" onClick={onBack}>← 返回分镜列表</button>
    <div className={styles.cardHeader}><div><p className={styles.eyebrow}>镜头 {String(shot.shot.shotNo).padStart(2, "0")}</p><h2 id="film-prompt-title">视频提示词</h2></div><span className={`${styles.badge} ${promptReady ? styles.success : styles.warning}`}>{promptReady ? "基于当前分镜图" : "待核对"}</span></div>
    <p className={`${styles.muted} ${styles.small}`}>{shot.shot.title} · 计划 {(shot.shot.durationMs / 1000).toFixed(1)} 秒 · {run.input.settings.aspectRatio}</p>
    {candidate ? <section className={styles.notice} aria-label="待采用的提示词"><strong>有一版提示词候选待采用</strong><details><summary>查看候选正文</summary><p className={styles.prose} style={{ minHeight: 0, fontSize: 13 }}>{String(candidate.content.text)}</p></details>{!candidateMatches ? <p>候选引用的分镜图已变化，需要重新编译。</p> : null}<button type="button" className={styles.secondary} disabled={busy || dirty || !candidateMatches || candidate.validation.status !== "passed" || !onAccept} onClick={() => { if (onAccept) void onAccept(candidate); }}>采用提示词候选</button></section> : null}
    {shot.prompt?.stale || (dirty && changed) ? <div className={styles.notice}>分镜图或提示词版本已经更新，旧编辑仍保留。请读取新版本后再保存。<button type="button" className={styles.textButton} onClick={discard} disabled={busy}>放弃旧编辑，读取新版本</button></div> : null}
    {shot.prompt ? <>
      <label className={styles.field}>镜头动作与运镜<textarea className={styles.editor} value={text} maxLength={12000} onChange={(event) => change(event.target.value)} disabled={busy || !promptReady} aria-label="视频提示词正文" /></label>
      <div className={styles.promptMeta}><span className={styles.badge}>首帧参考</span><span className={styles.badge}>{shot.prompt.manual ? "人工编辑" : "按图编译"}</span></div>
      {shot.prompt.value.observedImage ? <details><summary>画面依据与连续性检查</summary><p className={styles.small}>{shot.prompt.value.observedImage}</p><ul className={styles.small}>{shot.prompt.value.continuityEvidence.map((value, index) => <li key={index}>{value}</li>)}</ul></details> : null}
      {shot.prompt.value.conflicts.length ? <ul className={styles.notice}>{shot.prompt.value.conflicts.map((value, index) => <li key={index}>{value}</li>)}</ul> : null}
    </> : <div className={styles.empty} style={{ minHeight: 200 }}><p>{shot.frame ? "分镜图已到达，待核对实际画面后编译视频提示词。" : "先准备本镜分镜图，再根据实际画面编译视频提示词。"}</p></div>}
    {notice ? <p role="status" className={`${styles.muted} ${styles.small}`} style={{ marginTop: 12 }}>{notice}</p> : null}
    <div className={styles.actions} style={{ marginTop: 20 }}>
      {dirty ? <button type="button" className={styles.primary} onClick={() => { void save(); }} disabled={busy || changed || !promptReady || !text.trim()}>保存提示词版本</button>
        : <button type="button" className={styles.primary} onClick={() => { void copy(); }} disabled={busy || !promptReady}>复制视频提示词</button>}
      <button type="button" className={styles.secondary} disabled={busy || !shot.frame || dirty} onClick={() => { void onRegenerate(shot, "prompt"); }}>{shot.prompt ? "重新编译" : "按分镜图编译"}</button>
    </div>
    <hr className={styles.divider} style={{ margin: "20px 0" }} />
    <h3>镜头要点</h3><p className={styles.small}>{shot.shot.action}</p><p className={`${styles.small} ${styles.muted}`}>{shot.shot.camera}</p>
    {shot.shot.dialogue.length ? <div className={styles.prose} style={{ minHeight: 0, fontSize: 13 }}>{shot.shot.dialogue.map((line) => `${line.characterId}：${line.text}`).join("\n")}</div> : <p className={`${styles.small} ${styles.muted}`}>本镜无对白。</p>}
  </aside>;
}

export function FilmShotWorkspace({ run, media, busy, onSave, onRegenerate, onDownload, onUploadFrame, onAccept }: {
  run: FilmProductionRun; media: FilmMediaView; busy: boolean;
  onSave: (shot: FilmMediaShotView, text: string, expectedVersion: number) => Promise<boolean>;
  onRegenerate: (shot: FilmMediaShotView, kind: "image" | "prompt") => Promise<boolean>;
  onDownload: (artifactId: string) => Promise<void>;
  onUploadFrame?: (shot: FilmMediaShotView, file: File) => Promise<void>;
  onAccept?: (artifact: FilmArtifact) => Promise<boolean>;
}) {
  const [episode, setEpisode] = useState<number | null>(null);
  const [scene, setScene] = useState<string | null>(null);
  const [shotId, setShotId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [frameVersion, setFrameVersion] = useState<string | null>(null);
  const episodes = [...new Set(media.shots.map((item) => item.shot.episodeNo))].sort((a, b) => a - b);
  const episodeNo = episode && episodes.includes(episode) ? episode : episodes[0];
  const episodeShots = media.shots.filter((item) => item.shot.episodeNo === episodeNo);
  const scenes = [...new Set(episodeShots.map((item) => item.shot.sceneId))];
  const sceneId = scene && scenes.includes(scene) ? scene : scenes[0];
  const shots = episodeShots.filter((item) => item.shot.sceneId === sceneId).sort((a, b) => a.shot.shotNo - b.shot.shotNo);
  const selected = shots.find((item) => item.shot.shotId === shotId) ?? shots[0];
  const frames = selected ? run.artifacts.filter((artifact) => artifact.kind === "frame" && artifact.key === `frame:${selected.shot.shotId}` && artifact.content.object && typeof artifact.content.object === "object").sort((a, b) => b.revisionNo - a.revisionNo) : [];
  const frame = frames.find((artifact) => artifact.id === frameVersion) ?? frames.find((artifact) => artifact.id === selected?.frame?.artifactId) ?? (!selected?.frame ? frames[0] : null);
  const previewCandidate = !!frame && (!frame.current || frame.stale || frame.id !== selected?.frame?.artifactId);
  const frameUrl = frame ? `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${frame.id}/content` : selected?.frame?.contentUrl;
  const ready = shots.filter(promptMatchesFrame).length;
  const packs = media.packages.filter((pack) => !pack.stale && pack.manifest.shots.length > 0 && pack.manifest.shots.every((item) => item.shot.episodeNo === episodeNo && item.shot.sceneId === sceneId));
  if (!media.shots.length) return <section className={styles.card}><div className={styles.empty}><span className={styles.emptyIcon} aria-hidden="true">▧</span><h2>分镜尚未就绪</h2><p>剧本、资产和表演依据准备完成后，系统将逐镜规划画面并生成视频提示词。</p></div></section>;
  return <>
    <div className={styles.scopeBar}><div className={styles.scopeSelectors}>
      <label className={styles.desktopSceneSelector}><span className={styles.screenreader}>选择集数</span><select className={styles.select} value={episodeNo} onChange={(event) => { setEpisode(Number(event.target.value)); setScene(null); setShotId(null); setDetailOpen(false); }}>{episodes.map((value) => <option key={value} value={value}>第 {value} 集</option>)}</select></label>
      <label className={styles.sceneSelect}><span className={styles.screenreader}>选择场次</span><select className={styles.select} value={sceneId} onChange={(event) => { setScene(event.target.value); setShotId(null); setDetailOpen(false); }}>{scenes.map((id, index) => <option key={id} value={id}>场 {index + 1} · {id}</option>)}</select></label>
      <label className={styles.shotSelectMobile}><span className={styles.screenreader}>选择镜头</span><select className={styles.select} value={selected?.shot.shotId ?? ""} onChange={(event) => setShotId(event.target.value)}>{shots.map((item) => <option key={item.shot.shotId} value={item.shot.shotId}>镜头 {String(item.shot.shotNo).padStart(2, "0")}</option>)}</select></label>
      <label className={styles.mobileSceneSelector}><span className={styles.screenreader}>选择集与场次</span><select className={styles.select} value={`${episodeNo}:${sceneId}`} onChange={(event) => { const [episodeValue, sceneValue] = event.target.value.split(":"); setEpisode(Number(episodeValue)); setScene(sceneValue ?? null); setShotId(null); setDetailOpen(false); }}>{episodes.flatMap((value) => [...new Set(media.shots.filter((item) => item.shot.episodeNo === value).map((item) => item.shot.sceneId))].map((id, index) => <option key={`${value}:${id}`} value={`${value}:${id}`}>第 {value} 集 · 第 {index + 1} 场</option>))}</select></label>
      <span className={`${styles.muted} ${styles.small} ${styles.shotReadyCount}`}>本场 {ready} / {shots.length} 镜提示词就绪</span>
    </div>{!run.input.policy.autoVideo && <button type="button" className={`${styles.secondary} ${styles.desktopPackageDownload}`} disabled={busy || previewCandidate || packs.length !== 1 || ready !== shots.length} onClick={() => { if (packs[0]) void onDownload(packs[0].artifactId); }}>下载本场制作包</button>}</div>
    <div className={styles.mobileShotTabs} role="group" aria-label="镜头内容"><button type="button" aria-pressed={!detailOpen} onClick={() => setDetailOpen(false)}>分镜图</button><button type="button" aria-pressed={detailOpen} onClick={() => setDetailOpen(true)}>视频提示词</button></div>
    <div className={styles.shotLayout}>
      <nav className={styles.sceneList} aria-label="本集场次"><h3>第 {episodeNo} 集</h3>{scenes.map((id, index) => <button key={id} type="button" className={styles.sceneButton} aria-pressed={sceneId === id} onClick={() => { setScene(id); setShotId(null); setDetailOpen(false); }}><strong>场 {String(index + 1).padStart(2, "0")}</strong><span>{episodeShots.find((item) => item.shot.sceneId === id)?.shot.title ?? id}</span><span>{episodeShots.filter((item) => item.shot.sceneId === id).length} 个镜头</span></button>)}</nav>
      {selected ? <section className={`${styles.shotPreviewCard} ${detailOpen ? styles.mobileHidden : ""}`} aria-label="分镜图预览">
        <div className={`${styles.cardHeader} ${styles.shotPreviewHeading}`}><h2>镜头 {String(selected.shot.shotNo).padStart(2, "0")}</h2><span className={`${styles.badge} ${promptMatchesFrame(selected) && !previewCandidate ? styles.success : styles.warning}`}>{previewCandidate ? frame?.stale ? "来源已更新" : "候选分镜图" : shotState[selected.state]}</span></div>
        {frames.length ? <label className={styles.field} style={{ marginBottom: 12 }}>分镜图版本<select value={frame?.id ?? selected.frame?.artifactId ?? ""} onChange={(event) => setFrameVersion(event.target.value)}>{selected.frame && !frames.some((item) => item.id === selected.frame?.artifactId) ? <option value={selected.frame.artifactId}>当前采用版本</option> : null}{frames.map((item) => <option key={item.id} value={item.id}>版本 {item.revisionNo} · {item.stale ? "来源已更新" : item.current ? "当前采用" : "待采用候选"}</option>)}</select></label> : null}
        <div className={styles.shotPreview}>
          {filmContentUrl(frameUrl) ? <img src={filmContentUrl(frameUrl)} alt={`镜头 ${selected.shot.shotNo} 的分镜图${previewCandidate ? "候选" : ""}`} /> : <div className={styles.shotPlaceholder} style={{ aspectRatio: run.input.settings.aspectRatio.replace(":", "/") }}><span className={styles.small}>{run.input.settings.aspectRatio}</span><div><span><FilmUploadIcon size={30} /></span><strong>分镜图待生成</strong><small>每个镜头独立保存</small></div></div>}
        </div>
        {previewCandidate && frame ? <div className={styles.notice} style={{ marginTop: 12 }}><p>正在预览候选分镜图。采用后重新核对提示词与制作包；已有采用版本保持可追溯。</p><button type="button" className={styles.primary} disabled={busy || frame.stale || frame.validation.status !== "passed" || !onAccept} onClick={() => { if (onAccept) void onAccept(frame); }}>采用这张分镜图</button></div> : null}
        <p className={`${styles.small} ${styles.shotDescription}`}>{selected.shot.action}</p>
        <div className={`${styles.actions} ${styles.shotImageActions}`}><button type="button" className={styles.primary} disabled={busy} onClick={() => { void onRegenerate(selected, "image"); }}>{selected.frame ? "重做画面" : "生成分镜图"}</button>
          {onUploadFrame ? <label className={styles.secondary} style={{ cursor: busy ? "not-allowed" : "pointer" }}>上传替换<input className={styles.screenreader} type="file" aria-label="上传分镜图" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void onUploadFrame(selected, file); event.target.value = ""; }} /></label> : null}
        </div>
        <nav className={styles.shotThumbnails} aria-label="本场镜头">{shots.map((item) => <button key={item.shot.shotId} className={styles.shotThumbnail} type="button" aria-pressed={item.shot.shotId === selected.shot.shotId} onClick={() => setShotId(item.shot.shotId)} aria-label={`查看镜头 ${item.shot.shotNo}：${item.shot.title}`}><strong>镜头 {String(item.shot.shotNo).padStart(2, "0")}</strong><span>{promptMatchesFrame(item) ? "已就绪" : item.frame ? "待核对" : "待生成"}</span></button>)}</nav>
      </section> : null}
      {selected ? <div className={!detailOpen ? styles.mobileHidden : ""}>{previewCandidate ? <aside className={styles.promptPanel}><button type="button" className={`${styles.textButton} ${styles.mobileDetailBack}`} onClick={() => setDetailOpen(false)}>← 返回分镜列表</button><h2>视频提示词</h2><p className={styles.notice}>当前查看候选分镜图。先采用该图，再根据实际画面编译提示词。</p></aside> : <PromptEditor key={`${run.id}:${selected.shot.shotId}`} run={run} shot={selected} busy={busy} onSave={onSave} onRegenerate={onRegenerate} onAccept={onAccept} onBack={() => setDetailOpen(false)} />}</div> : null}
    </div>
    {!run.input.policy.autoVideo && <button type="button" className={`${styles.secondary} ${styles.mobilePackageDownload}`} disabled={busy || previewCandidate || packs.length !== 1 || ready !== shots.length} onClick={() => { if (packs[0]) void onDownload(packs[0].artifactId); }}>下载本场制作包</button>}
    <p className={`${styles.muted} ${styles.small}`} style={{ marginTop: 16 }}>计划时长供外部生成参考。重做画面或提示词计入本次预算，旧版本保留，依赖变更后需重新核对。</p>
  </>;
}
