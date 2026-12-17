"use client";

import { confirmWriting, type CreatedText, type WritingTarget } from "../lib/confirm-writing";
import { LineAudition, auditionLine } from "./line-audition";
import { createPortal } from "react-dom";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { CreatorShell } from "./creator-shell";
import { WorkbenchWritingScope, WritingBadge, WritingLinePairs, differingLines, useWorkbenchWriting, writingStatus, type WritingRevision } from "./workbench-writing";
import { TITLE_WRITING_MAX_EPISODES, type EpisodeEdit } from "@ai-drama/contracts";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { canAdopt, type FrozenWritingContext, type WritingTargetSnapshot } from "@ai-drama/domain/writing-assistant";
import { MAX_MANUAL_MEDIA_RETRIES, mediaRetryDecision, type MediaRetryRejection } from "@ai-drama/domain/media-retry";
import { ComposePreflight } from "./compose-preflight";
import { adoptStructuredEpisodeEdit } from "../lib/structured-episode-edit";
import { ReviewAssistant } from "./review-assistant";
import { WritingAssistant } from "./writing-assistant";
import { CharacterReferencePanel } from "./character-reference-panel";
import { EpisodeComposePreflight } from "./episode-compose-preflight";
import { WorkbenchBadge, WorkbenchFrame, type WorkbenchFocus as Focus } from "./workbench-navigation";
import { ScriptBreakdownPanel } from "./script-breakdown-panel";
import { VimaxPreviewPanel } from "./vimax-preview-panel";
import { RealMediaPanel } from "./real-media-panel";
import { StoryboardRows, StoryboardShotMedia, StoryboardShotPreview, type StoryboardShot } from "./storyboard-rows";
import { SpeechBatchPanel } from "./speech-batch-panel";
import { ApiError, StudioClient } from "../lib/studio-client";
import {
  MEDIA_WORKFLOW_TYPES,
  REFERENCE_WORKFLOW_TYPE,
  projectEpisodeNumbers,
  useProjectBase,
  useRevisionRefresh,
  type Aggregate,
  type EpisodeRecord,
  type ProjectRecord,
  type StoryRevision,
  type WorkflowAttempt,
  type WorkflowRun,
} from "../lib/project-base";
import {
  LIMITS,
  TEXT_WORKFLOW_TYPES,
  aggregateVersion,
  applyPage,
  applyTextContent,
  clearActiveDraft,
  clearDraft,
  confirmConflictDraft,
  currentStoryRevision,
  describeRevision,
  attachSeenBaseline,
  diffJson,
  displayedConflict,
  draftStorageKey,
  fingerprintOf,
  type DraftRecord,
  isSimpleContent,
  nextDraft,
  parseContentObject,
  readActiveDraftKey,
  readDraft,
  releaseSubmittedDraft,
  rememberActiveDraft,
  reviewActions,
  reviewRequest,
  shouldApplyLoad,
  shouldPoll,
  sourceUsable,
  stableJson,
  textOf,
  writeDraft,
  type PageState,
} from "../lib/studio-model";

const client = new StudioClient();
const EMPTY_CONTENT: Record<string, unknown> = { text: "" };
const BODY_FIELD = "creator-body-field mt-1 w-full min-h-48 max-h-[70vh] resize-y rounded border border-neutral-300 px-3 py-2";

function mediaTaskLabel(type: string): string {
  if (type === "MEDIA_VIDEO") return "视频";
  if (type === "MEDIA_TTS") return "配音";
  if (type === "MEDIA_SUBTITLE") return "字幕";
  if (type === "MEDIA_MUSIC") return "音乐";
  if (type === "MEDIA_COMPOSE") return "本地合成";
  return "图片";
}

function taskStatusLabel(state: string): string {
  if (state === "SUCCEEDED") return "成功 SUCCEEDED";
  if (state === "FAILED" || state === "PARTIAL_FAILED") return `失败 ${state}`;
  if (state === "CANCELED") return "已取消 CANCELED";
  return `进行中 ${state}`;
}

const MEDIA_RETRY_REASONS: Record<MediaRetryRejection, string> = {
  NOT_MEDIA: "不是 Mock 媒体任务",
  COMPOSE: "合成需重新预检后提交",
  NOT_TERMINAL: "任务尚未失败或取消",
  SUCCEEDED: "任务已成功，请在镜头页再次生成",
  UNKNOWN_OUTCOME: "结果未知，可能已执行，请在镜头页再次生成",
  ERROR_NOT_RETRYABLE: "该错误重试也不会改变结果",
};

interface ScriptRevision {
  reviewNote?: string | null;
  staleReason?: string | null;
  id: string;
  revisionNo: number;
  sourceStoryRevisionId: string;
  content: unknown;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
}

interface EntityRevision {
  id: string;
  revisionNo: number;
  content: unknown;
  sourceScriptRevisionId: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
  reviewNote?: string | null;
}

interface SceneRevision {
  id: string;
  revisionNo: number;
  sourceScriptRevisionId: string;
  locationRevisionId: string | null;
  ordinal: number;
  heading: string;
  timeOfDay: string | null;
  summary: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
}

interface ShotRevision {
  id: string;
  revisionNo: number;
  sourceSceneRevisionId: string;
  ordinal: number;
  shotType: string;
  camera: string;
  action: string;
  dialogue: string | null;
  durationHint: string | null;
  /** Planned seconds × 1000 (a writing plan, not a measured length); null when none was planned. */
  plannedDurationMs?: number | null;
  promptText: string;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
}

/** Planned seconds typed in a shot form: "" is no plan; anything else must be a whole number of seconds from 1 to 15. */
export function plannedDurationOf(seconds: string): { ok: true; ms: number | null } | { ok: false } {
  const trimmed = seconds.trim();
  if (trimmed.length === 0) return { ok: true, ms: null };
  if (!/^\d{1,2}$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  return value >= 1 && value <= 15 ? { ok: true, ms: value * 1000 } : { ok: false };
}

function plannedSecondsText(record: Record<string, unknown> | null, current: number | null | undefined): string {
  if (record && "plannedDurationMs" in record) {
    return typeof record.plannedDurationMs === "number" ? String(record.plannedDurationMs / 1000) : "";
  }
  return typeof current === "number" ? String(current / 1000) : "";
}

const REVIEW_TEXT: Record<string, string> = {
  DRAFT: "草稿 DRAFT",
  IN_REVIEW: "审核中 IN_REVIEW",
  APPROVED: "已通过 APPROVED",
  REJECTED: "已退回 REJECTED",
};

const FRESH_TEXT: Record<string, string> = {
  CURRENT: "新鲜 CURRENT",
  STALE: "已过期 STALE",
};

function focusLabel(focus: Focus): string {
  switch (focus.kind) {
    case "story": return "故事";
    case "script": return `第 ${focus.episodeNo} 集剧本`;
    case "episode-compose": return `第 ${focus.episodeNo} 集多镜编排`;
    case "character": return "角色";
    case "location": return "场地";
    case "scene": return `第 ${focus.episodeNo} 集场景`;
    case "shot": return `第 ${focus.episodeNo} 集镜头`;
    default: return "对象";
  }
}

const InspectContext = createContext<{
  visible: boolean;
  writingFold?: boolean;
  toggleInspect?: () => void;
  openInspect: () => void;
  registerInspect: () => void;
  unregisterInspect: () => void;
}>({
  visible: true,
  openInspect: () => undefined,
  registerInspect: () => undefined,
  unregisterInspect: () => undefined,
});

function EditorGrid({ children, simple }: { children: ReactNode; simple?: boolean }) {
  const { visible } = useContext(InspectContext);
  return <div className={`creator-editor-grid grid gap-4 ${visible && !simple ? "xl:grid-cols-[minmax(0,1fr)_20rem]" : ""}`}>{children}</div>;
}

function InspectSlot({ children, status }: { children: ReactNode; status?: string | null }) {
  const { visible, writingFold, toggleInspect, registerInspect, unregisterInspect } = useContext(InspectContext);
  useEffect(() => {
    registerInspect();
    return () => unregisterInspect();
  }, [registerInspect, unregisterInspect]);
  return (
    <div className={visible || writingFold ? "wb-inspect-slot" : "hidden"}>
      {writingFold && <button type="button" className="wb-fold-trigger" aria-expanded={visible} onClick={toggleInspect}>
        版本与审核 <WorkbenchBadge status={status}/><span aria-hidden="true">{visible ? "⌃" : "⌄"}</span>
      </button>}
      <aside aria-label="检查面板" className={visible ? "min-w-0 [overflow-wrap:anywhere]" : "hidden"}>{children}</aside>
    </div>
  );
}

const scriptSections = ["#script-breakdown", "#storyboard-plan", "#episode-speech", "#episode-scenes"];

function focusQuery(focus: Focus): string {
  const params = new URLSearchParams();
  params.set("focus", focus.kind);
  if ("episodeNo" in focus) params.set("episode", String(focus.episodeNo));
  if ("sceneId" in focus) params.set("scene", focus.sceneId);
  if (focus.kind === "character" && focus.characterId) params.set("character", focus.characterId);
  if ("shotId" in focus) params.set("shot", focus.shotId);
  return params.toString();
}

export function Workbench({ projectId }: { projectId: string }) {
  return <ProjectWorkbench key={projectId} projectId={projectId}/>;
}

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const base = useProjectBase(projectId, "工作台加载失败");
  const { project, episodes, stories, characters, locations, loading, error, refreshEpoch, imageEpoch,
    reloadBase } = base;
  const [focus, setFocus] = useState<Focus>({ kind: "story" });
  const [focusInitialized, setFocusInitialized] = useState(false);
  const [scriptHandoff, setScriptHandoff] = useState<{ episodeNo: number; hash: string; revisionId: string | null } | null>(null);
  const [wide, setWide] = useState(false);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState(true);
  const [inspectCount, setInspectCount] = useState(0);
  const wideRef = useRef(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(min-width: 1280px)");
    const apply = (event?: MediaQueryListEvent) => {
      const nextWide = typeof event?.matches === "boolean" ? event.matches : query.matches;
      wideRef.current = nextWide;
      setWide(nextWide);
      if (!nextWide) setNarrowOpen(false);
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);
  const toggleInspect = useCallback(() => {
    if (wideRef.current) setDesktopOpen((open) => !open);
    else setNarrowOpen((open) => !open);
  }, []);
  const registerInspect = useCallback(() => setInspectCount((count) => count + 1), []);
  const openInspect = useCallback(() => {
    if (wideRef.current) setDesktopOpen(true);
    else setNarrowOpen(true);
  }, []);
  const unregisterInspect = useCallback(() => setInspectCount((count) => count - 1), []);
  const inspectVisible = wide ? desktopOpen : narrowOpen;
  const writingFocus = focus.kind === "script" || focus.kind === "story";
  const writingFold = !wide && writingFocus;
  const inspect = useMemo(
    () => ({ visible: inspectVisible, writingFold, toggleInspect, openInspect, registerInspect, unregisterInspect }),
    [inspectVisible, writingFold, toggleInspect, openInspect, registerInspect, unregisterInspect],
  );
  const [tasksOpen, setTasksOpen] = useState(false);
  const selectedItem = focusQuery(focus);
  const [saveStates, setSaveStates] = useState<Record<string, string>>({});
  const saveState = saveStates[selectedItem] ?? "未修改";
  const setSaveState = useCallback((value: string) => {
    setSaveStates(previous => previous[selectedItem] === value ? previous : { ...previous, [selectedItem]: value });
  }, [selectedItem]);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const kind = params.get("focus");
    const episodeNo = Number(params.get("episode") ?? "1");
    const sceneId = params.get("scene") ?? "";
    const shotId = params.get("shot") ?? "";
    if (kind === "script") {
      setFocus({ kind, episodeNo });
      if (scriptSections.includes(window.location.hash)) {
        setScriptHandoff({ episodeNo, hash: window.location.hash, revisionId: params.get("fromScript") });
      }
    }
    else if (kind === "episode-compose") setFocus({ kind, episodeNo });
    else if (kind === "scene" && sceneId) setFocus({ kind, episodeNo, sceneId });
    else if (kind === "shot" && sceneId && shotId) setFocus({ kind, episodeNo, sceneId, shotId });
    else if (kind === "character") {
      const id = params.get("character") ?? "";
      setFocus(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? { kind, characterId: id } : { kind });
    } else if (kind === "location" || kind === "story") setFocus({ kind });
    setFocusInitialized(true);
  }, []);

  useEffect(() => {
    if (!focusInitialized) return;
    const query = focusQuery(focus);
    const section = focus.kind === "script" && scriptHandoff?.episodeNo === focus.episodeNo ? scriptHandoff : null;
    const revision = section?.hash === "#storyboard-plan" && section.revisionId ? `&fromScript=${encodeURIComponent(section.revisionId)}` : "";
    window.history.replaceState(null, "", `/projects/${projectId}?${query}${revision}${section?.hash ?? ""}`);
    if (scriptHandoff && !section) setScriptHandoff(null);
  }, [focus, focusInitialized, projectId, scriptHandoff]);

  function choose(next: Focus) {
    setFocus(next);
    base.keepScopedPages();
  }

  function more(kind: "stories" | "characters" | "locations") {
    return base.more(kind);
  }

  const episodeNumbers = project ? projectEpisodeNumbers(project) : [];
  const focusedEpisode = "episodeNo" in focus ? episodes.find(item => item.episodeNo === focus.episodeNo) ?? null : null;
  const storyCurrent = currentStoryRevision(stories?.items ?? []);
  const storyboardFocused = focus.kind === "scene" || focus.kind === "shot";
  const writingStatus = focus.kind === "story" ? storyCurrent?.reviewStatus : focusedEpisode?.currentScriptReviewStatus;
  useEffect(() => {
    if (!wide && writingFocus) setNarrowOpen(writingStatus === "IN_REVIEW");
  }, [selectedItem, wide, writingFocus, writingStatus]);

  return (
    <InspectContext.Provider value={inspect}>
    <CreatorShell activePath="/studio">
    <main className="creator-workbench min-h-screen bg-neutral-100 text-neutral-900" data-writing={writingFocus || undefined}>
      <WorkbenchFrame projectId={projectId} project={project} episodes={episodes}
        storyReady={storyCurrent?.reviewStatus === "APPROVED" && storyCurrent.freshnessStatus === "CURRENT"}
        storyStatus={storyCurrent?.reviewStatus} focus={focus} focusLabel={focusLabel(focus)}
        saveState={saveState === "未保存" ? "有未保存修改" : saveState}
        characters={`${characters?.items.length ?? 0}${characters?.nextCursor ? "+" : ""}`}
        locations={`${locations?.items.length ?? 0}${locations?.nextCursor ? "+" : ""}`}
        activeTasks={base.allRuns.filter(run => shouldPoll(run.status, false)).length}
        wide={wide} inspectVisible={inspectVisible} onInspect={toggleInspect} onTasks={() => setTasksOpen(true)} onChoose={choose}
        loading={loading} error={error} refreshFailed={base.refreshFailed} refreshPaused={base.refreshPaused} onRetry={() => void base.retryNow()}>
          {project && focus.kind === "story" ? (
            <WorkbenchWritingScope key={selectedItem}><StoryPane
              project={project}
              stories={stories}
              onMore={() => void more("stories")}
              onSaved={base.reloadAfterWrite}
              onStatus={setSaveState}
            /></WorkbenchWritingScope>
          ) : null}
          {project && focus.kind === "episode-compose" ? (
            <EpisodeComposePreflight
              projectId={projectId}
              episodeNo={focus.episodeNo}
              episodeId={focusedEpisode?.id ?? null}
            />
          ) : null}
          {project && focus.kind === "script" ? (
            <WorkbenchWritingScope key={selectedItem}><ScriptPane
              projectId={projectId}
              projectVersion={project.version}
              episodeCount={episodeNumbers.length}
              episode={focusedEpisode}
              directorHandoff={scriptHandoff?.hash === "#storyboard-plan" && scriptHandoff.episodeNo === focus.episodeNo ? scriptHandoff : undefined}
              textOnly={project.writingMode === "series"}
              storyCurrent={storyCurrent}
              premise={project.premise}
              refreshEpoch={refreshEpoch}
              onSaved={base.reloadAfterWrite}
              onStatus={setSaveState}
              onOpenScene={(sceneId) => choose({ kind: "scene", episodeNo: focus.episodeNo, sceneId })}
            /></WorkbenchWritingScope>
          ) : null}
          {project && (focus.kind === "character" || focus.kind === "location") ? (
            <EntityPane
              project={project}
              kind={focus.kind}
              focus={focus.kind === "character" && focus.characterId ? { entityId: focus.characterId, nonce: 1 } : null}
              page={focus.kind === "character" ? characters : locations}
              episodes={episodes}
              onMore={() => void more(focus.kind === "character" ? "characters" : "locations")}
              onSaved={base.reloadAfterWrite}
              onStatus={setSaveState}
              referenceEpoch={base.referenceEpoch}
              onReferenceAccepted={base.reloadForProject}
            />
          ) : null}
          {project && storyboardFocused ? (
            <ScenePane
              projectId={projectId}
              episode={focusedEpisode}
              sceneId={focus.sceneId}
              shotId={focus.kind === "shot" ? focus.shotId : null}
              runs={base.allRuns}
              refreshEpoch={refreshEpoch}
              imageEpoch={imageEpoch}
              locations={locations?.items ?? []}
              onSaved={base.reloadAfterWrite}
              onStatus={setSaveState}
              onViewEpisode={() => choose({ kind: "episode-compose", episodeNo: focus.episodeNo })}
              onOpenShot={(shotId) => choose(shotId === null
                ? { kind: "scene", episodeNo: focus.episodeNo, sceneId: focus.sceneId }
                : { kind: "shot", episodeNo: focus.episodeNo, sceneId: focus.sceneId, shotId })}
            />
          ) : null}
          {!loading && project && inspectVisible && inspectCount === 0 && !(focus.kind === "script" && focusedEpisode) ? (
            <p className="mt-4 rounded-lg bg-white p-4 text-sm [overflow-wrap:anywhere]" role="status">当前内容没有版本、比较、来源或审核。</p>
          ) : null}
      </WorkbenchFrame>
      {tasksOpen ? (
        <TaskDrawer
          projectId={projectId}
          runs={base.allRuns}
          showOverview={writingFocus}
          onClose={() => setTasksOpen(false)}
          onChanged={reloadBase}
        />
      ) : null}
    </main>
    </CreatorShell>
    </InspectContext.Provider>
  );
}

interface QuickWriting {
  stale: boolean;
  onNext?: () => void;
  placeScripts?: () => Promise<void>;
}

export function StoryPane(props: {
  quick?: QuickWriting;
  project: ProjectRecord;
  stories: PageState<StoryRevision> | null;
  onMore: () => void;
  onSaved: () => Promise<void>;
  onStatus: (value: string) => void;
}) {
  const current = currentStoryRevision(props.stories?.items ?? []);
  const episodeCount = projectEpisodeNumbers(props.project).length;
  return (
    <EditorGrid simple={!!props.quick}>
        <ContentEditor
          quick={props.quick}
          current={current}
          title="故事"
          projectId={props.project.id}
          workbenchRevision={{ revisionNo: current?.revisionNo ?? 0, status: current?.reviewStatus ?? "DRAFT", freshness: current?.freshnessStatus }}
          entityKey="story"
          baseRevisionId={current?.id ?? null}
          content={current?.content ?? EMPTY_CONTENT}
          empty={describeRevision(current ? { id: current.id } : null) === "empty"}
          ifMatch={aggregateVersion("story", { projectVersion: props.project.version })}
          readConflict={async () => {
            const [nextProject, page] = await Promise.all([
              client.get<ProjectRecord>(`/projects/${props.project.id}`),
              client.get<{ items: StoryRevision[] }>(`/projects/${props.project.id}/stories`),
            ]);
            const latest = currentStoryRevision(page.items);
            return { ifMatch: nextProject.version, server: latest?.content ?? { text: "" }, revisionNo: latest?.revisionNo ?? 0 };
          }}
        onStatus={props.onStatus}
          onSubmit={async (content, draft) => {
          return (await client.write<CreatedText>({
            path: `/projects/${props.project.id}/stories`,
            body: { content },
            idempotencyKey: draft.idempotencyKey,
            ifMatch: draft.ifMatch ?? undefined,
          })).body;
        }}
        onSaved={props.onSaved}
        assistantUnavailableReason={episodeCount > TITLE_WRITING_MAX_EPISODES
          ? "请在系列编剧页生成故事，或在下方编辑并保存。"
          : undefined}
        assistant={{
          mode: "story",
          episodeCount,
          episodeNo: null,
          premise: props.project.premise,
          confirmedMaterials: "",
          loaded: props.stories !== null,
        }}
      />
      {!props.quick && <InspectSlot status={current?.reviewStatus}>
      <RevisionColumn
        items={(props.stories?.items ?? []).map((item) => ({
          id: item.id,
          revisionNo: item.revisionNo,
          reviewStatus: item.reviewStatus,
          freshnessStatus: item.freshnessStatus,
          reviewVersion: item.reviewVersion,
          source: "",
          note: item.reviewNote,
          staleReason: item.staleReason,
          body: item.content,
        }))}
        currentId={current?.id ?? null}
        nextCursor={props.stories?.nextCursor ?? null}
        onMore={props.onMore}
        ifMatch={props.project.version}
        reviewPath={(revisionId) => `/projects/${props.project.id}/stories/${revisionId}/review`}
        onSaved={props.onSaved}
      />
      </InspectSlot>}
    </EditorGrid>
  );
}

export function usesSeriesWritingPage(episodeCount: number, episodeNo: number): boolean {
  return episodeCount > TITLE_WRITING_MAX_EPISODES && episodeNo > 3;
}

interface ScriptPaneProps {
  quick?: QuickWriting;
  projectId: string;
  projectVersion: number;
  episodeCount: number;
  episode: EpisodeRecord | null;
  storyCurrent: StoryRevision | null;
  refreshEpoch: number;
  onSaved: () => Promise<void>;
  onStatus: (value: string) => void;
  onOpenScene: (sceneId: string) => void;
  premise: string;
  directorHandoff?: { revisionId: string | null };
  /** Text only (a series work): the script editor and its reviews, without the breakdown and scene panels or their reads. */
  textOnly?: boolean;
}

export function ScriptPane(props: ScriptPaneProps) {
  if (!props.episode) return <p>这一集还不存在。请先通过故事审核。</p>;
  return <EpisodeScript key={`${props.projectId}:${props.episode.id}`} {...props} episode={props.episode} />;
}

