"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DubbingAgentResult } from "@ai-drama/contracts";
import { castList, loadLibrary, loadProfile } from "../lib/board-library";
import { assetContentUrl, type BoardShot } from "../lib/creator-board";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { ApiError } from "../lib/studio-client";
import { recommendVoices, type RecommendationInput } from "../lib/voice-recommendation";
import { BoardIcon } from "./board-navigation";
import styles from "./voice-recommendation.module.css";

export type VoiceSuggestion = DubbingAgentResult["recommendations"][number];
export type VoiceAnalysis = { source: "text-model" | "local-match"; result: DubbingAgentResult };

interface Props extends RecommendationInput {
  projectId: string;
  shots: BoardShot[];
  inline?: boolean;
  priced?: boolean;
  analysis?: VoiceAnalysis;
  lockedVoiceId?: string;
  performanceEnabled?: boolean;
  onChoose: (catalogVoiceId: string, suggestion?: VoiceSuggestion) => void;
  onClose: () => void;
  onPreview?: (catalogVoiceId: string, signal: AbortSignal) => Promise<Blob | null>;
}

export async function readRole(projectId: string, speakerId: string, shots: BoardShot[], signal: AbortSignal) {
  const data = await loadLibrary(projectId, true, signal);
  const person = castList(data, shots).find(item => item.id === speakerId);
  if (!person) return "";
  const fields = person.revisionId ? await loadProfile(projectId, speakerId, person.revisionId, signal) : person.fields;
  // Keep family references in backstory and appearance from overriding explicit vocal direction.
  return [fields.说话方式, fields.性格, fields.身份, fields.人物设定, fields.人物简介].filter(Boolean).join(" ");
}

export function VoiceRecommendation(props: Props) {
  const { line, projectId } = props;
  const key = JSON.stringify([projectId, line.episodeId, line.key, line.speakerId, props.lockedVoiceId, props.analysis?.result.recommendations]);
  return <VoiceDialog key={key} {...props} />;
}

async function wavePeaks(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length < 46) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = Math.floor((bytes.length - 44) / 2);
  const bars = 28;
  const step = Math.max(1, Math.floor(samples / bars));
  const peaks: number[] = [];
  for (let i = 0; i < bars; i++) {
    let peak = 0;
    for (let j = 0; j < step; j++) {
      const index = 44 + (i * step + j) * 2;
      if (index + 1 >= bytes.length) break;
      peak = Math.max(peak, Math.abs(view.getInt16(index, true)) / 32768);
    }
    peaks.push(peak);
  }
  const top = Math.max(...peaks, 0.01);
  return peaks.map(value => Math.min(1, value / top));
}

