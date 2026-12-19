"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  BAILIAN_PRICE_FEN_PER_TEN_THOUSAND, BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL,
  bailianBillableCharacters, bailianPriceLabel, isBailianPlanKey, isBailianWorkspaceId,
  type BailianTtsAdminView as View,
} from "@ai-drama/contracts";
import { SAVED_SECRET_MASK } from "../lib/ai-model-vendors";
import { BailianAdminError, bailianAdmin } from "../lib/bailian-tts-admin";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BoardIcon } from "./board-navigation";
import channel from "./ai-model-vendors.module.css";
import feature from "./feature-config.module.css";
import s from "./bailian-tts-admin.module.css";

type Surface = "channel" | "feature";
const KEY_PAGE = "/admin/ai-models?channel=bailian-tts";
const FEATURE_PAGE = "/admin/features?feature=bailian-tts";
const CONSOLE = "https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key";
const UNCERTAIN = "上次试音可能已计费。请先核对百炼账单，重新试音可能重复收费。";
const PLAN = "请使用按量付费密钥，不支持 Token Plan。";
const WORKSPACE = "请填写北京地域的业务空间 ID，不含网址或空格。";
const PRODUCTION = "服务器尚未授权生产环境配音，暂时无法试音或启用。";

const errors: Record<string, string> = {
  BAILIAN_DIRECTORY_REJECTED: "百炼拒绝连接，请核对业务空间、密钥及目录权限。",
  BAILIAN_DIRECTORY_UNAVAILABLE: "暂时无法连接百炼模型目录，请稍后再试。",
  BAILIAN_SPEECH_UNKNOWN: UNCERTAIN,
  BAILIAN_SPEECH_REJECTED: "百炼拒绝试音，请核对业务空间、密钥和语音模型权限。",
  BAILIAN_SPEECH_BUSY: "正在生成其他录音，请稍后再试。",
  BAILIAN_SPEECH_DUPLICATE: "试音已提交，请核对账单，未重复提交。",
  BAILIAN_SPEECH_LIMIT: "近 24 小时调用次数已达上限。",
  BAILIAN_QUOTA_UNAVAILABLE: "无法核验配音额度，未提交试音。",
  BAILIAN_TRIAL_REQUIRED: "请先完成模型试音，再启用配音。",
  BAILIAN_PRODUCTION_BLOCKED: PRODUCTION,
  BAILIAN_DISABLE_FIRST: "请先停用配音，再重新试音。",
  ADMIN_CONFIG_STORAGE_UNAVAILABLE: "安全存储不可用，请检查后台配置。",
  ADMIN_CONFIG_BAILIAN_PLAN_KEY: PLAN,
  ADMIN_CONFIG_BAILIAN_WORKSPACE_FORMAT: WORKSPACE,
  ADMIN_CONFIG_INVALID: "请核对配置后再提交。",
  ADMIN_CONFIG_CONFLICT: "配置已变更，请重新读取后再操作。",
  ADMIN_NOT_CONFIGURED: "模型管理未开启，请联系平台管理员。",
};

function errorText(error: unknown, trial = false) {
  if (error instanceof BailianAdminError) {
    if (Object.hasOwn(errors, error.code)) return errors[error.code]!;
    if (error.status === 403) return "权限或登录状态已变更，请刷新页面。";
  }
  return trial ? UNCERTAIN : "操作未完成，请重新读取配置。";
}

function status(view: View) {
  if (view.enabled) return "已启用";
  if (!view.keyConfigured) return "待配置";
  if (!view.productionAllowed) return "待授权";
  return { passed: "已停用", failed: "试音失败", unknown: "待核对", untested: "待试音" }[view.verification];
}

function Mark({ surface }: { surface: Surface }) {
  return surface === "channel"
    ? <span className={s.mark} aria-hidden="true">百</span>
    : <span className={s.mic} aria-hidden="true"><BoardIcon name="mic" size={21} /></span>;
}

/** Separate from writing providers. Only mounted for an explicitly identified platform administrator. */
export type SpeechConnection = {
  view?: View; label: string; failed: boolean; issue: boolean; click: () => void;
};

