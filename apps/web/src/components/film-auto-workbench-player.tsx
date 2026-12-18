"use client";

import { useRef, useState } from "react";
import type { FilmProductionRun, FilmMediaShotView } from "@ai-drama/contracts";
import { checkedSource, clock, padded, type EpisodeDelivery } from "../lib/film-auto-workbench";
import { BoardIcon } from "./board-navigation";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import styles from "./film-auto-workbench.module.css";

type PlayerProps = {
  item: FilmMediaShotView; run: FilmProductionRun; startMs: number; endMs: number; delivery: EpisodeDelivery | null;
  initialLine?: string; index: number; sceneIndex: number; count: number; move: (offset: number) => void;
  preview: () => void; stopAudio: () => void; onLine: (lineId: string) => void;
};

export function ShotPlayer({ run, item, delivery, startMs, endMs, initialLine, index, sceneIndex, count, move, preview, stopAudio, onLine }: PlayerProps) {
  const video = useRef<HTMLVideoElement>(null);
  const [muted, setMuted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const source = delivery?.contentUrl ?? checkedSource(run, item.video);
  const frame = checkedSource(run, item.frame);
  const start = delivery ? startMs : item.video?.startMs ?? 0;
  const end = delivery ? endMs : item.video?.endMs ?? item.shot.durationMs;
  const duration = Math.max(0, end - start);
  const offset = (delivery?.cues.find(cue => cue.lineId === initialLine)?.startMs ?? start) - start;
  const [position, setPosition] = useState(offset > 0 && offset < duration ? offset : 0);
  const seek = (ms: number) => {
    setPosition(ms);
    if (video.current?.readyState) video.current.currentTime = (ms + start) / 1000;
  };
  const toggle = async () => {
    const player = video.current;
    if (!player) return;
    if (!player.paused) return player.pause();
    stopAudio();
    if (position >= duration) seek(0);
    try { await player.play(); } catch { if (video.current === player) setFailed(true); }
  };
  const follow = () => {
    const player = video.current;
    if (!player || player.readyState < 1) return;
    const ms = Math.round(player.currentTime * 1000);
    if (ms >= end) { player.pause(); setPosition(duration); return; }
    setPosition(Math.max(0, ms - start));
    const cue = delivery?.cues.find(c => ms >= c.startMs && ms < c.endMs);
    if (cue && item.shot.dialogue.some(line => line.lineId === cue.lineId)) onLine(cue.lineId);
  };
  return <section className={styles.player} aria-label="镜头预览">
    <div className={styles.desktop}><h2>镜头 {padded(sceneIndex + 1)}</h2><small>{run.input.settings.aspectRatio}</small>
      <button type="button" disabled={!delivery} aria-label="放大预览" onClick={preview}><BoardIcon name="expand" size={17} /></button>
    </div>
    <div className={styles.screen}>
      <button className={styles.stage} type="button" onClick={preview} disabled={!delivery} aria-label="打开整集预览">
        {source ? <video ref={video} src={source} poster={frame} preload="none" playsInline muted={muted} aria-label={item.shot.title}
          onLoadedMetadata={() => { setLoaded(true); seek(position); }} onTimeUpdate={follow} onEnded={() => setPosition(duration)}
          onPause={() => setPlaying(false)} onPlay={() => { setFailed(false); setPlaying(true); }} onError={() => setFailed(true)} />
          : frame ? <img src={frame} alt={item.shot.title} /> : <span>{item.shot.title}</span>}
        {!loaded && item.shot.dialogue.length > 0 && <span className={styles.caption}>
          {(item.shot.dialogue.find(l => l.lineId === initialLine) ?? item.shot.dialogue[0])?.text}
        </span>}
      </button>
      {failed && <span role="alert">播放失败，请刷新后重试。</span>}
      <input type="range" min={0} max={duration} step={10} value={position} disabled={!source} aria-label="镜头播放进度"
        onChange={e => seek(Number(e.target.value))} />
    </div>
    <div className={styles.controls}>
      <button type="button" aria-label="上一镜" disabled={index === 0} onClick={() => move(-1)}><BoardIcon name="left" /></button>
      <button type="button" className={styles.play} aria-label={playing ? "暂停本镜" : "播放本镜"} disabled={!source}
        onClick={() => void toggle()}><BoardIcon name={playing ? "pause" : "play"} /></button>
      <button type="button" aria-label="下一镜" disabled={index + 1 >= count} onClick={() => move(1)}><BoardIcon name="right" /></button>
      <span>{clock(position)} / {clock(duration)}</span>
      <button type="button" aria-label="静音" aria-pressed={muted} className={styles.desktop} onClick={() => setMuted(!muted)}><BoardIcon name="volume" /></button>
      <button type="button" className={styles.mobile} disabled={!delivery} aria-label="放大预览" onClick={preview}><BoardIcon name="expand" size={16} /></button>
    </div>
  </section>;
}

export function DeliveryDialog({ delivery, title, frame, preview, close }: {
  delivery: EpisodeDelivery; title: string; frame?: string; preview: boolean; close: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const { episodeNo, object, quality, cues } = delivery;
  const heading = `${title} · 第 ${episodeNo} 集`;
  const fileName = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 100) + "_第" + padded(episodeNo) + "集.mp4";
  if (preview) return <WorkbenchDialog title={heading} close={close} full>
    <video src={delivery.contentUrl} aria-label="整集成片" autoPlay playsInline controls preload="metadata" onError={() => setFailed(true)} />
    {failed && <p role="alert">成片暂时无法播放，请刷新核实。</p>}
  </WorkbenchDialog>;
  const ready = quality?.status === "PASS";
  return <WorkbenchDialog title="导出成片" close={close}>
    <div className={styles.summary}>
      {frame && <img src={frame} alt="" />}
      <div><strong>{heading}</strong><p>MP4{object.width && object.height ? ` / ${object.width} × ${object.height}` : ""}
        {object.durationMs && " / " + clock(object.durationMs)} · 版本 {delivery.artifact.revisionNo}</p></div>
    </div>
    {ready ? <p className={styles.success}><BoardIcon name="check" size={18} />成片检查通过{cues.length > 0 && "，已合成配音和字幕"}</p>
      : <p role="alert">成片尚未通过质量检查，请先预览并核实。</p>}
    <p>{fileName}</p>
    <div className={styles.actions}>
      <button type="button" className={styles.outline} onClick={close}>取消</button>
      {ready && <a className={styles.primary} href={delivery.contentUrl} download={fileName}><BoardIcon name="download" />下载视频</a>}
    </div>
  </WorkbenchDialog>;
}
