"use client";

import { useEffect, useState } from "react";
import {
  AUTO_CREATION_PROMPT_V23, autoCreationHardCap, autoCreationNormalCalls,
  FILM_STAGE_LABELS,
  FILM_REUSABLE_KINDS,
  filmPolicySchema,
  filmProductionStartSchema,
  filmSettingsSchema,
  type FilmEntryMode,
  type FilmProductionOptions,
  type FilmProductionRun,
  type FilmProductionStart,
} from "@ai-drama/contracts";
import styles from "./film-production.module.css";

export function emptyFilmStart(): FilmProductionStart {
  return { entry: "idea", idea: "", sourceArtifacts: [], scope: { episodeNos: [], sceneIds: [], shotIds: [] }, settings: filmSettingsSchema.parse({}), policy: filmPolicySchema.parse({ maxCalls: 40 }) };
}
const MODES: Array<{ key: FilmEntryMode; title: string; description: string }> = [
  { key: "idea", title: "一句话创作", description: "从想法自动推进" },
  { key: "script", title: "已有完整剧本", description: "保留原稿，进入制作" },
  { key: "continue", title: "继续已有成果", description: "从有效版本接力" },
  { key: "rework", title: "局部优化", description: "只改指定集、场或镜头" },
];
const ASPECT_LABELS = { "9:16": "9:16 竖屏", "16:9": "16:9 横屏", "1:1": "1:1 方形" } as const;

/** Hidden fields from another entry must never become sources for this start, including restored old drafts. */
function activeStartInput(value: FilmProductionStart): FilmProductionStart {
  const next = { ...value };
  if (next.entry !== "script") delete next.authorScript;
  if (next.entry !== "continue" && next.entry !== "rework") {
    delete next.sourceRunId;
    next.sourceArtifacts = [];
  }
  return next;
}