function EpisodeScript(props: ScriptPaneProps & { episode: EpisodeRecord }) {
  const [scripts, setScripts] = useState<PageState<ScriptRevision> | null>(null);
  const [scenes, setScenes] = useState<PageState<Aggregate> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadToken = useRef(0);
  const openedHandoffSection = useRef("");
  const writing = useWorkbenchWriting();
  const [scenesExpanded, setScenesExpanded] = useState(false);
  const episode = props.episode;
  const episodeId = episode.id;
  const skipScenes = !!props.quick && !scenesExpanded;
  const scriptScope = `${props.projectId}:${episodeId}:${episode.currentScriptRevisionId ?? "new"}`;

  const activeScriptScope = useRef<string | null>(scriptScope);
  const load = useCallback(async () => {
    if (activeScriptScope.current !== scriptScope) return;
    const request = ++loadToken.current;
    const path = `/projects/${props.projectId}/episodes/${episodeId}`;
    setError(null);
    const scriptRead = client.get<{ items: ScriptRevision[]; nextCursor: string | null }>(`${path}/scripts`).then(page => {
      if (shouldApplyLoad(request, loadToken.current)) setScripts(applyPage(null, { scope: scriptScope, ...page, append: false }));
    });
    const [scriptPage, scenePage] = await Promise.allSettled([
      scriptRead,
      props.textOnly || skipScenes ? null : client.get<{ items: Aggregate[]; nextCursor: string | null }>(`${path}/scenes`),
    ]);
    if (!shouldApplyLoad(request, loadToken.current)) return;
    if (scenePage.status === "fulfilled" && scenePage.value) {
      setScenes(applyPage(null, { scope: `${props.projectId}:${episodeId}`, ...scenePage.value, append: false }));
    }
    if (scriptPage.status === "rejected" || scenePage.status === "rejected") {
      const message = scriptPage.status === "rejected" ? "剧本读取失败" : "场景读取失败";
      setError(message);
      throw new Error(message);
    }
  }, [props.projectId, episodeId, scriptScope, props.textOnly, skipScenes]);

  useEffect(() => {
    activeScriptScope.current = scriptScope;
    void load().catch(() => undefined);
    return () => {
      activeScriptScope.current = null;
      loadToken.current += 1;
    };
  }, [load, scriptScope, props.refreshEpoch, episode.rowVersion]);

  useEffect(() => {
    if (props.textOnly || scripts === null) return;
    const anchor = window.location.hash.slice(1);
    if (!scriptSections.includes(`#${anchor}`)) return;
    const target = `${episodeId}:${anchor}`;
    if (openedHandoffSection.current === target) return;
    const section = document.getElementById(anchor);
    if (section) {
      openedHandoffSection.current = target;
      setScenesExpanded(true);
      requestAnimationFrame(() => section.scrollIntoView?.({ block: "start" }));
    }
  }, [episodeId, props.textOnly, scripts, scenes]);

  const readError = error && (
    <div role="alert">{error}。<button type="button" className="underline" onClick={() => { void load().catch(() => undefined); }}>重新读取</button></div>
  );
  if (scripts?.scope !== scriptScope) return readError || <p role="status">正在读取剧本…</p>;

  const current = scripts.items.find(item => item.id === episode.currentScriptRevisionId) ?? null;
  const scriptReady = episode.currentScriptRevisionId !== null
    && episode.currentScriptRevisionId === episode.approvedScriptRevisionId
    && episode.currentScriptReviewStatus === "APPROVED" && episode.currentScriptFreshnessStatus === "CURRENT";
  const currentNotLoaded = Boolean(episode.currentScriptRevisionId) && current === null;
  const source = props.storyCurrent ? sourceUsable({
    reviewStatus: props.storyCurrent.reviewStatus,
    freshnessStatus: props.storyCurrent.freshnessStatus,
    currentId: props.storyCurrent.id,
    approvedId: props.storyCurrent.reviewStatus === "APPROVED" && props.storyCurrent.freshnessStatus === "CURRENT" ? props.storyCurrent.id : null,
    revisionId: props.storyCurrent.id,
  }) : { usable: false, reason: "还没有故事版本" };

  return (
    <div className="space-y-4">
      {readError}
      <EditorGrid simple={!!props.quick}>
        {currentNotLoaded ? (
          <p role="status">当前剧本不在已加载的版本里。{scripts.nextCursor ? "请加载更多版本。" : (
            <button type="button" className="underline" onClick={() => { void load().catch(() => undefined); }}>重新读取剧本</button>
          )}</p>
        ) : <ContentEditor
          quick={props.quick && { ...props.quick, stale: props.quick.stale || error === "剧本读取失败" ||
            (!!current && (current.reviewStatus !== episode.currentScriptReviewStatus ||
              current.freshnessStatus !== episode.currentScriptFreshnessStatus ||
              (current.reviewStatus === "APPROVED" && !scriptReady))) }}
          current={current}
          title={writing ? [`第 ${episode.episodeNo} 集`, episode.title].filter(Boolean).join(" · ") : `第 ${episode.episodeNo} 集剧本`}
          workbenchRevision={{ revisionNo: current?.revisionNo ?? 0, status: current?.reviewStatus ?? "DRAFT", freshness: current?.freshnessStatus }}
          projectId={props.projectId}
          entityKey={`script:${episodeId}`}
          baseRevisionId={current?.id ?? null}
          content={current?.content ?? EMPTY_CONTENT}
          empty={current === null}
          ifMatch={aggregateVersion("script", { episodeRowVersion: episode.rowVersion })}
          readConflict={async () => {
            const [page, scriptsPage] = await Promise.all([
              client.get<{ items: EpisodeRecord[] }>(`/projects/${props.projectId}/episodes`),
              client.get<{ items: ScriptRevision[] }>(`/projects/${props.projectId}/episodes/${episodeId}/scripts`),
            ]);
            const nextEpisode = page.items.find((item) => item.id === episodeId);
            const nextScript = scriptsPage.items.find((item) => item.id === nextEpisode?.currentScriptRevisionId);
            if (!nextEpisode) throw new Error("episode missing");
            if (nextEpisode.currentScriptRevisionId && !nextScript) throw new Error("当前剧本版本尚未载入");
            return { ifMatch: nextEpisode.rowVersion, server: nextScript?.content ?? { text: "" }, revisionNo: nextScript?.revisionNo ?? 0 };
          }}
          extra={source.usable ? null : `来源不可用：${source.reason}`}
          onStatus={props.onStatus}
          onSubmit={async (content, draft) => {
            if (!source.usable || !props.storyCurrent) throw new ApiError(400, "SOURCE_UNAVAILABLE", source.reason);
            return (await client.write<CreatedText>({
              path: `/projects/${props.projectId}/episodes/${episodeId}/scripts`,
              body: { storyRevisionId: props.storyCurrent.id, sourceStoryRevisionId: props.storyCurrent.id, content },
              idempotencyKey: draft.idempotencyKey,
              ifMatch: draft.ifMatch ?? undefined,
            })).body;
          }}
          assistantUnavailableReason={usesSeriesWritingPage(props.episodeCount, episode.episodeNo)
            ? "请在系列编剧页生成本集剧本，或在下方编辑并保存。"
            : undefined}
          assistant={{
            mode: "episode",
            episodeCount: props.episodeCount <= TITLE_WRITING_MAX_EPISODES ? props.episodeCount : 3,
            episodeNo: episode.episodeNo,
            episodeId: episode.id,
            premise: props.premise,
            confirmedMaterials: textOf(props.storyCurrent?.content ?? null),
            storyContent: props.storyCurrent?.content,
            loaded: true,
          }}
          onSaved={async () => {
            await props.onSaved();
            await load();
          }}
        />}
        {(!props.quick || currentNotLoaded) && <InspectSlot status={current?.reviewStatus}>
        <RevisionColumn
          episodeNo={episode.episodeNo}
          items={scripts.items.map((item) => ({
            id: item.id,
            revisionNo: item.revisionNo,
            reviewStatus: item.reviewStatus,
            freshnessStatus: item.freshnessStatus,
            reviewVersion: item.reviewVersion,
            source: item.sourceStoryRevisionId,
            note: item.reviewNote ?? null,
            staleReason: item.staleReason ?? null,
            body: item.content,
          }))}
          currentId={current?.id ?? null}
          nextCursor={scripts.nextCursor}
          onMore={() => {
            if (!scripts.nextCursor) return;
            const request = loadToken.current;
            const cursor = scripts.nextCursor;
            void client.get<{ items: ScriptRevision[]; nextCursor: string | null }>(
              `/projects/${props.projectId}/episodes/${episodeId}/scripts?cursor=${encodeURIComponent(cursor)}`,
            ).then((page) => {
              if (!shouldApplyLoad(request, loadToken.current)) return;
              setScripts((currentPage) => applyPage(currentPage, {
                scope: scriptScope,
                items: page.items,
                nextCursor: page.nextCursor,
                append: true,
              }));
            });
          }}
          ifMatch={episode.rowVersion}
          reviewPath={(revisionId) => `/projects/${props.projectId}/episodes/${episodeId}/scripts/${revisionId}/review`}
          onSaved={async () => {
            await props.onSaved();
            await load();
          }}
        />
        </InspectSlot>}
      </EditorGrid>
      {props.quick && scriptReady && !props.textOnly && (
        <button type="button" className="quick-scenes" aria-expanded={scenesExpanded}
          aria-controls={scenesExpanded && scenes ? `wb-scenes-${episodeId}` : undefined}
          onClick={() => setScenesExpanded(open => !open)}>{scenesExpanded ? "收起场景与分镜" : "场景与分镜"}</button>
      )}
      {skipScenes || (props.quick && !scriptReady) || props.textOnly || !scenes ? null : (
        <section className={writing ? "wb-scene-fold" : undefined} data-expanded={scenesExpanded}>
          {writing && <button className="wb-scene-toggle" type="button" aria-expanded={scenesExpanded}
            aria-controls={`wb-scenes-${episodeId}`} onClick={() => setScenesExpanded(open => !open)}>
            <span>场景与分镜</span><small>{scriptReady ? `${scenes.items.length} 个场景` : "剧本通过后可用"}</small>
          </button>}
          <div id={`wb-scenes-${episodeId}`} className={writing ? "wb-scene-panels space-y-4" : "space-y-4"}>
          <div id="script-breakdown"><ScriptBreakdownPanel
            refreshEpoch={props.refreshEpoch}
            projectId={props.projectId}
            episodeId={episode.id}
            episodeNo={episode.episodeNo}
            scriptReady={scriptReady}
            sceneCount={scenes?.items.length ?? 0}
            onOpenScene={props.onOpenScene}
            onChanged={async () => {
              await props.onSaved();
              await load();
            }}
          /></div>
          <div id="storyboard-plan">
            <VimaxPreviewPanel
              directorHandoff={props.directorHandoff}
              refreshEpoch={props.refreshEpoch}
              projectId={props.projectId}
              episodeId={episode.id}
              scriptReady={scriptReady}
              onOpenScene={props.onOpenScene}
              onChanged={async () => {
                await props.onSaved();
                await load();
              }}
            />
            {props.directorHandoff && <nav aria-label="其他拆镜方式" className="mt-2 flex flex-wrap gap-4 text-sm">
              <a className="underline" href="#script-breakdown">按整集拆解</a>
              <a className="underline" href="#episode-scenes">手动建立场景和分镜</a>
            </nav>}
          </div>
          <div id="episode-speech"><SpeechBatchPanel historyOnly projectId={props.projectId} episodeId={episode.id} refreshEpoch={props.refreshEpoch}
            onChanged={() => { void props.onSaved().catch(() => props.onStatus("配音批次已受理，任务列表暂未刷新，请稍后重新读取。")); }} /></div>
          <div id="episode-scenes"><SceneList
            projectId={props.projectId}
            episode={episode}
            page={scenes}
            scriptReady={scriptReady}
            onOpen={props.onOpenScene}
            onReload={load}
            onMore={async () => {
              if (!scenes.nextCursor) return;
              const request = loadToken.current;
              const scope = `${props.projectId}:${episodeId}`;
              const page = await client.get<{ items: Aggregate[]; nextCursor: string | null }>(
                `/projects/${props.projectId}/episodes/${episodeId}/scenes?cursor=${encodeURIComponent(scenes.nextCursor)}`,
              );
              if (!shouldApplyLoad(request, loadToken.current)) return;
              setScenes((current) => applyPage(current, { scope, items: page.items, nextCursor: page.nextCursor, append: true }));
            }}
            onRefreshBaseline={async () => {
              await props.onSaved();
              await load();
            }}
            onStatus={props.onStatus}
          /></div>
        </div>
        </section>
      )}
    </div>
  );
}

function SceneList(props: {
  projectId: string;
  episode: EpisodeRecord;
  page: PageState<Aggregate> | null;
  scriptReady: boolean;
  onOpen: (sceneId: string) => void;
  onReload: () => Promise<void>;
  onRefreshBaseline: () => Promise<void>;
  onMore: () => Promise<void>;
  onStatus: (value: string) => void;
}) {
  const [ordinal, setOrdinal] = useState("1");
  const [heading, setHeading] = useState("");
  const [summary, setSummary] = useState("");
  const [timeOfDay, setTimeOfDay] = useState("");
  const [error, setError] = useState<string | null>(null);
  const storageKey = draftStorageKey(props.projectId, `scene-new:${props.episode.id}`, null);

  useEffect(() => {
    const draft = readDraft(window.sessionStorage, storageKey);
    const payload = draft?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      setOrdinal("1");
      setHeading("");
      setSummary("");
      setTimeOfDay("");
      return;
    }
    const record = payload as Record<string, unknown>;
    setHeading(typeof record.heading === "string" ? record.heading : "");
    setSummary(typeof record.summary === "string" ? record.summary : "");
    setTimeOfDay(typeof record.timeOfDay === "string" ? record.timeOfDay : "");
    setOrdinal(typeof record.ordinal === "number" ? String(record.ordinal) : "1");
  }, [storageKey]);

  function remember(next: { ordinal: string; heading: string; summary: string; timeOfDay: string }) {
    const body = {
      ordinal: Number(next.ordinal),
      heading: next.heading,
      summary: next.summary,
      timeOfDay: next.timeOfDay,
    };
    writeDraft(window.sessionStorage, storageKey, nextDraft(readDraft(window.sessionStorage, storageKey), body, props.episode.rowVersion, () => crypto.randomUUID()));
  }

  async function createScene() {
    if (!props.scriptReady || !props.episode.currentScriptRevisionId) {
      setError("需要当前已批准且新鲜度为 CURRENT 的剧本");
      return;
    }
    const body = {
      sourceScriptRevisionId: props.episode.currentScriptRevisionId,
      ordinal: Number(ordinal),
      heading,
      summary,
      timeOfDay: timeOfDay.trim().length > 0 ? timeOfDay : null,
    };
    const draft = nextDraft(readDraft(window.sessionStorage, storageKey), body, props.episode.rowVersion, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    props.onStatus("保存中");
    try {
      const created = await client.write<{ entityId: string }>({
        path: `/projects/${props.projectId}/episodes/${props.episode.id}/scenes`,
        body,
        idempotencyKey: draft.idempotencyKey,
        ifMatch: props.episode.rowVersion,
      });
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        setOrdinal("1");
        setHeading("");
        setSummary("");
        setTimeOfDay("");
      }
      props.onStatus("已保存");
      await props.onReload();
      props.onOpen(created.body.entityId);
    } catch (caught) {
      if (isRevisionConflict(caught)) {
        props.onStatus("版本冲突，草稿保留");
        setError("内容已更新，正在载入最新版本…");
        try {
          await props.onRefreshBaseline();
          setError(RELOADED_REVISION);
        } catch {
          setError("未能载入最新版本，草稿已保留。");
        }
        return;
      }
      props.onStatus("保存失败，草稿保留");
      setError(caught instanceof ApiError ? caught.detail : "保存失败，草稿保留");
    }
  }

  return (
    <section className="creator-section rounded-lg bg-white p-4">
      <h2 className="font-medium">场景</h2>
      <p className="mt-1 text-sm text-neutral-600">每集生成一个开场场景演示草稿。请先通过各集当前剧本的审核，已有的第一个场景会保留。</p>
      {props.page?.items.length === 0 ? <p className="mt-3 text-sm">这一集还没有场景</p> : null}
      <ul className="mt-3 space-y-2">
        {props.page?.items.map((scene) => (
          <li key={scene.entityId}>
            <button className="text-left underline" type="button" onClick={() => props.onOpen(scene.entityId)}>
              场景 {scene.entityId.slice(0, 8)} · {scene.currentRevision ? REVIEW_TEXT[scene.currentRevision.reviewStatus] : "无当前版本"}
            </button>
          </li>
        ))}
      </ul>
      {props.page?.nextCursor ? (
        <button className="mt-2 text-sm underline" type="button" onClick={() => void props.onMore()}>加载更多场景</button>
      ) : null}
      <form className="mt-4 grid gap-2" onSubmit={(event) => { event.preventDefault(); void createScene(); }}>
        <label htmlFor="scene-ordinal">序号</label>
        <input id="scene-ordinal" className="rounded border px-2 py-1" value={ordinal} onChange={(event) => { setOrdinal(event.target.value); remember({ ordinal: event.target.value, heading, summary, timeOfDay }); }} />
        <label htmlFor="scene-heading">标题</label>
        <input id="scene-heading" className="rounded border px-2 py-1" maxLength={LIMITS.heading} value={heading} onChange={(event) => { setHeading(event.target.value); remember({ ordinal, heading: event.target.value, summary, timeOfDay }); }} required />
        <label htmlFor="scene-time">时间</label>
        <input id="scene-time" className="rounded border px-2 py-1" maxLength={LIMITS.timeOfDay} value={timeOfDay} onChange={(event) => { setTimeOfDay(event.target.value); remember({ ordinal, heading, summary, timeOfDay: event.target.value }); }} />
        <label htmlFor="scene-summary">摘要</label>
        <textarea id="scene-summary" className={BODY_FIELD} maxLength={LIMITS.summary} value={summary} onChange={(event) => { setSummary(event.target.value); remember({ ordinal, heading, summary: event.target.value, timeOfDay }); }} required />
        <button className="w-fit rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="submit" disabled={!props.scriptReady}>保存新版本</button>
        {!props.scriptReady ? <p className="text-sm">来源剧本尚未批准或不是 CURRENT。</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </section>
  );
}

interface SourceChoice {
  id: string;
  label: string;
  usable: boolean;
  reason: string;
}

interface SeenBaseline {
  revisionNo?: number;
  ifMatch: number;
  server: unknown;
}

function payloadRecord(payload: unknown): Record<string, unknown> | null {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
}

