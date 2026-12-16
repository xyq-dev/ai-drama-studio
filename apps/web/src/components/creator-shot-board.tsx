"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DubbingDirector } from "./dubbing-director";
import { CreatorShell } from "./creator-shell";
import { BoardLibrary } from "./board-library";
import { BoardFrames, BoardHeader, BoardIcon, type BoardView } from "./board-navigation";
import { BoardScriptActions } from "./board-script-actions";
import { RecordingProgress } from "./board-recording";
import { SpeechPanel } from "./speech-panel";
import { loadCreatorBoard } from "../lib/creator-board-load";
import { ApiError, StudioClient } from "../lib/studio-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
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
  startScope,
  type BoardLine,
  type BoardShot,
  type CreatorBoard,
  type Playback,
} from "../lib/creator-board";
import styles from "./creator-shot-board.module.css";

const NO_VOICES: EpisodeVoiceChoice[] = [];

/** A sample is an existing selected take, never a request to synthesize a new one. */
function VoiceSample({ sample, speed }: { sample: BoardLine | undefined; speed: number }) {
  const player = useRef<HTMLAudioElement>(null);
  const [state, setState] = useState<"idle" | "playing" | "failed">("idle");
  useEffect(() => {
    const audio = player.current;
    return () => audio?.pause();
  }, []);
  useEffect(() => {
    if (player.current) player.current.playbackRate = speed;
  }, [speed]);

  function preview() {
    const audio = player.current;
    if (!audio || !sample?.assetId) return;
    if (state === "playing") {
      audio.pause();
      setState("idle");
      return;
    }
    audio.src = assetContentUrl(sample.assetId);
    audio.playbackRate = speed;
    void audio.play().then(() => setState("playing")).catch(() => setState("failed"));
  }

  return <div className={styles.sample}>
    <audio ref={player} aria-label="音色试听播放器" onEnded={() => setState("idle")} />
    <div role="status">
      {sample ? <><strong>{sample.speakerName} · 本集已选录音</strong><p className={styles.muted}>{sample.text}</p></>
        : <p>本集没有这个音色的可用录音。只能试听已有录音。</p>}
      {state === "failed" ? <p>录音暂时无法播放，请重试。</p> : null}
    </div>
    <button className={styles.secondary} type="button" disabled={!sample?.assetId} onClick={preview}>{state === "playing" ? "停止试听" : "试听"}</button>
  </div>;
}

