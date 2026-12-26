"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  autoCreationStartSchema, filmSettingsSchema, AUTO_CREATION_MAX_REVISION_ROUNDS, type FilmProductionOptions, type FilmProductionStart, type AutoBible, type AutoOutline, type ScriptWorkbenchSnapshot,
} from "@ai-drama/contracts";
import { AutoCreationClient, autoErrorText, autoHeadline, autoOptionsUnavailable, stageOf, writingCallCount, type AutoCreationRunView } from "../lib/auto-creation-client";
import { activeWriter, currentWriter, NEW_FILM_DRAFT, readNewFilmRequest, releaseRequest, retainRequest,
  filmInputForRequest, restoredWritingBudget, storyDirection, submitNewFilm, validGenre, writingOnly, writingRequest, writingDraftPolicySchema, type FilmStartDraft, type NewFilmRequest } from "../lib/film-creation";
import { refusedWritingStart, writingQuotaNotice, writingTaskCap } from "../lib/writing-quota";
import { FilmProductionClient, filmRequestDefinitivelyRejected } from "../lib/film-production-client";
import { useAutoCreationOptions } from "../lib/use-auto-creation-options";
import { useCreatorWritingAccess } from "../lib/creator-writing-access";
import { WORKBENCH_DRAFTS_CLEARED_EVENT } from "../lib/script-workbench-drafts";
import { ApiError } from "../lib/studio-client";
import { workbenchScriptText } from "@ai-drama/domain/script-workbench";
import { workbenchPlan, workbenchScript } from "../lib/script-workbench-model";
import { textOf } from "../lib/studio-model";
import { isEntityId } from "../lib/title-writing-client";
import { FilmAutoStart } from "./film-auto-start";
import { CreatorShell } from "./creator-shell";
import { emptyFilmStart } from "./film-production-start";
import { FilmWritingPlan } from "./film-writing-plan";
import { FilmWritingReview } from "./film-writing-review";
import { filmWritingPlans } from "../lib/film-writing-plan";
import { FilmWritingRecovery } from "./film-writing-recovery";
import { AutoEpisodeList } from "./auto-episode-list";
import styles from "./film-production.module.css";

export const FILM_VIEWS = [{ key: "flow", label: "创作流程" }, { key: "script", label: "剧本" }, { key: "shots", label: "分镜与提示词" }, { key: "videos", label: "视频回传" }, { key: "delivery", label: "成片预览" }] as const;
const film = new FilmProductionClient();
const writer = new AutoCreationClient();
const message = (e: unknown) => e instanceof ApiError ? e.detail : e instanceof Error ? e.message : "请求未完成，请重试。";

function Frame({ title, children, script, onView }: {
  title: string; children: ReactNode; script?: boolean; onView?: (script: boolean) => void;
}) {
  return <CreatorShell navigationMode="top" activePath="/studio" headerContent={<span title={title}>{title}</span>}
    topNavigation={<nav className={styles.navigation} aria-label="制作导航">
      {FILM_VIEWS.map(({ key, label }) => <button key={key} type="button" aria-current={key === (script ? "script" : "flow") ? "page" : undefined}
        disabled={key !== "flow" && !(key === "script" && onView)} onClick={() => onView?.(key === "script")}>{label}</button>)}
    </nav>}>
    <main className={styles.page} data-testid="film-production-workspace">{children}</main>
  </CreatorShell>;
}

type Existing = { id: string; title: string; premise?: string; episodeCount?: number; targetEpisodeSeconds?: number | null; writingMode?: string };

function newDraft() {
  const input = emptyFilmStart();
  input.policy.maxRevisionRounds = AUTO_CREATION_MAX_REVISION_ROUNDS;
  return { ...input, writingBudget: null };
}

