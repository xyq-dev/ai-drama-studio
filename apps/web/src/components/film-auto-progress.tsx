"use client";

import { useState, type ReactNode } from "react";
import { filmBudgetSchema, type FilmProductionOptions, type FilmProductionRun, type FilmMediaView } from "@ai-drama/contracts";
import { filmCharacterNames, readFilmScreenplay } from "../lib/film-screenplay-edit";
import type { FilmProductionClient, FilmPendingRequest } from "../lib/film-production-client";
import { FilmAutoShell, FILM_STEPS, FilmIcon } from "./film-auto-shell";
import { FilmBudgetFields } from "./film-auto-start";
import { filmContentUrl, promptMatchesFrame } from "./film-shot-workspace";
import { FILM_RUN_LABELS } from "./film-stage-panel";
import styles from "./film-auto.module.css";

const headings = ["正在创作剧本", "正在为角色定妆", "正在绘制分镜", "正在编写提示词", "正在为角色配音", "正在合成视频"];
const accepted = (state?: string) => state === "policy_accepted" || state === "human_approved";

// The six visible steps are projections of the recorded stages and adopted artifacts.
// Time spent and the number of network polls never count as progress.
export function filmProgress(run: FilmProductionRun, media: FilmMediaView | null) {
  const valid = run.artifacts.filter(a => a.current && !a.stale && accepted(a.acceptance));
  const script = readFilmScreenplay(valid.find(a => a.kind === "screenplay")?.content ?? {});
  const names = filmCharacterNames(run);
  const shots = media?.runVersion === run.rowVersion ? media.shots : [];
  const lines = shots.length ? shots.flatMap(s => s.shot.dialogue) : script?.scenes.flatMap(s => s.dialogue) ?? [];
  const frames = shots.filter(s => s.state !== "stale" && accepted(s.frame?.acceptance));
  const prompts = frames.filter(promptMatchesFrame).length;
  const speeches = new Set(valid.filter(a => a.kind === "speech").map(a => a.content.lineId ?? a.key.slice("speech:".length)));
  const voiced = lines.filter(line => speeches.has(line.lineId)).length;
  const videos = shots.filter(s => s.video).length;
  const stage = run.currentStage;
  const complete = (key: string) => run.stages.some(s => s.key === key && s.state === "complete");
  let step = 0;
  if (complete("screenplay")) step = 1;
  if (step === 1 && complete("assets")) step = 2;
  if (step === 2 && ((shots.length && frames.length === shots.length) || complete("cinedance"))) step = 3;
  if (step === 3 && complete("cinedance")) step = 4;
  if (step === 4 && (stage === "postprocess" || run.state === "POSTPROCESSING") && (lines.length || shots.length) && voiced === lines.length) step = 5;
  if (run.state === "PREVIEW_READY") step = 6;
  const ratio = shots.length && step === 2 ? frames.length / shots.length
    : shots.length && step === 3 ? prompts / shots.length : lines.length && step === 4 ? voiced / lines.length : 0;
  const lineIndex = lines.findIndex(line => !speeches.has(line.lineId));
  const line = lines[lineIndex];
  const details = [
    script ? script.scenes.length + " 场 · " + lines.length + " 句对白" : "故事与剧本",
    Object.values(names).join("、") || "人物形象与场景",
    shots.length ? frames.length + " / " + shots.length + " 个镜头" : "逐镜绘制画面",
    shots.length ? prompts + " / " + shots.length + " 组视频提示词" : "依据分镜编写",
    lines.length ? "已配音 " + voiced + " / " + lines.length + " 句" : shots.length && complete("cinedance") ? "无对白" : "逐句生成语音",
    videos ? videos + " / " + shots.length + " 个视频镜头" : "配音完成后合成",
  ];
  return { step, ratio, details, frames, title: script?.title,
    caption: step === 4 && line ? (names[line.characterId] || line.characterId) + " · 第 " + (lineIndex + 1) + " 句「" + line.text + "」" : "" };
}