export function BailianTtsRow({ surface, children }: {
  surface: Surface; children?: (connection: SpeechConnection) => ReactNode;
}) {
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(() => typeof window !== "undefined"
    && new URLSearchParams(window.location.search).get(surface) === "bailian-tts");
  const epoch = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++epoch.current;
    setFailed(false);
    setView(undefined);
    try {
      const data = await bailianAdmin.read();
      if (epoch.current === token) setView(data);
    } catch {
      if (epoch.current === token) setFailed(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) void refresh(); };
    window.addEventListener("pageshow", restore);
    return () => { epoch.current++; window.removeEventListener("pageshow", restore); };
  }, [refresh]);

  const label = failed ? "读取失败" : view ? status(view) : "正在读取…";
  const issue = failed || view?.verification === "failed" || view?.verification === "unknown";
  const click = () => failed ? void refresh() : setOpen(true);
  const close = () => {
    setOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get(surface) === "bailian-tts") {
      url.searchParams.delete(surface);
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
  };
  return <>
    {children ? children({ view, label, failed, issue, click }) : surface === "channel" ? (
      <li className={channel.row} data-channel="bailian-tts">
        <div className={channel.vendorCell}>
          <Mark surface={surface} />
          <div><strong>阿里云百炼</strong><small>官方直连</small></div>
        </div>
        <div className={channel.uses}>AI 配音</div>
        <div className={channel.badgeWrap}>
          <span className={channel.badge} role="status"
            data-outcome={issue ? "failed" : view?.enabled ? "listed" : view?.keyConfigured ? "saved" : undefined}>{label}</span>
        </div>
        <button type="button" className={channel.rowAction} disabled={!failed && !view} onClick={click}>
          {failed ? "重新读取" : "接入设置"}
        </button>
      </li>
    ) : (
      <div role="row" className={feature.bindingRow} data-feature="bailian-tts">
        <div role="rowheader" className={feature.purpose}>
          <span className={feature.glyph}><Mark surface={surface} /></span>
          <div><strong>AI 配音</strong><small>音色推荐与一键配音</small></div>
        </div>
        <span className={feature.channel} role="cell">阿里云百炼</span>
        <span className={feature.modelId} role="cell">{BAILIAN_TTS_MODEL}</span>
        <span className={feature.bindingStatus} role="cell">
          <span className={feature.status} data-state={issue ? "unavailable" : view?.enabled ? "active" : view?.keyConfigured ? "draft" : "idle"}>{label}</span>
        </span>
        <div className={feature.configure} role="cell">
          <button type="button" aria-label={failed ? "重新读取 AI 配音" : "配置 AI 配音"} disabled={!failed && !view} onClick={click}>
            {failed ? "重试" : "配置"} <BoardIcon name="right" size={13} />
          </button>
        </div>
      </div>
    )}
    {open && view && <Dialog surface={surface} view={view} update={setView} reload={refresh} close={close} />}
  </>;
}

type Action = "check" | "save" | "settings" | "activation" | "trial";
type Props = { surface: Surface; view: View; update: (data: View) => void; close: () => void; reload: () => void };

