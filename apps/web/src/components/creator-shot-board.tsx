"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CreatorShell } from "./creator-shell";
import { SpeechPanel } from "./speech-panel";
import { loadCreatorBoard } from "../lib/creator-board-load";
import {
  assetContentUrl,
  clearEpisodeVoices,
  clampSpeed,
  formatSpeechSeconds,
  idlePlayback,
  nextPlayable,
  playable,
  pressLine,
  readEpisodeVoices,
  saveEpisodeVoices,
  type EpisodeVoiceChoice,
  scriptExport,
  startScope,
  type BoardLine,
  type BoardShot,
  type CreatorBoard,
  type Playback,
} from "../lib/creator-board";
import styles from "./creator-shot-board.module.css";

const IMAGE_STATUS = { ready: "已生成", pending: "待确认", failed: "生成失败", missing: "剧情图待补" } as const;
const NO_VOICES: EpisodeVoiceChoice[] = [];

function lineButtonLabel(line: BoardLine, playback: Playback): string {
  if (line.status === "unassigned") return "待分配";
  if (line.status === "stale") return "语音已失效";
  if (line.status !== "ready" || !line.assetId) return "还没有语音";
  const length = line.durationMs ? formatSpeechSeconds(line.durationMs) : "时长未知";
  if (playback.lineKey === line.key && !playback.paused) return `暂停 ${length}`;
  if (playback.lineKey === line.key && playback.paused) return `继续播放 ${length}`;
  return `播放 ${length}`;
}