type Props = {
  run: FilmProductionRun; media: FilmMediaView | null; title: string; feedback: ReactNode;
  client: FilmProductionClient; submit: (request: FilmPendingRequest) => Promise<boolean>;
  config?: FilmProductionOptions["autoVideo"];
  busy: boolean; canGenerate: boolean; onOpen: () => void; onRefresh: () => void;
};

function BudgetChange({ run, submit, client, busy }: Pick<Props, "run" | "submit" | "client" | "busy">) {
  const limits = run.budgetRevisions?.at(-1) ?? run.input.policy;
  const [value, setValue] = useState({ amount: limits.maximumAmount ?? "", calls: String(limits.maxCalls) });
  const [error, setError] = useState("");
  function save() {
    const next = filmBudgetSchema.safeParse({ maximumAmount: value.amount, maxCalls: Number(value.calls), expectedVersion: run.rowVersion });
    if (!next.success || !/^\d+$/.test(value.calls) || Number(value.amount) <= 0) {
      setError("请核对费用和调用次数，最多可设置 1000 次。"); return;
    }
    void submit(client.budgetRequest(run, { maximumAmount: next.data.maximumAmount, maxCalls: next.data.maxCalls }));
  }
  return <details className={styles.adjust}>
    <summary>提高预算上限</summary>
    <FilmBudgetFields disabled={busy} value={value} onChange={v => { setValue(v); setError(""); }} />
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <button type="button" disabled={busy} onClick={save}>确认提高上限</button> 保存后需手动继续生成
  </details>;
}

