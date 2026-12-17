"use client";

import { useEffect, useId, useRef, useState } from "react";
import { BAILIAN_TTS_MODEL, KOKORO_MODEL, bailianBillableCharacters, bailianPriceLabel } from "@ai-drama/contracts";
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
export interface GeneratedVoice {
  engine: "kokoro" | "bailian";
  model: string;
  voiceId: string;
  voiceName?: string;
  speed: number;
}
interface Props {
  projectId: string;
  line: BoardLine;
  lines: BoardLine[];
  available: boolean;
  note?: string | null;
  local?: boolean;
  perTaskLimit?: number;
  showBatchPreview?: boolean;
  synthesize?: typeof synthesizeBailian;
  settings: (line: BoardLine) => Settings;
  onGenerated: (line: BoardLine, blob: Blob, source: GeneratedVoice, takeId?: string) => Promise<void>;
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
  job?: DubbingJob;
}

export interface DubbingJob {
  id: string;
  engine: "kokoro" | "bailian";
  model: string;
  status: "queued" | "running" | "partial" | "failed" | "cancelled" | "done";
  detached?: boolean;
  lines: Array<{
    episodeId: string; lineId: string; text: string; status: "pending" | "done" | "failed" | "skipped";
    voiceId?: string; speed?: number; instruction?: string;
    billing?: "open" | "submitted" | "unarchived"; takeId?: string; error?: string;
  }>;
}

export function isEpisodeJob(job: DubbingJob, episode: string) {
  return Boolean(job?.id && job.model && (job.engine === "kokoro" || job.engine === "bailian") &&
    Array.isArray(job.lines) && job.lines.length && job.lines.every(line => line?.episodeId === episode));
}

export function jobProgress(job: DubbingJob) {
  const remaining = job.lines.filter(line => line.status === "pending" || line.status === "failed");
  const pending = remaining.filter(line => line.billing !== "submitted" && line.billing !== "unarchived");
  return {
    saved: job.lines.length - remaining.length, pending, recover: remaining.length - pending.length,
    active: !job.detached && (job.status === "queued" || job.status === "running"),
    failed: remaining.find(line => line.status === "failed")?.error,
  };
}

// null means the user declined. false allows only local synthesis or recovery of a prior submission.
export function confirmJobResume(job: DubbingJob, showPreview = true) {
  const { pending } = jobProgress(job);
  if (job.engine !== "bailian" || !pending.length) return false;
  const characters = pending.reduce((sum, line) => sum + bailianBillableCharacters(line.text), 0);
  const quote = showPreview ? "预计费用 " + bailianPriceLabel(characters) + "。" : "";
  return window.confirm(`原任务使用阿里云百炼（${job.model}）。将发送 ${pending.length} 句未提交的台词，可能产生费用。${quote}已提交的台词只尝试恢复录音，不再次计费。确认继续？`) ? true : null;
}

