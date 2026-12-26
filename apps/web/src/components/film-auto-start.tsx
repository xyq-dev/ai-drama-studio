"use client";

import { useRef, useState, type ReactNode } from "react";
import { AUTO_CREATION_MAX_EXPLICIT_BUDGET, AUTO_CREATION_MAX_REVISION_ROUNDS, autoCreationNormalCalls, filmPolicySchema, filmProductionStartSchema, filmSettingsSchema, type FilmProductionOptions, type FilmProductionStart } from "@ai-drama/contracts";
import { writingDraftPolicySchema, writingSuffix, type FilmStartDraft } from "../lib/film-creation";
import { writingFullCalls, writingTaskCap } from "../lib/writing-quota";
import { moreGenres, nextGenreIdea, quickGenres, storyEndings, storyPaces, subgenresFor } from "../lib/film-genres";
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

type Writer = { name: string; maxRounds: number; blocked: boolean; unlimitedCalls: boolean; directionRetry?: boolean };

export function FilmAutoStart({ input, config, options, writer, feedback, busy, pending, draftSaved, onChange, onStart }: {
  input: FilmStartDraft; config?: Config; options: FilmProductionOptions | null; writer?: Writer;
  feedback: ReactNode; busy: boolean; pending: boolean; draftSaved: boolean;
  onChange: (input: FilmStartDraft) => void; onStart: (input: FilmStartDraft) => Promise<void>;
}) {
  const [localError, setLocalError] = useState("");
  const [importing, setImporting] = useState(false);
  const [rights, setRights] = useState(false);
  const genre = input.genre ?? "";
  const [manual, setManual] = useState(false);
  const custom = manual || (!quickGenres.includes(genre) && !moreGenres.includes(genre));
  const subgenres = custom ? [] : subgenresFor(genre);
  const [editing, setEditing] = useState(false);
  const episodes = input.settings.episodeCount;
  const availableRounds = Math.min(AUTO_CREATION_MAX_REVISION_ROUNDS, writer?.maxRounds ?? 0);
  const rounds = Math.min(input.policy.maxRevisionRounds, availableRounds);
  const minCalls = autoCreationNormalCalls(episodes);
  const fullRevisionCalls = writingFullCalls(episodes, rounds, writer?.unlimitedCalls, writer?.directionRetry);
  const maxCalls = writingTaskCap(episodes, rounds, writer?.unlimitedCalls);
  const unlimited = !!writer && maxCalls === null && input.writingBudget === null;
  const limit = maxCalls ?? AUTO_CREATION_MAX_EXPLICIT_BUDGET;
  // Use the previous numeric setting on older drafts, never the video default for a new writer.
  const savedCalls = input.writingBudget ?? (unlimited ? fullRevisionCalls : input.policy.maxCalls);
  const [budget, setBudget] = useState<Draft>(() => writer
    ? { amount: "", calls: String(Math.min(savedCalls, limit)) }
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
  const locked = busy || pending || importing;
  const max = script ? 120000 : writer ? 300 - writingSuffix(input.settings.style || "写实电影").length : 5000;
  const validCalls = /^\d+$/.test(budget.calls) && Number(budget.calls) >= minCalls && Number(budget.calls) <= limit;
  const writing = !!writer && !script;
  const submitLabel = busy ? "正在确认…" : writing ? episodes > 1 ? `生成 ${episodes} 集剧本` : "生成第 1 集剧本" : "AI 自动生成";
  const budgetSaved = writer ? unlimited || validCalls : !config || (Number(budget.amount) > 0
    && filmPolicySchema.shape.maximumAmount.safeParse(budget.amount).success && /^\d+$/.test(budget.calls)
    && filmPolicySchema.shape.maxCalls.safeParse(Number(budget.calls)).success);
  const budgetLabel = unlimited ? "本任务不限次数" : `调用上限 ${budget.calls || "—"} 次`;
  const consent = writing && !capped ? unlimited ? "本任务不限次数 · 按实际调用计费，无金额上限"
    : `同意仅按次数控制 · 最多 ${budget.calls || "—"} 次 · 费用未知，无金额上限` : "";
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
    if (writer) {
      if (/^\d+$/.test(next.calls) && calls >= minCalls && calls <= limit) update({ policy, writingBudget: calls });
      return;
    }
    if (/^\d+$/.test(next.calls) && filmPolicySchema.shape.maxCalls.safeParse(calls).success) policy.maxCalls = calls;
    if (config && Number(next.amount) > 0 && filmPolicySchema.shape.maximumAmount.safeParse(next.amount).success) {
      policy.maximumAmount = next.amount;
      policy.currency = config.currency;
    }
    update({ policy });
  }
  function toggleRevision() {
    const next = rounds ? 0 : availableRounds;
    const ceiling = writingTaskCap(episodes, next, writer?.unlimitedCalls);
    const policy = { ...input.policy, maxRevisionRounds: next };
    if (unlimited) return update({ policy });
    // Keep an explicit lower cap, including an edit that becomes valid on switching back on.
    const calls = Number(budget.calls);
    if (validCalls && ceiling !== null) setBudget({ ...budget, calls: String(Math.min(savedCalls, ceiling)) });
    else if (/^\d+$/.test(budget.calls) && calls >= minCalls && calls <= (ceiling ?? AUTO_CREATION_MAX_EXPLICIT_BUDGET))
      return update({ policy, writingBudget: calls });
    update({ policy });
  }
  function inspire() {
    const next = nextGenreIdea(genre.trim(), text, input.subgenre);
    if (text.trim() && text !== suggested.current && !window.confirm("用示例灵感替换当前想法？")) return;
    suggested.current = next;
    update({ idea: next });
  }
  function chooseGenre(value: string) {
    setManual(value === "custom");
    update({ genre: value === "custom" ? "" : value, subgenre: !custom && genre === value ? input.subgenre : undefined });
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
      if (!unlimited && !validCalls) {
        setEditing(true);
        setLocalError(maxCalls === null ? `编剧调用次数无效，请输入不小于 ${minCalls} 的整数。`
          : `请将编剧调用次数设为 ${minCalls}–${maxCalls} 之间的整数。`);
        return;
      }
      // Only the explicit, visibly priced-by-count button can authorize this request.
      // Do not inherit media, source, script or payment fields from local drafts.
      await onStart({
        entry: "idea", idea: text.trim(), sourceArtifacts: [], scope: { episodeNos: [], sceneIds: [], shotIds: [] },
        settings: filmSettingsSchema.parse({ episodeCount: episodes, episodeSeconds: input.settings.episodeSeconds,
          aspectRatio: "9:16", style: input.settings.style || "写实电影" }),
        writingBudget: unlimited ? null : calls,
        policy: writingDraftPolicySchema.parse({ maxCalls: input.policy.maxCalls, maxRevisionRounds: rounds, allowUnpricedCalls: true, autoPostprocess: false }),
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
  return <FilmAutoShell><main className={`${styles.page} ${styles.start}`} data-testid="film-auto-start">
    <section className={styles.panel}>
      <div className={styles.titleRow}>
        <h1>一键生成短剧 <FilmIcon name="sparkle" size={26} /></h1>
        {draftSaved && budgetSaved && <span title="保存在当前浏览器标签页"><FilmIcon name="check" />草稿已保存</span>}
      </div>
      {script && <p className={styles.intro}>使用你的原稿制作单集短剧。</p>}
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
          disabled={locked} maxLength={20} onChange={e => update({ genre: e.target.value, subgenre: undefined })} />}
        {subgenres.length > 0 && <>
          <span>{genre}类型</span>
          <div className={styles.subgenres} role="group" aria-label={genre + "类型"}>
            {["", ...subgenres].map(value => <button key={value} type="button" disabled={locked}
              aria-pressed={(input.subgenre ?? "") === value} onClick={() => update({ subgenre: value || undefined })}>{value || "AI 自选"}</button>)}
          </div>
        </>}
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
            : <button type="button" disabled={locked || (custom && !genre.trim())} onClick={inspire}><FilmIcon name="bulb" />{text.trim() ? "换个灵感" : "给我灵感"}</button>}
          <span data-over={text.length > max}>{text.length} / {max}</span>
        </div>
      </div>
      {script && <label className={styles.rights}><input type="checkbox" checked={rights} disabled={locked}
        onChange={e => { setRights(e.target.checked); setLocalError(""); }} />我有权使用这份剧本制作短剧</label>}
      {!script && <div className={styles.direction}>
        <label>剧情节奏<select aria-label="剧情节奏" disabled={locked} value={input.pace ?? ""}
          onChange={e => update({ pace: e.target.value || undefined })}>
          <option value="">AI 自选</option>{storyPaces.map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>结局方式<select aria-label="结局方式" disabled={locked} value={input.endingRequirement ?? ""}
          onChange={e => update({ endingRequirement: e.target.value || undefined })}>
          <option value="">AI 自选</option>{storyEndings.map(value => <option key={value}>{value}</option>)}
        </select></label>
      </div>}
      <div className={styles.settings}>
        <label><FilmIcon name="clock" /><select disabled={locked} aria-label="单集时长" value={input.settings.episodeSeconds === 90 ? 90 : 60}
          onChange={e => update({ settings: { ...input.settings, episodeSeconds: Number(e.target.value) } })}>
          <option value={60}>单集 60 秒</option><option value={90}>单集 90 秒</option></select></label>
        <span><FilmIcon name="phone" />竖屏 9:16</span>
        <label><FilmIcon name="clap" /><select disabled={locked} aria-label="画面风格" value={input.settings.style || "写实电影"}
          onChange={e => update({ settings: { ...input.settings, style: e.target.value } })}>
          <option value="写实电影">真人电影感</option><option>国风水墨</option><option>清新动漫</option>
          {input.settings.style && !["写实电影", "国风水墨", "清新动漫"].includes(input.settings.style) && <option>{input.settings.style}</option>}
        </select></label>
      </div>
      {writing && <section className={styles.review} aria-label="剧情检查">
        <FilmIcon name="shield" size={24} />
        <div><h2>{writer.unlimitedCalls ? "智能纠错与复审" : "剧情检查与自动修订"}</h2>
          <p id="revision-summary">{rounds > 0
            ? <>核对剧本与<span>文字分镜</span>，按需修订并复审，最多 {rounds} 轮。</>
            : <>{availableRounds ? "仅做首次检查，不自动修订或复审。" : "当前服务仅支持首次检查。"}仍生成<span>文字分镜</span>。</>}</p>
          {writer.unlimitedCalls && rounds > 0 && <p>{writer.directionRetry
            ? "选题含无依据的统计数字时，预算充足可重试 1 次。声音、镜头时长或人物动机修订未通过时，每集每轮最多再纠错 1 次。"
            : "声音说明过长或时长失衡时，每集每轮可再纠错 1 次。"}</p>}
          {rounds > 0 && !unlimited && validCalls && Number(budget.calls) < fullRevisionCalls && <p className={styles.limited} role="status">
            {maxCalls !== null && fullRevisionCalls > maxCalls
              ? "多集修订按剩余次数安排，预算不足一轮修改和复审时停止。"
              : <>当前上限可能不足以完成 {rounds} 轮修订与复审。完整流程预计需 {fullRevisionCalls} 次，可在调用设置中调整。</>}</p>}
        </div>
        <button type="button" role="switch" aria-checked={rounds > 0} aria-label="自动修订和复审" aria-describedby="revision-summary"
          disabled={locked || !availableRounds} className={styles.toggle} onClick={toggleRevision} />
      </section>}
      {!writer && config && <>
        <h2>AI 自动完成</h2>
        <ol className={styles.steps}>{FILM_STEPS.map(([icon, name], i) =>
          <li key={icon} data-later={(pause === "tts" && i >= 4) || (pause === "video" && i >= 5)}>
            <span className={styles.icon} data-kind={icon}><FilmIcon name={icon} size={26} /></span>{name}</li>)}</ol>
        {pause && <p className={styles.scope}>{pause === "tts" ? "分镜图和提示词完成后暂停，等待配音配置。" : "完成配音后暂停，等待视频配置。"}已生成内容会保留。</p>}
      </>}
      <div className={styles.budget}>
        <span>{writer ? writer.name : config
          ? `最多 ¥${budget.amount || "—"} · ${budget.calls || "—"} 次，超额前暂停` : "暂未确认可用服务"}</span>
        {(writer || config) && <button type="button" disabled={locked} aria-expanded={editing} onClick={() => setEditing(!editing)}
          aria-label={writer && !editing ? `调用设置 · ${budgetLabel}` : undefined}>
          {editing ? "收起设置" : writer ? budgetLabel : "预算设置"} 〉</button>}
      </div>
      {editing && writer && <div className={styles.budgetFields}>
        {writer.unlimitedCalls && <label>任务调用次数
          <select aria-label="任务调用次数" disabled={locked} value={unlimited ? "unlimited" : "fixed"}
            onChange={event => {
              const count = validCalls ? Number(budget.calls) : fullRevisionCalls;
              setBudget({ ...budget, calls: String(count) });
              update({ writingBudget: event.target.value === "unlimited" ? null : count });
            }}>
            <option value="unlimited">不限次数</option><option value="fixed">自定义上限</option>
          </select></label>}
        {!unlimited && <label>最多调用（次）
          <input disabled={locked} inputMode="numeric" value={budget.calls}
            onChange={e => changeBudget({ ...budget, calls: e.target.value.trim() })} /></label>}
        {maxCalls === null ? unlimited && <span>初审需 {minCalls} 次。{rounds > 0 && `含修订与纠错约 ${fullRevisionCalls} 次。`}</span>
          : <span>本次仅生成文字稿。可设 {minCalls}–{maxCalls} 次，不会超出上限。{rounds > 0 && `最多修订并复审 ${rounds} 轮。`}</span>}</div>}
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
      <button type="button" className={styles.primary} data-writer={writing} disabled={locked || !ready} onClick={() => void start()}
        aria-label={writing ? `AI 自动生成 · ${submitLabel} ${consent}` : undefined}>
        <span><FilmIcon name="sparkle" size={24} />{submitLabel}</span>
        {consent && <small>{consent}</small>}
      </button>
      {!writer && <p className={styles.after}>{config ? "完成后自动进入工作台，可逐镜修改" : "服务就绪后可开始生成"}</p>}
    </section>
    <Sample />
  </main></FilmAutoShell>;
}

function Sample() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [second, setSecond] = useState(false);
  return <>
    <button type="button" className={styles.sample} aria-label="查看雨夜来信的示例分镜" onClick={() => { setSecond(false); dialog.current?.showModal(); }}>
      <span className={styles.tag}><FilmIcon name="film" />题材示例</span>
      <span className={styles.posterTitle}>雨夜来信</span>
      <span className={styles.caption}>心理悬疑 / 60 秒</span>
      <span className={styles.sampleAction}><i><FilmIcon name="play" size={22} /></i><span>查看示例分镜</span></span>
    </button>
    <dialog ref={dialog} className={styles.preview} aria-label="雨夜来信示例分镜">
      <img alt={second ? "苏念扳下车门内把手" : "雨夜，苏念手握来信站在车站"} src={second ? "/design/auto-film/rain-cabin.webp" : "/design/auto-film/rain-letter.webp"} />
      <div><span>雨夜来信 · {second ? "2" : "1"}/2</span>
        <button type="button" onClick={() => setSecond(!second)}>{second ? "上一镜" : "下一镜"}</button>
        <button type="button" onClick={() => dialog.current?.close()}>关闭</button></div>
    </dialog>
  </>;
}
