"use client";

import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { FilmEditShot } from "@ai-drama/contracts";
import { clock, padded } from "../lib/film-auto-workbench";
import { defaults, type EditLocks, type EditTrack } from "../lib/film-edit-plan";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import { EditIcon } from "./film-edit-icon";
import { bound, names, sameMusic, sceneRows, sfxEnd, timecode, TimelineClips, tracks, type Row, type TimelineSource } from "./film-edit-timeline-rows";
import styles from "./film-edit-timeline.module.css";

type Patch = Partial<FilmEditShot>;
type Props = TimelineSource & {
  currentMs: number; onSeek: (ms: number) => void; locks: EditLocks; onLock: (track: EditTrack) => void;
  onEdit: (ids: string[], patch: Patch | ((shot: FilmEditShot) => Patch), label: string) => void;
  onUndo: () => void; onRedo: () => void; canUndo: boolean; canRedo: boolean; disabled: boolean;
};

const icons = { video: "Film", subtitle: "Captions", voice: "Mic", music: "Music2", sfx: "AudioLines" } as const;
const levels = { voice: "voiceGain", music: "musicGain", sfx: "sfxGain" } as const;
const keys = {
  video: ["transition", "pushIn"], subtitle: ["subtitle", "subtitleOffsetMs"], voice: ["voiceGain", "voiceDelayMs"],
  music: ["music", "musicGain", "musicDelayMs"], sfx: ["sfx", "sfxGain", "sfxDelayMs", "sfxEndMs"],
} as const;

function settings(source: FilmEditShot, chosen: EditTrack[], locks: EditLocks): Patch {
  const fields: (keyof FilmEditShot)[] = chosen.filter(t => !locks[t]).flatMap(t => keys[t]);
  if (chosen.length === tracks.length && !locks.music && !locks.sfx) fields.push("ducking");
  return Object.fromEntries(fields.filter(k => k !== "voiceDelayMs" || !locks.subtitle).map(k => [k, source[k]]));
}

function fit(row: Row, patch: Patch) {
  const { edit, length, spokenMs } = row;
  const copy = { ...patch };
  // Pasting between cuts must preserve complete voice and captions in the receiving cut.
  const room = length - spokenMs;
  if (copy.voiceDelayMs !== undefined) {
    const offset = copy.subtitleOffsetMs === undefined ? edit.subtitleOffsetMs : 0;
    copy.voiceDelayMs = bound(copy.voiceDelayMs, Math.max(0, -offset), Math.min(room, room - offset));
  }
  const delay = copy.voiceDelayMs ?? edit.voiceDelayMs;
  if (copy.subtitleOffsetMs !== undefined) copy.subtitleOffsetMs = bound(copy.subtitleOffsetMs, -delay, room - delay);
  if (copy.musicDelayMs !== undefined) copy.musicDelayMs = Math.min(length - 1, copy.musicDelayMs);
  if (copy.sfxEndMs) copy.sfxEndMs = Math.min(length, copy.sfxEndMs);
  if (copy.sfxDelayMs !== undefined) copy.sfxDelayMs = Math.min(copy.sfxDelayMs, (copy.sfxEndMs || length) - 1);
  return copy;
}

