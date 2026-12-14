"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CreatorShell } from "./creator-shell";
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
  const [scriptOpen, setScriptOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  useModalKeyboard(settingsOpen, settingsPanel, () => setSettingsOpen(false));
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
  const sample = matching.find((line) => line.speakerId === speakerId) ?? matching[0];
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
    stopAudio();
    setSettingsOpen(false);
    setConfirmLine(null);
    setEditorLine(lineKey);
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
            <button ref={settingsTrigger} className={styles.secondary} type="button" disabled={!selected}
              onClick={() => { stopAudio(); setSettingsNotice(null); setSettingsOpen(true); }}>配音设置</button>
            <button className={styles.secondary} type="button" onClick={() => setScriptOpen(true)} disabled={shots.length === 0}>完整剧本</button>
            <button className={styles.secondary} type="button" onClick={exportScript} disabled={shots.length === 0}>导出剧本</button>
          </div>
        </header>
        {error ? <p role="alert">{error}</p> : null}
        {!board && !error ? <p role="status">正在读取分镜和对白</p> : null}
        {board && !selected ? (
          <section className={styles.empty} role="status">
            <h2>还没有分镜</h2>
            <p>下一步：故事还是草稿时，先人工审核故事；审核通过后写入分集；分集写好后再生成分镜。已完成的剧本还在。</p>
            <a className={styles.primary} href={`/projects/${projectId}/auto`}>查看创作进度</a>
          </section>
        ) : null}
        {selected && board?.voiceNote ? <p className={styles.voiceNote} role="status">{board.voiceNote}</p> : null}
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
                    <button className={styles.iconButton} type="button" disabled={line.status === "generating" || (line.status !== "failed" && !playable(line))} aria-pressed={playing}
                      onClick={() => { if (line.status === "failed") { setConfirmLine(line.key); setEditorLine(null); return; } toggle(line); }}>{label}</button>
                    {line.status === "unassigned" ? (
                      <button className={styles.textButton} type="button" onClick={() => openEditor(line.key)}>整理对白</button>
                    ) : line.status === "generating" ? (
                      <span role="status">生成中。不会再次发起配音。</span>
                    ) : (
                      <button className={styles.textButton} type="button" disabled={!board?.voiceAvailable}
                        onClick={() => { setConfirmLine(line.key); setEditorLine(null); }}>{line.status === "failed" ? "重试生成" : line.status === "missing" ? "生成这一句" : "重新生成这一句"}</button>
                    )}
                  </div>
                );
              })}
              {confirmLine === selected.lines.find((line) => line.key === confirmLine)?.key ? (
                <p role="status">请在配音编辑中查看本句报价，确认费用后才会生成。</p>
              ) : null}
              {confirmLine && board?.voiceAvailable ? (
                <button className={styles.primary} type="button" onClick={() => openEditor(confirmLine)}>继续确认费用</button>
              ) : null}
              {editorLine ? (
                <div ref={editor} tabIndex={-1} className={styles.editor}>
                  <p className={styles.voiceNote}>正式配音按作品绑定角色声音，换声可能影响其他集。生成前须确认费用。</p>
                  {renderVoiceEditor ? renderVoiceEditor(selected, selected.lines.find((line) => line.key === editorLine) ?? selected.lines[0]!) : (
                    <SpeechPanel projectId={projectId} shotRevisionId={selected.shotRevisionId} dialogue={selected.lines.map((line) => line.text).join("\n")}
                      characters={selected.characterOptions ?? speakers.filter(([id]) => id !== "narrator").map(([id, name]) => ({ id, name }))}
                      onChanged={() => { stopAudio(); setReloadKey((value) => value + 1); }} />
                  )}
                </div>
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
                <pre>{selected.videoPrompt || "这一镜还没有单独的视频提示词，待生成。"}</pre>
                {promptNotice?.shotRevisionId === selected.shotRevisionId ? <p role="status">{promptNotice.text}</p> : null}
                {readError?.shotRevisionId === selected.shotRevisionId ? (
                  <p role="alert">{readError.text} <button className={styles.textButton} type="button" onClick={() => void rereadBoard()}>重新读取</button></p>
                ) : null}
                {selected.videoPrompt ? null : (
                  <button className={styles.secondary} type="button" disabled={fillingIds.has(selected.shotRevisionId)} onClick={() => void fillVideoPrompt()}>
                    {fillingIds.has(selected.shotRevisionId) ? "正在补齐…" : "补齐视频提示词"}
                  </button>
                )}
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
