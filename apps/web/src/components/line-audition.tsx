"use client";

import { useEffect, useRef, useState } from "react";
import { BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL, bailianBillableCharacters, bailianPriceLabel } from "@ai-drama/contracts";
import { bailianChargeUncertain, bailianSpeechIssue, fetchBailianVoices, synthesizeBailian, type BailianVoice } from "../lib/bailian-speech";
import { ApiError } from "../lib/studio-client";

export function auditionLine(text: string, editor: HTMLTextAreaElement | null) {
  const selected = editor && text.slice(editor.selectionStart, editor.selectionEnd).trim();
  if (selected) return selected.split(/\r?\n/)[0]!.trim();
  const dialogue = /^[^：:\n]{1,16}[：:]\s*(.+)$/u;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const line = lines.find(value => dialogue.test(value)) ?? lines[0] ?? BAILIAN_SAMPLE_TEXT;
  return line.replace(dialogue, "$1").match(/^[^。！？!?]*[。！？!?]+/u)?.[0] ?? line.replace(dialogue, "$1");
}

export function LineAudition({ projectId, initial, onClose, onBusy, disabled }: {
  projectId: string; initial: string; onClose: () => void; onBusy: (busy: boolean) => void; disabled: boolean;
}) {
  const [text, setText] = useState(initial);
  const [voices, setVoices] = useState<BailianVoice[]>([]);
  const [voiceId, setVoiceId] = useState("");
  const [message, setMessage] = useState("正在读取音色…");
  const [local, setLocal] = useState<SpeechSynthesisVoice>();
  const [localError, setLocalError] = useState("");
  const speaking = useRef<SpeechSynthesisUtterance | null>(null);
  const [busy, setBusy] = useState(false);
  const [clip, setClip] = useState<{ key: string; url: string } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const active = useRef<AbortController | null>(null);
  const key = JSON.stringify([voiceId, text.trim()]);
  const issue = bailianSpeechIssue(text, 1);
  useEffect(() => {
    const synth = window.speechSynthesis;
    if (!synth || !window.SpeechSynthesisUtterance) return;
    const update = () => {
      const chinese = synth.getVoices().filter(voice => voice.localService && /^zh([-_]|$)/i.test(voice.lang));
      setLocal(chinese.find(voice => /^zh[-_]CN$/i.test(voice.lang)) ?? chinese[0]);
    };
    update();
    synth.addEventListener("voiceschanged", update);
    return () => {
      synth.removeEventListener("voiceschanged", update);
      if (speaking.current) { speaking.current = null; synth.cancel(); }
    };
  }, []);

  function listen() {
    if (!local || !text.trim() || busy || disabled) return;
    const synth = window.speechSynthesis;
    if (speaking.current) { speaking.current = null; synth.cancel(); }
    setLocalError("");
    const line = new SpeechSynthesisUtterance(text.trim());
    line.voice = local;
    line.lang = local.lang;
    speaking.current = line;
    line.onend = () => { if (speaking.current === line) speaking.current = null; };
    line.onerror = () => {
      if (speaking.current !== line) return;
      speaking.current = null;
      setLocalError("本机朗读失败，请检查系统中文语音。");
    };
    synth.speak(line);
  }

  useEffect(() => {
    const read = new AbortController();
    void fetchBailianVoices(projectId, read.signal).then(catalog => {
      if (read.signal.aborted) return;
      if (!catalog.available || !catalog.generationEnabled) {
        setMessage("百炼配音未开启。");
        return;
      }
      setVoices(catalog.voices);
      setVoiceId(catalog.voices[0]!.voiceId);
      setMessage("");
    }).catch(() => { if (!read.signal.aborted) setMessage("未能读取百炼音色。"); });
    return () => {
      read.abort();
      if (active.current) { active.current.abort(); onBusy(false); }
    };
  }, [projectId, onBusy]);
  useEffect(() => () => { if (clip) URL.revokeObjectURL(clip.url); }, [clip]);

  async function generate() {
    if (disabled || !voiceId || issue || active.current || clip?.key === key || uncertain) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    onBusy(true);
    setMessage("");
    try {
      const wav = await synthesizeBailian(projectId, { voiceId, text: text.trim(), speed: 1, confirmed: true }, request.signal);
      if (!request.signal.aborted) setClip({ key, url: URL.createObjectURL(wav) });
    } catch (error) {
      if (request.signal.aborted) return;
      if (bailianChargeUncertain(error)) {
        setUncertain(true);
        setMessage("结果未确认，可能已计费。请先核对用量，未自动重试。");
      } else setMessage(error instanceof ApiError ? error.detail : "暂时无法试音。");
    } finally {
      active.current = null;
      if (!request.signal.aborted) { setBusy(false); onBusy(false); }
    }
  }

  return <section className="quick-audition" aria-label="单句试音">
    <header><strong>单句试音</strong>
      <button type="button" onClick={onClose} disabled={busy}>收起</button></header>
    {(voices.length > 0 || local) && <div className="quick-line">
      <input aria-label="试音台词" placeholder="输入一句台词" disabled={busy} value={text} onChange={e => setText(e.target.value)} />
      {local && <button className="ui-button ui-button-secondary" type="button" onClick={listen}
        disabled={disabled || busy || !text.trim()}>本机朗读 · 免费</button>}
    </div>}
    {localError && <p role="status">{localError}</p>}
    {voices.length > 0 && <>
      <div className="quick-line">
        <select aria-label="试音音色" value={voiceId} disabled={busy} onChange={e => setVoiceId(e.target.value)}>
          {voices.map(voice => <option key={voice.voiceId} value={voice.voiceId}>{voice.name}</option>)}
        </select>
        <small>百炼 {BAILIAN_TTS_MODEL} · 按量付费，不使用套餐 · 会员扣 1 次配音额度</small>
      </div>
      {clip?.key === key ? <div className="quick-line">
        <audio controls autoPlay src={clip.url} aria-label="试听录音" />
        <a download="单句试音.wav" href={clip.url}>下载 WAV</a>
      </div> : <div className="quick-line">
        <button type="button" className="ui-button ui-button-primary" disabled={disabled || !!issue || busy || uncertain}
          onClick={() => void generate()}>{busy ? "生成中…" : issue ? "生成试音" :
            "确认生成 · 预计 " + bailianPriceLabel(bailianBillableCharacters(text.trim()))}</button>
      </div>}
      {issue && <p role="status">{issue}</p>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
