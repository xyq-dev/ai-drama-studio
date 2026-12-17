"use client";

import { useEffect, useRef, useState } from "react";
import { AutoCreationClient, autoHeadline, scriptPlacement, type AutoCreationRunView } from "../lib/auto-creation-client";
import type { EpisodeRecord, StoryRevision } from "../lib/project-base";
import { TitleWritingError } from "../lib/title-writing-client";

const client = new AutoCreationClient();

interface Flow {
  story: StoryRevision | null;
  episodes: EpisodeRecord[];
  unsaved: boolean;
  stale: boolean;
  inScript: boolean;
  refresh: () => Promise<void>;
  open: (episodeNo: number) => void;
}

/** Reading the latest run never starts, resumes, approves or places anything. */
export function useAutoRunEntry(projectId: string, flow?: Flow) {
  const [latest, setLatest] = useState<AutoCreationRunView | null>(null);

  useEffect(() => {
    setLatest(null);
    const controller = new AbortController();
    client.latest(projectId, controller.signal)
      .then(run => { if (!controller.signal.aborted && Array.isArray(run?.stages)) setLatest(run); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [projectId]);

  const run = latest?.projectId === projectId ? latest : null;
  const placement = run && flow ? scriptPlacement(run) : null;
  const approved = flow?.story?.reviewStatus === "APPROVED" && flow.story.freshnessStatus === "CURRENT";
  const awaitingWrite = !!placement?.pending.length && approved;
  // Offer the combined action only for an exact, unchanged, ready story.
  // A changed story still needs the existing explicit mismatch acknowledgement.
  const placeOnConfirm = run && flow && placement?.pending.length && !placement.changed && !approved
    && !flow.stale && !flow.unsaved && run.storyRevisionId === flow.story?.id && flow.story?.freshnessStatus === "CURRENT"
    ? async () => {
        const receipt = await client.placeScripts(projectId, run.runId, false);
        const result = receipt?.projectId === projectId && receipt.runId === run.runId
          && receipt.episodeCount === run.episodeCount ? scriptPlacement(receipt) : null;
        if (!result || result.pending.length) throw new Error("分集写入结果尚未确认。");
        setLatest(receipt);
      } : undefined;
  const entry = run && (
    <section className="creator-script-entry" aria-label="自动创作进度" data-testid="auto-run-entry" id="auto-run-entry" tabIndex={-1}>
      {flow && placement ? (
        <ScriptEntry key={`${run.runId}:${flow.story?.id}:${flow.story?.reviewStatus}`}
          run={run} flow={flow} placement={placement} approved={approved} onReceipt={setLatest} />
      ) : (
        <>
          <span>{autoHeadline(run)}</span>
          <a href={`/projects/${projectId}/auto`}>回到 AI 自动创作任务</a>
        </>
      )}
    </section>
  );
  return { entry, awaitingWrite, placeOnConfirm };
}

function ScriptEntry({ run, flow, placement, approved, onReceipt }: {
  run: AutoCreationRunView;
  flow: Flow;
  placement: NonNullable<ReturnType<typeof scriptPlacement>>;
  approved: boolean;
  onReceipt: (run: AutoCreationRunView) => void;
}) {
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const openAfterRead = useRef<number | null>(null);
  const active = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const { pending, existing } = placement;
  const changed = placement.changed || run.storyRevisionId !== flow.story?.id;
  const count = run.episodeCount === 1 ? "第 1 集" : `共 ${run.episodeCount} 集`;
  const hasPlan = pending.every(no => flow.episodes.some(item => item.episodeNo === no));
  const done = pending.length === 0;
  const missing = done && !Array.from({ length: run.episodeCount }, (_, i) => i + 1)
    .every(no => flow.episodes.some(item => item.episodeNo === no && item.currentScriptRevisionId));
  const blocked = flow.unsaved || flow.stale || !hasPlan || (changed && !accepted);
  const action = done ? "查看剧本" : "写入并查看剧本";
  const needsRead = !busy && (uncertain || missing || (approved && !hasPlan));

  useEffect(() => {
    if (busy || openAfterRead.current === null) return;
    const episode = openAfterRead.current;
    openAfterRead.current = null;
    if (done && !needsRead && !flow.unsaved && !flow.stale) flow.open(episode);
  }, [busy, done, needsRead, flow]);

  /** Only navigate after a receipt for this exact project/run and a fresh read of its episode list. */
  async function place() {
    if (active.current || !approved || done || blocked || needsRead) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      const receipt = await client.placeScripts(run.projectId, run.runId, changed && accepted);
      if (!mounted.current) return;
      const result = receipt?.projectId === run.projectId && receipt.runId === run.runId
        && receipt.episodeCount === run.episodeCount ? scriptPlacement(receipt) : null;
      if (!result || result.pending.length) {
        setUncertain(true);
        return;
      }
      try {
        await flow.refresh();
      } catch {
        if (mounted.current) {
          onReceipt(receipt);
          setError("已收到写入结果，分集列表刷新失败。请重新读取。");
        }
        return;
      }
      if (mounted.current) {
        openAfterRead.current = pending[0] ?? 1;
        onReceipt(receipt);
      }
    } catch (caught) {
      if (!mounted.current) return;
      if (caught instanceof TitleWritingError && caught.status < 500) {
        setAccepted(false);
        setError(caught.detail);
      } else setUncertain(true);
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const title = done ? existing.length ? "已保留已有剧本" : changed ? "分集已有剧本" : "分集剧本已写入"
    : !approved ? "故事待确认" : changed ? "故事版本已变化" : "故事已通过审核";
  const message = done ? existing.length
    ? `第 ${existing.join("、")} 集已有内容，未覆盖。请在「看剧本」中核对。`
    : changed ? "当前故事与生成剧本时的版本不同，请在「看剧本」中核对情节和对白。"
      : `${count}已保存，可在「看剧本」中检查和修改。`
    : !approved ? `${count}已生成，确认故事后即可查看剧本。`
      : changed ? "当前故事与生成剧本时的版本不同，写入后请核对情节和对白。"
        : `${count}已生成。写入草稿后可在「看剧本」中编辑，不会重新调用模型。`;
  return (
    <>
      <div>
        <h2>{title}</h2>
        <p role="status">{message}</p>
        {approved && !done && !needsRead && changed && (
          <label><input type="checkbox" checked={accepted} disabled={busy}
            onChange={event => setAccepted(event.target.checked)} />我已了解差异，仍使用这版剧本</label>
        )}
        {approved && !done && flow.unsaved && <p>请先保存本页未提交的故事或剧本修改。</p>}
        {uncertain && <p role="alert">写入结果尚未确认，请重新读取，核对后再操作。</p>}
        {!uncertain && needsRead && !error && <p role="alert">分集信息不完整，请重新读取。</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="creator-script-actions">
        <a href={`/projects/${run.projectId}/auto`}>查看创作任务</a>
        {needsRead || error ? (
          <button type="button" className="ui-button ui-button-secondary" disabled={busy} onClick={() => window.location.reload()}>重新读取</button>
        ) : (done ? !flow.inScript : approved) && (
          <button className="ui-button ui-button-primary" type="button" disabled={busy || (!done && blocked)}
            onClick={() => done ? flow.open(1) : void place()}>{busy ? "正在写入…" : action}</button>
        )}
      </div>
    </>
  );
}
