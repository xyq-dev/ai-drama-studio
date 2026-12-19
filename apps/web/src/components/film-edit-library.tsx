"use client";

import { useEffect, useRef, useState } from "react";
import type { FilmEditShot, FilmProductionRun } from "@ai-drama/contracts";
import { checkedSource, clock, lineTakes, padded, type episodeCuts, type EpisodeDelivery, type WorkbenchSources } from "../lib/film-auto-workbench";
import { defaults, musicLabel, sfxLabel, type EditLocks, type EditPatch } from "../lib/film-edit-plan";
import { auditionVoice, importSeconds, listenSfx, readEditAudio, stopAudio, type EditAudio, type EditAudioFile } from "../lib/film-edit-audio";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import { EditIcon } from "./film-edit-icon";
import styles from "./film-edit-library.module.css";

type Props = {
  cuts: ReturnType<typeof episodeCuts>; run: FilmProductionRun; delivery: EpisodeDelivery; sources: WorkbenchSources;
  edits: FilmEditShot[]; currentId: string; onSeek: (ms: number) => void; onVoice: () => void;
  locks: EditLocks; onEdit: (ids: string[], patch: EditPatch, label: string) => void; disabled: boolean;
  audio: EditAudio; onImport: (kind: keyof EditAudio, file: EditAudioFile | undefined) => void;
  onListen: (value: FilmEditShot["music"]) => void; onAudition?: () => void; currentPreview?: boolean;
};
const tabs = ["分镜", "配音", "音乐", "音效", "特效"] as const;
type Tab = typeof tabs[number];
const music = ["auto", "night", "day", "import"] as const;
const sfx = ["auto", "rain", "traffic", "wind", "water", "room", "steps", "brake", "knock", "import"] as const;

function ImportAudio({ initial, locks, audio, onImport, disabled, close }: Pick<Props, "locks" | "audio" | "onImport" | "disabled"> & {
  initial: keyof EditAudio; close: () => void;
}) {
  const [kind, setKind] = useState(initial);
  const [file, setFile] = useState<File>();
  const [rights, setRights] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function confirm() {
    if (disabled || locks[kind] || working || !file || !rights) return;
    setWorking(true);
    setError("");
    try {
      const imported = await readEditAudio(file, kind, rights);
      if (mounted.current) onImport(kind, imported);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "音频处理失败，请重新选择文件。");
    } finally {
      if (mounted.current) setWorking(false);
    }
  }
  return <WorkbenchDialog title="导入素材" close={close}>
    <div className={styles.importer}>
      <label>素材类型<select value={kind} disabled={working} onChange={e => { setKind(e.target.value === "sfx" ? "sfx" : "music"); setError(""); }}>
        <option value="music">背景音乐</option><option value="sfx">音效</option>
      </select></label>
      <span>WAV、MP3、M4A 或 OGG，最长 {importSeconds[kind]} 秒，最大 20 MB。</span>
      <label className={styles.file}>
        <b>选择音频</b><span>{file?.name ?? "未选择文件"}</span>
        <input aria-label="选择音频文件" type="file" accept=".wav,.mp3,.m4a,.ogg" disabled={working}
          onChange={e => { setFile(e.target.files?.[0]); setRights(false); setError(""); }} />
      </label>
      <span>音频仅保留在本页，生成预览时才发送给合成服务。刷新后需重新导入。</span>
      {audio[kind] && <strong>替换「{audio[kind]?.name}」会影响本集中所有使用它的镜头。</strong>}
      <label><input type="checkbox" checked={rights} disabled={working} onChange={e => setRights(e.target.checked)} />我已获得此音频的使用权</label>
      {locks[kind] && <span role="status">请先在时间轴解锁此轨道。</span>}
      {error && <span role="alert">{error}</span>}
      <button type="button" disabled={disabled || working || !rights || !file || locks[kind]} onClick={() => void confirm()}>
        {working ? "正在处理音频…" : audio[kind] ? "替换素材" : "确认导入"}
      </button>
    </div>
  </WorkbenchDialog>;
}

