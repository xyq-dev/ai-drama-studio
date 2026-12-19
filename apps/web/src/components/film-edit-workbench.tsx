"use client";

import { useEffect, useRef, useState } from "react";
import type { FilmEditShot, FilmProductionRun } from "@ai-drama/contracts";
import { clock, padded, type EpisodeDelivery, type WorkbenchSources, type episodeCuts } from "../lib/film-auto-workbench";
import { WORKBENCH_DRAFT_PREFIX } from "../lib/script-workbench-drafts";
import { defaults, readEditPlan, updatePlan, type EditLocks, type EditPatch, type EditPlan } from "../lib/film-edit-plan";
import { autoMusic, listenMusic, stopAudio, type EditAudio } from "../lib/film-edit-audio";
import { previewRequest, requestEdit, validateEdit } from "../lib/film-edit-client";
import { FilmAutoShell } from "./film-auto-shell";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import { FilmEditLibrary } from "./film-edit-library";
import { FilmEditTimeline } from "./film-edit-timeline";
import { FilmEditAssistant } from "./film-edit-assistant";
import { FilmEditPlayer } from "./film-edit-player";
import { EditIcon as Icon } from "./film-edit-icon";
import styles from "./film-edit-workbench.module.css";

const pages = ["工作台", "剧本", "角色", "分镜", "配音", "剪辑", "成片"] as const;
const tabs = ["素材库", "AI 剪辑", "时间轴"] as const;
const icons = ["FolderOpen", "Sparkles", "Layers"] as const;
type Entry = { plan: EditPlan; label: string };
type Props = {
  run: FilmProductionRun; title: string; delivery: EpisodeDelivery; sources: WorkbenchSources;
  cuts: ReturnType<typeof episodeCuts>; initialMs: number;
  leave: (target: typeof pages[number] | "版本记录", shotId: string) => void;
  refresh: () => void;
};