function lineButtonLabel(line: BoardLine, playback: Playback): string {
  if (line.status === "unassigned") return "待分配";
  if (line.status === "stale") return "语音已失效";
  if (line.status === "generating") return "生成中";
  if (line.status === "failed") return "生成失败，重试";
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
  const [fillingIds, setFillingIds] = useState<ReadonlySet<string>>(new Set());
  const [promptNotice, setPromptNotice] = useState<{ shotRevisionId: string; text: string } | null>(null);
  const [readError, setReadError] = useState<{ shotRevisionId: string; text: string } | null>(null);
  const fillKeys = useRef(new Map<string, string>());
  const fillingLock = useRef(new Set<string>());
  const confirmedPrompts = useRef(new Map<string, string>());
  const refreshSeq = useRef(0);
  const [view, setView] = useState<BoardView>("shots");
  const [progress, setProgress] = useState(0);
  const playRequest = useRef(0);
  const inspector = useRef<HTMLElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  useModalKeyboard(settingsOpen, settingsPanel, () => setSettingsOpen(false));
  const [promptTab, setPromptTab] = useState<"dialogue" | "scene" | "video">("dialogue");
  const [editorLine, setEditorLine] = useState<{ revision: string; key: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmLine, setConfirmLine] = useState<string | null>(null);
  const [speakerId, setSpeakerId] = useState("");
  const [catalogVoiceId, setCatalogVoiceId] = useState("");
  const [speed, setSpeed] = useState(1);
  const [voices, setVoices] = useState<Record<string, EpisodeVoiceChoice[]>>({});
  const audioRef = useRef<HTMLAudioElement>(null);
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  useEffect(() => {
    if (initial) return;
    const params = new URLSearchParams(window.location.search);
    const page = params.get("view");
    if (page === "script" || page === "cast" || page === "dubbing") setView(page);
    setSelectedId(params.get("shot") ?? "");
  }, [initial]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => { setVoices(readEpisodeVoices(window.sessionStorage, projectId)); }, [projectId]);

  useEffect(() => {
    if (initial) return;
    let alive = true;
    const read = load ?? loadCreatorBoard;
    read(projectId).then((value) => {
      if (!alive) return;
      setError(null);
      setBoard(mergeConfirmed(value));
      setSelectedId((current) => current || value.shots[0]?.shotRevisionId || "");
    }).catch(() => {
      if (alive) setError("分镜暂时没有载入。已保存的剧本不会因此被删除。");
    });
    return () => { alive = false; };
  }, [initial, load, projectId, reloadKey]);

  const shots = board?.shots ?? [];
  const selected = shots.find((shot) => shot.shotRevisionId === selectedId) ?? shots[0] ?? null;

  useEffect(() => {
    if (!board || initial) return;
    const url = new URL(window.location.href);
    if (selected) url.searchParams.set("shot", selected.shotRevisionId);
    else url.searchParams.delete("shot");
    if (view === "shots") url.searchParams.delete("view");
    else url.searchParams.set("view", view);
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }, [board, selected, view, initial]);

  useEffect(() => {
    if (inspector.current) inspector.current.scrollTop = 0;
  }, [selected?.shotRevisionId]);

  function rememberPrompt(shotRevisionId: string, prompt: string) {
    confirmedPrompts.current.set(shotRevisionId, prompt);
    setBoard((current) => current && ({
      ...current,
      shots: current.shots.map((item) => item.shotRevisionId === shotRevisionId ? { ...item, videoPrompt: prompt } : item),
    }));
  }

  function mergeConfirmed(value: CreatorBoard): CreatorBoard {
    return {
      ...value,
      shots: value.shots.map((item) => {
        const saved = confirmedPrompts.current.get(item.shotRevisionId);
        if (saved && !item.videoPrompt.trim()) return { ...item, videoPrompt: saved };
        if (item.videoPrompt.trim()) confirmedPrompts.current.delete(item.shotRevisionId);
        return item;
      }),
    };
  }

  async function readBoard(revisionId: string) {
    const seq = ++refreshSeq.current;
    const read = load ?? loadCreatorBoard;
    try {
      const value = await read(projectId);
      if (seq !== refreshSeq.current) return;
      setBoard(mergeConfirmed(value));
      setError(null);
      setReadError(null);
    } catch {
      if (seq !== refreshSeq.current) return;
      setReadError({ shotRevisionId: revisionId, text: "已保存。重新读取失败，可以重新读取，不会再次写入。" });
    }
  }

  async function rereadBoard() {
    await readBoard(selected?.shotRevisionId ?? "");
  }

  async function fillVideoPrompt() {
    const shot = selected;
    if (!shot?.shotId || fillingLock.current.has(shot.shotRevisionId)) return;
    fillingLock.current.add(shot.shotRevisionId);
    setFillingIds((current) => new Set(current).add(shot.shotRevisionId));
    const idempotencyKey = fillKeys.current.get(shot.shotRevisionId) ?? crypto.randomUUID();
    fillKeys.current.set(shot.shotRevisionId, idempotencyKey);
    try {
      const saved = await new StudioClient().write<{ prompt?: string }>({
        path: `/projects/${projectId}/shots/${shot.shotId}/video-prompt`,
        idempotencyKey,
        body: { shotRevisionId: shot.shotRevisionId },
      });
      const prompt = typeof saved.body?.prompt === "string" ? saved.body.prompt.trim() : "";
      if (!prompt) {
        setPromptNotice({ shotRevisionId: shot.shotRevisionId, text: "这一镜还补不出单独的视频提示词。请先写好运镜、动作或对白。" });
        return;
      }
      fillKeys.current.delete(shot.shotRevisionId);
      rememberPrompt(shot.shotRevisionId, prompt);
      setPromptNotice({ shotRevisionId: shot.shotRevisionId, text: "视频提示词已补齐" });
      setError(null);
      await readBoard(shot.shotRevisionId);
    } catch (caught) {
      const detail = caught instanceof ApiError && caught.status >= 400 && caught.status < 500 ? caught.detail : "";
      const safe = detail.length > 0 && detail.length <= 160 && !/sk-|api[_-]?key|bearer|authorization/i.test(detail);
      setPromptNotice({
        shotRevisionId: shot.shotRevisionId,
        text: safe ? detail : "补齐没有完成。可以重试，不会重复写入。",
      });
    } finally {
      fillingLock.current.delete(shot.shotRevisionId);
      setFillingIds((current) => {
        const next = new Set(current);
        next.delete(shot.shotRevisionId);
        return next;
      });
    }
  }
  const lines = useMemo(() => shots.flatMap((shot) => shot.lines), [shots]);
  const episodeVoices = selected ? voices[selected.episodeId] ?? NO_VOICES : NO_VOICES;
  const episodeLines = useMemo(() => lines.filter((line) => line.episodeId === selected?.episodeId), [lines, selected?.episodeId]);
  const speakers = useMemo(() => {
    const map = new Map<string, string>();
    for (const line of episodeLines) {
      if (line.speakerId && !map.has(line.speakerId)) map.set(line.speakerId, line.speakerName);
    }
    return [...map.entries()];
  }, [episodeLines]);
  const activeVoice = board?.voices.find((voice) => voice.catalogVoiceId === catalogVoiceId);
  const matching = episodeLines.filter((line) => activeVoice && line.catalogVoiceId === activeVoice.catalogVoiceId && playable(line));
  const sample = matching.find((line) => line.speakerId === speakerId);
  const speedMin = activeVoice?.speedMin ?? 0.8;
  const speedMax = activeVoice?.speedMax ?? 1.2;
  const previewSpeed = clampSpeed(speed, speedMin, speedMax);
  const assignedVoice = episodeLines.find((line) => line.speakerId === speakerId && line.catalogVoiceId)?.catalogVoiceId;
  const editTarget = selected?.lines.find((line) => line.speakerId === speakerId) ?? selected?.lines[0];

  useEffect(() => {
    if (!settingsOpen) return;
    const trigger = settingsTrigger.current;
    settingsPanel.current?.focus();
    return () => trigger?.focus();
  }, [settingsOpen]);

  useEffect(() => {
    if (editorLine && !settingsOpen) editor.current?.focus();
  }, [editorLine, settingsOpen]);

  useEffect(() => {
    if (speakerId && speakers.some(([id]) => id === speakerId)) return;
    setSpeakerId(speakers[0]?.[0] ?? "");
  }, [speakers, speakerId]);

  useEffect(() => {
    const choice = episodeVoices.find((item) => item.speakerId === speakerId);
    const saved = board?.voices.find((voice) => voice.catalogVoiceId === choice?.catalogVoiceId);
    setCatalogVoiceId(saved?.catalogVoiceId ?? assignedVoice ?? board?.voices[0]?.catalogVoiceId ?? "");
    setSpeed(choice?.speed ?? 1);
  }, [selected?.episodeId, speakerId, episodeVoices, board?.voices, assignedVoice, settingsOpen]);

  function stopAudio() {
    playRequest.current++;
    editor.current?.querySelector("audio")?.pause();
    const audio = audioRef.current;
    audio?.pause();
    if (audio?.src) audio.currentTime = 0;
    setProgress(0);
    setPlayback(idlePlayback);
  }

  function playAsset(line: BoardLine, next: Playback) {
    const audio = audioRef.current;
    if (!audio || !line.assetId || !playable(line)) return;
    editor.current?.querySelector("audio")?.pause();
    const request = ++playRequest.current;
    if (audio.src && playbackRef.current.lineKey !== line.key) {
      audio.pause();
      audio.currentTime = 0;
      setProgress(0);
    }
    const url = assetContentUrl(line.assetId);
    if (audio.getAttribute("src") !== url) audio.src = url;
    audio.playbackRate = 1;
    void audio.play().then(() => {
      if (request === playRequest.current) setPlayback(next);
    }).catch(() => {
      if (request !== playRequest.current) return;
      audio.pause();
      setPlayback(idlePlayback);
      setNotice("这一句暂时无法播放");
    });
  }

  function toggle(line: BoardLine) {
    if (!playable(line)) return;
    const next = pressLine(playbackRef.current, line.key);
    if (next.paused) {
      playRequest.current++;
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
    setConfirmLine(null);
    setEditorLine(null);
    setPromptTab("dialogue");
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
    setView("shots");
    setNotice(null);
    if (selected?.shotRevisionId === shotRevisionId && view === "shots") return;
    setSelectedId(shotRevisionId);
    stopAudio();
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

  function applyVoices() {
    if (!selected || !speakerId || !activeVoice) return;
    const others = episodeVoices.filter((item) => item.speakerId !== speakerId);
    try {
      setVoices(saveEpisodeVoices(window.sessionStorage, projectId, selected.episodeId, [
        ...others, { speakerId, catalogVoiceId, speed: previewSpeed },
      ]));
      setSettingsNotice("已记住该角色的本集试听偏好。");
    } catch {
      setSettingsNotice("浏览器无法保存试听偏好，本次选择仍可用。");
    }
  }

  function restoreVoices() {
    if (!selected) return;
    try {
      setVoices(clearEpisodeVoices(window.sessionStorage, projectId, selected.episodeId));
      setSettingsNotice("已恢复本集所有角色的默认试听偏好。");
    } catch {
      setSettingsNotice("浏览器无法清除试听偏好。");
    }
  }

  function openEditor(lineKey: string) {
    if (!selected) return;
    stopAudio();
    setSettingsOpen(false);
    setConfirmLine(null);
    setPromptTab("dialogue");
    setEditorLine({ revision: selected.shotRevisionId, key: lineKey });
  }

  // Saving a dialogue plan replaces provisional line IDs. Keep its editor on the same shot revision only.
  const activeLine = selected && editorLine?.revision === selected.shotRevisionId
    ? selected.lines.find(line => line.key === editorLine.key) ?? selected.lines[0] : undefined;
  const firstRecording = selected?.lines.find(playable);
  const editorQuery = selected && selected.sceneId ? new URLSearchParams({
    focus: "shot", episode: String(selected.episodeNo), scene: selected.sceneId, shot: selected.shotId,
  }) : null;

  function changeView(next: BoardView) {
    if (next === view) return;
    stopAudio();
    setNotice(null);
    setView(next);
  }

  function openSettings() {
    stopAudio();
    setSpeakerId(selected?.lines.find(line => line.speakerId)?.speakerId || speakers[0]?.[0] || "");
    setSettingsNotice(null);
    setSettingsOpen(true);
  }

  if (view === "dubbing") {
    return <DubbingDirector key={projectId + ":" + selected?.episodeId} projectId={projectId}
      board={board} selected={selected} error={error} onView={changeView} onShot={setSelectedId}
      onRetry={() => { setError(null); setReloadKey(n => n + 1); }} />;
  }

  return (
    <CreatorShell navigationMode="top" workbenchHeader={
      <BoardHeader projectId={projectId} title={board?.title ?? "创作工作台"} view={view} onView={changeView}
        actions={<BoardScriptActions projectId={projectId} board={board} onOpen={stopAudio} />} />
    }>
      <main className={styles.page} data-testid="creator-shot-board" aria-label="创作工作台">
        <audio ref={audioRef} aria-label="对白播放器" onEnded={ended} onTimeUpdate={(event) => {
          const player = event.currentTarget;
          setProgress(player.duration > 0 ? Math.min(1, player.currentTime / player.duration) : 0);
        }} />
        {notice && <p className={styles.toast} role="status">{notice}</p>}
        {view !== "shots" && <BoardLibrary projectId={projectId} view={view} board={board} selected={selected}
          onShot={selectShot} onVoice={(revision, id) => {
            const line = shots.find(shot => shot.shotRevisionId === revision)?.lines.find(item => item.speakerId === id && playable(item));
            selectShot(revision);
            setPromptTab("dialogue");
            if (line) playAsset(line, pressLine(idlePlayback, line.key));
            else setNotice("本句暂无可用录音");
          }} />}
        {view === "shots" && error && !board && <div className={styles.empty} role="alert">
          <p>{error}</p><button type="button" className={styles.secondary} onClick={() => { setError(null); setReloadKey(k => k + 1); }}>重新读取</button>
        </div>}
        {view === "shots" && !board && !error && <p role="status">正在读取分镜和对白</p>}
        {view === "shots" && board && !selected && (
          <section className={styles.empty} role="status">
            <h2>还没有分镜</h2>
            <p>先审核故事并写入分集，再生成分镜。已完成的剧本可以在这里查看。</p>
            <button className={styles.primary} type="button" onClick={() => changeView("script")}>查看剧本</button>
            <a className={styles.secondary} href={`/projects/${projectId}/auto`}>查看创作进度</a>
            <button type="button" className={styles.secondary} disabled>配音设置</button>
          </section>
        )}
        {selected && board && <div className={styles.layout} hidden={view !== "shots"}>
          <BoardFrames shots={shots} selected={selected} onSelect={selectShot} />
          <section ref={inspector} className={`${styles.column} ${styles.inspector}`} aria-label="对白与提示词">
            <div className={styles.shotHead}>
              <h1>{selected.label}</h1>
              {editorQuery && <a aria-label="编辑本镜" title="编辑本镜" href={`/projects/${projectId}?${editorQuery.toString()}`}>
                <BoardIcon name="edit" /></a>}
            </div>
            <div className={styles.tags}><span>{selected.shotType}</span><span>{selected.camera}</span><span>{selected.durationLabel}</span></div>
            <p className={styles.action}>{selected.action}</p>
            <div className={styles.tabs} role="group" aria-label="镜头详情">
              {([["dialogue", "对白配音"], ["scene", "场景提示词"], ["video", "视频提示词"]] as const).map(([key, label]) =>
                <button key={key} type="button" aria-pressed={promptTab === key} onClick={() => setPromptTab(key)}>{label}</button>)}
            </div>
            <section className={styles.section} data-hidden={promptTab !== "dialogue"}>
              <div className={styles.sectionHead}>
                <h2><BoardIcon name="mic" size={24} />对白与配音</h2>
                <details className={styles.tools} onKeyDown={(event) => {
                  if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); }
                }} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}>
                  <summary aria-label="更多对白操作">•••</summary>
                  <div onClick={(event) => event.currentTarget.closest("details")?.removeAttribute("open")}>
                    <button type="button" onClick={() => playScope("shot")}>本镜连播</button>
                    <button type="button" onClick={() => playScope("episode")}>本集连播</button>
                    <button type="button" disabled={!selected.lines.length} onClick={() => void copy(selected.lines.map(line => `${line.speakerName}：${line.text}`).join("\n"), "对白已复制")}>复制对白</button>
                    <p>{selected.sceneDescription}</p>
                    <p>人物 {selected.characters.join("、") || "未标注"}</p>
                  </div>
                </details>
                <button ref={settingsTrigger} type="button" onClick={() => openSettings()}><BoardIcon name="sliders" size={18} />配音设置</button>
              </div>
              {board.voiceNote && <p className={styles.voiceNote} role="status">{board.voiceNote}</p>}
              {error && <p role="alert">{error} <button type="button" className={styles.secondary} onClick={() => setReloadKey(k => k + 1)}>重试</button></p>}
              {!selected.lines.length && <p className={styles.muted}>本镜没有对白</p>}
              {selected.lines.map((line) => {
                const playing = playback.lineKey === line.key && !playback.paused;
                const label = lineButtonLabel(line, playback);
                const voice = board.voices.find(item => item.catalogVoiceId === line.catalogVoiceId)?.name;
                const avatar = selected.characterOptions?.find(item => item.id === line.speakerId)?.assetId;
                const retry = line.status === "failed" ? "重试生成" : line.status === "missing" ? "生成这一句" : "重新生成这一句";
                const confirm = () => { stopAudio(); setConfirmLine(line.key); setEditorLine(null); };
                return <article key={line.key} className={styles.line} data-playing={playing}>
                  <div className={styles.speaker}>
                    <span aria-hidden="true">{avatar ? <img src={assetContentUrl(avatar, "mock-object-store")} alt="" /> : line.speakerName.slice(0, 1)}</span>
                    <div><h3>{line.speakerName}</h3><p>{[voice, line.delivery].filter(Boolean).join(" · ")}</p></div>
                  </div>
                  <p className={styles.quote}>{line.text}</p>
                  <div className={styles.controls}>
                    {playable(line) && line.assetId ? <>
                      <button className={styles.play} type="button" aria-label={label} aria-pressed={playing} onClick={() => toggle(line)}>
                        <BoardIcon name={playing ? "pause" : "play"} size={22} />
                      </button>
                      <RecordingProgress key={line.assetId} assetId={line.assetId} preview={view === "shots" && (line === firstRecording || playing)}
                        progress={playback.lineKey === line.key ? progress : 0} />
                      <span className={styles.muted}>{line.durationMs ? formatSpeechSeconds(line.durationMs) : "时长未知"}</span>
                    </> : <button className={styles.unavailable} type="button" disabled>{line.status === "failed" ? "生成失败" : label}</button>}
                    {line.status === "unassigned" ?
                      <button className={styles.secondary} type="button" onClick={() => openEditor(line.key)}>整理对白</button>
                      : line.status === "generating" ? <span role="status">生成中。不会再次发起配音。</span> :
                        <button className={styles.secondary} type="button" aria-label={retry} disabled={!board.voiceAvailable} onClick={confirm}>
                          {retry === "重新生成这一句" ? "重新配音" : retry}
                        </button>}
                  </div>
                  {confirmLine === line.key && board.voiceAvailable && <div className={styles.confirm}>
                    <p role="status">请在配音编辑中查看本句报价，确认费用后才会生成。</p>
                    <button className={styles.primary} type="button" onClick={() => openEditor(line.key)}>继续确认费用</button>
                    <button className={styles.textButton} type="button" onClick={() => setConfirmLine(null)}>取消</button>
                  </div>}
                </article>;
              })}
              {activeLine && (
                <div ref={editor} tabIndex={-1} className={styles.editor} key={selected.shotRevisionId}>
                  <p className={styles.voiceNote}>正式配音按作品绑定角色声音，换声可能影响其他集。生成前须确认费用。</p>
                  <button type="button" className={styles.textButton} onClick={() => setEditorLine(null)}>收起配音编辑</button>
                  {renderVoiceEditor ? renderVoiceEditor(selected, activeLine) : (
                    <SpeechPanel projectId={projectId} shotRevisionId={selected.shotRevisionId} dialogue={selected.lines.map((line) => line.text).join("\n")}
                      characters={selected.characterOptions ?? speakers.filter(([id]) => id !== "narrator").map(([id, name]) => ({ id, name }))}
                      onChanged={() => { stopAudio(); setReloadKey((value) => value + 1); }} />
                  )}
                </div>
              )}
              <p className={styles.ambience}><strong>环境音效</strong>{selected.ambience || "本镜未设置"}</p>
            </section>
            <section className={styles.section} data-hidden={promptTab !== "scene"}>
              <div className={styles.sectionHead}>
                <h2><BoardIcon name="image" size={24} />场景提示词</h2>
                <button type="button" aria-label="复制场景提示词" disabled={!selected.scenePrompt} onClick={() => void copy(selected.scenePrompt, "场景提示词已复制")}><BoardIcon name="copy" size={18} />复制</button>
              </div>
              <pre>{selected.scenePrompt || "提示词还没有写入"}</pre>
            </section>
            <section className={styles.section} data-hidden={promptTab !== "video"}>
              <div className={styles.sectionHead}>
                <h2><BoardIcon name="video" size={24} />视频提示词</h2>
                <button type="button" aria-label="复制视频提示词" disabled={!selected.videoPrompt} onClick={() => void copy(selected.videoPrompt, "视频提示词已复制")}><BoardIcon name="copy" size={18} />复制</button>
              </div>
              <pre>{selected.videoPrompt || "这一镜还没有单独的视频提示词，待生成。"}</pre>
              {promptNotice?.shotRevisionId === selected.shotRevisionId && <p role="status">{promptNotice.text}</p>}
              {readError?.shotRevisionId === selected.shotRevisionId && (
                <p role="alert">{readError.text} <button className={styles.textButton} type="button" onClick={() => void rereadBoard()}>重新读取</button></p>
              )}
              {!selected.videoPrompt && <>
                <button className={styles.secondary} type="button" disabled={fillingIds.has(selected.shotRevisionId)} onClick={() => void fillVideoPrompt()}>
                  {fillingIds.has(selected.shotRevisionId) ? "正在补齐…" : "补齐视频提示词"}
                </button>
                <p className={styles.muted}>供外部视频工具使用。补齐只生成文字，不会发起视频生成或扣费。</p>
              </>}
            </section>
          </section>
        </div>}

        {settingsOpen && selected && board ? (
          <div className={styles.dialog} role="presentation" onClick={() => setSettingsOpen(false)}>
            <div ref={settingsPanel} tabIndex={-1} className={`${styles.sheet} ${styles.voiceSheet}`} role="dialog" aria-modal="true" aria-labelledby="board-voice-title" onClick={(event) => event.stopPropagation()}>
              <div className={styles.sheetHead}>
                <h2 id="board-voice-title">角色配音</h2>
                <button className={styles.textButton} type="button" onClick={() => setSettingsOpen(false)}>关闭</button>
              </div>
              {!board.voiceAvailable || !board.voices.length ? <p role="status">{board.voiceNote ?? "暂无可用音色，请联系管理员。"}</p>
                : !speakers.length ? <p role="status">{episodeLines.length ? "本集还没有分配说话人。请先在有对白的镜头中整理对白。" : "本集还没有对白。"}</p> : (
                <>
                  <p className={styles.muted}>第 {selected.episodeNo} 集 · 试听偏好只保留在当前标签页，不更改正式配音。</p>
                  <div className={styles.voices} role="group" aria-label="本集角色">
                    {speakers.map(([id, name]) => <button className={styles.secondary} key={id} type="button" aria-pressed={id === speakerId} onClick={() => { setSpeakerId(id); setSettingsNotice(null); }}>{name}</button>)}
                  </div>
                  <h3>音色</h3>
                  <div className={styles.voices} role="group" aria-label="音色">
                    {board.voices.map((voice) => <button className={styles.secondary} key={voice.catalogVoiceId} type="button" aria-pressed={voice.catalogVoiceId === catalogVoiceId} onClick={() => { setCatalogVoiceId(voice.catalogVoiceId); setSettingsNotice(null); }}>{voice.name}</button>)}
                  </div>
                  {speedMin < speedMax ? <div className={styles.speed}>
                    <label htmlFor="board-speed">试听倍速 {previewSpeed.toFixed(1)}×</label>
                    <input id="board-speed" type="range" min={speedMin} max={speedMax} step={0.1} value={previewSpeed} onChange={(event) => { setSpeed(Number(event.target.value)); setSettingsNotice(null); }} />
                  </div> : null}
                  <VoiceSample key={JSON.stringify([speakerId, catalogVoiceId, sample?.assetId])} sample={sample} speed={previewSpeed} />
                  <div className={styles.settingsActions}>
                    <button className={styles.secondary} type="button" onClick={restoreVoices}>恢复本集默认</button>
                    <button className={styles.primary} type="button" disabled={!speakerId || !activeVoice} onClick={applyVoices}>记住试听偏好</button>
                  </div>
                  {settingsNotice ? <p role="status">{settingsNotice}</p> : null}
                </>
              )}
              {editTarget && board.voiceAvailable ? <div className={styles.editAction}>
                <p className={styles.muted}>正式配音按作品绑定声音，生成前须确认费用。</p>
                <button className={styles.secondary} type="button" onClick={() => openEditor(editTarget.key)}>{editTarget.status === "unassigned" ? "整理本镜对白" : "编辑本镜配音"}</button>
              </div> : null}
            </div>
          </div>
        ) : null}
      </main>
    </CreatorShell>
  );
}