function Dialog({ surface, view, update, close, reload }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const locked = useRef(false);
  const [busy, setBusy] = useState<Action>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const credentials = surface === "channel";
  const title = credentials ? "百炼接入设置" : confirm ? "确认生成试音" : "AI 配音配置";
  const dismiss = () => {
    if (locked.current) return;
    if (confirm) setConfirm(false);
    else close();
  };
  useModalKeyboard(true, panel, dismiss);
  useEffect(() => {
    const trigger = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  useEffect(() => {
    panel.current?.querySelector("button")?.focus();
  }, [confirm]);
  function clearFeedback() {
    setNotice("");
    setError("");
  }
  async function act(action: Action, work: () => Promise<void>) {
    if (locked.current || stale) return;
    locked.current = true;
    setBusy(action);
    clearFeedback();
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause, action === "trial"));
      if (cause instanceof BailianAdminError && cause.code === "ADMIN_CONFIG_CONFLICT") setStale(true);
    } finally {
      if (action === "trial") {
        try {
          const next = await bailianAdmin.read();
          update(next);
          // Trial updates verification. Do not let a different administrator's settings
          // be overwritten by the old form with a newly fetched revision.
          if (next.maxCallsPerDay !== view.maxCallsPerDay || next.generationEnabled !== view.generationEnabled
            || next.recommendationEnabled !== view.recommendationEnabled || next.workspaceId !== view.workspaceId) {
            setStale(true);
            setError(errors.ADMIN_CONFIG_CONFLICT!);
          }
        } catch { setStale(true); setError("未能读取试音结果，请核对账单并重新读取。"); }
        setConfirm(false);
      }
      locked.current = false;
      setBusy(undefined);
    }
  }
  const form = {
    view, update, busy, act, clearFeedback, setNotice, blocked: stale || !!busy,
    feedback: <>
      {error && <p className={s.error} role="alert">{error}</p>}
      {!credentials && view.verification === "unknown" && !busy && error !== UNCERTAIN &&
        <p role="status" className={s.warning}>{UNCERTAIN}</p>}
      {notice && <p className={s.success} role="status">{notice}</p>}
      {stale && <button type="button" className={s.secondary} onClick={reload}>重新读取</button>}
    </>,
  };
  return createPortal(
    <div className={s.backdrop}>
      <div role="dialog" aria-modal="true" aria-label={title} className={s.dialog} ref={panel}>
        <header className={s.header}>
          <Mark surface={surface} />
          <h2>{title}</h2>
          <button type="button" className={s.close} disabled={!!busy} onClick={dismiss} aria-label="关闭">
            <img alt="" width={24} height={24} src="/design/tailadmin-v2/icon-x.svg" />
          </button>
        </header>
        {credentials ? <Credentials {...form} /> : <VoiceSettings {...form} confirm={confirm} setConfirm={setConfirm} />}
      </div>
    </div>,
    document.body,
  );
}

interface FormProps {
  view: View;
  update: (data: View) => void;
  busy?: Action;
  blocked: boolean;
  feedback: React.ReactNode;
  act: (action: Action, work: () => Promise<void>) => Promise<void>;
  clearFeedback: () => void;
  setNotice: (message: string) => void;
}