export async function cancelDubbingJob(projectId: string, id: string, episode: string, signal?: AbortSignal) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-jobs/${encodeURIComponent(id)}/cancel`,
    { method: "POST", credentials: "same-origin", cache: "no-store", signal },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.id !== id || body?.status !== "cancelled" || !isEpisodeJob(body, episode)) {
    throw new Error(body?.error?.message || "未能确认任务已取消，请刷新查看。");
  }
  return body as DubbingJob;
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
  const downloaded = useRef(new Set<string>());
  const latest = useRef(props);
  latest.current = props;

  async function stop() {
    const controller = current.current;
    if (!controller || progress?.state === "stopping") return;
    const id = jobRef.current;
    setProgress(previous => previous?.state === "running" ? { ...previous, state: "stopping" } : previous);
    if (!id) { controller.abort(); return; }
    try {
      const job = await cancelDubbingJob(props.projectId, id, props.line.episodeId, controller.signal);
      if (current.current !== controller) return;
      controller.abort();
      current.current = null;
      setProgress(previous => previous && { ...previous, job, state: "stopped", saved: jobProgress(job).saved, error: undefined });
    } catch (error) {
      if (current.current === controller) setProgress(previous => previous && {
        ...previous, state: "running", error: error instanceof Error ? error.message : "取消失败，请稍后重试。",
      });
    }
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
  const limit = Math.max(1, Math.min(40, Math.trunc(props.perTaskLimit ?? 40)));
  const eligible = all.filter(item => !item.issue);
  const ready = eligible.slice(0, limit);
  const showPreview = scope === "line" || props.showBatchPreview !== false;
  const existing = all.filter(item => item.existing).length;
  const skipped = all.filter(item => item.issue && !item.existing);
  const active = progress?.state === "running" || progress?.state === "stopping";
  const done = progress?.state === "done";
  const queue = progress?.queue ?? ready;
  const saved = progress?.saved ?? 0;
  const jobState = progress?.job && jobProgress(progress.job);
  // A replay of a failed browser save reuses its Blob and has no new cloud cost.
  const pending = jobState ? queue.filter(entry => jobState.pending.some(line => line.lineId === entry.line.key))
    : queue.slice(saved + (unsaved.current ? 1 : 0));
  const item = jobState ? pending[0] : queue[saved] ?? (!progress ? all[0] : undefined);
  const characters = pending.reduce((total, entry) => total + bailianBillableCharacters(entry.line.text), 0);

  async function runEpisode() {
    if (current.current || !props.available || !queue.length || progress?.blocked) return;
    const controller = new AbortController();
    current.current = controller;
    const previousId = jobRef.current;
    const jobId = previousId ?? crypto.randomUUID();
    const sessionFetch = withSession(globalThis.fetch.bind(globalThis));
    const root = `/api/v1/projects/${encodeURIComponent(props.projectId)}`;
    const options = { signal: controller.signal, credentials: "same-origin", cache: "no-store" } as const;
    const validate = async (response: Response): Promise<DubbingJob> => {
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error?.message || "未能读取配音任务，请刷新查看。");
      if (body?.id !== jobId || !isEpisodeJob(body, props.line.episodeId)
        || body.lines.length !== queue.length || !queue.every(entry => body.lines.some((line: DubbingJob["lines"][number]) => line.lineId === entry.line.key))) {
        throw new Error("配音任务与当前集或台词不符，请刷新查看。");
      }
      return body;
    };
    const read = () => sessionFetch(`${root}/dubbing-jobs/${jobId}`, {
      ...options, method: "GET", headers: { Accept: "application/json" },
    }).then(validate);
    let poll: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    async function watch() {
      const job = await read().catch(() => null);
      if (current.current !== controller || settled) return;
      if (job) setProgress(previous => previous && { ...previous, job, saved: jobProgress(job).saved });
      poll = setTimeout(watch, 1000);
    }
    try {
      // Always consult the original job. Never turn a failed resume into a second paid creation.
      const previous = previousId ? await read() : null;
      if (current.current !== controller || previousId !== jobRef.current) return;
      if (previous && jobProgress(previous).active) throw new Error("任务仍在执行，没有再次开始。");
      if ((previous ? jobProgress(previous).pending.length : queue.length) > limit) {
        throw new Error(`单次任务最多 ${limit} 句，请重新核对配音范围。`);
      }
      const confirmed = previous ? confirmJobResume(previous, props.showBatchPreview) : !props.local;
      if (confirmed === null) return;
      jobRef.current = jobId;
      setProgress({ state: "running", queue, saved, job: previous ?? undefined });
      const request = sessionFetch(previous ? `${root}/dubbing-jobs/${jobId}/resume` : `${root}/dubbing-jobs`, {
        ...options, method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(previous ? { confirmed } : {
          idempotencyKey: jobId, confirmed,
          lines: queue.map(entry => ({
            lineId: entry.line.key, text: entry.line.text, voiceId: entry.settings.voiceId, speed: entry.settings.speed,
            ...(props.local ? {} : { instruction: entry.settings.instruction?.trim() || undefined }),
            characterId: entry.line.speakerId, episodeId: entry.line.episodeId, shotId: entry.line.shotRevisionId,
          })),
        }),
      });
      poll = setTimeout(watch, 500);
      const job = await validate(await request);
      settled = true;
      const result = jobProgress(job);
      if (result.active) throw new Error("任务仍在执行，请刷新查看进度。");
      for (const entry of queue) {
        const line = job.lines.find(item => item.lineId === entry.line.key && item.status === "done");
        if (current.current !== controller) return;
        if (!line?.takeId || downloaded.current.has(line.takeId)) continue;
        const audio = await sessionFetch(`${root}/dubbing-takes/${encodeURIComponent(line.takeId)}`, {
          ...options, method: "GET", headers: { Accept: "audio/wav" },
        });
        if (!audio.ok) throw new Error("录音已保存，请刷新页面重新下载。");
        const blob = await audio.blob();
        if (current.current !== controller) return;
        await latest.current.onGenerated(entry.line, blob, {
          engine: job.engine, model: job.model, voiceId: line.voiceId ?? entry.settings.voiceId,
          voiceName: entry.settings.voiceName, speed: line.speed ?? entry.settings.speed,
        }, line.takeId);
        downloaded.current.add(line.takeId);
      }
      if (current.current === controller) {
        setProgress({
          state: job.status === "done" ? "done" : job.status === "cancelled" ? "stopped" : "failed",
          queue, job, saved: result.saved, error: result.failed,
        });
        if (job.status === "done") latest.current.onChanged?.();
      }
    } catch (error) {
      if (current.current !== controller) return;
      setProgress(previous => ({ ...previous, queue, saved: previous?.saved ?? saved, state: "failed",
        error: error instanceof Error ? error.message : "配音任务没有完成。" }));
    } finally {
      settled = true;
      clearTimeout(poll);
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
          voiceId: settings.voiceId, text: line.text, speed: settings.speed, instruction: props.local ? undefined : settings.instruction, confirmed: true,
        }, controller.signal);
        if (controller.signal.aborted) break;
        if (changed()) throw new Error("台词、音色或录音已变化，请关闭后重新核对。");
        // Let an in-flight save finish before stopping. A failed save retries this Blob without synthesizing it twice.
        submitted = false;
        unsaved.current = blob;
        await latest.current.onGenerated(line, blob, {
          engine: props.local ? "kokoro" : "bailian", model: props.local ? KOKORO_MODEL : BAILIAN_TTS_MODEL,
          voiceId: settings.voiceId, voiceName: settings.voiceName, speed: settings.speed,
        });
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
              if (scope !== value) {
                unsaved.current = null; jobRef.current = null; downloaded.current.clear();
                setProgress(null); setScope(value);
              }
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
            {eligible.length > limit && <p>单次任务最多 {limit} 句。本次生成前 {limit} 句，剩余 {eligible.length - limit} 句请下一批生成。</p>}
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
        {active && <p>停止后不会再提交后续台词。{!props.local && "已提交的请求仍可能计费。"}</p>}
        {progress?.job && !active && !done && jobState && <p>原任务引擎 {progress.job.engine === "kokoro" ? "Kokoro" : "阿里云百炼"} · {progress.job.model}，待发送 {jobState.pending.length} 句。
          {jobState.recover > 0 && `另有 ${jobState.recover} 句只恢复录音，不再次计费。`}</p>}
        {progress?.uncertain && <p className={styles.warning}>上次请求可能已计费，请先核对百炼账单。</p>}
        {!active && !done && pending.length > 0 && !progress?.blocked && ((progress?.job ? progress.job.engine === "kokoro" : props.local)
          ? <p>本地 Kokoro 合成，不产生阿里云百炼语音费用。表演指导只保存在本机，不会传给合成器。</p>
          : <div className={styles.quote}>
          {showPreview && <p className={styles.price}><span>台词共 {characters} 个计费字符</span><strong>预计费用 {bailianPriceLabel(characters)}</strong></p>}
          <p>确认后将台词和表演指令发送至阿里云百炼。会员每句使用 1 次配音额度。</p>
          {showPreview ? <p>{BAILIAN_PRICE_NOTE}</p> : <p>批量费用预览已关闭。点击开始生成即确认承担百炼配音费用。</p>}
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
