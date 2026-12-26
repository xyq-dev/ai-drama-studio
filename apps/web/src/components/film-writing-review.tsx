"use client";

import { useRef, useState } from "react";
import {
  AUTO_REVIEW_DIMENSION_LABELS, autoCreationHasBudget, type AutoBible, type AutoCreationRunView, type AutoEpisode, type AutoOutline,
} from "@ai-drama/contracts";
import { autoErrorText, autoHeadline, stageOf, writingCallCount } from "../lib/auto-creation-client";
import type { FilmWritingEpisode } from "../lib/film-writing-plan";
import { writingReview } from "../lib/film-writing-review";
import { AutoEpisodeList } from "./auto-episode-list";
import { AutoViewerChecks } from "./auto-viewer-checks";
import { BoardIcon } from "./board-navigation";
import { CreatorShell } from "./creator-shell";
import { FilmWritingPlanSection } from "./film-writing-plan";
import { ReviewHeader } from "./film-writing-review-header";
import { useFilmRevision } from "./film-writing-revision";
import css from "./film-writing-review.module.css";
import ui from "./film-production.module.css";

function Scene({ scene, bible, evidence }: {
  scene: AutoEpisode["scenes"][number]; bible: AutoBible; evidence?: string;
}) {
  const place = bible.locations.find(item => item.id === scene.locationId);
  const rain = /雨/u.test(scene.timeOfDay + scene.sound + scene.action);
  return <>
    {rain && <figure className={css.sample}>
      <img src="/design/auto-film/rain-cabin.webp" alt="" />
      <figcaption>雨夜氛围示例</figcaption>
    </figure>}
    <div className={css.place}>
      <h2>{place?.name ?? scene.locationId}</h2>
      <span>{place && (place.intExt === "EXT" ? "外景 · " : "内景 · ")}{scene.timeOfDay}</span>
      <span className={css.duration}>
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="12" cy="12" r="10" /><path d="M12 6v6l5 3" />
        </svg>{scene.shots.reduce((sum, item) => sum + item.seconds, 0)} 秒
      </span>
    </div>
    <div className={css.lines}>
      <p data-mark={!!evidence && scene.action.includes(evidence)}>{scene.action}</p>
      {scene.dialogue.map((line, i) => <p key={i} data-mark={!!evidence && line.line.includes(evidence)}>
        <strong>{bible.characters.find(c => c.id === line.characterId)?.name ?? line.characterId}</strong>
        {line.delivery && `（${line.delivery}）`}<br />{line.line}
      </p>)}
      {scene.sound && <p className={css.sound}>【声音】{scene.sound}</p>}
    </div>
  </>;
}

type Props = {
  title: string; run: AutoCreationRunView; plans: FilmWritingEpisode[];
  onFlow: () => void; refresh: (run: AutoCreationRunView) => void;
  onContinue?: (script: string, episodeNo: number) => void;
};