function VoiceDialog(props: Props) {
  const { line, lines, voices, profile, instruction, speed, currentVoiceId, projectId, shots, inline, priced = true, onChoose, onClose, onPreview } = props;
  const { analysis, lockedVoiceId, performanceEnabled = true } = props;
  const heading = useId();
  const panel = useRef<HTMLDivElement>(null);
  const preview = useRef<AbortController | null>(null);
  const [playing, setPlaying] = useState<string>();
  const [failed, setFailed] = useState<{ id: string; message: string }>();
  const [peaks, setPeaks] = useState<Record<string, number[]>>({});
  const [selection, setSelection] = useState<string>();
  const [rotate, setRotate] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<string>();
  const [profileFailed, setProfileFailed] = useState(false);
  const needsProfile = !analysis && profile === undefined && Boolean(line.speakerId && line.speakerId !== "narrator" && voices.length);
  const loading = needsProfile && detail === undefined;

  const trigger = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!trigger.current) trigger.current = document.activeElement;
    panel.current?.focus({ preventScroll: true });
  }, []);
  useModalKeyboard(!inline, panel, onClose);
  useEffect(() => {
    if (!inline) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [inline, onClose]);
  useEffect(() => () => {
    preview.current?.abort();
    const opener = trigger.current;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!needsProfile) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readRole(projectId, line.speakerId, shots, signal).then(text => {
      if (!signal.aborted) setDetail(text);
    }).catch(() => {
      if (!signal.aborted) { setDetail(""); setProfileFailed(true); }
    });
    return () => controller.abort();
  }, [needsProfile, line.speakerId, projectId, shots]);

  const { choices, suggestions } = useMemo(() => {
    const suggestions = new Map<string, VoiceSuggestion>();
    for (const entry of analysis?.result.recommendations ?? []) {
      const voice = voices.find(item => item.catalogVoiceId === entry.voiceId);
      if (!voice || entry.speed < voice.speedMin || entry.speed > voice.speedMax || suggestions.has(entry.voiceId)) continue;
      if (!lockedVoiceId || lockedVoiceId === entry.voiceId) suggestions.set(entry.voiceId, entry);
    }
    // Preserve the director's order. Local matches fill only the remaining places.
    const local = recommendVoices({ line, lines, voices, profile: profile ?? detail, instruction, currentVoiceId });
    const priority = lockedVoiceId ? [lockedVoiceId] : [...suggestions.keys()];
    const first = priority.flatMap(id => local.filter(item => item.voice.catalogVoiceId === id));
    const rest = local.filter(({ voice }) => !priority.includes(voice.catalogVoiceId)
      && (speed === undefined || (speed >= voice.speedMin && speed <= voice.speedMax)));
    return { choices: [...first, ...rest], suggestions };
  }, [line, lines, voices, profile, detail, instruction, speed, currentVoiceId, analysis, lockedVoiceId]);
  const matched = Boolean(lockedVoiceId || suggestions.size || choices.some(item => item.score > 0));
  const showAll = expanded || !matched;
  const offset = rotate >= choices.length ? 0 : rotate;
  const visible = showAll ? choices : choices.slice(offset, offset + 3);
  const selected = lockedVoiceId || selection ? visible.find(item => item.voice.catalogVoiceId === (lockedVoiceId || selection))
    : matched ? visible[0] : undefined;
  const suggestion = selected && suggestions.get(selected.voice.catalogVoiceId);
  const showingSuggestions = analysis && visible.some(item => suggestions.has(item.voice.catalogVoiceId));
  function choose() {
    if (!selected || loading) return;
    if (suggestion) onChoose(selected.voice.catalogVoiceId, suggestion);
    else onChoose(selected.voice.catalogVoiceId);
  }

  async function listen(item: typeof choices[number]) {
    const id = item.voice.catalogVoiceId;
    preview.current?.abort();
    setFailed(undefined);
    setPlaying(undefined);
    if (playing === id) return;
    const controller = new AbortController();
    const { signal } = controller;
    preview.current = controller;
    setPlaying(id);
    const audio = new Audio();
    let url: string | undefined;
    signal.addEventListener("abort", () => {
      audio.pause();
      if (url) URL.revokeObjectURL(url);
    }, { once: true });
    const finish = (error?: string) => {
      if (signal.aborted) return;
      controller.abort();
      setPlaying(undefined);
      if (error) setFailed({ id, message: error });
    };
    audio.onended = () => finish();
    audio.onerror = () => finish("录音无法播放。");
    try {
      if (item.sample?.assetId) audio.src = assetContentUrl(item.sample.assetId);
      else if (onPreview) {
        const sample = await onPreview(id, signal);
        if (signal.aborted) return;
        if (!sample) return finish();
        const measured = await wavePeaks(sample);
        if (measured) setPeaks(current => ({ ...current, [id]: measured }));
        url = URL.createObjectURL(sample);
        audio.src = url;
      } else return finish("该音色暂无样音。");
      await audio.play();
    } catch (error) {
      finish(error instanceof ApiError ? error.message : audio.src ? "录音无法播放。" : "样音结果未知，请先核对百炼账单。");
    }
  }

  const body = <>
      <div className={styles.header}>
        <h2 id={heading}>推荐音色</h2>
        {!showAll && choices.length > 3 && <button type="button" onClick={() => {
          setSelection(undefined);
          setRotate(offset + 3 < choices.length ? offset + 3 : 0);
        }}>换一组</button>}
      </div>
      <div className={styles.body}>
        {loading ? <p role="status">正在读取角色资料…</p>
          : !voices.length ? <p role="status">暂无可用音色，请检查配音服务。</p>
          : !choices.length ? <p role="status">没有音色支持当前语速，请先调整语速。</p>
          : <>
            <p>{showingSuggestions
              ? (analysis.source === "text-model" ? "文本模型推荐" : "本地匹配") + " · " + (suggestion ? "确认选择后应用本句建议。" : "当前选择来自本地匹配。")
              : "本地匹配 · " + (profileFailed ? "角色资料读取失败，已按本集对白和表演要求匹配。" :
                profile || detail ? "按角色资料和表演要求匹配。" : "按本集对白和表演要求匹配。")}
              {priced && onPreview ? "生成新样音需付费。" : ""}</p>
            {lockedVoiceId && <p>角色音色已锁定，解锁后可更换。</p>}
            {!matched && <p role="status">匹配信息不足，请试听后手动选择。</p>}
            <div role="radiogroup" aria-label="可用音色" className={styles.list}>
              {visible.map(item => {
                const { catalogVoiceId: id, name } = item.voice;
                const active = selected === item;
                const entry = suggestions.get(id);
                const listening = playing === id;
                const canListen = Boolean(item.sample?.assetId || onPreview);
                const action = listening ? "停止试听" : canListen ? "试听" : "暂无录音";
                return <div key={id} className={styles.row} data-selected={active}>
                  <button type="button" disabled={!canListen} aria-label={action + name}
                    title={item.sample ? "本集已选录音" : onPreview ? (priced ? "百炼样音" : "本地样音") : undefined} onClick={() => void listen(item)}>
                    {canListen && <BoardIcon name={listening ? "pause" : "play"} size={16} />}{action}
                  </button>
                  <label>
                    <span><strong>{name}</strong>{item.current && <em>当前</em>}
                      <small>{entry?.reason ?? (analysis ? "本地匹配 · " : "") + item.reason}{item.used && " · 本角色已用"}</small>
                      {entry && <small>建议语速 {entry.speed.toFixed(2)}×{performanceEnabled && entry.emotion && " · " + entry.emotion}</small>}
                      {performanceEnabled && entry?.performanceGuide && <small>{entry.performanceGuide}</small>}
                    </span>
                    <span className={styles.wave} aria-hidden="true">{(peaks[id] ?? []).map((value, index) => <i key={index} style={{ height: 4 + 22 * value }} />)}</span>
                    <input type="radio" name={heading} disabled={Boolean(lockedVoiceId && lockedVoiceId !== id)} checked={active} onChange={() => setSelection(id)} />
                  </label>
                  {failed?.id === id && <p role="alert">{failed.message}</p>}
                </div>;
              })}
            </div>
            {!showAll && choices.length > 3 && <button type="button" className={styles.more} onClick={() => setExpanded(true)}>
              查看全部音色<BoardIcon name="down" size={16} />
            </button>}
          </>}
      </div>
      <div className={styles.actions}>
        <button className="ui-button ui-button-secondary" type="button" onClick={onClose}>取消</button>
        <button className="ui-button ui-button-primary" type="button" disabled={loading || !selected}
          onClick={choose}>选择音色</button>
      </div>
    </>;
  if (inline) return <section className={styles.inline} aria-label="推荐音色"><div ref={panel}>{body}</div></section>;
  return <div className={styles.backdrop}>
    <div className={styles.panel} tabIndex={-1} ref={panel} role="dialog" aria-modal="true" aria-labelledby={heading}>{body}</div>
  </div>;
}
