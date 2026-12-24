"use client";

import { useMemo, useState } from "react";
import type { AutoCreationRunView } from "@ai-drama/contracts";
import { filmWritingPlans, WRITING_PLAN_NOTICE, type FilmWritingEpisode } from "../lib/film-writing-plan";
import { BoardIcon } from "./board-navigation";
import ui from "./film-production.module.css";
import styles from "./film-writing-plan.module.css";

type Props = { run: AutoCreationRunView; onContinue?: (script: string, episodeNo: number) => void };

function Prompt({ label, text }: { label: string; text: string }) {
  const [notice, setNotice] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(text); setNotice("已复制"); }
    catch { setNotice("未能复制，请手动选择文字。"); }
  }
  return <div>
    <div className={styles.row}>
      <h3>{label}</h3>
      {notice && <span role="status" className={ui.muted}>{notice}</span>}
      <button type="button" className={ui.textButton} aria-label={`复制${label}`} onClick={() => void copy()}>
        <BoardIcon name="copy" size={16} />复制
      </button>
    </div>
    <p className={styles.prompt}>{text}</p>
  </div>;
}

function Episode({ plan, run, onContinue }: Props & { plan: FilmWritingEpisode }) {
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState("");
  const current = plan.shots[selected] ?? plan.shots[0]!;
  const { scene, shot } = current;
  const board = `/projects/${run.projectId}/storyboard?writing=${run.runId}&episode=${plan.episodeNo}&shot=${current.number}`;
  const cast = plan.characters.filter(person => scene.characterIds.includes(person.id));
  function download() {
    setError("");
    try {
      const url = URL.createObjectURL(new Blob([plan.text], { type: "text/plain;charset=utf-8" }));
      const link = document.createElement("a");
      link.download = `红果-第${plan.episodeNo}集-文本制作包.txt`;
      link.href = url;
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      link.click();
    } catch { setError("未能导出，请检查浏览器下载权限后重试。"); }
  }
  return <>
    <div className={styles.row}>
      <strong>第 {plan.episodeNo} 集 · {plan.title}</strong>
      <span className={ui.muted}>{plan.sceneCount} 场 · {plan.shots.length} 镜 · 预计 {plan.seconds} 秒</span>
    </div>
    <div className={styles.strip} role="group" aria-label="文字分镜">
      {plan.shots.map((item, index) => <button type="button" key={item.number} className={ui.sceneButton}
        aria-pressed={current === item} onClick={() => setSelected(index)}>
        <strong>镜头 {item.number} · {item.shot.framing}</strong>
        <span>第 {item.scene.sceneNo} 场 · {item.shot.seconds} 秒</span>
      </button>)}
    </div>
    <div className={styles.details}>
      <div className={styles.scene}>
        <h3>镜头 {current.number} · {current.timing}</h3>
        <p>{shot.description}</p>
        <p className={ui.muted}>第 {scene.sceneNo} 场 · {current.location}</p>
        <p>{scene.action}</p>
        {current.dialogue.length > 0 && <>
          <h3>本场对白</h3>
          <p>{current.dialogue.join("\n")}</p>
        </>}
        {scene.sound && <p>【声音】{scene.sound}</p>}
        {plan.voices.length > 0 && <details>
          <summary>本集配音参考</summary>
          <p>{plan.voices.join("\n")}</p>
        </details>}
      </div>
      <div key={current.number}>
        <Prompt label="画面提示词" text={current.image} />
        <Prompt label="视频提示词" text={current.video} />
      </div>
    </div>
    {cast.length > 0 && <div className={styles.cast} role="group" aria-label="本场指定演员">
      <strong>指定演员</strong>
      {cast.map(({ id, name }) => <a key={id} className={ui.secondary}
        href={`${board}&character=${id}`} aria-label={`为${name}指定演员`}>{name}</a>)}
    </div>}
    <div className={ui.actions}>
      <a className={ui.primary} href={board}><BoardIcon name="image" size={17} />制作分镜图</a>
      <button type="button" className={ui.secondary} onClick={download}><BoardIcon name="download" size={17} />导出本集文本制作包</button>
      {onContinue && <button type="button" className={ui.secondary} onClick={() => onContinue(plan.script, plan.episodeNo)}>带入本集剧本继续制作</button>}
    </div>
    {error && <p role="alert" className={ui.error}>{error}</p>}
    <p className={ui.muted}>{onContinue
      ? "仅带入本集编剧稿。请在下一步核对正文和费用设置。"
      : "本次编剧稿已保留。可先整理分镜和演员，生成前再确认费用。"}</p>
  </>;
}

export function FilmWritingPlan({ run, onContinue }: Props) {
  const plans = useMemo(() => filmWritingPlans(run), [run]);
  const [selected, setSelected] = useState(1);
  return <FilmWritingPlanSection run={run} plans={plans} selected={selected} setSelected={setSelected} onContinue={onContinue} />;
}

export function FilmWritingPlanSection({ run, plans, selected, setSelected, onContinue }: Props & {
  plans: FilmWritingEpisode[]; selected: number; setSelected: (episode: number) => void;
}) {
  const plan = plans.find(item => item.episodeNo === selected) ?? plans[0];
  if (!plan) return null;
  return <section className={`${ui.card} ${styles.plan}`} aria-label="文本制作包">
    <div className={styles.row}>
      <h2>分镜与提示词草案</h2>
      {plans.length > 1 && <select className={ui.select} aria-label="制作包选集" value={plan.episodeNo}
        onChange={event => setSelected(Number(event.target.value))}>
        {plans.map(item => <option key={item.episodeNo} value={item.episodeNo}>第 {item.episodeNo} 集</option>)}
      </select>}
    </div>
    <p className={ui.muted}>{WRITING_PLAN_NOTICE} 不含后续手动修改。</p>
    {run.quality === "needs_work" && <p className={ui.notice}>本次编剧仍有待修改项，请先核对剧本。</p>}
    <Episode key={`${run.runId}-${plan.episodeNo}`} run={run} plan={plan} onContinue={onContinue} />
  </section>;
}
