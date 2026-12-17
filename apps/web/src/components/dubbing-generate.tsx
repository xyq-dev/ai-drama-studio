"use client";

import { useEffect, useId, useRef, useState } from "react";
import { bailianBillableCharacters, bailianPriceLabel } from "@ai-drama/contracts";
import { ApiError } from "../lib/studio-client";
import type { BoardLine } from "../lib/creator-board";
import { BAILIAN_PRICE_NOTE, bailianChargeUncertain, bailianSpeechIssue, synthesizeBailian, synthesizeDubbing } from "../lib/bailian-speech";
import { withSession } from "../lib/site-session";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BoardIcon } from "./board-navigation";
import styles from "./dubbing-generate.module.css";

interface Settings {
  voiceId: string;
  voiceName?: string;
  speed: number;
  instruction?: string;
  hasAudio: boolean;
  full: boolean;
}
interface Props {
  projectId: string;
  line: BoardLine;
  lines: BoardLine[];
  available: boolean;
  note?: string | null;
  local?: boolean;
  synthesize?: typeof synthesizeBailian;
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
  uncertain?: boolean;
  blocked?: boolean;
}

function inspect(line: BoardLine, settings: Settings, scope: Scope): Item {
  const existing = Boolean(settings.hasAudio || settings.full || line.assetId || line.status === "ready");
  let issue: string | null;
  if (line.status === "generating") issue = "已有任务正在生成。";
  else if (scope === "episode" && existing) issue = "已有录音";
  else if (settings.full) issue = "A、B 两版均有录音，请先移除一版。";
  else if (!settings.voiceId.trim()) issue = "请先分配音色。";
  else issue = bailianSpeechIssue(line.text, settings.speed, settings.instruction);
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
    && settings.instruction === item.settings.instruction && settings.hasAudio === item.settings.hasAudio;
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
  const jobRef = useRef<string | null>(null);
  const jobSent = useRef(false);
  const latest = useRef(props);
  latest.current = props;

  function stop() {
    current.current?.abort();
    const id = jobRef.current;
    if (id) void withSession(globalThis.fetch.bind(globalThis))(
      `/api/v1/projects/${props.projectId}/dubbing-jobs/${id}/cancel`,
      { method: "POST", credentials: "same-origin", cache: "no-store" },
    );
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
  // A replay of a failed browser save reuses its Blob and has no new cloud cost.
  const pending = queue.slice(saved + (unsaved.current ? 1 : 0));
  const characters = pending.reduce((total, entry) => total + bailianBillableCharacters(entry.line.text), 0);

  async function runEpisode() {
    if (current.current || !props.available || !queue.length || progress?.blocked) return;
    const controller = new AbortController();
    current.current = controller;
    const jobId = jobRef.current ?? crypto.randomUUID();
    jobRef.current = jobId;
    setProgress({ state: "running", queue, saved });
    const sessionFetch = withSession(globalThis.fetch.bind(globalThis));
    let settled = false;
    const read = async () => {
      const response = await sessionFetch(`/api/v1/projects/${props.projectId}/dubbing-jobs/${jobId}`, {
        method: "GET", signal: controller.signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" },
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("没有读到配音任务。");
      return response.json() as Promise<{ id: string; status: string; lines: Array<{ lineId: string; status: string; takeId?: string; error?: string }> }>;
    };
    try {
      const postJob = (path: string, init: RequestInit) => sessionFetch(`/api/v1/projects/${props.projectId}${path}`, {
        ...init, signal: controller.signal, credentials: "same-origin", cache: "no-store",
      });
      const create = () => postJob("/dubbing-jobs", {
        method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: jobId, confirmed: true,
          lines: queue.map(entry => ({
            lineId: entry.line.key, text: entry.line.text, voiceId: entry.settings.voiceId, speed: entry.settings.speed,
            characterId: entry.line.speakerId, episodeId: entry.line.episodeId, shotId: entry.line.shotRevisionId,
          })),
        }),
      });
      const post = jobSent.current
        ? postJob(`/dubbing-jobs/${jobId}/resume`, { method: "POST" }).then(async response => response.status === 404 ? create() : response)
        : (jobSent.current = true, create());
      const watch = (async () => {
        while (!controller.signal.aborted && !settled) {
          const job = await read().catch(() => null);
          if (job) {
            const doneCount = queue.filter(entry => job.lines.some(line => line.lineId === entry.line.key && (line.status === "done" || line.status === "skipped"))).length;
            if (current.current === controller && !controller.signal.aborted) setProgress({
              state: "running", queue, saved: doneCount, error: job.lines.find(line => line.status === "failed")?.error,
            });
            if (["done", "partial", "cancelled", "failed"].includes(job.status)) return job;
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        return null;
      })();
      const response = await post;
      settled = true;
      const posted = await response.json().catch(() => null);
      if (!response.ok) throw new Error(posted?.error?.message || "配音任务没有创建。");
      const job = posted?.status && ["done", "partial", "cancelled", "failed"].includes(posted.status) ? posted : await watch;
      if (job?.status === "done" || job?.status === "partial") {
        for (const entry of queue) {
          const line = job.lines.find((item: { lineId: string; status: string; takeId?: string }) => item.lineId === entry.line.key && item.status === "done" && item.takeId);
          if (!line?.takeId) continue;
          const audio = await sessionFetch(`/api/v1/projects/${props.projectId}/dubbing-takes/${line.takeId}`, {
            method: "GET", credentials: "same-origin", cache: "no-store", headers: { Accept: "audio/wav" },
          });
          if (audio.ok) await latest.current.onGenerated(entry.line, await audio.blob());
        }
      }
      if (current.current === controller) {
        const doneCount = job ? queue.filter(entry => job.lines.some((line: { lineId: string; status: string }) => line.lineId === entry.line.key && (line.status === "done" || line.status === "skipped"))).length : saved;
        setProgress({
          state: job?.status === "done" ? "done" : job?.status === "cancelled" ? "stopped" : "failed",
          queue, saved: doneCount, error: job?.lines?.find((line: { status: string; error?: string }) => line.status === "failed")?.error,
        });
        if (job?.status === "done") latest.current.onChanged?.();
      }
    } catch (error) {
      if (current.current !== controller) return;
      if (controller.signal.aborted) setProgress(previous => previous ? { ...previous, state: "stopped" } : previous);
      else setProgress({ state: "failed", queue, saved, error: error instanceof Error ? error.message : "配音任务没有完成。" });
    } finally {
      if (current.current === controller) current.current = null;
    }
  }

  async function run() {
    if (scope === "episode") return runEpisode();
    if (current.current || !props.available || saved >= queue.length || progress?.blocked) return;
    if (progress?.uncertain && !window.confirm("上次请求结果未知，百炼可能已计费。确认再次提交并承担可能的重复费用？")) return;
    const controller = new AbortController();
    current.current = controller;
    let completed = saved;
    let submitted = false;
    setProgress({ state: "running", queue, saved });
    try {
      // A batch always uses the previewed list. Do not read in new lines on a re-render.
      for (const entry of queue.slice(saved)) {
        if (controller.signal.aborted) break;
        const changed = () => !sameSource(entry, latest.current, scope);
        if (changed()) throw new Error("台词、音色或录音已变化，请关闭后重新核对。");
        const { line, settings } = entry;
        submitted = !unsaved.current;
        const speak = latest.current.synthesize ?? (latest.current.local ? synthesizeDubbing : synthesizeBailian);
        const blob = unsaved.current ?? await speak(props.projectId, {
          voiceId: settings.voiceId, text: line.text, speed: settings.speed, instruction: settings.instruction, confirmed: true,
        }, controller.signal);
        if (controller.signal.aborted) break;
        if (changed()) throw new Error("台词、音色或录音已变化，请关闭后重新核对。");
        // Let an in-flight save finish before stopping. A failed save retries this Blob without synthesizing it twice.
        submitted = false;
        unsaved.current = blob;
        await latest.current.onGenerated(line, blob);
        unsaved.current = null;
        completed++;
        if (current.current === controller) setProgress({ state: controller.signal.aborted ? "stopping" : "running", queue, saved: completed });
      }
      if (current.current === controller) setProgress({ state: completed === queue.length ? "done" : "stopped", queue, saved: completed, uncertain: submitted });
    } catch (error) {
      if (current.current !== controller) return;
      const uncertain = submitted && bailianChargeUncertain(error);
      const blocked = error instanceof ApiError && ["BAILIAN_SPEECH_LIMIT", "BAILIAN_SPEECH_DUPLICATE"].includes(error.code);
      if (controller.signal.aborted && !unsaved.current) setProgress({ state: "stopped", queue, saved: completed, uncertain });
      else setProgress({ state: "failed", queue, saved: completed, uncertain, blocked,
        error: error instanceof Error && !(error instanceof TypeError)
          ? error.message : unsaved.current ? "录音未能保存，请检查浏览器存储空间。" : "连接中断，未收到录音。" });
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
      {!props.available ? <p className={styles.warning} role="status">{props.note || "阿里云百炼配音未启用。你仍可导入录音。"}</p> : <>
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
        {done && <p>新录音已保存为候选版本，请试听后采用。</p>}
        {active && <p>停止后不会再提交后续台词。已提交的请求仍可能计费。</p>}
        {progress?.uncertain && <p className={styles.warning}>上次请求可能已计费，请先核对百炼账单。</p>}
        {!active && !done && pending.length > 0 && !progress?.blocked && (props.local
          ? <p>本地 Kokoro 合成，不产生阿里云百炼语音费用。表演指导只保存在本机，不会传给合成器。</p>
          : <div className={styles.quote}>
          <p className={styles.price}><span>台词共 {characters} 个计费字符</span><strong>预计费用 {bailianPriceLabel(characters)}</strong></p>
          <p>确认后将台词和表演指令发送至阿里云百炼。会员每句使用 1 次配音额度。</p>
          <p>{BAILIAN_PRICE_NOTE}</p>
        </div>)}
      </>}
      <footer className={styles.actions}>
        {active ? <button type="button" className="ui-button ui-button-secondary" disabled={progress?.state === "stopping"} onClick={stop}>停止生成</button>
          : <>
            <button type="button" className="ui-button ui-button-secondary" onClick={props.onClose}>{done ? "返回试听" : "关闭"}</button>
            {props.available && !done && <button type="button" className="ui-button ui-button-primary" disabled={!queue.length || progress?.blocked} onClick={() => void run()}>
              {unsaved.current ? "重试保存并继续" : progress ? `继续生成 ${queue.length - saved} 句` : scope === "line" ? "开始生成本句" : `开始生成 ${queue.length} 句`}
            </button>}
          </>}
      </footer>
    </div>
  </div>;
}
