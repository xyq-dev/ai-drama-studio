"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { castList, loadLibrary, loadProfile } from "../lib/board-library";
import { assetContentUrl, type BoardShot } from "../lib/creator-board";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { ApiError } from "../lib/studio-client";
import { recommendVoices, type RecommendationInput } from "../lib/voice-recommendation";
import { BoardIcon } from "./board-navigation";
import styles from "./voice-recommendation.module.css";

interface Props extends RecommendationInput {
  projectId: string;
  shots: BoardShot[];
  onChoose: (catalogVoiceId: string) => void;
  onClose: () => void;
  onPreview?: (catalogVoiceId: string, signal: AbortSignal) => Promise<Blob | null>;
}

async function readRole(projectId: string, speakerId: string, shots: BoardShot[], signal: AbortSignal) {
  const data = await loadLibrary(projectId, true, signal);
  const person = castList(data, shots).find(item => item.id === speakerId);
  if (!person) return "";
  const fields = person.revisionId ? await loadProfile(projectId, speakerId, person.revisionId, signal) : person.fields;
  // Keep family references in backstory and appearance from overriding explicit vocal direction.
  return [fields.说话方式, fields.性格, fields.身份, fields.人物设定, fields.人物简介].filter(Boolean).join(" ");
}

export function VoiceRecommendation(props: Props) {
  const { line, projectId } = props;
  return <VoiceDialog key={[projectId, line.episodeId, line.key, line.speakerId].join(":")} {...props} />;
}

function VoiceDialog(props: Props) {
  const { line, lines, voices, profile, instruction, speed, currentVoiceId, projectId, shots, onChoose, onClose, onPreview } = props;
  const heading = useId();
  const panel = useRef<HTMLDivElement>(null);
  const preview = useRef<AbortController | null>(null);
  const [playing, setPlaying] = useState<string>();
  const [failed, setFailed] = useState<{ id: string; message: string }>();
  const [selection, setSelection] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<string>();
  const [profileFailed, setProfileFailed] = useState(false);
  const needsProfile = profile === undefined && Boolean(line.speakerId && line.speakerId !== "narrator" && voices.length);
  const loading = needsProfile && detail === undefined;

  const trigger = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!trigger.current) trigger.current = document.activeElement;
    panel.current?.focus({ preventScroll: true });
  }, []);
  useModalKeyboard(true, panel, onClose);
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

  const choices = useMemo(() => recommendVoices({
    line, lines, voices, profile: profile ?? detail, instruction, speed, currentVoiceId,
  }), [line, lines, voices, profile, detail, instruction, speed, currentVoiceId]);
  const matched = choices.some(item => item.score > 0);
  const selected = selection === undefined && matched ? choices[0] : choices.find(item => item.voice.catalogVoiceId === selection);
  const showAll = expanded || !matched;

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
        url = URL.createObjectURL(sample);
        audio.src = url;
      } else return finish("该音色暂无样音。");
      await audio.play();
    } catch (error) {
      finish(error instanceof ApiError ? error.message : audio.src ? "录音无法播放。" : "样音结果未知，请先核对百炼账单。");
    }
  }

  return <div className={styles.backdrop}>
    <div className={styles.panel} tabIndex={-1} ref={panel} role="dialog" aria-modal="true" aria-labelledby={heading}>
      <div className={styles.header}>
        <h2 id={heading}>AI 音色推荐</h2>
        <span>{line.speakerName} · 百炼音色</span>
      </div>
      <div className={styles.body}>
        {loading ? <p role="status">正在读取角色资料…</p>
          : !voices.length ? <p role="status">暂无可用音色，请检查配音服务。</p>
          : !choices.length ? <p role="status">没有音色支持当前语速，请先调整语速。</p>
          : <>
            <p>{profileFailed ? "角色资料读取失败，已按本集对白和表演要求匹配。" :
              profile || detail ? "按角色资料和表演要求匹配。" : "按本集对白和表演要求匹配。"}{onPreview && "生成新样音需付费。"}</p>
            {!matched && <p role="status">匹配信息不足，请试听后手动选择。</p>}
            <div role="radiogroup" aria-label="可用音色" className={styles.list}>
              {(showAll ? choices : choices.slice(0, 3)).map(item => {
                const { catalogVoiceId: id, name } = item.voice;
                const active = selected === item;
                const listening = playing === id;
                const canListen = Boolean(item.sample?.assetId || onPreview);
                const action = listening ? "停止试听" : canListen ? "试听" : "暂无录音";
                return <div key={id} className={styles.row} data-selected={active}>
                  <label>
                    <input type="radio" name={heading} checked={active} onChange={() => setSelection(id)} />
                    <span><strong>{name}</strong>{item.current && <em>当前</em>}
                      <small>{item.reason}{item.used && " · 本角色已用"}</small>
                    </span>
                  </label>
                  <button type="button" disabled={!canListen} aria-label={action + name}
                    title={item.sample ? "本集已选录音" : onPreview ? "百炼样音" : undefined} onClick={() => void listen(item)}>
                    {canListen && <BoardIcon name={listening ? "pause" : "play"} size={16} />}{action}
                  </button>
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
          onClick={() => { if (selected && !loading) onChoose(selected.voice.catalogVoiceId); }}>选择音色</button>
      </div>
    </div>
  </div>;
}
