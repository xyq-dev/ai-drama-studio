"use client";

import { useEffect, useRef, useState } from "react";
import {
  AUTO_CREATION_MAX_REVISION_ROUNDS,
  autoCreationNormalCalls,
  autoCreationWorstCalls,
  type WritingQuotaSettings,
  type WritingQuotaView,
} from "@ai-drama/contracts";
import { formatShanghai } from "../lib/admin-directory-date";
import { AdminApiError, createAdminModelsClient } from "../lib/admin-models-client";
import { AiModelsHeader } from "./ai-models-header";
import { AdminFrame, AdminGateView, useOperatorGate } from "./admin-access";
import s from "./admin-writing-quota.module.css";

const rounds = AUTO_CREATION_MAX_REVISION_ROUNDS;
const minimum = autoCreationNormalCalls(1);
const thresholds = [70, 80, 90, 95] as const;
const kindLabels: Record<string, string> = {
  auto_creation: "自动创作",
  title_writing: "标题创作",
  writing_candidate: "编剧候选",
  series_writing: "多集编剧",
  vimax_planning: "故事策划",
};

const icons = {
  history: <path d="M3 11a9 9 0 1 1 1 6M3 4v7h6M12 7v5l3 2" />,
  fixed: <><path d="M4 6h16M4 12h16M4 18h16" /><rect fill="white" x="7" y="4" width="4" height="4" rx="1" /><rect x="14" fill="white" y="10" width="4" height="4" rx="1" /><rect x="6" y="16" width="4" height="4" rx="1" fill="white" /></>,
  unlimited: <path d="M12 12C9.4 8.4 8.4 6.8 6 6.8a5.2 5.2 0 0 0 0 10.4c2.4 0 3.6-1.7 6-5.2s3.6-5.2 6-5.2a5.2 5.2 0 1 1 0 10.4c-2.4 0-3.6-1.7-6-5.2Z" />,
  warn: <path d="M10.3 4.4a2 2 0 0 1 3.4 0l8 13.6a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3ZM12 9v4.5M12 17v.1" />,
  info: <><circle cx="12" cy="12" r="9.3" /><path d="M12 11v5M12 7.7v.1" /></>,
  clock: <><circle cx="12" cy="12" r="9.3" /><path d="M12 6.5V12l3.5 2" /></>,
  screen: <><rect x="2" y="4" width="20" height="13.5" rx="2" /><path d="M8 21h8M12 18v3" /></>,
  ok: <><circle cx="12" cy="12" r="9.4" /><path d="m8.3 12.5 2.3 2.2 5.2-5.3" /></>,
  shield: <path d="m12 2 8 3v6c0 6-4.5 9-8 11-3.5-2-8-5-8-11V5Zm-3.3 10 2.1 2.1 4.6-4.6" />,
};

function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg className={s.ico} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      {icons[name]}
    </svg>
  );
}

function numberValue(value: string, max: number) {
  return /^[1-9]\d*$/.test(value) && Number(value) <= max ? Number(value) : null;
}

function Stepper({ id, label, value, max, onChange }: {
  id: string; label: string; value: string; max: number; onChange: (next: string) => void;
}) {
  const n = numberValue(value, max);
  return (
    <div className={`${s.num} ${max === 10 ? s.smallstep : ""} ${n === null ? s.bad : ""}`}>
      <button type="button" aria-label={`减少${label}`} disabled={n === null || n <= 1}
        onClick={() => n && onChange(String(n - 1))}>−</button>
      <input id={id} inputMode="numeric" spellCheck={false} value={value} onChange={event => onChange(event.target.value)}
        aria-invalid={n === null} aria-describedby={n === null ? id + "Error" : undefined} />
      <button type="button" aria-label={`增加${label}`} disabled={n === null || n >= max}
        onClick={() => n && onChange(String(n + 1))}>+</button>
    </div>
  );
}

// Don't advertise a retry time earlier than the first eligible instant.
function retryTime(at: string) {
  return formatShanghai(new Date(Math.ceil(Date.parse(at) / 60_000) * 60_000).toISOString(), "short");
}

function summary(value: WritingQuotaSettings) {
  const unlimited = value.mode === "unlimited";
  const warn = value.warningPercent === null ? "预警关闭" : `预警 ${value.warningPercent}%`;
  return `${unlimited ? "无限次" : value.maxCallsPerDay + " 次"} · 并发 ${value.maxActiveRuns} 个 · ${unlimited ? "比例预警暂停" : warn}`;
}

