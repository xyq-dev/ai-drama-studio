"use client";

import { useState } from "react";
import type { FilmArtifact, FilmProductionRun, FilmShot } from "@ai-drama/contracts";
import type { FilmPendingRequest, FilmProductionClient } from "../lib/film-production-client";
import { lineTakes, type WorkbenchSources } from "../lib/film-auto-workbench";
import { RecordingSourceProgress } from "./board-recording";
import { BoardIcon } from "./board-navigation";
import styles from "./film-auto-workbench.module.css";

export function Speaker({ character }: { character?: WorkbenchSources["characters"][number] }) {
  const [broken, setBroken] = useState(false);
  return <span className={styles.avatar} aria-hidden="true">{character?.image && !broken
    ? <img src={character.image} alt="" onError={() => setBroken(true)} /> : character?.name.slice(0, 1) ?? "声"}</span>;
}

type VoiceProps = {
  run: FilmProductionRun; shot: FilmShot; line?: FilmShot["dialogue"][number]; sources: WorkbenchSources;
  busy: boolean; canGenerate: boolean; client: FilmProductionClient; submit: (request: FilmPendingRequest) => Promise<boolean>;
  playing: string | null; progress: number; listen: (url: string) => void; edit: () => void; editable: boolean;
  accept: (artifact: FilmArtifact) => void;
};

export function VoicePanel(props: VoiceProps) {
  const { run, shot, line, sources, busy, canGenerate, client, submit } = props;
  const character = sources.characters.find(c => c.id === line?.characterId);
  const takes = line ? lineTakes(sources, shot, line) : [];
  const current = takes.find(t => t.artifact.current);
  const [chosen, setChosen] = useState("");
  const selected = takes.find(t => t.artifact.id === chosen) ?? takes.find(t => sources.candidates.includes(t.artifact)) ?? current;
  const reference = current?.artifact.content;
  const [voiceId, setVoiceId] = useState(typeof reference?.voiceId === "string" ? reference.voiceId : "");
  const [speed, setSpeed] = useState(typeof reference?.speed === "number" ? reference.speed : 1);
  const suggestion = sources.speech.find(t => t.artifact.current && t.artifact.content.characterId === line?.characterId
    && t.artifact.source === "generated" && sources.voices.some(v => v.voiceId === t.artifact.content.voiceId));
  const [notice, setNotice] = useState("");
  const suggest = () => {
    const content = suggestion?.artifact.content;
    if (!content) return;
    setVoiceId(String(content.voiceId));
    setSpeed(typeof content.speed === "number" ? content.speed : 1);
    setNotice("已选用该角色的生成音色和语速，点击重新配音后生效。");
  };
  const regenerate = () => {
    if (!line || !current || !window.confirm("重新生成这句配音并更新受影响的成片，费用计入本次预算。继续？")) return;
    void submit(client.reworkRequest(run, { stage: "cinedance", targetKind: "speech", instruction: "按选定音色和语速重新配音，保留台词原文。",
      scope: { episodeNos: [], sceneIds: [], shotIds: [shot.shotId] }, lineId: line.lineId, ...(voiceId ? { voiceId } : {}), speed }));
  };
  const label = (n: number) => n < 26 ? String.fromCharCode(65 + n) + " 版" : "版本 " + (n + 1);
  return <section className={styles.dubbing} aria-label="本句配音">
    <div className={styles.row}>
      <h2 className={styles.desktop}><BoardIcon name="mic" />本句配音</h2>
      {line && <div className={styles.mobile}><Speaker key={line.characterId} character={character} /><strong>{character?.name ?? line.characterId}</strong><small>{character?.style}</small></div>}
      {suggestion && <button type="button" className={styles.accent} onClick={suggest}><BoardIcon name="spark" size={17} />AI 推荐</button>}
    </div>
    {!line ? <p>本镜没有台词。选择带对白的镜头试听配音。</p> : <>
      <div className={styles.voiceOptions}>
        <div className={styles.desktop}><Speaker key={line.characterId} character={character} /><strong>{character?.name ?? line.characterId}</strong></div>
        <select aria-label="音色" value={voiceId} disabled={!sources.voices.length} onChange={e => { setVoiceId(e.target.value); setNotice(""); }}>
          {!sources.voices.some(v => v.voiceId === voiceId) && <option value={voiceId}>{String(reference?.voiceName ?? "原音色")}</option>}
          {sources.voices.map(v => <option value={v.voiceId} key={v.voiceId}>{v.name}</option>)}
        </select>
        <label>语速<select value={speed} onChange={e => { setSpeed(Number(e.target.value)); setNotice(""); }}>
          {[...new Set([0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, speed])].sort((a,b) => a-b).map(v =>
            <option key={v} value={v}>{v.toFixed(1)}×</option>)}
        </select></label>
      </div>
      <button className={styles.voiceText} type="button" disabled={!props.editable} onClick={props.edit} aria-label={`编辑台词 ${line.text}`}>
        <span>{line.text}</span><BoardIcon name="edit" size={16} />
      </button>
      {notice && <p role="status">{notice}</p>}
      {!takes.length ? <p>{run.input.policy.audioPolicy === "preserve-original" ? "本集保留原声。" : "这句台词还没有可试听的配音。"}</p> : <>
        <div className={styles.takes}>
          {takes.map((take, i) => {
            const active = selected === take;
            const playing = props.playing === take.url;
            const version = label(i);
            return <div key={take.artifact.id} className={styles.take} data-selected={active}>
              <button aria-label={`${playing ? "暂停" : "试听"}${version}`} type="button" onClick={() => { setChosen(take.artifact.id); props.listen(take.url); }}>
                <BoardIcon name={playing ? "pause" : "play"} size={17} /></button>
              <button type="button" aria-pressed={active} onClick={() => setChosen(take.artifact.id)}>
                {version}<RecordingSourceProgress src={take.url} progress={playing ? props.progress : 0} preview={i < 2 || playing} />
                {take.durationMs && <small>{(take.durationMs / 1000).toFixed(2)} 秒</small>}
                <span aria-label={take.artifact.current ? "已采用" : "待采用"}>{active && <BoardIcon name="check" size={14} />}</span>
              </button>
            </div>;
          })}
        </div>
        <div className={styles.actions}>
          {selected && <button className={styles.outline} type="button" disabled={busy || selected.artifact.current} onClick={() => props.accept(selected.artifact)}>
            <BoardIcon name="check" size={18} />{selected.artifact.current ? "已采用 " : "采用 "}{label(takes.indexOf(selected))}
          </button>}
          <button className={styles.primary} type="button" disabled={busy || !current || !canGenerate} onClick={regenerate}><BoardIcon name="mic" size={18} />重新配音</button>
        </div>
      </>}
    </>}
  </section>;
}
