"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AUTO_CREATION_CHECKS_VERSION,
  storedTitleWritingProviderLabel,
  isActiveModelChannel,
  autoErrorParts,
  autoStageEpisodeNo,
  autoRecoveryNote,
  readAutoStageRecovery,
  type AutoCreationStageView,
  autoNoticeText,
  autoResearchHasServerRecord,
  autoResearchMarketEvidence,
  autoStructureViews,
  autoUnverifiedHeading,
  autoUnverifiedOf,
  type AutoBible,
  type AutoDirectionsOutput,
  type AutoOutline,
  type AutoStoredResearch,
  type AutoReviewOutput,
  type AutoRevision,
  type AutoSourcesOutput,
} from "@ai-drama/contracts";
import {
  formatAutoCreationBudgetBillingNote,
  formatAutoCreationCallRecord,
  formatAutoCreationReviseQuoteBillingNote,
} from "@ai-drama/domain/auto-creation-cost-display";
import { formatUnreviewedDraftNotPublishableNote } from "@ai-drama/domain/commercial-web-robustness";
import { TitleWritingError, tokenRequired } from "../lib/title-writing-client";
import {
  AUTO_REVIEW_DIMENSION_LABELS,
  AutoCreationClient,
  autoCanResume,
  autoCanUserRevise,
  autoErrorText,
  autoOutputRefused,
  autoResearchAgeRefusal,
  autoResearchRejectionDiagnosticOf,
  autoResumeRefused,
  autoUserReviseRefused,
  clearPendingResume,
  clearPendingUserRevise,
  readPendingResume,
  readPendingUserRevise,
  savePendingResume,
  savePendingUserRevise,
  autoHeadline,
  autoStageLabel,
  autoStageStateText,
  autoUncertainIds,
  normalizeAutoOptions,
  scriptPlacement,
  stageOf,
  type AutoCreationRunView,
  type PendingAutoResume,
  type PendingAutoUserRevise,
} from "../lib/auto-creation-client";
import { AutoEpisodeList } from "./auto-episode-list";
import { AutoEpisodeStoryboards } from "./auto-episode-storyboards";
import { AutoViewerChecks } from "./auto-viewer-checks";
import { BeginnerShell } from "./beginner-shell";
import { ShortSequelEntry } from "./short-sequel-entry";
import styles from "./title-writing.module.css";
import autoStyles from "./auto-creation.module.css";

export const AUTO_CREATION_POLL_MS = 2_000;
const defaultClient = new AutoCreationClient();
const REFERENCE_HEADINGS = new Set(["auto-episodes-title", "auto-research-title", "auto-direction-title", "auto-bible-title"]);

// The sequel workbench explicitly links to the original research. Ordinary runs show the script.
function watchReference(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}
const researchRequested = () => window.location.hash === "#auto-research-title";

