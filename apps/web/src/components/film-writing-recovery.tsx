"use client";

import { useEffect, useRef, useState } from "react";
import { isActiveModelChannel } from "@ai-drama/contracts";
import {
  AutoCreationClient, autoCanResume, autoResumeRefused, autoUncertainIds,
  clearPendingResume, readPendingResume, savePendingResume,
  type AutoCreationRunView, type PendingAutoResume,
} from "../lib/auto-creation-client";
import { ApiError } from "../lib/studio-client";
import styles from "./film-production.module.css";

const client = new AutoCreationClient();

// Reuse any unanswered resume from the previous editor, even across a reload.
// An uncertain provider call may already have been billed. Never infer consent from opening a work.
export function FilmWritingRecovery({ run, refresh }: { run: AutoCreationRunView; refresh: () => void }) {
  const { projectId, runId } = run;
  const [pending, setPending] = useState(() => readPendingResume(projectId, runId));
  const [consent, setConsent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  useEffect(() => {
    if (pending && (run.state === "completed" || run.state === "running")) {
      clearPendingResume(pending);
      setPending(null);
    }
  }, [pending, run.state]);

  if (!isActiveModelChannel(run.providerKey) || !autoCanResume(run) || !Array.isArray(run.calls)) return null;
  const ids = autoUncertainIds(run);
  const scope = JSON.stringify([runId, run.callsUsed, run.callCap, ids]);
  const confirmed = !!pending || consent === scope;
  async function resume() {
    if (locked.current || !confirmed) return;
    const request: PendingAutoResume = pending ?? {
      version: 1, projectId, runId, key: crypto.randomUUID(), confirmUncertainCallIds: ids,
    };
    if (!pending && !savePendingResume(request)) {
      setError("无法保存本次请求标识，尚未发送。请检查浏览器存储。");
      return;
    }
    locked.current = true;
    setBusy(true); setPending(request); setError(""); setConsent("");
    try {
      await client.resume(projectId, runId, { confirmUncertainCallIds: request.confirmUncertainCallIds,
        idempotencyKey: request.key, token: "" });
      clearPendingResume(request);
      setPending(null);
      refresh();
    } catch (cause) {
      if (autoResumeRefused(cause)) {
        clearPendingResume(request);
        setPending(null);
        setError(cause instanceof ApiError ? cause.detail : "本次继续请求未通过。请重新读取进度。");
      } else {
        setError("未收到继续回执，请用原请求重试。");
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return <div className={styles.form}>
    {pending ? <p className={styles.notice}>继续请求待核实，重试将沿用原请求标识和已确认的调用。</p> :
      <label className={styles.check}>
        <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConsent(e.target.checked ? scope : "")} />
        <span>{ids.length ? `有 ${ids.length} 次调用结果不确定（${ids.join("、")}）。我确认重发可能重复计费。` :
          "我确认从已保存的进度继续编剧，可能产生费用。"}{run.callCap === null ? "本任务不限调用次数。" : "本次仍按原任务上限执行。"}</span>
      </label>}
    <div className={styles.actions}>
      <button type="button" className={styles.secondary} disabled={busy || !confirmed} onClick={() => void resume()}>
        {busy ? "正在核实…" : pending ? "重试上次继续请求" : "从已保存的阶段继续"}
      </button>
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </div>;
}
