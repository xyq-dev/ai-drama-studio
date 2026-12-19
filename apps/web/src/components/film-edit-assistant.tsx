"use client";

import { useEffect, useRef, useState } from "react";
import type { FilmEditShot } from "@ai-drama/contracts";
import { padded, type episodeCuts, type WorkbenchSources } from "../lib/film-auto-workbench";
import { editIntent, inScope, type EditScope } from "../lib/film-edit-intent";
import { musicLabel, sfxLabel, type EditLocks, type EditPatch, type EditTrack } from "../lib/film-edit-plan";
import { WorkbenchDialog } from "./film-auto-workbench-edit";
import { LocalDictation } from "./film-edit-assistant-voice";
import { EditIcon, type EditIconName } from "./film-edit-icon";
import styles from "./film-edit-assistant.module.css";

type Props = {
  cuts: ReturnType<typeof episodeCuts>; currentId: string; sources: WorkbenchSources;
  edits: FilmEditShot[]; locks: EditLocks; busy: boolean; disabled: boolean;
  onEdit: (ids: string[], patch: EditPatch, label: string) => void;
  onGenerate: (ids: string[], patch: EditPatch, label: string) => void;
  onHistory: () => void; hasMusic: boolean; hasSfx: boolean; onListen: (value: FilmEditShot["music"]) => void;
};
type Choice = { value: string; name: string; patch: EditPatch };
type Setting = {
  track: EditTrack; icon: EditIconName; title: string;
  enabled: (shot: FilmEditShot) => boolean; value: (shot: FilmEditShot) => string;
  toggle: (on: boolean) => EditPatch; choices: Choice[];
};
const scopes = ["本集", "本场", "当前镜头"] as const;
const presets = ["调低音乐，让对白更清晰", "压低雨声，让对白更清晰", "添加脚步声", "开启对白避让",
  "音乐调到 60%", "柔和叠化", "镜头缓推", "白字描边", "黄色字幕"];
const music = ["auto", "night", "day", "import"] as const;
const effects = ["auto", "rain", "traffic", "wind", "water", "room", "steps", "brake", "knock", "import"] as const;

function settings(hasMusic: boolean, hasSfx: boolean): Setting[] {
  return [
    { track: "voice", icon: "Mic", title: "智能配音", enabled: s => !!s.voiceGain,
      value: s => String(s.voiceGain || 100), toggle: on => s => ({ voiceGain: on ? s.voiceGain || 100 : 0 }),
      choices: [100, 115, 75].map((gain, i) => ({ value: String(gain),
        name: ["沿用角色音色", "突出对白", "轻声对白"][i]!, patch: { voiceGain: gain } })) },
    { track: "music", icon: "Music2", title: "背景音乐", enabled: s => !!s.musicGain,
      value: s => s.music, toggle: on => s => ({ musicGain: on ? s.musicGain || 100 : 0 }),
      choices: music.filter(m => m !== "import" || hasMusic).map(value => ({ value, name: musicLabel(value),
        patch: s => ({ music: value, musicGain: s.musicGain || 100 }) })) },
    { track: "sfx", icon: "AudioLines", title: "场景音效", enabled: s => !!s.sfxGain,
      value: s => s.sfx, toggle: on => s => ({ sfxGain: on ? s.sfxGain || 100 : 0 }),
      choices: effects.filter(e => e !== "import" || hasSfx).map(value => ({ value, name: sfxLabel(value),
        patch: s => ({ sfx: value, sfxGain: s.sfxGain || 100 }) })) },
    { track: "video", icon: "Blend", title: "转场特效", enabled: s => s.transition !== "cut",
      value: s => s.transition, toggle: on => s => ({ transition: on ? s.transition === "cut" ? "dissolve" : s.transition : "cut" }),
      choices: [{ value: "dissolve", name: "柔和叠化", patch: { transition: "dissolve" } },
        { value: "fade", name: "淡入", patch: { transition: "fade" } }, { value: "cut", name: "硬切", patch: { transition: "cut" } }] },
    { track: "subtitle", icon: "Captions", title: "自动字幕", enabled: s => s.subtitle !== "none",
      value: s => s.subtitle, toggle: on => s => ({ subtitle: on ? s.subtitle === "none" ? "white" : s.subtitle : "none" }),
      choices: [{ value: "white", name: "白字描边", patch: { subtitle: "white" } },
        { value: "yellow", name: "黄色字幕", patch: { subtitle: "yellow" } }, { value: "none", name: "关闭", patch: { subtitle: "none" } }] },
  ];
}

