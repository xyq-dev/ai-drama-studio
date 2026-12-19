import { useRef, useState, type RefObject } from "react";
import { clock, padded, type episodeCuts, type EpisodeDelivery } from "../lib/film-auto-workbench";
import type { EditPlan } from "../lib/film-edit-plan";
import { stopAudio } from "../lib/film-edit-audio";
import { EditIcon as Icon } from "./film-edit-icon";
import styles from "./film-edit-workbench.module.css";

type Props = {
  cuts: ReturnType<typeof episodeCuts>; index: number; sceneNo: number; shotNo: number; delivery: EpisodeDelivery;
  aspect: EditPlan["aspectRatio"]; setAspect: (ratio: EditPlan["aspectRatio"]) => void;
  video: RefObject<HTMLVideoElement | null>; position: number; onTime: (ms: number) => void; onSeek: (ms: number) => void;
  preview?: string; compare: boolean; onCompare: (original: boolean) => void; adopted: boolean; adopt: () => void;
  busy: boolean; notice: string; message: (text: string) => void; cancel: () => void;
  settings: () => void; full: () => void;
};

const time = (ms: number) => clock(ms) + "." + padded(Math.floor(ms / 10) % 100);
export function FilmEditPlayer(p: Props) {
  const { video, cuts, index, position, aspect, delivery, preview, compare, onSeek } = p;
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [failed, setFailed] = useState("");
  const [resolution, setResolution] = useState("");
  const panel = useRef<HTMLElement>(null);
  const duration = cuts.at(-1)!.endMs;
  const src = preview && !compare ? preview : delivery.contentUrl;
  const toggle = async () => {
    const el = video.current;
    if (!el) return;
    if (!el.paused) { el.pause(); return; }
    stopAudio();
    if (el.error) el.load();
    try { await el.play(); } catch { if (el === video.current) setFailed(src); }
  };
  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (panel.current?.requestFullscreen) void panel.current.requestFullscreen().catch(p.full);
    else p.full();
  };
  return <section className={styles.viewer} aria-label="成片预览" ref={panel}>
    <div className={styles.heading}>
      <h2><Icon name="MonitorPlay" size={22} />成片预览</h2>
      <span className={styles.crumb}>第 {p.sceneNo} 场 <i>/</i> 镜头 {padded(p.shotNo)}</span>
      <label className={styles.picker}>
        <Icon name={aspect === "9:16" ? "RectangleVertical" : aspect === "16:9" ? "RectangleHorizontal" : "Square"} size={18} />
        {aspect}<Icon name="ChevronDown" size={16} />
        <select aria-label="剪辑输出画幅" value={aspect} disabled={p.busy} onChange={e => p.setAspect(e.target.value as EditPlan["aspectRatio"])}>
          {["16:9", "9:16", "1:1"].map(r => <option key={r}>{r}</option>)}
        </select>
      </label>
      <button type="button" className={styles.quality} onClick={p.settings} aria-label="画质与画幅">
        {resolution || "画质"} <Icon name="ChevronDown" size={16} />
      </button>
    </div>
    <div className={styles.screen}>
      <video key={src} aria-label={preview && !compare ? "剪辑版视频" : "原片视频"} src={src} ref={video} muted={muted}
        preload="auto" playsInline onClick={() => void toggle()} onError={() => setFailed(src)}
        onLoadedMetadata={e => {
          const el = e.currentTarget;
          el.currentTime = position / 1000;
          el.playbackRate = speed;
          setFailed(""); setPlaying(false);
          setResolution(Math.min(el.videoHeight, el.videoWidth) >= 720 ? "高清" : Math.min(el.videoHeight, el.videoWidth) + "p");
        }}
        onPlay={() => { stopAudio(); setPlaying(true); }} onPause={() => setPlaying(false)}
        onTimeUpdate={e => { if (e.currentTarget.readyState > 0) p.onTime(Math.min(duration, Math.round(e.currentTarget.currentTime * 1000))); }} />
      {preview && <div className={styles.compare}>
        <button type="button" aria-pressed={compare} onClick={() => p.onCompare(true)}>原片</button>
        <button type="button" aria-pressed={!compare} onClick={() => p.onCompare(false)}>剪辑版</button>
        <button type="button" disabled={p.adopted || p.busy || compare || failed === src}
          data-done={p.adopted} onClick={p.adopt}>{p.adopted ? "已采用" : "采用预览"}</button>
      </div>}
      {(p.busy || p.notice || failed === src) && <div className={styles.toast} role="status">
        {p.busy ? <>正在核验剪辑素材与成片…<button type="button" onClick={p.cancel}>取消</button></>
          : p.notice ? <>{p.notice}<button type="button" aria-label="关闭提示" onClick={() => p.message("")}><Icon name="X" size={17} /></button></>
            : <>视频无法播放<button type="button" onClick={() => video.current?.load()}>重试</button></>}
      </div>}
      <input type="range" aria-label="播放进度" min="0" max={duration} step="10" value={position}
        style={{ background: `linear-gradient(to right,#f25a49 ${position / duration * 100}%,#ffffff70 0) center / 100% 3px no-repeat` }}
        onChange={e => onSeek(Number(e.target.value))} />
    </div>
    <div className={styles.controls}>
      <time><b>{time(position)}</b> <i>/</i> {time(duration)}</time>
      <div className={styles.transport}>
        <button type="button" aria-label="上一镜" disabled={!index} onClick={() => onSeek(cuts[index - 1]!.startMs)}><Icon name="SkipBack" fill /></button>
        <button type="button" className={styles.play} aria-label={playing ? "暂停" : "播放"} onClick={() => void toggle()}><Icon name={playing ? "Pause" : "Play"} size={20} fill /></button>
        <button type="button" aria-label="下一镜" disabled={index >= cuts.length - 1} onClick={() => onSeek(cuts[index + 1]!.startMs)}><Icon name="SkipForward" fill /></button>
      </div>
      <label className={styles.picker}>
        <span>{speed.toFixed(1)}×</span><span>镜头 {padded(p.shotNo)}</span><Icon name="ChevronDown" size={16} />
        <select aria-label="预览速度" value={speed} onChange={e => {
          const rate = Number(e.target.value);
          setSpeed(rate); if (video.current) video.current.playbackRate = rate;
        }}>{[0.5, 1, 1.5, 2].map(v => <option key={v} value={v}>{v.toFixed(1)}×</option>)}</select>
      </label>
      <button type="button" aria-label={muted ? "取消静音" : "静音"} onClick={() => setMuted(!muted)}><Icon name={muted ? "VolumeX" : "Volume2"} size={20} /></button>
      <button type="button" aria-label="切换全屏" onClick={fullscreen}><Icon name="Maximize" size={18} /></button>
    </div>
  </section>;
}