export function FilmWritingReview({ run, title, plans, onFlow, onContinue, refresh }: Props) {
  const revision = useFilmRevision(run, refresh);
  const [episode, setEpisode] = useState(() => plans.find(item => item.episodeNo === revision.pendingEpisode)?.episodeNo ?? plans[0]!.episodeNo);
  const [sceneNo, setSceneNo] = useState<number>();
  const [selected, setSelected] = useState("");
  const [kept, setKept] = useState(false);
  const [includeLine, setIncludeLine] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [editing, setEditing] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const plan = plans.find(item => item.episodeNo === episode) ?? plans[0]!;
  const bible = stageOf(run, "bible")!.output as AutoBible;
  const { scenes, findings, review, changes, reviewRound } = writingReview(run, plan);
  const current = findings.find(item => item.id === selected) ?? findings[0];
  const scene = scenes.find(item => item.sceneNo === (sceneNo ?? current?.sceneNo)) ?? scenes[0]!;
  const shot = plan.shots.find(item => item.scene === scene)!;
  const character = plan.characters.find(c => scene.characterIds.includes(c.id)) ?? plan.characters[0];
  const related = current && !current.dialogue ? findings.find(item =>
    item.dialogue && item.sceneNo === (current.sceneNo ?? scene.sceneNo) && item.selectable) : undefined;
  const linkedScene = current?.sceneNo ?? related?.sceneNo;
  const canEdit = revision.allowed && !!review;
  const apply = canEdit && !!current?.selectable;
  const target = current?.target === "bible" ? "故事设定" : current?.target === "outline" ? "分集大纲" : `第 ${episode} 集`;
  const passed = run.quality === "passed";
  const version = reviewRound && reviewRound > 1 ? "复审" : "检查";
  const custom = instruction.trim();

  function chooseFinding(id: string) {
    revision.reset();
    setSelected(id);
    setSceneNo(undefined);
    setKept(false);
    setIncludeLine(false);
  }
  function chooseEpisode(no: number) {
    if (revision.locked) return;
    chooseFinding("");
    setEpisode(no);
    setInstruction("");
    setEditing(false);
  }
  function edit() {
    setKept(false);
    setEditing(true);
    window.requestAnimationFrame(() => editor.current?.focus());
  }
  function preview() {
    const findingIds = apply ? [current.id] : [];
    if (includeLine && related) findingIds.push(related.id);
    void revision.preview({ episodeNumber: plan.episodeNo, findingIds, instruction: custom });
  }

  return <CreatorShell navigationMode="top" workbenchHeader={<ReviewHeader run={run} title={title} onFlow={onFlow}
    episode={episode} shot={shot.number} character={character?.id} bible={bible} />}>
    <main className={css.page} data-testid="film-production-workspace">
      <header className={css.title}>
        {plans.length > 1 ? <select aria-label="审稿选集" value={episode} disabled={revision.locked}
          onChange={e => chooseEpisode(Number(e.target.value))}>
          {plans.map(item => <option key={item.episodeNo} value={item.episodeNo}>第 {item.episodeNo} 集</option>)}
        </select> : <span>第 {episode} 集<BoardIcon name="right" size={16} /></span>}
        <h1>{plan.title}</h1>
        <span className={css.stats}>{plan.sceneCount} 场 · {plan.shots.length} 镜 · {plan.seconds} 秒</span>
        <a className={css.jump} href="#story-check">剧情检查<BoardIcon name="down" size={15} /></a>
      </header>
      {run.storyUpdateConflict || run.errorCode === "story_update_conflict" || run.storySave === "conflict" ?
        <p role="alert" className={ui.notice}>作品已有其他改动。以下是本次编剧稿，未覆盖作品里已保存的内容。</p>
        : run.errorCode && <p role="alert" className={ui.notice}>{autoErrorText(run.errorCode) || "编剧记录有异常，请核对当前稿。"}</p>}
      <div className={css.spread}>
        <section className={css.card} aria-label="分场剧本">
          <div className={css.scenes}>
            <div role="group" aria-label="选择分场">
              {scenes.map(item => <button type="button" key={item.sceneNo} aria-pressed={item === scene} disabled={revision.locked}
                onClick={() => { revision.reset(); setIncludeLine(false); setSceneNo(item.sceneNo); }}>第 {item.sceneNo} 场</button>)}
            </div>
            {canEdit && <button type="button" className={css.edit} disabled={revision.locked} onClick={edit}>
              <BoardIcon name="edit" size={18} />写意见
            </button>}
          </div>
          <Scene scene={scene} bible={bible} evidence={current?.dialogue ? current.evidence : related?.evidence ?? current?.evidence} />
        </section>
        <section id="story-check" className={`${css.card} ${css.check}`} aria-labelledby="check-title">
          <div className={css.row}>
            <h2 id="check-title"><BoardIcon name="spark" size={25} />AI 剧情检查</h2>
            <span className={passed ? css.pass : css.status}>
              {passed ? `${version}通过` : run.quality === "needs_work" ? "待修订" : "待检查"}
            </span>
          </div>
          {current ? <>
            <div role="group" aria-label="审阅意见" className={css.findings}>
              {findings.map(item => <button key={item.id} type="button" aria-pressed={item === current} disabled={revision.locked}
                onClick={() => chooseFinding(item.id)}>
                {item.label}{findings.filter(f => f.label === item.label).length > 1 ? ` · ${item.id}` : ""}
              </button>)}
            </div>
            <div className={css.problem}>
              <h3>{current.problem}</h3>
              <p>{target}{linkedScene && ` · 第 ${linkedScene} 场`}{current.target === "bible" && " · 改稿时同步核对大纲和正文"}</p>
            </div>
            {current.evidence && <div className={css.before}><strong>{current.target === "bible" ? "原设定" : "原文"}</strong>
              <p>{current.evidence}</p></div>}
            {current.suggestion && <div className={css.after}><strong>建议修改</strong><p>{current.suggestion}</p></div>}
            {apply && !kept && related && <label className={css.sync}>
              <input type="checkbox" checked={includeLine} disabled={revision.locked}
                onChange={e => { revision.reset(); setIncludeLine(e.target.checked); }} />
              <span><strong>同步修改台词</strong><br />{related.suggestion}</span>
            </label>}
          </> : <>
            <h3>{passed && review ? "本集没有待修改项" : "本集暂时没有可采用的意见"}</h3>
            {changes.length > 0 && <div className={css.after}>
              <strong>本集改动</strong>
              {changes.map(({ change }, i) => <p key={i}>{change}</p>)}
            </div>}
            {!!review?.dimensions.length && <details>
              <summary>查看 {review.dimensions.length} 项检查结果</summary>
              {review.dimensions.map(item => <p className={css.assessment} key={item.key}>
                <strong>{AUTO_REVIEW_DIMENSION_LABELS[item.key]}</strong>{item.assessment}
              </p>)}
            </details>}
          </>}
          {canEdit && !kept && (editing || instruction || !apply) && <label className={css.editor}>
            修改说明
            <textarea rows={3} ref={editor} value={instruction} maxLength={2000} disabled={revision.locked}
              placeholder="写下希望保留或修改的情节、场次和台词" onChange={e => { revision.reset(); setInstruction(e.target.value); }} />
          </label>}
          {revision.receipt}
          {canEdit && !revision.checking && (kept ? <div className={css.row} role="status">
            <span>已保留当前稿，未发起修改。</span>
            <button type="button" className={ui.textButton} onClick={() => setKept(false)}>重新考虑</button>
          </div> : <div className={css.submit}>
            <div className={css.actions}>
              <button type="button" disabled={revision.busy} onClick={() => { revision.reset(); setKept(true); }}>保留原稿</button>
              <button type="button" className={css.primary} disabled={revision.busy || (!apply && !custom)} onClick={preview}>
                {revision.busy ? "正在核对次数…" : apply ? "采用修改并复审" : "按意见修改并复审"}
              </button>
            </div>
            <p>原稿自动保留，确认调用次数后开始修改</p>
          </div>)}
          {!canEdit && !revision.checking && <p className={css.limit}>
            {run.budget && run.revisionRoundsUsed >= run.budget.revisionRounds ? "本次修改轮次已用完。" :
              !autoCreationHasBudget(run.callCap, run.callsUsed, 2) ? "剩余调用次数不足以修改并复审。" : "本次记录仅供查看。"}
            可导出剧本手动编辑。
          </p>}
          <AutoViewerChecks checks={review?.viewerChecks} />
        </section>
      </div>
      <details className={css.summary}>
        <summary>{autoHeadline(run)} · {writingCallCount(run)} · 查看全稿</summary>
        <AutoEpisodeList run={run} bible={bible} outline={stageOf(run, "outline")?.output as AutoOutline | undefined} />
      </details>
      <FilmWritingPlanSection run={run} plans={plans} selected={episode} setSelected={chooseEpisode} onContinue={onContinue} />
    </main>
  </CreatorShell>;
}