function keptText(record: Record<string, unknown> | null, key: string, fallback: string): string {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return fallback;
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function activeStorageKey(projectId: string, entityKey: string, revisionId: string | null): string {
  return readActiveDraftKey(window.sessionStorage, projectId, entityKey) ?? draftStorageKey(projectId, entityKey, revisionId);
}

function persistSeen(storageKey: string, seen: SeenBaseline | null): void {
  const existing = readDraft(window.sessionStorage, storageKey);
  if (!existing) return;
  writeDraft(window.sessionStorage, storageKey, attachSeenBaseline(existing, seen));
}

function isSceneRevision(value: unknown): value is SceneRevision {
  return Boolean(value && typeof value === "object" && "heading" in value && "summary" in value);
}

function isShotRevision(value: unknown): value is ShotRevision {
  return Boolean(value && typeof value === "object" && "action" in value && "shotType" in value);
}

interface EditorDraft {
  baseRevisionNo?: number;
  mode: "text" | "json";
  text: string;
  raw: string;
  parsed: Record<string, unknown> | null;
  sourceId: string | null;
}

function editorDraftFrom(payload: unknown, fallback: unknown, sourceId: string | null): EditorDraft {
  if (payload && typeof payload === "object" && !Array.isArray(payload) && "mode" in payload) {
    const record = payload as Partial<EditorDraft>;
    return {
      baseRevisionNo: record.baseRevisionNo,
      mode: record.mode === "json" ? "json" : "text",
      text: typeof record.text === "string" ? record.text : "",
      raw: typeof record.raw === "string" ? record.raw : "",
      parsed: record.parsed && typeof record.parsed === "object" && !Array.isArray(record.parsed) ? record.parsed : null,
      sourceId: typeof record.sourceId === "string" ? record.sourceId : sourceId,
    };
  }
  const parsed = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : (fallback && typeof fallback === "object" && !Array.isArray(fallback) ? { ...(fallback as Record<string, unknown>) } : { text: "" });
  return {
    mode: isSimpleContent(parsed) ? "text" : "json",
    text: textOf(parsed),
    raw: JSON.stringify(parsed, null, 2),
    parsed,
    sourceId,
  };
}

function contentFromDraft(draft: EditorDraft, fallback: unknown): Record<string, unknown> {
  if (draft.mode === "json") {
    if (!draft.parsed) throw new Error("JSON 尚未完成");
    return draft.parsed;
  }
  return applyTextContent(draft.parsed ?? fallback, draft.text);
}

function draftDiffersFromSaved(draft: EditorDraft, saved: unknown): boolean {
  try {
    return stableJson(contentFromDraft(draft, saved)) !== stableJson(saved);
  } catch {
    return true;
  }
}

function ContentEditor(props: {
  quick?: QuickWriting;
  current?: WritingTarget | null;
  title: string;
  workbenchRevision?: WritingRevision;
  projectId: string;
  entityKey: string;
  baseRevisionId: string | null;
  content: unknown;
  empty: boolean;
  ifMatch: number;
  extra?: string | null;
  sources?: SourceChoice[];
  initialSourceId?: string | null;
  readConflict: () => Promise<SeenBaseline>;
  onStatus: (value: string) => void;
  onSubmit: (content: Record<string, unknown>, draft: { idempotencyKey: string; ifMatch: number | null }, sourceId: string | null) => Promise<void | CreatedText>;
  onSaved: () => Promise<void>;
  assistantUnavailableReason?: string;
  assistant?: {
    mode: "story" | "episode";
    episodeCount: number;
    episodeNo: number | null;
    episodeId?: string | null;
    premise: string;
    confirmedMaterials: string;
    storyContent?: unknown;
    loaded: boolean;
  };
}) {
  const writing = useWorkbenchWriting();
  const revision = writing ? props.workbenchRevision : undefined;
  const workbenchEditor = revision !== undefined;
  const episodeWriting = Boolean(revision && props.assistant?.mode === "episode");
  const [assistantTarget, setAssistantTarget] = useState<HTMLSpanElement | null>(null);
  const [saveNeedsReload, setSaveNeedsReload] = useState(false);
  const scope = `${props.projectId}:${props.entityKey}:${props.baseRevisionId ?? "new"}`;
  const storageKey = activeStorageKey(props.projectId, props.entityKey, props.baseRevisionId);
  const initial = editorDraftFrom(readDraft(window.sessionStorage, storageKey)?.payload ?? null, props.content, props.initialSourceId ?? null);
  const [advanced, setAdvanced] = useState(initial.mode === "json");
  const [text, setText] = useState(initial.text);
  const [raw, setRaw] = useState(initial.raw);
  const [parsed, setParsed] = useState<Record<string, unknown> | null>(initial.parsed);
  const [sourceId, setSourceId] = useState<string | null>(initial.sourceId);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [seen, setSeen] = useState<SeenBaseline | null>(null);
  const [conflictEntity, setConflictEntity] = useState(props.entityKey);
  const scopeRef = useRef("");
  if (conflictEntity !== props.entityKey) {
    setConflictEntity(props.entityKey);
    setConflict(null);
    setSeen(null);
    setError(null);
  }
  const complex = !isSimpleContent(props.content);
  const contentStamp = stableJson(props.content);
  const selectedSource = props.sources?.find((item) => item.id === sourceId) ?? null;
  const sourceBlocked = Boolean(props.sources) && !selectedSource?.usable;

  function currentDraft(next?: Partial<EditorDraft>): EditorDraft {
    return {
      baseRevisionNo: initial.baseRevisionNo ?? revision?.revisionNo,
      mode: next?.mode ?? (advanced ? "json" : "text"),
      text: next?.text ?? text,
      raw: next?.raw ?? raw,
      parsed: next?.parsed === undefined ? parsed : next.parsed,
      sourceId: next?.sourceId === undefined ? sourceId : next.sourceId,
    };
  }

  function captureTarget(): WritingTargetSnapshot {
    const existing = readDraft(window.sessionStorage, storageKey);
    const snapshot = currentDraft();
    const ifMatch = existing ? existing.ifMatch : props.ifMatch;
    return {
      projectId: props.projectId,
      entityKey: props.entityKey,
      mode: props.assistant?.mode ?? "story",
      episodeNo: props.assistant?.episodeNo ?? null,
      sourceRevisionId: props.baseRevisionId,
      ifMatch,
      draftFingerprint: existing ? existing.fingerprint : fingerprintOf(snapshot, ifMatch),
      currentText: snapshot.text,
      loaded: props.assistant?.loaded ?? false,
    };
  }

  function adoptText(formatted: string, frozen: FrozenWritingContext, edit?: EpisodeEdit): boolean | string {
    const live = captureTarget();
    if (!canAdopt(frozen, live, frozen.inputFingerprint).ok) return false;
    const editing = currentDraft();
    if (editing.mode === "json" && !editing.parsed) return "当前 JSON 草稿尚未完成。请先补全草稿，再比较候选。";
    const original = editing.parsed ?? props.content;
    let next: Record<string, unknown>;
    try {
      next = (props.assistant?.mode === "episode"
        ? adoptStructuredEpisodeEdit(original, props.assistant.storyContent, formatted, edit)
        : null) ?? applyTextContent(original, formatted);
    } catch (error) {
      return error instanceof Error ? error.message : "修改未能对应到剧本字段，原稿已保留。";
    }
    const nextText = textOf(next);
    const nextRaw = JSON.stringify(next, null, 2);
    const complexNow = !isSimpleContent(props.content);
    setText(nextText);
    setParsed(next);
    setRaw(nextRaw);
    if (!complexNow) setAdvanced(false);
    remember({
      mode: complexNow ? "json" : "text",
      text: nextText,
      raw: nextRaw,
      parsed: next,
      sourceId: editing.sourceId,
    });
    return true;
  }

  function remember(next: EditorDraft) {
    if (revision) next.baseRevisionNo = initial.baseRevisionNo ?? revision.revisionNo;
    const existing = readDraft(window.sessionStorage, storageKey);
    const baseline = existing ? existing.ifMatch : props.ifMatch;
    const draft = nextDraft(existing, next, baseline, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, props.entityKey, storageKey);
    if (!revision) props.onStatus("未保存");
  }

  useEffect(() => {
    const key = activeStorageKey(props.projectId, props.entityKey, props.baseRevisionId);
    const stored = readDraft(window.sessionStorage, key);
    const draft = editorDraftFrom(stored?.payload, props.content, props.initialSourceId ?? null);
    setAdvanced(draft.mode === "json");
    setText(draft.text);
    setRaw(draft.raw);
    setParsed(draft.parsed);
    setSourceId(draft.sourceId);
    const identity = `${props.projectId}:${props.entityKey}`;
    if (scopeRef.current !== identity) {
      scopeRef.current = identity;
      setConflict(null);
      setSeen(null);
      setError(null);
    }
  }, [contentStamp, props.baseRevisionId, props.content, props.entityKey, props.initialSourceId, props.projectId, scope]);

  async function beginConflict() {
    setConflict("内容已更新，正在载入最新版本…");
    props.onStatus("版本冲突，草稿保留");
    try {
      const snap = await props.readConflict();
      setSeen(snap);
      persistSeen(storageKey, snap);
      setConflict(RELOADED_REVISION);
    } catch {
      setSeen(null);
      persistSeen(storageKey, null);
      setConflict("未能读取新基线，草稿保留。");
    }
  }

  const pending = usePendingWrite();

  async function save(force: boolean) {
    const existing = readDraft(window.sessionStorage, storageKey);
    const drift = displayedConflict(existing, props.ifMatch, props.content);
    const shown = drift.blocked && drift.seen ? drift.seen : seen;
    if (!force && (conflict || drift.blocked)) return;
    if (sourceBlocked) {
      setError(selectedSource ? selectedSource.reason : "没有已批准且 CURRENT 的来源");
      return;
    }
    const snapshot = currentDraft();
    let body: Record<string, unknown>;
    try {
      body = contentFromDraft(snapshot, props.content);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "JSON 无效");
      return;
    }
    const ifMatch = force ? shown?.ifMatch : (existing ? existing.ifMatch : props.ifMatch);
    if (ifMatch === undefined || ifMatch === null) return;
    const draft = force
      ? attachSeenBaseline(confirmConflictDraft(existing ?? nextDraft(null, snapshot, ifMatch, () => crypto.randomUUID()), ifMatch, () => crypto.randomUUID()), null)
      : nextDraft(existing, snapshot, ifMatch, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, props.entityKey, storageKey);
    props.onStatus("保存中");
    let committed = false;
    try {
      await props.onSubmit(body, draft, snapshot.sourceId);
      committed = true;
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        clearActiveDraft(window.sessionStorage, props.projectId, props.entityKey);
      }
      setConflict(null);
      setSeen(null);
      setError(null);
      props.onStatus("已保存");
      if (revision) writing?.setSavedVersion(((force ? serverNo : revision.revisionNo) ?? revision.revisionNo) + 1);
      await props.onSaved();
    } catch (caught) {
      if ((revision || props.quick) && committed) {
        setSaveNeedsReload(true);
        setError("版本已保存，暂未读取最新状态。");
        props.onStatus("已保存，待重新读取");
        return;
      }
      if (isRevisionConflict(caught)) {
        await beginConflict();
        return;
      }
      setError(caught instanceof ApiError ? `${caught.code}：${caught.detail}` : "保存失败，草稿保留");
      props.onStatus("保存失败，草稿保留");
    }
  }

  const editorDrift = displayedConflict(readDraft(window.sessionStorage, storageKey), props.ifMatch, props.content);
  const shownSeen = editorDrift.blocked && editorDrift.seen ? editorDrift.seen : seen;
  const shownConflict = editorDrift.blocked ? (conflict ?? "编辑基线已变化，草稿保留") : conflict;
  const loadedVersion = revision?.revisionNo ?? 0;
  const serverNo = shownSeen?.revisionNo ?? (shownSeen?.ifMatch === props.ifMatch ? loadedVersion : null);
  const targetNo = (shownConflict ? serverNo ?? loadedVersion : loadedVersion) + 1;
  const validBody = !(complex || advanced) || parsed !== null;
  const dirty = draftDiffersFromSaved(currentDraft(), props.content);
  const staleCurrent = revision?.freshness === "STALE";
  const isSaved = Boolean(revision && writing?.savedVersion === loadedVersion);
  const submitSaved = episodeWriting && !dirty && !shownConflict && loadedVersion > 0 && revision?.status === "DRAFT" && !staleCurrent;
  const reportEditor = writing?.setEditor;
  const [auditionBusy, setAuditionBusy] = useState(false);
  const blocked = pending.busy || saveNeedsReload || auditionBusy;
  useEffect(() => {
    if (workbenchEditor) reportEditor?.({ dirty, conflict: Boolean(shownConflict), busy: blocked, serverNo: shownConflict ? serverNo : null });
  }, [workbenchEditor, reportEditor, dirty, shownConflict, blocked, serverNo]);
  useEffect(() => {
    if (!workbenchEditor || blocked || error) return;
    props.onStatus(shownConflict ? "版本冲突，草稿保留" : dirty ? "有未保存修改" : isSaved ? "已保存" : "未修改");
  }, [workbenchEditor, blocked, dirty, error, shownConflict, isSaved, props.onStatus]);
  const submitDisabled = blocked || Boolean(writing?.reviewBlocked) || (!submitSaved && Boolean(props.extra)) || !validBody || sourceBlocked
    || (shownConflict ? !shownSeen : episodeWriting && !dirty && !submitSaved && !staleCurrent);
  const primaryText = shownConflict ? (serverNo === null ? "用我的内容保存新版本" : `用我的内容保存为第 ${targetNo} 版`)
    : submitSaved ? `提交第 ${loadedVersion} 版审核` : episodeWriting ? `保存为第 ${targetNo} 版` : "保存新版本";
  const changes = revision && !advanced && dirty ? differingLines(textOf(props.content), text) : [];
  const button = <button className="wb-writing-primary" type="submit"
    form={submitSaved ? writing?.reviewForm : undefined} disabled={submitDisabled}>{primaryText}</button>;
  const editorActions = <div className={`wb-writing-actions${shownConflict && shownSeen ? " is-conflict" : ""}`}>
    <span ref={setAssistantTarget} />{button}
  </div>;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [listening, setListening] = useState<{ entity: string; line: string } | null>(null);
  const audition = listening?.entity === props.entityKey ? listening.line : null;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !workbenchEditor) return;
    const resize = () => setKeyboardOpen(viewport.scale === 1 && window.innerHeight - viewport.height > 120);
    resize();
    viewport.addEventListener("resize", resize);
    return () => viewport.removeEventListener("resize", resize);
  }, [workbenchEditor]);
  useEffect(() => {
    const field = textareaRef.current;
    if (!field || !workbenchEditor || (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) return;
    const resize = () => {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [workbenchEditor, raw, text, advanced]);
  let serverDiff: ReturnType<typeof diffJson> = [];
  if (shownSeen && !(revision && !advanced && isSimpleContent(shownSeen.server))) {
    try {
      serverDiff = diffJson(shownSeen.server, contentFromDraft(currentDraft(), props.content));
    } catch {
      serverDiff = [];
    }
  }

  function updateText(nextText: string) {
    const next = applyTextContent(parsed ?? props.content, nextText);
    const raw = JSON.stringify(next, null, 2);
    setText(nextText);
    setParsed(next);
    setRaw(raw);
    remember(currentDraft({ mode: "text", text: nextText, raw, parsed: next }));
  }

  const quick = props.quick;
  const story = props.entityKey === "story";
  const approved = props.current?.reviewStatus === "APPROVED" && props.current.freshnessStatus === "CURRENT" && !dirty;
  const needsSave = dirty || !props.current;
  const canPlace = !needsSave && !approved && !!quick?.placeScripts;
  const structured = complex || advanced;
  const restricted = !needsSave && !approved && (props.current?.freshnessStatus !== "CURRENT" ||
    !["DRAFT", "IN_REVIEW"].includes(props.current.reviewStatus));
  const readyToConfirm = !!quick && !blocked && !quick.stale && !shownConflict && !props.extra &&
    !restricted && !!text.trim() && validBody && props.assistant?.loaded && (!structured || !dirty);
  const actionLabel = approved ? (story ? "打开剧本" : "去配音")
    : story ? (canPlace ? "确认故事并写入剧本" : "确认故事，写剧本") : "本集定稿";

  async function finish() {
    if (!quick || !readyToConfirm || approved) return;
    const existing = readDraft(window.sessionStorage, storageKey);
    if (displayedConflict(existing, props.ifMatch, props.content).blocked) {
      await beginConflict();
      return;
    }
    let target = props.current;
    let version = props.ifMatch;
    setError(null);
    props.onStatus("保存中");
    let stage = needsSave ? "保存" : "确认";
    try {
      if (needsSave) {
        const snapshot = currentDraft();
        const draft = nextDraft(existing, snapshot, version, () => crypto.randomUUID());
        writeDraft(window.sessionStorage, storageKey, draft);
        rememberActiveDraft(window.sessionStorage, props.projectId, props.entityKey, storageKey);
        const receipt = await props.onSubmit(contentFromDraft(snapshot, props.content), draft, snapshot.sourceId);
        if (!receipt || !receipt.revisionId || receipt.rowVersion !== version + 1) throw new Error();
        if (!releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) throw new Error();
        clearActiveDraft(window.sessionStorage, props.projectId, props.entityKey);
        version = receipt.rowVersion;
        target = { id: receipt.revisionId, reviewStatus: "DRAFT", freshnessStatus: "CURRENT", reviewVersion: 1 };
      }
      if (!target || !mounted.current) return;
      stage = "确认";
      const base = "/projects/" + props.projectId;
      await confirmWriting(story ? base + "/stories" : base + "/episodes/" + props.assistant!.episodeId + "/scripts", target, version);
      if (!needsSave && existing && releaseSubmittedDraft(window.sessionStorage, storageKey, existing)) {
        clearActiveDraft(window.sessionStorage, props.projectId, props.entityKey);
      }
      if (canPlace && mounted.current) {
        stage = "写入分集";
        await quick.placeScripts!();
      }
      stage = "刷新";
      await props.onSaved();
      props.onStatus("已保存");
      if (mounted.current && story) quick.onNext?.();
    } catch (cause) {
      if (!mounted.current) return;
      if (stage === "保存" && isRevisionConflict(cause)) {
        await beginConflict();
        return;
      }
      const detail = cause instanceof ApiError ? cause.detail : "请先重新读取，核对当前进度。";
      setError(stage + "未完成。" + detail);
      props.onStatus("请重新读取");
      setSaveNeedsReload(true);
    }
  }

  return (
    <form data-keyboard-open={keyboardOpen || undefined} data-writing-mode={revision && (episodeWriting ? "episode" : "story")} className={`creator-editor-card rounded-lg bg-white p-4${revision ? " wb-writing-editor" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (quick) return;
        if (revision && (submitDisabled || submitSaved)) return;
        void pending.run(() => save(Boolean(revision && shownConflict)));
      }}>
      {quick ? <header className="quick-head">
        <h2>{props.title}</h2>
        <div className="quick-tools">
          <span ref={setAssistantTarget} />
          <button type="button" className="quick-listen" aria-expanded={audition !== null}
            disabled={pending.busy || auditionBusy}
            onClick={() => setListening(audition === null ? { entity: props.entityKey, line: auditionLine(text, textareaRef.current) } : null)}>
            <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 10v4m4-8v12m4-15v18m4-15v12m4-8v4"/></svg>单句试音
          </button>
        </div>
      </header> : revision ? <>
        <header className="wb-writing-heading">
          <h2>{props.title}</h2>
          {!episodeWriting && loadedVersion > 0 && <WritingBadge status={revision.status}>第 {loadedVersion} 版 · {writingStatus(revision.status)}</WritingBadge>}
          {!(shownConflict && shownSeen) && editorActions}
        </header>
        {shownConflict ? <p className="wb-writing-help">你改的是{initial.baseRevisionNo === undefined ? "本机草稿" : `第 ${initial.baseRevisionNo} 版`}{serverNo !== null && ` · 服务器最新第 ${serverNo} 版`}</p>
          : episodeWriting ? <p className="wb-writing-help">
            {loadedVersion > 0 && <>{dirty ? "正在改 " : "当前 "} <strong>第 {loadedVersion} 版</strong> <WritingBadge status={revision.status}>{writingStatus(revision.status)}</WritingBadge></>}
            {(dirty || staleCurrent) && ` → 保存后成为第 ${targetNo} 版，再提交审核`}
          </p> : <p className="wb-writing-help">各集剧本以通过的故事为准。保存后生成第 {targetNo} 版，需要重新提交审核。</p>}
        {shownConflict && <p className="wb-writing-notice error" role="alert"><strong>这次没有保存，你的修改还在。</strong> {shownSeen ? "请对照服务器版本后再保存。" : shownConflict}</p>}
        {episodeWriting && !shownConflict && isSaved && !dirty && revision.status === "DRAFT" && <p className="wb-writing-notice success" role="status">已保存为第 {loadedVersion} 版，还没有提交审核。</p>}
      </> : <h2 className="font-medium">{props.title}</h2>}
      {writing?.reviewSlot && revision && props.assistant && props.baseRevisionId &&
        !props.assistantUnavailableReason && ["IN_REVIEW", "DRAFT", "REJECTED"].includes(revision.status) &&
        createPortal(<ReviewAssistant key={scope} snapshot={captureTarget()} revisionNo={loadedVersion}
          episodeId={props.assistant.episodeId ?? null} premise={props.assistant.premise}
          story={props.assistant.confirmedMaterials} onAdopt={adoptText}
          blocked={Boolean(shownConflict || dirty || staleCurrent || blocked || writing.reviewBlocked || props.extra || !validBody)}
          note={writing.reviewNote} onNote={revision.status === "REJECTED" ? null : writing.setReviewNote}
        />, writing.reviewSlot)}
      {quick && audition !== null && <LineAudition key={props.projectId + props.entityKey} projectId={props.projectId}
        initial={audition} onBusy={setAuditionBusy} disabled={pending.busy} onClose={() => setListening(null)} />}
      {quick && structured ? null : props.assistantUnavailableReason ? <p className="mt-2 text-sm" role="status">{props.assistantUnavailableReason}</p> : props.assistant ? (
        <WritingAssistant
          mode={props.assistant.mode}
          episodeCount={props.assistant.episodeCount}
          projectId={props.projectId}
          entityKey={props.entityKey}
          episodeNo={props.assistant.episodeNo}
          episodeId={props.assistant.episodeId ?? null}
          premise={props.assistant.premise}
          confirmedMaterials={props.assistant.confirmedMaterials}
          loaded={props.assistant.loaded}
          capture={captureTarget}
          onAdopt={adoptText}
          toggleTarget={revision || quick ? assistantTarget : undefined}
        />
      ) : null}
      {props.empty && !quick ? <p className="mt-2 text-sm">尚无版本。保存将创建第一版。</p> : null}
      {props.extra ? <p className="mt-2 text-sm">{props.extra}</p> : null}
      {props.sources ? (
        <>
          <label className="mt-3 block text-sm" htmlFor="editor-source">来源</label>
          <select id="editor-source" className="mt-1 w-full rounded border px-2 py-1" value={sourceId ?? ""} onChange={(event) => {
            const nextSource = event.target.value || null;
            setSourceId(nextSource);
            remember(currentDraft({ sourceId: nextSource }));
          }}>
            <option value="">选择已批准且 CURRENT 的来源</option>
            {props.sources.map((item) => (
              <option key={item.id} value={item.id} disabled={!item.usable}>{item.label}{item.usable ? "" : ` ${item.reason}`}</option>
            ))}
          </select>
        </>
      ) : null}
      {quick && structured ? <>
        <textarea className={BODY_FIELD} aria-label="正文" ref={textareaRef} readOnly rows={10} value={text} />
        <a className="underline" href={advanced ? `/projects/${props.projectId}?focus=${story ? "story" : "script&episode=" + props.assistant?.episodeNo}` : `/projects/${props.projectId}/script`}>编辑结构化稿件</a>
      </> : complex || advanced ? (
        <>
          <label className="mt-3 block text-sm" htmlFor={`${storageKey}-json`}>高级 JSON</label>
          <textarea ref={textareaRef} id={`${storageKey}-json`} className={`${BODY_FIELD} font-mono text-sm`} rows={12} value={raw} onChange={(event) => {
            const nextRaw = event.target.value;
            setRaw(nextRaw);
            try {
              const next = parseContentObject(nextRaw);
              setParsed(next);
              setText(textOf(next));
              remember(currentDraft({ mode: "json", raw: nextRaw, text: textOf(next), parsed: next }));
            } catch {
              setParsed(null);
              remember(currentDraft({ mode: "json", raw: nextRaw, parsed: null }));
              props.onStatus("JSON 尚未完成");
            }
          }} />
        </>
      ) : (
        <>
          {!quick && <label className="mt-3 block text-sm" htmlFor={`${storageKey}-text`}>正文{revision && <small>{episodeWriting
            ? `${changes.length === 1 ? `第 ${changes[0]!.no} 行已修改 · ` : changes.length ? `${changes.length} 行已修改 · ` : ""}共 ${text ? text.split("\n").length : 0} 行`
            : `${Array.from(text).length} 字`}</small>}</label>}
          <textarea ref={textareaRef} aria-label="正文" disabled={!!quick && blocked}
            placeholder={quick ? (story ? "写下故事，或粘贴已有的故事梗概…" : "写下这一集的动作和对白，或直接粘贴剧本…") : undefined} id={`${storageKey}-text`} className={BODY_FIELD} rows={12} value={text} onChange={event => updateText(event.target.value)} />
        </>
      )}
      {quick ? <>
        {restricted && <p role="status">{props.current?.reviewNote?.trim() || "这份稿件需要修改。"} 请更新正文再确认。</p>}
        <footer className="quick-footer">
          <small>{Array.from(text).length} 字</small>
          {story && !text && !structured && !shownConflict && props.assistant?.premise.trim() &&
            <button type="button" className="quick-save" disabled={blocked} onClick={() => updateText(props.assistant!.premise)}>填入作品简介</button>}
          {dirty && !structured && !shownConflict && <button type="button" className="quick-save" disabled={blocked || quick.stale || !!props.extra || !text.trim()}
            onClick={() => void pending.run(() => save(false))}>保存草稿</button>}
          {approved && !story && readyToConfirm ? <a className="ui-button ui-button-primary" href={`/projects/${props.projectId}/board?view=dubbing`}>去配音</a>
            : !(approved && story && !quick.onNext) && <button type="button" className="ui-button ui-button-primary"
              disabled={!readyToConfirm} onClick={() => approved ? quick.onNext?.() : void pending.run(finish)}>
              {pending.busy ? "处理中…" : actionLabel}</button>}
        </footer>
      </> : complex ? <p className="mt-2 text-sm">已有字段会原样保留，不会改成纯文本。</p> : (
        <button className="mt-2 text-sm underline" type="button" onClick={() => {
          if (advanced) {
            try {
              const next = parseContentObject(raw);
              setParsed(next);
              setText(textOf(next));
              setRaw(JSON.stringify(next, null, 2));
              setAdvanced(false);
              remember(currentDraft({ mode: "text", text: textOf(next), raw: JSON.stringify(next, null, 2), parsed: next }));
            } catch {
              setError("JSON 尚未完成，不能返回正文");
            }
            return;
          }
          const next = applyTextContent(parsed ?? props.content, text);
          const nextRaw = JSON.stringify(next, null, 2);
          setParsed(next);
          setRaw(nextRaw);
          setAdvanced(true);
          remember(currentDraft({ mode: "json", text: textOf(next), raw: nextRaw, parsed: next }));
        }}>{advanced ? "返回正文" : "高级 JSON"}</button>
      )}
      {!quick && !revision && <button className="mt-3 rounded bg-red-700 px-4 py-2 text-white disabled:opacity-50" type="submit" disabled={pending.busy || Boolean(shownConflict) || sourceBlocked}>保存新版本</button>}
      {saveNeedsReload && <button type="button" disabled={pending.busy} onClick={() => void pending.run(async () => {
        try { await props.onSaved(); setSaveNeedsReload(false); setError(null); }
        catch { setError("暂未读取最新状态，请重新读取。"); }
      })}>重新读取</button>}
      {sourceBlocked ? <p className="mt-2 text-sm">{selectedSource?.reason || "来源需要是当前、已批准且 CURRENT。"}</p> : null}
      {error ? <p className="mt-2 text-sm" role="alert">{error}</p> : null}
      {revision && shownConflict && shownSeen ? <section aria-label="保存冲突对照" className="wb-conflict-panel">
        {advanced || !isSimpleContent(shownSeen.server) ? <DiffList rows={serverDiff} />
          : <WritingLinePairs before={textOf(shownSeen.server)} after={text} serverLabel={serverNo === null ? "服务器版本" : `第 ${serverNo} 版`} />}
        <p className="wb-writing-help">保存后以我的内容为准。服务器版本里我没有的改动不会带进来，需要的话先手动补进编辑框。</p>
        {editorActions}
      </section> : null}
      {!revision && shownConflict ? (
        <div className="mt-3 rounded border border-neutral-300 p-3" role="alert">
          <p>{shownConflict}</p>
          <p className="mt-1 text-sm">{shownSeen ? `已看到的并发版本 ${shownSeen.ifMatch}。确认后只按这个版本和新的幂等键提交。` : "草稿已保留。还没有可读的新基线，不能确认提交。"}</p>
          {shownSeen ? <DiffList rows={serverDiff} /> : null}
          <button className="mt-2 rounded border px-3 py-1 disabled:opacity-50" type="button" disabled={pending.busy || !shownSeen} onClick={() => void pending.run(() => save(true))}>确认后重新提交</button>
        </div>
      ) : null}
    </form>
  );
}

interface EntityPaneProps {
  project: ProjectRecord;
  kind: "character" | "location";
  page: PageState<Aggregate> | null;
  episodes: EpisodeRecord[];
  onMore: () => void;
  onSaved: () => Promise<void>;
  onStatus: (value: string) => void;
  /** Open this entity (for example the one a review returned); a new nonce opens it again. */
  focus?: { entityId: string; nonce: number } | null;
  /** From useProjectBase: changes when a tracked character reference run reaches a terminal state. */
  referenceEpoch?: number;
  /** From useProjectBase (reloadForProject): a reference generation was accepted in this project. */
  onReferenceAccepted?: (projectId: string) => void;
}

/**
 * The selection, history and editor of one project's characters or locations. Another project or kind is another
 * scope: it starts from a fresh state in the same render, so nothing of the previous scope is shown and no effect
 * clears a choice made after mount.
 */
export function EntityPane(props: EntityPaneProps) {
  return <EntityScope key={`${props.project.id}:${props.kind}`} {...props} />;
}

function EntityScope(props: EntityPaneProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const focusPending = useRef(false);
  const [history, setHistory] = useState<{ aggregate: Aggregate; items: EntityRevision[] } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyRequest = useRef(0);
  const sources = props.episodes.flatMap((episode) => {
    const usable = sourceUsable({
      reviewStatus: episode.currentScriptReviewStatus,
      freshnessStatus: episode.currentScriptFreshnessStatus,
      currentId: episode.currentScriptRevisionId,
      approvedId: episode.approvedScriptRevisionId,
      revisionId: episode.currentScriptRevisionId ?? "",
    });
    return episode.currentScriptRevisionId ? [{ id: episode.currentScriptRevisionId, label: `第 ${episode.episodeNo} 集`, ...usable }] : [];
  });
  const usableSource = sources.find((source) => source.usable) ?? null;

  const focusEntityId = props.focus?.entityId ?? null;
  const focusNonce = props.focus?.nonce ?? 0;
  useEffect(() => {
    if (!focusEntityId) return;
    focusPending.current = true;
    setSelected(focusEntityId);
  }, [focusEntityId, focusNonce, props.kind]);

  useEffect(() => {
    setHistory(null);
    setHistoryError(null);
  }, [selected]);

  const readHistory = useCallback(async () => {
    if (!selected) return false;
    const request = ++historyRequest.current;
    try {
      const next = await client.get<{ aggregate: Aggregate; items: EntityRevision[] }>(
        `/projects/${props.project.id}/${props.kind}s/${selected}/revisions`,
      );
      if (request !== historyRequest.current) return false;
      setHistory(next);
      setHistoryError(null);
      return true;
    } catch (caught) {
      if (request !== historyRequest.current) return false;
      setHistoryError(caught instanceof ApiError ? caught.detail : "版本加载失败");
      throw caught;
    }
  }, [props.kind, props.project.id, selected]);
  const { load: loadHistory, reloadAfterWrite: reloadHistory } = useRevisionRefresh(selected ?? "", readHistory);
  useEffect(() => {
    void loadHistory().catch(() => undefined);
    return () => { ++historyRequest.current; };
  }, [loadHistory]);

  async function reloadEntity() {
    await Promise.all([reloadHistory(), props.onSaved()]);
  }

  const current = history?.items.find((item) => item.id === history.aggregate.currentRevisionId) ?? null;
  const shownEntity = selected && history?.aggregate.entityId === selected && current ? selected : null;

  // A focused entity scrolls its own editor into view once its versions are read: never the new-entity form.
  useEffect(() => {
    if (!focusPending.current || !shownEntity || shownEntity !== focusEntityId) return;
    focusPending.current = false;
    editorRef.current?.scrollIntoView({ block: "start" });
    editorRef.current?.querySelector<HTMLElement>("textarea, input")?.focus();
  }, [shownEntity, focusEntityId]);

  return (
    <EditorGrid>
      <div className="space-y-4">
        <section className="creator-section rounded-lg bg-white p-4">
          <h2 className="font-medium">{props.kind === "character" ? "角色" : "场地"}</h2>
          {!props.page ? <p className="mt-2 text-sm" role="status">正在读取…</p> : null}
          {props.page && !props.page.nextCursor && props.page.items.length === 0 ? <p className="mt-2 text-sm">列表为空</p> : null}
          <ul className="creator-entity-list mt-2 space-y-2">
            {props.page?.items.map((item) => (
              <li key={item.entityId}>
                <button className="underline" type="button" aria-pressed={selected === item.entityId} onClick={() => setSelected(item.entityId)}>
                  {item.entityId.slice(0, 8)}{item.name ? ` · ${item.name}` : ""} · {item.currentRevision ? REVIEW_TEXT[item.currentRevision.reviewStatus] ?? item.currentRevision.reviewStatus : "currentRevision 为空"} · {item.currentRevision ? FRESH_TEXT[item.currentRevision.freshnessStatus] ?? item.currentRevision.freshnessStatus : "无新鲜度"}
                </button>
              </li>
            ))}
          </ul>
          {props.page?.nextCursor ? <button className="mt-2 text-sm underline" type="button" onClick={props.onMore}>加载更多</button> : null}
        </section>
        {historyError ? <p role="alert">{historyError}</p> : null}
        {selected && !history && !historyError ? <p className="text-sm">正在加载版本</p> : null}
        {shownEntity && history && current ? (
          <div ref={editorRef} data-entity-editor={shownEntity} className="space-y-2">
          {current.reviewStatus === "REJECTED" ? (
            <p className="rounded-lg border border-red-700 bg-white p-3 text-sm" role="note">
              退回原因：{current.reviewNote ? current.reviewNote : "审核时没有写原因"}。修改后保存新版本，再提交审核。
            </p>
          ) : null}
          {current.freshnessStatus === "STALE" ? (
            <p className="rounded-lg border border-red-700 bg-white p-3 text-sm" role="note">来源剧本已更新，这一版不能再批准。请修改后保存新版本。</p>
          ) : null}
          <ContentEditor
            title="当前版本"
            projectId={props.project.id}
            entityKey={`${props.kind}:${selected}`}
            baseRevisionId={current.id}
            content={current.content}
            empty={false}
            ifMatch={aggregateVersion(props.kind, { entityRowVersion: history.aggregate.rowVersion })}
            sources={sources}
            initialSourceId={current.sourceScriptRevisionId}
            readConflict={async () => {
              const next = await client.get<{ aggregate: Aggregate; items: EntityRevision[] }>(`/projects/${props.project.id}/${props.kind}s/${selected}/revisions`);
              const latest = next.items.find((item) => item.id === next.aggregate.currentRevisionId);
              if (!latest) throw new Error("current revision missing");
              return { ifMatch: next.aggregate.rowVersion, server: latest.content };
            }}
            onStatus={props.onStatus}
            onSubmit={async (content, draft, sourceId) => {
              if (!sourceId) throw new ApiError(400, "SOURCE_UNAVAILABLE", "没有已批准且 CURRENT 的来源");
              await client.write({
                path: `/projects/${props.project.id}/${props.kind}s/${selected}/revisions`,
                body: { sourceScriptRevisionId: sourceId, content },
                idempotencyKey: draft.idempotencyKey,
                ifMatch: draft.ifMatch ?? undefined,
              });
            }}
            onSaved={reloadEntity}
          />
          </div>
        ) : null}
        {props.kind === "character" && selected && history?.aggregate.entityId === selected && current ? (
          <CharacterReferencePanel projectId={props.project.id} characterId={selected} currentRevisionId={current.id}
            onJobAccepted={props.onReferenceAccepted} refreshEpoch={props.referenceEpoch}
            revisionState={`${current.reviewStatus}|${current.freshnessStatus}|${current.reviewVersion}|${history.aggregate.approvedRevisionId ?? ""}`} />
        ) : null}
        <NewEntityForm
          project={props.project}
          kind={props.kind}
          source={usableSource}
          onStatus={props.onStatus}
          onSaved={props.onSaved}
        />
      </div>
      <InspectSlot>
      {history?.aggregate.entityId === selected ? (
        <RevisionColumn
          items={history.items.map((item) => ({
            id: item.id,
            revisionNo: item.revisionNo,
            reviewStatus: item.reviewStatus,
            freshnessStatus: item.freshnessStatus,
            reviewVersion: item.reviewVersion,
            source: item.sourceScriptRevisionId,
            note: item.reviewNote ?? null,
            staleReason: null,
            body: item.content,
          }))}
          currentId={history.aggregate.currentRevisionId}
          nextCursor={null}
          onMore={() => undefined}
          ifMatch={history.aggregate.rowVersion}
          reviewPath={(revisionId) => `/projects/${props.project.id}/${props.kind}s/${history.aggregate.entityId}/revisions/${revisionId}/review`}
          onSaved={reloadEntity}
        />
      ) : <p className="text-sm">选择一个对象后显示版本。</p>}
      </InspectSlot>
    </EditorGrid>
  );
}

const RELOADED_REVISION = "内容已更新，已载入最新版本，请确认后再保存";

function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "REVISION_CONFLICT" || error.code === "REVIEW_CONFLICT" || error.code === "CONFLICT");
}

function usePendingWrite() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run(operation: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try {
      await operation();
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

/** A second creation must use the parent version from the read after the first write. */
function useCreateRevision(reload: () => Promise<void>, onStatus: (value: string) => void) {
  const pending = usePendingWrite();
  const [error, setError] = useState<string | null>(null);
  const [pendingRead, setPendingRead] = useState<"saved" | "conflict" | null>(null);

  async function refresh(reason: "saved" | "conflict") {
    try {
      await reload();
      setPendingRead(null);
      setError(reason === "conflict" ? RELOADED_REVISION : null);
      onStatus(reason === "conflict" ? "版本冲突，草稿保留" : "已保存");
    } catch {
      setPendingRead(reason);
      setError(reason === "conflict" ? "未能载入最新版本，草稿已保留。" : "已保存，列表尚未刷新。");
      onStatus(reason === "conflict" ? "版本冲突，草稿保留" : "已保存");
    }
  }

  async function submit(write?: () => Promise<void>) {
    await pending.run(async () => {
      setError(null);
      if (pendingRead) {
        await refresh(pendingRead);
        return;
      }
      if (!write) return;
      onStatus("保存中");
      try {
        await write();
        await refresh("saved");
      } catch (caught) {
        if (isRevisionConflict(caught)) await refresh("conflict");
        else {
          setError(caught instanceof ApiError ? caught.detail : "保存失败，草稿保留");
          onStatus("保存失败，草稿保留");
        }
      }
    });
  }

  return { busy: pending.busy, error, pendingRead, submit };
}

function NewEntityForm(props: {
  project: ProjectRecord;
  kind: "character" | "location";
  source: { id: string; label: string } | null;
  onStatus: (value: string) => void;
  onSaved: () => Promise<void>;
}) {
  const storageKey = draftStorageKey(props.project.id, `${props.kind}:new`, null);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const creation = useCreateRevision(props.onSaved, props.onStatus);
  function remember(nextName: string, nextText: string) {
    if (nextName || nextText) {
      const body = { name: nextName, sourceScriptRevisionId: props.source?.id ?? null, content: applyTextContent({}, nextText) };
      writeDraft(window.sessionStorage, storageKey, nextDraft(readDraft(window.sessionStorage, storageKey), body, props.project.version, () => crypto.randomUUID()));
    } else {
      clearDraft(window.sessionStorage, storageKey);
    }
    props.onStatus("未保存");
  }
  useEffect(() => {
    const draft = readDraft(window.sessionStorage, storageKey);
    const payload = draft?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      setName("");
      setText("");
      return;
    }
    const record = payload as { name?: unknown; content?: unknown };
    setName(typeof record.name === "string" ? record.name : "");
    setText(textOf(record.content));
  }, [storageKey]);

  async function save() {
    if (!props.source) return;
    const body = { name, sourceScriptRevisionId: props.source.id, content: applyTextContent({}, text) };
    const draft = nextDraft(readDraft(window.sessionStorage, storageKey), body, props.project.version, () => crypto.randomUUID());
    await creation.submit(async () => {
      writeDraft(window.sessionStorage, storageKey, draft);
      await client.write({
        path: `/projects/${props.project.id}/${props.kind}s`,
        body,
        idempotencyKey: draft.idempotencyKey,
        ifMatch: aggregateVersion(props.kind === "character" ? "character-create" : "location-create", { projectVersion: props.project.version }),
      });
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        setName("");
        setText("");
      }
    });
  }

  return (
    <form className="creator-editor-card rounded-lg bg-white p-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <h2 className="font-medium">新建{props.kind === "character" ? "角色" : "场地"}</h2>
      <label className="mt-2 block text-sm" htmlFor="entity-name">名称</label>
      <input id="entity-name" className="w-full rounded border px-2 py-1" maxLength={LIMITS.name} value={name} onChange={(event) => { setName(event.target.value); remember(event.target.value, text); }} required />
      <label className="mt-2 block text-sm" htmlFor="entity-text">正文</label>
      <textarea id="entity-text" className="w-full rounded border px-2 py-1" rows={6} value={text} onChange={(event) => { setText(event.target.value); remember(name, event.target.value); }} />
      <p className="mt-2 text-sm">来源：{props.source ? props.source.label : "没有可用来源"}</p>
      <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" disabled={creation.busy || (!props.source && !creation.pendingRead)} type={creation.pendingRead ? "button" : "submit"} onClick={creation.pendingRead ? () => void creation.submit() : undefined}>{creation.pendingRead ? "重新载入" : "保存新版本"}</button>
      {creation.error ? <p role="alert">{creation.error}</p> : null}
    </form>
  );
}

export function ScenePane(props: {
  projectId: string;
  episode: EpisodeRecord | null;
  sceneId: string;
  shotId: string | null;
  runs: readonly WorkflowRun[];
  refreshEpoch: number;
  imageEpoch: number;
  locations: Aggregate[];
  onSaved: () => Promise<void>;
  onStatus: (value: string) => void;
  onOpenShot: (shotId: string | null) => void;
  onViewEpisode?: () => void;
  /** Compose accepted, finished or reviewed under this scene; the advanced workbench does not need it. */
  onMediaChanged?: () => void;
  /** Why a new single-shot compose cannot start now (capability pending, unread or off); null or absent: it can. */
  shotComposeBlocked?: string | null;
}) {
  const [history, setHistory] = useState<{ aggregate: Aggregate; items: SceneRevision[] } | null>(null);
  const [shots, setShots] = useState<PageState<StoryboardShot> | null>(null);
  const displayedShots = useRef(shots);
  displayedShots.current = shots;
  const createdShot = useRef<{ sceneId: string; id: string } | null>(null);
  type ShotHistory = { aggregate: Aggregate & { archived?: boolean }; items: ShotRevision[] };
  const [shotHistory, setShotHistory] = useState<ShotHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A reused result creates no job, so nothing bumps imageEpoch; this refreshes the compose candidates instead.
  const [reuseEpoch, setReuseEpoch] = useState(0);
  const loadToken = useRef(0);
  const inspect = useContext(InspectContext);
  const [reviewTarget, setReviewTarget] = useState<string | null>(null);
  const [reviewSubmitTarget, setReviewSubmitTarget] = useState<HTMLDivElement | null>(null);
  const compact = Boolean(props.onViewEpisode);
  const previousShotId = useRef(props.shotId);
  const listFocus = useRef<HTMLDivElement>(null);
  const detailFocus = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = previousShotId.current;
    previousShotId.current = props.shotId;
    if (!compact || previous === props.shotId || !window.matchMedia?.("(max-width: 767px)").matches) return;
    (props.shotId ? detailFocus : listFocus).current?.focus();
  }, [compact, props.shotId]);
  useEffect(() => {
    if (!reviewTarget || !inspect.visible) return;
    const card = document.getElementById(reviewTarget);
    card?.focus();
    card?.scrollIntoView({ block: "center" });
    setReviewTarget(null);
  }, [reviewTarget, inspect.visible]);
  const archiveScope = useRef({ projectId: props.projectId, sceneId: props.sceneId, shotId: props.shotId });
  archiveScope.current = { projectId: props.projectId, sceneId: props.sceneId, shotId: props.shotId };

  const episodeId = props.episode?.id;
  const readScene = useCallback(async () => {
    if (!episodeId) return false;
    const request = ++loadToken.current;
    try {
      const scene = await client.get<{ aggregate: Aggregate; items: SceneRevision[] }>(
        `/projects/${props.projectId}/episodes/${episodeId}/scenes/${props.sceneId}/revisions`,
      );
      const url = `/projects/${props.projectId}/episodes/${episodeId}/scenes/${props.sceneId}/shots?view=storyboard`;
      type ShotPage = { items: StoryboardShot[]; nextCursor: string | null };
      const previousCount = displayedShots.current?.scope === props.sceneId ? displayedShots.current.items.length : 0;
      const created = createdShot.current?.sceneId === props.sceneId ? createdShot.current : null;
      let page = await client.get<ShotPage>(url);
      if (!shouldApplyLoad(request, loadToken.current)) return false;
      const items = [...page.items];
      setHistory(scene);
      // Keep the scene list readable if a bookmarked shot has since been deleted.
      if (!previousCount) setShots(applyPage(null, { scope: props.sceneId, ...page, append: false }));
      const selected = props.shotId ? await client.get<ShotHistory>(
        `/projects/${props.projectId}/episodes/${episodeId}/scenes/${props.sceneId}/shots/${props.shotId}/revisions`,
      ) : null;
      const wanted = [created?.id, selected && !selected.aggregate.archived ? selected.aggregate.entityId : null];
      const cursors = new Set<string>();
      while (page.nextCursor && (items.length < previousCount || wanted.some(id => id && !items.some(shot => shot.entityId === id)))) {
        if (!shouldApplyLoad(request, loadToken.current)) return false;
        if (cursors.has(page.nextCursor)) throw new Error("分镜分页无法完整读取");
        cursors.add(page.nextCursor);
        page = await client.get<ShotPage>(`${url}&cursor=${encodeURIComponent(page.nextCursor)}`);
        items.push(...page.items);
      }
      if (!shouldApplyLoad(request, loadToken.current)) return false;
      if (created === createdShot.current) createdShot.current = null;
      setShots(applyPage(null, { scope: props.sceneId, items, nextCursor: page.nextCursor, append: false }));
      setShotHistory(selected);
      setError(null);
      return true;
    } catch (caught) {
      if (!shouldApplyLoad(request, loadToken.current)) return false;
      setError(caught instanceof ApiError ? caught.detail : "场景加载失败");
      throw caught;
    }
  }, [episodeId, props.projectId, props.refreshEpoch, props.imageEpoch, props.sceneId, props.shotId, reuseEpoch]);

  const { load, reloadAfterWrite } = useRevisionRefresh(
    JSON.stringify([props.projectId, episodeId, props.sceneId, props.shotId]), readScene,
  );

  useEffect(() => {
    void load().catch(() => undefined);
    return () => { ++loadToken.current; };
  }, [load]);

  async function moreShots() {
    if (!shots?.nextCursor || !props.episode) return;
    const request = loadToken.current;
    const page = await client.get<{ items: StoryboardShot[]; nextCursor: string | null }>(
      `/projects/${props.projectId}/episodes/${props.episode.id}/scenes/${props.sceneId}/shots?view=storyboard&cursor=${encodeURIComponent(shots.nextCursor)}`,
    );
    if (!shouldApplyLoad(request, loadToken.current)) return;
    setShots((currentPage) => applyPage(currentPage, {
      scope: props.sceneId,
      items: page.items,
      nextCursor: page.nextCursor,
      append: true,
    }));
  }

  async function archiveShot(shot: StoryboardShot, key: string) {
    if (!props.episode) return;
    try {
      await client.write({
        path: `/projects/${props.projectId}/episodes/${props.episode.id}/scenes/${props.sceneId}/shots/${shot.entityId}/archive`,
        body: {}, idempotencyKey: key, ifMatch: shot.rowVersion,
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "REVISION_CONFLICT") {
        void load().catch(() => undefined);
        throw new Error("分镜版本已变化。关闭此窗口后，请核对刷新后的分镜再删除。", { cause: error });
      }
      throw new Error(error instanceof ApiError ? error.detail : "删除结果暂未确认，请用当前确认窗口重试。", { cause: error });
    }
    if (archiveScope.current.projectId !== props.projectId || archiveScope.current.sceneId !== props.sceneId) return;
    ++loadToken.current;
    setShots(page => page ? { ...page, items: page.items.filter(item => item.entityId !== shot.entityId) } : null);
    if (archiveScope.current.shotId === shot.entityId) props.onOpenShot(null);
    props.onStatus("分镜已删除，历史版本已保留。");
    void props.onSaved().catch(() => props.onStatus("分镜已删除，任务列表暂未刷新。"));
  }

  if (!props.episode) return <p>缺少集数。</p>;
  const visibleHistory = history?.aggregate.entityId === props.sceneId ? history : null;
  const current = visibleHistory?.items.find((item) => item.id === visibleHistory.aggregate.currentRevisionId) ?? null;
  const visibleShot = props.shotId && shotHistory?.aggregate.entityId === props.shotId ? shotHistory : null;
  const shotCurrent = visibleShot ? visibleShot.items.find((item) => item.id === visibleShot.aggregate.currentRevisionId) ?? null : null;
  const shotGate = visibleShot && shotCurrent ? sourceUsable({
    reviewStatus: shotCurrent.reviewStatus,
    freshnessStatus: shotCurrent.freshnessStatus,
    currentId: visibleShot.aggregate.currentRevisionId,
    approvedId: visibleShot.aggregate.approvedRevisionId,
    revisionId: shotCurrent.id,
  }) : { usable: false, reason: "没有当前镜头版本" };
  const sceneSources = (visibleHistory?.items ?? []).map((item) => ({
    id: item.id,
    label: `第 ${item.revisionNo} 版`,
    ...sourceUsable({
      reviewStatus: item.reviewStatus,
      freshnessStatus: item.freshnessStatus,
      currentId: visibleHistory?.aggregate.currentRevisionId ?? null,
      approvedId: visibleHistory?.aggregate.approvedRevisionId ?? null,
      revisionId: item.id,
    }),
  }));
  const sourceScene = shotCurrent ? sceneSources.find((item) => item.id === shotCurrent.sourceSceneRevisionId) : undefined;
  const previewShotGate = !visibleShot || !shotCurrent
    ? { usable: false, reason: "没有当前镜头版本" }
    : shotCurrent.freshnessStatus !== "CURRENT"
      ? { usable: false, reason: "镜头已失效，不能预览" }
      : { usable: true, reason: "" };
  const imageGate = !previewShotGate.usable
    ? previewShotGate
    : sourceScene?.usable
      ? { usable: true, reason: "" }
      : { usable: false, reason: sourceScene?.reason ?? "来源场景不可用" };
  const savedPrompt = shotCurrent?.promptText.trim() ?? "";
  const savedDialogue = shotCurrent?.dialogue?.trim() ?? "";
  const approvedMediaGate = !shotGate.usable ? shotGate : imageGate;
  const needsShotReview = Boolean(visibleShot && shotCurrent && shotCurrent.freshnessStatus === "CURRENT"
    && (visibleShot.aggregate.approvedRevisionId !== shotCurrent.id || shotCurrent.reviewStatus !== "APPROVED"));
  const videoGate = !approvedMediaGate.usable
    ? approvedMediaGate
    : savedPrompt.length > 0
      ? { usable: true, reason: "" }
      : { usable: false, reason: "先保存并审核提示词" };
  const speechGate = !approvedMediaGate.usable
    ? approvedMediaGate
    : savedDialogue.length > 0
      ? { usable: true, reason: "" }
      : { usable: false, reason: "先保存并审核对白" };
  const subtitleGate = speechGate;
  const musicGate = videoGate;
  const locationChoices = props.locations.flatMap((location) => {
    const usable = sourceUsable({
      reviewStatus: location.currentRevision?.reviewStatus ?? null,
      freshnessStatus: location.currentRevision?.freshnessStatus ?? null,
      currentId: location.currentRevisionId,
      approvedId: location.approvedRevisionId,
      revisionId: location.currentRevisionId ?? "",
    });
    return location.currentRevisionId ? [{ id: location.currentRevisionId, label: location.name ? `${location.entityId.slice(0, 8)} · ${location.name}` : location.entityId.slice(0, 8), ...usable }] : [];
  });

  const sceneEditor = visibleHistory && current ? (
        <EditorGrid>
          <SceneForm
            projectId={props.projectId}
            episode={props.episode}
            scene={visibleHistory.aggregate}
            current={current}
            locations={locationChoices}
            onStatus={props.onStatus}
            onSubmit={async (body, key, ifMatch) => {
              await client.write({
                path: `/projects/${props.projectId}/episodes/${props.episode?.id}/scenes/${props.sceneId}/revisions`,
                body,
                idempotencyKey: key,
                ifMatch,
              });
            }}
            onSaved={async () => { await Promise.all([reloadAfterWrite(), props.onSaved()]); }}
          />
          <InspectSlot>
          <RevisionColumn
            items={visibleHistory.items.map((item) => ({
              id: item.id,
              revisionNo: item.revisionNo,
              reviewStatus: item.reviewStatus,
              freshnessStatus: item.freshnessStatus,
              reviewVersion: item.reviewVersion,
              source: item.sourceScriptRevisionId,
              note: null,
              staleReason: null,
              body: item,
            }))}
            currentId={visibleHistory.aggregate.currentRevisionId}
            nextCursor={null}
            onMore={() => undefined}
            ifMatch={visibleHistory.aggregate.rowVersion}
            reviewPath={(revisionId) => `/projects/${props.projectId}/episodes/${props.episode?.id}/scenes/${props.sceneId}/revisions/${revisionId}/review`}
            onSaved={async () => { await Promise.all([reloadAfterWrite(), props.onSaved()]); }}
          />
          </InspectSlot>
        </EditorGrid>
      ) : <p>场景没有当前版本</p>;
  const listLoadFailed = compact && Boolean(error) && shots?.scope !== props.sceneId;
  const rows = (
      <StoryboardRows key={`${props.projectId}:${props.sceneId}`} projectId={props.projectId} items={shots?.scope === props.sceneId ? shots.items : []}
        compact={compact} currentId={props.shotId} loadFailed={listLoadFailed} loading={!error && shots?.scope !== props.sceneId} hasMore={Boolean(shots?.scope === props.sceneId && shots.nextCursor)}
        onDispatched={() => {
          props.onMediaChanged?.();
          void props.onSaved().catch(() => props.onStatus("任务已受理，任务列表刷新暂未完成，请稍后重新读取。"));
        }}
        onOpen={props.onOpenShot} onArchive={archiveShot} onMore={moreShots} createForm={current && visibleHistory && (!compact || sceneSources.some(source => source.id === current.id && source.usable)) ? (
          <ShotCreateForm
            compact={compact}
            onCreated={id => {
              if (archiveScope.current.projectId === props.projectId && archiveScope.current.sceneId === props.sceneId) {
                createdShot.current = { sceneId: props.sceneId, id };
              }
            }}
            suggestedOrdinal={shots?.scope === props.sceneId && !shots.nextCursor
              ? String(shots.items.reduce((highest, shot) => Math.max(highest, shot.storyboard?.ordinal ?? 0), 0) + 1)
              : ""}
            scene={visibleHistory.aggregate}
            source={current}
            projectId={props.projectId}
            episodeId={props.episode.id}
            sceneId={props.sceneId}
            onStatus={props.onStatus}
            onSaved={async () => { await Promise.all([reloadAfterWrite(), props.onSaved()]); }}
          />
        ) : null} />
  );
  const activeShot = shots?.scope === props.sceneId ? shots.items.find((shot) => shot.entityId === props.shotId) : undefined;
  let shotDetail: ReactNode = null;
  if (props.shotId && visibleShot && shotCurrent) {
    const editor = visibleShot.aggregate.archived ? <section className="creator-section rounded-lg bg-white p-4">
            <h2 className="font-medium">镜头 {shotCurrent.ordinal}</h2>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shotCurrent.action}</p>
            {shotCurrent.dialogue ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shotCurrent.dialogue}</p> : null}
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shotCurrent.promptText}</p>
          </section> : (
          <ShotForm
             key={compact ? visibleShot.aggregate.entityId : undefined}
             reviewSubmitTarget={compact ? setReviewSubmitTarget : undefined}
            shot={visibleShot.aggregate}
            current={shotCurrent}
            sources={sceneSources}
            projectId={props.projectId}
            readConflict={async () => {
              const fresh = await client.get<{ aggregate: Aggregate; items: ShotRevision[] }>(`/projects/${props.projectId}/episodes/${props.episode?.id}/scenes/${props.sceneId}/shots/${props.shotId}/revisions`);
              const latest = fresh.items.find((item) => item.id === fresh.aggregate.currentRevisionId);
              if (!latest) throw new Error("current shot missing");
              return { ifMatch: fresh.aggregate.rowVersion, server: latest };
            }}
            onStatus={props.onStatus}
            onSubmit={async (body, key, ifMatch) => {
              await client.write({
                path: `/projects/${props.projectId}/episodes/${props.episode?.id}/scenes/${props.sceneId}/shots/${props.shotId}/revisions`,
                body,
                idempotencyKey: key,
                ifMatch,
              });
            }}
            onSaved={async () => { await Promise.all([reloadAfterWrite(), props.onSaved()]); }}
          />);
    const realMedia = !visibleShot.aggregate.archived && (
      <RealMediaPanel projectId={props.projectId} shotRevisionId={shotCurrent.id} dialogue={shotCurrent.dialogue} promptText={shotCurrent.promptText}
        usable={imageGate.usable} reason={imageGate.reason} approved={approvedMediaGate.usable}
        refreshEpoch={props.refreshEpoch + props.imageEpoch + reuseEpoch}
        onChanged={() => {
          setReuseEpoch(value => value + 1); props.onMediaChanged?.();
          void props.onSaved().catch(() => props.onStatus("任务列表暂未刷新，请稍后重新读取。"));
        }} />
    );
    const media = !visibleShot.aggregate.archived ? (
      <>
        <ShotImagePanel
            currentRevisionId={shotCurrent.id}
            onOpenReview={needsShotReview ? () => {
              inspect.openInspect();
              setReviewTarget(`shot-review-${shotCurrent.id}`);
            } : undefined}
            historyKey={visibleShot.items.map((item) => item.id).join("|")}
            usable={imageGate.usable}
            reason={imageGate.reason}
            videoUsable={videoGate.usable}
            videoReason={videoGate.reason}
            speechUsable={speechGate.usable}
            speechReason={speechGate.reason}
            subtitleUsable={subtitleGate.usable}
            subtitleReason={subtitleGate.reason}
            musicUsable={musicGate.usable}
            musicReason={musicGate.reason}
            imageEpoch={props.imageEpoch}
            onAccepted={props.onSaved}
            onReused={() => setReuseEpoch((value) => value + 1)}
          />

          <ComposePreflight revisionId={shotCurrent.id} refreshEpoch={props.imageEpoch + reuseEpoch} onChanged={props.onMediaChanged}
            composeJobs={props.runs.flatMap(run => run.jobs.filter(job => job.kind === "MEDIA_COMPOSE" && job.sourceShotRevisionId === shotCurrent.id))}
            blocked={props.shotComposeBlocked ?? null} />
      </>
    ) : null;
    const versions = (
      <InspectSlot>
          <RevisionColumn
            key={compact ? visibleShot.aggregate.entityId : undefined}
            promoteSubmit={compact}
            submitTarget={reviewSubmitTarget?.dataset.revisionId === shotCurrent.id ? reviewSubmitTarget : null}
            items={visibleShot.items.map((item) => ({
              id: item.id,
              revisionNo: item.revisionNo,
              reviewStatus: item.reviewStatus,
              freshnessStatus: item.freshnessStatus,
              reviewVersion: item.reviewVersion,
              source: item.sourceSceneRevisionId,
              note: null,
              staleReason: null,
              body: item,
            }))}
            currentId={visibleShot.aggregate.currentRevisionId}
            nextCursor={null}
            onMore={() => undefined}
            readOnly={visibleShot.aggregate.archived === true}
            reviewId={`shot-review-${shotCurrent.id}`}
            ifMatch={visibleShot.aggregate.rowVersion}
            reviewPath={(revisionId) => `/projects/${props.projectId}/episodes/${props.episode?.id}/scenes/${props.sceneId}/shots/${props.shotId}/revisions/${revisionId}/review`}
            onSaved={async () => { await Promise.all([reloadAfterWrite(), props.onSaved()]); }}
          />
          </InspectSlot>
    );
    shotDetail = compact ? (
      <>
        {visibleShot.aggregate.archived && <p className="text-sm" role="status">该分镜已从当前列表删除，以下为历史版本。</p>}
        <div className="storyboard-shot-editor">
          <StoryboardShotPreview shot={activeShot} />
          {editor}
        </div>
        {realMedia}
        {(media || activeShot?.storyboard) && <details className="storyboard-disclosure">
          <summary>素材与生成</summary>
          <div className="space-y-4">
            {activeShot?.storyboard && <StoryboardShotMedia key={activeShot.entityId} shot={activeShot} />}
            {media}
          </div>
        </details>}
        {versions}
      </>
    ) : <>
      {visibleShot.aggregate.archived && <p className="text-sm" role="status">该分镜已从当前列表删除，以下为历史版本。</p>}
      <EditorGrid>
        <div className="min-w-0 space-y-4">{editor}{realMedia}{media}</div>
        {versions}
      </EditorGrid>
    </>;
  }

  if (compact) return (
    <div className="space-y-4">
      <section className="storyboard-workspace" aria-labelledby="storyboard-title">
        <header className="storyboard-toolbar">
          <div className="min-w-0">
            <h2 id="storyboard-title">分镜工作台</h2>
            <p>第 {props.episode.episodeNo} 集{current?.heading ? ` · ${current.heading}` : ""}</p>
          </div>
          <button type="button" onClick={props.onViewEpisode}>查看本集成片</button>
        </header>
        {error ? <div className="mb-3 flex flex-wrap items-center gap-3">
          <p className="text-sm" role="alert">{error}</p>
          <button className="storyboard-secondary" type="button" onClick={() => void load().catch(() => undefined)}>重新读取分镜</button>
        </div> : null}
        <div className="storyboard-columns" data-detail={Boolean(props.shotId)}>
          <div className="storyboard-list-pane" ref={listFocus} tabIndex={-1}>{rows}</div>
          <div className="storyboard-detail-pane" ref={detailFocus} tabIndex={-1}>
            {props.shotId ? <>
              <button className="storyboard-back" type="button" onClick={() => props.onOpenShot(null)}>返回镜头列表</button>
              {shotDetail ?? <p className="storyboard-detail-empty" role="status">{error ? "暂时无法读取当前镜头。" : "正在读取当前镜头…"}</p>}
            </> : <p className="storyboard-detail-empty">选择镜头查看画面和文本。</p>}
          </div>
        </div>
      </section>
      {sceneEditor}
    </div>
  );

  return <div className="space-y-4">
    {error ? <p role="alert">{error}</p> : null}
    {sceneEditor}
    {rows}
    {shotDetail}
  </div>;
}

function SceneForm(props: {
  projectId: string;
  episode: EpisodeRecord;
  scene: Aggregate;
  current: SceneRevision;
  locations: Array<{ id: string; label: string; usable: boolean; reason: string }>;
  onStatus: (value: string) => void;
  onSubmit: (body: unknown, key: string, ifMatch: number) => Promise<void>;
  onSaved: () => Promise<void>;
}) {
  const sceneEntityKey = `scene:${props.scene.entityId}`;
  const storageKey = activeStorageKey(props.projectId, sceneEntityKey, props.current.id);
  const seeded = payloadRecord(readDraft(window.sessionStorage, storageKey)?.payload);
  const [heading, setHeading] = useState(typeof seeded?.heading === "string" ? seeded.heading : props.current.heading);
  const [summary, setSummary] = useState(typeof seeded?.summary === "string" ? seeded.summary : props.current.summary);
  const [timeOfDay, setTimeOfDay] = useState(keptText(seeded, "timeOfDay", props.current.timeOfDay ?? ""));
  const [ordinal, setOrdinal] = useState(typeof seeded?.ordinal === "number" ? String(seeded.ordinal) : String(props.current.ordinal));
  const [locationId, setLocationId] = useState(keptText(seeded, "locationRevisionId", props.current.locationRevisionId ?? ""));
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [serverScene, setServerScene] = useState<SceneRevision | null>(null);
  const [seenVersion, setSeenVersion] = useState<number | null>(null);
  const [conflictEntity, setConflictEntity] = useState(props.scene.entityId);
  if (conflictEntity !== props.scene.entityId) {
    setConflictEntity(props.scene.entityId);
    setConflict(null);
    setServerScene(null);
    setSeenVersion(null);
    setError(null);
  }
  const scriptUsable = sourceUsable({
    reviewStatus: props.episode.currentScriptReviewStatus,
    freshnessStatus: props.episode.currentScriptFreshnessStatus,
    currentId: props.episode.currentScriptRevisionId,
    approvedId: props.episode.approvedScriptRevisionId,
    revisionId: props.episode.currentScriptRevisionId ?? "",
  });

  function body() {
    return {
      sourceScriptRevisionId: props.episode.currentScriptRevisionId,
      locationRevisionId: locationId.length > 0 ? locationId : null,
      ordinal: Number(ordinal),
      heading,
      timeOfDay: timeOfDay.trim().length > 0 ? timeOfDay : null,
      summary,
    };
  }

  function remember(next = body()) {
    const existing = readDraft(window.sessionStorage, storageKey);
    const baseline = existing ? existing.ifMatch : props.scene.rowVersion;
    const draft = nextDraft(existing, next, baseline, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, sceneEntityKey, storageKey);
    props.onStatus("未保存");
    return draft;
  }

  useEffect(() => {
    const key = activeStorageKey(props.projectId, sceneEntityKey, props.current.id);
    const record = payloadRecord(readDraft(window.sessionStorage, key)?.payload);
    setHeading(typeof record?.heading === "string" ? record.heading : props.current.heading);
    setSummary(typeof record?.summary === "string" ? record.summary : props.current.summary);
    setTimeOfDay(keptText(record, "timeOfDay", props.current.timeOfDay ?? ""));
    setOrdinal(typeof record?.ordinal === "number" ? String(record.ordinal) : String(props.current.ordinal));
    setLocationId(keptText(record, "locationRevisionId", props.current.locationRevisionId ?? ""));
  }, [props.current.heading, props.current.id, props.current.locationRevisionId, props.current.ordinal, props.current.summary, props.current.timeOfDay, props.projectId, props.scene.entityId, props.scene.rowVersion, sceneEntityKey]);

  async function beginConflict() {
    setConflict("内容已更新，正在载入最新版本…");
    props.onStatus("版本冲突，草稿保留");
    try {
      const fresh = await client.get<{ aggregate: Aggregate; items: SceneRevision[] }>(
        `/projects/${props.projectId}/episodes/${props.episode.id}/scenes/${props.scene.entityId}/revisions`,
      );
      const latest = fresh.items.find((item) => item.id === fresh.aggregate.currentRevisionId) ?? null;
      if (!latest) throw new Error("current scene missing");
      const snap = { ifMatch: fresh.aggregate.rowVersion, server: latest };
      setServerScene(latest);
      setSeenVersion(snap.ifMatch);
      persistSeen(storageKey, snap);
      setConflict(RELOADED_REVISION);
    } catch {
      setServerScene(null);
      setSeenVersion(null);
      persistSeen(storageKey, null);
      setConflict("未能读取新基线，草稿保留。");
    }
  }

  const pending = usePendingWrite();

  async function save(force: boolean) {
    const existing = readDraft(window.sessionStorage, storageKey);
    const drift = displayedConflict(existing, props.scene.rowVersion, props.current);
    const shownVersion = drift.blocked && drift.seen ? drift.seen.ifMatch : seenVersion;
    if (!force && (conflict || drift.blocked)) return;
    const nextBody = body();
    const ifMatch = force ? shownVersion : (existing ? existing.ifMatch : props.scene.rowVersion);
    if (ifMatch === null) return;
    const draft = force
      ? attachSeenBaseline(confirmConflictDraft(existing ?? nextDraft(null, nextBody, ifMatch, () => crypto.randomUUID()), ifMatch, () => crypto.randomUUID()), null)
      : nextDraft(existing, nextBody, ifMatch, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, sceneEntityKey, storageKey);
    props.onStatus("保存中");
    try {
      await props.onSubmit(nextBody, draft.idempotencyKey, ifMatch);
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        clearActiveDraft(window.sessionStorage, props.projectId, `scene:${props.scene.entityId}`);
      }
      setConflict(null);
      setSeenVersion(null);
      setServerScene(null);
      props.onStatus("已保存");
      await props.onSaved();
    } catch (caught) {
      if (isRevisionConflict(caught)) {
        await beginConflict();
        return;
      }
      setError(caught instanceof ApiError ? caught.detail : "保存失败，草稿保留");
      props.onStatus("保存失败，草稿保留");
    }
  }

  const sceneDrift = displayedConflict(readDraft(window.sessionStorage, storageKey), props.scene.rowVersion, props.current);
  const shownScene = sceneDrift.blocked && isSceneRevision(sceneDrift.seen?.server) ? sceneDrift.seen.server : serverScene;
  const shownSceneVersion = sceneDrift.blocked && sceneDrift.seen ? sceneDrift.seen.ifMatch : seenVersion;
  const shownSceneConflict = sceneDrift.blocked ? (conflict ?? "编辑基线已变化，草稿保留") : conflict;
  const sceneDiff = shownScene ? diffJson({
    heading: shownScene.heading,
    summary: shownScene.summary,
    timeOfDay: shownScene.timeOfDay,
    ordinal: shownScene.ordinal,
    locationRevisionId: shownScene.locationRevisionId,
  }, body()) : [];

  return (
    <form className="creator-editor-card rounded-lg bg-white p-4" onSubmit={(event) => { event.preventDefault(); void pending.run(() => save(false)); }}>
      <h2 className="font-medium">{props.current.heading}</h2>
      <label className="mt-2 block" htmlFor="edit-heading">标题</label>
      <input id="edit-heading" className="w-full rounded border px-2 py-1" maxLength={LIMITS.heading} value={heading} onChange={(event) => { setHeading(event.target.value); remember({ ...body(), heading: event.target.value }); }} />
      <label className="mt-2 block" htmlFor="edit-ordinal">序号</label>
      <input id="edit-ordinal" className="w-full rounded border px-2 py-1" value={ordinal} onChange={(event) => { setOrdinal(event.target.value); remember({ ...body(), ordinal: Number(event.target.value) }); }} />
      <label className="mt-2 block" htmlFor="edit-time">时间</label>
      <input id="edit-time" className="w-full rounded border px-2 py-1" maxLength={LIMITS.timeOfDay} value={timeOfDay} onChange={(event) => { setTimeOfDay(event.target.value); remember({ ...body(), timeOfDay: event.target.value.trim().length > 0 ? event.target.value : null }); }} />
      <label className="mt-2 block" htmlFor="edit-summary">摘要</label>
      <textarea id="edit-summary" className={BODY_FIELD} maxLength={LIMITS.summary} value={summary} onChange={(event) => { setSummary(event.target.value); remember({ ...body(), summary: event.target.value }); }} />
      <label className="mt-2 block" htmlFor="edit-location">场地</label>
      <select id="edit-location" className="w-full rounded border px-2 py-1" value={locationId} onChange={(event) => { setLocationId(event.target.value); remember({ ...body(), locationRevisionId: event.target.value.length > 0 ? event.target.value : null }); }}>
        <option value="">不引用场地</option>
        {props.locations.map((location) => (
          <option key={location.id} value={location.id} disabled={!location.usable}>{location.label} {location.usable ? "" : location.reason}</option>
        ))}
      </select>
      {!scriptUsable.usable ? <p className="mt-2 text-sm">来源剧本不可用：{scriptUsable.reason}</p> : <p className="mt-2 text-sm">来源剧本 {props.episode.currentScriptRevisionId}</p>}
      <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="submit" disabled={pending.busy || !scriptUsable.usable || Boolean(shownSceneConflict)}>保存新版本</button>
      {error ? <p role="alert">{error}</p> : null}
      {shownSceneConflict ? (
        <div role="alert">
          <p>{shownSceneConflict} 草稿保留。</p>
          <p className="text-sm">{shownSceneVersion !== null ? `已看到的并发版本 ${shownSceneVersion}。确认后只按这个版本提交。` : "还没有可读的新基线，不能确认提交。"}</p>
          {shownScene ? <DiffList rows={sceneDiff} /> : null}
          <button type="button" disabled={pending.busy || shownSceneVersion === null} onClick={() => void pending.run(() => save(true))}>确认后重新提交</button>
        </div>
      ) : null}
    </form>
  );
}

function ShotCreateForm(props: {
  compact?: boolean;
  suggestedOrdinal: string;
  onCreated: (id: string) => void;
  scene: Aggregate;
  source: SceneRevision;
  projectId: string;
  episodeId: string;
  sceneId: string;
  onStatus: (value: string) => void;
  onSaved: () => Promise<void>;
}) {
  const usable = sourceUsable({
    reviewStatus: props.source.reviewStatus,
    freshnessStatus: props.source.freshnessStatus,
    currentId: props.scene.currentRevisionId,
    approvedId: props.scene.approvedRevisionId,
    revisionId: props.source.id,
  });
  const [ordinal, setOrdinal] = useState(props.suggestedOrdinal);
  const [shotType, setShotType] = useState("中景");
  const [camera, setCamera] = useState("");
  const [action, setAction] = useState("");
  const [dialogue, setDialogue] = useState("");
  const [durationHint, setDurationHint] = useState("");
  const [promptText, setPromptText] = useState("");
  const creation = useCreateRevision(props.onSaved, props.onStatus);
  const storageKey = draftStorageKey(props.projectId, `shot-new:${props.sceneId}`, null);
  function remember(next: { ordinal: string; shotType: string; camera: string; action: string; dialogue: string; durationHint: string; promptText: string }) {
    const body = {
      sourceSceneRevisionId: props.source.id,
      ordinal: Number(next.ordinal),
      shotType: next.shotType,
      camera: next.camera,
      action: next.action,
      dialogue: next.dialogue.trim().length > 0 ? next.dialogue : null,
      durationHint: next.durationHint.trim().length > 0 ? next.durationHint : null,
      promptText: next.promptText,
    };
    writeDraft(window.sessionStorage, storageKey, nextDraft(readDraft(window.sessionStorage, storageKey), body, props.scene.rowVersion, () => crypto.randomUUID()));
    props.onStatus("未保存");
  }
  useEffect(() => {
    const payload = readDraft(window.sessionStorage, storageKey)?.payload;
    const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
    setOrdinal(typeof record?.ordinal === "number" ? String(record.ordinal) : props.suggestedOrdinal);
    setShotType(typeof record?.shotType === "string" ? record.shotType : "中景");
    setCamera(typeof record?.camera === "string" ? record.camera : "");
    setAction(typeof record?.action === "string" ? record.action : "");
    setDialogue(keptText(record, "dialogue", ""));
    setDurationHint(keptText(record, "durationHint", ""));
    setPromptText(typeof record?.promptText === "string" ? record.promptText : "");
  }, [props.suggestedOrdinal, storageKey]);

  async function save() {
    const body = {
      sourceSceneRevisionId: props.source.id,
      ordinal: Number(ordinal),
      shotType,
      camera,
      action,
      dialogue: dialogue.trim().length > 0 ? dialogue : null,
      durationHint: durationHint.trim().length > 0 ? durationHint : null,
      promptText,
    };
    const draft = nextDraft(readDraft(window.sessionStorage, storageKey), body, props.scene.rowVersion, () => crypto.randomUUID());
    await creation.submit(async () => {
      writeDraft(window.sessionStorage, storageKey, draft);
      const created = await client.write<{ entityId: string }>({
        path: `/projects/${props.projectId}/episodes/${props.episodeId}/scenes/${props.sceneId}/shots`,
        body,
        idempotencyKey: draft.idempotencyKey,
        ifMatch: aggregateVersion("shot-create", { entityRowVersion: props.scene.rowVersion }),
      });
      props.onCreated(created.body.entityId);
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        setOrdinal("");
        setShotType("中景");
        setCamera("");
        setAction("");
        setDialogue("");
        setDurationHint("");
        setPromptText("");
      }
    });
  }

  return (
    <form className="mt-4 grid gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <h3 className="font-medium">新建镜头</h3>
      {!usable.usable ? <p className="text-sm">来源场景不可用：{usable.reason}</p> : null}
      <label htmlFor="new-shot-ordinal">序号</label>
      <input id="new-shot-ordinal" type="number" min={1} step={1} required placeholder={props.suggestedOrdinal ? undefined : "载入全部分镜或填写未使用的序号"} className="rounded border px-2 py-1" value={ordinal} onChange={(event) => { setOrdinal(event.target.value); remember({ ordinal: event.target.value, shotType, camera, action, dialogue, durationHint, promptText }); }} />
      <label htmlFor="new-shot-type">景别</label>
      <input id="new-shot-type" className="rounded border px-2 py-1" maxLength={LIMITS.shotType} value={shotType} onChange={(event) => { setShotType(event.target.value); remember({ ordinal, shotType: event.target.value, camera, action, dialogue, durationHint, promptText }); }} />
      <label htmlFor="new-shot-camera">镜头</label>
      <input id="new-shot-camera" className="rounded border px-2 py-1" maxLength={LIMITS.camera} value={camera} onChange={(event) => { setCamera(event.target.value); remember({ ordinal, shotType, camera: event.target.value, action, dialogue, durationHint, promptText }); }} />
      <label htmlFor="new-shot-action">动作</label>
      <textarea id="new-shot-action" className={BODY_FIELD} maxLength={LIMITS.action} value={action} onChange={(event) => { setAction(event.target.value); remember({ ordinal, shotType, camera, action: event.target.value, dialogue, durationHint, promptText }); }} />
      <label htmlFor="new-shot-dialogue">对白</label>
      <textarea id="new-shot-dialogue" className={BODY_FIELD} maxLength={LIMITS.dialogue} value={dialogue} onChange={(event) => { setDialogue(event.target.value); remember({ ordinal, shotType, camera, action, dialogue: event.target.value, durationHint, promptText }); }} />
      <label htmlFor="new-shot-duration">时长提示</label>
      <input id="new-shot-duration" className="rounded border px-2 py-1" maxLength={LIMITS.durationHint} value={durationHint} onChange={(event) => { setDurationHint(event.target.value); remember({ ordinal, shotType, camera, action, dialogue, durationHint: event.target.value, promptText }); }} />
      <label htmlFor="new-shot-prompt">提示词</label>
      <textarea id="new-shot-prompt" className={BODY_FIELD} maxLength={LIMITS.promptText} value={promptText} onChange={(event) => { setPromptText(event.target.value); remember({ ordinal, shotType, camera, action, dialogue, durationHint, promptText: event.target.value }); }} />
      <button className="w-fit rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type={creation.pendingRead ? "button" : "submit"} disabled={creation.busy || (!usable.usable && !creation.pendingRead)} onClick={creation.pendingRead ? () => void creation.submit() : undefined}>{creation.pendingRead ? "重新载入" : props.compact ? "创建分镜" : "保存新版本"}</button>
      {creation.error ? <p role="alert">{creation.error}</p> : null}
    </form>
  );
}

function ShotForm(props: {
  shot: Aggregate;
  current: ShotRevision;
  sources: SourceChoice[];
  projectId: string;
  readConflict: () => Promise<{ ifMatch: number; server: ShotRevision }>;
  onStatus: (value: string) => void;
  onSubmit: (body: unknown, key: string, ifMatch: number) => Promise<void>;
  onSaved: () => Promise<void>;
  reviewSubmitTarget?: (node: HTMLDivElement | null) => void;
}) {
  const shotEntityKey = `shot:${props.shot.entityId}`;
  const storageKey = activeStorageKey(props.projectId, shotEntityKey, props.current.id);
  const storedDraft = readDraft(window.sessionStorage, storageKey);
  const seeded = payloadRecord(storedDraft?.payload);
  const seededSource = keptText(seeded, "sourceSceneRevisionId", props.current.sourceSceneRevisionId);
  const initialSource = props.sources.find((item) => item.id === seededSource && item.usable)?.id ?? "";
  const [shotType, setShotType] = useState(typeof seeded?.shotType === "string" ? seeded.shotType : props.current.shotType);
  const [camera, setCamera] = useState(typeof seeded?.camera === "string" ? seeded.camera : props.current.camera);
  const [action, setAction] = useState(typeof seeded?.action === "string" ? seeded.action : props.current.action);
  const [dialogue, setDialogue] = useState(keptText(seeded, "dialogue", props.current.dialogue ?? ""));
  const [durationHint, setDurationHint] = useState(keptText(seeded, "durationHint", props.current.durationHint ?? ""));
  const [plannedSeconds, setPlannedSeconds] = useState(plannedSecondsText(seeded, props.current.plannedDurationMs));
  const [promptText, setPromptText] = useState(typeof seeded?.promptText === "string" ? seeded.promptText : props.current.promptText);
  const [ordinal, setOrdinal] = useState(typeof seeded?.ordinal === "number" ? String(seeded.ordinal) : String(props.current.ordinal));
  const [sourceId, setSourceId] = useState(initialSource);
  const [error, setError] = useState<string | null>(null);
  const [savedRevision, setSavedRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [serverShot, setServerShot] = useState<ShotRevision | null>(null);
  const [seenVersion, setSeenVersion] = useState<number | null>(null);
  const [conflictEntity, setConflictEntity] = useState(props.shot.entityId);
  if (conflictEntity !== props.shot.entityId) {
    setConflictEntity(props.shot.entityId);
    setConflict(null);
    setServerShot(null);
    setSeenVersion(null);
    setError(null);
  }
  const selectedSource = props.sources.find((item) => item.id === sourceId) ?? null;
  const compact = Boolean(props.reviewSubmitTarget);
  const refreshPending = compact && savedRevision === props.current.id;
  const canSubmitReview = compact && props.current.reviewStatus === "DRAFT"
    && props.current.freshnessStatus === "CURRENT" && Boolean(selectedSource?.usable);

  function body(nextSource = sourceId, nextPlanned = plannedSeconds) {
    const planned = plannedDurationOf(nextPlanned);
    return {
      sourceSceneRevisionId: nextSource,
      ordinal: Number(ordinal),
      shotType,
      camera,
      action,
      dialogue: dialogue.trim().length > 0 ? dialogue : null,
      durationHint: durationHint.trim().length > 0 ? durationHint : null,
      plannedDurationMs: planned.ok ? planned.ms : null,
      promptText,
    };
  }

  function remember(next = body()) {
    const existing = readDraft(window.sessionStorage, storageKey);
    const baseline = existing ? existing.ifMatch : props.shot.rowVersion;
    const draft = nextDraft(existing, next, baseline, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, shotEntityKey, storageKey);
    props.onStatus("未保存");
  }

  useEffect(() => {
    const key = activeStorageKey(props.projectId, shotEntityKey, props.current.id);
    const record = payloadRecord(readDraft(window.sessionStorage, key)?.payload);
    setShotType(typeof record?.shotType === "string" ? record.shotType : props.current.shotType);
    setCamera(typeof record?.camera === "string" ? record.camera : props.current.camera);
    setAction(typeof record?.action === "string" ? record.action : props.current.action);
    setDialogue(keptText(record, "dialogue", props.current.dialogue ?? ""));
    setDurationHint(keptText(record, "durationHint", props.current.durationHint ?? ""));
    setPlannedSeconds(plannedSecondsText(record, props.current.plannedDurationMs));
    setPromptText(typeof record?.promptText === "string" ? record.promptText : props.current.promptText);
    setOrdinal(typeof record?.ordinal === "number" ? String(record.ordinal) : String(props.current.ordinal));
    const storedSource = keptText(record, "sourceSceneRevisionId", props.current.sourceSceneRevisionId);
    const usable = props.sources.find((item) => item.id === storedSource && item.usable);
    setSourceId(usable?.id ?? "");
  }, [props.current.action, props.current.camera, props.current.dialogue, props.current.durationHint, props.current.plannedDurationMs, props.current.id, props.current.ordinal, props.current.promptText, props.current.shotType, props.current.sourceSceneRevisionId, props.projectId, props.shot.entityId, props.shot.rowVersion, props.sources, shotEntityKey]);

  async function beginConflict() {
    setConflict("内容已更新，正在载入最新版本…");
    props.onStatus("版本冲突，草稿保留");
    try {
      const snap = await props.readConflict();
      setServerShot(snap.server);
      setSeenVersion(snap.ifMatch);
      persistSeen(storageKey, snap);
      setConflict(RELOADED_REVISION);
    } catch {
      setServerShot(null);
      setSeenVersion(null);
      persistSeen(storageKey, null);
      setConflict("未能读取新基线，草稿保留。");
    }
  }

  const pending = usePendingWrite();

  async function save(force: boolean) {
    const existing = readDraft(window.sessionStorage, storageKey);
    if (refreshPending || (!force && canSubmitReview && !existing)) return;
    const drift = displayedConflict(existing, props.shot.rowVersion, props.current);
    const shownVersion = drift.blocked && drift.seen ? drift.seen.ifMatch : seenVersion;
    if (!force && (conflict || drift.blocked)) return;
    if (!selectedSource?.usable) {
      setError(selectedSource?.reason || "来源需要是当前、已批准且 CURRENT。");
      return;
    }
    if (!plannedDurationOf(plannedSeconds).ok) {
      setError("预计时长需为 1–15 的整数秒，或留空。");
      return;
    }
    const nextBody = body();
    const ifMatch = force ? shownVersion : (existing ? existing.ifMatch : props.shot.rowVersion);
    if (ifMatch === null) return;
    const draft = force
      ? attachSeenBaseline(confirmConflictDraft(existing ?? nextDraft(null, nextBody, ifMatch, () => crypto.randomUUID()), ifMatch, () => crypto.randomUUID()), null)
      : nextDraft(existing, nextBody, ifMatch, () => crypto.randomUUID());
    writeDraft(window.sessionStorage, storageKey, draft);
    rememberActiveDraft(window.sessionStorage, props.projectId, shotEntityKey, storageKey);
    setError(null);
    let committed = false;
    try {
      await props.onSubmit(nextBody, draft.idempotencyKey, ifMatch);
      committed = true;
      if (compact) setSavedRevision(props.current.id);
      if (releaseSubmittedDraft(window.sessionStorage, storageKey, draft)) {
        clearActiveDraft(window.sessionStorage, props.projectId, `shot:${props.shot.entityId}`);
      }
      setConflict(null);
      setSeenVersion(null);
      setServerShot(null);
      props.onStatus("已保存");
      await props.onSaved();
    } catch (caught) {
      if (compact && committed) {
        setError("已保存，版本列表暂未刷新。");
        return;
      }
      if (isRevisionConflict(caught)) {
        await beginConflict();
        return;
      }
      setError(caught instanceof ApiError ? caught.detail : "保存失败，草稿保留");
      props.onStatus("保存失败，草稿保留");
    }
  }

  const cameraFields = <>
        <label htmlFor="shot-type">景别</label>
        <input id="shot-type" className="w-full rounded border px-2 py-1" maxLength={LIMITS.shotType} value={shotType} onChange={(event) => { setShotType(event.target.value); remember({ ...body(), shotType: event.target.value }); }} />
        <label htmlFor="shot-camera">镜头</label>
        <input id="shot-camera" className="w-full rounded border px-2 py-1" maxLength={LIMITS.camera} value={camera} onChange={(event) => { setCamera(event.target.value); remember({ ...body(), camera: event.target.value }); }} />
  </>;
  const actionFields = <>
        <label htmlFor="shot-action">动作</label>
        <textarea id="shot-action" className={BODY_FIELD} maxLength={LIMITS.action} value={action} onChange={(event) => { setAction(event.target.value); remember({ ...body(), action: event.target.value }); }} />
        <label htmlFor="shot-dialogue">对白</label>
        <textarea id="shot-dialogue" className={BODY_FIELD} maxLength={LIMITS.dialogue} value={dialogue} onChange={(event) => { setDialogue(event.target.value); remember({ ...body(), dialogue: event.target.value.trim().length > 0 ? event.target.value : null }); }} />
  </>;
  const durationFields = <>
        <label htmlFor="shot-duration">时长提示</label>
        <input id="shot-duration" className="w-full rounded border px-2 py-1" maxLength={LIMITS.durationHint} value={durationHint} onChange={(event) => { setDurationHint(event.target.value); remember({ ...body(), durationHint: event.target.value.trim().length > 0 ? event.target.value : null }); }} />
        <label htmlFor="shot-planned">预计时长（秒，计划值，不是成片时长）</label>
        <input id="shot-planned" className="w-full rounded border px-2 py-1" inputMode="numeric" value={plannedSeconds} onChange={(event) => { setPlannedSeconds(event.target.value); remember(body(sourceId, event.target.value)); }} />
  </>;
  const promptField = <>
        <label htmlFor="shot-prompt">提示词</label>
        <textarea id="shot-prompt" className={BODY_FIELD} maxLength={LIMITS.promptText} value={promptText} onChange={(event) => { setPromptText(event.target.value); remember({ ...body(), promptText: event.target.value }); }} />
  </>;
  const sourceFields = <>
        <label htmlFor="shot-ordinal">序号</label>
        <input id="shot-ordinal" className="w-full rounded border px-2 py-1" value={ordinal} onChange={(event) => { setOrdinal(event.target.value); remember({ ...body(), ordinal: Number(event.target.value) }); }} />
        <label className="mt-2 block" htmlFor="shot-source">来源场景</label>
        <select id="shot-source" className="w-full rounded border px-2 py-1" value={sourceId} onChange={(event) => { setSourceId(event.target.value); remember(body(event.target.value)); }}>
          <option value="">选择已批准且 CURRENT 的场景版本</option>
          {props.sources.map((item) => (
            <option key={item.id} value={item.id} disabled={!item.usable}>{item.label}{item.usable ? "" : ` ${item.reason}`}</option>
          ))}
        </select>
  </>;

  return (
    <form className={`creator-editor-card rounded-lg bg-white p-4${compact ? " storyboard-shot-form" : ""}`}
      onSubmit={(event) => { event.preventDefault(); void pending.run(() => save(false)); }}>
      <h2 className="font-medium">镜头 {props.current.ordinal}</h2>
      {compact
        ? <>{actionFields}{promptField}</>
        : <>{cameraFields}{actionFields}{durationFields}{promptField}{sourceFields}</>}
      {(() => {
        const shotDrift = displayedConflict(storedDraft, props.shot.rowVersion, props.current);
        const shownShot = shotDrift.blocked && isShotRevision(shotDrift.seen?.server) ? shotDrift.seen.server : serverShot;
        const shownShotVersion = shotDrift.blocked && shotDrift.seen ? shotDrift.seen.ifMatch : seenVersion;
        const shownShotConflict = shotDrift.blocked ? (conflict ?? "编辑基线已变化，草稿保留") : conflict;
        return (
          <>
            {canSubmitReview && !storedDraft && !shownShotConflict && !refreshPending && !pending.busy ? (
              <div ref={props.reviewSubmitTarget} data-revision-id={props.current.id} />
            ) : (
              <button className={compact ? (storedDraft && !shownShotConflict ? "storyboard-primary" : "storyboard-secondary") : "mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50"}
                type="submit" disabled={pending.busy || refreshPending || Boolean(shownShotConflict) || !selectedSource?.usable}>保存新版本</button>
            )}
            {refreshPending && !pending.busy ? <button className="storyboard-secondary" type="button"
              onClick={() => void pending.run(async () => {
                try { await props.onSaved(); setError(null); }
                catch { setError("已保存，版本列表暂未刷新。"); }
              })}>重新读取版本</button> : null}
            {!selectedSource?.usable ? <p className="mt-2 text-sm">{selectedSource?.reason || "来源需要是当前、已批准且 CURRENT。"}</p> : null}
            {error ? <p role="alert">{error}</p> : null}
            {shownShotConflict ? (
              <div role="alert">
                <p>{shownShotConflict} 草稿保留。</p>
                <p className="text-sm">{shownShotVersion !== null ? `已看到的并发版本 ${shownShotVersion}。确认后只按这个版本提交。` : "还没有可读的新基线，不能确认提交。"}</p>
                {shownShot ? <DiffList rows={diffJson(shownShot, readDraft(window.sessionStorage, storageKey)?.payload ?? body())} /> : null}
                <button type="button" className={compact ? "storyboard-primary" : undefined} disabled={pending.busy || shownShotVersion === null} onClick={() => void pending.run(() => save(true))}>确认后重新提交</button>
              </div>
            ) : null}
          </>
        );
      })()}
      {compact && <details className="storyboard-disclosure">
        <summary>更多参数</summary>
        <div className="storyboard-parameters">{cameraFields}{durationFields}{sourceFields}</div>
      </details>}
    </form>
  );
}

interface RevisionItem {
  id: string;
  revisionNo: number;
  reviewStatus: string;
  freshnessStatus: string;
  reviewVersion: number;
  source: string;
  note: string | null;
  staleReason: string | null;
  body: unknown;
}

function RevisionColumn(props: {
  episodeNo?: number;
  reviewId?: string;
  items: RevisionItem[];
  currentId: string | null;
  nextCursor: string | null;
  onMore: () => void;
  ifMatch: number;
  reviewPath: (revisionId: string) => string;
  onSaved: () => Promise<void>;
  readOnly?: boolean;
  promoteSubmit?: boolean;
  submitTarget?: HTMLElement | null;
}) {
  const writing = useWorkbenchWriting();
  const latest = props.items[0];
  const previous = props.items[1];
  const [leftId, setLeftId] = useState(latest?.id ?? "");
  const [rightId, setRightId] = useState(previous?.id ?? "");
  const [showComparison, setShowComparison] = useState(false);
  const [localNote, setLocalNote] = useState("");
  const note = writing?.reviewNote ?? localNote;
  const setNote = writing?.setReviewNote ?? setLocalNote;
  const [error, setError] = useState<string | null>(null);
  const pendingReview = useRef<DraftRecord | null>(null);
  const [needsReviewReload, setNeedsReviewReload] = useState(false);
  const pending = usePendingWrite();
  const left = props.items.find((item) => item.id === leftId) ?? latest ?? null;
  const right = props.items.find((item) => item.id === rightId) ?? previous ?? null;
  const current = props.items.find((item) => item.id === props.currentId) ?? null;
  const actions = current ? reviewActions({
    reviewStatus: current.reviewStatus,
    freshnessStatus: current.freshnessStatus,
    isCurrent: true,
  }) : [];

  const hasDraft = Boolean(writing?.editor.dirty || writing?.editor.conflict);
  const cannotSubmit = !actions.some(action => action.to === "IN_REVIEW" && action.enabled) || pending.busy || needsReviewReload;
  const reportReview = writing?.setReviewBlocked;
  useEffect(() => {
    reportReview?.(pending.busy || needsReviewReload);
  }, [reportReview, pending.busy, needsReviewReload]);
  const latestId = props.items[0]?.id ?? "";
  const previousId = props.items[1]?.id ?? "";
  useEffect(() => {
    setLeftId(latestId);
    setRightId(previousId);
  }, [latestId, previousId]);

  async function reloadReview() {
    setError("内容已更新，正在载入最新版本…");
    try {
      await props.onSaved();
      setNeedsReviewReload(false);
      setError(RELOADED_REVISION);
    } catch {
      setNeedsReviewReload(true);
      setError("未能载入最新版本，审核备注已保留。");
    }
  }

  async function review(to: string) {
    if (!current || props.readOnly || (writing && (needsReviewReload || hasDraft || writing.editor.busy
      || !actions.some(action => action.enabled && action.to === to)))) return;
    const body = reviewRequest(current, to, note);
    const draft = nextDraft(pendingReview.current, body, props.ifMatch, () => crypto.randomUUID());
    pendingReview.current = draft;
    let committed = false;
    try {
      await client.write({
        path: props.reviewPath(current.id),
        body,
        idempotencyKey: draft.idempotencyKey,
        ifMatch: props.ifMatch,
      });
      committed = true;
      pendingReview.current = null;
      setError(null);
      await props.onSaved();
    } catch (caught) {
      if ((props.promoteSubmit || writing) && committed) {
        setNeedsReviewReload(true);
        setError("审核请求已受理，暂未读取最新状态。");
        return;
      }
      if (isRevisionConflict(caught)) {
        pendingReview.current = null;
        await reloadReview();
        return;
      }
      setError(caught instanceof ApiError ? `${caught.code}：${caught.detail}。再次提交将复用同一幂等键。` : "审核失败。再次提交将复用同一幂等键。");
    }
  }

  const promoted = props.promoteSubmit && !props.readOnly && props.submitTarget && actions.some(action => action.enabled && action.to === "IN_REVIEW");
  const shownActions = props.promoteSubmit ? actions.filter(action => action.enabled && action.to !== "IN_REVIEW") : actions;
  const feedback = <>
    {error ? <p role="alert">{error}</p> : null}
    {needsReviewReload ? <button className="rounded border px-2 py-1" type="button" disabled={pending.busy}
      onClick={() => void pending.run(reloadReview)}>重新载入</button> : null}
  </>;

  if (writing) {
    const nextNo = (current?.revisionNo ?? 0) + 1;
    const pendingNo = hasDraft ? nextNo : current?.revisionNo ?? 1;
    const isScript = props.episodeNo !== undefined;
    const submitLabel = isScript ? `提交第 ${pendingNo} 版审核` : "提交审核";
    const conflictServerNo = writing.editor.serverNo;
    const blockedReason = writing.editor.conflict ? "还没有保存你的修改。"
      : hasDraft ? `编辑框有未保存修改，先保存为第 ${nextNo} 版。`
      : !current ? "保存第一版后可以提交审核。"
      : current.freshnessStatus === "STALE" ? "当前版本已过期，请先更新来源并保存新版本。"
      : current.reviewStatus === "APPROVED" || current.reviewStatus === "REJECTED" ? `当前版本${writingStatus(current.reviewStatus)}。修改正文并保存新版本后才能再次提交。` : null;
    const compareControls = <div className="wb-writing-compare">
      {[{ label: "左侧版本", value: left, update: setLeftId }, { label: "右侧版本", value: right, update: setRightId }].map(side =>
        <label key={side.label}>{side.label}<select value={side.value?.id ?? ""} onChange={e => side.update(e.target.value)}>
          {props.items.map(item => <option key={item.id} value={item.id}>第 {item.revisionNo} 版</option>)}
        </select></label>)}
      {left && right && <DiffList rows={diffJson(right.body, left.body)} />}
    </div>;
    const history = <section>
      <h3>{isScript ? `第 ${props.episodeNo} 集版本` : "版本"}</h3>
      {props.items.length === 0 && <p>没有历史版本</p>}
      <ul className="wb-writing-versions">
        {conflictServerNo !== null && !props.items.some(item => item.revisionNo === conflictServerNo) &&
          <li><b>第 {conflictServerNo} 版</b><WritingBadge>服务器最新</WritingBadge></li>}
        {props.items.map(item => <li key={item.id} data-current={item.id === props.currentId}>
          <b>第 {item.revisionNo} 版</b>
          <span className="wb-writing-tags"><WritingBadge status={item.reviewStatus}>{writingStatus(item.reviewStatus)}</WritingBadge>
            {item.id === props.currentId && <WritingBadge>{conflictServerNo === item.revisionNo ? "服务器最新" : hasDraft ? "编辑基线" : "当前"}</WritingBadge>}
            {item.freshnessStatus === "STALE" && <WritingBadge>已过期</WritingBadge>}</span>
          {item.id !== props.currentId && <small>历史只读</small>}
          {item.note && <small>{item.reviewStatus === "REJECTED" ? "退回备注" : "审核备注"}：{item.note}</small>}
        </li>)}
      </ul>
      {props.nextCursor && <button type="button" onClick={props.onMore}>加载更多版本</button>}
      {props.items.length > 1 && <button type="button" aria-expanded={showComparison} onClick={() => setShowComparison(value => !value)}>
        {showComparison ? "收起版本比较" : "比较版本"}</button>}
      {showComparison && props.items.length > 1 && compareControls}
    </section>;
    const inReview = current?.reviewStatus === "IN_REVIEW";
    const reviewControls = <section>
      <h3>审核</h3>
      {inReview && <p>第 {current.revisionNo} 版 · 审核中</p>}
      <div ref={writing.setReviewSlot} className="wb-review-slot" />
      <form id={writing.reviewForm} onSubmit={event => {
        event.preventDefault();
        if (!cannotSubmit && !hasDraft && !writing.editor.busy) void pending.run(() => review("IN_REVIEW"));
      }}>
        {current && (inReview || current.reviewStatus === "DRAFT" && !hasDraft) &&
          <label htmlFor={`note-${current.id}`}>备注
            <textarea id={`note-${current.id}`} maxLength={LIMITS.reviewNote}
              value={note} onChange={event => setNote(event.target.value)} />
          </label>}
        {inReview && !hasDraft ? <div className="wb-writing-review-actions">
          {actions.filter(action => action.to !== "IN_REVIEW").map(action =>
            <button key={action.to} disabled={!action.enabled || pending.busy || needsReviewReload || writing.editor.busy}
              type="button" onClick={() => void pending.run(() => review(action.to))}>{isScript ? `${action.label}第 ${current.revisionNo} 版` : action.label}</button>)}
        </div> : <button type="submit" disabled={cannotSubmit || hasDraft || writing.editor.busy}>{submitLabel}</button>}
        {blockedReason && <p className="wb-writing-help">{blockedReason}</p>}
        {current?.staleReason && <p>过期原因：{current.staleReason}</p>}
        {feedback}
      </form>
    </section>;
    return <aside className="wb-writing-review" aria-label="版本与审核">
      {isScript ? <>{reviewControls}{history}</> : <>{history}{reviewControls}</>}
    </aside>;
  }

  return (<>
    {promoted && props.submitTarget && createPortal(<div className="storyboard-review-cta">
      <button className="storyboard-primary" type="button" disabled={pending.busy || needsReviewReload}
        onClick={() => void pending.run(() => review("IN_REVIEW"))}>提交审核</button>
      {feedback}
    </div>, props.submitTarget)}
    <aside className="creator-review-card min-w-0 rounded-lg bg-white p-4 [overflow-wrap:anywhere]">
      <h2 className="font-medium">版本</h2>
      {props.items.length === 0 ? <p className="mt-2 text-sm">没有历史版本</p> : null}
      <ul className="creator-revision-list mt-2 space-y-2 text-sm">
        {props.items.map((item) => (
          <li key={item.id} className={item.id === props.currentId ? "font-medium" : ""}>
            第 {item.revisionNo} 版 · {REVIEW_TEXT[item.reviewStatus] ?? item.reviewStatus} · {FRESH_TEXT[item.freshnessStatus] ?? item.freshnessStatus}
            {item.id === props.currentId ? " · 当前" : " · 历史只读"}
          </li>
        ))}
      </ul>
      {props.nextCursor ? <button className="mt-2 text-sm underline" type="button" onClick={props.onMore}>加载更多版本</button> : null}
      {props.items.length > 0 && <h3 className="mt-4 font-medium">比较</h3>}
      {props.items.length === 1 ? <p className="mt-2 text-sm">只有一个版本，无法比较。</p> : left && right ? (
        <div className="mt-2 grid grid-cols-1 gap-2 lg:grid-cols-2">
          <label>左侧版本
            <select className="mt-1 w-full rounded border px-2 py-1" value={left.id} onChange={(event) => setLeftId(event.target.value)}>
              {props.items.map((item) => <option key={item.id} value={item.id}>第 {item.revisionNo} 版</option>)}
            </select>
          </label>
          <label>右侧版本
            <select className="mt-1 w-full rounded border px-2 py-1" value={right.id} onChange={(event) => setRightId(event.target.value)}>
              {props.items.map((item) => <option key={item.id} value={item.id}>第 {item.revisionNo} 版</option>)}
            </select>
          </label>
          <DiffList rows={diffJson(right.body, left.body)} />
          <p className="text-sm lg:col-span-2">来源 {left.source || "无"} / {right.source || "无"} · 审核 {left.reviewStatus}/{right.reviewStatus} · 新鲜度 {left.freshnessStatus}/{right.freshnessStatus}</p>
        </div>
      ) : null}
      {current && !props.readOnly ? (
        <div className="creator-review-actions mt-4" id={props.reviewId} tabIndex={props.reviewId ? -1 : undefined}>
          <h3 className="font-medium">审核</h3>
          <p className="text-sm">{REVIEW_TEXT[current.reviewStatus] ?? current.reviewStatus}，新鲜度 {FRESH_TEXT[current.freshnessStatus] ?? current.freshnessStatus}。已通过不等于新鲜。</p>
          {current.staleReason ? <p className="text-sm">过期原因 {current.staleReason}</p> : null}
          {current.source ? <p className="text-sm">来源 {current.source}</p> : null}
          <label className="mt-2 block text-sm" htmlFor={`note-${current.id}`}>备注</label>
          <textarea id={`note-${current.id}`} className="w-full rounded border px-2 py-1" maxLength={LIMITS.reviewNote} value={note} onChange={(event) => setNote(event.target.value)} />
          <div className="mt-2 flex flex-wrap gap-2">
            {shownActions.map((action) => (
              <button key={action.to} className="rounded border px-2 py-1 disabled:opacity-50" type="button" disabled={!action.enabled || pending.busy || needsReviewReload} onClick={() => void pending.run(() => review(action.to))}>
                {action.label}{action.enabled ? "" : `（${action.reason}）`}
              </button>
            ))}
          </div>
          {!promoted && feedback}
        </div>
      ) : null}
    </aside>
  </>);
}

function DiffList({ rows }: { rows: ReturnType<typeof diffJson> }) {
  if (rows.length === 0) return <p className="text-sm">没有内容差异</p>;
  return (
    <ul className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere] lg:col-span-2">
      {rows.map((row) => (
        <li key={row.path}>
          <p>{row.path} · {row.change === "added" ? "新增" : row.change === "removed" ? "删除" : "修改"}</p>
          {row.lines.length > 0 ? row.lines.map((line, index) => (
            <p key={`${row.path}-${index}`}>{line.kind === "add" ? "+ " : "- "}{line.text}</p>
          )) : <p>{row.before} → {row.after}</p>}
        </li>
      ))}
    </ul>
  );
}

function ShotImagePanel(props: {
  onOpenReview?: () => void;
  currentRevisionId: string;
  historyKey: string;
  usable: boolean;
  reason: string;
  videoUsable: boolean;
  videoReason: string;
  speechUsable: boolean;
  speechReason: string;
  subtitleUsable: boolean;
  subtitleReason: string;
  musicUsable: boolean;
  musicReason: string;
  imageEpoch: number;
  onAccepted: () => Promise<void>;
  /** A reuse answer created no job; the shot's asset list and compose candidates must be read again explicitly. */
  onReused?: () => void;
}) {
  const [seed, setSeed] = useState("");
  const [videoSeed, setVideoSeed] = useState("");
  const [speechSeed, setSpeechSeed] = useState("");
  const [subtitleSeed, setSubtitleSeed] = useState("");
  const [musicSeed, setMusicSeed] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [videoNotice, setVideoNotice] = useState<string | null>(null);
  const [speechNotice, setSpeechNotice] = useState<string | null>(null);
  const [subtitleNotice, setSubtitleNotice] = useState<string | null>(null);
  const [musicNotice, setMusicNotice] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [videoAcceptError, setVideoAcceptError] = useState<string | null>(null);
  const [speechAcceptError, setSpeechAcceptError] = useState<string | null>(null);
  const [subtitleAcceptError, setSubtitleAcceptError] = useState<string | null>(null);
  const [musicAcceptError, setMusicAcceptError] = useState<string | null>(null);
  const [currentAssets, setCurrentAssets] = useState<ShotAsset[]>([]);
  const [historyAssets, setHistoryAssets] = useState<ShotAsset[]>([]);
  const [previewErrors, setPreviewErrors] = useState<Record<string, boolean>>({});
  const [assetRevision, setAssetRevision] = useState(props.currentRevisionId);
  const [listAttempt, setListAttempt] = useState(0);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const pendingVideo = useRef<{ fingerprint: string; key: string } | null>(null);
  const pendingSpeech = useRef<{ fingerprint: string; key: string } | null>(null);
  const pendingSubtitle = useRef<{ fingerprint: string; key: string } | null>(null);
  const pendingMusic = useRef<{ fingerprint: string; key: string } | null>(null);
  const requestToken = useRef(0);
  const revisionEpoch = useRef(0);
  const acceptedEpoch = useRef<{ image: number; video: number; speech: number; subtitle: number; music: number }>({
    image: -1, video: -1, speech: -1, subtitle: -1, music: -1,
  });
  if (assetRevision !== props.currentRevisionId) {
    revisionEpoch.current += 1;
    setAssetRevision(props.currentRevisionId);
    setCurrentAssets([]);
    setHistoryAssets([]);
    setPreviewErrors({});
    setListError(null);
    setNotice(null);
    setVideoNotice(null);
    setSpeechNotice(null);
    setSubtitleNotice(null);
    setMusicNotice(null);
    setAcceptError(null);
    setVideoAcceptError(null);
    setSpeechAcceptError(null);
    setSubtitleAcceptError(null);
    setMusicAcceptError(null);
    setBusy(null);
    pending.current = null;
    pendingVideo.current = null;
    pendingSpeech.current = null;
    pendingSubtitle.current = null;
    pendingMusic.current = null;
  }

  useEffect(() => {
    const request = ++requestToken.current;
    const currentId = props.currentRevisionId;
    const historyIds = props.historyKey.split("|").filter((id) => id.length > 0 && id !== currentId);
    let cancelled = false;
    void (async () => {
      try {
        const currentPage = await client.get<{ items: ShotAsset[] }>(`/shot-revisions/${currentId}/assets`);
        if (cancelled || request !== requestToken.current) return;
        const historyPages = await Promise.all(historyIds.map(async (id) => {
          const page = await client.get<{ items: ShotAsset[] }>(`/shot-revisions/${id}/assets`);
          return page.items.filter((item) => item.sourceShotRevisionId === id && item.storageProvider !== "s3");
        }));
        if (cancelled || request !== requestToken.current) return;
        setCurrentAssets(currentPage.items.filter((item) => item.sourceShotRevisionId === currentId && item.storageProvider !== "s3"));
        setHistoryAssets(historyPages.flat());
        setListError(null);
      } catch {
        if (cancelled || request !== requestToken.current) return;
        setListError("媒体列表刷新失败，可以重新查询。");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.currentRevisionId, props.historyKey, props.imageEpoch, listAttempt]);

  function showNotice(channel: MediaChannel, text: string) {
    if (channel === "image") setNotice(text);
    if (channel === "video") setVideoNotice(text);
    if (channel === "speech") setSpeechNotice(text);
    if (channel === "subtitle") setSubtitleNotice(text);
    if (channel === "music") setMusicNotice(text);
  }

  function showAcceptError(channel: MediaChannel, text: string | null) {
    if (channel === "image") setAcceptError(text);
    if (channel === "video") setVideoAcceptError(text);
    if (channel === "speech") setSpeechAcceptError(text);
    if (channel === "subtitle") setSubtitleAcceptError(text);
    if (channel === "music") setMusicAcceptError(text);
  }

  async function requery(channel?: MediaChannel) {
    const epoch = revisionEpoch.current;
    setListAttempt((value) => value + 1);
    try {
      await props.onAccepted();
      if (epoch !== revisionEpoch.current) return;
      if (channel) showAcceptError(channel, null);
    } catch {
      if (epoch !== revisionEpoch.current) return;
      if (channel && acceptedEpoch.current[channel] === epoch) {
        showAcceptError(channel, "刷新失败，可以重新查询。已受理的结果仍然有效。");
        return;
      }
      setListError("媒体列表刷新失败，可以重新查询。");
    }
  }

  async function submitMedia(channel: MediaChannel, bypassCache = false) {
    const usable = channel === "image" ? props.usable
      : channel === "video" ? props.videoUsable
        : channel === "speech" ? props.speechUsable
          : channel === "subtitle" ? props.subtitleUsable
            : props.musicUsable;
    if (!usable || busy) return;
    const epoch = revisionEpoch.current;
    const revisionId = props.currentRevisionId;
    const value = channel === "image" ? seed
      : channel === "video" ? videoSeed
        : channel === "speech" ? speechSeed
          : channel === "subtitle" ? subtitleSeed
            : musicSeed;
    const slot = channel === "image" ? pending
      : channel === "video" ? pendingVideo
        : channel === "speech" ? pendingSpeech
          : channel === "subtitle" ? pendingSubtitle
            : pendingMusic;
    const fingerprint = `${channel}|${revisionId}|${value}|${bypassCache ? "bypass" : "cache"}`;
    const key = slot.current?.fingerprint === fingerprint ? slot.current.key : crypto.randomUUID();
    slot.current = { fingerprint, key };
    setBusy(channel);
    if (channel === "image") setNotice(null);
    if (channel === "video") setVideoNotice(null);
    if (channel === "speech") setSpeechNotice(null);
    if (channel === "subtitle") setSubtitleNotice(null);
    if (channel === "music") setMusicNotice(null);
    setListError(null);
    showAcceptError(channel, null);
    const path = channel === "image" ? "generate-image"
      : channel === "video" ? "generate-video"
        : channel === "speech" ? "generate-tts"
          : channel === "subtitle" ? "generate-subtitle"
            : "generate-music";
    const accepted = bypassCache
      ? "已受理重新生成。这不是失败任务的重试，也不是生成成功。"
      : channel === "image"
      ? "已受理，结果以任务和图片列表为准。这不是生成成功。"
      : channel === "video"
        ? "已受理，结果以任务和视频列表为准。这不是生成成功。"
        : channel === "speech"
          ? "已受理，结果以任务和配音列表为准。这不是生成成功。"
          : channel === "subtitle"
            ? "已受理，结果以任务和字幕列表为准。这不是生成成功。"
            : "已受理，结果以任务和音乐列表为准。这不是生成成功。";
    try {
      const result = await client.write<{ workflowRunId?: string; cache?: string; assetId?: string }>({
        path: `/shot-revisions/${revisionId}/${path}`,
        body: {
          ...(value.trim().length > 0 ? { seed: value.trim() } : {}),
          ...(bypassCache ? { bypassCache: true } : {}),
        },
        idempotencyKey: key,
      });
      if (epoch !== revisionEpoch.current) {
        void props.onAccepted().catch(() => undefined);
        return;
      }
      if (slot.current?.key === key) slot.current = null;
      const reused = result.status === 200 && result.body.cache === "HIT";
      const text = result.status === 202 ? accepted
        : reused ? `已复用同一输入的已有结果 ${result.body.assetId ?? ""}：没有新建任务，也没有新增费用。需要另一份结果请使用重新生成。`
          : `已返回 ${result.status}，结果以随后的查询为准。`;
      if (result.status === 202 || reused) acceptedEpoch.current[channel] = epoch;
      showNotice(channel, text);
      if (reused) {
        // No task will finish to trigger a reload: read this revision's assets again (stale answers are dropped by the
        // existing request token; a failure shows the requery action and keeps the reuse notice).
        setListAttempt((value) => value + 1);
        props.onReused?.();
      }
      if (result.status !== 202 && !reused) return;
      try {
        await props.onAccepted();
      } catch {
        if (epoch !== revisionEpoch.current || acceptedEpoch.current[channel] !== epoch) return;
        showAcceptError(channel, "刷新失败，可以重新查询。已受理的结果仍然有效。");
      }
    } catch (caught) {
      if (epoch !== revisionEpoch.current) return;
      const text = caught instanceof ApiError
        ? `${caught.code}：${caught.detail}。再次提交将复用同一幂等键。`
        : "提交失败，再次提交将复用同一幂等键。";
      showNotice(channel, text);
    } finally {
      if (epoch === revisionEpoch.current) setBusy((current) => current === channel ? null : current);
    }
  }

  const previewError = (id: string) => setPreviewErrors((current) => ({ ...current, [id]: true }));
  const imageCurrent = currentAssets.filter((asset) => asset.kind === "IMAGE");
  const imageHistory = historyAssets.filter((asset) => asset.kind === "IMAGE");
  const videoCurrent = currentAssets.filter((asset) => asset.kind === "VIDEO");
  const videoHistory = historyAssets.filter((asset) => asset.kind === "VIDEO");
  const speechCurrent = currentAssets.filter((asset) => asset.kind === "AUDIO");
  const speechHistory = historyAssets.filter((asset) => asset.kind === "AUDIO");
  const subtitleCurrent = currentAssets.filter((asset) => asset.kind === "SUBTITLE");
  const subtitleHistory = historyAssets.filter((asset) => asset.kind === "SUBTITLE");
  const musicCurrent = currentAssets.filter((asset) => asset.kind === "MUSIC");
  const musicHistory = historyAssets.filter((asset) => asset.kind === "MUSIC");

  return (
    <div className="creator-media-grid min-w-0 space-y-4">
      <section className="creator-media-card min-w-0 rounded-lg bg-white p-4">
        <h2 className="font-medium">Mock 图片</h2>
        <p className="mt-2 text-sm [overflow-wrap:anywhere]">演示素材。确定性 1×1 Mock 测试图。seed 只写入快照，不改变像素。这不是真实 AI 图片，也不会写入 MinIO。</p>
        <label className="mt-2 block text-sm" htmlFor="mock-image-seed">seed（可选）</label>
        <input id="mock-image-seed" className="w-full rounded border px-2 py-1" maxLength={200} value={seed} onChange={(event) => setSeed(event.target.value)} />
        <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="button" disabled={!props.usable || busy !== null} onClick={() => void submitMedia("image")}>
          {busy === "image" ? "正在提交" : props.usable ? "生成 Mock 图片" : `生成 Mock 图片（${props.reason}）`}
        </button>
        <button className="ml-2 mt-3 rounded border px-3 py-2 disabled:opacity-50" type="button" disabled={!props.usable || busy !== null} onClick={() => void submitMedia("image", true)}>重新生成图片</button>
        {notice ? <p className="mt-2 text-sm">{notice}</p> : null}
        {acceptError ? (
          <p className="mt-2 text-sm" role="alert">{acceptError}<button className="ml-2 underline" type="button" onClick={() => void requery("image")}>重新查询</button></p>
        ) : null}
        <AssetList title="当前版本图片" empty="没有图片" assets={imageCurrent} previewErrors={previewErrors} onPreviewError={previewError} />
        <AssetList title="历史版本图片" empty="没有图片" assets={imageHistory} previewErrors={previewErrors} onPreviewError={previewError} />
      </section>
      <section className="creator-media-card min-w-0 rounded-lg bg-white p-4">
        <h2 className="font-medium">Mock 视频</h2>
        {props.onOpenReview ? <p className="mt-2 text-sm" id={`mock-media-review-${props.currentRevisionId}`}>
          先提交审核并通过这个镜头，才能生成演示素材
          <button className="ml-2 rounded border px-3 py-1" type="button" onClick={props.onOpenReview}>前往镜头审核</button>
        </p> : null}
        <p className="mt-2 text-sm [overflow-wrap:anywhere]">演示视频为 16×16 黑色画面，时长约 1 秒。</p>
        <label className="mt-2 block text-sm" htmlFor="mock-video-seed">seed（可选）</label>
        <input id="mock-video-seed" className="w-full rounded border px-2 py-1" maxLength={200} value={videoSeed} onChange={(event) => setVideoSeed(event.target.value)} />
        <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="button" aria-describedby={props.onOpenReview ? `mock-media-review-${props.currentRevisionId}` : undefined}
          disabled={!props.videoUsable || busy !== null} onClick={() => void submitMedia("video")}>
          {busy === "video" ? "正在提交" : props.videoUsable || props.onOpenReview ? "生成 Mock 视频" : `生成 Mock 视频（${props.videoReason}）`}
        </button>
        <button className="ml-2 mt-3 rounded border px-3 py-2 disabled:opacity-50" type="button" disabled={!props.videoUsable || busy !== null} onClick={() => void submitMedia("video", true)}>重新生成视频</button>
        {videoNotice ? <p className="mt-2 text-sm">{videoNotice}</p> : null}
        {videoAcceptError ? (
          <p className="mt-2 text-sm" role="alert">{videoAcceptError}<button className="ml-2 underline" type="button" onClick={() => void requery("video")}>重新查询</button></p>
        ) : null}
        <AssetList title="当前版本视频" empty="没有视频" assets={videoCurrent} previewErrors={previewErrors} onPreviewError={previewError} />
        <AssetList title="历史版本视频" empty="没有视频" assets={videoHistory} previewErrors={previewErrors} onPreviewError={previewError} />
      </section>
      <section className="creator-media-card min-w-0 rounded-lg bg-white p-4">
        <h2 className="font-medium">Mock 配音</h2>
        <p className="mt-2 text-sm [overflow-wrap:anywhere]">演示配音为 100 毫秒静音，听不到对白。</p>
        <label className="mt-2 block text-sm" htmlFor="mock-speech-seed">seed（可选）</label>
        <input id="mock-speech-seed" className="w-full rounded border px-2 py-1" maxLength={200} value={speechSeed} onChange={(event) => setSpeechSeed(event.target.value)} />
        <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="button" aria-describedby={props.onOpenReview ? `mock-media-review-${props.currentRevisionId}` : undefined}
          disabled={!props.speechUsable || busy !== null} onClick={() => void submitMedia("speech")}>
          {busy === "speech" ? "正在提交" : props.speechUsable || props.onOpenReview ? "生成 Mock 配音" : `生成 Mock 配音（${props.speechReason}）`}
        </button>
        {speechNotice ? <p className="mt-2 text-sm">{speechNotice}</p> : null}
        {speechAcceptError ? (
          <p className="mt-2 text-sm" role="alert">{speechAcceptError}<button className="ml-2 underline" type="button" onClick={() => void requery("speech")}>重新查询</button></p>
        ) : null}
        <AssetList title="当前版本配音" empty="没有配音" assets={speechCurrent} previewErrors={previewErrors} onPreviewError={previewError} />
        <AssetList title="历史版本配音" empty="没有配音" assets={speechHistory} previewErrors={previewErrors} onPreviewError={previewError} />
      </section>
      <section className="creator-media-card min-w-0 rounded-lg bg-white p-4">
        <h2 className="font-medium">Mock 字幕</h2>
        <p className="mt-2 text-sm [overflow-wrap:anywhere]">演示字幕显示已保存的对白，时长约 1 秒。</p>
        <label className="mt-2 block text-sm" htmlFor="mock-subtitle-seed">seed（可选）</label>
        <input id="mock-subtitle-seed" className="w-full rounded border px-2 py-1" maxLength={200} value={subtitleSeed} onChange={(event) => setSubtitleSeed(event.target.value)} />
        <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="button" aria-describedby={props.onOpenReview ? `mock-media-review-${props.currentRevisionId}` : undefined}
          disabled={!props.subtitleUsable || busy !== null} onClick={() => void submitMedia("subtitle")}>
          {busy === "subtitle" ? "正在提交" : props.subtitleUsable || props.onOpenReview ? "生成 Mock 字幕" : `生成 Mock 字幕（${props.subtitleReason}）`}
        </button>
        {subtitleNotice ? <p className="mt-2 text-sm">{subtitleNotice}</p> : null}
        {subtitleAcceptError ? (
          <p className="mt-2 text-sm" role="alert">{subtitleAcceptError}<button className="ml-2 underline" type="button" onClick={() => void requery("subtitle")}>重新查询</button></p>
        ) : null}
        <AssetList title="当前版本字幕" empty="没有字幕" assets={subtitleCurrent} previewErrors={previewErrors} onPreviewError={previewError} />
        <AssetList title="历史版本字幕" empty="没有字幕" assets={subtitleHistory} previewErrors={previewErrors} onPreviewError={previewError} />
      </section>
      <section className="creator-media-card min-w-0 rounded-lg bg-white p-4">
        <h2 className="font-medium">Mock 音乐</h2>
        <p className="mt-2 text-sm [overflow-wrap:anywhere]">演示素材。固定 100ms 静音，kind 为 MUSIC，与配音 AUDIO 分开。已保存提示词只进入审计快照，不会变成音乐。这不是真实音乐生成，也不会写入 MinIO。</p>
        <label className="mt-2 block text-sm" htmlFor="mock-music-seed">seed（可选）</label>
        <input id="mock-music-seed" className="w-full rounded border px-2 py-1" maxLength={200} value={musicSeed} onChange={(event) => setMusicSeed(event.target.value)} />
        <button className="mt-3 rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50" type="button" aria-describedby={props.onOpenReview ? `mock-media-review-${props.currentRevisionId}` : undefined}
          disabled={!props.musicUsable || busy !== null} onClick={() => void submitMedia("music")}>
          {busy === "music" ? "正在提交" : props.musicUsable || props.onOpenReview ? "生成 Mock 音乐" : `生成 Mock 音乐（${props.musicReason}）`}
        </button>
        {musicNotice ? <p className="mt-2 text-sm">{musicNotice}</p> : null}
        {musicAcceptError ? (
          <p className="mt-2 text-sm" role="alert">{musicAcceptError}<button className="ml-2 underline" type="button" onClick={() => void requery("music")}>重新查询</button></p>
        ) : null}
        <AssetList title="当前版本音乐" empty="没有音乐" assets={musicCurrent} previewErrors={previewErrors} onPreviewError={previewError} />
        <AssetList title="历史版本音乐" empty="没有音乐" assets={musicHistory} previewErrors={previewErrors} onPreviewError={previewError} />
      </section>
      {listError ? (
        <p className="text-sm" role="alert">{listError}<button className="ml-2 underline" type="button" onClick={() => void requery()}>重新查询</button></p>
      ) : null}
    </div>
  );
}

function AssetList(props: {
  title: string;
  empty: string;
  assets: ShotAsset[];
  previewErrors: Record<string, boolean>;
  onPreviewError: (id: string) => void;
}) {
  return (
    <div className="creator-asset-library mt-4 min-w-0">
      <h3 className="font-medium">{props.title}</h3>
      {props.assets.length === 0 ? <p className="mt-2 text-sm">{props.empty}</p> : null}
      <ul className="mt-2 space-y-3">
        {props.assets.map((asset) => {
          const preview = canPreviewAsset(asset);
          const src = `/api/v1/assets/${asset.id}/content`;
          return (
            <li key={asset.id} className="creator-asset-card min-w-0 rounded border p-3 text-sm [overflow-wrap:anywhere]">
              <p>资产 {asset.id}</p>
              <p>状态 {asset.status} · 审核 {asset.reviewStatus} · {asset.kind} · {asset.width ?? "无"}×{asset.height ?? "无"} · {asset.durationMs ?? "无"} ms · {asset.byteSize} 字节</p>
              <p>来源镜头版本 {asset.sourceShotRevisionId ?? "无"} · 来源任务 {asset.sourceGenerationJobId ?? "无"}</p>
              <p>创建 {asset.createdAt}</p>
              <p className="break-all">{asset.checksumSha256}</p>
              {preview && !props.previewErrors[asset.id] && asset.kind === "IMAGE" ? (
                <img alt={`镜头图片 ${asset.id}`} className="mt-2 max-w-full" src={src} onError={() => props.onPreviewError(asset.id)} />
              ) : null}
              {preview && !props.previewErrors[asset.id] && asset.kind === "VIDEO" ? (
                <video className="mt-2 max-w-full" controls playsInline preload="metadata" src={src} onError={() => props.onPreviewError(asset.id)} />
              ) : null}
              {preview && !props.previewErrors[asset.id] && asset.kind === "AUDIO" ? (
                <audio className="mt-2 max-w-full" controls preload="metadata" src={src} onError={() => props.onPreviewError(asset.id)} />
              ) : null}
              {preview && !props.previewErrors[asset.id] && asset.kind === "MUSIC" ? (
                <audio className="mt-2 max-w-full" controls preload="metadata" src={src} onError={() => props.onPreviewError(asset.id)} />
              ) : null}
              {preview && !props.previewErrors[asset.id] && asset.kind === "SUBTITLE" ? (
                <SubtitlePreview assetId={asset.id} onError={() => props.onPreviewError(asset.id)} />
              ) : null}
              {preview && props.previewErrors[asset.id] ? <p role="alert">读取或解码失败</p> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

interface ShotAsset {
  id: string;
  storageProvider?: string;
  kind: string;
  mimeType: string;
  status: string;
  reviewStatus: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  byteSize: number;
  checksumSha256: string;
  sourceShotRevisionId: string | null;
  sourceGenerationJobId: string | null;
  createdAt: string;
}

function canPreviewAsset(asset: ShotAsset): boolean {
  const visible = asset.status === "ACTIVE" || asset.status === "STALE" || asset.status === "SUPERSEDED";
  if (!visible) return false;
  if (asset.kind === "IMAGE") return asset.mimeType === "image/png";
  if (asset.kind === "VIDEO") return asset.mimeType === "video/mp4";
  if (asset.kind === "AUDIO" || asset.kind === "MUSIC") return asset.mimeType === "audio/wav";
  if (asset.kind === "SUBTITLE") return asset.mimeType === "text/vtt";
  return false;
}

function SubtitlePreview(props: { assetId: string; onError: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const onError = useRef(props.onError);
  onError.current = props.onError;
  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/v1/assets/${props.assetId}/content`).then(async (response) => {
      if (!response.ok) throw new Error("subtitle read failed");
      const body = await response.text();
      if (!cancelled) setText(body);
    }).catch(() => {
      if (!cancelled) onError.current();
    });
    return () => {
      cancelled = true;
    };
  }, [props.assetId]);
  if (text === null) return null;
  return <pre className="mt-2 max-w-full overflow-auto whitespace-pre-wrap text-sm">{text}</pre>;
}

type MediaChannel = "image" | "video" | "speech" | "subtitle" | "music";

function AttemptList(props: { attempts?: WorkflowAttempt[] }) {
  if (!props.attempts || props.attempts.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1">
      {props.attempts.map((attempt) => (
        <li key={attempt.attemptNo}>
          {`第 ${attempt.attemptNo} 次 · ${attempt.providerKey ?? "未记录提供方"} / ${attempt.model ?? "未记录模型"} · ${attempt.status === "finished" ? "已结束" : "进行中"}`}
          {attempt.errorCode ? ` · ${attempt.errorCode}` : ""}
          {` · 耗时 ${attempt.durationMs === null ? "未知" : `${attempt.durationMs} ms`}`}
          {` · 费用 ${attempt.cost.status === "unknown" ? "未知" : `${attempt.cost.amount} ${attempt.cost.currency} ${attempt.cost.kind}`}`}
          {` · 输入 ${attempt.inputHash ?? "未记录"}`}
        </li>
      ))}
    </ul>
  );
}

function TaskOverview({ runs }: { runs: WorkflowRun[] }) {
  if (!runs.length) return <p className="wb-empty-tasks">这部作品还没有任务。编剧、出图、配音等生成任务会显示在这里。</p>;
  const names: Record<string, string> = {
    MOCK_TEXT_SCENES: "演示场景", MOCK_TEXT_SHOTS: "演示分镜", MEDIA_CHARACTER_REFERENCE: "角色参考图",
    STORY: "故事", SCRIPT: "剧本", SCENES: "场景", SHOTS: "分镜",
  };
  const outcomes: Record<string, string> = { SUCCEEDED: "已完成", FAILED: "失败", PARTIAL_FAILED: "部分失败", CANCELED: "已取消" };
  return <>{[true, false].map(active => {
    const group = runs.filter(run => shouldPoll(run.status, false) === active);
    if (!group.length) return null;
    return <section className="wb-task-group" key={String(active)}><h3>{active ? "进行中" : "已结束"}</h3>
      <ul>{group.map(run => <li key={run.id}>
        <span>{names[run.type] ?? (MEDIA_WORKFLOW_TYPES.has(run.type) || run.type === "MEDIA_COMPOSE" ? mediaTaskLabel(run.type) : "生成任务")}</span>
        <span className="wb-badge">{outcomes[run.status] ?? "进行中"}</span>
        <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString("zh-CN")}</time>
      </li>)}</ul>
    </section>;
  })}</>;
}