type Handoff = { project: Existing; script: string; episode: number; runId: string };
export function NewFilm({ existing, initialOptions, handoff, onBack }: {
  existing?: Existing; initialOptions?: FilmProductionOptions | null; handoff?: Handoff; onBack?: () => void;
}) {
  const [options, setOptions] = useState(initialOptions ?? null);
  const [failure, setFailure] = useState("");
  const draftKey = handoff ? `ads-workbench-draft:film:continue:${handoff.runId}:${handoff.episode}` : existing ? `ads-workbench-draft:film:start:${existing.id}` : NEW_FILM_DRAFT;
  const [input, setInput] = useState<FilmStartDraft>(() => {
    const defaults = newDraft();
    if (existing) {
      defaults.idea = existing.premise ?? "";
      defaults.settings.episodeCount = existing.episodeCount ?? 1;
      defaults.settings.episodeSeconds = existing.targetEpisodeSeconds ?? 60;
    }
    if (handoff) { defaults.entry = "script"; defaults.authorScript = handoff.script; }
    return defaults;
  });
  const [pending, setPending] = useState<NewFilmRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [missingReceipt, setMissingReceipt] = useState("");
  const [error, setError] = useState("");
  const [draftSaved, setDraftSaved] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const locked = useRef(false);
  const alive = useRef(false);
  const textMode = writingOnly(options) && !handoff;
  const writing = useAutoCreationOptions(textMode);
  const provider = textMode && !writing.loading ? activeWriter(writing.options) : null;
  const access = useCreatorWritingAccess(!!provider && writing.options?.viewerIsCreator === true);
  const onlyText = !!provider && input.entry === "idea";
  const quota = onlyText && writing.options && !pending ? writingQuotaNotice(writing.options, input.settings.episodeCount, input.policy.maxRevisionRounds) : null;
  const noPlan = !!existing && (existing.writingMode === "series" || !existing.targetEpisodeSeconds || !existing.episodeCount);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    const clear = () => { alive.current = false; setInput(newDraft()); setPending(null); setDraftSaved(false); };
    window.addEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, clear);
    try {
      const saved = readNewFilmRequest();
      const raw = sessionStorage.getItem(draftKey);
      const refusal = sessionStorage.getItem(draftKey + ":refusal");
      if (refusal) setError(refusal);
      if (saved && (!existing || existing.id === saved.projectId)) { setInput({ ...saved.input, ...storyDirection(saved) }); setPending(saved); }
      else if (raw) {
        const draft = JSON.parse(raw) as FilmStartDraft;
        if (draft && typeof draft.idea === "string" && ["idea", "script"].includes(draft.entry)
          && filmSettingsSchema.safeParse(draft.settings).success && writingDraftPolicySchema.safeParse(draft.policy).success
          && autoCreationStartSchema.shape.callBudget.safeParse(draft.writingBudget).success) {
          const policy = { ...writingDraftPolicySchema.parse(draft.policy), allowUnpricedCalls: false };
          const settings = filmSettingsSchema.parse(draft.settings);
          setInput({ ...emptyFilmStart(), ...storyDirection(draft), policy, settings,
            writingBudget: restoredWritingBudget({ ...draft, settings, policy }), entry: draft.entry, idea: draft.idea,
            authorScript: typeof draft.authorScript === "string" ? draft.authorScript : undefined });
          setDraftSaved(true);
        }
      }
    } catch { setError("无法核实本机草稿或待处理请求，请先到我的作品检查进度。"); }
    setHydrated(true);
    if (!initialOptions) void film.options(controller.signal).then(value => {
      if (!controller.signal.aborted) setOptions(value);
    }).catch(() => { if (!controller.signal.aborted) setFailure("无法读取制作配置，请刷新后重试。"); });
    return () => { alive.current = false; controller.abort(); window.removeEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, clear); };
  }, [draftKey, initialOptions, existing]);

  function update(value: FilmStartDraft) {
    const draft = { ...value, policy: { ...value.policy, allowUnpricedCalls: false } };
    setInput(draft); setError("");
    try {
      sessionStorage.removeItem(draftKey + ":refusal");
      sessionStorage.setItem(draftKey, JSON.stringify(draft));
      setDraftSaved(true);
    } catch { setDraftSaved(false); setError("无法暂存输入，请在离开前复制正文。"); }
  }

  function openResult(request: NewFilmRequest, url: string) {
    try { sessionStorage.removeItem(draftKey); releaseRequest(request); } catch { /* The stored ID remains safe to replay. */ }
    window.location.assign(url);
  }

  // Receipt lookup is read-only, bound to the original key and independent of the current model or quota.
  async function reconcile(request: NewFilmRequest) {
    if (!request.projectId || !request.writing || !alive.current || locked.current) return;
    locked.current = true;
    setBusy(true); setError(""); setMissingReceipt("");
    try {
      const { receipt } = await film.studio.get<{ receipt: { projectId: string; runId: string } | null }>(
        `/projects/${request.projectId}/auto-runs/start-receipt`, { idempotencyKey: request.runKey });
      if (!alive.current) return;
      if (receipt === null) { setMissingReceipt(request.runKey); return; }
      if (receipt?.projectId !== request.projectId || !isEntityId(receipt.runId)) throw Error("无效回执");
      openResult(request, `/projects/${request.projectId}/film?view=script&writing=${receipt.runId}`);
    } catch {
      if (alive.current) setError("暂时无法核实回执，请稍后重查。没有重新提交。");
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function abandon(request: NewFilmRequest) {
    if (locked.current || !window.confirm("原请求可能已执行。放弃核实不会取消任务，再次提交可能重复计费。确认已查看我的作品并放弃核实？")) return;
    try { releaseRequest(request); setPending(null); setError(""); setMissingReceipt(""); }
    catch { setError("无法清除待核实的请求。"); }
  }

  async function start(value: FilmProductionStart, retry?: NewFilmRequest) {
    if (!alive.current || locked.current || !hydrated || (!retry && pending)) return;
    locked.current = true; setBusy(true); setError("");
    let job: NewFilmRequest | undefined;
    let sent = false;
    try {
      if (!retry && readNewFilmRequest()) throw Error("还有待确认的请求，请刷新查看。");
      const runKey = retry?.runKey ?? crypto.randomUUID();
      const genre = value.entry === "idea" ? input.genre?.trim() ?? "" : "";
      if (!retry && !validGenre(genre)) throw Error("请填写 20 字以内的剧本类型。");
      const direction = value.entry === "idea" ? storyDirection(input) : {};
      const request = retry ?? {
        ...direction,
        input: value, creator: value.policy.autoVideo === true || (!!provider && writing.options?.viewerIsCreator === true),
        projectKey: crypto.randomUUID(), runKey, projectId: existing?.id ?? null,
        writing: !value.policy.autoVideo && onlyText && writing.options ? writingRequest(value, writing.options, runKey, direction) : null,
      };
      if (existing && request.projectId !== existing.id) throw Error("此请求属于其他作品，请返回原作品核实。");
      if (!retry && request.writing) {
        const fresh = await currentWriter(writer);
        const selected = activeWriter(fresh);
        if (!selected || !fresh || request.writing.revisionRounds > fresh.revisionRounds.max || selected.providerKey !== request.writing.providerKey || selected.defaultModel !== request.writing.model ||
            request.creator !== (fresh?.viewerIsCreator === true)) throw Error("编剧配置有变化，请先核对我的作品和当前服务。");
        const cap = writingTaskCap(value.settings.episodeCount, request.writing.revisionRounds, fresh.unlimitedCalls);
        if (cap !== null && (request.writing.callBudget === null || request.writing.callBudget > cap)) {
          writing.recheck();
          throw Error("调用上限已变化，请重新确认调用设置。");
        }
        const latest = writingQuotaNotice(fresh, value.settings.episodeCount, request.writing.revisionRounds);
        if (latest?.blocked) {
          writing.recheck();
          throw Error(latest.text);
        }
        if (!await access.check()) return;
        if (existing && (existing.episodeCount !== value.settings.episodeCount || existing.targetEpisodeSeconds !== value.settings.episodeSeconds))
          throw Error("集数与时长需符合原作品的设置。其他规格请新建作品。");
      } else if (!retry && (!value.policy.autoVideo || !options?.enabled || !options.executorReady || !options.storageReady || options.blockers.length)) {
        throw Error("制作条件已变化，请刷新后再确认。");
      }
      if (!retry && value.policy.autoVideo) {
        if (!options?.videoGenerationEnabled || !options.autoVideo || options.autoVideo.configVersion !== value.policy.autoConfigVersion)
          throw Error("自动成片配置有变化，请刷新后重新确认预算。");
        await film.preflight(filmInputForRequest(request));
      }
      if (!alive.current) return;
      retainRequest(request);
      job = request; setPending(job); setMissingReceipt(""); sent = true;
      const url = await submitNewFilm(request, film, writer, next => { job = next; setPending(next); }, () => alive.current);
      if (!url || !alive.current) return;
      openResult(request, url);
    } catch (e) {
      if (!alive.current) return;
      if (!sent) setError(message(e));
      else if (job && (filmRequestDefinitivelyRejected(e) || (job.writing && refusedWritingStart(e))) && e instanceof ApiError && e.status !== 401) {
        access.recordRefusal(e);
        try { releaseRequest(job); setPending(null); } catch { /* Retain the original request. */ }
        if (job.projectId && !existing) {
          const key = `ads-workbench-draft:film:start:${job.projectId}`;
          try {
            sessionStorage.setItem(key, JSON.stringify({ ...job.input, ...storyDirection(job), policy: { ...job.input.policy, allowUnpricedCalls: false } }));
            sessionStorage.setItem(key + ":refusal", message(e));
            sessionStorage.removeItem(draftKey);
            window.location.assign(`/projects/${job.projectId}/film`);
          } catch { setError("作品已创建，请到我的作品中继续。"); return; }
        }
        setError(message(e));
      } else setError("未收到完整回执。设置已保留，请核实原请求，避免重复创建或扣费。");
    } finally { if (alive.current) { locked.current = false; setBusy(false); } }
  }
  const feedback = <>
    {failure || error || access.reason ? <p className={styles.error} role="alert">{failure || error || access.reason}</p> : null}
    {pending ? <section className={styles.notice} aria-label="请求待核实">
      <strong>上次启动尚未确认</strong><p>{pending.writing ? `仅编剧 · ${pending.writing.model} · ${pending.writing.callBudget === null ? "本任务不限次数" : `最多 ${pending.writing.callBudget} 次`}，费用未知` : pending.input.policy.autoVideo ? `自动成片 · 最多 ¥${pending.input.policy.maximumAmount} · ${pending.input.policy.maxCalls} 次` : "自动制作"}。</p>
      {pending.writing && pending.projectId && <button type="button" className={styles.secondary} disabled={busy}
        onClick={() => void reconcile(pending)}>查询上次请求</button>}
      {missingReceipt === pending.runKey && <p role="status">暂未查到回执，请先查看我的作品。</p>}
      {(!pending.writing || !pending.projectId || missingReceipt === pending.runKey) &&
        <button type="button" className={styles.secondary} disabled={busy} onClick={() => void start(pending.input, pending)}>按原请求重试（可能计费）</button>}
      <button type="button" className={styles.textButton} disabled={busy} onClick={() => abandon(pending)}>放弃核实</button>
      <a className={styles.textButton} href="/studio">查看我的作品</a></section> : null}
  </>;
  const config = !textMode && options?.videoGenerationEnabled ? options.autoVideo : undefined;
  const writerInfo = provider && writing.options ? {
    unlimitedCalls: writing.options.unlimitedCalls === true,
    directionRetry: writing.options.directionRetry === true,
    name: `${provider.label} · ${provider.defaultModel}`, maxRounds: writing.options.revisionRounds.max,
    blocked: access.blocked || noPlan || !!quota?.blocked,
  } : undefined;
  const status = <>
    {existing && <p className={styles.muted}>{existing.title}</p>}
    {feedback}
    {quota && !noPlan && !access.reason && !failure && <p role="status" className={quota.blocked ? styles.notice : styles.muted}>
      {quota.text !== error && quota.text}
      {quota.blocked && <button type="button" disabled={busy} className={styles.textButton}
        onClick={() => { setError(""); writing.recheck(); }}>重新检查额度</button>}
    </p>}
    {onBack && <button type="button" className={styles.textButton} disabled={busy} onClick={onBack}>返回本次编剧稿</button>}
    {(!hydrated || (!options && !failure) || (textMode && writing.loading)) && <p role="status">正在检查创作服务…</p>}
    {textMode && !provider && !writing.loading && <p className={styles.notice} role="alert">
      {autoOptionsUnavailable(writing.options) || "当前账号没有可直接使用的编剧服务。"}
      <button type="button" onClick={writing.recheck} className={styles.textButton}>重新检查</button></p>}
    {textMode && noPlan && <p className={styles.notice}>此作品不支持自动编剧，原内容已保留。<a href="/create" className={styles.textButton}>新建自动创作</a></p>}
    {options && !textMode && !config && <p className={styles.notice} role="alert">
      {options.blockers.map(b => b.message).join(" ") || "当前服务未启用自动制作，请联系管理员检查配置。"}</p>}
  </>;
  return <FilmAutoStart key={`${hydrated}:${config?.configVersion ?? writerInfo?.name ?? "checking"}:${writerInfo?.unlimitedCalls}`}
    input={input} draftSaved={draftSaved && !pending} config={config} options={options} writer={writerInfo} feedback={status}
    busy={busy} pending={!hydrated || !!pending} onChange={update} onStart={start} />;
}

type SavedScript = { episode: number; text: string };
async function savedScripts(projectId: string, signal: AbortSignal) {
  const snapshot = await film.studio.get<ScriptWorkbenchSnapshot>(`/projects/${projectId}/script-workbench`, { signal });
  if (snapshot.project.id !== projectId) throw Error("剧本不属于当前作品。");
  const cast = workbenchPlan(snapshot.story)?.bible.characters;
  return snapshot.episodes.flatMap(episode => {
    const revision = episode.script;
    if (!revision || revision.id !== episode.currentScriptRevisionId) return [];
    const script = workbenchScript(revision);
    const text = textOf(revision.content) || (script && workbenchScriptText(script, cast));
    return text ? [{ episode: episode.episodeNo, text }] : [];
  });
}

export function FilmWritingHistory({ projectId, title, writingId, options, initialView, children }: {
  projectId: string; title: string; writingId?: string; initialView: string; options: FilmProductionOptions | null; children?: ReactNode;
}) {
  const [run, setRun] = useState<AutoCreationRunView | null>(null);
  const [project, setProject] = useState<Existing>();
  const [scripts, setScripts] = useState<SavedScript[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState("");
  const [version, setVersion] = useState(0);
  const [script, setScript] = useState(initialView === "script");
  const [canceling, setCanceling] = useState(false);
  const [handoff, setHandoff] = useState<Handoff>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let id = writingId;
    let polling = false;
    function schedule() { timer = setTimeout(() => void refresh(), 3000); }
    async function refresh() {
      try {
        const result = id ? await writer.get(projectId, id) : await writer.latest(projectId, controller.signal);
        if (controller.signal.aborted) return;
        if (result) {
          if (!isEntityId(result.runId) || result.projectId !== projectId || (id && result.runId !== id)
            || !result.currentEpisodes || !Array.isArray(result.stages)) throw Error("编剧记录不完整。");
          id = result.runId;
          setRun(result);
          polling = result.state === "running";
          if (polling) schedule();
          else if (!writingId) {
            const saved = await savedScripts(projectId, controller.signal);
            if (controller.signal.aborted) return;
            setScripts(saved);
          }
        } else if (!id && result === null) {
          const saved = await savedScripts(projectId, controller.signal);
          if (controller.signal.aborted) return;
          setScripts(saved);
          if (!saved.length && (writingOnly(options) || options?.videoGenerationEnabled)) {
            const info = await film.project(projectId, controller.signal);
            if (controller.signal.aborted) return;
            setProject(info);
          }
        } else throw Error("没有收到有效的编剧记录。");
        setLoaded(true); setFailure("");
      } catch (e) {
        if (controller.signal.aborted) return;
        setFailure(message(e));
        if (polling && (!(e instanceof ApiError) || e.status >= 500 || e.status === 408 || e.status === 429)) schedule();
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [projectId, writingId, version, options]);

  if (loaded && !run && !scripts.length) {
    return project && (writingOnly(options) || options?.videoGenerationEnabled) ? <NewFilm existing={project} initialOptions={options} /> : children;
  }
  const canContinue = !!options?.enabled && options.executorReady && options.storageReady && options.videoGenerationEnabled
    && !!options.autoVideo && !options.blockers.length && options.entryModes.includes("script") && options.supportedAspectRatios.includes("9:16");
  if (handoff && handoff.project.id === projectId && handoff.runId === run?.runId) {
    return <NewFilm existing={handoff.project} initialOptions={options} handoff={handoff} onBack={() => setHandoff(undefined)} />;
  }
  async function cancel() {
    if (!run || canceling || !window.confirm("停止本次编剧？已完成的内容会保留。")) return;
    setCanceling(true);
    try { await writer.cancel(projectId, run.runId); setVersion(v => v + 1); }
    catch (e) { setFailure(message(e)); }
    finally { setCanceling(false); }
  }
  const next = canContinue && run ? (body: string, episode: number) => setHandoff({
    script: body, episode, runId: run.runId, project: { id: projectId, title, episodeCount: 1, targetEpisodeSeconds: run.episodeSeconds },
  }) : undefined;
  // Only review this run's complete, current package. Never displace a saved author script.
  if (script && loaded && run && !failure && !scripts.length) {
    const plans = filmWritingPlans(run);
    if (plans.length && plans.length === run.episodeCount) {
      return <FilmWritingReview key={`${run.runId}:${run.updatedAt}`} title={title} run={run} plans={plans}
        onFlow={() => setScript(false)} onContinue={next} refresh={result => {
          setRun(result);
          setVersion(v => v + 1);
        }} />;
    }
  }
  return <Frame title={title} script={script} onView={setScript}>
    <header className={styles.heading}><h1>{script ? "剧本" : "自动创作"}</h1>
      {run?.packageStatus === "ready" ? <a className={styles.secondary} download href={writer.packageUrl(projectId, run.runId, "markdown")}>{scripts.length ? "下载自动生成的剧本包" : "下载剧本"}</a> : null}
    </header>
    {failure ? <p role="alert" className={styles.error}>{failure} <button className={styles.textButton} onClick={() => setVersion(v => v+1)}>重新读取</button></p>
      : !loaded ? <p role="status">正在读取作品…</p> : null}
    {!script && !run && scripts.length > 0 && <section className={styles.card}>
      <h2>已保存 {scripts.length} 集剧本</h2>
      <button className={styles.secondary} onClick={() => setScript(true)}>查看剧本</button>
    </section>}
    {run && <section className={styles.card}>
      <h2 aria-live="polite">{autoHeadline(run)}</h2>
      <p className={styles.muted}>{writingCallCount(run)}</p>
      {run.errorCode && <p role="alert">{autoErrorText(run.errorCode) || "编剧未完成，已保留现有内容。"}</p>}
      {run.state === "running" && !run.cancelRequested && <button className={styles.secondary} disabled={canceling} onClick={() => void cancel()}>停止编剧</button>}
      <FilmWritingRecovery key={run.runId} run={run} refresh={() => setVersion(v => v + 1)} />
      {!script && (scripts.length > 0 || Object.keys(run.currentEpisodes).length > 0) && <button className={styles.secondary} onClick={() => setScript(true)}>查看剧本</button>}
      {script && <AutoEpisodeList run={run} saved={scripts} bible={stageOf(run, "bible")?.output as AutoBible | undefined}
        outline={stageOf(run, "outline")?.output as AutoOutline | undefined} />}
    </section>}
    {run && <FilmWritingPlan key={run.runId} run={run} onContinue={next} />}
    {script && !run && scripts.map(item => <section className={styles.card} key={item.episode}><h2>第 {item.episode} 集</h2><div className={styles.prose}>{item.text}</div></section>)}
  </Frame>;
}