function Details({ type, view: { history, usage }, close }: {
  type: "usage" | "history"; view: WritingQuotaView; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} className={s.details} aria-labelledby="quotaDetails" onClose={close}
      onClick={e => {
        if (e.target !== e.currentTarget) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.currentTarget.close();
      }}>
      <div className={s.row}>
        <h2 id="quotaDetails">{type === "usage" ? "编剧用量明细" : "额度修改记录"}</h2>
        <button type="button" aria-label="关闭" onClick={() => ref.current?.close()}>×</button>
      </div>
      {type === "usage" ? <>
        <p>最近 24 小时 · 共 {usage.used} 次 · 正在运行 {usage.activeRuns} 个任务</p>
        {usage.used === 0 ? <p>暂无调用记录。</p> : <ul>
          {usage.breakdown.filter(row => row.count > 0).map(row =>
            <li key={row.kind} className={s.detailItem}>
              <span>{kindLabels[row.kind] ?? row.kind}</span><b>{row.count} 次</b>
            </li>)}
        </ul>}
        <h3>额度如何恢复？</h3>
        <p>每次调用满 24 小时后单独移出统计。用量统计不等同于扣费记录。</p>
        <a className={s.link} href="/admin/usage">查看调用记录</a>
      </> : history.length === 0 ? <p>暂无修改记录。</p> : <>
        <p>最近 {history.length} 条修改 · 北京时间</p>
        <ul>{history.map(row => <li className={s.detailItem} key={row.revision}>
          <div><b>{formatShanghai(row.at, "full")} · {row.actor}</b>
            <small>原设置 · {summary(row.before)}</small><small>新设置 · {summary(row.after)}</small>
          </div>
        </li>)}</ul>
      </>}
    </dialog>
  );
}

// Current use always reflects the saved policy. Only the creator preview uses the draft.
function Usage({ view: { settings, usage }, open }: { view: WritingQuotaView; open: () => void }) {
  const { used, nextReleaseAt, nextReleaseCount, asOf } = usage;
  const { mode, maxCallsPerDay: limit, warningPercent } = settings;
  const unlimited = mode === "unlimited";
  const remaining = Math.max(0, limit - used);
  const percent = used * 100 / limit;
  const low = remaining < minimum;
  const warn = !unlimited && (low || (warningPercent !== null && percent >= warningPercent));
  const label = unlimited ? "无限次" : low ? "额度不足" : warn ? "用量预警" : "额度充足";
  const formatCount = (count: number) => unlimited ? "无限次" : <><b>{count}</b> 次</>;
  return (
    <section className={`${s.panel} ${s.usage}`} aria-label="当前用量">
      <div className={s.colhead}><h3>最近 24 小时用量</h3><span className={`${s.tag} ${warn ? s.warn : s.ok}`}>{label}</span></div>
      <p className={s.subline}>按当前设置滚动统计</p>
      <div className={s.stats}>
        <div className={s.donut} aria-hidden="true">
          <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="44" /><circle className={s.bar} pathLength="100" cx="50" cy="50" r="44"
            strokeDasharray={`${unlimited ? 100 : Math.min(100, percent)} 100`} style={{stroke: unlimited ? "#a3b6ff" : warn ? "#f59b24" : undefined}} /></svg>
          <div className={s.ringText}>
            <b style={{fontSize: unlimited ? 40 : percent >= 1000 ? 19 : undefined}}>
              {unlimited ? "∞" : (percent < 100 ? Math.min(99, Math.round(percent)) : Math.round(percent)) + "%"}
            </b>
            <span>{unlimited ? "无限次" : "已使用"}</span>
          </div>
        </div>
        <dl>
          <div><dt>调用上限</dt><dd>{formatCount(limit)}</dd></div>
          <div><dt>已用次数</dt><dd><b>{used}</b> 次</dd></div>
          <div><dt>剩余次数</dt><dd className={warn ? s.warnText : undefined}>{formatCount(remaining)}</dd></div>
        </dl>
      </div>
      <div className={s.recovery}><Icon name="clock" />
        <span>{unlimited ? "持续记录用量，不设工作区次数上限。" :
          used > limit ? `已用量超出新上限 ${used - limit} 次，历史用量保留。` :
          nextReleaseAt ? <>预计 <b>{retryTime(nextReleaseAt)}</b> 恢复 <b>{nextReleaseCount}</b> 次额度</> :
          used === 0 ? "暂无调用，全部额度可用。" : "暂无可预计的恢复时间。"}</span>
      </div>
      <div className={s.minifoot}><small>北京时间 {formatShanghai(asOf, "short")}</small>
        <button type="button" className={s.link} onClick={open}>用量明细 <img src="/design/tailadmin-v2/icon-chevron-right.svg" width={13} height={13} alt="" /></button>
      </div>
    </section>
  );
}

