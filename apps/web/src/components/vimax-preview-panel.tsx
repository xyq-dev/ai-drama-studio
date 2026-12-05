"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  VIMAX_PLATFORM_PREVIEW_MAX_BYTES,
  VIMAX_PLATFORM_PREVIEW_REQUEST_SCHEMA,
  type VimaxCandidateCreate,
  type VimaxPlatformPreviewResponse,
  type VimaxPlatformPreviewRequest,
  type VimaxPlatformSourceSnapshot,
} from "@ai-drama/contracts";
import { parseVimaxPreviewImport, VimaxPreviewClient, VimaxPreviewError } from "../lib/vimax-preview-client";
import styles from "./vimax-preview-panel.module.css";
import { VimaxStoryboardReview } from "./vimax-storyboard-review";
import { VimaxCandidatePanel } from "./vimax-candidate-panel";
import { useCreatorSkillLaunch } from "./creator-skill-assistant";
import { VimaxPlanningSetup } from "./vimax-planning-setup";
import type { VimaxPlanningClient } from "../lib/vimax-planning-client";
import type { VimaxCandidateClient } from "../lib/vimax-candidate-client";

const defaultClient = new VimaxPreviewClient();
const errorText = (error: unknown) => error instanceof VimaxPreviewError ? error.message : "暂时无法读取或校验方案，请稍后重试。";


export interface VimaxPreviewPanelProps {
  projectId: string;
  episodeId: string;
  scriptReady: boolean;
  refreshEpoch?: number;
  directorHandoff?: { revisionId: string | null };
  client?: Pick<VimaxPreviewClient, "source" | "preview">;
  candidateClient?: Pick<VimaxCandidateClient, "targets" | "list" | "get" | "create" | "saveScene" | "placeShots">;
  planningClient?: Pick<VimaxPlanningClient, "options" | "list" | "get" | "start" | "cancel">;
  onOpenScene?: (sceneId: string) => void;
  onChanged?: () => void | Promise<void>;
}

/** A keyed session prevents even a single render of one episode's imported prose inside another episode. */
export function VimaxPreviewPanel(props: VimaxPreviewPanelProps) {
  return <PreviewSession key={`${props.projectId}:${props.episodeId}`} {...props} />;
}

