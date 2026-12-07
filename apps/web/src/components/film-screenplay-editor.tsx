"use client";

import { useState } from "react";
import { type FilmScreenplayContent, type FilmScreenplayScene } from "../lib/film-screenplay-edit";
import styles from "./film-production.module.css";

export function FilmScreenplayEditor({ value, names, busy, onChange }: {
  value: FilmScreenplayContent; names: Record<string, string>; busy: boolean;
  onChange: (value: FilmScreenplayContent) => void;
}) {
  const [selected, setSelected] = useState(value.scenes[0]!.sceneId);
  const index = Math.max(0, value.scenes.findIndex(scene => scene.sceneId === selected));
  const scene = value.scenes[index]!;
  function update(change: Partial<Pick<FilmScreenplayScene, "action" | "dialogue" | "sound" | "estimatedDurationMs">>) {
    onChange({ ...value, scenes: value.scenes.map((item, i) => i === index ? { ...item, ...change } : item) });
  }
  return <div className={styles.form}>
    <label className={styles.field}>编辑场次<select aria-label="编辑场次" value={scene.sceneId} disabled={busy} onChange={event => setSelected(event.target.value)}>{value.scenes.map((item, i) => <option key={item.sceneId} value={item.sceneId}>{i + 1}. {item.heading}</option>)}</select></label>
    <p className={`${styles.muted} ${styles.small}`} style={{ marginBottom: 0 }}>保存时同步更新场次与正文；场号、角色和场尾结果保持锁定。</p>
    <label className={styles.field}>可拍动作<textarea rows={5} aria-label={`第 ${index + 1} 场可拍动作`} maxLength={12000} value={scene.action} disabled={busy} onChange={event => update({ action: event.target.value })} /></label>
    {scene.dialogue.map((line, lineIndex) => <label className={styles.field} key={line.lineId}>{names[line.characterId] ?? line.characterId} · 对白 {lineIndex + 1}<textarea rows={2} style={{ minHeight: 88 }} aria-label={`第 ${index + 1} 场对白 ${lineIndex + 1}`} maxLength={2000} value={line.text} disabled={busy} onChange={event => update({ dialogue: scene.dialogue.map((item, i) => i === lineIndex ? { ...item, text: event.target.value } : item) })} /></label>)}
    <label className={styles.field}>声音说明<textarea rows={2} style={{ minHeight: 88 }} maxLength={2000} value={scene.sound} disabled={busy} onChange={event => update({ sound: event.target.value })} /></label>
    <label className={styles.field}>本场预估时长（秒）<input type="number" min={1} max={600} step="0.001" value={scene.estimatedDurationMs / 1000} disabled={busy} onChange={event => update({ estimatedDurationMs: Math.round(Number(event.target.value) * 1000) })} /></label>
    <p className={`${styles.muted} ${styles.small}`} style={{ marginBottom: 0 }}>锁定场尾：{scene.ending}</p>
  </div>;
}