function previewMessage(view: WritingQuotaView, draft: WritingQuotaSettings | null) {
  if (!draft) return { title: "参数待修正", body: "请检查输入的参数。" };
  if (!view.writer) return { title: "暂未配置编剧", body: "请先在功能配置中启用编剧模型。" };
  const { activeRuns, readyAt, used } = view.usage;
  if (activeRuns >= draft.maxActiveRuns && (draft.mode === "unlimited" || draft.maxCallsPerDay - used >= minimum)) return { title: "并发任务已满", body: `正在运行 ${activeRuns} 个任务，请等待任务完成。` };
  const unlimited = draft.mode === "unlimited";
  const remaining = Math.max(0, draft.maxCallsPerDay - used);
  if (!unlimited && remaining < minimum) {
    const showTime = readyAt && view.settings.mode === "fixed" && draft.maxCallsPerDay === view.settings.maxCallsPerDay;
    return { title: "暂时无法开始创作", body: draft.maxCallsPerDay < minimum ?
      `单集至少需要 ${minimum} 次调用，请提高上限。` :
      `启动本集至少需要 ${minimum} 次，还差 ${minimum - remaining} 次。\n` +
      (showTime ? `预计 ${retryTime(readyAt)} 可以重试。` : "请等待额度恢复或联系管理员。") };
  }
  if (!unlimited && remaining < autoCreationWorstCalls(1, rounds)) {
    let supported = 0;
    while (supported < rounds && autoCreationWorstCalls(1, supported + 1) <= remaining) supported++;
    return { title: "可启动，复审额度有限", body: `剩余 ${remaining} 次，` +
      (supported > 0 ? `含自动纠错，预计可完成初审和最多 ${supported} 轮修订复审。`
        : remaining === minimum ? "仅够正常初审，选题重试可能导致初审暂停。" : "足够完成初审，修订复审可能中断。") };
  }
  return { title: "可开始创作", ok: true, body: unlimited ?
    `工作区不限次数。单集最多自动修订并复审 ${rounds} 轮。` :
    `剩余 ${remaining} 次，含自动纠错，预计可完成初审和最多 ${rounds} 轮修订复审。` };
}

function Preview({ view, draft, dirty }: { view: WritingQuotaView; draft: WritingQuotaSettings | null; dirty: boolean }) {
  const { writer } = view;
  const message = previewMessage(view, draft);
  const provider = writer?.provider === "ff-api" ? "FF API" : writer?.provider === "deepseek" ? "DeepSeek" : writer?.provider;
  return (
    <section className={`${s.panel} ${s.preview}`} aria-label="创作台提示预览">
      <div className={s.colhead}><h3 className={s.inline}><Icon name="screen" />创作台预览</h3><span className={s.note}>{dirty ? "保存后效果" : "当前设置"}</span></div>
      <div className={s.stage}>
        <div className={s.ff} aria-hidden="true">{provider?.slice(0, 2).toUpperCase() || "—"}</div>
        <div><b>{writer ? `${provider} · ${writer.model}` : "未选择编剧模型"}</b><small>单集 60 秒 · 自动修订和复审已开启</small></div>
      </div>
      <div className={`${s.notice} ${message.ok ? s.ok : s.warm}`} aria-live="polite">
        <Icon name={message.ok ? "ok" : "warn"} />
        <div><b>{message.title}</b><div className={s.previewText}>{message.body}</div></div>
      </div>
      <div className={s.cost}><Icon name="shield" />任务预算以提交时设置为准 · 按实际调用计费</div>
    </section>
  );
}