function PreviewSession(props: VimaxPreviewPanelProps) {
  const client = props.client ?? defaultClient;
  const epoch = props.refreshEpoch ?? 0;
  const launch = useCreatorSkillLaunch("short-drama-storyboard", props.projectId, props.episodeId);
  const heading = useRef<HTMLButtonElement>(null);
  const current = useRef({ epoch, scriptReady: props.scriptReady, generation: 0 });
  // A true→false→true approval transition must not revive an earlier preview, even at the same refresh epoch.
  if (current.current.epoch !== epoch || current.current.scriptReady !== props.scriptReady) {
    current.current = { epoch, scriptReady: props.scriptReady, generation: current.current.generation + 1 };
  }
  const generation = current.current.generation;
  const [opened, setOpened] = useState(false);
  const [source, setSource] = useState<{ value: VimaxPlatformSourceSnapshot; generation: number } | null>(null);
  const [result, setResult] = useState<{ value: VimaxPlatformPreviewResponse; request: VimaxPlatformPreviewRequest; generation: number } | null>(null);
  const [text, setText] = useState("");
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const sourceRequest = useRef(0);
  const previewRequest = useRef(0);
  const fileRequest = useRef(0);
  const sourceAbort = useRef<AbortController | null>(null);
  const previewAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sourceRequest.current += 1; previewRequest.current += 1; fileRequest.current += 1;
      sourceAbort.current?.abort(); previewAbort.current?.abort();
    };
  }, []);

  const invalidatePreview = useCallback(() => {
    previewRequest.current += 1;
    previewAbort.current?.abort();
    setPreviewBusy(false);
  }, []);

  const loadSource = useCallback(async () => {
    if (!current.current.scriptReady) return;
    const request = ++sourceRequest.current;
    const requestGeneration = current.current.generation;
    sourceAbort.current?.abort();
    const controller = new AbortController();
    sourceAbort.current = controller;
    invalidatePreview();
    setSourceBusy(true); setSourceError(null);
    // A retained result is historical until the person explicitly rechecks it against the new source.
    setResult((previous) => previous ? { ...previous, generation: -1 } : null);
    try {
      const value = await client.source(props.projectId, props.episodeId, controller.signal);
      if (mounted.current && request === sourceRequest.current && requestGeneration === current.current.generation && current.current.scriptReady) {
        if (props.directorHandoff?.revisionId && props.directorHandoff.revisionId !== value.scriptRevisionId) {
          setSource(null);
          setSourceError("本集定稿版本已变化，请回到剧本选择最新定稿。");
        } else {
          setSource({ value, generation: requestGeneration });
        }
      }
    } catch (caught) {
      if (mounted.current && request === sourceRequest.current && requestGeneration === current.current.generation && !controller.signal.aborted) setSourceError(errorText(caught));
    } finally {
      if (mounted.current && request === sourceRequest.current) setSourceBusy(false);
    }
  }, [client, props.projectId, props.episodeId, props.directorHandoff?.revisionId, invalidatePreview]);

  useEffect(() => {
    sourceRequest.current += 1;
    sourceAbort.current?.abort();
    invalidatePreview();
    setSourceBusy(false);
  }, [epoch, props.scriptReady, invalidatePreview]);

  useEffect(() => {
    if (!launch && !props.directorHandoff) return;
    setOpened(true);
    heading.current?.focus();
  }, [launch, props.directorHandoff]);
  const assistantActive = Boolean(launch || props.directorHandoff);
  useEffect(() => {
    if (assistantActive && props.scriptReady) void loadSource();
  }, [assistantActive, generation, props.scriptReady, loadSource]);

  const open = () => {
    if (!opened) {
      setOpened(true);
      void loadSource();
    } else {
      sourceRequest.current += 1; fileRequest.current += 1;
      sourceAbort.current?.abort(); invalidatePreview();
      setSourceBusy(false); setFileBusy(false); setOpened(false);
    }
  };
  const changeText = (value: string) => {
    fileRequest.current += 1;
    invalidatePreview();
    setFileBusy(false); setText(value); setResult(null); setError(null);
  };
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const request = ++fileRequest.current;
    invalidatePreview(); setResult(null); setError(null); setFileBusy(true);
    if (file.size > VIMAX_PLATFORM_PREVIEW_MAX_BYTES) {
      setText(""); setError("分镜方案不能超过 300 KB。"); setFileBusy(false); return;
    }
    try {
      const value = await file.text();
      if (!mounted.current || request !== fileRequest.current) return;
      parseVimaxPreviewImport(value);
      setText(value);
    } catch (caught) {
      if (mounted.current && request === fileRequest.current) { setText(""); setError(errorText(caught)); }
    } finally {
      if (mounted.current && request === fileRequest.current) setFileBusy(false);
    }
  };
  const preview = async () => {
    if (previewBusy || fileBusy || sourceBusy || !source || source.generation !== generation || !props.scriptReady || sourceError) return;
    let request;
    try { request = parseVimaxPreviewImport(text); } catch (caught) { setResult(null); setError(errorText(caught)); return; }
    const sequence = ++previewRequest.current;
    const requestGeneration = generation;
    const controller = new AbortController();
    previewAbort.current?.abort(); previewAbort.current = controller;
    setPreviewBusy(true); setError(null); setResult(null);
    try {
      const value = await client.preview(props.projectId, props.episodeId, request, controller.signal);
      if (mounted.current && sequence === previewRequest.current && requestGeneration === current.current.generation && current.current.scriptReady) {
        setSource({ value: value.source, generation: requestGeneration });
        setResult({ value, request, generation: requestGeneration });
      }
    } catch (caught) {
      if (mounted.current && sequence === previewRequest.current && requestGeneration === current.current.generation && !controller.signal.aborted) {
        setError(errorText(caught));
        if (caught instanceof VimaxPreviewError && caught.status === 409) {
          setSource((previous) => previous ? { ...previous, generation: -1 } : null);
        }
      }
    } finally {
      if (mounted.current && sequence === previewRequest.current) setPreviewBusy(false);
    }
  };
  const acceptPlanningCandidate = async (candidate: VimaxCandidateCreate) => {
    if (!source || source.generation !== generation || !props.scriptReady || sourceBusy || sourceError) {
      setError("来源已变化，请重新读取后再核对模型候选。"); return;
    }
    const sequence = ++previewRequest.current, requestGeneration = generation;
    const controller = new AbortController(); previewAbort.current?.abort(); previewAbort.current = controller;
    const request = candidate.request;
    setText(JSON.stringify(request, null, 2)); setPreviewBusy(true); setError(null); setResult(null);
    try {
      // An answered model request is only a historical candidate. Reuse the read-only server validator before E2-B.
      const value = await client.preview(props.projectId, props.episodeId, request, controller.signal);
      if (mounted.current && sequence === previewRequest.current && requestGeneration === current.current.generation && current.current.scriptReady) {
        setSource({ value: value.source, generation: requestGeneration });
        setResult({ value, request, generation: requestGeneration });
      }
    } catch (caught) {
      if (mounted.current && sequence === previewRequest.current && requestGeneration === current.current.generation && !controller.signal.aborted) setError(errorText(caught));
    } finally { if (mounted.current && sequence === previewRequest.current) setPreviewBusy(false); }
  };
  const downloadTemplate = () => {
    if (!source || source.generation !== generation || !props.scriptReady) return;
    const value = source.value;
    const template = { schema: VIMAX_PLATFORM_PREVIEW_REQUEST_SCHEMA,
      source: { scriptRevisionId: value.scriptRevisionId, scriptContentHash: value.scriptContentHash, characters: value.characters },
      sceneSpans: [], selectedSceneKeys: [], sourceDialogue: [],
      requirements: { aspectRatio: "9:16", targetSceneSeconds: 13, style: "请填写风格要求" }, candidate: null, supplements: null,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = `vimax-scene-source-template-${String(value.episodeNo)}.json`;
    anchor.click(); URL.revokeObjectURL(url);
  };
  const sourceReady = source !== null && source.generation === generation && props.scriptReady && !sourceError && !sourceBusy;
  const stale = result !== null && (result.generation !== generation || !props.scriptReady || !sourceReady);

  const title = props.directorHandoff ? "从定稿制作分镜" : "单场景分镜预览";
  return <section className={styles.panel} aria-label={title}>
    <h3 className={styles.heading}><button type="button" ref={heading} className={styles.toggle} aria-expanded={opened} onClick={open}>
      <span>{title}</span><span aria-hidden="true">{opened ? "收起" : "展开"}</span>
    </button></h3>
    {opened ? <div className={styles.body}>
      {!props.scriptReady ? <p className={styles.notice} role="status">请先批准本集当前剧本，再读取来源和预览方案。</p> : null}
      <div className={styles.controls}>
        <button className={styles.button} type="button" disabled={!props.scriptReady || sourceBusy} onClick={() => { void loadSource(); }}>{sourceBusy ? "正在读取来源…" : "重新读取来源"}</button>
      </div>
      {sourceError ? <p className={styles.error} role="alert">{sourceError}</p> : null}
      {source ? <div className={styles.card}>
        <p>当前来源：第 {source.value.episodeNo} 集 · 剧本第 {source.value.scriptRevisionNo} 版</p>
        <p className={styles.muted}>角色：{source.value.characters.map((character) => `${character.key} ${character.name}`).join("、") || "未登记角色"}</p>
        <details className={styles.details}><summary>查看本次分镜使用的剧本</summary><pre className={styles.pre}>{source.value.scriptText}</pre></details>
        {!sourceReady ? <p className={styles.notice}>来源可能已变化，请重新读取后再校验；不会自动替换导入方案记录的来源。</p> : null}
      </div> : null}
      {sourceReady && source ? <VimaxPlanningSetup key={`${generation}:${source.value.scriptRevisionId}:${source.value.scriptContentHash}:${JSON.stringify(source.value.characters)}`}
        source={source.value} launch={launch} fromScriptHandoff={Boolean(props.directorHandoff)} targetsClient={props.candidateClient} planningClient={props.planningClient}
        onCandidate={(candidate) => { void acceptPlanningCandidate(candidate); }} /> : null}
      <details className={styles.details} open={!props.directorHandoff}>
        <summary>导入已有分镜方案</summary>
        <button className={styles.button} type="button" disabled={!sourceReady} onClick={downloadTemplate}>下载来源模板（待补全）</button>
        <p className={styles.muted}>使用平台格式的 JSON，最大 300 KB。</p>
        <label className={styles.label}>导入分镜方案 JSON
          <input className={styles.file} type="file" accept=".json,application/json" onChange={(event) => { void importFile(event); }} />
        </label>
        <label className={styles.label}>或粘贴分镜方案 JSON
          <textarea className={styles.json} value={text} onChange={(event) => changeText(event.currentTarget.value)} spellCheck={false} />
        </label>
        <div className={styles.controls}><button className={`${styles.button} ${styles.primary}`} type="button"
          disabled={!sourceReady || previewBusy || fileBusy || text.trim().length === 0} onClick={() => { void preview(); }}>
          {fileBusy ? "正在读取文件…" : previewBusy ? "正在校验…" : "校验并预览"}
        </button><span className={styles.muted}>本次校验调用模型 0 次 · 校验不保存</span></div>
      </details>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {stale ? <p className={styles.notice} role="status">来源可能已变化，以下是此前的预览。请重新读取来源并再次校验。</p> : null}
      {result ? <VimaxStoryboardReview report={result.value.report} source={result.value.source} stale={stale} /> : null}
      <VimaxCandidatePanel projectId={props.projectId} episodeId={props.episodeId} scriptReady={props.scriptReady}
        refreshEpoch={epoch} client={props.candidateClient} onOpenScene={props.onOpenScene} onChanged={props.onChanged}
        preview={result && !stale && result.value.report.status === "ready_for_review" ? { request: result.request, response: result.value } : null} />
    </div> : null}
  </section>;
}