function Mixer({ row, rows, locks, close, onEdit, disabled }: {
  row: Row; rows: Row[]; close: () => void;
} & Pick<Props, "locks" | "onEdit" | "disabled">) {
  const [scene, setScene] = useState(false);
  const [patch, setPatch] = useState<Patch>({});
  const draft = { ...row.edit, ...patch };
  const room = row.length - row.spokenMs;
  const times = [
    ["voiceDelayMs", "配音延迟", 0, room, locks.voice || locks.subtitle || !row.spokenMs],
    ["subtitleOffsetMs", "字幕相对配音", -draft.voiceDelayMs, room - draft.voiceDelayMs, locks.subtitle || !row.spokenMs],
    ["musicDelayMs", "配乐开始", 0, row.length - 1, locks.music],
    ["sfxDelayMs", "音效开始", 0, (draft.sfxEndMs || row.length) - 1, locks.sfx],
    ["sfxEndMs", "音效结束", draft.sfxDelayMs + 1, row.length, locks.sfx],
  ] as const;
  function save() {
    const target = scene ? rows : [row];
    onEdit(target.map(r => r.shot.shotId), patch, scene ? "调整本场混音" : "调整本镜混音与时点");
    close();
  }
  return <WorkbenchDialog title="混音台" close={close} dirty={!!Object.keys(patch).length}>
    <form className={styles.mixer} onSubmit={e => { e.preventDefault(); save(); }}>
      <label>应用范围
        <select value={scene ? "scene" : "shot"} onChange={e => { setScene(e.target.value === "scene"); setPatch({}); }}>
          <option value="shot">镜头 {padded(row.number)} · {row.shot.title}</option>
          <option value="scene">本场 · {rows.length} 个镜头</option>
        </select>
      </label>
      {scene && <p>以当前镜头为参考，仅统一你调整的音量和避让设置。</p>}
      {(["voice", "music", "sfx"] as const).map(track => {
        const key = levels[track];
        return <label key={key}>{names[track]}音量
          <input type="range" min={0} max={200} aria-label={names[track] + "音量"} disabled={locks[track]} value={draft[key]}
            onChange={e => setPatch({ ...patch, [key]: Number(e.target.value) })} />
          <span>{draft[key]}%</span>
        </label>;
      })}
      <label><input type="checkbox" checked={draft.ducking} disabled={locks.music || locks.sfx}
        onChange={e => setPatch({ ...patch, ducking: e.target.checked })} />对白期间降低配乐和音效</label>
      {!scene && <fieldset><legend>本镜时点（毫秒）</legend>
        {times.map(([key, label, min, max, locked]) => <label key={key}>{label}
          <input aria-label={label} type="number" step={1} required min={min} max={max} disabled={locked}
            defaultValue={key === "sfxEndMs" && !draft[key] ? row.length : draft[key]}
            onChange={e => {
              const value = Number(e.target.value);
              setPatch({ ...patch, [key]: key === "sfxEndMs" && value === row.length ? 0 : value });
            }} />
        </label>)}
      </fieldset>}
      <button type="submit" className="ui-button ui-button-primary" disabled={disabled || !Object.keys(patch).length}>应用调整</button>
    </form>
  </WorkbenchDialog>;
}

function Tool({ name, label, onClick, disabled, pressed, size = 18 }: {
  name: ComponentProps<typeof EditIcon>["name"]; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; size?: number;
}) {
  return <button type="button" aria-label={label} title={label} disabled={disabled} aria-pressed={pressed} onClick={onClick}>
    <EditIcon name={name} size={size} />
  </button>;
}

