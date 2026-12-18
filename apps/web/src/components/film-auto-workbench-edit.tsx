"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { filmShotPlanSchema, type FilmMediaShotView, type FilmProductionRun, type FilmShot } from "@ai-drama/contracts";
import type { FilmPendingRequest, FilmProductionClient } from "../lib/film-production-client";
import { buildFilmScreenplayRevision, filmScreenplayEditError } from "../lib/film-screenplay-edit";
import { lineTakes, reviseShots, type WorkbenchSources } from "../lib/film-auto-workbench";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BoardIcon } from "./board-navigation";
import { promptMatchesFrame } from "./film-shot-workspace";
import styles from "./film-auto-workbench.module.css";

export function WorkbenchDialog({ title, children, close, full = false, dirty = false }: {
  title: string; children: ReactNode; close: () => void; full?: boolean; dirty?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = () => { if (!dirty || window.confirm("放弃尚未保存的修改？")) close(); };
  useModalKeyboard(true, panel, dismiss);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return <div className={styles.veil}>
    <div role="dialog" aria-label={title} aria-modal="true" ref={panel} tabIndex={-1} className={full ? styles.full : styles.dialog}>
      <div className={styles.row}><h2>{title}</h2>
        <button type="button" aria-label="关闭" onClick={dismiss}><BoardIcon name="close" /></button></div>
      {children}
    </div>
  </div>;
}

export type EditMode = "script" | "addLine" | "shot" | "addShot" | "image" | "video";
const headings = { script: "编辑剧本", addLine: "添加台词", shot: "编辑镜头", addShot: "添加镜头", image: "编辑画面提示词", video: "编辑视频提示词" };
type EditProps = {
  mode: EditMode; run: FilmProductionRun; sources: WorkbenchSources; item: FilmMediaShotView; lineId?: string;
  busy: boolean; canGenerate: boolean; client: FilmProductionClient; submit: (request: FilmPendingRequest) => Promise<boolean>; close: () => void;
};

/** Keep the exact source/version opened by the user even if a background refresh arrives. */
export function WorkbenchEditor(props: EditProps) {
  const [{ mode, run, sources, item, lineId, client }] = useState(props);
  const { shot } = item;
  const script = sources.scripts.find(s => s.content.episodeNo === shot.episodeNo);
  const original = script?.content.scenes.find(s => s.sceneId === shot.sceneId);
  const plan = sources.plans.find(p => p.shots.some(s => s.shotId === shot.shotId));
  const [scene, setScene] = useState(() => {
    if (!original || mode !== "addLine") return original;
    const dialogue = [...original.dialogue];
    const index = lineId ? dialogue.findIndex(l => l.lineId === lineId) + 1 : dialogue.length;
    dialogue.splice(index, 0, { lineId: "L-" + crypto.randomUUID(), text: "", characterId: dialogue[index - 1]?.characterId ?? sources.characters[0]?.id ?? "" });
    return { ...original, dialogue };
  });
  const add = mode === "addShot";
  const [draft, setDraft] = useState<FilmShot>(() => add ? {
    ...shot, shotId: "SH-" + crypto.randomUUID(), title: "", dialogue: [], durationMs: Math.max(2000, Math.floor(shot.durationMs / 2000) * 1000),
  } : shot);
  const [balanceId, setBalanceId] = useState("");
  const delta = shot.durationMs - draft.durationMs;
  const validDuration = (durationMs: number) => durationMs >= 2000 && durationMs <= 15000 && durationMs % 1000 === 0;
  const offsets = plan?.shots.filter(s => s.shotId !== shot.shotId && validDuration(s.durationMs + delta)) ?? [];
  const [video, setVideo] = useState(item.prompt?.value.text ?? "");
  const [error, setError] = useState("");
  const scriptMode = mode === "script" || mode === "addLine";
  const dirty = scene !== original || draft !== shot || video !== item.prompt?.value.text && mode === "video";
  const changed = props.run.id !== run.id || props.run.rowVersion !== run.rowVersion;
  const available = scriptMode ? !!scene && !!script && script.artifact.source !== "author"
    : mode === "video" ? promptMatchesFrame(item) && props.canGenerate : !!plan;
  const save = async () => {
    if (changed || !available || props.busy) return;
    let request: FilmPendingRequest;
    if (scriptMode && script && scene) {
      const names = Object.fromEntries(sources.characters.map(c => [c.id, c.name]));
      const content = { ...script.content, scenes: script.content.scenes.map(s => s.sceneId === scene.sceneId ? scene : s) };
      const problem = filmScreenplayEditError(content, names);
      if (problem) return setError(problem);
      const dialogue = content.scenes.flatMap(scene => scene.dialogue);
      if (dialogue.some(l => !l.characterId)) return setError("请为每句台词选择角色。");
      if (dialogue.length > 20 || dialogue.some(l => [...l.text].length > 160)) return setError("自动制作每集最多 20 句台词，每句最多 160 字。");
      request = client.editRequest(run, script.artifact, buildFilmScreenplayRevision(content, names));
    } else if (mode === "video" && item.frame) {
      if (!video.trim()) return setError("请输入视频提示词。");
      if (run.input.policy.autoAccept && !window.confirm("保存后可能自动采用并重新生成本镜视频，费用计入本次预算。继续？")) return;
      request = client.promptRequest(run, shot.shotId, item.frame.artifactId, item.frame.object.checksumSha256, video.trim());
    } else if (plan) {
      if (add && plan.shots.length >= run.input.settings.maxShots) return setError("本集镜头数已达上限。");
      if (add && shot.durationMs - draft.durationMs < 2000) return setError("请至少为原镜头保留 2 秒。");
      if (!validDuration(draft.durationMs)) return setError("镜头时长须为 2–15 整秒。");
      if (!add && delta && !offsets.some(s => s.shotId === balanceId)) return setError("请选择另一个镜头分配时长，以保持本集总时长。");
      const shots = reviseShots(plan.shots, shot, draft, add, balanceId);
      for (const s of shots.filter(s => s.shotId === shot.shotId || s.shotId === balanceId)) {
        const voiceMs = s.dialogue.reduce((ms, line) => ms + (lineTakes(sources, s, line).find(t => t.artifact.current)?.durationMs ?? 0), 0);
        if (voiceMs > s.durationMs) return setError("「" + s.title + "」时长短于现有配音，请预留至少 " + Math.ceil(voiceMs / 1000) + " 秒。");
      }
      const total = shots.reduce((sum, s) => sum + s.durationMs, 0);
      const target = run.input.settings.episodeSeconds * 1000;
      if (total !== target) return setError(`本集总时长 ${total / 1000} 秒，偏离目标 ${target / 1000} 秒，请调整时长。`);
      if (![draft.title, draft.action, draft.camera, draft.imagePrompt].every(v => v.trim()) || !filmShotPlanSchema.safeParse({ shots }).success)
        return setError("请补全镜头名称、动作、运镜和画面提示词。");
      request = client.editRequest(run, plan.artifact, { shots });
    } else return;
    if (await props.submit(request)) props.close();
    else setError("暂未确认保存结果。已保留输入，请先核实任务状态。");
  };
  return <WorkbenchDialog title={headings[mode]} close={props.close} dirty={dirty}>
    <div className={styles.editor} onChange={() => setError("")}>
      {scriptMode && scene ? <>
        <strong>{scene.heading}</strong>
        <label>场景动作<textarea maxLength={12000} value={scene.action} onChange={e => setScene({ ...scene, action: e.target.value })} /></label>
        {scene.dialogue.map((line, i) => {
          const update = (patch: Partial<typeof line>) => setScene({ ...scene, dialogue: scene.dialogue.map(l => l === line ? { ...line, ...patch } : l) });
          return <div key={line.lineId} className={styles.lineEditor}>
            <select aria-label={`第 ${i + 1} 句角色`} value={line.characterId} onChange={e => update({ characterId: e.target.value })}>
              {sources.characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <textarea aria-label={`第 ${i + 1} 句台词`} value={line.text} maxLength={2000} onChange={e => update({ text: e.target.value })} />
            <button type="button" aria-label={`删除第 ${i + 1} 句`} onClick={() => setScene({ ...scene, dialogue: scene.dialogue.filter(l => l !== line) })}><BoardIcon name="close" /></button>
          </div>;
        })}
        <label>声音说明<textarea maxLength={2000} value={scene.sound} onChange={e => setScene({ ...scene, sound: e.target.value })} /></label>
      </> : mode === "video" ? <label>视频提示词<textarea rows={7} maxLength={12000} value={video} onChange={e => setVideo(e.target.value)} /></label> : <>
        {add && <p>在本镜后添加一个无对白镜头，从原镜头的 {shot.durationMs / 1000} 秒中分配时长，保留原有台词。</p>}
        {mode !== "image" && <>
          <label>镜头名称<input maxLength={200} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          <label>动作<textarea maxLength={4000} value={draft.action} onChange={e => setDraft({ ...draft, action: e.target.value })} /></label>
          <label>景别和运镜<input maxLength={1000} value={draft.camera} onChange={e => setDraft({ ...draft, camera: e.target.value })} /></label>
          <label>时长（秒）<input type="number" min={2} max={15} step={1} value={draft.durationMs / 1000 || ""} onChange={e => { setDraft({ ...draft, durationMs: Number(e.target.value) * 1000 }); setBalanceId(""); }} /></label>
          {!add && delta !== 0 && <label>同步调整另一个镜头，保持总时长
            <select aria-label="同步调整镜头" value={balanceId} onChange={e => setBalanceId(e.target.value)}>
              <option value="">{offsets.length ? "选择镜头" : "没有可用镜头，请缩小调整幅度"}</option>
              {offsets.map(s => <option key={s.shotId} value={s.shotId}>{s.shotNo} · {s.title}（{s.durationMs / 1000} 秒 → {(s.durationMs + delta) / 1000} 秒）</option>)}
            </select>
          </label>}
        </>}
        <label>画面提示词<textarea rows={4} maxLength={2000} value={draft.imagePrompt} onChange={e => setDraft({ ...draft, imagePrompt: e.target.value })} /></label>
      </>}
      {changed ? <p role="alert">任务版本已更新，请复制修改内容后重新打开编辑器。</p> : !available ? <p role="alert">当前来源不可编辑，请刷新核实。</p> : error && <p role="alert">{error}</p>}
      <button type="button" className={styles.primary} disabled={changed || !available || props.busy || !dirty} onClick={() => void save()}>
        {props.busy && !changed ? "处理中…" : mode === "video" ? "保存视频提示词" : "保存为候选版本"}
      </button>
    </div>
  </WorkbenchDialog>;
}