export function CreatorShotBoard({ projectId, initial, load, renderVoiceEditor }: {
  projectId: string;
  initial?: CreatorBoard;
  load?: (projectId: string) => Promise<CreatorBoard>;
  renderVoiceEditor?: (shot: BoardShot, line: BoardLine) => ReactNode;
}) {
  const [board, setBoard] = useState<CreatorBoard | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState(initial?.shots[0]?.shotRevisionId ?? "");
  const [playback, setPlayback] = useState<Playback>(idlePlayback);
  const [notice, setNotice] = useState<string | null>(null);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [promptTab, setPromptTab] = useState<"scene" | "video">("scene");
  const [editorLine, setEditorLine] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmLine, setConfirmLine] = useState<string | null>(null);
  const [speakerId, setSpeakerId] = useState("");
  const [catalogVoiceId, setCatalogVoiceId] = useState("");
  const [speed, setSpeed] = useState(1);
  const [voices, setVoices] = useState<Record<string, EpisodeVoiceChoice[]>>({});
  const audioRef = useRef<HTMLAudioElement>(null);
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  useEffect(() => { setVoices(readEpisodeVoices(window.sessionStorage, projectId)); }, [projectId]);

  useEffect(() => {
    if (initial) return;
    let alive = true;
    const read = load ?? loadCreatorBoard;
    read(projectId).then((value) => {
      if (!alive) return;
      setBoard(value);
      setSelectedId((current) => current || value.shots[0]?.shotRevisionId || "");
    }).catch(() => {
      if (alive) setError("分镜暂时没有载入。已保存的剧本不会因此被删除。");
    });
    return () => { alive = false; };
  }, [initial, load, projectId, reloadKey]);

  const shots = board?.shots ?? [];
  const selected = shots.find((shot) => shot.shotRevisionId === selectedId) ?? shots[0] ?? null;
  const lines = useMemo(() => shots.flatMap((shot) => shot.lines), [shots]);
  const episodeVoices = selected ? voices[selected.episodeId] ?? NO_VOICES : NO_VOICES;
  const speakers = useMemo(() => {
    const map = new Map<string, string>();
    for (const line of lines.filter((line) => selected && line.episodeId === selected.episodeId && line.speakerId)) {
      if (!map.has(line.speakerId)) map.set(line.speakerId, line.speakerName);
    }
    return [...map.entries()];
  }, [lines, selected]);
  const activeVoice = board?.voices.find((voice) => voice.catalogVoiceId === catalogVoiceId) ?? board?.voices[0];
  const speedMin = activeVoice?.speedMin ?? 0.8;
  const speedMax = activeVoice?.speedMax ?? 1.2;

  useEffect(() => {
    if (speakerId && speakers.some(([id]) => id === speakerId)) return;
    setSpeakerId(speakers[0]?.[0] ?? "");
  }, [speakers, speakerId]);

  useEffect(() => {
    const choice = episodeVoices.find((item) => item.speakerId === speakerId);
    setCatalogVoiceId(choice?.catalogVoiceId || board?.voices[0]?.catalogVoiceId || "");
    setSpeed(choice?.speed ?? 1);
  }, [selected?.episodeId, speakerId, episodeVoices, board?.voices]);

  function stopAudio() {
    audioRef.current?.pause();
    setPlayback(idlePlayback);
  }

  function playAsset(line: BoardLine, next: Playback) {
    const audio = audioRef.current;
    if (!audio || !line.assetId || !playable(line)) return;
    if (audio.src && playbackRef.current.lineKey !== line.key) audio.pause();
    const url = assetContentUrl(line.assetId);
    if (!audio.src.endsWith(encodeURIComponent(line.assetId) + "/content") && audio.getAttribute("src") !== url) audio.src = url;
    audio.playbackRate = 1;
    if (next.paused) {
      audio.pause();
      setPlayback(next);
      return;
    }
    void audio.play().then(() => setPlayback(next)).catch(() => {
      audio.pause();
      setPlayback(idlePlayback);
      setNotice("这一句暂时无法播放");
    });
  }

  function toggle(line: BoardLine) {
    if (!playable(line)) return;
    const next = pressLine(playbackRef.current, line.key);
    if (next.paused) {
      audioRef.current?.pause();
      setPlayback(next);
      return;
    }
    playAsset(line, next);
  }

  function playScope(scope: "shot" | "episode") {
    const pool = lines.filter((line) => playable(line) && (scope === "episode" ? line.episodeId === selected?.episodeId : line.shotRevisionId === selected?.shotRevisionId));
    const first = pool[0];
    if (!first) {
      setNotice(scope === "shot" ? "这一镜还没有可连续播放的语音" : "这一集还没有可连续播放的语音");
      return;
    }
    const shot = shots.find((item) => item.shotRevisionId === first.shotRevisionId);
    if (shot) setSelectedId(shot.shotRevisionId);
    playAsset(first, startScope(first.key, scope));
  }

  function ended() {
    const state = playbackRef.current;
    const key = nextPlayable(lines, state);
    if (!key) {
      stopAudio();
      return;
    }
    const line = lines.find((item) => item.key === key);
    if (!line) return stopAudio();
    setSelectedId(line.shotRevisionId);
    playAsset(line, { ...state, lineKey: key, paused: false });
  }

  function selectShot(shotRevisionId: string) {
    setSelectedId(shotRevisionId);
    if (playbackRef.current.scope !== "episode") stopAudio();
    setEditorLine(null);
    setConfirmLine(null);
  }

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(done);
    } catch {
      setNotice("复制没有完成，请手动选择文字");
    }
  }

  function exportScript() {
    if (!board) return;
    const file = new File([scriptExport(board.title, shots)], `${board.title}.txt`, { type: "text/plain" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    URL.revokeObjectURL(url);
  }

  function applyVoices() {
    if (!selected || !speakerId || !catalogVoiceId) return;
    const others = episodeVoices.filter((item) => item.speakerId !== speakerId);
    const next = saveEpisodeVoices(window.sessionStorage, projectId, selected.episodeId, [
      ...others,
      { speakerId, catalogVoiceId, speed: clampSpeed(speed, speedMin, speedMax) },
    ]);
    setVoices(next);
    setNotice("已记住本集的音色和语速。其他集没有改动。播放已有语音不会重新合成；重新生成仍要先确认费用。");
  }

  function restoreVoices() {
    if (!selected) return;
    setVoices(clearEpisodeVoices(window.sessionStorage, projectId, selected.episodeId));
    setNotice("已恢复本集的默认音色。");
  }

  function previewVoice() {
    const line = lines.find((item) => item.episodeId === selected?.episodeId && item.speakerId === speakerId && playable(item));
    const audio = audioRef.current;
    if (!line?.assetId || !audio) {
      setNotice("这个角色还没有可试听的语音，试听不会发起合成。");
      return;
    }
    audio.pause();
    audio.src = assetContentUrl(line.assetId);
    audio.playbackRate = clampSpeed(speed, speedMin, speedMax);
    setPlayback({ lineKey: line.key, paused: false, scope: "line" });
    setSelectedId(line.shotRevisionId);
    void audio.play().then(() => setNotice("正在试听已有语音，没有重新合成。")).catch(() => setNotice("试听没有开始，没有发起合成。"));
  }

  const groups = new Map<string, BoardShot[]>();
  for (const shot of shots) {
    const key = `${String(shot.episodeNo)}:${shot.sceneHeading}`;
    groups.set(key, [...(groups.get(key) ?? []), shot]);
  }

  return (
    <CreatorShell navigationMode="top" headerContent={<span>{board?.title ?? "分镜"}</span>} topNavigation={
      <nav aria-label="创作导航" className={styles.nav}>
        <a className={styles.back} href="/">创作中心</a>
        <a className={styles.back} href="/studio">我的作品</a>
        {board ? <a className={styles.back} href={`/projects/${projectId}/auto`}>创作进度</a> : null}
      </nav>
    }>
      <main className={styles.page} data-testid="creator-shot-board">
        <audio ref={audioRef} aria-label="对白播放器" onEnded={ended} />
        <header className={styles.header}>
          <div>
            <a className={styles.back} href={`/projects/${projectId}/auto`}>返回进度</a>
            <h1 className={styles.title}>{board?.title ?? "分镜与配音"}</h1>
          </div>
          <div className={styles.header}>
            <button className={styles.secondary} type="button" onClick={() => setSettingsOpen(true)}>配音设置</button>
            <button className={styles.secondary} type="button" onClick={() => setScriptOpen(true)} disabled={shots.length === 0}>完整剧本</button>
            <button className={styles.secondary} type="button" onClick={exportScript} disabled={shots.length === 0}>导出剧本</button>
          </div>
        </header>
        {error ? <p role="alert">{error}</p> : null}
        {!board && !error ? <p role="status">正在读取分镜和对白</p> : null}
        {board && shots.length === 0 ? <p role="status">分镜还没有写入。已完成的剧本仍在创作进度里，不会因为分镜未完成而丢失。</p> : null}
        {board?.voiceNote ? <p role="status">{board.voiceNote}</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
        {selected ? (
          <div className={styles.layout}>
            <aside className={`${styles.column} ${styles.directory}`} aria-label="分镜目录">
              {[...groups.entries()].map(([key, group]) => (
                <div key={key}>
                  <p className={styles.scene}>第{group[0]?.episodeNo}集 · {group[0]?.sceneHeading}</p>
                  {group.map((shot) => (
                    <button className={styles.shotButton} key={shot.shotRevisionId} type="button" aria-current={shot.shotRevisionId === selected.shotRevisionId} onClick={() => selectShot(shot.shotRevisionId)}>
                      <strong>{String(shot.ordinal).padStart(2, "0")} {shot.label}</strong>
                      <span className={styles.shotMeta}>{shot.shotType} · {shot.durationLabel}</span>
                    </button>
                  ))}
                </div>
              ))}
            </aside>
            <section className={styles.column} aria-label="剧情图片">
              <div className={styles.shotHead}>
                <h2>剧情图片</h2>
                <span className={styles.status}>{IMAGE_STATUS[selected.imageStatus]}</span>
                {selected.imageAssetId ? <a className={styles.secondary} href={assetContentUrl(selected.imageAssetId)} download>下载图片</a> : <button className={styles.secondary} type="button" disabled>下载图片</button>}
              </div>
              <div className={styles.frame}>
                {selected.imageAssetId ? <img src={assetContentUrl(selected.imageAssetId)} alt={`${selected.label}的剧情图片`} /> : <p>{IMAGE_STATUS[selected.imageStatus]}。剧本和对白仍保留，这里不会用示例图代替。</p>}
              </div>
              <div className={styles.playerBar}>
                <button className={styles.secondary} type="button" onClick={() => { const index = shots.findIndex((shot) => shot.shotRevisionId === selected.shotRevisionId); const previous = shots[index - 1]; if (previous) selectShot(previous.shotRevisionId); }} disabled={shots[0]?.shotRevisionId === selected.shotRevisionId}>上一镜</button>
                <span>{shots.findIndex((shot) => shot.shotRevisionId === selected.shotRevisionId) + 1}/{shots.length}</span>
                <button className={styles.secondary} type="button" onClick={() => { const index = shots.findIndex((shot) => shot.shotRevisionId === selected.shotRevisionId); const next = shots[index + 1]; if (next) selectShot(next.shotRevisionId); }} disabled={shots.at(-1)?.shotRevisionId === selected.shotRevisionId}>下一镜</button>
              </div>
            </section>
            <section className={styles.column} aria-label="对白与提示词">
              <div className={styles.shotHead}>
                <h2>镜头 {String(selected.ordinal).padStart(2, "0")} {selected.label}</h2>
                <span className={styles.muted}>{selected.durationLabel}</span>
              </div>
              <p>{selected.sceneDescription}</p>
              <p>角色动作：{selected.action}</p>
              <p>景别与运镜：{selected.shotType} · {selected.camera}</p>
              <p className={styles.muted}>人物：{selected.characters.join("、") || "未标注"}{selected.location ? ` · 场景：${selected.location}` : ""}。服装、场景和道具沿用这一场已保存的人物与地点。</p>
              <div className={styles.shotHead}>
                <h3>角色对白</h3>
                <button className={styles.textButton} type="button" onClick={() => playScope("shot")}>本镜连播</button>
                <button className={styles.textButton} type="button" onClick={() => playScope("episode")}>本集连播</button>
                <button className={styles.textButton} type="button" disabled={selected.lines.length === 0} onClick={() => void copy(selected.lines.map((line) => `${line.speakerName}：${line.text}`).join("\n"), "对白已复制")}>复制对白</button>
              </div>
              {selected.lines.map((line) => {
                const playing = playback.lineKey === line.key && !playback.paused;
                const label = lineButtonLabel(line, playback);
                return (
                  <div className={styles.line} key={line.key} data-playing={playing ? "true" : "false"}>
                    <p><strong>{line.speakerName}</strong>{line.delivery ? `（${line.delivery}）` : ""} {line.text}</p>
                    <button className={styles.iconButton} type="button" disabled={!playable(line)} aria-pressed={playing} onClick={() => toggle(line)}>{label}</button>
                    {line.status === "unassigned" ? (
                      <button className={styles.textButton} type="button" onClick={() => { setEditorLine(line.key); setConfirmLine(null); }}>整理对白</button>
                    ) : (
                      <button className={styles.textButton} type="button" onClick={() => { setConfirmLine(line.key); setEditorLine(null); }}>重新生成这一句</button>
                    )}
                  </div>
                );
              })}
              {confirmLine === selected.lines.find((line) => line.key === confirmLine)?.key ? (
                <p role="status">重新生成会先报价并确认费用。播放已有语音不会再次合成。</p>
              ) : null}
              {confirmLine ? (
                <button className={styles.primary} type="button" onClick={() => { setEditorLine(confirmLine); setConfirmLine(null); }}>继续确认费用</button>
              ) : null}
              {editorLine ? (
                renderVoiceEditor ? renderVoiceEditor(selected, selected.lines.find((line) => line.key === editorLine) ?? selected.lines[0]!) : (
                  <SpeechPanel projectId={projectId} shotRevisionId={selected.shotRevisionId} dialogue={selected.lines.map((line) => line.text).join("\n")}
                    characters={speakers.map(([id, name]) => ({ id, name }))} onChanged={() => { stopAudio(); setReloadKey((value) => value + 1); }} />
                )
              ) : null}
              <p>环境音效：{selected.ambience ?? "这一镜没有单独的环境音。"}</p>
              <div className={styles.tabs} role="tablist" aria-label="提示词">
                <button className={styles.secondary} type="button" aria-pressed={promptTab === "scene"} onClick={() => setPromptTab("scene")}>场景提示词</button>
                <button className={styles.secondary} type="button" aria-pressed={promptTab === "video"} onClick={() => setPromptTab("video")}>视频提示词</button>
              </div>
              <div className={styles.prompt} data-hidden={promptTab === "video" ? "true" : "false"}>
                <div className={styles.promptHead}><h3>场景提示词</h3>
                  <button className={styles.secondary} type="button" disabled={!selected.scenePrompt} onClick={() => void copy(selected.scenePrompt, "场景提示词已复制")}>复制场景提示词</button>
                </div>
                <pre>{selected.scenePrompt || "提示词还没有写入"}</pre>
              </div>
              <div className={styles.prompt} data-hidden={promptTab === "scene" ? "true" : "false"}>
                <div className={styles.promptHead}><h3>视频提示词</h3><span className={styles.status}>供外部视频工具使用</span>
                  <button className={styles.secondary} type="button" disabled={!selected.videoPrompt} onClick={() => void copy(selected.videoPrompt, "视频提示词已复制")}>复制视频提示词</button>
                </div>
                <pre>{selected.videoPrompt || "提示词还没有写入"}</pre>
                <p className={styles.muted}>这一页不会发起视频生成，也不会因此扣费。</p>
              </div>
            </section>
          </div>
        ) : null}
        {scriptOpen && board ? (
          <div className={styles.dialog} role="presentation" onClick={() => setScriptOpen(false)}>
            <div className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby="board-script-title" onClick={(event) => event.stopPropagation()}>
              <h2 id="board-script-title">完整剧本</h2>
              <pre className={styles.script}>{scriptExport(board.title, shots)}</pre>
              <button className={styles.primary} type="button" onClick={() => setScriptOpen(false)}>关闭</button>
            </div>
          </div>
        ) : null}
        {settingsOpen && selected ? (
          <div className={styles.dialog} role="presentation" onClick={() => setSettingsOpen(false)}>
            <div className={`${styles.sheet} ${styles.column}`} role="dialog" aria-modal="true" aria-labelledby="board-voice-title" onClick={(event) => event.stopPropagation()}>
              <h2 id="board-voice-title">角色配音</h2>
              <p>第{selected.episodeNo}集。这里的修改只保存这一集。</p>
              {!board?.voiceAvailable || board.voices.length === 0 ? <p role="status">配音服务未接通，对白已保留。</p> : (
                <>
                  <div className={styles.voices} role="group" aria-label="本集角色">
                    {speakers.map(([id, name]) => <button className={styles.secondary} key={id} type="button" aria-pressed={id === speakerId} onClick={() => setSpeakerId(id)}>{name}</button>)}
                  </div>
                  <div className={styles.voices} role="group" aria-label="音色">
                    {board.voices.map((voice) => <button className={styles.secondary} key={voice.catalogVoiceId} type="button" aria-pressed={voice.catalogVoiceId === catalogVoiceId} onClick={() => setCatalogVoiceId(voice.catalogVoiceId)}>{voice.name}</button>)}
                  </div>
                  <label htmlFor="board-speed">语速 {clampSpeed(speed, speedMin, speedMax).toFixed(1)}x</label>
                  <input id="board-speed" type="range" min={speedMin} max={speedMax} step={0.1} value={clampSpeed(speed, speedMin, speedMax)} onChange={(event) => setSpeed(Number(event.target.value))} />
                  <div className={styles.settingsActions}>
                    <button className={styles.secondary} type="button" onClick={previewVoice}>试听</button>
                    <button className={styles.secondary} type="button" onClick={restoreVoices}>恢复默认</button>
                    <button className={styles.primary} type="button" onClick={applyVoices}>应用到本集</button>
                  </div>
                </>
              )}
              <button className={styles.secondary} type="button" onClick={() => setSettingsOpen(false)}>关闭</button>
            </div>
          </div>
        ) : null}
      </main>
    </CreatorShell>
  );
}