function inputState(value: WritingQuotaSettings) {
  return {
    mode: value.mode, limit: String(value.maxCallsPerDay), active: String(value.maxActiveRuns),
    alerts: value.warningPercent !== null, percent: value.warningPercent ?? 80,
  };
}

function QuotaEditor({ initial }: { initial: WritingQuotaView }) {
  const [view, setView] = useState(initial);
  const [form, setForm] = useState(() => inputState(initial.settings));
  const [detail, setDetail] = useState<"usage" | "history" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const { settings, usage } = view;
  const unlimited = form.mode === "unlimited";
  const cap = unlimited ? settings.maxCallsPerDay : numberValue(form.limit, 500);
  const active = numberValue(form.active, 10);
  const warningPercent = unlimited ? settings.warningPercent : form.alerts ? form.percent : null;
  const dirty = form.mode !== settings.mode || cap !== settings.maxCallsPerDay ||
    active !== settings.maxActiveRuns || warningPercent !== settings.warningPercent;
  const draft = cap && active ? {mode: form.mode, maxActiveRuns: active, maxCallsPerDay: cap, warningPercent} : null;
  const impact = !draft ? "请修正参数后再保存。" : !dirty ? "单任务默认不限次数，可在创作台另设上限。调整工作区额度不会重置用量。" :
    `保存后，工作区${unlimited ? "不限次数" : "每 24 小时可调用 " + cap + " 次"}，最多同时运行 ${active} 个任务。` +
    (unlimited ? "已设置的单任务上限仍然生效。" : draft.maxCallsPerDay < usage.used ? "已用次数超过新上限，新任务将暂停。" :
    `按当前用量还可调用 ${draft.maxCallsPerDay - usage.used} 次。`);

  function edit(patch: Partial<typeof form>) {
    setForm(current => ({...current, ...patch}));
    setMessage("");
  }

  async function update(save: boolean) {
    if (busy || (save && (!draft || !dirty || error))) return;
    setBusy(true);
    setMessage("");
    try {
      const api = createAdminModelsClient();
      const result = save && draft
        ? await api.saveWritingQuota({...draft, expectedRevision: view.revision})
        : await api.writingQuota();
      setView(result);
      setForm(inputState(result.settings));
      setMessage(save ? "额度设置已保存" : "已读取最新设置");
      setError("");
    } catch (e) {
      const status = e instanceof AdminApiError ? e.status : 0;
      setError(status === 409 ? "设置已被其他管理员修改，请重新读取后再编辑。" :
        status === 403 || status === 401 ? "当前账号没有配置权限或登录已过期。" :
        !save ? "读取设置失败，请稍后重试。" : "未能确认保存结果，请重新读取当前设置。");
    } finally { setBusy(false); }
  }

  return (
    <div className={s.quota}>
      <AiModelsHeader current="quota" action={
        <button type="button" className={`${s.linebtn} ${s.history}`} onClick={() => setDetail("history")}><Icon name="history" />修改记录</button>
      } />
      <div className={s.grid}>
        <form className={`${s.panel} ${s.settings}`} autoComplete="off" noValidate
          onSubmit={event => {event.preventDefault(); void update(true);}}>
          <header>
            <div className={s.colhead}><h2>编剧调用额度</h2><span className={s.tag}>{dirty ? "尚未保存" : "工作区共享"}</span></div>
            <p>同一工作区的编剧任务共用额度，切换模型不会重置用量。</p>
          </header>
          <fieldset disabled={busy} className={s.body}>
            <fieldset>
              <legend>额度模式</legend>
              <div className={s.choices}>
                {(["fixed", "unlimited"] as const).map(mode => {
                  const title = mode === "fixed" ? "自定义上限" : "无限次";
                  return <label className={s.pick} key={mode}>
                    <Icon name={mode} />
                    <span><b>{title}</b><small>{mode === "fixed" ? "按最近 24 小时计数" : "不限制累计次数"}</small></span>
                    <input type="radio" name="mode" value={mode} aria-label={title} checked={mode === form.mode} onChange={() => edit({mode})} />
                  </label>;
                })}
              </div>
            </fieldset>
            <div className={s.cap}>
              {unlimited ? <div className={`${s.notice} ${s.warm}`}>
                <Icon name="warn" /><span><b>模型调用仍会产生费用。</b><br />仅取消工作区的 24 小时编剧次数上限。继续记录用量，会员规则和供应商限额仍然生效。</span>
              </div> : <>
                <label className={s.label} htmlFor="limit">24 小时调用上限<span>1–500 次</span></label>
                <div className={s.counter}>
                  <Stepper id="limit" label="调用上限" value={form.limit} max={500} onChange={limit => edit({limit})} />
                  <div className={s.presets}>
                    {[30, 100, 300, 500].map(n => <button type="button" key={n} aria-pressed={cap === n} onClick={() => edit({limit: String(n)})}>{n} 次</button>)}
                  </div>
                </div>
                {cap === null && <p className={s.err} id="limitError">请输入 1 至 500 的整数。如需取消上限，请选择「无限次」。</p>}
              </>}
            </div>
            <div className={`${s.row} ${s.setting}`}>
              <div><label className={s.label} htmlFor="concurrent">最大并发任务数</label><p>同时运行的编剧任务，限 1–10 个。</p></div>
              <Stepper id="concurrent" label="并发任务" value={form.active} max={10} onChange={value => edit({active: value})} />
            </div>
            {active === null && <p className={s.err} id="concurrentError">请输入 1 至 10 的整数。</p>}
            <div className={`${s.row} ${s.setting}`}>
              <div><span className={s.label} id="warningLabel">额度预警</span>
                <p id="alertHelp">{unlimited ? "无限次模式下暂停比例预警，切回限额后恢复。" :
                  form.alerts ? "用量达到阈值时，在后台提醒管理员。" : "已关闭预警，用量仍会正常统计。"}</p>
              </div>
              {!unlimited && <div className={`${s.inline} ${s.toggle}`}>
                <select aria-label="预警比例" value={form.percent} disabled={!form.alerts}
                  onChange={event => edit({percent: thresholds.find(p => p === Number(event.target.value)) ?? form.percent})}>
                  {thresholds.map(p => <option key={p} value={p}>{p}%</option>)}
                </select>
                <input type="checkbox" role="switch" aria-labelledby="warningLabel" aria-describedby="alertHelp"
                  checked={form.alerts} onChange={event => edit({alerts:event.target.checked})} />
              </div>}
            </div>
            <div className={`${s.notice} ${!draft || (!unlimited && draft.maxCallsPerDay < usage.used) ? s.warm : ""}`} aria-live="polite">
              <Icon name="info"/><span>{impact}</span>
            </div>
          </fieldset>
          {error && <div role="alert" className={s.failure}>
            {error} <button type="button" className={s.link} disabled={busy} onClick={() => void update(false)}>
              {dirty ? "放弃修改并重新读取" : "重新读取"}
            </button>
          </div>}
          <footer className={s.saver}>
            <small role="status">{message || "保存后立即生效"}</small>
            <button type="button" className={s.linebtn} disabled={busy || !dirty} onClick={() => {
              setForm(inputState(settings)); setMessage("已撤销未保存的修改");
            }}>撤销修改</button>
            <button type="submit" className={s.primary} disabled={busy || !dirty || !draft || !!error}>
              {busy ? "处理中…" : unlimited && settings.mode !== "unlimited" ? "保存并启用无限次" : "保存设置"}
            </button>
          </footer>
        </form>
        <div className={s.right}>
          <Usage view={view} open={() => setDetail("usage")} />
          <Preview view={view} draft={draft} dirty={dirty} />
        </div>
      </div>
      {detail && <Details type={detail} view={view} close={() => setDetail(null)} />}
    </div>
  );
}

export function AdminWritingQuota() {
  const { gate, reload } = useOperatorGate();
  const [result, setResult] = useState<WritingQuotaView | "loading" | "forbidden" | "failed">("loading");
  useEffect(() => {
    if (gate !== "ready") return;
    let live = true;
    setResult("loading");
    createAdminModelsClient().writingQuota().then(view => {
      if (live) setResult(view);
    }).catch(error => {
      if (live) setResult(error instanceof AdminApiError && [401,403].includes(error.status) ? "forbidden" : "failed");
    });
    return () => { live = false; };
  }, [gate]);
  return (
    <AdminFrame>
      {gate === "ready" && typeof result === "object" ? <QuotaEditor initial={result} /> : <>
        <AiModelsHeader current="quota" />
        <AdminGateView gate={gate !== "ready" ? gate : typeof result === "string" ? result : "loading"} onRetry={reload} />
      </>}
    </AdminFrame>
  );
}
