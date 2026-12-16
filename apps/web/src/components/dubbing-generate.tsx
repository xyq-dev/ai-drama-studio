"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { BoardLine } from "../lib/creator-board";
import { localSpeechIssue, synthesizeLocal } from "../lib/local-speech";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BoardIcon } from "./board-navigation";
import styles from "./dubbing-generate.module.css";

interface Settings {
  voiceId: string;
  voiceName?: string;
  speed: number;
  hasAudio: boolean;
  full: boolean;
}
interface Props {
  projectId: string;
  line: BoardLine;
  lines: BoardLine[];
  available: boolean;
  note?: string | null;
  settings: (line: BoardLine) => Settings;
  onGenerated: (line: BoardLine, blob: Blob) => Promise<void>;
  onChanged?: () => void;
  onClose: () => void;
}

type Scope = "line" | "episode";
interface Item { line: BoardLine; settings: Settings; existing: boolean; issue: string | null }
interface Progress {
  queue: Item[];
  saved: number;
  state: "running" | "stopping" | "stopped" | "failed" | "done";
  error?: string;
}

function inspect(line: BoardLine, settings: Settings, scope: Scope): Item {
  const existing = Boolean(settings.hasAudio || settings.full || line.assetId || line.status === "ready");
  let issue: string | null;
  if (line.status === "generating") issue = "已有任务正在生成。";
  else if (scope === "episode" && existing) issue = "已有录音";
  else if (settings.full) issue = "A、B 两版均有录音，请先移除一版。";
  else if (!settings.voiceId.trim()) issue = "请先分配音色。";
  else issue = localSpeechIssue(line.text, settings.speed);
  return { line, settings, existing, issue };
}

function sameSource(item: Item, props: Props, scope: Scope): boolean {
  const original = item.line;
  const line = scope === "episode" ? props.lines.find(value => value.key === original.key) : props.line;
  if (!props.available || !line || line.key !== original.key || line.episodeId !== original.episodeId
    || line.shotRevisionId !== original.shotRevisionId || line.lineInputRevisionId !== original.lineInputRevisionId
    || line.text !== original.text || line.speakerId !== original.speakerId) return false;
  const settings = props.settings(line);
  return !inspect(line, settings, scope).issue && settings.speed === item.settings.speed && settings.voiceId === item.settings.voiceId
    && settings.hasAudio === item.settings.hasAudio;
}

export function DubbingGenerate(props: Props) {
  return <GenerateDialog key={JSON.stringify([props.projectId, props.line.episodeId, props.line.key])} {...props} />;
}

