import { useEffect, useRef, useState } from "react";

export interface PlayItem {
  key: string;
  source: string | Blob;
  onStart?: () => void;
}

export function useDubbingPlayer(onError: (message: string) => void) {
  const current = useRef<HTMLAudioElement | null>(null);
  const url = useRef("");
  const pending = useRef<AbortController | null>(null);
  const [key, setKey] = useState("");
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.85);
  const volumeRef = useRef(volume);
  function dispose() {
    pending.current?.abort();
    pending.current = null;
    if (current.current) {
      current.current.onended = current.current.onerror = current.current.ontimeupdate = null;
      current.current.pause();
      current.current = null;
    }
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = "";
  }
  useEffect(() => () => dispose(), []);
  function stop() {
    dispose();
    setKey("");
    setDuration(0);
    setTime(0);
  }
  function play(items: PlayItem[]) {
    stop();
    const [item, ...rest] = items;
    if (!item) return;
    const audio = new Audio();
    current.current = audio;
    audio.volume = volumeRef.current;
    audio.onended = () => { if (current.current === audio) play(rest); };
    const fail = () => {
      if (current.current !== audio) return;
      stop();
      onError("录音无法播放，请检查音频后再试。");
    };
    audio.onerror = fail;
    audio.ontimeupdate = () => {
      if (current.current !== audio) return;
      setTime(audio.currentTime);
      setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);
    };
    if (typeof item.source === "string") audio.src = item.source;
    else { url.current = URL.createObjectURL(item.source); audio.src = url.current; }
    item.onStart?.();
    setKey(item.key);
    void audio.play().catch(fail);
  }
  async function sample(fetchAudio: (signal: AbortSignal) => Promise<Blob>) {
    stop();
    const controller = new AbortController();
    pending.current = controller;
    setKey("sample");
    try {
      const audio = await fetchAudio(controller.signal);
      if (!controller.signal.aborted) play([{ key: "sample", source: audio }]);
    } catch {
      if (controller.signal.aborted) return;
      stop();
      onError("样音暂不可用，请稍后重试。");
    }
  }
  function seek(fraction: number) {
    const audio = current.current;
    if (audio && duration) audio.currentTime = duration * fraction;
  }
  function adjust(value: number) {
    volumeRef.current = value;
    if (current.current) current.current.volume = value;
    setVolume(value);
  }
  return { key, time, duration, volume, play, stop, seek, adjust, sample };
}