function Credentials({ view, update, act, busy, blocked, feedback, clearFeedback, setNotice }: FormProps) {
  const key = useRef<HTMLInputElement>(null);
  const [workspace, setWorkspace] = useState(view.workspaceId);
  const [replacing, setReplacing] = useState(false);
  const [invalid, setInvalid] = useState<{ workspace?: string; key?: string }>({});
  const dirty = replacing || workspace.trim() !== view.workspaceId;
  function changed() {
    clearFeedback();
    setInvalid({});
  }
  function submit(check: boolean) {
    const workspaceId = workspace.trim();
    const apiKey = key.current?.value.trim() ?? "";
    const workspaceIssue = !isBailianWorkspaceId(workspaceId) || workspaceId.startsWith("sk-") || (apiKey && workspaceId.includes(apiKey.toLowerCase()));
    const keyIssue = !apiKey && !view.keyConfigured ? "请填写百炼按量付费 API Key。"
      : isBailianPlanKey(apiKey.toLowerCase()) ? PLAN
      : apiKey && (!/^[!-~]{8,512}$/.test(apiKey) || /^\*+$/.test(apiKey)) ? "请粘贴完整的 API Key，不能包含空格。" : "";
    clearFeedback();
    setInvalid({ workspace: workspaceIssue ? WORKSPACE : "", key: keyIssue });
    if (workspaceIssue || keyIssue) return;
    const input = { revision: view.revision, workspaceId, ...(apiKey && { apiKey }) };
    void act(check ? "check" : "save", async () => {
      if (check) {
        await bailianAdmin.check(input);
        setNotice("模型目录连接正常。语音合成需单独试音。");
      } else {
        const next = await bailianAdmin.saveCredentials(input);
        if (key.current) key.current.value = "";
        setReplacing(false);
        setWorkspace(next.workspaceId);
        update(next);
        setNotice("密钥已保存。");
      }
    });
  }

  return <>
    <div className={s.body}>
      <div className={s.region}><span>服务地域</span><strong>华北 2（北京）</strong></div>
      <label className={s.field}>
        业务空间 ID
        <input value={workspace} autoComplete="off" placeholder="填写北京业务空间 ID" disabled={blocked}
          aria-invalid={!!invalid.workspace} onChange={event => { changed(); setWorkspace(event.target.value); }} />
      </label>
      {invalid.workspace && <p role="alert" className={s.error}>{invalid.workspace}</p>}
      <div className={s.field}>
        <div className={s.line}>
          <label htmlFor="bailian-api-key">API Key</label>
          <a href={CONSOLE} target="_blank" rel="noreferrer">获取 API Key ↗</a>
        </div>
        <input ref={key} id="bailian-api-key" type="password" autoComplete="new-password" spellCheck={false}
          disabled={blocked} placeholder={view.keyConfigured ? SAVED_SECRET_MASK + "  留空保留原密钥" : "粘贴按量付费 API Key"}
          aria-invalid={!!invalid.key} onChange={e => { changed(); setReplacing(!!e.target.value.trim()); }} />
      </div>
      {invalid.key && <p role="alert" className={s.error}>{invalid.key}</p>}
      <p className={s.explain}>仅查询模型目录，检测连接不会生成语音。</p>
      {dirty && view.enabled && <p className={s.warning}>保存新凭据将停用当前配音。请重新试音并启用。</p>}
      {feedback}
      {view.keyConfigured && !dirty && !blocked && <a className={s.link} href={FEATURE_PAGE}>配置配音</a>}
    </div>
    <footer className={s.footer}>
      <button type="button" className={s.secondary} disabled={blocked} onClick={() => submit(true)}>
        {busy === "check" ? "检测中…" : "检测连接"}
      </button>
      <button type="button" className={s.primary} disabled={blocked || (view.keyConfigured && !dirty)} onClick={() => submit(false)}>
        {busy === "save" ? "保存中…" : "保存配置"}
      </button>
    </footer>
  </>;
}