export function FilmProductionStartForm({ value, onChange, onStart, options, sourceRun, busy, onCancel, writer, startBlocked }: {
  value: FilmProductionStart;
  onChange: (next: FilmProductionStart) => void;
  onStart: (input: FilmProductionStart) => Promise<void>;
  options: FilmProductionOptions | null;
  sourceRun: FilmProductionRun | null;
  busy: boolean;
  onCancel?: () => void;
  writer?: { name: string; maxRounds: number };
  startBlocked?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [rights, setRights] = useState(false);
  const [budgetMode, setBudgetMode] = useState<"amount" | "calls">(value.policy.allowUnpricedCalls && !value.policy.maximumAmount ? "calls" : "amount");
  useEffect(() => { if (value.policy.allowUnpricedCalls && !value.policy.maximumAmount) setBudgetMode("calls"); }, [value.policy.allowUnpricedCalls, value.policy.maximumAmount]);
  const writing = writer && value.entry === "idea" ? writer : null;
  const ready = !startBlocked && (!!writing || (options?.enabled && options.storageReady && options.executorReady && !options.blockers.length));
  const calls = writing && Number.isInteger(value.settings.episodeCount) && value.settings.episodeCount >= 1 && value.settings.episodeCount <= 6
    ? { normal: autoCreationNormalCalls(value.settings.episodeCount),
      // The legacy writer on this form has no capability negotiation and always uses its numeric policy.
      cap: autoCreationHardCap(value.settings.episodeCount, Math.min(value.policy.maxRevisionRounds, writing.maxRounds), AUTO_CREATION_PROMPT_V23) } : null;
  const supportedAspects = options?.supportedAspectRatios ?? [];
  const aspectSupported = supportedAspects.includes(value.settings.aspectRatio);
  const needsSources = value.entry === "continue" || value.entry === "rework";
  const knownSource = needsSources && sourceRun && (!value.sourceRunId || value.sourceRunId === sourceRun.id) ? sourceRun : null;
  const parsedSourceSettings = knownSource ? filmSettingsSchema.safeParse(knownSource.input.settings) : null;
  const parsedSourceWorld = knownSource ? filmPolicySchema.shape.includeWorldbuilding.safeParse(knownSource.input.policy.includeWorldbuilding) : null;
  const inherited = parsedSourceSettings?.success && parsedSourceWorld?.success
    ? { settings: parsedSourceSettings.data, includeWorldbuilding: parsedSourceWorld.data } : null;
  const parsedSettings = filmSettingsSchema.safeParse(value.settings);
  const parsedWorld = filmPolicySchema.shape.includeWorldbuilding.safeParse(value.policy.includeWorldbuilding);
  // Schema normalization fixes defaults and key order before comparing the frozen creative settings.
  const inheritanceBlocked = needsSources && (!inherited || !parsedSettings.success || !parsedWorld.success
    || JSON.stringify(parsedSettings.data) !== JSON.stringify(inherited.settings) || parsedWorld.data !== inherited.includeWorldbuilding);
  const settingDiffers = (key: keyof FilmProductionStart["settings"]) => !!inherited && value.settings[key] !== inherited.settings[key];
  const worldDiffers = !!inherited && (!parsedWorld.success || parsedWorld.data !== inherited.includeWorldbuilding);
  const aspectError = options && !aspectSupported ? supportedAspects.length
    ? `当前自动制作支持 ${supportedAspects.map(ratio => ASPECT_LABELS[ratio]).join("、")}，${!needsSources ? "请改选。" : inherited && supportedAspects.includes(inherited.settings.aspectRatio) ? "请沿用来源创作设置。" : "请从想法或原稿新建。"}`
    : "暂无可用画幅，请稍后重新读取配置。" : null;
  const sources = sourceRun?.artifacts.filter((a) => (FILM_REUSABLE_KINDS as readonly string[]).includes(a.kind) && a.current && !a.stale && (a.acceptance === "policy_accepted" || a.acceptance === "human_approved")) ?? [];
  const update = (part: Partial<FilmProductionStart>) => { onChange(activeStartInput({ ...value, ...part })); setError(null); setAccepted(false); };
  function changeEntry(entry: FilmEntryMode) {
    if (entry === value.entry) return;
    setRights(false);
    update({ entry, authorScript: undefined,
      sourceRunId: undefined, sourceArtifacts: [], scope: { episodeNos: [], sceneIds: [], shotIds: [] } });
  }
  const setting = (part: Partial<FilmProductionStart["settings"]>) => update({ settings: { ...value.settings, ...part } });
  const policy = (part: Partial<FilmProductionStart["policy"]>) => update({ policy: { ...value.policy, ...part } });
  function selectSource(id: string, selected: boolean) {
    const artifact = sources.find((a) => a.id === id);
    if (!artifact) return;
    const refs = value.sourceArtifacts.filter((a) => a.artifactId !== id);
    if (selected) refs.push({ artifactId: id, contentHash: artifact.contentHash });
    const selectedArtifacts = sources.filter((a) => refs.some((ref) => ref.artifactId === a.id));
    update({ sourceRunId: sourceRun?.id, sourceArtifacts: refs,
      scope: value.entry === "rework" ? {
        episodeNos: [...new Set(selectedArtifacts.flatMap((a) => a.scope.episodeNos))],
        sceneIds: [...new Set(selectedArtifacts.flatMap((a) => a.scope.sceneIds))],
        shotIds: [...new Set(selectedArtifacts.flatMap((a) => a.scope.shotIds))],
      } : { episodeNos: [], sceneIds: [], shotIds: [] } });
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!ready || busy || !aspectSupported || inheritanceBlocked) return;
    const input = activeStartInput(value);
    if (input.entry === "script") input.idea = "";
    const parsed = filmProductionStartSchema.safeParse(input);
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "请检查创作设置。"); return; }
    if (writing && budgetMode !== "calls") { setError("当前编剧服务无法核实单价，请先确认是否按调用次数执行。"); return; }
    if (budgetMode === "amount" && (!value.policy.maximumAmount || !Number.isFinite(Number(value.policy.maximumAmount)) || Number(value.policy.maximumAmount) <= 0)) { setError("请填写本次自动制作的费用上限。"); return; }
    if (budgetMode === "calls" && !value.policy.allowUnpricedCalls) { setError("请明确确认按调用次数执行，费用未知且本次不设金额上限。"); return; }
    if (value.entry === "script" && !rights) { setError("请确认你拥有原稿的使用权限。"); return; }
    if (!accepted) { setError("请确认本次自动制作范围与费用策略。"); return; }
    await onStart(parsed.data);
  }
  return <form className={styles.startLayout} onSubmit={(event) => { void submit(event); }}>
    <section className={`${styles.card} ${styles.startStory}`} aria-labelledby="film-start-title">
      <div className={styles.cardHeader}><div><h2 id="film-start-title">从你的故事开始</h2><p className={styles.muted}>{writing ? "当前可自动生成剧本。视频、配音和合成尚未开启。" : "视频在外部生成并回传，其余按本次策略自动推进。"}</p></div></div>
      <div className={styles.modeGrid} aria-label="创作入口">
        {MODES.map((mode) => <button key={mode.key} type="button" className={styles.mode} aria-pressed={value.entry === mode.key} disabled={busy || (!!options && !options.entryModes.includes(mode.key))}
          onClick={() => changeEntry(mode.key)}>
          <strong>{mode.title}</strong><span>{mode.description}</span>
        </button>)}
      </div>
      <div className={styles.form}>
        {value.entry === "script" ? <>
          <label className={styles.field}>完整作者剧本<textarea rows={8} maxLength={120000} value={value.authorScript ?? ""} disabled={busy} placeholder="粘贴完整原稿。系统保留正文，检查制作缺项后继续。" onChange={(event) => update({ authorScript: event.target.value })} /></label>
          <label className={styles.check}><input type="checkbox" checked={rights} onChange={(event) => setRights(event.target.checked)} disabled={busy} />我拥有此剧本的使用权限，允许用于本作品制作。</label>
        </> : <label className={styles.field}>{value.entry === "idea" ? "故事想法" : "本次目标"}<textarea rows={5} maxLength={12000} value={value.idea} disabled={busy}
          placeholder={value.entry === "idea" ? "例如：雨夜，便利店店员收到一封写着明天日期的信……" : "说明想继续到哪一步，或指定需要修改的内容。"}
          onChange={(event) => update({ idea: event.target.value })} /></label>}
        {needsSources ? <fieldset className={styles.card} style={{ padding: 16, margin: 0 }}><legend>选用已有成果的确切版本</legend>
          {sources.length ? sources.map((artifact) => <label className={styles.check} key={artifact.id}><input type="checkbox" disabled={busy} checked={value.sourceArtifacts.some((a) => a.artifactId === artifact.id)} onChange={(event) => selectSource(artifact.id, event.target.checked)} />
            <span>{artifact.stage === "postprocess" ? "后期" : FILM_STAGE_LABELS[artifact.stage]} · {artifact.key} · v{artifact.revisionNo}</span>
          </label>) : <p className={styles.muted}>当前没有可采用的制作成果。<a className={styles.textButton} href="/studio">从我的作品中选择</a></p>}
          {value.entry === "rework" ? <p className={`${styles.muted} ${styles.small}`}>修改范围依据所选成果绑定的集、场次和镜头；不会重写范围外的剧情。</p> : null}
        </fieldset> : null}
        {needsSources ? <div className={inheritanceBlocked ? styles.notice : `${styles.muted} ${styles.small}`} aria-label="来源创作设置">
          <p>{!inherited ? "尚未确认来源任务的创作设置，请重新选择已有成果。" : inheritanceBlocked
            ? "当前草稿与来源创作设置不一致。请沿用来源设置，或从想法、原稿新建任务。"
            : "接力与局部优化沿用来源创作设置及世界观开关。"}</p>
          {inherited && inheritanceBlocked ? <button type="button" className={styles.secondary} disabled={busy} onClick={() => update({ settings: { ...inherited.settings }, policy: { ...value.policy, includeWorldbuilding: inherited.includeWorldbuilding } })}>沿用来源创作设置</button> : null}
        </div> : null}
        <div className={styles.fieldRow}>
          <div className={styles.field}><label htmlFor="film-episode-count">集数</label><input id="film-episode-count" type="number" min={1} max={writing ? 6 : 60} value={value.settings.episodeCount} disabled={busy} readOnly={needsSources}
            aria-invalid={settingDiffers("episodeCount") || undefined} aria-describedby={settingDiffers("episodeCount") ? "film-episode-count-note" : undefined}
            onChange={(event) => { if (!needsSources) setting({ episodeCount: Number(event.target.value) }); }} />
            {settingDiffers("episodeCount") ? <small id="film-episode-count-note" style={{ color: "var(--studio-error)" }}>来源为 {inherited!.settings.episodeCount} 集。</small> : null}
          </div>
          <label className={styles.field}>单集目标时长（秒）<input aria-label="单集目标时长（秒）" type="number" min={writing ? 60 : 15} max={writing ? 90 : 600} step={writing ? 30 : 1} value={value.settings.episodeSeconds} disabled={busy} readOnly={needsSources}
            aria-invalid={settingDiffers("episodeSeconds") || undefined} aria-describedby={settingDiffers("episodeSeconds") ? "film-episode-seconds-note" : undefined}
            onChange={(event) => { if (!needsSources) setting({ episodeSeconds: Number(event.target.value) }); }} />
            {settingDiffers("episodeSeconds") ? <small id="film-episode-seconds-note" style={{ color: "var(--studio-error)" }}>来源为 {inherited!.settings.episodeSeconds} 秒。</small> : null}</label>
          <label className={styles.field}>画幅<select aria-label="画幅" value={value.settings.aspectRatio} disabled={busy || needsSources || !supportedAspects.length}
            aria-invalid={!!aspectError || settingDiffers("aspectRatio") || undefined} aria-describedby={aspectError || settingDiffers("aspectRatio") ? "film-aspect-note" : undefined}
            onChange={(event) => { if (!needsSources) setting({ aspectRatio: event.target.value as FilmProductionStart["settings"]["aspectRatio"] }); }}>
            {Object.entries(ASPECT_LABELS).map(([ratio, label]) => <option key={ratio} value={ratio} disabled={!supportedAspects.includes(ratio as FilmProductionStart["settings"]["aspectRatio"])}>{label}</option>)}
          </select>{aspectError || settingDiffers("aspectRatio") ? <small id="film-aspect-note" style={{ color: "var(--studio-error)" }} aria-live="polite">{aspectError ?? `来源为 ${ASPECT_LABELS[inherited!.settings.aspectRatio]}。`}</small> : null}</label>
        </div>
        <label className={styles.field}>视觉风格<input aria-label="视觉风格" value={value.settings.style} maxLength={1000} disabled={busy} readOnly={needsSources}
          aria-invalid={settingDiffers("style") || undefined} aria-describedby={settingDiffers("style") ? "film-style-note" : undefined}
          onChange={(event) => { if (!needsSources) setting({ style: event.target.value }); }} />
          {settingDiffers("style") ? <small id="film-style-note" style={{ color: "var(--studio-error)" }}>与来源视觉风格不一致。</small> : null}</label>
      </div>
    </section>
    <aside className={styles.startAside} aria-label="自动制作策略"><h2>本次自动制作策略</h2><p className={`${styles.muted} ${styles.small}`}>{writing ? `本次仅编剧 · ${writing.name} · 1–6 集，每集 60 或 90 秒。` : "范围和预算在启动时保存，异常时暂停并保留已有成果。"}</p><div className={styles.form}>
        <label className={styles.field}>费用控制方式<select value={budgetMode} disabled={busy} onChange={(event) => { setBudgetMode(event.target.value as "amount" | "calls"); policy({ maximumAmount: undefined, allowUnpricedCalls: false }); }}><option value="amount">按金额上限</option><option value="calls">按调用次数（费用未知）</option></select></label>
        <div className={styles.fieldRow} style={{ gridTemplateColumns: "1fr 1fr" }}>
          {budgetMode === "amount" ? <label className={styles.field}>费用上限<input type="number" inputMode="decimal" min="0.01" step="any" placeholder="输入本次上限" required value={value.policy.maximumAmount ?? ""} disabled={busy} onChange={(event) => policy({ maximumAmount: event.target.value || undefined, allowUnpricedCalls: false })} /></label> : null}
          <label className={styles.field}>计价币种<select value={value.policy.currency} disabled={busy} onChange={(event) => policy({ currency: event.target.value as "CNY" | "USD" })}><option value="CNY">人民币 CNY</option><option value="USD">美元 USD</option></select></label>
          <label className={styles.field}>最多调用次数<input type="number" min={1} max={1000} value={value.policy.maxCalls} disabled={busy} onChange={(event) => policy({ maxCalls: Number(event.target.value) })} /></label>
        </div>
        {budgetMode === "calls" ? <label className={`${styles.check} ${styles.notice}`}><input type="checkbox" checked={value.policy.allowUnpricedCalls} disabled={busy} onChange={(event) => policy({ allowUnpricedCalls: event.target.checked, maximumAmount: undefined })} /><span>我同意按调用次数执行：会产生费用，实际金额未知，本次未设置金额上限。</span></label> : <p className={`${styles.muted} ${styles.small}`}>单次费用无法确认时暂停，不会自动改为按次数执行。</p>}
        {writing ? <p className={styles.notice} role="status">{budgetMode === "amount" ? "编剧服务暂无单价，金额上限无法核实。如接受费用未知，请手动选择按调用次数。" :
          calls ? `通常需要 ${calls.normal} 次，最多调用 ${Math.min(value.policy.maxCalls, calls.cap ?? value.policy.maxCalls)} 次。按账号权限扣除编剧额度。` : "编剧支持 1–6 集。"}</p> : null}
        <fieldset disabled={!!writing} style={{ display: "contents" }}>
        <label className={styles.field}>回传视频的声音处理<select value={value.policy.audioPolicy} disabled={busy} onChange={(event) => policy({ audioPolicy: event.target.value as FilmProductionStart["policy"]["audioPolicy"] })}><option value="replace-dialogue">重新配音，关闭原视频声音</option><option value="preserve-original">保留原视频声音，不重复配音</option></select><small>{value.policy.audioPolicy === "replace-dialogue" ? "配音实际时长不适配镜头时暂停，不截断台词。" : "保留原声与已有内嵌字幕，不自动识别或校准字幕。"}</small></label>
        <label className={styles.check}><input type="checkbox" checked={value.policy.includeWorldbuilding} disabled={busy || needsSources} aria-invalid={worldDiffers || undefined}
          onChange={(event) => { if (!needsSources) policy({ includeWorldbuilding: event.target.checked }); }} /><span>需要独立世界观设定（奇幻、科幻等题材）{worldDiffers ? <small style={{ display: "block", color: "var(--studio-error)" }}>来源已{inherited!.includeWorldbuilding ? "开启" : "关闭"}世界观设定。</small> : null}</span></label>
        <label className={styles.check}><input type="checkbox" checked={value.policy.autoAccept} disabled={busy} onChange={(event) => policy({ autoAccept: event.target.checked })} />在本次范围与预算内，检查通过后自动采用并继续</label>
        <label className={styles.check}><input type="checkbox" checked={value.policy.autoPostprocess} disabled={busy} onChange={(event) => policy({ autoPostprocess: event.target.checked })} />{value.policy.audioPolicy === "replace-dialogue" ? "视频就绪后，自动配音、字幕和合成" : "视频就绪后，保留原声与内嵌字幕并合成"}</label>
        </fieldset>
        <label className={styles.check}><input type="checkbox" checked={accepted} disabled={busy || !ready || !aspectSupported || inheritanceBlocked || (!!writing && (budgetMode !== "calls" || !value.policy.allowUnpricedCalls))} onChange={(event) => setAccepted(event.target.checked)} />
          <span>{writing ? "我确认本次只生成剧本，接受上述调用上限和费用方式。" : "我确认上述范围、音轨策略及费用控制方式。系统不生成视频，出现预算、来源或质量问题时暂停。"}</span>
        </label>
    </div></aside>
    <div className={styles.startActions}>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {!ready ? <div className={styles.notice} role="status"><strong>自动制作暂未就绪</strong><p>{options?.blockers.map((b) => b.message).join("；") || "正在确认服务端配置，暂时不能启动。"}</p></div> : null}
      <div className={styles.actions}><button type="submit" className={styles.primary} disabled={busy || !ready || !aspectSupported || inheritanceBlocked || !accepted || (!!writing && (!value.policy.allowUnpricedCalls || budgetMode !== "calls"))}>{busy ? "正在启动…" : writing ? "生成剧本" : "开始自动制作"}</button>{onCancel ? <button type="button" className={styles.secondary} onClick={onCancel} disabled={busy}>返回当前任务</button> : null}</div>
    </div>
  </form>;
}
