"use client";

import { useRef, useState, type ReactNode } from "react";
import { autoCreationHardCap, autoCreationNormalCalls, filmPolicySchema, filmProductionStartSchema, filmSettingsSchema, type FilmProductionOptions, type FilmProductionStart } from "@ai-drama/contracts";
import { writingSuffix, type FilmStartDraft } from "../lib/film-creation";
import { moreGenres, nextGenreIdea, quickGenres } from "../lib/film-genres";
import { FilmAutoShell, FILM_STEPS, FilmIcon } from "./film-auto-shell";
import styles from "./film-auto.module.css";

type Config = NonNullable<FilmProductionOptions["autoVideo"]>;
type Draft = { amount: string; calls: string };

// Build an allow-listed input. Old session drafts can contain hidden sources, models or unpriced consent.
function payload(input: FilmProductionStart, config: Config, budget: Draft) {
  const script = input.entry === "script";
  return filmProductionStartSchema.safeParse({
    entry: script ? "script" : "idea", idea: script ? "" : input.idea.trim(),
    ...(script ? { authorScript: input.authorScript } : {}),
    settings: { episodeCount: 1, episodeSeconds: input.settings.episodeSeconds === 90 ? 90 : 60,
      aspectRatio: "9:16", style: input.settings.style || "写实电影" },
    policy: { autoVideo: true, autoConfigVersion: config.configVersion, autoAccept: true, autoPostprocess: true,
      maximumAmount: budget.amount, maxCalls: Number(budget.calls), allowUnpricedCalls: false, currency: "CNY" },
  });
}

export function FilmBudgetFields({ value, onChange, disabled }: { value: Draft; onChange: (value: Draft) => void; disabled: boolean }) {
  return <div className={styles.budgetFields}>
    <label>最高费用（元）<input disabled={disabled} inputMode="decimal" maxLength={18} value={value.amount}
      onChange={e => onChange({ ...value, amount: e.target.value.trim() })} /></label>
    <label>最多调用（次）<input disabled={disabled} inputMode="numeric" maxLength={4} value={value.calls}
      onChange={e => onChange({ ...value, calls: e.target.value.trim() })} /></label>
  </div>;
}

type Writer = { name: string; maxRounds: number; blocked: boolean };