function VoiceSettings({ view, update, act, busy, blocked, feedback, clearFeedback, setNotice, confirm, setConfirm }:
  FormProps & { confirm: boolean; setConfirm: (value: boolean) => void }) {
  const [recommend, setRecommend] = useState(view.recommendationEnabled);
  const [generate, setGenerate] = useState(view.generationEnabled);
  const [limit, setLimit] = useState(String(view.maxCallsPerDay));
  const [audio, setAudio] = useState<Blob>();
  const [source, setSource] = useState("");
  useEffect(() => {
    if (!audio) return;
    const url = URL.createObjectURL(audio);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [audio]);
  const validLimit = /^\d+$/.test(limit) && +limit > 0 && +limit <= 10_000;
  const dirty = !validLimit || recommend !== view.recommendationEnabled || generate !== view.generationEnabled || +limit !== view.maxCallsPerDay;
  const passed = view.verification === "passed";
  const environmentLive = view.source === "environment" && view.enabled;
  const settingsDisabled = blocked || environmentLive || !view.keyConfigured;
  const canTrial = !blocked && !dirty && view.productionAllowed && view.keyConfigured && !view.enabled;
  const save = () => act("settings", async () => {
    update(await bailianAdmin.saveSettings({
      revision: view.revision, recommendationEnabled: recommend, generationEnabled: generate, maxCallsPerDay: +limit,
    }));
    setNotice("配音设置已保存。");
  });
  const activate = () => act("activation", async () => {
    const next = await bailianAdmin.activate(view.revision, !view.enabled);
    update(next);
    setNotice(next.enabled ? "已启用配音。" : "已停用配音。");
  });
  const trial = () => act("trial", async () => {
    setAudio(undefined);
    setSource("");
    setAudio(await bailianAdmin.trial(view.revision));
  });

  if (confirm) return <>
    <div className={s.confirm}>
      <strong>将用「龙安灵心」合成固定示范句。</strong>
      <p className={s.sample}>{BAILIAN_SAMPLE_TEXT}</p>
      <p className={s.cost}>预计 {bailianPriceLabel(bailianBillableCharacters(BAILIAN_SAMPLE_TEXT))}，计入 1 次调用。</p>
      {view.verification === "unknown" && <p className={s.warning}>{UNCERTAIN}</p>}
    </div>
    <footer className={s.footer} data-confirm>
      <button type="button" className={s.secondary} disabled={blocked} onClick={() => setConfirm(false)}>取消</button>
      <button type="button" className={s.primary} disabled={!canTrial} onClick={trial}>
        {busy === "trial" ? "试音中…" : "确认并试音"}
      </button>
    </footer>
  </>;
  const badge = passed && !view.enabled ? "试音通过" : status(view);
  return <>
    <div className={s.body}>
      <div className={s.model}>
        <div className={s.line}>
          <strong>阿里云百炼</strong>
          <span className={s.state} data-ok={view.enabled || badge === "试音通过"}>{badge}</span>
        </div>
        <div>{BAILIAN_TTS_MODEL}</div>
        <small>参考价 ¥{(BAILIAN_PRICE_FEN_PER_TEN_THOUSAND / 100).toFixed(2)} / 万字符</small>
      </div>
      {!view.keyConfigured && <p className={s.warning}>请先在渠道与密钥中<a href={KEY_PAGE}>配置百炼密钥</a>。</p>}
      {!view.productionAllowed && <p className={s.warning}>{PRODUCTION}</p>}
      {environmentLive && <p className={s.warning}>正在使用环境配置，请先停用配音再修改设置。</p>}
      <Toggle label="AI 音色推荐" checked={recommend} disabled={settingsDisabled} change={() => { clearFeedback(); setRecommend(!recommend); }} />
      <Toggle label="一键配音" checked={generate} disabled={settingsDisabled} change={() => { clearFeedback(); setGenerate(!generate); }} />
      <div className={s.quota}>
        <label htmlFor="bailian-limit">每 24 小时调用上限</label>
        <div>
          <input id="bailian-limit" type="text" inputMode="numeric" value={limit} disabled={settingsDisabled}
            aria-invalid={!validLimit} onChange={e => { clearFeedback(); setLimit(e.target.value); }} />
          <span>次</span>
        </div>
      </div>
      {!validLimit && <p role="alert" className={s.error}>请输入 1 至 10000 的整数。</p>}
      <small>样音和单句配音均计入上限。</small>
      {source && <audio aria-label="试音播放器" src={source} controls className={s.audio} />}
      <div className={s.trial}>
        <button type="button" className={s.secondary} disabled={!canTrial} onClick={() => { clearFeedback(); setConfirm(true); }}>
          {passed || view.verification === "unknown" ? "重新试音" : "模型试音"}
        </button>
        <small>{dirty ? "请先保存设置" : view.enabled ? "停用配音后可重新试音" : passed ? "已通过，可启用配音" : "试音按量计费，需确认"}</small>
      </div>
      {feedback}
    </div>
    <footer className={s.footer}>
      <button type="button" className={s.secondary} disabled={settingsDisabled || !validLimit} onClick={save}>
        {busy === "settings" ? "保存中…" : "保存设置"}
      </button>
      <button type="button" className={view.enabled ? s.stop : s.primary} disabled={blocked || (!view.enabled && (!canTrial || !passed))} onClick={activate}>
        {busy === "activation" ? "提交中…" : view.enabled ? "停用配音" : "启用配音"}
      </button>
    </footer>
  </>;
}

function Toggle({ label, checked, disabled, change }: { label: string; checked: boolean; disabled: boolean; change: () => void }) {
  return <button type="button" className={s.toggle} role="switch" aria-checked={checked} onClick={change} disabled={disabled}>
    {label}<span aria-hidden="true" />
  </button>;
}
