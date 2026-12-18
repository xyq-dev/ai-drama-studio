"use client";

import { useState } from "react";
import { filmMediaObjectSchema, filmShotPlanSchema, type FilmArtifact, type FilmProductionRun } from "@ai-drama/contracts";
import { artifactUrl, padded, type WorkbenchSources } from "../lib/film-auto-workbench";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import styles from "./film-auto-workbench.module.css";

const names: Record<string, string> = {
  screenplay: "剧本", shot_plan: "分镜", frame: "分镜图", video_prompt: "视频提示词", speech: "配音", generated_video: "镜头视频", delivery: "成片",
};

export function reviewedArtifacts(run: FilmProductionRun, sources: WorkbenchSources, episodeNo: number) {
  return run.artifacts.filter(a => a.runId === run.id && Object.hasOwn(names, a.kind)
    && (a.scope.episodeNos.includes(episodeNo) || a.content.episodeNo === episodeNo)
    && (sources.byId.has(a.id) || sources.candidates.includes(a) || !!a.adoption
      || (!a.current && !a.stale && a.validation.status === "failed" && a.generation === run.generation)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function ReviewPreview({ run, artifact }: { run: FilmProductionRun; artifact: FilmArtifact }) {
  const { content, kind } = artifact;
  if (kind === "shot_plan") {
    const plan = filmShotPlanSchema.safeParse(content);
    return plan.success && <ol>{plan.data.shots.map(s => <li key={s.shotId}>
      <strong>{s.title} · {s.durationMs / 1000} 秒</strong><p>{s.camera} · {s.action}</p><p>{s.imagePrompt}</p>
    </li>)}</ol>;
  }
  if (kind === "screenplay" || kind === "video_prompt") return <p>{String(content.body ?? content.text ?? "")}</p>;
  const object = filmMediaObjectSchema.safeParse(content.object);
  if (!object.success) return <p>媒体信息不完整。</p>;
  const url = artifactUrl(run, artifact.id);
  if (kind === "speech" && object.data.mimeType === "audio/wav")
    return <><p>{String(content.text ?? "")}</p><audio aria-label="试听配音版本" controls src={url} /></>;
  if (kind === "frame" && object.data.mimeType.startsWith("image/")) return <img src={url} alt="分镜图版本" />;
  if (object.data.mimeType.startsWith("video/")) return <video aria-label="预览视频版本" controls playsInline src={url} />;
  return null;
}

export function ReviewDialog({ run, sources, artifacts, busy, accept, close }: {
  run: FilmProductionRun; sources: WorkbenchSources; artifacts: FilmArtifact[]; busy: boolean;
  accept: (artifact: FilmArtifact) => void; close: () => void;
}) {
  const [id, setId] = useState(() => artifacts.find(a => sources.candidates.includes(a))?.id);
  const selected = artifacts.find(a => a.id === id) ?? artifacts[0];
  const status = (a: FilmArtifact) => sources.candidates.includes(a) ? "待采用" : sources.byId.has(a.id) ? "当前" : a.validation.status === "failed" ? "未通过" : "历史";
  return <WorkbenchDialog title="版本记录" close={close}>
    {selected ? <div className={styles.review}>
      <select aria-label="选择版本" value={selected.id} onChange={e => setId(e.target.value)}>
        {artifacts.map(a => <option key={a.id} value={a.id}>{names[a.kind]} {a.scope.shotIds.join("、")} · {status(a)} · V{padded(a.revisionNo)}</option>)}
      </select>
      <ReviewPreview key={selected.id} run={run} artifact={selected} />
      {selected.validation.checks.filter(check => !check.passed).map(c => <p role="alert" key={c.code}>{c.message}</p>)}
      {sources.candidates.includes(selected) && <button type="button" disabled={busy} className={styles.primary} onClick={() => accept(selected)}>采用此版本</button>}
    </div> : <p>本集还没有可查看的版本。</p>}
  </WorkbenchDialog>;
}