export function FilmEditTimeline(props: Props) {
  const { cuts, edits, run, sources, delivery, audio, currentMs, onSeek, locks, onLock, onEdit, disabled } = props;
  const rows = useMemo(() => sceneRows({ cuts, edits, run, sources, delivery, audio }), [cuts, edits, run, sources, delivery, audio]);
  const [selected, setSelected] = useState<EditTrack>("video");
  const [mixer, setMixer] = useState("");
  const [hidden, setHidden] = useState(false);
  const [snap, setSnap] = useState(true);
  const [linked, setLinked] = useState(false);
  const [clipboard, setClipboard] = useState<{ edit: FilmEditShot; tracks: EditTrack[] } | null>(null);
  const [markers, setMarkers] = useState<number[]>([]);
  const [zoom, setZoom] = useState(0);
  const [fitScene, setFitScene] = useState(false);
  const restored = useRef(new Map<string, Patch>());
  const viewport = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1650);
  useEffect(() => {
    const node = viewport.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(node.clientWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const start = rows[0]?.startMs ?? 0;
  const end = rows.at(-1)?.endMs ?? start;
  const span = Math.max(end - start, 1);
  const now = bound(currentMs, start, end);
  const pixels = (fitScene ? width : Math.max(width, rows.length * 124)) * 2 ** (zoom / 2);
  const head = (now - start) / span;
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const x = pixels * head;
    if (x < node.scrollLeft || x > node.scrollLeft + node.clientWidth) node.scrollLeft = Math.max(0, x - node.clientWidth * 0.35);
  }, [pixels, head]);
  const active = rows.find(r => r.endMs > now) ?? rows.at(-1);
  if (!active) return <section className={styles.timeline}><p>暂无可剪辑的镜头。</p></section>;
  const { edit } = active;
  const elapsed = now - active.startMs;
  const ids = rows.map(r => r.edit.shotId);
  const mixRow = rows.find(r => r.shot.shotId === mixer);
  const position = (at: number, duration: number) => ({ left: (at - start) * 100 / span + "%", width: duration * 100 / span + "%" });
  const chosen = linked ? [...tracks] : [selected];
  const target = linked ? "整镜" : names[selected];
  const clear = fit(active, settings(defaults(edit.shotId), chosen, locks));
  const pasted = clipboard && fit(active, settings(clipboard.edit, clipboard.tracks, locks));
  const cuttable = elapsed > edit.sfxDelayMs && elapsed < sfxEnd(active);
  const marks = markers.filter(at => at >= start && at <= end);
  function seek(ms: number) {
    if (!snap) return onSeek(ms);
    const points = [...rows.map(r => r.startMs), ...marks, end];
    const closest = points.reduce((a, b) => Math.abs(ms - a) < Math.abs(ms - b) ? a : b);
    onSeek(Math.abs(ms - closest) * pixels / span <= 7 ? closest : ms);
  }
  function toggle(track: EditTrack, off: boolean) {
    if (track === "video") return setHidden(!hidden);
    const key = track === "subtitle" ? "subtitle" : levels[track];
    const muted = key === "subtitle" ? "none" : 0;
    if (!off) for (const row of rows) restored.current.set(key + row.edit.shotId, { [key]: row.edit[key] });
    onEdit(ids, off ? shot => restored.current.get(key + shot.shotId) ?? { [key]: defaults(shot.shotId)[key] } : { [key]: muted },
      (off ? "恢复本场" : "关闭本场") + names[track]);
  }
  const major = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000].find(ms => ms * pixels / span >= 155) ?? 300000;
  const tick = major / 10;
  const ruler = Array.from({ length: Math.floor(span / tick) + 1 }, (_, i) => i);
  return <section className={styles.timeline} aria-label="多轨时间轴">
    <div className={styles.toolbar}>
      <h2><EditIcon name="Layers" size={21} />多轨时间轴</h2><i />
      <Tool name="Undo2" label="撤销" onClick={props.onUndo} disabled={disabled || !props.canUndo} size={19} />
      <Tool name="Redo2" label="重做" onClick={props.onRedo} disabled={disabled || !props.canRedo} size={19} /><i />
      <Tool name="MousePointer2" label="回到画面选择并取消复制" onClick={() => { setSelected("video"); setClipboard(null); }} />
      <Tool name="Scissors" label="在播放头处裁短本镜音效" disabled={disabled || locks.sfx || !cuttable}
        onClick={() => onEdit([edit.shotId], { sfxEndMs: elapsed }, "裁短本镜音效")} />
      {clipboard && pasted
        ? <Tool name="ClipboardPaste" label="粘贴到当前镜头" disabled={disabled || !Object.keys(pasted).length}
            onClick={() => { onEdit([edit.shotId], pasted, "粘贴剪辑设置"); setClipboard(null); }} />
        : <Tool name="Copy" label={`复制${target}设置`} onClick={() => setClipboard({ edit, tracks: chosen })} />}
      <Tool name="Trash2" label={`重置${target}设置`} disabled={disabled || !Object.keys(clear).some(k => clear[k as keyof Patch] !== edit[k as keyof Patch])}
        onClick={() => onEdit([edit.shotId], clear, `重置${target}设置`)} /><i />
      <Tool name="Magnet" label="吸附到镜头和标记" pressed={snap} onClick={() => setSnap(!snap)} />
      <Tool name="Link2" label="联动复制和重置整镜" pressed={linked} onClick={() => setLinked(!linked)} size={19} />
      <Tool name="Flag" label={marks.includes(now) ? "移除当前标记" : "在播放头添加标记"} pressed={marks.includes(now)}
        onClick={() => setMarkers(marks.includes(now) ? markers.filter(m => m !== now) : [...markers, now])} size={17} />
      <button className={styles.mix} type="button" disabled={disabled} onClick={() => setMixer(edit.shotId)}>
        <EditIcon name="SlidersVertical" size={17} />混音台
      </button><i />
      <Tool name="Minus" label="缩小时间轴" disabled={zoom <= -4} onClick={() => setZoom(zoom - 1)} size={17} />
      <input aria-label="时间轴缩放" type="range" min={-4} max={4} value={zoom} onChange={e => setZoom(Number(e.target.value))} />
      <Tool name="Plus" label="放大时间轴" disabled={zoom >= 4} onClick={() => setZoom(zoom + 1)} size={17} />
      <Tool name="Scan" label="适应本场时长" onClick={() => { setZoom(0); setFitScene(true); }} />
    </div>
    <div className={styles.grid}>
      <div className={styles.labels}>
        <div className={styles.clock}><EditIcon name="Clock3" size={15} />{timecode(now)}</div>
        {tracks.map(track => {
          const audio = track === "voice" || track === "music" || track === "sfx";
          const off = audio ? rows.every(r => !r.edit[levels[track]]) : track === "subtitle" ? rows.every(r => r.edit.subtitle === "none") : hidden;
          const name = names[track];
          return <div key={track} data-track={track}>
            <EditIcon name={icons[track]} size={18} /><strong>{name}</strong>
            <Tool name={audio ? off ? "VolumeX" : "Volume2" : off ? "EyeOff" : "Eye"} size={16}
              label={(audio ? off ? "恢复" : "静音" : off ? "显示" : "隐藏") + "本场" + name + (track === "video" ? "缩略图" : "")}
              pressed={off} disabled={track !== "video" && (disabled || locks[track])} onClick={() => toggle(track, off)} />
            <Tool name={locks[track] ? "LockKeyhole" : "LockKeyholeOpen"} label={(locks[track] ? "解锁" : "锁定") + name + "轨"}
              pressed={locks[track]} disabled={disabled} size={15} onClick={() => onLock(track)} />
          </div>;
        })}
      </div>
      <div className={styles.viewport} ref={viewport}>
        <div className={styles.body} style={{ width: pixels }}>
          <div className={styles.ruler}>
            {ruler.map(i => <i key={i} data-tick={i % 10 === 0 ? "major" : i % 2 ? "minor" : "middle"} style={{ left: i * tick / span * 100 + "%" }}>
              {i % 10 === 0 && <span>{clock(start + i * tick)}</span>}
            </i>)}
            <input aria-label="定位播放头" aria-valuetext={timecode(now)} type="range" min={start} max={end} step={1} value={now}
              onChange={e => seek(Number(e.target.value))} onKeyDown={e => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                onSeek(bound(now + (e.key === "ArrowRight" ? 1 : -1) * (snap ? 100 : 10), start, end));
              }} />
            {marks.map(mark => <button type="button" key={mark} aria-label={`定位标记 ${timecode(mark)}`}
              style={{ left: (mark - start) * 100 / span + "%" }} onClick={() => onSeek(mark)}><EditIcon name="Flag" size={14} /></button>)}
          </div>
          {tracks.map(track => <div key={track} className={styles.shelf} data-track={track}>
            {rows.map((row, i) => <TimelineClips key={row.edit.shotId} row={row} track={track} selected={selected === track}
              joinLeft={track === "music" && sameMusic(rows[i - 1], row)} joinRight={track === "music" && sameMusic(row, rows[i + 1])}
              currentMs={now} active={row === active} hidden={hidden} locks={locks} snap={snap} disabled={disabled} span={span}
              position={position} select={(track, at) => { setSelected(track); onSeek(at); }}
              commit={patch => { setSelected(track); onEdit([row.edit.shotId], patch, `调整本镜${names[track]}时间`); }} />)}
          </div>)}
          <div className={styles.head} style={{ left: head * 100 + "%" }} />
        </div>
      </div>
    </div>
    {mixRow && <Mixer row={mixRow} rows={rows} locks={locks} disabled={disabled} onEdit={onEdit} close={() => setMixer("")} />}
  </section>;
}
