"use client";

import { useEffect, useRef, useState } from "react";
import { EditIcon } from "./film-edit-icon";

type Recognizer = {
  lang: string; processLocally: boolean;
  onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onerror: () => void; onend: () => void; start(): void; abort(): void;
};
type Speech = {
  new(): Recognizer;
  available?(options: { langs: string[]; processLocally: boolean }): Promise<string>;
};

function getSpeech() {
  const win = window as Window & { SpeechRecognition?: Speech; webkitSpeechRecognition?: Speech };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

export function LocalDictation({ disabled, append, fail }: {
  disabled: boolean; append: (text: string) => void; fail: (message: string) => void;
}) {
  const [ready, setReady] = useState(false);
  const [active, setActive] = useState(false);
  const current = useRef<Recognizer | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const Speech = getSpeech();
    setReady(!!(window.isSecureContext && Speech?.available && "processLocally" in Speech.prototype && navigator.mediaDevices));
    setActive(false);
    return () => {
      request.current?.abort();
      const pending = current.current;
      current.current = null;
      pending?.abort();
    };
  }, [disabled]);

  async function record() {
    const Speech = getSpeech();
    if (!Speech?.available || !ready || disabled) return;
    if (active) {
      request.current?.abort();
      current.current?.abort();
      setActive(false);
      return;
    }
    setActive(true);
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const onError = () => {
      if (!signal.aborted) {
        fail("未能完成本机听写，请检查麦克风权限或改用键盘输入。");
        setActive(false);
      }
    };
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (signal.aborted) return;
      if (!devices.some(d => d.kind === "audioinput")) return onError();
      const status = await Speech.available({ langs: ["zh-CN"], processLocally: true });
      if (signal.aborted) return;
      if (status !== "available") {
        fail("此浏览器未提供离线中文听写，请使用键盘输入。");
        setActive(false);
        setReady(false);
        return;
      }
      const speech = new Speech();
      speech.processLocally = true;
      speech.lang = "zh-CN";
      speech.onresult = e => {
        const text = e.results[0]?.[0]?.transcript;
        if (text && !signal.aborted) append(text);
      };
      speech.onerror = onError;
      speech.onend = () => {
        if (!signal.aborted) { current.current = null; setActive(false); }
      };
      speech.start();
      current.current = speech;
    } catch { onError(); }
  }
  const title = !ready ? "此浏览器未提供离线中文听写" : active ? "停止听写" : "本机中文听写";
  return <button type="button" disabled={disabled || !ready} aria-label={title} title={title} aria-pressed={active} onClick={record}>
    <EditIcon name="Mic" size={18} />
  </button>;
}
