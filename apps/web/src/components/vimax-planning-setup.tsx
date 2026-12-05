"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type VimaxCandidateCreate, type VimaxCandidateTargets, type VimaxPlanningStart, type VimaxPlatformSourceSnapshot } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "../lib/studio-client";
import type { EpisodeRecord } from "../lib/project-base";
import { VimaxCandidateClient } from "../lib/vimax-candidate-client";
import type { VimaxPlanningClient } from "../lib/vimax-planning-client";
import { buildPlanningSourceDraft, planningSceneBoundaries, planningSceneDialogue } from "../lib/vimax-planning-source";
import type { CreatorSkillLaunch } from "./creator-skill-assistant";
import { VimaxPlanningPanel } from "./vimax-planning-panel";
import styles from "./vimax-preview-panel.module.css";
const defaultTargets = new VimaxCandidateClient();
const studio = new StudioClient();
export interface VimaxPlanningSetupProps {
  source: VimaxPlatformSourceSnapshot;
  launch?: CreatorSkillLaunch | null;
  fromScriptHandoff?: boolean;
  targetsClient?: Pick<VimaxCandidateClient, "targets">;
  planningClient?: Pick<VimaxPlanningClient, "options" | "list" | "get" | "start" | "cancel">;
  onCandidate: (candidate: VimaxCandidateCreate) => void;
}
export function VimaxPlanningSetup(props: VimaxPlanningSetupProps) {
  const [opened, setOpened] = useState(false), [busy, setBusy] = useState(false), [targets, setTargets] = useState<VimaxCandidateTargets | null>(null);
  const [error, setError] = useState<string | null>(null), [targetId, setTargetId] = useState("");
  const [mappings, setMappings] = useState<Record<string,string>>({}), [confirmed, setConfirmed] = useState(false);
  const [style, setStyle] = useState("写实竖屏短剧"), [seconds, setSeconds] = useState(13);
  const serial = useRef(0), mounted = useRef(true);
  const creating = useRef(false);
  const client = props.targetsClient ?? defaultTargets;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; serial.current++; }; }, []);
  const readTargets = useCallback(async () => {
    const value = await client.targets(props.source.projectId, props.source.episodeId);
    if (JSON.stringify(value.source) !== JSON.stringify(props.source)) throw new Error("剧本或角色已更新，请重新读取来源。");
    return value;
  }, [client, props.source]);
  const loadTargets = useCallback(async () => {
    const sequence = ++serial.current; setBusy(true); setError(null); setConfirmed(false); setTargets(null); setTargetId(""); setMappings({});
    try {
      const value = await readTargets();
      if (mounted.current && sequence === serial.current) setTargets(value);
    } catch (e) { if (mounted.current && sequence === serial.current) setError(e instanceof Error ? e.message : "无法读取可规划的目标场景，请稍后重试。"); }
    finally { if (mounted.current && sequence === serial.current) setBusy(false); }
  }, [readTargets]);
  const useDirector = Boolean(props.launch || props.fromScriptHandoff);
  useEffect(() => {
    if (!useDirector) return;
    setOpened(true);
    void loadTargets();
  }, [useDirector, loadTargets]);
  useEffect(() => { setConfirmed(false); }, [props.launch]);
  const target = targets?.targets.find(t => t.sceneId === targetId);
  const sourceScenes = useMemo(() => {
    try {
      return { items: planningSceneBoundaries(props.source.scriptText), error: null };
    } catch (cause) {
      return { items: [], error: cause instanceof Error ? cause.message : "无法读取剧本场次。" };
    }
  }, [props.source.scriptText]);
  const missingScenes = targets ? sourceScenes.items.map((scene, index) => ({ scene, ordinal: index + 1 }))
    .filter(({ ordinal }) => !targets.targets.some(item => item.ordinal === ordinal)) : [];
  const missing = missingScenes.find(({ scene }) => scene.key === targetId);

  async function createTarget() {
    if (!missing || creating.current) return;
    creating.current = true;
    const sequence = ++serial.current;
    const active = () => mounted.current && serial.current === sequence;
    setBusy(true); setError(null); setConfirmed(false);
    const { projectId, episodeId, scriptRevisionId } = props.source;
    const { ordinal, scene } = missing;
    try {
      // Read the version before checking occupied ordinals: two tabs racing to fill the same slot share the same precondition.
      const episodes = await studio.get<{ items: EpisodeRecord[] }>(`/projects/${projectId}/episodes`);
      if (!active()) return;
      const episode = episodes.items.find(item => item.id === episodeId);
      if (!episode || episode.currentScriptRevisionId !== scriptRevisionId || episode.approvedScriptRevisionId !== scriptRevisionId ||
        episode.currentScriptReviewStatus !== "APPROVED" || episode.currentScriptFreshnessStatus !== "CURRENT") {
        throw new Error("剧本版本已变化，请重新读取当前定稿。");
      }
      let latest = await readTargets();
      if (!active()) return;
      const occupied = latest.targets.some(item => item.ordinal === ordinal);
      if (!occupied) {
        await studio.write({
          path: `/projects/${projectId}/episodes/${episodeId}/scenes`,
          body: { sourceScriptRevisionId: scriptRevisionId, ordinal, heading: scene.heading, summary: "", timeOfDay: null },
          idempotencyKey: `storyboard-scene-${scriptRevisionId}-${ordinal}-${episode.rowVersion}`,
          ifMatch: episode.rowVersion,
        });
        if (!active()) return;
        latest = await readTargets();
        if (!active()) return;
      }
      setTargets(latest);
      const matching = latest.targets.filter(item => item.ordinal === ordinal);
      const saved = matching.length === 1 ? matching[0] : null;
      if (!saved || saved.heading !== scene.heading || saved.sourceScriptRevisionId !== scriptRevisionId) {
        throw new Error("场景列表已变化，请刷新并核对同序号的场景。");
      }
      setTargetId(saved.sceneId);
    } catch (cause) {
      if (active()) {
        setTargets(null); setTargetId("");
        setError(cause instanceof ApiError && cause.code === "REVISION_CONFLICT" ? "本集内容已更新，请刷新可规划场景后再选择。"
          : cause instanceof TypeError ? "暂未确认场景是否已建立，请刷新可规划场景。" : cause instanceof Error ? cause.message : "暂未确认场景，请刷新可规划场景。");
      }
    } finally {
      creating.current = false;
      if (active()) setBusy(false);
    }
  }
  const prepared = useMemo(() => {
    if (!target || !target.eligible) return { draft: null, dialogue: [], scene: null, problem: null };
    try {
      if (sourceScenes.error) return { draft: null, dialogue: [], scene: null, problem: null };
      const scene = sourceScenes.items[target.ordinal - 1];
      if (!scene || scene.heading !== target.heading) throw new Error("场景标题或序号与原文不一致，请重新读取并核对场景。");
      const dialogue = planningSceneDialogue(props.source.scriptText, scene);
      let draft: VimaxPlanningStart | null = null, problem: string | null = null;
      try {
        draft = buildPlanningSourceDraft(props.source, target, mappings, style, seconds);
        if (useDirector) draft = { ...draft, skill: "short-drama-storyboard", instruction: props.launch?.instruction };
      }
      catch (e) { problem = e instanceof Error ? e.message : "规划输入仍需补全。"; }
      return { draft, dialogue, scene, problem };
    } catch (e) { return { draft: null, dialogue: [], scene: null, problem: e instanceof Error ? e.message : "原文格式尚不支持。" }; }
  }, [props.source, sourceScenes, target, mappings, style, seconds, props.launch, useDirector]);
  return <section aria-label="从原文准备在线规划" className={styles.card}>
    <button type="button" className={styles.button} aria-expanded={opened} onClick={() => {
      setOpened(!opened); if (!opened) void loadTargets();
    }}>准备在线单场景规划</button>
    {opened && <div>
      {props.launch && <p className={styles.pre}>本次分镜要求：{props.launch.instruction}</p>}
      <p>选一个场景，核对剧本原文和说话人后即可规划分镜。</p>
      <button type="button" className={styles.button} disabled={busy} onClick={() => void loadTargets()}>刷新可规划场景</button>
      {busy && <p role="status">正在读取场景…</p>}{error && <p role="alert" className={styles.error}>{error}</p>}
      <label className={styles.label}>选择空场景及原文范围<select value={targetId} disabled={busy || !targets} onChange={e => { setTargetId(e.target.value); setMappings({}); setConfirmed(false); }}>
        <option value="">请选择一个场景</option>
        {targets?.targets.map(t => <option key={t.sceneId} value={t.sceneId} disabled={!t.eligible && t.activeShotCount === 0}>{t.ordinal}. {t.heading}{t.activeShotCount > 0 ? "（已有分镜）" : t.eligible ? "" : "（暂不可规划）"}</option>)}
        {missingScenes.map(({ scene, ordinal }) => <option key={scene.key} value={scene.key}>{ordinal}. {scene.heading}（待建立）</option>)}
      </select></label>
      {missing && <button type="button" className={styles.button} disabled={busy} onClick={() => void createTarget()}>从剧本建立场景</button>}
      {targets && sourceScenes.error && <p role="alert" className={styles.notice}>{sourceScenes.error}</p>}
      {target && target.activeShotCount > 0 && <a className={styles.button}
        href={`/projects/${props.source.projectId}?focus=scene&episode=${props.source.episodeNo}&scene=${target.sceneId}`}>查看已有分镜</a>}
      {targets && missingScenes.length === 0 && !sourceScenes.error && !targets.targets.some(t => t.eligible || t.activeShotCount > 0) &&
        <p role="status">当前场景来源已更新或拆解任务正在进行，请核对来源后刷新。</p>}
      {prepared.scene && <div><p>本场剧本原文</p>
        <pre className={styles.pre}>{props.source.scriptText.slice(prepared.scene.start, prepared.scene.end)}</pre>
        {prepared.dialogue.map(line => {
          const matches = props.source.characters.filter(c => c.name === line.speaker);
          const choice = mappings[line.id] ?? (matches.length === 1 ? matches[0]!.key : "");
          return <div className={styles.card} key={line.id}><pre className={styles.pre}>{line.id} · {line.speaker}：{line.line}</pre>
            <label className={styles.label}>对白 {line.id} 的角色身份<select value={choice} onChange={e => { setMappings(old => ({ ...old, [line.id]: e.target.value })); setConfirmed(false); }}>
              <option value="">请明确角色身份</option>{matches.map(c => <option key={c.key} value={c.key}>{c.key} · {c.name} · {c.characterId}</option>)}
            </select></label>
            {matches.length === 0 && <p role="alert">请在<a className="underline" href={`/projects/${props.source.projectId}/create?step=cast`}>定人物</a>中登记「{line.speaker}」，再重新读取来源。</p>}
          </div>;
        })}
      </div>}
      <label className={styles.label}>规划风格<input value={style} maxLength={300} onChange={e => { setStyle(e.target.value); setConfirmed(false); }} /></label>
      <label className={styles.label}>目标场景秒数<input type="number" min={2} max={80} value={seconds} onChange={e => { setSeconds(Number(e.target.value)); setConfirmed(false); }} /></label>
      {prepared.problem && <p role="alert" className={styles.notice}>{prepared.problem}</p>}
      <label className={styles.label}><input type="checkbox" checked={confirmed} disabled={!prepared.draft || busy} onChange={e => setConfirmed(e.target.checked)} />我已核对选中原文范围、每句对白与具体角色身份</label>
      <VimaxPlanningPanel initiallyOpen={useDirector} projectId={props.source.projectId} episodeId={props.source.episodeId} draftRequest={confirmed ? prepared.draft : null}
        onCandidate={props.onCandidate} client={props.planningClient} />
    </div>}
  </section>;
}
