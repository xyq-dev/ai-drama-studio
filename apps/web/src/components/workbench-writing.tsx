"use client";

import { createContext, useContext, useId, useMemo, useState, type ReactNode } from "react";

export type WritingRevision = { revisionNo: number; status: string; freshness?: string };
type EditingState = { dirty: boolean; conflict: boolean; busy: boolean; serverNo: number | null };

const initialEditor: EditingState = { dirty: false, conflict: false, busy: false, serverNo: null };
const writingLabels: Record<string, string> = {
  DRAFT: "草稿", IN_REVIEW: "审核中", APPROVED: "已通过", REJECTED: "已退回",
};

export function writingStatus(status: string): string {
  return writingLabels[status] ?? "状态待确认";
}

export function WritingBadge({ status, children }: { status?: string; children: ReactNode }) {
  return <span className="wb-badge" data-status={status}>{children}</span>;
}

const WritingContext = createContext<{
  editor: EditingState;
  setEditor: (next: EditingState) => void;
  reviewForm: string;
  reviewSlot: HTMLDivElement | null;
  setReviewSlot: (slot: HTMLDivElement | null) => void;
  reviewNote: string;
  setReviewNote: (note: string) => void;
  reviewBlocked: boolean;
  setReviewBlocked: (blocked: boolean) => void;
  savedVersion: number | null;
  setSavedVersion: (revision: number) => void;
} | null>(null);

export function WorkbenchWritingScope({ children }: { children: ReactNode }) {
  const [editor, setEditor] = useState(initialEditor);
  const [savedVersion, setSavedVersion] = useState<number | null>(null);
  const [reviewBlocked, setReviewBlocked] = useState(false);
  const reviewForm = useId();
  const [reviewSlot, setReviewSlot] = useState<HTMLDivElement | null>(null);
  const [reviewNote, setReviewNote] = useState("");
  const value = useMemo(() => ({ editor, setEditor, reviewSlot, setReviewSlot, reviewNote, setReviewNote, reviewForm, reviewBlocked, setReviewBlocked, savedVersion, setSavedVersion }),
    [editor, reviewSlot, reviewNote, reviewForm, reviewBlocked, savedVersion]);
  return <WritingContext.Provider value={value}>{children}</WritingContext.Provider>;
}

export const useWorkbenchWriting = () => useContext(WritingContext);

export function differingLines(before: string, after: string) {
  const theirs = before.split("\n");
  const mine = after.split("\n");
  const rows: { no: number; theirs: string | undefined; mine: string | undefined }[] = [];
  for (let index = 0; index < Math.max(theirs.length, mine.length); index++) {
    if (theirs[index] !== mine[index]) rows.push({ no: index + 1, theirs: theirs[index], mine: mine[index] });
  }
  return rows;
}

export function WritingLinePairs({ before, after, serverLabel }: { before: string; after: string; serverLabel: string }) {
  const rows = differingLines(before, after);
  if (!rows.length) return <p className="wb-writing-help">正文相同。</p>;
  return <div className="wb-writing-diff">
    <header><strong>与你的内容不同的行</strong><span>{rows.length} 处</span></header>
    {rows.map(row => <section key={row.no} aria-label={`第 ${row.no} 行差异`}>
      <h4>第 {row.no} 行</h4>
      <p><b>{serverLabel}</b><span>{row.theirs ?? "（没有此行）"}</span></p>
      <p className="mine"><b>我的内容 · 保存后采用</b><span>{row.mine ?? "（没有此行）"}</span></p>
    </section>)}
  </div>;
}
