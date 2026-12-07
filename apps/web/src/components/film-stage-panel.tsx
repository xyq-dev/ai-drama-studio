"use client";

import { useEffect, useState } from "react";
import {
  FILM_STAGES, FILM_STAGE_LABELS,
  type FilmArtifact, type FilmProductionRun, type FilmStage,
} from "@ai-drama/contracts";
import { buildFilmScreenplayRevision, filmCharacterNames, filmScreenplayEditError, isFilmScreenplay, readFilmScreenplay, restoreFilmScreenplayDraft, type FilmScreenplayContent } from "../lib/film-screenplay-edit";
import { filmReworkTarget } from "../lib/film-rework-scope";
import { FilmScreenplayEditor } from "./film-screenplay-editor";
import styles from "./film-production.module.css";

const STAGE_STATE = { pending: "尚未开始", running: "正在制作", complete: "已完成", skipped: "按需跳过", blocked: "需要处理" };
export const FILM_RUN_LABELS: Record<FilmProductionRun["state"], string> = {
  READY: "准备开始", RUNNING: "正在创作", PAUSED: "已暂停", NEEDS_ATTENTION: "需要处理",
  WAITING_EXTERNAL_VIDEO: "等待视频回传", POSTPROCESSING: "正在后期制作", PREVIEW_READY: "候选成片就绪", CANCELED: "已取消", FAILED: "制作未完成",
};
const ACCEPTANCE = { generated: "候选版本", validated: "检查通过", policy_accepted: "按策略采用", human_approved: "人工采用" };
const LABELS: Record<string, string> = { title: "标题", body: "正文", text: "内容", logline: "一句话梗概", synopsis: "故事概念", description: "说明", name: "名称", identity: "人物身份", goal: "目标", motivation: "动机", conflict: "冲突", arc: "变化", characters: "角色", episodes: "集数", scenes: "场次", beats: "表演节拍", assets: "资产", locations: "场地", props: "道具", rules: "世界规则", episodeNo: "集", sceneId: "场次", action: "可拍动作", dialogue: "对白", ending: "结局", knowledge: "知识边界", durationMs: "计划时长（毫秒）" };

function readable(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item, index) => `${depth > 2 ? "" : `${index + 1}. `}${readable(item, depth + 1)}`).join("\n\n");
  if (value && typeof value === "object") return Object.entries(value).filter(([key]) => !["schema", "contentHash", "dependencies", "sourceHash"].includes(key)).map(([key, item]) => `${LABELS[key] ?? key}：${readable(item, depth + 1)}`).join("\n");
  return "";
}
export function filmArtifactText(artifact: FilmArtifact): string {
  return typeof artifact.content.body === "string" ? artifact.content.body : typeof artifact.content.text === "string" ? artifact.content.text : readable(artifact.content);
}
const artifactDraftKey = (runId: string, artifactId: string) => `ads-workbench-draft:film:artifact:${runId}:${artifactId}`;

export function FilmStageStrip({ run, selected, onSelect }: { run: FilmProductionRun | null; selected: FilmStage; onSelect: (stage: FilmStage) => void }) {
  return <nav className={styles.stageStrip} aria-label="八个创作阶段">
    {FILM_STAGES.map((key, index) => {
      const stage = run?.stages.find((s) => s.key === key);
      return <button type="button" className={styles.stage} key={key} disabled={!run} aria-current={run && selected === key ? "step" : undefined} onClick={() => onSelect(key)}>
        <span className={styles.stageNumber} aria-hidden="true">{stage?.state === "complete" ? "✓" : index + 1}</span><span className={styles.stageText}><strong>{FILM_STAGE_LABELS[key]}</strong><small>{stage ? STAGE_STATE[stage.state] : key === "worldbuilding" ? "按需开启" : "待开始"}</small></span>
      </button>;
    })}
  </nav>;
}