export function TaskDrawer(props: {
  projectId: string;
  runs: WorkflowRun[];
  showOverview?: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [showActions, setShowActions] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useModalKeyboard(Boolean(props.showOverview), panel, props.onClose);
  useEffect(() => {
    if (!props.showOverview) return;
    const previous = document.activeElement;
    close.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [props.showOverview]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const pendingKeys = useRef<Record<string, string>>({});

  async function start(kind: "mock-scenes" | "mock-shots") {
    const key = pendingKeys.current[kind] ?? crypto.randomUUID();
    pendingKeys.current[kind] = key;
    setPending("已受理，正在读取任务状态");
    try {
      const created = await client.write<{ workflowRunId: string; jobId: string }>({
        path: `/projects/${props.projectId}/workflows/${kind}`,
        body: {},
        idempotencyKey: key,
      });
      delete pendingKeys.current[kind];
      setPending(`任务 ${created.body.workflowRunId} 已受理，状态以随后的查询为准`);
      await props.onChanged();
    } catch (caught) {
      setError(caught instanceof ApiError ? `${caught.code}：${caught.detail}。再次提交将复用同一幂等键。` : "任务提交失败。再次提交将复用同一幂等键。");
      setPending(null);
    }
  }

  async function act(path: string) {
    const key = pendingKeys.current[path] ?? crypto.randomUUID();
    pendingKeys.current[path] = key;
    try {
      await client.write({ path, body: {}, idempotencyKey: key });
      delete pendingKeys.current[path];
      await props.onChanged();
    } catch (caught) {
      setError(caught instanceof ApiError ? `${caught.code}：${caught.detail}。再次操作将复用同一幂等键。` : "任务操作失败。再次操作将复用同一幂等键。");
    }
  }

  const textRuns = props.runs.filter((run) => TEXT_WORKFLOW_TYPES.has(run.type));
  const mediaRuns = props.runs.filter((run) => MEDIA_WORKFLOW_TYPES.has(run.type) || run.type === "MEDIA_COMPOSE");
  const referenceRuns = props.runs.filter((run) => run.type === REFERENCE_WORKFLOW_TYPE);

  return (
    <div ref={panel} role={props.showOverview ? "dialog" : undefined} aria-label={props.showOverview ? "任务" : undefined}
      aria-modal={props.showOverview || undefined} className="creator-task-drawer fixed inset-y-0 right-0 z-30 w-full max-w-md overflow-auto bg-white p-4 shadow-xl">
      <button ref={close} className="text-sm underline" type="button" onClick={props.onClose}>关闭任务</button>
      {props.showOverview && <>
        <h2 className="mt-3 text-xl font-semibold">任务</h2>
        <TaskOverview runs={props.runs}/>
        <button type="button" className="wb-ctl mt-3" aria-expanded={showActions} onClick={() => setShowActions(open => !open)}>
          {showActions ? "收起任务操作" : "任务详情与操作"}
        </button>
      </>}
      <div hidden={props.showOverview && !showActions}>
      <h2 className="mt-3 font-medium">Mock 文本任务</h2>
      <p className="mt-2 text-sm">每集生成一个场景或镜头的演示草稿，保留已有的第一个场景和镜头。生成场景前请先通过各集当前剧本的审核，生成镜头还需通过对应场景的审核。</p>
      <div className="mt-3 flex gap-2">
        <button className="rounded bg-red-700 px-3 py-2 text-white" type="button" onClick={() => void start("mock-scenes")}>Mock 生成场景</button>
        <button className="rounded bg-red-700 px-3 py-2 text-white" type="button" onClick={() => void start("mock-shots")}>Mock 生成镜头</button>
      </div>
      {pending ? <p className="mt-2 text-sm">{pending}</p> : null}
      {error ? <p className="mt-2 text-sm" role="alert">{error}</p> : null}
      <ul className="mt-4 space-y-3">
        {textRuns.length === 0 ? <li className="text-sm">没有文本任务</li> : null}
        {textRuns.map((run) => (
          <li key={run.id} className="rounded border p-3 text-sm">
            <p>{run.type === "MOCK_TEXT_SCENES" ? "Mock 场景" : "Mock 镜头"} · {taskStatusLabel(run.status)}</p>
            {run.jobs.map((job) => {
              const terminal = job.state === "SUCCEEDED" || job.state === "FAILED" || job.state === "CANCELED";
              return (
                <div key={job.id} className="mt-2">
                  <p>任务 {taskStatusLabel(job.state)}{job.errorCode ? ` · ${job.errorCode}` : ""}</p>
                  {job.errorMessage ? <p>{job.errorMessage}</p> : null}
                  <AttemptList attempts={job.attempts} />
                  <button className="mr-2 underline disabled:opacity-50" type="button" disabled={terminal} onClick={() => void act(`/generation-jobs/${job.id}/cancel`)}>取消{terminal ? "（已结束）" : ""}</button>
                  <button className="underline disabled:opacity-50" type="button" disabled={job.state !== "FAILED" && job.state !== "CANCELED"} onClick={() => void act(`/generation-jobs/${job.id}/retry`)}>重试{job.state === "FAILED" || job.state === "CANCELED" ? "" : "（尚未失败或取消）"}</button>
                </div>
              );
            })}
          </li>
        ))}
      </ul>
      <h2 className="mt-6 font-medium">Mock 媒体任务</h2>
      <p className="mt-2 text-sm">图片、视频、配音、字幕和音乐任务与文本任务分开。失败或已取消的媒体任务可以手工重试：会用原镜头版本和原输入新建一个任务，原任务及其记录保留不变，新任务另行记录费用。每个任务只能重试一次，同一条链最多重试 {MAX_MANUAL_MEDIA_RETRIES} 次。服务端会重新检查镜头审核、失效状态和开关，拒绝时以返回原因为准。已成功的任务需要另一份结果时，在镜头页再次生成。</p>
      <ul className="mt-4 space-y-3">
        {mediaRuns.length === 0 ? <li className="text-sm">没有媒体任务</li> : null}
        {mediaRuns.map((run) => (
          <li key={run.id} className="min-w-0 rounded border p-3 text-sm [overflow-wrap:anywhere]">
            <p>{mediaTaskLabel(run.type)} · {taskStatusLabel(run.status)}</p>
            {run.jobs.map((job) => {
              const terminal = job.state === "SUCCEEDED" || job.state === "FAILED" || job.state === "CANCELED";
              const retry = mediaRetryDecision({ kind: job.kind, state: job.state, errorCode: job.errorCode });
              return (
                <div key={job.id} className="mt-2">
                  <p>镜头版本 {job.sourceShotRevisionId ?? "未记录"}</p>
                  <p>任务 {taskStatusLabel(job.state)}{job.errorCode ? ` · ${job.errorCode}` : ""}</p>
                  {job.errorMessage ? <p>{job.errorMessage}</p> : null}
                  <AttemptList attempts={job.attempts} />
                  <button className="mr-2 underline disabled:opacity-50" type="button" disabled={terminal} onClick={() => void act(`/generation-jobs/${job.id}/cancel`)}>取消{terminal ? "（已结束）" : ""}</button>
                  <button className="underline disabled:opacity-50" type="button" disabled={!retry.allowed} onClick={() => void act(`/generation-jobs/${job.id}/retry`)}>{retry.allowed ? "重试（新建任务，保留原任务）" : `重试不可用（${MEDIA_RETRY_REASONS[retry.reason]}）`}</button>
                </div>
              );
            })}
          </li>
        ))}
      </ul>
      <h2 className="mt-6 font-medium">角色参考图任务</h2>
      <p className="mt-2 text-sm">在角色页「角色参考图」发起。返回 202 只表示受理；成功后角色页会重新读取参考图列表。这里不提供重试：需要新的参考图时，在角色页再次生成。</p>
      <ul className="mt-4 space-y-3">
        {referenceRuns.length === 0 ? <li className="text-sm">没有参考图任务</li> : null}
        {referenceRuns.map((run) => (
          <li key={run.id} className="min-w-0 rounded border p-3 text-sm [overflow-wrap:anywhere]">
            <p>角色参考图 · {taskStatusLabel(run.status)}</p>
            {run.jobs.map((job) => {
              const terminal = job.state === "SUCCEEDED" || job.state === "FAILED" || job.state === "CANCELED";
              return (
                <div key={job.id} className="mt-2">
                  <p>任务 {taskStatusLabel(job.state)}{job.errorCode ? ` · ${job.errorCode}` : ""}</p>
                  {job.errorMessage ? <p>{job.errorMessage}</p> : null}
                  <AttemptList attempts={job.attempts} />
                  <button className="mr-2 underline disabled:opacity-50" type="button" disabled={terminal} onClick={() => void act(`/generation-jobs/${job.id}/cancel`)}>取消{terminal ? "（已结束）" : ""}</button>
                </div>
              );
            })}
          </li>
        ))}
      </ul>
      </div>
    </div>
  );
}
