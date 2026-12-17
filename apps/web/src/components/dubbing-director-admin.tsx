"use client";

import { useEffect, useState } from "react";
import { AdminFrame } from "./admin-access";
import {
  DUBBING_SAMPLE_TEXT, DirectorAdminError, dubbingDirectorAdmin,
  type DirectorAdminView, type DirectorVoiceRow,
} from "../lib/dubbing-director-admin";
import s from "./dubbing-director-admin.module.css";

const strategyCopy = [
  ["recommend", "智能推荐音色", "根据角色和台词推荐适合的声音。"],
  ["visual", "结合画面分析", "当前没有视频理解模型。打开后仍只分析角色、台词和分镜文字。"],
  ["lockVoice", "跨集锁定音色", "同一角色沿用已经确认的声音。"],
  ["performance", "自动生成表演指导", "分析情绪、语速和停顿，供表演参考。"],
  ["oneClick", "一键配音", "允许生成整集缺失的对白音频。"],
] as const;

export function DubbingDirectorAdmin() {
  const [view, setView] = useState<DirectorAdminView | null>(null);
  const [draft, setDraft] = useState<DirectorAdminView | null>(null);
  const [tab, setTab] = useState<"policy" | "voices">("policy");
  const [filter, setFilter] = useState("全部");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<DirectorVoiceRow | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  async function load() {
    setError("");
    try {
      const next = await dubbingDirectorAdmin.read();
      setView(next);
      setDraft(next);
    } catch (reason) {
      setError(reason instanceof DirectorAdminError ? reason.message : "暂时无法读取配音导演配置。");
    }
  }
  useEffect(() => { void load(); }, []);

  const dirty = JSON.stringify(draft?.strategies) !== JSON.stringify(view?.strategies)
    || draft?.sampleText !== view?.sampleText || draft?.cost.perTaskLimit !== view?.cost.perTaskLimit
    || draft?.cost.showBatchPreview !== view?.cost.showBatchPreview;

  async function save() {
    if (!draft) return;
    setBusy("保存");
    setMessage("");
    setError("");
    try {
      const saved = await dubbingDirectorAdmin.save({
        revision: draft.revision, strategies: draft.strategies, sampleText: draft.sampleText,
        cost: { ...draft.cost, confirmBeforePaid: true, unavailable: "pause" },
      });
      const next = { ...draft, revision: saved.revision };
      setDraft(next);
      setView(next);
      setMessage("策略已保存");
    } catch (reason) {
      setError(reason instanceof DirectorAdminError ? reason.message : "策略没有保存。");
    } finally { setBusy(""); }
  }

  async function makeDefault(engine: "kokoro" | "bailian") {
    if (!draft) return;
    const card = draft.engines.find(item => item.id === engine);
    if (!card?.ready) { setError(card?.reason || "这个引擎当前不可用，没有切换。"); return; }
    setBusy(engine);
    setError("");
    try {
      const saved = await dubbingDirectorAdmin.setDefault(draft.revision, engine);
      await load();
      setDraft(current => current ? { ...current, revision: saved.revision } : current);
      setMessage(engine === "kokoro" ? "已将 Kokoro 设为默认" : "已将阿里云百炼设为默认");
    } catch (reason) {
      setError(reason instanceof DirectorAdminError ? reason.message : "默认引擎没有切换。");
    } finally { setBusy(""); }
  }

  async function listen(voiceId: string) {
    setBusy("试听");
    setError("");
    try {
      const blob = await dubbingDirectorAdmin.preview(voiceId);
      const audio = new Audio(URL.createObjectURL(blob));
      audio.addEventListener("ended", () => URL.revokeObjectURL(audio.src), { once: true });
      await audio.play();
      setMessage("正在播放 Kokoro 试听");
    } catch (reason) {
      setError(reason instanceof DirectorAdminError ? reason.message : "试听没有播放。");
    } finally { setBusy(""); }
  }

  async function saveVoice() {
    if (!editing || !draft) return;
    setBusy("音色");
    setError("");
    setMessage("");
    try {
      const saved = await dubbingDirectorAdmin.saveVoice(draft.revision, editing);
      setDraft({ ...draft, revision: saved.revision });
      setEditing(null);
      setMessage("音色资料已保存");
      await load();
    } catch (reason) {
      setError(reason instanceof DirectorAdminError ? reason.message : "音色资料没有保存。");
    } finally { setBusy(""); }
  }

  const voices = (draft?.voices ?? []).filter(voice => {
    const bucket = filter === "Kokoro" ? voice.provider === "kokoro" : filter === "阿里云百炼" ? voice.provider === "bailian"
      : filter === "已启用" ? voice.enabled : filter === "已停用" ? !voice.enabled : filter === "待试听" ? !voice.verified : true;
    const text = (voice.name + voice.voiceId + voice.description).includes(query.trim());
    return bucket && text;
  });

  return <AdminFrame>
    <main className={s.page}>
      <p className={s.crumb}>管理后台 / AI 大模型 / 功能配置 / AI 配音导演</p>
      <header className={s.title}>
        <h1><a href="/admin/features">返回</a> AI 配音导演</h1>
        <span className={draft ? s.ok : s.bad}>{draft ? "服务正常" : "正在读取"}</span>
      </header>
      {message && <p className={s.toast} role="status">{message}</p>}
      {error && <p className={s.alert} role="alert">{error}</p>}
      {dirty && <p className={s.alert}>有尚未保存的修改。</p>}
      <div className={s.tabs} role="tablist">
        <button type="button" role="tab" aria-selected={tab === "policy"} onClick={() => setTab("policy")}>模型与策略</button>
        <button type="button" role="tab" aria-selected={tab === "voices"} onClick={() => setTab("voices")}>音色库</button>
      </div>
      {!draft ? <p role="status">{error || "正在读取配音导演配置…"}</p> : tab === "policy" ? <div className={s.stack}>
        <section className={s.card}>
          <h2>默认配音模型 <small>切换只影响新配音，已有录音保留</small></h2>
          <div className={s.engines}>
            {draft.engines.map(engine => <article key={engine.id} className={engine.current ? s.current : s.engine} data-ready={engine.ready}>
              <header>
                <span className={s.mark} aria-hidden="true" />
                <strong>{engine.label}</strong>
                {engine.current && <em>当前默认</em>}
                {engine.priced && <b>按量计费</b>}
                {engine.current && <span className={s.check} aria-hidden="true" />}
              </header>
              <p>{engine.detail}</p>
              <span className={s.wave} aria-hidden="true" />
              <p className={engine.ready ? s.ready : s.down}>{engine.ready ? `已就绪 · ${engine.voiceCount} 个可用音色` : engine.reason || "未就绪"}</p>
              <footer>
                {engine.id === "kokoro" && <button type="button" disabled={!engine.ready || busy === "试听"} onClick={() => {
                  const sample = draft.voices.find(voice => voice.provider === "kokoro" && voice.enabled);
                  if (sample) void listen(sample.voiceId);
                }}>试听</button>}
                {engine.id === "bailian" && <a href="/admin/ai-models?channel=bailian-tts">管理密钥</a>}
                <button type="button" className={s.primary} disabled={!engine.ready || engine.current || busy === engine.id} onClick={() => void makeDefault(engine.id)}>设为默认</button>
              </footer>
            </article>)}
          </div>
        </section>
        <div className={s.split}>
          <section className={s.card}>
            <h2>导演策略</h2>
            {strategyCopy.map(([key, title, copy]) => <div key={key} className={s.switch}>
              <span><strong>{title}</strong><small>{copy}</small></span>
              <button type="button" role="switch" aria-checked={draft.strategies[key]} aria-label={title}
                onClick={() => setDraft({ ...draft, strategies: { ...draft.strategies, [key]: !draft.strategies[key] } })}><i /></button>
            </div>)}
          </section>
          <section className={s.card}>
            <h2>费用保护</h2>
            <label className={s.quota}>百炼调用上限
              <strong>{draft.engines.find(item => item.id === "bailian")?.maxCallsPerDay ?? "沿用百炼设置"}</strong>
              <small>次 / 24 小时，在管理密钥中修改</small>
            </label>
            <p className={s.locked}>付费调用前确认始终开启。未知价格显示尚未计价。</p>
            <label className={s.quota}>单次任务句数上限
              <input aria-label="单次任务句数上限" type="number" min={1} max={40} value={draft.cost.perTaskLimit}
                onChange={event => setDraft({ ...draft, cost: { ...draft.cost, perTaskLimit: Number(event.target.value) } })} />
            </label>
            <div className={s.switch}>
              <span><strong>批量配音费用预览</strong><small>确认前展示可能产生的费用。</small></span>
              <button type="button" role="switch" aria-checked={draft.cost.showBatchPreview} aria-label="批量配音费用预览"
                onClick={() => setDraft({ ...draft, cost: { ...draft.cost, showBatchPreview: !draft.cost.showBatchPreview } })}><i /></button>
            </div>
            <p className={s.locked}>引擎不可用时暂停并提醒，不会自动切换到付费模型。</p>
          </section>
        </div>
        <footer className={s.actions}>
          <button type="button" onClick={() => { setDraft(view); setMessage(""); }}>取消</button>
          <button type="button" className={s.primary} disabled={!dirty || busy === "保存"} onClick={() => void save()}>{busy === "保存" ? "正在保存" : "保存策略"}</button>
        </footer>
      </div> : <section className={s.card}>
        <div className={s.filters}>
          {["全部", "Kokoro", "阿里云百炼", "已启用", "待试听", "已停用"].map(item =>
            <button type="button" key={item} aria-pressed={filter === item} onClick={() => setFilter(item)}>{item}</button>)}
          <input aria-label="搜索音色" value={query} placeholder="搜索音色" onChange={event => setQuery(event.target.value)} />
        </div>
        {!voices.length && <p role="status">没有符合条件的音色。</p>}
        <ul className={s.voiceList}>
          {voices.map(voice => <li key={voice.voiceId}>
            <div><strong>{voice.name}</strong><small>{voice.voiceId} · {voice.provider === "kokoro" ? "Kokoro" : "阿里云百炼"} · {voice.model}</small>
              <p>{voice.traits.join("、")} · {voice.enabled ? "已启用" : "已停用"} · {voice.verified ? "已验证" : "待试听"}</p></div>
            <button type="button" onClick={() => setEditing(voice)}>编辑</button>
          </li>)}
        </ul>
        {editing && <form className={s.edit} onSubmit={event => { event.preventDefault(); void saveVoice(); }}>
          <h2>编辑音色资料</h2>
          <p>Voice ID {editing.voiceId} 不能在这里修改。</p>
          <label>显示名称<input aria-label="显示名称" value={editing.name} onChange={event => setEditing({ ...editing, name: event.target.value })} /></label>
          <label>描述<textarea aria-label="音色描述" value={editing.description} onChange={event => setEditing({ ...editing, description: event.target.value })} /></label>
          <label>适合角色<input aria-label="适合角色" value={editing.roles.join("、")} onChange={event => setEditing({
            ...editing, roles: event.target.value.split(/[、,，]/u).map(item => item.trim()).filter(Boolean),
          })} /></label>
          <div className={s.switch}><span>启用</span>
            <button type="button" role="switch" aria-checked={editing.enabled} aria-label="启用音色"
              onClick={() => setEditing({ ...editing, enabled: !editing.enabled })}><i /></button>
          </div>
          <p>试听文本：{draft.sampleText || DUBBING_SAMPLE_TEXT}</p>
          <div className={s.actions}>
            <button type="button" onClick={() => setEditing(null)}>取消</button>
            <button type="submit" className={s.primary} disabled={busy === "音色"}>保存音色</button>
          </div>
        </form>}
      </section>}
    </main>
  </AdminFrame>;
}