export function FilmEditWorkbench({ run, title, delivery, sources, cuts, initialMs, leave, refresh }: Props) {
  const { episodeNo } = delivery;
  const storageKey = WORKBENCH_DRAFT_PREFIX + ["edit1", run.workspaceId, run.projectId, run.id, run.rowVersion, episodeNo, delivery.artifactId].join(":");
  const [history, setHistory] = useState<Entry[]>(() => {
    const initial = { shots: cuts.map(c => defaults(c.item.shot.shotId)), aspectRatio: run.input.settings.aspectRatio };
    try {
      const plan = readEditPlan(sessionStorage.getItem(storageKey), initial);
      return [{ plan, label: plan === initial ? "开始剪辑" : "恢复本机草稿" }];
    } catch { return [{ plan: initial, label: "开始剪辑" }]; }
  });
  const [cursor, setCursor] = useState(0);
  const [locks, setLocks] = useState<EditLocks>({ video: false, voice: false, subtitle: false, music: false, sfx: false });
  const [tab, setTab] = useState<typeof tabs[number]>("AI 剪辑");
  const [position, setPosition] = useState(initialMs);
  const [dialog, setDialog] = useState<"调整记录" | "导出成片" | "预览本集" | "画质与画幅" | "本集设置">();
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const [audio, setAudio] = useState<EditAudio>({});
  const [preview, setPreview] = useState<string>();
  const [compare, setCompare] = useState(false);
  const [adopted, setAdopted] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const plan = history[cursor]!.plan;
  const duration = cuts.at(-1)!.endMs;
  const index = cuts.findLastIndex(c => c.startMs <= position);
  const { shotId: currentId, sceneId } = cuts[index]!.item.shot;
  const scene = cuts.filter(c => c.item.shot.sceneId === sceneId);
  const shotNo = scene.indexOf(cuts[index]!) + 1;
  const sceneNo = [...new Set(cuts.map(c => c.item.shot.sceneId))].indexOf(sceneId) + 1;
  const close = () => setDialog(undefined);
  const pause = () => { video.current?.pause(); stopAudio(); };
  const open = (next: typeof dialog) => { pause(); setDialog(next); };
  const missing = plan.shots.some(s => s.music === "import" && !audio.music || s.sfx === "import" && !audio.sfx);
  const unsaved = !!(preview || audio.music || audio.sfx || (!saved && cursor > 0));

  useEffect(() => {
    try { sessionStorage.setItem(storageKey, JSON.stringify(plan)); setSaved(true); }
    catch { setSaved(false); }
  }, [plan, storageKey]);
  useEffect(() => () => { active.current?.abort(); stopAudio(); }, []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const back = (page: Parameters<Props["leave"]>[0]) => {
    if (busy || page === "剪辑") return;
    if (unsaved && !window.confirm("离开会清除预览、导入音频和未保存的调整。确认离开？")) return;
    pause(); leave(page, currentId);
  };
  const seek = (ms: number) => {
    const next = Math.min(Math.max(ms, 0), duration);
    setPosition(next);
    if (video.current && video.current.readyState) video.current.currentTime = next / 1000;
  };
  const invalidate = () => {
    if (preview) pause();
    setPreview(undefined); setAdopted(false); setCompare(false); setNotice("");
  };
  const append = (next: EditPlan, label: string) => {
    if (next === plan || busy) return;
    invalidate();
    const entries = [...history.slice(0, cursor + 1), { plan: next, label }].slice(-50);
    setHistory(entries); setCursor(entries.length - 1);
  };
  const restore = (i: number) => {
    if (busy || i < 0 || i >= history.length) return;
    if (Object.values(locks).some(Boolean)) { close(); setNotice("恢复整份记录前请先解锁各轨道。"); return; }
    if (i !== cursor) { invalidate(); setCursor(i); }
    close();
  };
  const edit = (ids: string[], patch: EditPatch, label: string) => {
    if (busy) return;
    try {
      const next = updatePlan(plan, ids, patch, locks);
      append(next, label);
      return next;
    } catch (error) { setNotice((error as Error).message); }
  };
  const listen = (value: FilmEditShot["music"]) => {
    pause();
    void listenMusic(value === "auto" ? autoMusic([cuts[index]!]) : value, audio).catch(() => setNotice("暂时无法试听，请核对已导入的音频。"));
  };
  const task = async (next: EditPlan, action: "generate" | "adopt" | "download") => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    pause(); setBusy(true); setNotice(""); close();
    try {
      const data = previewRequest(run, delivery, next, audio);
      if (action === "generate") {
        const blob = await requestEdit(run, data, signal);
        if (!signal.aborted) {
          setPreview(URL.createObjectURL(blob)); setAdopted(false); setCompare(false);
        }
      } else if (preview) {
        await validateEdit(run, data, signal);
        if (signal.aborted) return;
        if (action === "adopt") setAdopted(true);
        else if (adopted) {
          const link = document.createElement("a");
          link.href = preview;
          link.download = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 100) + "_第" + padded(episodeNo) + "集_剪辑版.mp4";
          link.click();
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        if (action !== "generate") invalidate();
        setNotice(error instanceof TypeError ? "网络中断或无法校验，请刷新重试。" : (error as Error).message);
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  };
  const changeRatio = (aspectRatio: EditPlan["aspectRatio"]) => {
    if (aspectRatio !== plan.aspectRatio && !locks.video) append({ ...plan, aspectRatio }, "调整画幅为 " + aspectRatio);
    else if (locks.video) setNotice("请先解锁画面轨道。");
  };
  const header = <header className={styles.header}>
    <a href="/create" className={styles.brand} aria-label="红果创作"><span><Icon name="Play" size={22} fill /></span><b>红果创作</b></a>
    <button type="button" className={styles.project} title={title} aria-label="版本记录" onClick={() => back("版本记录")}><span>{title}</span><Icon name="ChevronDown" size={16} /></button>
    <button type="button" className={styles.episode} onClick={() => open("本集设置")}>第 {episodeNo} 集<Icon name="ChevronDown" size={15} /></button>
    <nav aria-label="工作台导航">{pages.map(page => <button type="button" key={page} aria-current={page === "剪辑" ? "page" : undefined}
      disabled={busy} onClick={() => back(page)}>{page}</button>)}</nav>
    <span className={styles.save} title="仅保存本标签页的剪辑参数，导入音频和预览不会保存"><Icon name={saved ? "CloudCheck" : "CircleAlert"} />
      {saved ? "草稿已保存" : "未保存"}</span>
    <button type="button" className={styles.outline} onClick={() => open("预览本集")} aria-label="预览本集"><Icon name="Play" size={16} fill /><span>预览<b>本集</b></span></button>
    <button type="button" className={styles.primary} disabled={busy} onClick={() => open("导出成片")} aria-label="导出成片"><Icon name="Download" size={18} /><span>导出<b>成片</b></span></button>
  </header>;
  const shared = { cuts, currentId, sources, edits: plan.shots, locks, onEdit: edit, disabled: busy, onListen: listen };
  const src = preview && !compare ? preview : delivery.contentUrl;

  return <FilmAutoShell workbenchHeader={header}>
    <main className={styles.layout} data-testid="film-edit-workbench" data-tab={tab}>
      <div className={styles.library}><FilmEditLibrary {...shared} run={run} delivery={delivery} audio={audio}
        onImport={(kind, file) => { invalidate(); setAudio({ ...audio, [kind]: file }); }}
        onSeek={seek} onAudition={pause} currentPreview={!!preview && !compare} onVoice={() => back("配音")} /></div>
      <FilmEditPlayer cuts={cuts} index={index} sceneNo={sceneNo} shotNo={shotNo} delivery={delivery}
        video={video} position={position} onTime={setPosition} onSeek={seek} aspect={plan.aspectRatio} setAspect={changeRatio}
        preview={preview} compare={compare} onCompare={value => { pause(); setCompare(value); }}
        adopted={adopted} adopt={() => void task(plan, "adopt")} busy={busy} message={setNotice}
        notice={notice || (missing ? "本机草稿需要重新导入音频，或改用内置素材。" : "")}
        cancel={() => { active.current?.abort(); active.current = null; setBusy(false); setNotice("已取消等待，未采用新预览。"); }}
        settings={() => open("画质与画幅")} full={() => open("预览本集")} />
      <nav className={styles.tabs} aria-label="剪辑面板">{tabs.map((name, i) => <button type="button" key={name}
        aria-pressed={name === tab} onClick={() => setTab(name)}><Icon name={icons[i]!} size={16} />{name}</button>)}</nav>
      <div className={styles.assistant}><FilmEditAssistant {...shared} busy={busy} onHistory={() => open("调整记录")}
        hasMusic={!!audio.music} hasSfx={!!audio.sfx} onGenerate={(ids, patch, label) => {
          const next = edit(ids, patch, label);
          if (next) void task(next, "generate");
        }} /></div>
      <div className={styles.timeline}><FilmEditTimeline {...shared} audio={audio} run={run} delivery={delivery} cuts={scene} currentMs={position}
        onSeek={seek} onLock={track => setLocks({ ...locks, [track]: !locks[track] })}
        canUndo={cursor > 0} canRedo={cursor + 1 < history.length} onUndo={() => restore(cursor - 1)} onRedo={() => restore(cursor + 1)} /></div>
      {dialog && <WorkbenchDialog title={dialog} close={close} full={dialog === "预览本集"}>
        {dialog === "预览本集" && <><video src={src} playsInline autoPlay controls aria-label="本集视频" />
          <span className={styles.badge}>{src === preview ? "剪辑版" : "原片"}</span></>}
        {dialog === "导出成片" && <div className={styles.export}>
          <strong>{title} · 第 {episodeNo} 集</strong>
          {adopted && preview ? <>
            <p>剪辑版 · MP4 · {plan.aspectRatio} · {clock(duration)} · 已采用</p>
            <p>下载前将再次核对素材版本和演员授权。剪辑版仅保留在当前页面。</p>
            <button type="button" className={styles.primary} onClick={() => void task(plan, "download")}><Icon name="Download" />下载剪辑版</button>
          </> : <p>{preview ? "请切换到剪辑版并采用预览，再导出成片。" : "请先在 AI 剪辑助手中生成剪辑预览，确认并采用后再导出。"}</p>}
        </div>}
        {dialog === "调整记录" && history.map((entry, i) => <button key={i} type="button" className={styles.record} aria-pressed={cursor === i}
          onClick={() => restore(i)}>{padded(i + 1)} {entry.label}{i === cursor && <Icon name="Check" />}</button>)}
        {(dialog === "画质与画幅" || dialog === "本集设置") && <>
          <strong>{title} · 第 {episodeNo} 集 · {clock(duration)}</strong>
          <p>原片 {delivery.object.width} × {delivery.object.height} · 质量检查通过</p>
          <label>剪辑输出画幅 <select value={plan.aspectRatio} disabled={busy || locks.video} onChange={e => changeRatio(e.target.value as EditPlan["aspectRatio"])}>
            {["16:9", "9:16", "1:1"].map(r => <option key={r}>{r}</option>)}</select></label>
          <p>画幅在生成剪辑预览后生效。仅在本标签页保存剪辑参数，导入音频和预览不会保存。</p>
          <button type="button" className={styles.outline} disabled={busy} onClick={() => { close(); refresh(); }}>刷新工作台</button>
        </>}
      </WorkbenchDialog>}
    </main>
  </FilmAutoShell>;
}
