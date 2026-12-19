import type { FilmEditShot, FilmProductionRun } from "@ai-drama/contracts";
import { memo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { checkedSource, clock, lineTakes, padded, type episodeCuts, type EpisodeDelivery, type WorkbenchSources } from "../lib/film-auto-workbench";
import { defaults, musicLabel, sfxLabel, type EditLocks, type EditTrack } from "../lib/film-edit-plan";
import { autoMusic, type EditAudio } from "../lib/film-edit-audio";
import { RecordingSourceProgress } from "./board-recording";
import styles from "./film-edit-timeline.module.css";

type Cut = ReturnType<typeof episodeCuts>[number];
export type TimelineSource = {
  audio?: EditAudio; cuts: Cut[]; edits: FilmEditShot[]; delivery: EpisodeDelivery; sources: WorkbenchSources; run: FilmProductionRun;
};

export const tracks = ["video", "subtitle", "voice", "music", "sfx"] as const;
export const names = { video: "画面", subtitle: "字幕", voice: "配音", music: "配乐", sfx: "音效" };
export const timecode = (ms: number) => clock(ms) + "." + padded(Math.floor(ms / 10) % 100);
export const bound = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));

// Keep the labels and one-shot lengths in sync with film_soundtrack.choose_sfx.
function effectFor(hint: string): FilmEditShot["sfx"] {
  if (/脚步|走路|footstep|steps/i.test(hint)) return "steps";
  if (/刹车|急停|brake/i.test(hint)) return "brake";
  if (/敲门|叩门|knock/i.test(hint)) return "knock";
  if (/雨|rain/i.test(hint)) return "rain";
  if (/车|街|路口|traffic/i.test(hint)) return "traffic";
  if (/海|河|水|浪|water/i.test(hint)) return "water";
  if (/风|林|山|wind/i.test(hint)) return "wind";
  return "room";
}

export function sceneRows({ cuts, edits, delivery, sources, run, audio }: TimelineSource) {
  const cues = new Map(delivery.cues.map(c => [c.lineId, c]));
  const changes = new Map(edits.map(edit => [edit.shotId, edit]));
  // PCM is 16 kHz, signed 16-bit, mono. Read its length without decoding every render.
  const pcm = audio?.sfx?.pcm;
  const bytes = pcm ? pcm.length * 3 / 4 - (pcm.endsWith("==") ? 2 : pcm.endsWith("=") ? 1 : 0) : 0;
  const previewLines = cuts.reduce((n, cut) => n + cut.item.shot.dialogue.length, 0) <= 8;
  return cuts.map(({ item, startMs, endMs }, index) => {
    const { shot } = item;
    const edit = changes.get(shot.shotId) ?? defaults(shot.shotId);
    let spokenMs = 0;
    const lines = shot.dialogue.flatMap(line => {
      const take = lineTakes(sources, shot, line).find(t => t.artifact.current);
      const cue = cues.get(line.lineId);
      const duration = take?.durationMs ?? (cue && cue.endMs - cue.startMs);
      if (!duration) return [];
      // Speech is concatenated from the beginning of this cut, before subtitle offsets.
      const at = startMs + spokenMs;
      spokenMs += duration;
      const speaker = sources.characters.find(c => c.id === line.characterId)?.name ?? line.characterId;
      return [{ ...line, speaker, url: take?.url, at, duration }];
    });
    const length = endMs - startMs;
    const music = edit.music === "auto" ? autoMusic([{ item, startMs, endMs }]) : edit.music;
    const sfx = edit.sfx === "auto" ? effectFor(shot.environment + " " + shot.action) : edit.sfx;
    const effectLimit = sfx === "knock" ? 620 : sfx === "brake" ? 850 : sfx === "import" && bytes ? Math.ceil(bytes / 32) : length;
    const musicName = music === "import" && audio?.music ? audio.music.name : musicLabel(music);
    const sfxName = sfx === "import" && audio?.sfx ? audio.sfx.name : sfxLabel(sfx);
    return { startMs, endMs, edit, lines, spokenMs, length, shot, src: checkedSource(run, item.frame), number: index + 1,
      musicName, sfxName, effectLimit, previewLines };
  });
}
export type Row = ReturnType<typeof sceneRows>[number];

