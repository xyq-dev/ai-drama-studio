"use client";

import { useEffect, useMemo, useState } from "react";
import type { FrameAsset, FrameBoard, FrameShot } from "@ai-drama/contracts";
import { WORKBENCH_DRAFTS_CLEARED_EVENT } from "../lib/script-workbench-drafts";
import { castingClient, type CastingView } from "../lib/casting-client";
import { storyboardClient } from "../lib/storyboard-client";
import { CreatorShell } from "./creator-shell";
import { CastingLibrary } from "./casting-library";
import { StoryboardHeader, type StoryboardMode } from "./storyboard-header";
import { assetView, chosen, showError, titleOf, type Controls, type Command } from "./storyboard-common";
import { StoryboardDialog } from "./storyboard-dialog";
import { StoryboardAssets } from "./storyboard-assets";
import { StoryboardShots } from "./storyboard-shots";
import css from "./storyboard-studio.module.css";

type Props = { projectId: string; writingId: string; episode: number; initialShot?: number; initialCharacter?: string };

export function StoryboardStudio(props: Props) {
  return <Studio key={JSON.stringify(props)} {...props} projectId={props.projectId.toLowerCase()} writingId={props.writingId.toLowerCase()} />;
}

function Studio({ projectId, writingId, episode, initialShot, initialCharacter }: Props) {
  const api = useMemo(() => storyboardClient(projectId, writingId, episode), [projectId, writingId, episode]);
  const [data, setData] = useState<{ board: FrameBoard; cast: CastingView }>();
  const [mode, setMode] = useState<StoryboardMode>(initialCharacter ? "cast" : "shots");
  const [command, setCommand] = useState<Command>();
  const [selected, setSelected] = useState(initialShot);
  const [assetId, setAssetId] = useState(initialCharacter);
  const [preferred, setPreferred] = useState<string>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [version, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const reload = () => refresh(v => v + 1);
  useEffect(() => {
    if (signedOut) return;
    const controller = new AbortController();
    setLoading(true);
    const clear = () => { controller.abort(); setSignedOut(true); setData(undefined); setCommand(undefined); };
    window.addEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, clear);
    void Promise.all([api.read(controller.signal), castingClient.read(projectId)]).then(([board, cast]) => {
      if (controller.signal.aborted) return;
      setData({ board, cast });
      setError("");
    }).catch(e => {
      if (!controller.signal.aborted) { setData(undefined); setError(showError(e)); }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); window.removeEventListener(WORKBENCH_DRAFTS_CLEARED_EVENT, clear); };
  }, [api, projectId, version, signedOut]);

  const board = data?.board;
  const shot = board?.shots.find(s => Number(s.number) === selected) ?? board?.shots[0];
  const character = board?.assets.find(a => a.kind === "character" && a.id === assetId);
  const sceneShots = board?.shots.filter(s => s.sceneNo === shot?.sceneNo) ?? [];
  const missing = sceneShots.filter(s => !s.images.length && !s.adoptedId && !board?.pending.includes(s.id));
  const base = "/projects/" + projectId + "/storyboard?writing=" + writingId + "&episode=";
  const back = () => { setMode(mode === "cast" ? "assets" : "shots"); setMessage(""); };
  function showAsset(asset?: FrameAsset) { setMode("assets"); setAssetId(asset?.id); }
  function showCasting(asset?: FrameAsset) {
    if (!asset) { setMessage("本集没有可指定演员的角色。"); return; }
    setAssetId(asset.id); setMode("cast");
  }
  function select(target: FrameShot) {
    setSelected(Number(target.number)); setMessage("");
  }
  function open(next: Command) {
    if (loading) return;
    if (board?.blocker && next.kind !== "expand") { setMessage(board.blocker); return; }
    setMessage(""); setCommand(next);
  }
  useEffect(() => {
    if (shot && typeof window !== "undefined" && location.pathname === "/projects/" + projectId + "/storyboard") {
      const url = base + episode + "&shot=" + shot.number + (mode === "cast" && character ? "&character=" + character.id : "");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [base, episode, projectId, shot, character, mode]);
  const episodeSelect = board && <select aria-label="选择分集" value={episode}
    onChange={e => window.location.assign(base + e.target.value)}>
    {board.episodeNumbers.map(n => <option value={n} key={n}>第 {n} 集</option>)}
  </select>;

  function finish(result: FrameBoard, note: string, targetId?: string) {
    if (!data || !command) return;
    setData({ board: result, cast: data.cast });
    setCommand(undefined);
    setMessage(note);
    if (targetId) {
      const target = [...result.shots, ...result.assets].find(item => item.id === targetId);
      setPreferred(target?.images.at(-1)?.id);
      if (target && "number" in target) setMode("shots");
    } else if (command.kind === "adopt") setPreferred(command.image.id);
  }
  const controls: Controls | null = data && shot ? {
    board: data.board, shot, open, assetInfo: item => assetView(item, data.cast, writingId),
    showAsset, showCasting, select, episodeSelect,
  } : null;
  const header = <StoryboardHeader projectId={projectId} writingId={writingId} title={board?.projectTitle || "分镜图"}
    mode={mode} onShots={() => setMode("shots")} onCast={() => showCasting(character ?? board?.assets.find(a => a.kind === "character"))}
    onAssets={() => showAsset(board?.assets.find(a => shot?.assetIds.includes(a.id)))} onBack={back}
    onBatch={board?.blocker || loading ? undefined : () => open({ kind: "missing", targets: missing })}
    missing={missing.length} mobileActions={mode === "assets" && episodeSelect} />;
  if (signedOut) return <p className="ui-notice">会话已结束，请重新登录。</p>;
  return <CreatorShell navigationMode="top" workbenchHeader={header}>
    {loading && <p className="ui-notice" role="status">正在核对分镜和授权…</p>}
    {error && <div className="ui-notice" role="alert">{error} <button className={css.text} onClick={reload}>重新读取</button></div>}
    {message && <div className={css.notice} role="status">{message}<button className={css.text} onClick={() => setMessage("")}>关闭</button></div>}
    {board && !shot && <p className="ui-notice">这份编剧稿暂无分镜。请回到剧本检查分场。</p>}
    {board && shot && controls && <>
      {board.blocker && <p className="ui-notice" role="alert">{board.blocker}</p>}
      {(board.issues.length > 0 || board.pending.length > 0) && <div className={css.notice} role="alert">
        <div>{board.pending.length > 0 && <p>以下内容生成中或结果待核实，请勿重复提交：
          {[...board.assets, ...board.shots].filter(t => board.pending.includes(t.id)).map(titleOf).join("、")}</p>}
          {board.issues.map((issue, i) => {
            const target = [...board.assets, ...board.shots].find(item => item.id === issue.targetId);
            return <p key={i}>{target && titleOf(target)} · {issue.message}</p>;
          })}
        </div><button className={css.text} onClick={reload}>重新读取</button>
      </div>}
      {mode === "shots" && <StoryboardShots key={shot.id + ":" + (preferred ?? "")} controls={controls} preferred={preferred}
        sceneShots={sceneShots} missing={missing.length} onAssets={() => showAsset()} />}
      {mode === "assets" && <StoryboardAssets controls={controls} selected={assetId} preferred={preferred} />}
      {mode === "cast" && (character ? <CastingLibrary projectId={projectId} projectTitle={board.projectTitle} runId={writingId}
        episodeNo={episode} character={{ id: character.id, name: character.name }}
        shots={board.shots.filter(s => character.shotIds.includes(s.id)).map(s => ({
          id: s.id, number: Number(s.number), description: s.description, thumb: chosen(s)?.url,
        }))} onClose={back} onChanged={reload} /> : <p className="ui-notice" role="alert">本集未找到此角色，请返回本集素材重新选择。</p>)}
      {command && <StoryboardDialog api={api} controls={controls} command={command} close={() => setCommand(undefined)}
        finish={finish} recheck={reason => { setMessage(reason); setCommand(undefined); reload(); }} />}
    </>}
  </CreatorShell>;
}
