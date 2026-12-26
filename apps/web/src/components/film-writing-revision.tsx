"use client";

import { useRef, useState } from "react";
import { autoCreationHasBudget, isActiveModelChannel, type AutoCreationRunView } from "@ai-drama/contracts";
import { formatAutoCreationReviseQuoteBillingNote } from "@ai-drama/domain/auto-creation-cost-display";
import {
  AutoCreationClient, autoCanUserRevise, autoUncertainIds, autoUserReviseRefused,
  clearPendingUserRevise, readPendingUserRevise, savePendingUserRevise, type PendingAutoUserRevise,
} from "../lib/auto-creation-client";
import { ApiError } from "../lib/studio-client";
import css from "./film-writing-review.module.css";

const client = new AutoCreationClient();
type Quote = NonNullable<Awaited<ReturnType<AutoCreationClient["userRevise"]>>["quote"]>;
type Proposal = { episodeNumber: number; findingIds: string[]; instruction: string };

// Reuse the exact submitted identity across refreshes and both editors. Nothing replays on mount.
export function useFilmRevision(run: AutoCreationRunView, refresh: (run: AutoCreationRunView) => void) {
  const { projectId, runId } = run;
  const [pending, setPending] = useState(() => readPendingUserRevise(projectId, runId));
  const [quoted, setQuoted] = useState<{ proposal: Proposal; quote: Quote }>();
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const active = isActiveModelChannel(run.providerKey);
  const allowed = active && !!run.budget && Array.isArray(run.calls) && autoCanUserRevise(run);
  const uncertain = allowed ? autoUncertainIds(run) : [];

  function reset() {
    setQuoted(undefined);
    setConsent(false);
    setError("");
  }

  async function preview(proposal: Proposal) {
    if (!allowed || lock.current || pending || (!proposal.findingIds.length && !proposal.instruction)) return;
    lock.current = true;
    setBusy(true);
    reset();
    try {
      const result = await client.userRevise(projectId, runId, { ...proposal, confirm: false, token: "" });
      const { quote, run: current } = result;
      if (current?.runId !== runId || current.projectId !== projectId || current.updatedAt !== run.updatedAt ||
          current.callsUsed !== run.callsUsed || current.revisionRoundsUsed !== run.revisionRoundsUsed ||
          current.state !== run.state || current.callCap !== run.callCap) {
        setError("剧本记录已有变化，请刷新页面重新核对。");
      } else if (!quote || !Number.isInteger(quote.callsNeeded) || quote.callsNeeded < 2 ||
          !autoCreationHasBudget(run.callCap, run.callsUsed, quote.callsNeeded) || !Array.isArray(quote.episodeTargets) ||
          quote.episodeTargets.length + 1 !== quote.callsNeeded ||
          !quote.episodeTargets.every(no => Number.isInteger(no) && no > 0 && no <= run.episodeCount) ||
          quote.roundsRemainingAfter !== run.budget.revisionRounds - run.revisionRoundsUsed - 1 ||
          quote.callsRemainingAfter !== (run.callCap === null ? null : run.callCap - run.callsUsed - quote.callsNeeded)) {
        setError("未能确认调用次数，尚未改稿。");
      } else if (quote.episodeTargets.length !== 1 || quote.episodeTargets[0] !== proposal.episodeNumber) {
        setError("报价集数与当前选择不一致，尚未改稿。请刷新后重试。");
      } else setQuoted({ quote, proposal });
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : "未能获取调用次数，请稍后重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function confirm() {
    if (lock.current || !active || (!pending && (!consent || !quoted || !allowed))) return;
    const request: PendingAutoUserRevise = pending ?? {
      ...quoted!.proposal, version: 1, projectId, runId, key: crypto.randomUUID(), confirmUncertainCallIds: uncertain,
    };
    if (!pending && !savePendingUserRevise(request)) {
      setError("无法保存请求标识，尚未改稿。请检查浏览器存储。");
      return;
    }
    lock.current = true;
    setBusy(true);
    reset();
    setPending(request);
    try {
      const { run: result } = await client.userRevise(projectId, runId, {
        episodeNumber: request.episodeNumber,
        findingIds: request.findingIds, instruction: request.instruction, confirmUncertainCallIds: request.confirmUncertainCallIds,
        confirm: true, idempotencyKey: request.key, token: "",
      });
      clearPendingUserRevise(request);
      setPending(null);
      refresh(result);
    } catch (e) {
      if (autoUserReviseRefused(e)) {
        clearPendingUserRevise(request);
        setPending(null);
        setError(e instanceof ApiError ? e.detail : "修改请求未通过，请刷新后重试。");
      } else setError("尚未收到改稿回执。请用原请求重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const quote = quoted?.quote;
  const receipt = <>
    {pending && <div className={css.note}>
      <p>上次改稿待核实。重试沿用已确认的内容、调用和请求标识。</p>
      {pending.episodeNumber && <p>修改第 {pending.episodeNumber} 集</p>}
      {pending.findingIds.length > 0 && <p>意见编号 {pending.findingIds.join("、")}</p>}
      {pending.instruction && <p>{pending.instruction}</p>}
      <button type="button" className={css.primary} onClick={() => void confirm()} disabled={busy || !active}>
        {busy ? "正在核实…" : "重试上次改稿请求"}
      </button>
    </div>}
    {quote && <div className={css.note}>
      <p role="status">修改第 {quote.episodeTargets.join("、")} 集并复审，共 {quote.callsNeeded} 次调用。完成后剩余 {quote.callsRemainingAfter === null ? "" : `${quote.callsRemainingAfter} 次调用、`}{quote.roundsRemainingAfter} 轮修改。</p>
      <p>{formatAutoCreationReviseQuoteBillingNote(run.budget.billing)}。</p>
      <label><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
        <span>我确认消耗上述次数{uncertain.length ? `，并同意重发结果未知的调用（${uncertain.join("、")}），可能重复计费` : ""}。</span>
      </label>
      <div className={css.actions}>
        <button type="button" onClick={reset}>取消</button>
        <button type="button" className={css.primary} onClick={() => void confirm()} disabled={!consent || busy}>确认改稿并复审</button>
      </div>
    </div>}
    {error && <p className={css.error} role="alert">{error}</p>}
  </>;
  return { allowed, locked: !!pending || busy, pendingEpisode: pending?.episodeNumber, busy, receipt, checking: !!quote || !!pending, preview, reset };
}