export function FilmAutoProgress({ run, title, media, feedback, client, submit, busy, canGenerate, config, onOpen, onRefresh }: Props) {
  const [selected, setSelected] = useState("");
  const progress = filmProgress(run, media);
  const { step, details, frames } = progress;
  const previews = frames.filter(s => filmContentUrl(s.frame?.contentUrl));
  const current = previews.find(s => s.shot.shotId === selected) ?? previews.at(-1);
  const index = current ? previews.indexOf(current) : -1;
  const active = ["RUNNING", "READY", "POSTPROCESSING"].includes(run.state);
  const stopped = ["PAUSED", "NEEDS_ATTENTION"].includes(run.state);
  const limits = run.budgetRevisions?.at(-1) ?? run.input.policy;
  const unknown = run.calls.filter(c => c.state === "unknown");
  const blocked = unknown.some(c => !c.providerRequestId) || run.calls.some(c => c.state === "submitted");
  const waiting = stopped && run.blockers[0]?.code;
  const deferred = waiting === "FILM_AWAITING_TTS" || waiting === "FILM_AWAITING_VIDEO";
  const next = deferred && canGenerate && config && config.pauseBefore !== "tts"
    && !(waiting === "FILM_AWAITING_VIDEO" && config.pauseBefore === "video") ? config : null;
  const nextLabel = waiting === "FILM_AWAITING_VIDEO" ? "视频与合成" : next?.pauseBefore === "video" ? "配音" : "配音、视频与合成";
  const finalTitle = progress.title || title;
  return <FilmAutoShell><main className={styles.page} data-testid="film-auto-progress">
    <section className={styles.panel}>
      <div className={styles.head} role="status">
        <h1>{active ? headings[step] : FILM_RUN_LABELS[run.state]}</h1><span>{step} / 6 步完成</span>
      </div>
      <p className={styles.meta}>{finalTitle} / 第 1 集 · {run.input.settings.episodeSeconds} 秒 · 竖屏 9:16</p>
      <div role="progressbar" aria-label="制作进度" aria-valuenow={step} aria-valuemax={6} className={styles.meter}>
        {FILM_STEPS.map(([icon], i) => <span key={icon}><i style={{ width: (i < step ? 100 : i === step ? progress.ratio * 100 : 0) + "%" }} /></span>)}
      </div>
      <p className={styles.quote}>{active && progress.caption}</p>
      <ol className={styles.progress}>
        {FILM_STEPS.map(([icon, label], i) => <li key={icon} aria-current={i === step ? "step" : undefined}>
          <span className={styles.icon} data-kind={icon}><FilmIcon name={icon} size={20} /></span>
          <strong>{label}</strong><span>{details[i]}</span>
          <span className={styles.status} data-done={i < step}>
            <FilmIcon name={i < step ? "done" : active && i === step ? "loading" : "clock"} />
            {i < step ? "已完成" : i > step ? "待开始" : active ? "生成中" : FILM_RUN_LABELS[run.state]}</span>
        </li>)}
      </ol>
      {feedback}
      {unknown.length > 0 && <p role="alert" className={styles.error}>{blocked ? "上次调用结果未知，请先核实原回执，不能重复生成。" : "上次调用待核实，可查询原请求后继续生成。"}</p>}
      <p className={styles.reminder}><FilmIcon name="shield" />可离开页面，稍后在「我的作品」查看。已调用 {run.callsUsed} / {limits.maxCalls} 次，最高 ¥{limits.maximumAmount}</p>
      {deferred && <p className={styles.scope} role="status">{next
        ? `下一步将制作${nextLabel}，沿用本次总费用和调用上限。确认后可能产生费用。`
        : "已保存当前成果。下一环节配置就绪后，请刷新进度并确认继续。"}</p>}
      {stopped && canGenerate && !run.calls.some(c => ["reserved", "pending", "submitted", "unknown"].includes(c.state))
        && <BudgetChange key={run.budgetRevisions?.length ?? 0} run={run} submit={submit} client={client} busy={busy} />}
      <div className={styles.actions}>
        {active && <button type="button" disabled={busy} onClick={() => void submit(client.actionRequest(run, "pause"))}><FilmIcon name="pause" />暂停生成</button>}
        {next && <button type="button" disabled={busy || blocked || run.calls.some(c => ["reserved", "pending", "unknown"].includes(c.state))}
          onClick={() => void submit(client.continueMediaRequest(run, next.configVersion))}>确认继续{nextLabel}</button>}
        {stopped && !deferred && <button type="button" disabled={busy || !canGenerate || blocked} onClick={() => void submit(client.actionRequest(run, "resume"))}>
          {unknown.length ? "核实并继续生成" : "继续生成"}</button>}
        {(stopped || run.state === "WAITING_EXTERNAL_VIDEO") && <button type="button" disabled={busy} onClick={onRefresh}>刷新进度</button>}
        {stopped && <button type="button" disabled={busy} onClick={() => {
          if (window.confirm("取消本次生成？已完成的内容会保留，已发出的调用仍可能计费。")) void submit(client.actionRequest(run, "cancel"));
        }}>取消任务</button>}
        {run.artifacts.length ? <button type="button" onClick={onOpen}>进入工作台</button> : <span>完成后自动进入工作台</span>}
      </div>
    </section>
    <aside className={styles.still} aria-label="分镜预览">
      {current ? <>
        <img alt={current.shot.title} src={filmContentUrl(current.frame?.contentUrl)} />
        <span className={styles.tag}><FilmIcon name="picture" />分镜预览</span>
        <span className={styles.posterTitle}>{finalTitle}</span>
        <span className={styles.caption}>镜头 {String(index + 1).padStart(2, "0")} · {current.shot.title}</span>
        <div className={styles.thumbs}>{previews.map((s, i) =>
          <button type="button" key={s.shot.shotId} aria-label={"查看分镜 " + (i + 1)} aria-pressed={s === current}
            onClick={() => setSelected(s.shot.shotId)}><img alt="" loading="lazy" src={filmContentUrl(s.frame?.contentUrl)} /></button>)}</div>
      </> : <div className={styles.empty}><FilmIcon name="picture" size={36} />分镜生成后可在这里预览</div>}
    </aside>
  </main></FilmAutoShell>;
}
