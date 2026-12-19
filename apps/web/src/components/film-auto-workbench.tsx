"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FilmArtifact, FilmMediaShotView, FilmMediaView, FilmProductionRun } from "@ai-drama/contracts";
import type { FilmPendingRequest, FilmProductionClient } from "../lib/film-production-client";
import { checkedSource, clock, episodeCuts, episodeDelivery, lineTakes, padded, workbenchSources } from "../lib/film-auto-workbench";
import { BoardIcon } from "./board-navigation";
import { FilmEditWorkbench } from "./film-edit-workbench";
import { FilmAutoShell, FilmIcon } from "./film-auto-shell";
import { WorkbenchDialog, WorkbenchEditor, type EditMode } from "./film-auto-workbench-edit";
import { DeliveryDialog, ShotPlayer } from "./film-auto-workbench-player";
import { ReviewDialog, reviewedArtifacts } from "./film-auto-workbench-review";
import { Speaker, VoicePanel } from "./film-auto-workbench-voice";
import { promptMatchesFrame } from "./film-shot-workspace";
import styles from "./film-auto-workbench.module.css";

type WorkbenchProps = {
  run: FilmProductionRun; title: string; feedback?: ReactNode; media: FilmMediaView | null;
  client: FilmProductionClient; submit: (request: FilmPendingRequest) => Promise<boolean>;
  busy: boolean; canGenerate: boolean; onRefresh: () => void;
};
type Panel = "剧本" | "配音" | "提示词";
type Dialog = "export" | "preview" | "characters" | "history" | "script" | null;
type Selection = { shotId: string; lineId?: string; seekLine?: string };

function PromptPanel({ item, edit, editable, busy, canGenerate, regenerate }: {
  item: FilmMediaShotView; edit: (mode: EditMode) => void; editable: boolean; busy: boolean; canGenerate: boolean;
  regenerate: (kind: "image" | "prompt") => void;
}) {
  const [image, setImage] = useState(false);
  const [notice, setNotice] = useState("");
  const matched = promptMatchesFrame(item);
  const text = image ? item.shot.imagePrompt : matched ? item.prompt?.value.text : undefined;
  const copy = async () => {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setNotice("已复制"); }
    catch { setNotice("请打开编辑器手动复制"); }
  };
  const copyButton = <button type="button" aria-label="复制提示词" disabled={!text} onClick={() => void copy()}><BoardIcon name="copy" size={16} />复制</button>;
  return <section className={styles.prompts} aria-label="镜头提示词">
    <div className={styles.desktop}><h2><FilmIcon name="clap" size={21} />镜头提示词</h2>{copyButton}</div>
    <div className={styles.promptTabs}>
      <button type="button" aria-pressed={image} onClick={() => { setImage(true); setNotice(""); }}>画面提示词</button>
      <button type="button" aria-pressed={!image} onClick={() => { setImage(false); setNotice(""); }}>视频提示词</button>
      <div className={styles.mobile}>{copyButton}</div>
    </div>
    {notice && <p role="status">{notice}</p>}
    <button type="button" className={styles.promptText} aria-label={image ? "编辑画面提示词" : "编辑视频提示词"}
      disabled={busy || !text || (image ? !editable : !canGenerate)} onClick={() => edit(image ? "image" : "video")}>
      {text || "分镜图或提示词来源已更新，请重新生成视频提示词。"}
    </button>
    <div className={styles.shotOptions}>
      <button type="button" className={styles.outline} disabled={busy || !editable} aria-label="编辑景别和运镜" onClick={() => edit("shot")}>
        <span>{item.shot.camera}</span><BoardIcon name="down" size={15} /></button>
      <button type="button" className={styles.outline} disabled={busy || !editable} onClick={() => edit("shot")}>
        {item.shot.durationMs / 1000} 秒<BoardIcon name="down" size={15} /></button>
      <button type="button" className={styles.accent} disabled={busy || !canGenerate || !image && !item.frame}
        onClick={() => regenerate(image ? "image" : "prompt")}><BoardIcon name="spark" size={18} />{image ? "重做画面" : "润色"}</button>
    </div>
  </section>;
}