function AudioChoices({ kind, audio, edit, locks, disabled, onEdit, onListen, onImport, onAudition, open }: Pick<Props,
  "audio" | "locks" | "disabled" | "onEdit" | "onListen" | "onImport" | "onAudition"> & {
  kind: keyof EditAudio; edit: FilmEditShot; open: () => void;
}) {
  const [error, setError] = useState("");
  const file = audio[kind];
  const blocked = locks[kind] || disabled;
  const options = kind === "music" ? music.map(value => ({ label: musicLabel(value), value, patch: { music: value } }))
    : sfx.map(value => ({ label: sfxLabel(value), value, patch: { sfx: value } }));
  return <>
    <div className={styles.note}>
      <span>{locks[kind] ? "此轨道已锁定" : "仅应用到当前镜头"} · 内置试听为示意</span>
      <button type="button" onClick={stopAudio}>停止试听</button>
    </div>
    {error && <span role="alert">{error}</span>}
    {options.map(({ label, value, patch }) => {
      if (value === "import" && !file) return <button key={value} className={styles.outline} type="button" disabled={blocked} onClick={open}>
        <EditIcon name="Plus" size={16} />{edit[kind] === value ? "请重新" : ""}{label}
      </button>;
      const name = value === "import" ? file!.name : label;
      const selected = edit[kind] === value;
      return <div key={value} className={styles.option}>
        <button type="button" disabled={blocked} aria-pressed={selected} onClick={() => onEdit([edit.shotId], patch, label)}>
          <span>{name}</span>{selected && <EditIcon name="Check" size={17} />}
        </button>
        {value !== "auto" && <button type="button" aria-label={"试听" + name} onClick={() => {
          setError("");
          if ("music" in patch) onListen(patch.music);
          else {
            onAudition?.();
            void listenSfx(patch.sfx, audio).catch(() => setError("无法试听，请检查音频权限。"));
          }
        }}><EditIcon name="Play" size={16} /></button>}
        {value === "import" && <button type="button" aria-label={"移除" + name} disabled={blocked} onClick={() => {
          if (window.confirm("移除后，使用该音频的镜头需重新选择素材才能生成预览。继续？")) {
            stopAudio();
            onImport(kind, undefined);
          }
        }}><EditIcon name="X" size={17} /></button>}
      </div>;
    })}
  </>;
}

function Effects({ edit, disabled, locks, onEdit, first }: Pick<Props, "disabled" | "locks" | "onEdit"> & { edit: FilmEditShot; first: boolean }) {
  return <>
    <fieldset disabled={disabled || locks.video}><legend>转场{locks.video ? " · 已锁定" : ""}</legend>
      {([["cut", "硬切"], ["fade", "淡入"], ["dissolve", "柔和叠化"]] as const).map(([transition, label]) =>
        <button key={transition} type="button" aria-pressed={edit.transition === transition}
          onClick={() => onEdit([edit.shotId], { transition }, label)}>{label}</button>)}
      {first && edit.transition === "dissolve" && <small>首镜无前序画面，将淡入。</small>}
      <label><input type="checkbox" checked={edit.pushIn} onChange={e => onEdit([edit.shotId], { pushIn: e.target.checked }, "缓推")} />镜头缓推</label>
    </fieldset>
    <fieldset disabled={disabled || locks.subtitle}><legend>字幕{locks.subtitle ? " · 已锁定" : ""}</legend>
      {([["white", "白字描边"], ["yellow", "黄字描边"], ["none", "不显示"]] as const).map(([subtitle, label]) =>
        <button key={subtitle} type="button" aria-pressed={edit.subtitle === subtitle}
          onClick={() => onEdit([edit.shotId], { subtitle }, "字幕 · " + label)}>{label}</button>)}
    </fieldset>
  </>;
}