function GenerateDialog(props: Props) {
  const [scope, setScope] = useState<Scope>("line");
  const [progress, setProgress] = useState<Progress | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const current = useRef<AbortController | null>(null);
  const unsaved = useRef<Blob | null>(null);
  const latest = useRef(props);
  latest.current = props;

  function stop() {
    current.current?.abort();
    setProgress(previous => previous?.state === "running" ? { ...previous, state: "stopping" } : previous);
  }
  useEffect(() => {
    const trigger = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      current.current?.abort();
      current.current = null;
      // Wait for the keyboard trap to clear the inert attribute on the trigger.
      if (trigger instanceof HTMLElement) queueMicrotask(() => trigger.focus());
    };
  }, []);
  useModalKeyboard(true, dialog, () => current.current ? stop() : props.onClose());

  const seen = new Set<string>();
  const candidates = scope === "line" ? [props.line] : props.lines.filter(line => {
    if (line.episodeId !== props.line.episodeId || seen.has(line.key)) return false;
    seen.add(line.key);
    return true;
  });
  const all = candidates.map(line => inspect(line, props.settings(line), scope));
  const ready = all.filter(item => !item.issue);
  const existing = all.filter(item => item.existing).length;
  const skipped = all.filter(item => item.issue && !item.existing);
  const active = progress?.state === "running" || progress?.state === "stopping";
  const done = progress?.state === "done";
  const item = progress ? progress.queue[progress.saved] : all[0];
  const queue = progress?.queue ?? ready;
  const saved = progress?.saved ?? 0;

  async function run() {
    if (current.current || !props.available || saved >= queue.length) return;
    const controller = new AbortController();
    current.current = controller;
    let completed = saved;
    setProgress({ state: "running", queue, saved });
    try {
      // A batch always uses the previewed list. Do not read in new lines on a re-render.
      for (const entry of queue.slice(saved)) {
        if (controller.signal.aborted) break;
        const changed = () => !sameSource(entry, latest.current, scope);
        if (changed()) throw new Error("台词、音色或录音已变化，请关闭后重新核对。");
        const { line, settings } = entry;
        const blob = unsaved.current ?? await synthesizeLocal(props.projectId, {
          voiceId: settings.voiceId, text: line.text, speed: settings.speed,
        }, controller.signal);
        if (controller.signal.aborted) break;
        if (changed()) throw new Error("台词、音色或录音已变化，请关闭后重新核对。");
        // Let an in-flight save finish before stopping. A failed save retries this Blob without synthesizing it twice.
        unsaved.current = blob;
        await latest.current.onGenerated(line, blob);
        unsaved.current = null;
        completed++;
        if (current.current === controller) setProgress({ state: controller.signal.aborted ? "stopping" : "running", queue, saved: completed });
      }
      if (current.current === controller) setProgress({ state: completed === queue.length ? "done" : "stopped", queue, saved: completed });
    } catch (error) {
      if (current.current !== controller) return;
      if (controller.signal.aborted && !unsaved.current) setProgress({ state: "stopped", queue, saved: completed });
      else setProgress({ state: "failed", queue, saved: completed,
        error: error instanceof Error && !(error instanceof TypeError)
          ? error.message : unsaved.current ? "录音未能保存，请检查浏览器存储空间。" : "连接中断，请稍后重试。" });
    } finally {
      if (current.current === controller) {
        current.current = null;
        if (completed > saved) latest.current.onChanged?.();
      }
    }
  }

  return <div className={styles.backdrop}>
    <div className={styles.dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby={titleId} ref={dialog}>
      <header className={styles.header}>
        <h2 id={titleId}><BoardIcon name="mic" size={24} />一键配音</h2>
        <button className={styles.close} type="button" aria-label="关闭一键配音" disabled={active} onClick={props.onClose}>
          <svg width="22" height="22" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </header>
      {!props.available ? <p className={styles.warning} role="status">{props.note || "本地配音暂未启用。你仍可导入录音。"}</p> : <>
        <div className={styles.scopes} role="group" aria-label="生成范围">
          {(["line", "episode"] as const).map(value => <button type="button" key={value} aria-pressed={scope === value}
            disabled={active} onClick={() => {
              if (scope !== value) { unsaved.current = null; setProgress(null); setScope(value); }
            }}>{value === "line" ? "仅本句" : "本集缺音"}</button>)}
        </div>
        {progress && <div className={styles.progress} role="status">
          <strong>{done ? "生成完成" : progress.state === "failed" ? "生成中断" : progress.state === "stopped" ? "已停止"
            : progress.state === "stopping" ? "正在停止" : "正在生成"}</strong>
          <span>已保存 {saved} / {queue.length} 句</span>
          <progress value={saved} max={queue.length} aria-label="已保存进度" />
        </div>}
        {item && (scope === "line" || progress) && <div className={styles.line}>
          <strong>{item.line.speakerName}</strong>
          <span>{item.settings.voiceName || item.settings.voiceId || "未分配音色"} · {item.settings.speed.toFixed(2)}×</span>
          <p>{item.line.text}</p>
        </div>}
        {!progress && scope === "line" && item?.issue && <p className={styles.warning} role="status">{item.issue}</p>}
        {!progress && scope === "line" && item?.existing && !item.issue && <p>将新增一版，保留已有录音。</p>}
        {!progress && scope === "episode" && <>
          <div className={styles.line}><strong>待生成 {ready.length} 句</strong><span>已有录音 {existing} 句</span>
            <p>只补缺少录音的台词，保留所有已录版本。</p>
          </div>
          {skipped.length > 0 && <div className={styles.warning}>
            <strong>另有 {skipped.length} 句将跳过</strong>
            <ul>{skipped.map(({ line, issue }) => <li key={line.key}>{line.speakerName} · {line.text.slice(0, 12)} · {issue}</li>)}</ul>
          </div>}
          {ready.length > 0 && <ul className={styles.queue}>{ready.map(({ line, settings }) => <li key={line.key}>
            <strong>{line.speakerName}</strong><span>{settings.voiceName || settings.voiceId} · {settings.speed.toFixed(2)}×</span>
            <p>{line.text}</p></li>)}</ul>}
        </>}
        {progress?.error && <p className={styles.warning} role="alert">{progress.error}</p>}
        {done ? <p>新录音已保存为候选版本，请试听后采用。</p>
          : <p className={styles.price}><span>本地生成 · 不调用付费接口</span><strong>预计费用 ¥0.00</strong></p>}
      </>}
      <footer className={styles.actions}>
        {active ? <button type="button" className="ui-button ui-button-secondary" disabled={progress?.state === "stopping"} onClick={stop}>停止生成</button>
          : <>
            <button type="button" className="ui-button ui-button-secondary" onClick={props.onClose}>{done ? "返回试听" : "关闭"}</button>
            {props.available && !done && <button type="button" className="ui-button ui-button-primary" disabled={!queue.length} onClick={() => void run()}>
              {unsaved.current ? "重试保存并继续" : progress ? `继续生成 ${queue.length - saved} 句` : scope === "line" ? "开始生成本句" : `开始生成 ${queue.length} 句`}
            </button>}
          </>}
      </footer>
    </div>
  </div>;
}