export function FilmAutoWorkbench({ run, title, feedback, media, client, submit, busy, canGenerate, onRefresh }: WorkbenchProps) {
  const [cutting, setCutting] = useState(false);
  const [selection, setSelection] = useState<Selection>();
  const [panel, setPanel] = useState<Panel>("配音");
  const [dialog, setDialog] = useState<Dialog>(null);
  const [editing, setEditing] = useState<{ mode: EditMode; item: FilmMediaShotView }>();
  const [playing, setPlaying] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [audioError, setAudioError] = useState("");
  const queue = useRef<string[]>([]);
  const audio = useRef<HTMLAudioElement>(null);
  const player = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const lines = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const sources = useMemo(() => workbenchSources(run), [run]);
  const verified = media?.runVersion === run.rowVersion && media.runState === run.state ? media : null;
  const items = verified?.shots ?? [];
  const item = items.find(item => item.shot.shotId === selection?.shotId) ?? items.find(item => item.shot.dialogue.length) ?? items[0];
  const shot = item?.shot;
  const episodeNo = shot?.episodeNo ?? 1;
  const cuts = episodeCuts(items, episodeNo);
  const index = cuts.findIndex(cut => cut.item === item);
  const cut = cuts[index];
  const sceneItems = items.filter(i => i.shot.episodeNo === episodeNo && i.shot.sceneId === shot?.sceneId);
  // Some short episodes have one cut per scene. Keep every cut reachable in their strip.
  const episodeStrip = sceneItems.length === 1 && cuts.length > 1;
  const stripItems = episodeStrip ? cuts.map(cut => cut.item) : sceneItems;
  const sceneIndex = stripItems.findIndex(i => i === item);
  const script = sources.scripts.find(s => s.content.episodeNo === episodeNo);
  const episodeTitle = script?.content.title.trim() || title;
  const scene = script?.content.scenes.find(s => s.sceneId === shot?.sceneId);
  const line = shot?.dialogue.find(l => l.lineId === selection?.lineId) ?? shot?.dialogue[0];
  const delivery = episodeDelivery(run, sources, verified, episodeNo);
  const versions = useMemo(() => reviewedArtifacts(run, sources, episodeNo), [run, sources, episodeNo]);
  const pending = versions.filter(a => sources.candidates.includes(a));
  const failed = versions.filter(a => !a.adoption && a.validation.status === "failed");
  const scenes = [...new Set(cuts.map(c => c.item.shot.sceneId))];
  const episodes = [...new Set(items.map(i => i.shot.episodeNo))];
  const locked = !verified || busy || !["PREVIEW_READY", "PAUSED", "NEEDS_ATTENTION"].includes(run.state)
    || run.calls.some(c => ["reserved", "submitted", "pending", "unknown"].includes(c.state));
  const editableScript = !!scene && script?.artifact.source !== "author" && !locked;
  const editableShot = sources.plans.some(plan => plan.shots.some(s => s.shotId === shot?.shotId));
  const sceneVoices = sceneItems.flatMap(i => i.shot.dialogue.flatMap(l =>
    lineTakes(sources, i.shot, l).filter(t => t.artifact.current).map(t => t.url)));
  const stopAudio = () => { queue.current = []; audio.current?.pause(); setPlaying(null); };
  const stop = () => { stopAudio(); player.current?.querySelector("video")?.pause(); };
  const open = (name: Dialog) => { stop(); setDialog(name); };
  const close = () => { setDialog(null); setEditing(undefined); };
  const edit = (mode: EditMode) => { if (item && !locked) { stop(); setEditing({ mode, item }); } };
  const choose = (next?: FilmMediaShotView, id?: string) => {
    if (!next) return;
    stop();
    setSelection({ shotId: next.shot.shotId, lineId: id, seekLine: id });
  };
  const nextRecording = async () => {
    const url = queue.current.shift();
    const current = audio.current;
    if (!current || !url) { setPlaying(null); return; }
    current.src = url;
    setProgress(0); setPlaying(url);
    try { await current.play(); }
    catch { if (current.getAttribute("src") === url) { stopAudio(); setAudioError("配音暂时无法播放，请刷新后重试。"); } }
  };
  const listen = (urls: string[]) => {
    stop(); setAudioError("");
    if (urls.length === 1 && urls[0] === playing) return;
    queue.current = [...urls];
    void nextRecording();
  };
  const accept = async (a: FilmArtifact) => {
    const restoring = sources.replayable.includes(a);
    if (locked || (!restoring && !sources.candidates.includes(a))) return;
    if (!window.confirm(restoring ? "恢复这句配音并更新本集成片？保留当前录音。" : "采用此版本后，受影响的镜头或成片需要重新生成，原版本保留在版本记录中。继续？")) return;
    stop();
    if (await submit(client.acceptRequest(run, a))) close();
  };
  const regenerate = (kind: "image" | "prompt") => {
    if (!shot || locked || !canGenerate || !window.confirm(`${kind === "image" ? "重新生成分镜图" : "润色视频提示词"}会更新受影响的镜头与成片，费用计入本次预算。继续？`)) return;
    stop();
    void submit(client.regenerateRequest(run, shot.shotId, kind, kind === "prompt" ? "根据当前真实分镜图润色视频提示词，保留角色身份、动作与镜头连续性。" : ""));
  };

  useEffect(() => {
    const container = strip.current;
    const active = container?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!container || !active) return;
    const center = () => { container.scrollLeft = active.offsetLeft - (container.clientWidth - active.offsetWidth) / 2; };
    center();
    window.addEventListener("resize", center);
    return () => window.removeEventListener("resize", center);
  }, [shot?.shotId]);
  useEffect(() => {
    const container = lines.current;
    const active = container?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (container && active && (active.offsetTop < container.scrollTop || active.offsetTop + active.offsetHeight > container.scrollTop + container.clientHeight))
      container.scrollTop = active.offsetTop - (container.clientHeight - active.offsetHeight) / 2;
  }, [line?.lineId, panel]);
  const episodePicker = <select aria-label="集数" value={episodeNo} onChange={e => choose(items.find(i => i.shot.episodeNo === Number(e.target.value)))}>
    {episodes.map(n => <option key={n} value={n}>第 {n} 集</option>)}
  </select>;
  const scenePicker = <select aria-label="场次" value={shot?.sceneId} onChange={e => choose(items.find(i => i.shot.sceneId === e.target.value))}>
    {scenes.map((id, n) => <option key={id} value={id}>第 {n + 1} 场 · {script?.content.scenes.find(s => s.sceneId === id)?.heading.replace(/^场\s*\d+\s*/, "") ?? id}</option>)}
  </select>;
  const available = !!cut && !!delivery && delivery.quality.status === "PASS" && run.state === "PREVIEW_READY" && !locked;
  const enterEditing = () => { stop(); setCutting(true); };
  if (cutting && cut && delivery && available) return <FilmEditWorkbench key={run.id + ":" + run.rowVersion + ":" + delivery.artifactId}
    run={run} delivery={delivery} title={episodeTitle} sources={sources} cuts={cuts} initialMs={cut.startMs} refresh={onRefresh}
    leave={(target, id) => {
      choose(items.find(i => i.shot.shotId === id)); setCutting(false);
      if (target === "剧本" && script) open("script");
      else if (target === "角色") open("characters");
      else if (target === "版本记录") open("history");
      else if (target === "成片") open("preview");
      else setPanel(target === "分镜" ? "提示词" : target === "剧本" ? "剧本" : "配音");
    }} />;
  const header = <header className={styles.header}>
    <a className={styles.mobile} href="/studio" aria-label="返回我的作品"><BoardIcon name="left" /></a>
    <a className={styles.brand} href="/create" aria-label="红果创作"><span><FilmIcon name="play" size={20} /></span><b>红果创作</b></a>
    <button type="button" className={styles.project} onClick={() => open("history")} aria-label="版本记录"><span>{episodeTitle}</span><BoardIcon name="down" size={16} /></button>
    <nav aria-label="工作台导航">
      <button type="button" aria-current="page" onClick={() => setPanel("配音")}>工作台</button>
      <button type="button" disabled={!script} onClick={() => open("script")}>剧本</button>
      <button type="button" onClick={() => open("characters")}>角色</button>
      <button type="button" onClick={() => { setPanel("配音"); inspector.current?.querySelector<HTMLElement>("select:enabled, button:enabled")?.focus(); }}>配音</button>
      <button type="button" disabled={!available} title={available ? "智能剪辑" : "请先完成本集并通过质量检查"} onClick={enterEditing}>剪辑</button>
      <button type="button" disabled={!delivery} onClick={() => open("preview")}>成片</button>
    </nav>
    <button type="button" className={styles.mobile} disabled={!available} onClick={enterEditing}>剪辑</button>
    <button type="button" className={styles.outline} aria-label="预览本集" disabled={!delivery} onClick={() => open("preview")}><FilmIcon name="play" />预览<span>本集</span></button>
    <button type="button" className={styles.primary} aria-label="导出" disabled={!delivery} onClick={() => open("export")}><BoardIcon name="download" size={18} /><span>导出</span></button>
  </header>;

  return <FilmAutoShell workbenchHeader={header}>
    <main className={styles.workbench} data-testid="film-auto-workbench">
      {feedback}
      {audioError && <p role="alert">{audioError}</p>}
      {(pending.length > 0 || failed.length > 0) && <div className={styles.notice}>
        <span>{pending.length ? `本集有 ${pending.length} 份新版本待采用` : "候选版本未通过检查"}</span>
        <button type="button" className={styles.outline} onClick={() => open("history")}>检查版本</button>
      </div>}
      {!item || !shot || !cut ? <div className={styles.notice} role="status">
        {verified ? "暂无可用分镜。" : "正在核对当前任务和素材版本。"}<button type="button" onClick={onRefresh}>刷新工作台</button>
      </div> : <div className={styles.layout} data-panel={panel}>
        <div className={styles.mobileInfo}>{episodePicker}{scenePicker}<small>{padded(sceneIndex + 1)} / {padded(stripItems.length)}</small></div>
        <section className={styles.script} aria-label="剧本">
          <div className={styles.row}><h2><FilmIcon name="script" size={22} />剧本</h2>{episodePicker}
            <button type="button" disabled={!editableScript} onClick={() => edit("script")} aria-label="编辑剧本"><BoardIcon name="edit" /></button></div>
          <div className={styles.lines} ref={lines}>
            <div className={styles.desktop}>{scenePicker}</div>
            {shot.environment && <p><small>{shot.environment}</small></p>}
            <p>{scene?.action ?? shot.action}</p>
            {(scene?.dialogue ?? sceneItems.flatMap(i => i.shot.dialogue)).map(l => {
              const owner = sceneItems.find(i => i.shot.dialogue.some(d => d.lineId === l.lineId));
              const character = sources.characters.find(c => c.id === l.characterId);
              return <button className={styles.line} type="button" key={l.lineId} aria-pressed={line?.lineId === l.lineId} disabled={!owner}
                onClick={() => choose(owner, l.lineId)}>
                <Speaker character={character} />
                <span><strong>{character?.name ?? l.characterId}</strong><small>{character?.style}</small><span>{l.text}</span></span>
                {line?.lineId === l.lineId && <BoardIcon name="mic" size={16} />}
              </button>;
            })}
            {scene?.ending && scene.ending !== scene.action && <p>{scene.ending}</p>}
          </div>
          <div className={styles.row}>
            <button type="button" className={styles.accent} disabled={!editableScript || !sources.characters.length} onClick={() => edit("addLine")}>⊕ 添加台词</button>
            <button type="button" disabled={!sceneVoices.length} onClick={() => playing ? stopAudio() : listen(sceneVoices)}><BoardIcon name="headphone" size={18} />{playing ? "停止试听" : "连听本场"}</button>
          </div>
        </section>
        <div ref={player} className={styles.center}>
          <ShotPlayer key={`${shot.shotId}-${selection?.seekLine}-${delivery?.artifactId ?? item.video?.artifactId}`}
            run={run} item={item} delivery={delivery} startMs={cut.startMs} endMs={cut.endMs} initialLine={selection?.seekLine}
            index={index} sceneIndex={sceneIndex} count={cuts.length} move={offset => choose(cuts[index + offset]?.item)} preview={() => open("preview")} stopAudio={stopAudio}
            onLine={id => setSelection(prev => ({ ...prev, shotId: shot.shotId, lineId: id }))} />
        </div>
        <div className={styles.tabs}>
          {(["剧本", "配音", "提示词"] as const).map(name => <button type="button" key={name} aria-pressed={panel === name} onClick={() => setPanel(name)}>{name}</button>)}
        </div>
        <aside ref={inspector} className={styles.inspector}>
          <VoicePanel key={`${line?.lineId}-${run.rowVersion}`} shot={shot} line={line} run={run} sources={sources} busy={locked}
            canGenerate={canGenerate} client={client} submit={submit} playing={playing} progress={progress}
            listen={url => listen([url])} accept={a => void accept(a)} edit={() => edit("script")} editable={editableScript} />
          <PromptPanel key={shot.shotId} item={item} edit={edit} editable={editableShot} busy={locked} canGenerate={canGenerate} regenerate={regenerate} />
        </aside>
        <section className={styles.strip} aria-label={episodeStrip ? "本集分镜" : "本场分镜"}>
          <div className={styles.row}><h2><FilmIcon name="film" size={22} />{episodeStrip ? "本集分镜" : "本场分镜"}</h2><small>共 {stripItems.length} 镜</small>
            <button type="button" disabled={locked || !editableShot || shot.durationMs < 4000} onClick={() => edit("addShot")}>⊕ 添加镜头</button></div>
          <div className={styles.thumbs} ref={strip}>
            {stripItems.map((i, n) => {
              const frame = checkedSource(run, i.frame);
              return <button type="button" key={i.shot.shotId} aria-label={`分镜 ${padded(n + 1)} ${i.shot.title}`}
                aria-current={item === i} onClick={() => choose(i)}>
                {frame ? <img alt="" loading="lazy" src={frame} /> : i.shot.title}
                <span>{padded(n + 1)}</span><small>{clock(i.shot.durationMs)}</small>
              </button>;
            })}
          </div>
        </section>
      </div>}
      <audio ref={audio} preload="none" onEnded={() => void nextRecording()} onTimeUpdate={e => {
        if (e.currentTarget.duration > 0) setProgress(e.currentTarget.currentTime / e.currentTarget.duration);
      }} />
      {editing && <WorkbenchEditor {...editing} run={run} sources={sources} lineId={line?.lineId} client={client}
        busy={locked} canGenerate={canGenerate} submit={submit} close={close} />}
      {dialog === "history" && <ReviewDialog run={run} sources={sources} artifacts={versions} busy={locked} accept={a => void accept(a)} close={close} />}
      {dialog === "characters" && <WorkbenchDialog title="角色" close={close}>
        {sources.characters.length ? sources.characters.map(c => <div key={c.id} className={styles.summary}>
          <Speaker character={c} /><div><strong>{c.name}</strong><p>{c.style}</p><p>{c.bio}</p></div>
        </div>) : <p>暂无已采用的角色。</p>}
      </WorkbenchDialog>}
      {dialog === "script" && script && <WorkbenchDialog title={script.content.title} close={close}><p className={styles.body}>{script.content.body}</p></WorkbenchDialog>}
      {(dialog === "preview" || dialog === "export") && delivery &&
        <DeliveryDialog delivery={delivery} title={episodeTitle} frame={checkedSource(run, item?.frame)} preview={dialog === "preview"} close={close} />}
    </main>
  </FilmAutoShell>;
}