function Option({ setting, selected, disabled, locked, change, listen }: {
  setting: Setting; selected: FilmEditShot[]; disabled: boolean; locked: boolean;
  change: (patch: EditPatch, label: string) => void; listen: Props["onListen"];
}) {
  const { track, icon, title, enabled, value, toggle, choices } = setting;
  const on = !!selected.length && selected.every(enabled);
  const mixed = !on && selected.some(enabled);
  const current = selected[0];
  const uniform = current && selected.every(s => value(s) === value(current));
  const choice = uniform && choices.find(c => c.value === value(current));
  const text = locked ? "轨道已锁定" : choice ? choice.name : !current ? "无镜头" : !uniform ? "多种设置" :
    track === "voice" ? "音量 " + current.voiceGain + "%" : "需重新导入";
  return <div className={styles.option} data-track={track}>
    <span className={styles.symbol}><EditIcon name={icon} size={19} strokeWidth={1.95} /></span>
    <span className={styles.name}>{title}</span>
    {track === "music" && current && uniform && choice &&
      <button type="button" className={styles.play} aria-label={"试听" + choice.name} onClick={() => listen(current.music)}>
        <EditIcon name="CirclePlay" size={17} />
      </button>}
    <label className={styles.choice}>
      <span>{text}</span><EditIcon name="ChevronDown" size={16} />
      <select aria-label={title + "设置"} disabled={disabled || locked} value={choice ? choice.value : ""}
        onChange={e => {
          const next = choices.find(c => c.value === e.target.value);
          if (next) change(next.patch, title + " · " + next.name);
        }}>
        {!choice && <option value="" disabled>{text}</option>}
        {choices.map(c => <option key={c.value} value={c.value}>{c.name}</option>)}
      </select>
    </label>
    <button type="button" className={styles.switch} role="checkbox" aria-label={title} aria-checked={mixed ? "mixed" : on}
      title={locked ? "请先解锁轨道" : (on ? "关闭" : "开启") + title} disabled={disabled || locked}
      onClick={() => change(toggle(!on), (on ? "关闭" : "开启") + title)}><span /></button>
  </div>;
}

