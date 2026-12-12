"use client";

import { useState } from "react";
import { reviewFocusSchema, WRITING_BODY_MAX_CHARS, WRITING_NOTE_MAX_CHARS,
  type EpisodeEdit, type WritingReview } from "@ai-drama/contracts";
import { applyEpisodeEdit, canAdopt, freezeWritingContext, writingInputFingerprint,
  type FrozenWritingContext, type WritingTargetSnapshot } from "@ai-drama/domain/writing-assistant";
import { LIMITS } from "../lib/studio-model";
import { OnlineCandidatePanel } from "./writing-assistant-online";

export function ReviewAssistant(props: {
  snapshot: WritingTargetSnapshot;
  revisionNo: number;
  episodeId: string | null;
  premise: string;
  story: string;
  blocked: boolean;
  note: string;
  onNote: ((note: string) => void) | null;
  onAdopt: (text: string, frozen: FrozenWritingContext, edit: EpisodeEdit) => boolean | string;
}) {
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<(typeof reviewFocusSchema.options)[number]>("综合");
  const [instruction, setInstruction] = useState("");
  const [result, setResult] = useState<{ review: WritingReview; frozen: FrozenWritingContext } | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [feedback, setFeedback] = useState("");
  const target = props.snapshot;
  const common = { reviewFocus: focus, revisionRequest: instruction, currentText: target.currentText,
    premise: props.premise, genre: "", audience: "", characters: "", mustKeep: "" };
  const request = target.mode === "story" ? { ...common, mustNotChange: "" }
    : { ...common, episodeNo: target.episodeNo!, confirmedStory: props.story, mustKeepDialogue: "", mustKeepEnding: "" };
  const fingerprint = writingInputFingerprint(request);
  const blocked = props.blocked || !target.loaded || !target.sourceRevisionId || target.ifMatch === null
    ? "请先保存修改并确认版本有效，再审稿。"
    : !target.currentText.trim() ? "请先保存正文。"
    : target.currentText.length > WRITING_BODY_MAX_CHARS || props.story.length > WRITING_BODY_MAX_CHARS ||
      props.premise.length > WRITING_NOTE_MAX_CHARS ? "正文或故事资料过长，暂不能使用 AI 审稿。" : "";
  const stale = result && !canAdopt(result.frozen, target, fingerprint).ok;
  const chosen = result?.review.suggestions.filter((_, index) => selected.includes(index)) ?? [];
  const disabled = Boolean(blocked || stale || !chosen.length);
  const lineOf = (before: string) => target.currentText.slice(0, target.currentText.indexOf(before)).split("\n").length;

  function addNote() {
    if (disabled || !props.onNote) return;
    const parts = chosen.map(s => `第 ${lineOf(s.before)} 行 · ${s.reason}\n建议改为「${s.after}」`);
    const extra = parts.filter(part => !props.note.includes(part));
    if (!extra.length) return setFeedback("这些意见已在备注中。");
    const next = [props.note, ...extra].filter(Boolean).join("\n");
    if (next.length > LIMITS.reviewNote) return setFeedback("备注长度不足，请少选几条。原备注已保留。");
    props.onNote(next);
    setFeedback("已追加到备注，可继续编辑。尚未提交。");
  }

  function adopt() {
    if (disabled || !result) return;
    const edit = { changes: chosen.map(({ before, after }) => ({ before, after })) };
    try {
      const next = applyEpisodeEdit(result.frozen.currentText, edit);
      const ok = props.onAdopt(next, result.frozen, edit);
      if (ok !== true) return setFeedback(typeof ok === "string" ? ok : "版本已变化，原稿已保留。");
      setResult(null);
      setFeedback(`已将 ${chosen.length} 处改文放入草稿。请核对后保存为第 ${props.revisionNo + 1} 版，再提交审核。`);
    } catch {
      setFeedback("无法定位原句，已保留原稿。请重新审稿。");
    }
  }

  return <div className="wb-ai-review">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起 AI 审稿" : "AI 辅助审稿"}</button>
    {open && <div className="wb-ai-body">
      <label>第 {props.revisionNo} 版 · 审稿重点
        <select value={focus} onChange={e => setFocus(reviewFocusSchema.parse(e.target.value))}>
          {reviewFocusSchema.options.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
      <label>补充要求（选填）
        <textarea rows={2} maxLength={WRITING_NOTE_MAX_CHARS} placeholder="例如，保留结局，检查谁提前知道了真相" value={instruction}
          onChange={e => setInstruction(e.target.value)} />
      </label>
      {blocked && <p role="status">{blocked}</p>}
      <OnlineCandidatePanel mode={target.mode} projectId={target.projectId} entityKey={`review:${target.entityKey}`}
        episodeId={props.episodeId} reviewDisabled={Boolean(blocked)}
        prepare={() => blocked ? { error: blocked } : { request, frozen: freezeWritingContext(target, fingerprint) }}
        onCandidate={() => undefined}
        onReviewStart={() => { setFeedback(""); setResult(null); setSelected([]); }}
        onReview={(review, frozen) => { setResult({ review, frozen }); setSelected([]); setFeedback(""); }} />
      {stale ? <p role="alert">稿件或要求已变化，请重新审稿。旧建议不能应用。</p>
        : result && (result.review.suggestions.length === 0
          ? <p role="status">本次没有具体修改建议，请继续人工审核。</p>
          : <>
            <strong>修改建议 · 已选 {chosen.length} / {result.review.suggestions.length}</strong>
            {result.review.suggestions.map((s, i) => <label key={i} className="wb-ai-item">
              <span><input type="checkbox" checked={selected.includes(i)} disabled={Boolean(blocked)}
                onChange={e => { setSelected(e.target.checked ? [...selected, i] : selected.filter(n => n !== i)); setFeedback(""); }} />
                第 {lineOf(s.before)} 行</span>
              <span>{s.reason}</span>
              <span className="wb-ai-before">原句 {s.before}</span>
              <span className="wb-ai-after">建议 {s.after}</span>
            </label>)}
            {props.onNote && <button type="button" disabled={disabled} onClick={addNote}>将所选意见加入备注</button>}
            <button type="button" disabled={disabled} onClick={adopt}>将所选改文放入草稿</button>
          </>)}
      {feedback && <p role="status">{feedback}</p>}
    </div>}
  </div>;
}