export function FilmEditLibrary(props: Props) {
  const { cuts, run, sources, edits, currentId, delivery, onSeek, onVoice, disabled } = props;
  const [tab, setTab] = useState<Tab>("分镜");
  const [search, setSearch] = useState<string>();
  const [grid, setGrid] = useState(false);
  const [importing, setImporting] = useState(false);
  const [actions, setActions] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const current = cuts.find(c => c.item.shot.shotId === currentId) ?? cuts[0];
  const shot = current?.item.shot;
  const edit = edits.find(e => e.shotId === currentId) ?? defaults(currentId);
  const scenes = [...new Set(cuts.map(c => c.item.shot.sceneId))];
  const script = sources.scripts.find(s => s.content.episodeNo === shot?.episodeNo);
  const heading = (id: string) => script?.content.scenes.find(s => s.sceneId === id)?.heading.replace(/^场\s*\d+\s*/, "") || id;
  const query = search?.trim().toLowerCase();
  const rows = cuts.filter(({ item: { shot: s } }) => query
    ? [s.title, s.camera, s.action, heading(s.sceneId), ...s.dialogue.map(l => l.text)].some(text => text.toLowerCase().includes(query))
    : s.sceneId === shot?.sceneId);
  const kind = tab === "音效" ? "sfx" : "music";
  function switchTab(next: Tab) {
    stopAudio();
    setSearch(undefined);
    setActions(false);
    setTab(next);
  }
  useEffect(() => {
    const container = list.current;
    const active = container?.querySelector<HTMLElement>('[aria-current="true"]');
    if (container && active && (active.offsetTop < container.scrollTop || active.offsetTop + active.offsetHeight > container.scrollTop + container.clientHeight))
      container.scrollTop = active.offsetTop - (container.clientHeight - active.offsetHeight) / 2;
  }, [currentId, tab, grid, query]);
  useEffect(() => () => stopAudio(), []);
  return <>
    <section aria-label="素材库" className={styles.library}>
      <div className={styles.head}>
        {search === undefined ? <>
          <h2><EditIcon name="FolderOpen" size={22} />素材库</h2>
          <button type="button" aria-label="搜索本集镜头" onClick={() => { switchTab("分镜"); setSearch(""); }}><EditIcon name="Search" size={20} /></button>
          <button type="button" className={styles.outline} disabled={disabled} onClick={() => setImporting(true)}>
            <EditIcon name="Plus" size={18} strokeWidth={2.1} />导入素材</button>
        </> : <>
          <input aria-label="搜索本集镜头" type="search" autoFocus value={search} placeholder="搜索本集镜头、台词或场次"
            onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setSearch(undefined); }} />
          <button type="button" aria-label="关闭搜索" onClick={() => setSearch(undefined)}><EditIcon name="X" /></button>
        </>}
      </div>
      <div className={styles.tabs}>{tabs.map(t => <button type="button" key={t} aria-pressed={tab === t} onClick={() => switchTab(t)}>{t}</button>)}</div>
      {!current || !shot ? <p role="status">暂无可用分镜。</p> : tab === "分镜" ? <>
        <div className={styles.scene}>
          {query ? <b>本集搜索结果</b> : <label>
            <span>第 {scenes.indexOf(shot.sceneId) + 1} 场 · {heading(shot.sceneId)}</span><EditIcon name="ChevronDown" size={16} />
            <select aria-label="选择场次" value={shot.sceneId} onChange={e => onSeek(cuts.find(c => c.item.shot.sceneId === e.target.value)!.startMs)}>
              {scenes.map((id, i) => <option key={id} value={id}>第 {i + 1} 场 · {heading(id)}</option>)}
            </select>
          </label>}
          <span>共 {rows.length} 镜</span>
          <button type="button" aria-label={grid ? "切换为列表" : "切换为网格"} onClick={() => setGrid(!grid)}>
            <EditIcon name={grid ? "List" : "LayoutGrid"} size={17} /></button>
        </div>
        <div ref={list} className={styles.rows} data-grid={grid}>
          {!rows.length && <p role="status">未找到镜头，请换个关键词。</p>}
          {rows.map(({ item, startMs, endMs }, index) => {
            const s = item.shot;
            const selected = currentId === s.shotId;
            const frame = checkedSource(run, item.frame);
            const number = padded(query ? s.shotNo : index + 1);
            function choose() { setSearch(undefined); onSeek(startMs); }
            return <div key={s.shotId} className={styles.row} aria-current={selected}>
              <button type="button" className={styles.shot} aria-label={`分镜 ${number} ${s.title}`} onClick={choose}>
                <span className={styles.number}>{number}</span>
                <span className={styles.thumb}>暂无图{frame && <img key={frame} loading="lazy" alt="" src={frame} onError={e => { e.currentTarget.hidden = true; }} />}</span>
                <span className={styles.detail}><strong>{s.title}</strong><small>{s.camera.replace(/[，,、·]/g, " · ")}</small></span>
                {selected && <EditIcon name="AudioLines" size={18} strokeWidth={2.1} />}
                <time>{clock(endMs - startMs)}</time>
              </button>
              <button type="button" className={styles.more} aria-label={"更多操作 " + s.title} onClick={() => { choose(); setActions(true); }}>
                <EditIcon name="Ellipsis" size={18} /></button>
            </div>;
          })}
        </div>
      </> : <div className={styles.options} key={tab}>
        <h3>当前镜头 · {shot.title}</h3>
        {tab === "配音" ? <>
          <button className={styles.outline} type="button" disabled={disabled} onClick={onVoice}>前往配音工作台</button>
          {!shot.dialogue.length && <p>本镜没有台词。</p>}
          {shot.dialogue.map(line => {
            const take = lineTakes(sources, shot, line).find(t => t.artifact.current);
            const cue = delivery.cues.find(c => c.lineId === line.lineId);
            const start = (cue?.startMs ?? current.startMs) + (props.currentPreview ? edit.voiceDelayMs : 0);
            return <div key={line.lineId} className={styles.line}>
              <button type="button" onClick={() => onSeek(start)}>
                <b>{sources.characters.find(c => c.id === line.characterId)?.name ?? line.characterId}</b>{line.text}</button>
              {take ? <audio aria-label={"试听配音 " + line.text} src={take.url} preload="none" controls onPlay={e => {
                props.onAudition?.();
                auditionVoice(e.currentTarget);
              }} /> : <small>暂无已采用的配音</small>}
            </div>;
          })}
        </> : tab === "特效" ? <Effects {...props} edit={edit} first={current === cuts[0]} />
          : <AudioChoices {...props} kind={kind} edit={edit} open={() => setImporting(true)} />}
      </div>}
    </section>
    {importing && <ImportAudio {...props} initial={kind} close={() => setImporting(false)} onImport={(type, file) => {
      props.onImport(type, file);
      switchTab(type === "music" ? "音乐" : "音效");
      setImporting(false);
    }} />}
    {actions && <WorkbenchDialog title={shot?.title ?? "当前镜头"} close={() => setActions(false)}>
      <div className={styles.actions}>{tabs.slice(1).map(t => <button type="button" key={t} onClick={() => switchTab(t)}>{t}</button>)}</div>
    </WorkbenchDialog>}
  </>;
}