export function FilmAutoStart({ input, config, options, writer, feedback, busy, pending, onChange, onStart }: {
  input: FilmStartDraft; config?: Config; options: FilmProductionOptions | null; writer?: Writer;
  feedback: ReactNode; busy: boolean; pending: boolean;
  onChange: (input: FilmStartDraft) => void; onStart: (input: FilmProductionStart) => Promise<void>;
}) {
  const [localError, setLocalError] = useState("");
  const [importing, setImporting] = useState(false);
  const [rights, setRights] = useState(false);
  const genre = input.genre ?? "";
  const [manual, setManual] = useState(false);
  const custom = manual || (!quickGenres.includes(genre) && !moreGenres.includes(genre));
  const [editing, setEditing] = useState(false);
  const episodes = input.settings.episodeCount;
  const rounds = Math.min(input.policy.maxRevisionRounds, writer?.maxRounds ?? 0);
  const minCalls = autoCreationNormalCalls(episodes);
  const maxCalls = autoCreationHardCap(episodes, rounds);
  const [budget, setBudget] = useState<Draft>(() => writer
    ? { amount: "", calls: String(Math.min(input.policy.maxCalls, maxCalls)) }
    : input.policy.maximumAmount !== undefined
      ? { amount: input.policy.currency === "CNY" ? input.policy.maximumAmount : "", calls: String(input.policy.maxCalls) }
      : { amount: config?.maximumAmount ?? "", calls: String(config?.maxCalls ?? "") });
  const suggested = useRef("");
  const fileInput = useRef<HTMLInputElement>(null);
  const script = input.entry === "script";
  const text = script ? input.authorScript ?? "" : input.idea;
  const capped = !!writer && input.policy.maximumAmount !== undefined;
  const ready = writer ? !script && !capped && !writer.blocked : !!config && !!options?.enabled && options.executorReady
    && options.storageReady && options.supportedAspectRatios.includes("9:16") && !options.blockers.length
    && options.entryModes.includes(script ? "script" : "idea");
  const pause = config?.pauseBefore;
  const steps = writer ? ["剧本", "角色", "文字分镜", "提示词"] : null;
  const locked = busy || pending || importing;
  const max = script ? 120000 : writer ? 300 - writingSuffix(input.settings.style).length : 5000;
  const update = (patch: Partial<FilmStartDraft>) => {
    setLocalError("");
    onChange({ ...input, ...patch });
  };
  function changeBudget(next: Draft) {
    setBudget(next);
    // Retain each valid limit independently while the other field is mid-edit.
    // A draft records limits only. Authorization still requires the submit button.
    const policy = { ...input.policy, allowUnpricedCalls: false };
    const calls = Number(next.calls);
    if (/^\d+$/.test(next.calls) && filmPolicySchema.shape.maxCalls.safeParse(calls).success
      && (!writer || (calls >= minCalls && calls <= maxCalls))) policy.maxCalls = calls;
    if (!writer && config && Number(next.amount) > 0 && filmPolicySchema.shape.maximumAmount.safeParse(next.amount).success) {
      policy.maximumAmount = next.amount;
      policy.currency = config.currency;
    }
    update({ policy });
  }
  function inspire() {
    const next = nextGenreIdea(genre.trim(), text);
    if (text.trim() && text !== suggested.current && !window.confirm("用示例灵感替换当前想法？")) return;
    suggested.current = next;
    update({ idea: next });
  }
  function chooseGenre(value: string) {
    setManual(value === "custom");
    update({ genre: value === "custom" ? "" : value });
  }
  async function importText(file?: File) {
    if (!file || locked) return;
    if (text && !window.confirm("用文件内容替换当前原稿？")) return;
    setImporting(true);
    try {
      if (!/\.(txt|md)$/i.test(file.name) || file.size > 480_000) throw Error();
      const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (!content.trim() || content.length > 120000 || content.includes("\0")) throw Error();
      setRights(false);
      update({ authorScript: content });
    } catch { setLocalError("请上传不超过 12 万字、非空的 UTF-8 文本文件（.txt 或 .md）。"); }
    finally { setImporting(false); }
  }
  async function start() {
    if (locked || !ready) return;
    if (!script && custom && !genre.trim()) { setLocalError("请填写剧本类型，或选择「AI 自选」。"); return; }
    if (text.length > max) { setLocalError("正文超过字数限制，请缩短后再生成。"); return; }
    if (script && (!text.trim() || !rights)) { setLocalError("请提供完整剧本，并确认拥有使用权。"); return; }
    if (writer) {
      const calls = Number(budget.calls);
      if (!/^\d+$/.test(budget.calls) || calls < minCalls || calls > maxCalls) {
        setLocalError(`请将编剧调用次数设为 ${minCalls}–${maxCalls} 之间的整数。`); return;
      }
      // Only the explicit, visibly priced-by-count button can authorize this request.
      // Do not inherit media, source, script or payment fields from local drafts.
      await onStart({
        entry: "idea", idea: text.trim(), sourceArtifacts: [], scope: { episodeNos: [], sceneIds: [], shotIds: [] },
        settings: filmSettingsSchema.parse({ episodeCount: episodes, episodeSeconds: input.settings.episodeSeconds,
          aspectRatio: "9:16", style: input.settings.style || "写实电影" }),
        policy: filmPolicySchema.parse({ maxCalls: calls, maxRevisionRounds: rounds, allowUnpricedCalls: true, autoPostprocess: false }),
      });
      return;
    }
    if (!config) return;
    const result = payload(input, config, budget);
    if (!result.success || !/^\d+$/.test(budget.calls) || Number(budget.amount) <= 0) {
      setLocalError(result.success || result.error.issues[0]?.path[0] === "policy" ? "请填写有效的正数金额和 1–1000 的整数调用次数。" : "请检查正文和创作设置。");
      return;
    }
    setLocalError("");
    await onStart(result.data);
  }
  return <FilmAutoShell><main className={styles.page} data-testid="film-auto-start">
    <section className={styles.panel}>
      <h1>一键生成短剧 <FilmIcon name="sparkle" size={26} /></h1>
      <p className={styles.intro}>{script ? "使用你的原稿制作单集短剧。" : "选好类型，灵感留空也能生成故事。"}</p>
      {!script && <div className={styles.genres} role="group" aria-label="剧本类型">
        <span>剧本类型</span>
        <div className={styles.genreChoices}>
          {quickGenres.map(value => <button key={value} type="button" aria-pressed={!custom && genre === value}
            disabled={locked} onClick={() => chooseGenre(value)}>{value || "AI 自选"}</button>)}
          <select aria-label="更多剧本类型" disabled={locked} data-selected={custom || moreGenres.includes(genre)}
            value={custom ? "custom" : moreGenres.includes(genre) ? genre : ""} onChange={e => chooseGenre(e.target.value)}>
            <option value="" disabled>更多</option>
            {moreGenres.map(value => <option key={value} value={value}>{value}</option>)}
            <option value="custom">自定义</option>
          </select>
        </div>
        {custom && <input aria-label="自定义剧本类型" placeholder="输入剧本类型，例如民国探案（最多 20 字）" value={genre}
          disabled={locked} maxLength={20} onChange={e => update({ genre: e.target.value })} />}
      </div>}
      <div className={styles.editor}>
        <textarea aria-label={script ? "剧本原稿" : "故事灵感"} disabled={locked} value={text}
          placeholder={script ? "粘贴完整剧本，或选择文本文件…" : genre.trim() ? `写下故事灵感，留空由 AI 创作「${genre.trim()}」短剧…` : writer ? "故事灵感（选填），留空由 AI 自主创作…" : "写一句故事灵感，或导入已有剧本…"}
          onChange={e => { if (script) setRights(false); update(script ? { authorScript: e.target.value } : { idea: e.target.value }); }} />
        <div className={styles.tools}>
          {(script || (config && options?.entryModes.includes("script"))) && <button type="button" disabled={locked}
            onClick={() => { setRights(false); update({ entry: script ? "idea" : "script" }); }}>
            <FilmIcon name="clip" />{script ? "返回想法" : "导入剧本"}</button>}
          {script ? <><input type="file" ref={fileInput} aria-label="选择剧本文件" hidden accept=".txt,.md" disabled={locked}
            onChange={e => { void importText(e.target.files?.[0]); e.target.value = ""; }} />
            <button type="button" disabled={locked} onClick={() => fileInput.current?.click()}>{importing ? "读取中…" : "选择文件"}</button></>
            : <button type="button" disabled={locked || (custom && !genre.trim())} onClick={inspire}><FilmIcon name="bulb" />给我灵感</button>}
          <span data-over={text.length > max}>{text.length} / {max}</span>
        </div>
      </div>
      {script && <label className={styles.rights}><input type="checkbox" checked={rights} disabled={locked}
        onChange={e => { setRights(e.target.checked); setLocalError(""); }} />我有权使用这份剧本制作短剧</label>}
      <div className={styles.settings}>
        <label><FilmIcon name="film" /><select disabled={locked} aria-label="单集时长" value={input.settings.episodeSeconds === 90 ? 90 : 60}
          onChange={e => update({ settings: { ...input.settings, episodeSeconds: Number(e.target.value) } })}>
          <option value={60}>单集 60 秒</option><option value={90}>单集 90 秒</option></select></label>
        <span><FilmIcon name="phone" />竖屏 9:16</span>
        <label><FilmIcon name="clap" /><select disabled={locked} aria-label="画面风格" value={input.settings.style || "写实电影"}
          onChange={e => update({ settings: { ...input.settings, style: e.target.value } })}>
          <option value="写实电影">真人电影感</option><option>国风水墨</option><option>清新动漫</option>
          {input.settings.style && !["写实电影", "国风水墨", "清新动漫"].includes(input.settings.style) && <option>{input.settings.style}</option>}
        </select></label>
      </div>
      <h2>{writer ? `本次生成 · ${episodes} 集文字稿` : "AI 自动完成"}</h2>
      <ol className={styles.steps} data-text={!!writer}>{FILM_STEPS.map(([icon, name], i) =>
        steps && !steps[i] ? null : <li key={icon} data-later={(pause === "tts" && i >= 4) || (pause === "video" && i >= 5)}>
          <span className={styles.icon} data-kind={icon}><FilmIcon name={icon} size={26} /></span>{steps?.[i] ?? name}</li>)}</ol>
      {pause && <p className={styles.scope}>{pause === "tts" ? "分镜图和提示词完成后暂停，等待配音配置。" : "完成配音后暂停，等待视频配置。"}已生成内容会保留。</p>}
      {writer && <p className={styles.scope}>当前生成文字稿，生图、配音和视频暂不可用。</p>}
      <div className={styles.budget}>
        <span><FilmIcon name="shield" />{writer ? writer.name : config
          ? `最多 ¥${budget.amount || "—"} · ${budget.calls || "—"} 次，超额前暂停` : "暂未确认可用服务"}</span>
        {(writer || config) && <button type="button" disabled={locked} aria-expanded={editing} onClick={() => setEditing(!editing)}>{editing ? "收起设置" : writer ? "调用设置" : "预算设置"} 〉</button>}
      </div>
      {editing && writer && <div className={styles.budgetFields}><label>最多调用（次）
        <input disabled={locked} inputMode="numeric" maxLength={4} value={budget.calls}
          onChange={e => changeBudget({ ...budget, calls: e.target.value.trim() })} /></label>
        <span>本次可设 {minCalls}–{maxCalls} 次，达到上限后暂停。</span></div>}
      {editing && !writer && <FilmBudgetFields value={budget} disabled={locked} onChange={changeBudget} />}
      {feedback}
      {localError && <p className={styles.error} role="alert">{localError}</p>}
      {writer && script && <p className={styles.error} role="alert">原稿已保留，当前仅支持原创编剧。可返回想法继续。</p>}
      {capped && <p className={styles.error} role="alert">已保留草稿的金额上限 {input.policy.maximumAmount} {input.policy.currency}。编剧暂无单价，无法按此上限执行。
        <button type="button" disabled={locked} onClick={() => {
          if (!window.confirm("清除草稿的金额上限？仅按次数控制时，费用未知。此操作不会提交任务。")) return;
          update({ policy: { ...input.policy, maximumAmount: undefined, autoVideo: undefined, autoConfigVersion: undefined, allowUnpricedCalls: false } });
        }}>清除金额上限</button></p>}
      {!ready && !writer && !!config && <p className={styles.error} role="alert">{options?.blockers.map(b => b.message).join(" ") || "暂时无法自动制作，请刷新后再试。"}</p>}
      <button type="button" className={styles.primary} disabled={locked || !ready} onClick={() => void start()}>
        <span><FilmIcon name="sparkle" size={24} />{busy ? "正在确认…" : "AI 自动生成"}</span>
        {writer && !capped && !script && <small>同意仅按次数控制 · 最多 {budget.calls || "—"} 次 · 费用未知，无金额上限</small>}
      </button>
      <p className={styles.after}>{writer ? "文字稿自动保存，可查看、导出分镜与提示词" : config ? "完成后自动进入工作台，可逐镜修改" : "服务就绪后可开始生成"}</p>
    </section>
    <Sample />
  </main></FilmAutoShell>;
}

function Sample() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [second, setSecond] = useState(false);
  return <>
    <button type="button" className={styles.sample} aria-label="查看雨停之前的示例分镜" onClick={() => { setSecond(false); dialog.current?.showModal(); }}>
      <span className={styles.tag}><FilmIcon name="film" />示例分镜</span>
      <span className={styles.posterTitle}>雨停之前</span>
      <span className={styles.caption}>都市悬疑 / 分镜示例</span>
      <span className={styles.sampleAction}><i><FilmIcon name="play" size={22} /></i><span>查看示例</span></span>
    </button>
    <dialog ref={dialog} className={styles.preview} aria-label="雨停之前示例分镜">
      <img alt={second ? "雨中的女子回眸" : "雨夜车站，一人撑红伞"} src={second ? "/design/auto-film/poster.webp" : "/design/auto-film/station.webp"} />
      <div><span>雨停之前 · {second ? "2" : "1"}/2</span>
        <button type="button" onClick={() => setSecond(!second)}>{second ? "上一镜" : "下一镜"}</button>
        <button type="button" onClick={() => dialog.current?.close()}>关闭</button></div>
    </dialog>
  </>;
}
