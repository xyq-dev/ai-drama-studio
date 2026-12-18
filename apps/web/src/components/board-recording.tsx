import { useEffect, useState } from "react";
import { assetContentUrl } from "../lib/creator-board";
import styles from "./creator-shot-board.module.css";

// Limit preview work to one short, already chosen recording. The player remains usable without decoding.
export function RecordingProgress({ assetId, progress, preview }: { assetId: string; progress: number; preview: boolean }) {
  return <RecordingSourceProgress src={assetContentUrl(assetId)} progress={progress} preview={preview} />;
}

export function RecordingSourceProgress({ src, progress, preview }: { src: string; progress: number; preview: boolean }) {
  const [bars, setBars] = useState<number[]>([]);
  useEffect(() => {
    if (!preview || typeof OfflineAudioContext === "undefined") return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      const response = await fetch(src, { signal });
      const bytes = Number(response.headers.get("content-length"));
      if (!response.ok || !bytes || bytes > 2_000_000) {
        await response.body?.cancel();
        return;
      }
      const buffer = await response.arrayBuffer();
      if (signal.aborted || buffer.byteLength > 2_000_000) return;
      const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(buffer);
      if (signal.aborted) return;
      const data = decoded.getChannelData(0);
      const count = 48;
      const peaks = Array.from({ length: count }, (_, i) => {
        let peak = 0;
        const stop = Math.floor((i + 1) * data.length / count);
        for (let j = Math.floor(i * data.length / count); j < stop; j++) peak = Math.max(peak, Math.abs(data[j] ?? 0));
        return peak;
      });
      const maximum = Math.max(0.001, ...peaks);
      setBars(peaks.map((peak) => Math.max(2, Math.round(30 * peak / maximum))));
    }
    void read().catch(() => { /* A normal progress bar also works for streaming or unsupported formats. */ });
    return () => controller.abort();
  }, [src, preview]);
  return <div className={styles.wave} role="progressbar" aria-label="播放进度" aria-valuenow={Math.round(progress * 100)}>
    {bars.length ? bars.map((height, index) => <i key={index} style={{ height }} data-active={index < progress * bars.length} />)
      : <span><i style={{ width: `${progress * 100}%` }} /></span>}
  </div>;
}