/** One move changes the whole shot's offset. Never drop words or let sound cross a cut. */
function move(row: Row, track: EditTrack, delta: number): Partial<FilmEditShot> {
  const { length, spokenMs, edit } = row;
  const room = length - spokenMs;
  switch (track) {
    case "video": return {};
    case "subtitle": return { subtitleOffsetMs: bound(edit.subtitleOffsetMs + delta, -edit.voiceDelayMs, room - edit.voiceDelayMs) };
    case "voice": return { voiceDelayMs: bound(edit.voiceDelayMs + delta, Math.max(0, -edit.subtitleOffsetMs), Math.min(room, room - edit.subtitleOffsetMs)) };
    case "music": return { musicDelayMs: bound(edit.musicDelayMs + delta, 0, length - 1) };
    case "sfx": return { sfxDelayMs: bound(edit.sfxDelayMs + delta, 0, (edit.sfxEndMs || length) - 1) };
  }
}

export function sameMusic(left?: Row, right?: Row) {
  return !!left && !!right && left.musicName === right.musicName && left.edit.musicGain === right.edit.musicGain
    && left.edit.ducking === right.edit.ducking && !right.edit.musicDelayMs;
}

export function sfxEnd(row: Row, edit = row.edit) {
  return Math.min(edit.sfxEndMs || row.length, edit.sfxDelayMs + row.effectLimit);
}

// No source PCM exists in the browser for generated beds. Plot the actual level
// schedule, including dialogue ducking, instead of synthesizing a random waveform.
const Envelope = memo(function Envelope({ start, end, gain, ducking, spokenMs, voiceDelayMs }: {
  start: number; end: number; gain: number; ducking: boolean; spokenMs: number; voiceDelayMs: number;
}) {
  const bars = Array.from({ length: bound((end - start) / 80, 10, 150) }, (_, i) => i);
  const d = bars.map(i => {
    const t = start + (end - start) * i / bars.length - voiceDelayMs;
    const duck = ducking && spokenMs ? Math.max(0, Math.min(1, 1 + t / 120, 1 + (spokenMs - t) / 400)) : 0;
    const height = Math.max(0.5, gain * 0.07 * (1 - 0.82 * duck));
    return "M" + (i + 0.5) * 3 + " " + (14 - height).toFixed(1) + "v" + (2 * height).toFixed(1);
  }).join("");
  return <svg aria-hidden="true" className={styles.envelope} viewBox={`0 0 ${bars.length * 3} 28`} preserveAspectRatio="none">
    <path d={d} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>;
});