export function FilmStagePanel({ run, selected, onSelect, busy, onAccept, onEdit, onRework }: {
  run: FilmProductionRun; selected: FilmStage; onSelect: (stage: FilmStage) => void; busy: boolean;
  onAccept: (artifact: FilmArtifact) => Promise<boolean>;
  onEdit: (artifact: FilmArtifact, content: Record<string, unknown>) => Promise<boolean>;
  onRework: (stage: FilmStage, instruction: string, artifact: FilmArtifact | null) => Promise<boolean>;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [screenplayDraft, setScreenplayDraft] = useState<FilmScreenplayContent | null>(null);
  const [legacyDraft, setLegacyDraft] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const artifacts = run.artifacts.filter((a) => a.stage === selected && a.kind !== "configuration").sort((a, b) => b.revisionNo - a.revisionNo || b.createdAt.localeCompare(a.createdAt));
  const artifact = artifacts.find((a) => a.id === chosen) ?? artifacts[0] ?? null;
  const reworkTarget = filmReworkTarget(run, selected, artifact);
  const original = artifact ? filmArtifactText(artifact) : "";
  const screenplayKind = !!artifact && isFilmScreenplay(artifact);
  const screenplay = screenplayKind ? readFilmScreenplay(artifact!.content) : null;
  const authorOriginal = !!artifact && (artifact.source === "author" || artifact.kind === "author_script");
  const canEdit = !!artifact && !authorOriginal && (screenplayKind ? !!screenplay : typeof artifact.content.body === "string" || typeof artifact.content.text === "string");
  const names = filmCharacterNames(run);
  const changed = screenplayKind ? !!screenplay && !!screenplayDraft && JSON.stringify(screenplay.scenes) !== JSON.stringify(screenplayDraft.scenes) : text !== original && !!text.trim();
  const draftError = screenplayDraft ? filmScreenplayEditError(screenplayDraft, names) : null;
  useEffect(() => { setChosen(null); setEditing(false); setInstruction(""); setNotice(null); }, [selected]);
  useEffect(() => {
    setEditing(false); setText(original); setNotice(null); setLegacyDraft(null);
    setScreenplayDraft(screenplay ? structuredClone(screenplay) : null);
    if (!artifact || !canEdit) return;
    try {
      const raw = window.sessionStorage.getItem(artifactDraftKey(run.id, artifact.id));
      const draft = raw ? JSON.parse(raw) as { baselineHash?: string; text?: string; format?: string; scenes?: unknown } : null;
      if (draft?.baselineHash === artifact.contentHash) {
        const recovered = screenplay && draft.format === "screenplay-scenes-v1" ? restoreFilmScreenplayDraft(screenplay, draft.scenes) : null;
        if (recovered && JSON.stringify(recovered.scenes) !== JSON.stringify(screenplay!.scenes)) {
          setScreenplayDraft(recovered); setEditing(true); setNotice("已恢复此版本尚未保存的场次修改。");
        } else if (typeof draft.text === "string" && draft.text !== original) {
          if (screenplay) { setLegacyDraft(draft.text); setNotice("旧版正文草稿已保留，请将改动填入对应场次后保存。"); }
          else { setText(draft.text); setNotice("已恢复此版本尚未保存的修改。"); }
          setEditing(true);
        }
      }
    } catch { /* Reading a draft is optional; live input remains editable. */ }
  }, [artifact?.id, artifact?.contentHash, original, run.id, canEdit]);
  function changeText(value: string) {
    setText(value);
    if (!artifact) return;
    try { window.sessionStorage.setItem(artifactDraftKey(run.id, artifact.id), JSON.stringify({ baselineHash: artifact.contentHash, text: value })); }
    catch { setNotice("浏览器无法暂存草稿，请在离开前保存。"); }
  }
  function changeScreenplay(value: FilmScreenplayContent) {
    setScreenplayDraft(value);
    if (!artifact) return;
    try { window.sessionStorage.setItem(artifactDraftKey(run.id, artifact.id), JSON.stringify({ baselineHash: artifact.contentHash, format: "screenplay-scenes-v1", scenes: value.scenes })); }
    catch { setNotice("浏览器无法暂存草稿，请在离开前保存。"); }
  }
  async function save() {
    if (!artifact || !canEdit || !changed || draftError) return;
    const next = screenplayKind && screenplayDraft ? buildFilmScreenplayRevision(screenplayDraft, names)
      : { ...artifact.content, [typeof artifact.content.body === "string" ? "body" : "text"]: text };
    if (await onEdit(artifact, next)) {
      try { window.sessionStorage.removeItem(artifactDraftKey(run.id, artifact.id)); } catch { /* successful server save is authoritative */ }
      setEditing(false); setChosen(null); setNotice("已保存新候选。检查通过并采用后，下游才会使用这个版本。");
    }
  }
  return <>
    <FilmStageStrip run={run} selected={selected} onSelect={onSelect} />
    <div className={styles.flowLayout}>
      <div>
        <section className={styles.card} aria-labelledby="film-artifact-title">
          <div className={styles.cardHeader}><div><h2 id="film-artifact-title">{FILM_STAGE_LABELS[selected]}</h2><p className={`${styles.muted} ${styles.small}`}>当前成果与来源版本</p></div>
            {artifact ? <div className={styles.actions}><span className={`${styles.badge} ${artifact.stale ? styles.warning : artifact.current ? styles.success : ""}`}>{artifact.stale ? "来源已更新" : ACCEPTANCE[artifact.acceptance]}</span><span className={styles.badge}>v{artifact.revisionNo}</span></div> : null}
          </div>
          {artifacts.length > 1 ? <label className={styles.field} style={{ marginBottom: 16 }}>查看版本<select value={artifact?.id ?? ""} onChange={(event) => setChosen(event.target.value)}>{artifacts.map((a) => <option key={a.id} value={a.id}>{a.key} · v{a.revisionNo} · {a.stale ? "已失效" : ACCEPTANCE[a.acceptance]}{a.current ? " · 当前采用" : ""}</option>)}</select></label> : null}
          {artifact ? <>
            {authorOriginal ? <p className={styles.notice}>{reworkTarget ? "作者原稿已完整保留。修改将通过下方意见生成独立候选版本。" : "作者原稿已完整保留，仅供查阅。请在有明确集、场范围的编剧成果中生成独立候选版本。"}</p> : null}
            {screenplayKind && !screenplay && !authorOriginal ? <p className={styles.notice}>此版本缺少可编辑的完整场次结构，暂不能直接修改正文。</p> : null}
            {editing && screenplayDraft ? <FilmScreenplayEditor key={artifact.id} value={screenplayDraft} names={names} busy={busy} onChange={changeScreenplay} />
              : editing && !screenplayKind ? <label className={styles.field}>编辑正文<textarea className={styles.editor} aria-label="编辑剧本正文" value={text} maxLength={120000} onChange={(event) => changeText(event.target.value)} disabled={busy} /></label>
                : <div className={styles.prose} data-testid="film-artifact-body">{original}</div>}
            {legacyDraft ? <details style={{ marginTop: 16 }}><summary>查看旧版正文草稿</summary><pre className={styles.prose}>{legacyDraft}</pre></details> : null}
            {editing && draftError ? <p className={styles.error} role="alert" style={{ marginTop: 16 }}>{draftError}</p> : null}
            {notice ? <p className={`${styles.muted} ${styles.small}`} role="status">{notice}</p> : null}
            <div className={styles.actions} style={{ marginTop: 20 }}>
              {canEdit ? editing ? <button type="button" className={styles.primary} disabled={busy || !changed || !!draftError} onClick={() => { void save(); }}>保存新候选</button> : <button type="button" className={styles.secondary} disabled={busy} onClick={() => { setChosen(artifact.id); setEditing(true); }}>编辑正文</button> : null}
              {!artifact.current && !artifact.stale ? <button type="button" className={editing ? styles.secondary : styles.primary} disabled={busy || editing || artifact.validation.status !== "passed"} onClick={() => { void onAccept(artifact); }}>采用此版本</button> : null}
              {artifact.validation.status !== "passed" ? <span className={`${styles.badge} ${styles.warning}`}>{artifact.validation.status === "failed" ? "检查未通过，暂不可采用" : "待检查"}</span> : null}
            </div>
          </> : <div className={styles.empty}><span className={styles.emptyIcon} aria-hidden="true">✦</span><h3>{run.stages.find((s) => s.key === selected)?.state === "skipped" ? "本次不需要独立世界观" : "等待这一阶段的成果"}</h3><p>流程推进后，版本化正文与检查结果会显示在这里。</p></div>}
        </section>
        <section className={styles.card} aria-labelledby="film-rework-title"><h2 id="film-rework-title">按意见重做</h2><p className={`${styles.muted} ${styles.small}`}>{reworkTarget?.projectWide
          ? `此成果由本任务全部 ${reworkTarget.scope.episodeNos.length} 集共用，将生成新候选并保留历史版本。调用计入本次预算。`
          : artifact && !reworkTarget ? "此成果缺少可定位的集、场或镜头范围，暂不能重做。"
            : "仅处理当前成果绑定的范围，生成新候选并保留历史版本。调用计入本次预算。"}</p>
          <label className={styles.field}>修改意见<textarea rows={3} maxLength={12000} value={instruction} onChange={(event) => setInstruction(event.target.value)} disabled={busy} placeholder="例如：保留剧情和结局，让这一场的对白更克制。" /></label>
          <div className={styles.actions} style={{ marginTop: 16 }}><button type="button" className={styles.secondary} disabled={busy || !instruction.trim() || !reworkTarget} onClick={() => { void onRework(selected, instruction.trim(), artifact).then((ok) => { if (ok) setInstruction(""); }); }}>{reworkTarget?.projectWide ? `重做全部 ${reworkTarget.scope.episodeNos.length} 集的${FILM_STAGE_LABELS[selected]}` : "按意见重做本阶段"}</button></div>
        </section>
      </div>
      <aside>
        <section className={styles.card}><h2>当前制作状态</h2><dl className={styles.statList}><div><dt>任务</dt><dd>{FILM_RUN_LABELS[run.state]}</dd></div><div><dt>已记录调用</dt><dd>{run.callsUsed} / {run.input.policy.maxCalls}</dd></div><div><dt>费用上限</dt><dd>{run.input.policy.maximumAmount ? `${run.input.policy.currency} ${run.input.policy.maximumAmount}` : "未设置"}</dd></div><div><dt>画幅</dt><dd>{run.input.settings.aspectRatio}</dd></div><div><dt>目标时长</dt><dd>{run.input.settings.episodeSeconds} 秒 / 集</dd></div></dl></section>
        <section className={styles.card}><h2>版本检查</h2>{artifact ? <><p className={`${styles.muted} ${styles.small}`}>版本 {artifact.revisionNo} · {artifact.dependencies.length} 项来源依赖</p>{artifact.validation.checks.length ? <ul className={styles.eventList}>{artifact.validation.checks.map((check, i) => <li key={`${check.code}:${i}`}><span className={`${styles.badge} ${check.passed ? styles.success : styles.warning}`}>{check.passed ? "通过" : "待处理"}</span><p className={styles.small} style={{ margin: "6px 0 0" }}>{check.message}</p></li>)}</ul> : <p className={styles.muted}>尚无检查记录。</p>}</> : <p className={styles.muted}>此阶段尚未产生候选。</p>}</section>
        {run.calls.some((call) => call.state === "unknown") ? <section className={`${styles.card} ${styles.notice}`}><h3>调用结果待核实</h3><p>原调用结果尚未确认，已暂停后续生成；核实回执前不会重复发送。</p></section> : null}
      </aside>
    </div>
  </>;
}
