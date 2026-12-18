"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FilmArtifact, type FilmMediaShotView, type FilmMediaView, type FilmProductionOptions, type FilmProductionRun, type FilmProductionStart, type FilmStage,
} from "@ai-drama/contracts";
import {
  FilmProductionClient, clearFilmPending, filmRequestDefinitivelyRejected, readFilmPending, rememberFilmPending, type FilmPendingRequest,
} from "../lib/film-production-client";
import { ApiError } from "../lib/studio-client";
import { filmReworkTarget } from "../lib/film-rework-scope";
import { WORKBENCH_DRAFTS_CLEARED_EVENT } from "../lib/script-workbench-drafts";
import { FilmWritingHistory, FILM_VIEWS as VIEWS } from "./film-creation";
import { CreatorShell } from "./creator-shell";
import { FilmProductionStartForm, emptyFilmStart } from "./film-production-start";
import { FILM_RUN_LABELS, FilmStagePanel, FilmStageStrip } from "./film-stage-panel";
import { FilmShotWorkspace } from "./film-shot-workspace";
import { FilmVideoReturns } from "./film-video-returns";
import { FilmAutoWorkbench } from "./film-auto-workbench";
import { FilmAutoProgress } from "./film-auto-progress";
import { FilmDelivery } from "./film-delivery";
import styles from "./film-production.module.css";

const defaultClient = new FilmProductionClient();
type View = (typeof VIEWS)[number]["key"];
const isView = (value: string): value is View => VIEWS.some((view) => view.key === value);
const startDraftKey = (projectId: string) => `ads-workbench-draft:film:start:${projectId}`;
const message = (error: unknown) => error instanceof ApiError ? error.detail : error instanceof Error ? error.message : "操作没有完成，请稍后重试。";