type RowProps = {
  joinLeft: boolean; joinRight: boolean; row: Row; track: EditTrack; currentMs: number; active: boolean; selected: boolean;
  hidden: boolean; locks: EditLocks; snap: boolean; disabled: boolean; span: number;
  position: (start: number, duration: number) => CSSProperties;
  select: (track: EditTrack, at: number) => void;
  commit: (patch: Partial<FilmEditShot>) => void;
};
export function TimelineClips({ joinLeft, joinRight, row, track, currentMs, active, selected, hidden, locks, snap, disabled, span, position, select, commit }: RowProps) {
  const { startMs, length, shot } = row;
  const drag = useRef<{ x: number; width: number; moved: boolean } | null>(null);
  const skipClick = useRef(false);
  const [delta, setDelta] = useState(0);
  const edit = delta ? { ...row.edit, ...move(row, track, delta) } : row.edit;
  const movable = track !== "video" && !disabled && !locks[track] && !(track === "voice" && locks.subtitle);
  function begin(e: PointerEvent<HTMLButtonElement>) {
    skipClick.current = false;
    if (!movable || e.button !== 0) return;
    const width = e.currentTarget.parentElement?.getBoundingClientRect().width;
    if (!width) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width, moved: false };
  }
  function change(e: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (!start || Math.abs(e.clientX - start.x) < 4 && !start.moved) return;
    start.moved = true;
    const step = snap ? 100 : 1;
    setDelta(Math.round((e.clientX - start.x) * span / start.width / step) * step);
  }
  function finish() {
    skipClick.current = !!drag.current?.moved;
    drag.current = null;
    if (movable && skipClick.current && delta) commit(move(row, track, delta));
    setDelta(0);
  }
  function clip(at: number, duration: number, text: string, content: ReactNode, muted = false, key = track as string) {
    const title = `${names[track]} ${padded(row.number)} · ${text} · ${timecode(at)} – ${timecode(at + duration)}`;
    return <button key={key} type="button" className={styles.clip} aria-label={title}
      title={title + (movable ? " · 拖动调整本镜起点，方向键微调" : "")}
      data-left={joinLeft && !delta} data-right={joinRight} data-muted={muted} data-move={movable} data-selected={active && (track === "video" || selected)}
      style={position(at, duration)} onPointerDown={begin} onPointerMove={change} onPointerUp={finish}
      onPointerCancel={() => { drag.current = null; setDelta(0); }}
      onKeyDown={e => {
        if (!movable || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
        e.preventDefault();
        commit(move(row, track, (e.key === "ArrowLeft" ? -1 : 1) * (snap ? 100 : 10)));
      }}
      onClick={e => {
        if (e.detail && skipClick.current) { skipClick.current = false; return; }
        select(track, at);
      }}>
      <span className={styles.content}>{content}</span>
    </button>;
  }
  if (track === "video") return <>
    {clip(startMs, length, shot.title, <>
      {row.src && !hidden && <img key={row.src} src={row.src} alt="" loading="lazy" onError={e => { e.currentTarget.hidden = true; }} />}
      <span className={styles.number}>{padded(row.number)}</span>
      {edit.pushIn && <span className={styles.fx}>fx</span>}
    </>)}
    {edit.transition !== "cut" && <span className={styles.transition} style={position(startMs, 0)}
      title={edit.transition === "fade" ? "淡入" : "叠化"}>
      <svg width="15" height="13" viewBox="0 0 16 14" aria-hidden="true"><path d="M1 1.7 8 7 1 12.3ZM15 1.7 8 7l7 5.3Z" fill="currentColor" /></svg>
    </span>}
  </>;
  if (track === "subtitle" || track === "voice") return row.lines.map(line => {
    const at = line.at + edit.voiceDelayMs;
    if (track === "subtitle") return clip(at + edit.subtitleOffsetMs, line.duration, line.text, line.text, edit.subtitle === "none", line.lineId);
    const progress = Math.max(0, Math.min(1, (currentMs - at) / line.duration));
    return clip(at, line.duration, line.speaker + " · " + line.text, <>
      <b>{line.speaker}</b>
      {line.url && <RecordingSourceProgress key={line.url} src={line.url} preview={active || row.previewLines} progress={progress} />}
    </>, !edit.voiceGain, line.lineId);
  });
  const music = track === "music";
  const delay = music ? edit.musicDelayMs : edit.sfxDelayMs;
  const gain = music ? edit.musicGain : edit.sfxGain;
  const name = music ? row.musicName : row.sfxName;
  const end = music ? length : sfxEnd(row, edit);
  return clip(startMs + delay, end - delay, `${name} · ${gain}% 增益包络`,
    <>{(!joinLeft || !!delta) && <><b>{name}</b>{music && <span>{gain}%</span>}</>}
      <Envelope start={delay} end={end} gain={gain} ducking={edit.ducking && !!edit.voiceGain}
        spokenMs={row.spokenMs} voiceDelayMs={edit.voiceDelayMs} /></>, !gain);
}