export function FilmEditAssistant({ cuts, currentId, sources, edits, locks, busy, disabled,
  onEdit, onGenerate, onHistory, hasMusic, hasSfx, onListen }: Props) {
  const [scope, setScope] = useState<EditScope>("本场");
  const [draft, setDraft] = useState("");
  const [referenceId, setReference] = useState<string>();
  const [dialog, setDialog] = useState<"引用镜头" | "常用指令">();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const job = useRef<AbortController | null>(null);
  const applied = useRef(new Map<string, Partial<FilmEditShot>>());
  const shots = cuts.map(c => c.item.shot);
  const context = { shots, currentId, scope, referenceId, characters: sources.characters, locks };
  const targets = inScope(context);
  const ids = targets.map(s => s.shotId);
  const selected = edits.filter(s => ids.includes(s.shotId));
  const scene = inScope({ shots, currentId, scope: "本场" });
  const number = scene.findIndex(s => s.shotId === referenceId) + 1;
  const blocked = working || busy || disabled || !ids.length;

  useEffect(() => {
    setWorking(false);
    return () => job.current?.abort();
  }, [currentId, busy, disabled, locks, edits]);

  function clearStatus() { setError(""); setMode(""); applied.current.clear(); }
  function append(text: string) {
    setDraft(old => [old.trim(), text].filter(Boolean).join("，"));
    clearStatus();
  }
  function close() { setDialog(undefined); input.current?.focus(); }
  async function generate() {
    if (blocked) return;
    const controller = new AbortController();
    job.current = controller;
    setError("");
    setWorking(true);
    try {
      const result = await editIntent(draft, context, controller.signal);
      if (controller.signal.aborted) return;
      if ("error" in result) return setError(result.error);
      setMode(result.mode);
      const { ids, patch, label } = result;
      if (typeof patch !== "function") return onGenerate(ids, patch, label);
      // The parent saves parameters before rendering. A network retry must not compound a relative adjustment.
      const previous = applied.current;
      const next = new Map<string, Partial<FilmEditShot>>();
      for (const shot of selected) {
        if (!ids.includes(shot.shotId)) continue;
        const last = previous.get(shot.shotId);
        const retry = last && (Object.keys(last) as (keyof FilmEditShot)[]).every(key => shot[key] === last[key]);
        next.set(shot.shotId, retry ? last : patch(shot));
      }
      applied.current = next;
      onGenerate(ids, shot => next.get(shot.shotId) ?? {}, label);
    } finally {
      if (!controller.signal.aborted) setWorking(false);
    }
  }
  return <>
    <section className={styles.panel} aria-label="AI 剪辑助手">
      <div className={styles.head}>
        <h2><EditIcon name="Sparkles" size={22} />AI 剪辑助手</h2>
        <button type="button" onClick={onHistory}><EditIcon name="History" size={17} />调整记录</button>
      </div>
      <div className={styles.scope}>
        <b>剪辑范围</b>
        <div className={styles.segment} role="group" aria-label="剪辑范围">
          {scopes.map(s => <button type="button" key={s} disabled={working} aria-pressed={scope === s}
            onClick={() => { clearStatus(); setScope(s); }}>{s}</button>)}
        </div>
      </div>
      {settings(hasMusic, hasSfx).map(setting =>
        <Option key={setting.track} setting={setting} selected={selected} locked={locks[setting.track]} disabled={blocked}
          listen={onListen} change={(patch, label) => { clearStatus(); onEdit(ids, patch, label); }} />)}
      <div className={styles.talk}>
        <div className={styles.top}>
          <b>补充剪辑要求</b>
          <button type="button" className={styles.history} aria-label="调整记录" onClick={onHistory}><EditIcon name="History" size={16} /></button>
          <button type="button" onClick={() => setDialog("常用指令")} disabled={blocked}><EditIcon name="NotebookText" size={15} />常用指令</button>
        </div>
        <div className={styles.prompt}>
          <div className={styles.field}>
            {referenceId && <button type="button" disabled={blocked} className={styles.tag} aria-label="移除镜头引用" title="点击移除引用"
              onClick={() => { clearStatus(); setReference(undefined); input.current?.focus(); }}>{number ? "@镜头 " + padded(number) : "@其他场"}</button>}
            <textarea ref={input} placeholder="可选，例：压低雨声，让对白更清晰" aria-label="补充剪辑要求" rows={1}
              disabled={blocked} value={draft} onChange={e => { clearStatus(); setDraft(e.target.value); }} />
          </div>
          <div className={styles.tools}>
            <button type="button" onClick={() => setDialog("引用镜头")} disabled={blocked}><EditIcon name="AtSign" size={17} />引用镜头</button>
            <span role="status">{working ? "正在解析…" : mode}</span>
            <LocalDictation disabled={blocked} append={append} fail={setError} />
          </div>
        </div>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button type="button" className={styles.generate} disabled={blocked} onClick={generate}>
        <EditIcon name="Sparkles" size={19} />{working ? "正在解析要求…" : busy ? "正在合成…" : "生成剪辑预览"}
      </button>
    </section>
    {dialog && <WorkbenchDialog title={dialog} close={close}>
      <div className={styles.list}>
        {dialog === "常用指令" ? presets.map(text => <button type="button" key={text}
          onClick={() => { append(text); close(); }}>{text}</button>) :
          scene.map((shot, i) => <button type="button" key={shot.shotId} disabled={!ids.includes(shot.shotId)}
            onClick={() => { clearStatus(); setReference(shot.shotId); close(); }}>镜头 {padded(i + 1)} {shot.title}</button>)}
      </div>
    </WorkbenchDialog>}
  </>;
}