/** Progress and results of a specific run, or the latest automatic creation run of a work. */
export function AutoCreationRun({ projectId, client = defaultClient, selectedRunId }: {
  projectId: string; client?: AutoCreationClient; selectedRunId?: string;
}) {
  const [run, setRun] = useState<AutoCreationRunView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  // The approved story differs from the one the scripts were written from (a person edited it in review).
  const [storyChanged, setStoryChanged] = useState(false);
  const [acceptStoryChanged, setAcceptStoryChanged] = useState(false);
  const [needsToken, setNeedsToken] = useState(false);
  const [token, setToken] = useState("");
  const [selectedFindings, setSelectedFindings] = useState<string[]>([]);
  const [reviseInstruction, setReviseInstruction] = useState("");
  const [reviseQuote, setReviseQuote] = useState<{
    callsNeeded: number; roundsRemainingAfter: number; callsRemainingAfter: number | null;
  } | null>(null);
  const [reviseConfirm, setReviseConfirm] = useState(false);
  const reading = useRef(false);
  const acting = useRef(false);
  const showResearch = useSyncExternalStore(watchReference, researchRequested, () => false);
  const openedEpisodeList = useRef(false);
  // The resume whose answer has not arrived, for this work and run only (restored after a reload).
  const [pendingResume, setPendingResume] = useState<PendingAutoResume | null>(null);
  // Confirmed user-revise start whose receipt never arrived (same identity until answered or refused).
  const [pendingUserRevise, setPendingUserRevise] = useState<PendingAutoUserRevise | null>(null);
  const runId = run?.runId ?? null;
  const runState = run?.state ?? null;

  useEffect(() => {
    setPendingResume(runId ? readPendingResume(projectId, runId) : null);
    setPendingUserRevise(runId ? readPendingUserRevise(projectId, runId) : null);
  }, [projectId, runId]);

  useEffect(() => {
    // A completed run has nothing left to resume; a remembered request for it is moot.
    if (runState === "completed" && pendingResume) {
      clearPendingResume(pendingResume);
      setPendingResume(null);
    }
  }, [runState, pendingResume]);

  useEffect(() => {
    // Once the run is running again, a remembered unconfirmed start is moot (the server already took it, or a
    // later poll will show the new round). Clear only when running so a still-completed unconfirmed start can retry.
    if (runState === "running" && pendingUserRevise) {
      clearPendingUserRevise(pendingUserRevise);
      setPendingUserRevise(null);
    }
  }, [runState, pendingUserRevise]);

  const read = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    try {
      const latest = selectedRunId ? await client.get(projectId, selectedRunId) : await client.latest(projectId);
      setRun(latest);
      setReadError(null);
    } catch (caught) {
      setReadError(caught instanceof TitleWritingError ? caught.detail : "暂时读取不到进度，会自动重试。");
    } finally {
      reading.current = false;
      setLoaded(true);
    }
  }, [client, projectId, selectedRunId]);

  useEffect(() => {
    void read();
    void client.options().then((value) => {
      const normalized = normalizeAutoOptions(value);
      if (!normalized) return;
      setNeedsToken(tokenRequired(normalized));
    }).catch(() => undefined);
  }, [client, read]);

  useEffect(() => {
    if (run?.state !== "running") return;
    const timer = setInterval(() => { void read(); }, AUTO_CREATION_POLL_MS);
    return () => clearInterval(timer);
  }, [run?.state, read]);

  useEffect(() => {
    const headingId = window.location.hash.slice(1);
    if (openedEpisodeList.current || !REFERENCE_HEADINGS.has(headingId)) return;
    const heading = document.getElementById(headingId);
    if (!heading) return;
    openedEpisodeList.current = true;
    heading.scrollIntoView({ block: "start" });
  }, [run, showResearch]);

  async function act(work: () => Promise<AutoCreationRunView>, fallback: string) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setActionError(null);
    try {
      setRun(await work());
      setConfirmed(false);
    } catch (caught) {
      if (caught instanceof TitleWritingError && caught.code === "AUTO_CREATION_STORY_CHANGED") setStoryChanged(true);
      setActionError(caught instanceof TitleWritingError ? caught.detail : fallback);
      // An unanswered resume keeps its identity (key and confirmations) so that a retry is the same action.
      await read();
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  if (!loaded) return <BeginnerShell active={undefined}><main className={styles.page}><p role="status">正在读取…</p></main></BeginnerShell>;
  if (!run) {
    return (
      <BeginnerShell active={undefined}>
        <main className={styles.page}>
          <p>这部作品还没有 AI 自动创作任务。</p>
          {readError ? <p className={styles.error} role="alert">{readError}</p> : null}
          <a className={styles.textLink} href="/create">返回开始页</a>
        </main>
      </BeginnerShell>
    );
  }

  const sources = showResearch ? stageOf(run, "sources")?.output as AutoSourcesOutput | null | undefined : null;
  const researchStage = stageOf(run, "research");
  const research = showResearch ? researchStage?.output as AutoStoredResearch | null | undefined : null;
  const researchRejectionDiagnostic = researchStage ? autoResearchRejectionDiagnosticOf(researchStage) : null;
  const directions = stageOf(run, "directions")?.output as AutoDirectionsOutput | null | undefined;
  const bible = (stageOf(run, "bible")?.output as AutoBible | null | undefined) ?? undefined;
  const outline = stageOf(run, "outline")?.output as AutoOutline | null | undefined;
  const storyProse = outline?.storyProse;
  const reviews = run.stages.filter((stage) => stage.kind === "review" && stage.output);
  const revisions = run.stages.filter((stage) => stage.kind === "revise" && stage.output);
  const uncertain = autoUncertainIds(run);
  const chosen = directions?.candidates.find((item) => item.id === directions.selection.chosenId);
  // Server notices (checks v5): a number the checks could not place, kept as written and marked unverified where it stands.
  const researchNotices = autoUnverifiedOf(research);
  // research v4: whether market evidence was available, as the server recorded it; null for older research.
  const market = research ? autoResearchMarketEvidence(research) : null;
  const noticeMark = (prefix: string) => researchNotices.some((item) => item.field.startsWith(prefix))
    ? <span className={styles.warning} data-testid="auto-unverified-mark">（含未核实数字）</span> : null;
  const chosenIndex = directions && chosen ? directions.candidates.indexOf(chosen) : -1;
  const directionNotices = autoUnverifiedOf(directions).filter((item) => item.field.startsWith(`candidates[${String(chosenIndex)}].`));
  const activeProvider = isActiveModelChannel(run.providerKey);
  const canResume = activeProvider && autoCanResume(run);
  const stopped = canResume ? run.stages.find((stage) => stage.state === "rejected" || stage.state === "unknown") : undefined;
  // A run stores the bare rule. Show it once, with the stage's details, without swallowing an independent run error.
  const runError = stopped?.errorCode && autoErrorParts(stopped.errorCode).code === run.errorCode ? null : autoErrorText(run.errorCode);
  const ageRefusal = stopped ? autoResearchAgeRefusal(stopped) : null;
  const offerRestart = ageRefusal && !pendingResume && run.checksVersion && run.checksVersion !== AUTO_CREATION_CHECKS_VERSION;
  const stopDetail = stopped ? (
    <p className={ageRefusal ? styles.helper : styles.error} role={ageRefusal ? undefined : "status"}>
      停在「{autoStageLabel(stopped.stageKey)}」：{autoErrorText(stopped.errorCode)}
    </p>
  ) : null;
  const actionNotice = actionError ? <p className={styles.error} role="alert">{actionError}</p> : null;
  const writing = run.state === "running" ? run.stages.find((stage) => stage.kind === "episode" && (stage.state === "submitted" || stage.state === "reserved")) : undefined;
  const writingEpisodeNo = writing ? autoStageEpisodeNo(writing.stageKey) : null;
  // After story_update_conflict the new package and the saved/reviewed story are different versions: show write + ack.
  // (Initial story_conflict keeps storySave=conflict too, but that path never saved this run's story — do not offer place.)
  const storyUpdateConflict = run.storyUpdateConflict === true || run.errorCode === "story_update_conflict"
    || (run.storySave === "conflict" && run.errorCode === "story_update_conflict");
  const placementDone = scriptPlacement(run)?.pending.length === 0;
  const canOfferPlaceScripts = !placementDone && (run.storySave === "saved" || storyUpdateConflict) && run.state !== "running";
  const needsStoryInconsistencyAck = storyChanged || storyUpdateConflict;

  function resume() {
    if (acting.current) return;
    const identity: PendingAutoResume = pendingResume
      ?? { version: 1, projectId, runId: run!.runId, key: crypto.randomUUID(), confirmUncertainCallIds: [...uncertain] };
    if (!pendingResume) {
      // Best effort across reloads; within this page the identity is kept either way.
      savePendingResume(identity);
      setPendingResume(identity);
    }
    void act(async () => {
      try {
        const next = await client.resume(projectId, identity.runId, { confirmUncertainCallIds: identity.confirmUncertainCallIds,
          token: needsToken ? token.trim() : "", idempotencyKey: identity.key });
        clearPendingResume(identity);
        setPendingResume(null);
        return next;
      } catch (caught) {
        if (autoResumeRefused(caught)) {
          clearPendingResume(identity);
          setPendingResume(null);
        }
        throw caught;
      }
    }, "没有确认是否已继续。重试会原样发送同一个请求（同一个请求标识和同一组确认）。");
  }

  return (
    <BeginnerShell active={undefined}>
      <main className={styles.page} data-testid="auto-creation-run">
        <header className={styles.runHeader}>
          <p className={styles.eyebrow}>AI 自动创作</p>
          <h1 className={styles.heading} data-testid="auto-headline">{autoHeadline(run)}</h1>
          <nav className="flex flex-wrap items-center gap-x-5" aria-label="创作入口">
            <a className={styles.textLink} href={`/projects/${projectId}/board`}>创作工作台 · 查看分镜与配音</a>
            <a className={styles.textLink} href={`/projects/${projectId}/film`}>打开自动制作工作台</a>
          </nav>
          <ul className={autoStyles.list}>
            <li>模型：{storedTitleWritingProviderLabel(run.providerKey)} · {run.model}（冻结，不会改用其他服务）</li>
            <li data-testid="auto-call-count">调用：已用 {run.callsUsed}{run.callCap === null ? " 次 · 本任务不限次数" : ` / 预算 ${run.callCap} 次`}（正常 {run.budget.normalCalls}，
              {run.callCap === null ? `预计完整流程 ${run.budget.worstCalls}` : run.budget.worstCalls > run.callCap ? "剩余次数不足整轮时不再修改" : `最坏 ${run.budget.worstCalls}`}）；修改轮次 {run.revisionRoundsUsed} / {run.budget.revisionRounds}；{formatAutoCreationBudgetBillingNote(run.budget.billing)}</li>
            <li>规模：{run.episodeCount} 集 · 每集目标约 {run.episodeSeconds} 秒（写作目标，不是成片实测）</li>
            {run.idea ? <li>你的想法：{run.idea}</li> : <li>你没有提供想法，由 AI 自主策划。</li>}
          </ul>
        </header>

        {canResume ? (
          <section className={styles.card} aria-labelledby="auto-resume-title">
            <h2 id="auto-resume-title" className={styles.sectionTitle}>{ageRefusal ? "研究与受众分析未通过" : "继续创作"}</h2>
            {ageRefusal ? <p role="status">{ageRefusal}</p> : stopDetail}
            {stopped && autoOutputRefused(stopped.errorCode) ? (
              <p className={styles.helper} data-testid="auto-output-refused">
                不是密钥或账户问题，不需要更换密钥。{!pendingResume ? "继续会重新发送这一步，产生新的计费调用，回答仍可能无法通过检查。" : null}
              </p>
            ) : null}
            {offerRestart ? (
              <p className={styles.helper}>继续会沿用旧检查规则。要用新规则，请回到创作页重新开始。新任务也可能产生费用。</p>
            ) : null}
            {pendingResume ? (
              <p className={styles.warning} data-testid="auto-resume-pending">
                上一次继续请求没有收到确认{pendingResume.confirmUncertainCallIds.length > 0 ? `（确认重发的调用：${pendingResume.confirmUncertainCallIds.join("、")}）` : ""}。
                重试会原样发送同一个请求，不会换成新的确认；收到结果后才能发起新的继续。
              </p>
            ) : uncertain.length > 0 ? (
              <label className={styles.check}>
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                有 {uncertain.length} 次调用结果不确定（{uncertain.join("、")}），可能已经计费。我确认可能重复计费，重新发送这一步。
              </label>
            ) : null}
            {needsToken ? <input className={styles.input} aria-label="操作者令牌" type="password" value={token} onChange={(event) => setToken(event.target.value)} /> : null}
            <div className={styles.actions}>
              {offerRestart ? <a className={styles.primary} href="/create">返回创作页</a> : null}
              <button className={offerRestart ? styles.secondary : styles.primary} type="button"
                disabled={busy || (!pendingResume && uncertain.length > 0 && !confirmed)} onClick={resume}>
                {pendingResume ? "重试上次继续请求" : "从已保存的阶段继续"}
              </button>
            </div>
            {actionNotice}
            {ageRefusal ? (
              <details className={styles.more}>
                <summary>查看检查详情</summary>
                {stopDetail}
              </details>
            ) : null}
          </section>
        ) : null}

        <section className={autoStyles.section} aria-labelledby="auto-status-title" data-testid="auto-status">
          <h2 id="auto-status-title" className={styles.sectionTitle}>状态</h2>
          {writingEpisodeNo !== null ? <p role="status">正在写第 {writingEpisodeNo} 集</p> : null}
          <ul className={autoStyles.list}>
            <li data-testid="auto-package-status">剧本包：{run.packageStatus === "ready" ? "已完成，可下载" : run.packageStatus === "in_progress" ? "进行中" : "未完成"}</li>
            <li data-testid="auto-quality">机器质量检查（内部参考，不是人工审核）：{run.quality === "passed" ? "通过" : run.quality === "needs_work" ? "待完善" : "未完成"}</li>
            <li data-testid="auto-human-review">人工审核：{storyUpdateConflict
              ? "新剧本包与作品中已保存/已审核的故事不是同一版本（未覆盖作品故事）"
              : placementDone ? "写入操作时故事已通过审核，请逐集检查剧本"
                : run.storySave === "saved" ? "故事已存为「AI 自动生成草稿」，请在作品中由人审核"
                : run.storySave === "conflict" ? "作品已有故事，未覆盖"
                  : "尚未保存"}</li>
            <li data-testid="auto-video-status">正式生图、视频和配音已暂停。已有素材仍可查看。</li>
          </ul>
          <p className={styles.helper} data-testid="auto-publish-gate">{formatUnreviewedDraftNotPublishableNote()}</p>
          {!placementDone && run.stages.some((stage) => stage.kind === "episode" && stage.state === "completed" && stage.scriptSave !== "saved" && stage.output) ? (
            <p className={styles.helper} data-testid="auto-generated-not-drafted">任务已经生成分集正文，但还没有写入作品分集草稿。下面是这次任务的真实结果，不会因此再发起一次生成。</p>
          ) : null}
          <AutoRecoverySummary stages={run.stages} />
          {!activeProvider ? <p role="status">原编剧渠道已下线。已有剧本和调用记录已保留，无法继续调用或改稿。</p> : null}
          {runError ? <p className={run.state === "completed" ? styles.warning : styles.error} role="status">{runError}</p> : null}
          {run.openIssues.length > 0 ? (
            <ul className={autoStyles.list} data-testid="auto-open-issues">
              {run.openIssues.map((item) => <li key={item.id}>待解决 {item.id}（{item.target}）：{item.detail}</li>)}
            </ul>
          ) : null}
          {readError ? <p className={styles.warning} role="status">{readError}</p> : null}
        </section>

        <div className={styles.actions}>
          {run.state === "running" && !run.cancelRequested ? (
            <button className={styles.secondary} type="button" disabled={busy} onClick={() => void act(() => client.cancel(projectId, run.runId), "停止请求没有确认。")}>停止</button>
          ) : null}
          {run.packageStatus === "ready" || run.state !== "running" ? (
            <>
              <a className={run.packageStatus === "ready" ? styles.primary : styles.secondary}
                href={client.packageUrl(projectId, run.runId, "markdown")} download data-testid="auto-download-md">
                {run.packageStatus === "ready" ? "下载剧本包（Markdown）" : "下载当前进度（Markdown）"}
              </a>
              <a className={styles.secondary} href={client.packageUrl(projectId, run.runId, "json")} download data-testid="auto-download-json">下载结构化数据（JSON）</a>
            </>
          ) : null}
          {placementDone ? <a className={styles.textLink} href={`/projects/${projectId}/create?step=script`}>查看分集剧本</a> : null}
          {canOfferPlaceScripts ? <a className={styles.textLink} href={`/projects/${projectId}/create?step=story`} data-testid="auto-review-story-link">去作品中人工审核故事</a> : null}
        </div>

        {activeProvider && (autoCanUserRevise(run) || pendingUserRevise) ? (
          <section className={autoStyles.section} aria-labelledby="auto-user-revise-title" data-testid="auto-user-revise">
            <h2 id="auto-user-revise-title" className={styles.sectionTitle}>按意见再改一稿</h2>
            <p className={styles.helper}>
              机器检查通过后仍可占用剩余修改轮次。可勾选审阅意见、写下自己的说明，或两者一起；改完仍是 AI 草稿，不会自动人工审核或写入分集。
            </p>
            {(run.selectableFindings ?? []).length > 0 ? (
              <ul className={autoStyles.list} data-testid="auto-user-revise-findings">
                {(run.selectableFindings ?? []).map((item) => (
                  <li key={item.id}>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={(pendingUserRevise?.findingIds ?? selectedFindings).includes(item.id)}
                        disabled={busy || run.state === "running" || pendingUserRevise !== null}
                        onChange={(event) => {
                          setReviseQuote(null);
                          setReviseConfirm(false);
                          setSelectedFindings((prev) => event.target.checked
                            ? [...prev, item.id] : prev.filter((id) => id !== item.id));
                        }}
                      />
                      {item.id}（{item.target}·{item.severity}）：{item.detail}
                    </label>
                  </li>
                ))}
              </ul>
            ) : <p className={styles.helper}>本次没有列出可选意见，仍可只写修改说明。</p>}
            <label className={styles.label} htmlFor="auto-user-revise-instruction">你的修改说明（可选）</label>
            <textarea
              id="auto-user-revise-instruction"
              className={styles.input}
              data-testid="auto-user-revise-instruction"
              rows={3}
              value={pendingUserRevise?.instruction ?? reviseInstruction}
              disabled={busy || run.state === "running" || pendingUserRevise !== null}
              onChange={(event) => {
                setReviseQuote(null);
                setReviseConfirm(false);
                setReviseInstruction(event.target.value);
              }}
            />
            {pendingUserRevise ? (
              <p className={styles.warning} data-testid="auto-user-revise-pending">
                上一次改稿请求没有收到确认
                {pendingUserRevise.episodeNumber && `（第 ${pendingUserRevise.episodeNumber} 集）`}
                {pendingUserRevise.confirmUncertainCallIds.length > 0
                  ? `（确认重发的调用：${pendingUserRevise.confirmUncertainCallIds.join("、")}）` : ""}。
                重试会原样发送同一个请求（同一个请求标识与同一组意见/说明），不会换成新的计费请求；收到结果后才能发起新的改稿。
              </p>
            ) : null}
            {!pendingUserRevise && reviseQuote ? (
              <p className={styles.helper} data-testid="auto-user-revise-quote" role="status">
                确认后将消耗 {reviseQuote.callsNeeded} 次调用；剩余修改轮次将变为 {reviseQuote.roundsRemainingAfter}；
                {reviseQuote.callsRemainingAfter === null ? "本任务不限调用次数" : `调用余额约余 ${reviseQuote.callsRemainingAfter} 次`}；{formatAutoCreationReviseQuoteBillingNote(run.budget.billing)}。
              </p>
            ) : null}
            {needsToken ? <input className={styles.input} aria-label="操作者令牌" type="password" value={token} onChange={(event) => setToken(event.target.value)} /> : null}
            {!pendingUserRevise && reviseQuote ? (
              <label className={styles.check} data-testid="auto-user-revise-confirm">
                <input type="checkbox" checked={reviseConfirm} disabled={busy} onChange={(event) => setReviseConfirm(event.target.checked)} />
                我确认消耗上述次数并开始改稿
              </label>
            ) : null}
            <div className={styles.actions}>
              <button
                className={styles.secondary}
                type="button"
                data-testid="auto-user-revise-preview"
                disabled={busy || pendingUserRevise !== null
                  || (selectedFindings.length === 0 && reviseInstruction.trim().length === 0)}
                onClick={() => void act(async () => {
                  const quoted = await client.userRevise(projectId, run.runId, {
                    findingIds: selectedFindings, instruction: reviseInstruction, confirm: false, token: needsToken ? token.trim() : "",
                  });
                  setRun(quoted.run);
                  setReviseQuote(quoted.quote ? {
                    callsNeeded: quoted.quote.callsNeeded,
                    roundsRemainingAfter: quoted.quote.roundsRemainingAfter,
                    callsRemainingAfter: quoted.quote.callsRemainingAfter,
                  } : null);
                  setReviseConfirm(false);
                  return quoted.run;
                }, "没有确认报价请求。")}
              >
                查看将消耗的次数
              </button>
              <button
                className={styles.primary}
                type="button"
                data-testid="auto-user-revise-start"
                disabled={busy || (!pendingUserRevise && (!reviseQuote || !reviseConfirm))}
                onClick={() => {
                  if (acting.current) return;
                  const identity: PendingAutoUserRevise = pendingUserRevise ?? {
                    version: 1,
                    projectId,
                    runId: run.runId,
                    key: crypto.randomUUID(),
                    findingIds: [...selectedFindings],
                    instruction: reviseInstruction,
                    confirmUncertainCallIds: [...uncertain],
                  };
                  if (!pendingUserRevise) {
                    savePendingUserRevise(identity);
                    setPendingUserRevise(identity);
                  }
                  void act(async () => {
                    try {
                      const next = await client.userRevise(projectId, identity.runId, {
                        episodeNumber: identity.episodeNumber,
                        findingIds: identity.findingIds,
                        instruction: identity.instruction,
                        confirm: true,
                        confirmUncertainCallIds: identity.confirmUncertainCallIds,
                        token: needsToken ? token.trim() : "",
                        idempotencyKey: identity.key,
                      });
                      clearPendingUserRevise(identity);
                      setPendingUserRevise(null);
                      setReviseQuote(null);
                      setReviseConfirm(false);
                      setSelectedFindings([]);
                      setReviseInstruction("");
                      return next.run;
                    } catch (caught) {
                      if (autoUserReviseRefused(caught)) {
                        clearPendingUserRevise(identity);
                        setPendingUserRevise(null);
                      }
                      throw caught;
                    }
                  }, "没有确认是否已开始改稿。重试会原样发送同一个请求（同一个请求标识和同一组意见/说明）。");
                }}
              >
                {pendingUserRevise ? "重试上次改稿请求" : "确认并开始改稿"}
              </button>
            </div>
          </section>
        ) : null}

        {canOfferPlaceScripts ? (
          <p className={styles.helper} data-testid="auto-place-scripts">
            {storyUpdateConflict
              ? "新剧本包可下载，但与作品中已保存/已审核的故事不是同一版本。重新人工审核故事后，或明确确认不一致后，才可写入分集草稿："
              : "故事经人工审核通过后，可以把各集剧本一次写入作品："}
            <button className={styles.textLink} type="button" data-testid="auto-place-scripts-button"
              disabled={busy || (needsStoryInconsistencyAck && !acceptStoryChanged)}
              onClick={() => void act(
                () => client.placeScripts(projectId, run.runId, needsStoryInconsistencyAck ? acceptStoryChanged : false),
                "写入没有确认。",
              )}>写入分集剧本草稿</button>
          </p>
        ) : null}
        {needsStoryInconsistencyAck && canOfferPlaceScripts ? (
          <label className={styles.check} data-testid="auto-accept-story-changed">
            <input type="checkbox" checked={acceptStoryChanged} onChange={(event) => setAcceptStoryChanged(event.target.checked)} />
            {storyUpdateConflict
              ? "我确认新剧本包与作品中已保存/已审核的故事不是同一版本，仍按新包写入分集草稿，并自行对照处理不一致。"
              : "审核通过的故事和生成剧本时用的故事不同（审核时改过）。我确认仍按 AI 生成的分集剧本写入草稿，之后再自行修改。"}
          </label>
        ) : null}
        {!canResume ? actionNotice : null}

        {storyProse?.length ? (
          <details className={`${autoStyles.section} ${autoStyles.episode}`} data-testid="auto-story-prose">
            <summary>
              <strong>故事正文</strong>
              <span className={autoStyles.episodeChevron} aria-hidden="true" />
            </summary>
            <article className={autoStyles.storyProse} aria-label="故事正文">
              {bible ? <h2>《{bible.title}》</h2> : null}
              {storyProse.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
            </article>
          </details>
        ) : null}

        {Object.keys(run.currentEpisodes).length > 0 ? (
          <AutoEpisodeStoryboards key={run.runId} projectId={projectId} runId={run.runId}
            autoQuote={false} storyboardSource={run.storyboardSource === "upload" ? "upload" : "history"}
            refreshKey={run.updatedAt}>
            {(storyboards) => <AutoEpisodeList run={run} bible={bible} outline={outline} storyboards={storyboards}
              continuation={run.state === "completed"
                ? <ShortSequelEntry projectId={projectId} afterEpisodeNo={run.episodeCount} />
                : undefined} />}
          </AutoEpisodeStoryboards>
        ) : null}

        <section className={autoStyles.section} aria-labelledby="auto-stages-title">
          <h2 id="auto-stages-title" className={styles.sectionTitle}>阶段</h2>
          <ol className={styles.steps} data-testid="auto-stages">
            {run.stages.map((stage) => (
              <li key={stage.stageKey} className={styles.step} data-stage={stage.stageKey} data-state={stage.state}>
                <span className={styles.stepName}>{autoStageLabel(stage.stageKey)}</span>
                <span className={styles.stepState}>{autoStageStateText(stage.state)}{stage.attemptNo > 1 ? `（第 ${String(stage.attemptNo)} 次）` : ""}</span>
                {stage.supersededBy ? <span className={styles.helper}>已被 {autoStageLabel(stage.supersededBy)} 取代</span> : null}
                {stage.upstreamChanged ? <span className={styles.warning}>上游内容已修改，这一版需要复核</span> : null}
                {stage.scriptSave === "saved" ? <span className={styles.helper} data-testid={`auto-script-save-${stage.stageKey}`}>已写入作品分集草稿</span> : null}
                {stage.scriptSave === "conflict" ? (
                  <span className={styles.warning} data-testid={`auto-script-save-${stage.stageKey}`}>这一集作品里已有剧本，没有覆盖（AI 版本保留在剧本包中）</span>
                ) : null}
                {stage !== stopped && stage.errorCode && stage.state !== "completed" ? <span className={styles.stepError}>{autoErrorText(stage.errorCode)}</span> : null}
                {stage === researchStage && researchRejectionDiagnostic ? (
                  <span className={styles.helper} data-testid="auto-rejection-diagnostic">
                    拒收片段「{researchRejectionDiagnostic.excerpt}」{researchRejectionDiagnostic.truncated ? "（片段已截断）" : ""}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </section>

        {sources ? (
          <section className={autoStyles.section} aria-labelledby="auto-sources-title" data-testid="auto-sources">
            <h2 id="auto-sources-title" className={styles.sectionTitle}>资料来源与限制</h2>
            <ul className={autoStyles.list}>
              {sources.sources.map((source) => (
                <li key={source.sourceId}>
                  {source.sourceId}｜{source.title}｜{source.status === "read" ? `已读取（${source.readScope}）` : `未读取（${source.status}）`}｜获取 {source.fetchedAt.slice(0, 10)}
                  {source.publishedAt ? `｜发布 ${source.publishedAt.slice(0, 10)}` : "｜发布日期未知"}｜{source.limitations}
                </li>
              ))}
            </ul>
            {sources.notes.map((note) => <p key={note} className={styles.warning}>{note}</p>)}
          </section>
        ) : null}

        {research ? (
          <section className={autoStyles.section} aria-labelledby="auto-research-title" data-testid="auto-research-detail">
            <h2 id="auto-research-title" className={styles.sectionTitle}>{market?.status === "unavailable" ? "AI 创作策划" : "研究与受众分析"}</h2>
            {run.researchMode === "limited" ? (
              <p className={styles.warning} data-testid="auto-research-limited">
                AI 创作策划：没有符合条件的近期市场资料，市场证据不可用。下面的受众和题材判断都是待验证的创作假设，验证计划尚未执行；方法引用只是写作方法，不是市场证据。这不是实时市场验证，也不是平台真实用户画像；文本剧本包完成不代表做过市场验证。
              </p>
            ) : null}
            {market?.status === "unavailable" ? (
              <p className={styles.helper} data-testid="auto-market-evidence">市场证据：不可用（服务端记录）。{market.note}</p>
            ) : (
              <>
                <p className={styles.helper}>有来源的事实</p>
                <ul className={autoStyles.list} data-testid="auto-facts">{research.facts.length > 0 ? research.facts.map((item) => <li key={item.id}>{item.statement}（{item.sourceIds.join("、")}：「{item.evidence}」）</li>) : <li>无（没有可引用的资料）</li>}</ul>
                <p className={styles.helper}>基于样本的观察</p>
                <ul className={autoStyles.list}>{research.observations.length > 0 ? research.observations.map((item) => <li key={item.id}>{item.statement}（{item.sourceIds.join("、")}）</li>) : <li>无</li>}</ul>
              </>
            )}
            <p className={styles.helper}>AI 创作假设与验证计划（假设未经验证；验证计划尚未执行，不是调查结果）</p>
            <ul className={autoStyles.list} data-testid="auto-hypotheses">
              {research.hypotheses.map((item, index) => (
                <li key={item.id}>
                  {item.id} 假设：{item.statement}{noticeMark(`hypotheses[${String(index)}].statement`)}
                  <br />验证计划：{item.howToVerify}{noticeMark(`hypotheses[${String(index)}].howToVerify`)}
                </li>
              ))}
            </ul>
            <p data-testid="auto-audience">
              目标观众（{research.audience.basis === "sourced" ? "有来源" : "受众待验证：拟定人群，不是平台真实用户画像"}）：{research.audience.primary}；观看需求：{research.audience.viewingNeeds.join("、")}；情绪诉求：{research.audience.emotionalAppeals.join("、")}
            </p>
            <ul className={autoStyles.list} data-testid="auto-opportunities">
              {research.opportunities.map((item, index) => <li key={index}>机会（AI 创作判断）：{item}{noticeMark(`opportunities[${String(index)}]`)}</li>)}
              {autoResearchHasServerRecord(research) ? null : (
                <>
                  <li data-testid="auto-legacy-limitations">局限（AI 填写，历史版本）：{research.limitations.join("；")}</li>
                  {research.appliedConstraints.length > 0 ? <li>采用的约束（AI 复述，历史版本）：{research.appliedConstraints.join("；")}</li> : null}
                </>
              )}
            </ul>
            <p className={styles.helper}>内容结构（参考方法原文是资料原文；本剧应用设计是本作品的创作设计，不是资料或市场结论）</p>
            <ol className={autoStyles.list} data-testid="auto-structure">
              {autoStructureViews(research).map((item, index) => item.version === "v1" ? (
                <li key={index} data-testid="auto-structure-legacy">
                  历史版本（未区分参考原文与本剧应用）：{item.pattern}：{item.why}{item.sourceIds.length > 0 ? `（${item.sourceIds.join("、")}）` : ""}
                </li>
              ) : (
                <li key={index}>
                  <span data-testid="auto-structure-reference">参考方法原文：{item.reference ? `${item.reference.sourceId}「${item.reference.quote}」` : "无（自主创作设计）"}</span>
                  <br />
                  <span data-testid="auto-structure-application">本剧应用设计：{item.application.pattern}：{item.application.why}</span>
                  {noticeMark(`contentStructure[${String(index)}].`)}
                </li>
              ))}
            </ol>
            {autoResearchHasServerRecord(research) ? (
              <>
                <p className={styles.helper}>用户设定与资料记录（来自用户设定和服务端记录，不是 AI 调研结论）</p>
                <ul className={autoStyles.list} data-testid="auto-server-record">
                  {research.serverRecord.settings.items.map((item) => <li key={item.key}>用户设定｜{item.label}：{item.value}</li>)}
                  <li>资料模式：{research.serverRecord.material.researchMode === "limited" ? "AI 创作策划（市场证据不可用，不是实时市场验证）" : "有可读取的市场资料"}</li>
                  {market ? <li data-testid="auto-server-market">市场证据：{market.status === "unavailable" ? "不可用" : "可用"}（{market.note}）</li> : null}
                  {research.serverRecord.material.read.map((item) => <li key={item.sourceId}>已读取：{item.sourceId}「{item.title}」（{item.readScope}）</li>)}
                  {research.serverRecord.material.unread.map((item) => <li key={item.sourceId}>未读取：{item.sourceId}「{item.title}」（{item.status}）</li>)}
                  {research.serverRecord.material.gaps.map((gap) => <li key={gap}>缺失说明：{gap}</li>)}
                </ul>
                <p className={styles.helper}>未核实提示（{autoUnverifiedHeading(researchNotices)}；相关文字只属于创作假设或设计，不是有来源的事实、平台用户画像或已验证的市场结论）</p>
                <ul className={autoStyles.list} data-testid="auto-unverified">
                  {researchNotices.length > 0 ? researchNotices.map((item) => <li key={`${item.field}:${item.token}`} className={styles.warning}>{autoNoticeText(item, research)}</li>) : <li>无</li>}
                </ul>
              </>
            ) : null}
          </section>
        ) : null}

        {directions && chosen ? (
          <section className={autoStyles.section} aria-labelledby="auto-direction-title" data-testid="auto-direction">
            <h2 id="auto-direction-title" className={styles.sectionTitle}>已选方向：{chosen.title}</h2>
            <p>{chosen.logline}</p>
            <ul className={autoStyles.list}>{directions.selection.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
            {directionNotices.length > 0 ? (
              <ul className={autoStyles.list} data-testid="auto-direction-unverified">
                {directionNotices.map((item) => <li key={`${item.field}:${item.token}`} className={styles.warning}>未核实提示：{autoNoticeText(item)}</li>)}
              </ul>
            ) : null}
            <details className={styles.more}>
              <summary>查看全部 {directions.candidates.length} 个方向</summary>
              <ul className={autoStyles.list}>
                {directions.candidates.map((item) => {
                  const score = directions.selection.scores.find((entry) => entry.id === item.id);
                  return <li key={item.id}>{item.id} {item.title}：{item.logline}（难度 {item.productionDifficulty}；内部得分 {score?.score.toFixed(2)}{score?.excluded ? `；排除：${score.excluded}` : ""}）</li>;
                })}
              </ul>
            </details>
          </section>
        ) : null}

        {bible ? (
          <section className={autoStyles.section} aria-labelledby="auto-bible-title">
            <h2 id="auto-bible-title" className={styles.sectionTitle}>故事设定：{bible.title}</h2>
            <p>{bible.logline}</p>
            <p>{bible.synopsis}</p>
            <ul className={autoStyles.list}>
              <li>结局：{bible.story.ending}</li>
              <li>反转：{bible.story.twist.reveal}（伏笔：{bible.story.twist.setups.join("；")}）</li>
              {bible.characters.map((item) => <li key={item.id}>{item.id} {item.name}（{item.presence === "on_screen" ? "出场" : "仅被提及"}）：{item.identity}；目标 {item.goal}；弱点 {item.weakness}</li>)}
              {bible.locations.map((item) => <li key={item.id}>{item.id} {item.name}（{item.intExt === "INT" ? "内景" : "外景"}·{item.timeOfDay}）：{item.layout}</li>)}
            </ul>
          </section>
        ) : null}

        {outline ? (
          <section className={autoStyles.section} aria-labelledby="auto-outline-title">
            <h2 id="auto-outline-title" className={styles.sectionTitle}>分集大纲</h2>
            <ol className={autoStyles.list}>{outline.episodes.map((item) => <li key={item.episodeNo}>第 {item.episodeNo} 集 {item.title}：{item.goal} → {item.turn} → {item.result}</li>)}</ol>
          </section>
        ) : null}

        {reviews.length > 0 ? (
          <section className={autoStyles.section} aria-labelledby="auto-reviews-title" data-testid="auto-reviews">
            <h2 id="auto-reviews-title" className={styles.sectionTitle}>质量检查与修改记录</h2>
            <p className={styles.helper}>检查由程序规则和独立的 AI 审阅完成，分数只是内部参考，不是质量认证，也不是人工审核。</p>
            {reviews.map((stage) => {
              const review = stage.output as AutoReviewOutput;
              return (
                <article key={stage.stageKey}>
                  <h3 className={styles.outlineTitle}>{autoStageLabel(stage.stageKey)}：{review.passed ? "通过" : "未通过"}</h3>
                  {review.retainedReviewKey && <p className={styles.helper}>本轮修改使问题加重，未采用。保留了{autoStageLabel(review.retainedReviewKey)}对应的稿件。</p>}
                  <ul className={autoStyles.list}>
                    {review.deterministic.map((item) => <li key={item.id}>[程序检查 {item.id}·{item.severity}] {item.target}：{item.detail}</li>)}
                    {review.issues.map((item) => <li key={item.id}>[AI 审阅 {item.id}·{item.severity}{item.evidenceVerified ? "" : "·原文未找到，未采用"}] {item.target}：{item.problem}（原文「{item.evidence}」；建议：{item.suggestion}）</li>)}
                    {review.deterministic.length + review.issues.length === 0 ? <li>没有发现需要修改的问题。</li> : null}
                  </ul>
                  <AutoViewerChecks checks={review.viewerChecks} />
                  <details className={styles.more}>
                    <summary>各项评价</summary>
                    <ul className={autoStyles.list}>{review.dimensions.map((item) => <li key={item.key}>{AUTO_REVIEW_DIMENSION_LABELS[item.key]}：{item.assessment}（内部参考 {item.internalScore}/5）</li>)}</ul>
                  </details>
                </article>
              );
            })}
            {revisions.map((stage) => (
              <p key={stage.stageKey}>{autoStageLabel(stage.stageKey)}：{(stage.output as AutoRevision).changes.map((item) => `${item.issueId} ${item.change}`).join("；")}</p>
            ))}
          </section>
        ) : null}

        <details className={styles.more} data-testid="auto-calls">
          <summary>调用记录（{run.calls.length} 次）</summary>
          <ul className={autoStyles.list}>
            {run.calls.map((call) => (
              <li key={call.callId} data-testid={`auto-call-${call.callId}`}>
                {formatAutoCreationCallRecord({
                  stageLabel: autoStageLabel(call.stageKey),
                  attemptNo: call.attemptNo,
                  stateText: autoStageStateText(call.state),
                  errorCode: call.errorCode,
                  providerLabel: storedTitleWritingProviderLabel(call.providerKey),
                  model: call.model,
                  providerRequestId: call.providerRequestId,
                  usage: call.usage,
                  billingStatus: call.billingStatus,
                  createdAt: call.createdAt,
                  finishedAt: call.finishedAt,
                })}
              </li>
            ))}
          </ul>
        </details>
      </main>
    </BeginnerShell>
  );
}

function AutoRecoverySummary({ stages }: { stages: readonly AutoCreationStageView[] }) {
  const records = stages.flatMap((stage) => {
    const recovery = readAutoStageRecovery(stage.stageKey, stage.state, stage.output, stage.recovery);
    return recovery ? [{ key: stage.stageKey, ...autoRecoveryNote(stage.stageKey, recovery) }] : [];
  });
  if (!records.length) return null;
  return (
    <details className={autoStyles.recovery} data-testid="auto-recovery">
      <summary>
        <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
          <circle cx="11" cy="11" r="11" fill="currentColor" />
          <path d="M6 11l3.4 3.4L16 7.8" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <strong>已自动处理 {records.length} 项</strong>
        <span className={autoStyles.recoveryAction}>
          <span>查看详情</span><span>收起详情</span>
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
            <path d="m4 7 5 5 5-5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className={autoStyles.recoveryHint}>处理这些问题未额外调用模型。</span>
      </summary>
      <dl>
        {records.map(({ key, title, text }) => (
          <div key={key}><dt>{title}</dt><dd>{text}</dd></div>
        ))}
      </dl>
    </details>
  );
}