export function FilmProductionWorkspace({ projectId, selectedRunId, writingId, initialView = "flow", client = defaultClient }: {
  projectId: string; selectedRunId?: string; writingId?: string; initialView?: string; client?: FilmProductionClient;
}) {
  const [autoWorkbench, setAutoWorkbench] = useState(false);
  const [view, setView] = useState<View>(isView(initialView) ? initialView : "flow");
  const [title, setTitle] = useState("制作工作台");
  const [projectVersion, setProjectVersion] = useState<number | undefined>();
  const [options, setOptions] = useState<FilmProductionOptions | null>(null);
  const [run, setRun] = useState<FilmProductionRun | null>(null);
  const [media, setMedia] = useState<FilmMediaView | null>(null);
  const [loading, setLoading] = useState(true);
  const [runRead, setRunRead] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<FilmPendingRequest | null>(null);
  const [showStart, setShowStart] = useState(false);
  const [start, setStart] = useState<FilmProductionStart>(() => emptyFilmStart());
  const [stage, setStage] = useState<FilmStage>("synopsis");
  const activeRun = useRef<FilmProductionRun | null>(null);
  const reading = useRef<Promise<void> | null>(null);
  const writing = useRef(false);
  const mounted = useRef(true);
  const stageChosen = useRef(false);
  const navigation = useRef<HTMLElement>(null);

  const adoptRun = useCallback((value: FilmProductionRun) => {
    if (value.projectId !== projectId || (activeRun.current?.id === value.id && activeRun.current.rowVersion > value.rowVersion)) return;
    const changedRun = activeRun.current?.id !== value.id;
    activeRun.current = value;
    setRun(value);
    if (changedRun) setMedia(null);
    if (!stageChosen.current && value.currentStage && value.currentStage !== "postprocess") setStage(value.currentStage);
  }, [projectId]);

  const refresh = useCallback(async function readLatest(force = false): Promise<void> {
    if (reading.current) { await reading.current; if (force) return readLatest(true); return; }
    const task = (async () => {
    try {
      const id = activeRun.current?.id ?? selectedRunId;
      const next = id ? await client.get(projectId, id) : await client.latest(projectId);
      if (!mounted.current) return;
      setRunRead(true); setReadError(null);
      if (next) {
        adoptRun(next);
        if (force && next.blockers.some(b => b.code === "FILM_AWAITING_TTS" || b.code === "FILM_AWAITING_VIDEO")) {
          setOptions(null);
          const latest = await client.options();
          if (!mounted.current) return;
          setOptions(latest);
        }
        try {
          const nextMedia = await client.media(projectId, next.id);
          if (mounted.current && activeRun.current?.id === next.id && nextMedia.runVersion > activeRun.current.rowVersion) adoptRun(await client.get(projectId, next.id));
          if (mounted.current && activeRun.current?.id === next.id && nextMedia.runVersion === activeRun.current.rowVersion) { setMedia(nextMedia); setMediaError(null); }
        } catch (error) { if (mounted.current) setMediaError(message(error)); }
      } else if (!activeRun.current) { setRun(null); setMedia(null); }
    } catch (error) { if (mounted.current) setReadError(message(error)); }
    finally { if (mounted.current) setLoading(false); }
    })();
    reading.current = task;
    try { await task; } finally { if (reading.current === task) reading.current = null; }
  }, [adoptRun, client, projectId, selectedRunId]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    try {
      setPending(readFilmPending(window.sessionStorage, projectId));
      const raw = window.sessionStorage.getItem(startDraftKey(projectId));
      if (raw) {
        const saved = JSON.parse(raw) as FilmProductionStart;
        if (saved && typeof saved.idea === "string" && saved.settings && saved.policy && Array.isArray(saved.sourceArtifacts)) setStart(saved);
      }
    } catch { /* A rejected browser draft never replaces server state. */ }
    void Promise.allSettled([
      client.options(controller.signal).then((value) => { if (mounted.current) setOptions(value); }),
      client.project(projectId, controller.signal).then((value) => { if (mounted.current) { setTitle(value.title); setProjectVersion(value.version); } }),
    ]).then((results) => {
      if (!mounted.current) return;
      for (const result of results) if (result.status === "rejected" && !(result.reason instanceof Error && result.reason.name === "AbortError")) setReadError(message(result.reason));
    });
    void refresh();
    const onClear = () => { setPending(null); setStart(emptyFilmStart()); setActionError(null); };
    window.addEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, onClear);
    return () => { mounted.current = false; controller.abort(); window.removeEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, onClear); };
  }, [client, projectId, refresh]);

  useEffect(() => {
    if (!run || ["CANCELED", "FAILED", "PREVIEW_READY", "PAUSED"].includes(run.state)) return;
    const timer = window.setInterval(() => { void refresh(); }, 3000);
    return () => window.clearInterval(timer);
  }, [run?.id, run?.state, refresh]);

  const changeView = (next: View) => {
    setView(next); setShowStart(false);
    if (next === "script") { setStage("screenplay"); stageChosen.current = true; }
    const url = new URL(window.location.href); url.searchParams.set("view", next);
    if (activeRun.current) url.searchParams.set("run", activeRun.current.id);
    window.history.replaceState(null, "", `${url.pathname}${url.search}`);
  };
  const changeStart = (value: FilmProductionStart) => {
    setStart(value);
    try { window.sessionStorage.setItem(startDraftKey(projectId), JSON.stringify(value)); }
    catch { setNotice("浏览器无法暂存创作设置，请在离开前保存重要内容。"); }
  };
  async function submit(request: FilmPendingRequest): Promise<boolean> {
    if (writing.current || (pending && request.key !== pending.key)) return false;
    writing.current = true; setBusy(true); setActionError(null); setNotice(null);
    try {
      rememberFilmPending(window.sessionStorage, request); setPending(request);
      const next = await client.submit(request);
      if (!mounted.current) return false;
      clearFilmPending(window.sessionStorage, request); setPending(null); adoptRun(next); setRunRead(true); setShowStart(false);
      if (request.kind === "start") { window.sessionStorage.removeItem(startDraftKey(projectId)); setView("flow"); const url = new URL(window.location.href); url.searchParams.set("run", next.id); url.searchParams.set("view", "flow"); window.history.replaceState(null, "", `${url.pathname}${url.search}`); }
      setNotice(request.kind === "start" ? "自动制作任务已受理。" : request.kind === "edit" ? "已保存新候选，检查通过后可采用。" : "操作已保存。");
      await refresh(true);
      return true;
    } catch (error) {
      if (filmRequestDefinitivelyRejected(error)) {
        try { clearFilmPending(window.sessionStorage, request); } catch { /* keep the old identity if storage cannot be updated */ }
        setPending(null);
      }
      setActionError(error instanceof ApiError && error.status === 409 ? `${error.detail} 你的输入已保留，请核对最新版本后再提交。` : message(error));
      await refresh(true); return false;
    } finally { writing.current = false; if (mounted.current) setBusy(false); }
  }
  async function download(artifactId: string) {
    if (!run || busy) return;
    setActionError(null); setBusy(true);
    try {
      const result = await client.downloadPackage(projectId, run.id, artifactId);
      if (!result.ok) { setActionError(result.message); if (result.refresh) await refresh(); return; }
      const url = URL.createObjectURL(result.blob), anchor = document.createElement("a");
      anchor.href = url; anchor.download = result.filename; document.body.append(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setActionError(message(error)); }
    finally { setBusy(false); }
  }
  async function uploadFrame(shot: FilmMediaShotView, file: File) {
    if (!run || busy || pending) return;
    const source = run;
    setBusy(true); setActionError(null);
    try {
      const assetId = await client.uploadFrameFile(projectId, file);
      await submit(client.frameRequest(source, shot.shot.shotId, assetId));
    } catch (error) { setActionError(message(error)); }
    finally { setBusy(false); }
  }
  const disabled = busy || !!pending;
  const chooseStage = (key: FilmStage) => { setStage(key); stageChosen.current = true; };
  const editArtifact = (artifact: FilmArtifact, content: Record<string, unknown>) => run ? submit(client.editRequest(run, artifact, content)) : Promise.resolve(false);
  const acceptArtifact = (artifact: FilmArtifact) => run ? submit(client.acceptRequest(run, artifact)) : Promise.resolve(false);
  const rework = (key: FilmStage, instruction: string, artifact: FilmArtifact | null) => {
    if (!run) return Promise.resolve(false);
    const target = filmReworkTarget(run, key, artifact);
    if (!target) { setActionError("此成果缺少可定位的修改范围，暂不能重做。"); return Promise.resolve(false); }
    return submit(client.reworkRequest(run, { stage: key, instruction, scope: target.scope }));
  };
  const regenerate = (shot: FilmMediaShotView, kind: "image" | "prompt") => run ? submit(client.regenerateRequest(run, shot.shot.shotId, kind)) : Promise.resolve(false);
  const savePrompt = (shot: FilmMediaShotView, text: string, expectedVersion: number) => run && shot.frame
    ? submit(client.promptRequest({ ...run, rowVersion: expectedVersion }, shot.shot.shotId, shot.frame.artifactId, shot.frame.object.checksumSha256, text)) : Promise.resolve(false);
  const showSetup = !run || showStart;
  const currentView = showSetup ? "flow" : view;
  const mediaPending = !!run && !!media && media.runVersion !== run.rowVersion;
  useEffect(() => {
    const container = navigation.current, active = container?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!container || !active || !window.matchMedia("(max-width: 767px)").matches) return;
    const target = active.previousElementSibling ?? active;
    container.scrollLeft += target.getBoundingClientRect().left - container.getBoundingClientRect().left - 12;
  }, [currentView]);
  const pageTitle = showSetup ? "自动创作" : currentView === "flow" ? "创作流程" : currentView === "script" ? "编剧正文" : currentView === "shots" ? "分镜与视频提示词" : currentView === "videos" ? "视频回传" : "成片预览";

  const alerts = <>
      {readError ? <div className={styles.error} role="alert">{readError}<button type="button" className={styles.textButton} onClick={() => { void refresh(); }}>重新读取</button></div> : null}
      {actionError ? <div className={styles.error} role="alert">{actionError}</div> : null}
      {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
      {pending ? <section className={styles.notice} aria-label="请求待核实"><strong>上次请求的结果尚未确认</strong><p>原请求标识已保留，核实前不会创建新的生成请求。</p><button type="button" className={styles.secondary} disabled={busy} onClick={() => { void submit(pending); }}>{busy ? "正在核实…" : "核实原请求"}</button></section> : null}
      {run?.blockers.length ? <section className={styles.notice} aria-label="需要处理的问题"><strong>需要处理后继续</strong><ul style={{ marginBottom: 0, paddingLeft: 20 }}>{run.blockers.map((blocker, index) => <li key={`${blocker.code}:${index}`}>{blocker.message}</li>)}</ul></section> : null}
  </>;
  if (run?.input.policy.autoVideo && (!writingId || selectedRunId)) {
    const ready = run.state === "PREVIEW_READY";
    const showWorkbench = ready || autoWorkbench;
    const canGenerate = !!options?.enabled && options.executorReady && options.videoGenerationEnabled
      && options.storageReady && !options.blockers.length;
    const candidate = run.artifacts.find(a => a.stage !== "postprocess" && a.generation === run.generation && !a.current
      && !a.stale && !a.adoption && a.validation.status === "passed" && a.kind !== "screenplay_candidate");
    const stopped = run.state === "NEEDS_ATTENTION" || run.state === "PAUSED";
    const repairStage = candidate?.stage ?? run.currentStage;
    const autoFeedback = <>
      {alerts}
      {mediaError || mediaPending ? <p className={styles.notice} role="status">
        {mediaError || "正在读取与当前任务一致的媒体版本。"}
        <button type="button" className={styles.textButton} onClick={() => void refresh(true)}>刷新素材状态</button></p> : null}
      {!canGenerate && options && !ready ? <p className={styles.notice}>自动制作暂不可用。已有成果仍可查看。</p> : null}
      {showWorkbench && !ready && <button type="button" className={styles.secondary} onClick={() => setAutoWorkbench(false)}>返回生成进度</button>}
      {stopped && repairStage && repairStage !== "postprocess" &&
        <details className={styles.notice}><summary>{candidate ? "检查待采用成果" : "检查并修复创作阶段"}</summary>
          <FilmStagePanel run={run} selected={stageChosen.current ? stage : repairStage} onSelect={chooseStage} busy={disabled || !canGenerate}
            onAccept={acceptArtifact} onEdit={editArtifact} onRework={rework} /></details>}
      {media && !!media.shots.length && (stopped || view === "shots") &&
        <details className={styles.notice} open={view === "shots"}><summary>检查分镜图和视频提示词</summary>
          <FilmShotWorkspace run={run} media={media} busy={disabled || mediaPending || !canGenerate || (!stopped && !ready)}
            onSave={savePrompt} onRegenerate={regenerate} onDownload={download} onUploadFrame={uploadFrame} onAccept={acceptArtifact} />
        </details>}
    </>;
    if (!showWorkbench) return <FilmAutoProgress config={options?.autoVideo} run={run} title={title} media={media} feedback={autoFeedback}
      client={client} submit={submit} busy={disabled} canGenerate={canGenerate}
      onOpen={() => setAutoWorkbench(true)} onRefresh={() => void refresh(true)} />;
    return <FilmAutoWorkbench key={run.id} run={run} title={title} media={media} feedback={autoFeedback}
      client={client} submit={submit} busy={disabled} onRefresh={() => void refresh(true)} canGenerate={canGenerate} />;
  }
  const workspace = <CreatorShell navigationMode="top" activePath="/studio" headerContent={<span title={title}>{title}</span>}
    topNavigation={<nav ref={navigation} className={styles.navigation} aria-label="制作导航">{VIEWS.map((item) => <button type="button" key={item.key} disabled={!run && item.key !== "flow"} aria-current={currentView === item.key ? "page" : undefined} onClick={() => changeView(item.key)}>{item.label}</button>)}</nav>}>
    <main className={styles.page} data-testid="film-production-workspace">
      <header className={styles.heading}><div><h1>{pageTitle}</h1>{currentView !== "shots" ? <p className={`${styles.muted} ${styles.pageDescription}`}>{showSetup ? "保存创作设置，生成本集剧本与逐镜制作包。" : currentView === "videos" ? "把在外部生成的视频上传到对应镜头。" : `${run!.input.settings.episodeCount} 集 · ${run!.input.settings.aspectRatio} · 视频外部生成`}</p> : null}</div>
        {!showSetup && run && (view === "flow" || view === "script") ? <div className={styles.actions}><span className={`${styles.badge} ${run.state === "NEEDS_ATTENTION" || run.state === "WAITING_EXTERNAL_VIDEO" ? styles.warning : run.state === "PREVIEW_READY" ? styles.success : styles.active}`}>{FILM_RUN_LABELS[run.state]}</span>
          {["RUNNING", "READY", "POSTPROCESSING"].includes(run.state) ? <button type="button" className={styles.secondary} disabled={disabled} onClick={() => { void submit(client.actionRequest(run, "pause")); }}>暂停任务</button> : null}
          {["PAUSED", "NEEDS_ATTENTION"].includes(run.state) ? <button type="button" className={styles.primary} disabled={disabled || !options?.executorReady} onClick={() => { void submit(client.actionRequest(run, "resume")); }}>继续任务</button> : null}
          <button type="button" className={styles.secondary} disabled={disabled} onClick={() => { changeStart({ ...emptyFilmStart(), entry: "continue", settings: { ...run.input.settings }, policy: { ...run.input.policy, allowUnpricedCalls: false } }); setShowStart(true); }}>新建接力任务</button>
        </div> : null}
      </header>
      {alerts}
      {loading ? <section className={styles.card} aria-label="正在读取制作工作台" aria-busy="true"><div className={styles.skeleton} style={{ width: "40%" }} /><div className={styles.skeleton} /><div className={styles.skeleton} style={{ width: "70%" }} /></section>
        : !runRead ? <section className={styles.card}><div className={styles.empty}><h2>暂时无法读取制作任务</h2><p>尚不能确认这部作品是否已有任务，请重新读取后继续。</p><button type="button" className={styles.secondary} onClick={() => { void refresh(); }}>重新读取任务</button></div></section>
        : showSetup ? <><FilmStageStrip run={null} selected="synopsis" onSelect={() => { /* The stages are a read-only preview until a task exists. */ }} /><FilmProductionStartForm value={start} options={options} sourceRun={run} busy={disabled} onChange={changeStart}
          onStart={async (input) => { await submit(client.startRequest(projectId, { ...input, ...(projectVersion ? { expectedProjectVersion: projectVersion } : {}) })); }} onCancel={run ? () => setShowStart(false) : undefined} /></>
        : run && (view === "flow" || view === "script") ? <FilmStagePanel run={run} selected={view === "script" ? "screenplay" : stage} onSelect={(key) => { chooseStage(key); setView("flow"); }} busy={disabled} onAccept={acceptArtifact} onEdit={editArtifact} onRework={rework} />
        : run && media ? <>{mediaError || mediaPending ? <p className={styles.notice} role="status">{mediaError ? `媒体状态暂时无法刷新，以下为上次读取结果。${mediaError}` : "正在读取与当前任务一致的媒体版本。"}<button type="button" className={styles.textButton} onClick={() => { void refresh(); }}>刷新素材状态</button></p> : null}
          {view === "shots" ? <FilmShotWorkspace run={run} media={media} busy={disabled || mediaPending} onSave={savePrompt} onRegenerate={regenerate} onDownload={download} onUploadFrame={uploadFrame} onAccept={acceptArtifact} />
            : view === "videos" ? <FilmVideoReturns run={run} media={media} client={client} blocked={disabled || mediaPending} onRefresh={() => refresh(true)} onDownload={download} onAccept={acceptArtifact} />
            : <FilmDelivery run={run} media={media} busy={disabled || mediaPending} canContinue={!!options?.enabled && !!options?.executorReady} onAccept={acceptArtifact} onContinue={() => submit(client.actionRequest(run, "resume"))} />}</>
        : <section className={styles.card}><div className={styles.empty}><p>{mediaError ?? "正在读取分镜和制作素材…"}</p><button type="button" className={styles.secondary} onClick={() => { void refresh(); }}>刷新素材状态</button></div></section>}
      <footer className={styles.actions} style={{ marginTop: 24 }}>
        {run && !["CANCELED", "FAILED", "PREVIEW_READY"].includes(run.state) ? <button type="button" className={styles.textButton} disabled={disabled} onClick={() => { if (window.confirm("取消本次自动制作？已有成果保留，已发出的请求仍会核实结果；后续任务停止发送。")) void submit(client.actionRequest(run, "cancel")); }}>取消此任务</button> : null}</footer>
    </main>
  </CreatorShell>;

  // A work can have saved scripts without a film run. Capability flags govern new work only.
  if ((writingId && !selectedRunId) || (!selectedRunId && !run && !pending && !loading)) {
    return <FilmWritingHistory projectId={projectId} title={title} writingId={writingId} options={options} initialView={initialView}>
      {workspace}
    </FilmWritingHistory>;
  }
  return workspace;
}
