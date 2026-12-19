"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  BAILIAN_TTS_MODEL, FF_API_BASE_URL, ffApiKeySchema,
  type AdminVendorView, type FfApiConnectionView,
} from "@ai-drama/contracts";
import { AdminApiError, needsCatalogRefresh, type Gateway, type createAdminModelsClient } from "../lib/admin-models-client";
import { createFeatureConfigClient } from "../lib/feature-config-client";
import { SAVED_SECRET_MASK } from "../lib/ai-model-vendors";
import { type SpeechConnection } from "./bailian-tts-admin";
import { BoardIcon } from "./board-navigation";
import { ffStatus, useChannelView } from "./ff-api-connection";
import { channelError } from "./channel-key-ui";
import {
  ChannelMark, FF_NAMES, ModelDialog, ModelProbeDialog, StateBadge, SyncedAt, TokenRates,
  catalogFailure, imageBinding, imageQuote, modelLink, perImage,
  type ProbeSelection,
} from "./model-console-controls";
import s from "./model-console.module.css";

type Client = ReturnType<typeof createAdminModelsClient>;
const names = { ...FF_NAMES, deepseek: "DeepSeek", "bailian-tts": "阿里云百炼 · 语音" };
type Channel = keyof typeof names;
const channels: Channel[] = ["ff-api-image", "deepseek", "bailian-tts", "ff-api"];

function channelParam(available: Channel[]): Channel {
  const param = new URLSearchParams(window.location.search).get("channel");
  return available.find((id) => id === param) ?? "ff-api-image";
}

export function ChannelConsole({ client, deepseek, onManage, speech, direct, platformAdmin }: {
  platformAdmin: boolean;
  client: Client;
  deepseek: ReturnType<typeof useChannelView<AdminVendorView>>;
  onManage: () => void;
  speech?: SpeechConnection;
  direct: ReactNode;
}) {
  const available = channels.filter((id) => id !== "bailian-tts" || speech);
  const [selected, setSelected] = useState<Channel>(() => channelParam(available));
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Gateway>();
  const [features] = useState(() => createFeatureConfigClient());
  const bindings = useChannelView(features.view);
  const refreshFeatures = bindings.reload;
  const readGateway = useCallback(async (channel: Gateway) => {
    const current = await client.ffApi(channel);
    if (!current.keyConfigured || !needsCatalogRefresh(current.syncedAt, current.models)) return current;
    try {
      const next = await client.syncFfApi(current.revision, channel, true);
      if (next.revision !== current.revision) refreshFeatures();
      return next;
    } catch {
      // A session can retain access to the key settings without permission to sync models.
      return { ...current, status: "unknown" as const, message: null, models: [], syncedAt: null };
    }
  }, [client, refreshFeatures]);
  const image = useChannelView(useCallback(() => readGateway("ff-api-image"), [readGateway]));
  const shared = useChannelView(useCallback(() => readGateway("ff-api"), [readGateway]));
  const gateway = selected === "ff-api" ? shared : image;
  const refreshImage = image.reload;
  const refreshShared = shared.reload;
  const refreshDirect = deepseek.reload;
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setEditing(undefined);
      refreshImage();
      refreshShared();
      refreshFeatures();
      refreshDirect();
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [refreshImage, refreshShared, refreshFeatures, refreshDirect]);

  function select(id: Channel) {
    setAdding(false);
    setEditing(undefined);
    setSelected(id);
    const url = new URL(window.location.href);
    url.searchParams.set("channel", id);
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  }
  function edit(id: Channel) {
    select(id);
    if (id === "deepseek") onManage();
    else if (id === "bailian-tts") speech?.click();
    else setEditing(id);
  }
  const data = { deepseek, "ff-api": shared, "ff-api-image": image, "bailian-tts": speech };
  const dl = deepseek.view;
  const directName = dl?.models.find((entry) => entry.id === dl.model)?.label;
  const detail = {
    deepseek: dl?.keyConfigured ? "密钥已保存" : "待添加密钥",
    "ff-api-image": "分镜生图",
    "ff-api": "编剧、分镜生图",
    "bailian-tts": speech?.label ?? "AI 配音",
  };
  return (
    <section className={s.connections} aria-label="渠道与密钥">
      <div className={s.directory}>
        <div className={s.dirHead}><h2>接入渠道</h2><button type="button" className={s.flat} onClick={() => setAdding(true)}>＋ 添加渠道</button></div>
        <ul>
          {available.map((id) => {
            const state = data[id];
            const voice = id === "bailian-tts";
            const directKey = id === "deepseek";
            return (
              <li key={id} data-channel={id} className={s.connection} data-selected={selected === id}>
                {directKey && <a className={s.directLink} href="/admin/ai-models/deepseek" aria-label="DeepSeek" title="DeepSeek 接入设置"><ChannelMark id={id} /></a>}
                <button type="button" className={s.pick} aria-pressed={selected === id}
                  onClick={() => select(id)}>
                  {!directKey && <ChannelMark id={id} />}
                  <span>
                    <b>{voice ? <><span>阿里云百炼</span> · 语音</> : names[id]}</b>
                    <small>
                      <i data-ready={state?.view?.keyConfigured} />
                      {!state?.view ? state?.failed ? "读取失败" : "正在读取…" : detail[id]}
                    </small>
                    {directKey && directName && <small>默认模型 · {directName}</small>}
                  </span>
                </button>
                {id === "ff-api" ? (
                  <a className={s.rowAction} href="/admin/ai-models/ff-api" aria-label="FF API 接入设置" title="编剧接入设置"><BoardIcon name="right" size={16} /></a>
                ) : directKey || voice ? (
                  <button type="button" className={s.rowAction} disabled={!state?.view && !state?.failed}
                    aria-label={state?.failed ? "重新读取" : voice ? "接入设置" : dl?.keyConfigured ? "管理密钥" : "添加密钥"}
                    title={voice ? "接入设置" : "管理密钥"}
                    onClick={() => state?.failed && directKey ? deepseek.reload() : edit(id)}>
                    <BoardIcon name="right" size={16} />
                  </button>
                ) : <span className={s.rowAction}><BoardIcon name="right" size={16} /></span>}
              </li>
            );
          })}
        </ul>
        <p className={s.footHint}>多个功能可共用 FF API 通用密钥。生图也可单独添加图片密钥。</p>
      </div>
      <div className={s.mobilePicker}>
        <select aria-label="切换接入渠道" value={selected} onChange={(e) => select(e.target.value as Channel)}>
          {available.map((id) => <option key={id} value={id}>{id === "deepseek" ? "DeepSeek · 编剧" : names[id]}</option>)}
        </select>
        <button type="button" className={s.flat} onClick={() => setAdding(true)}>＋ 添加渠道</button>
      </div>
      {selected === "deepseek" ? (
        <section className={s.detail}>
          <ChannelBanner id={selected} action="/admin/features?feature=writing&vendor=deepseek" subtitle="官方直连 · 编剧" />
          <div className={s.direct}>
            {direct ?? <ReadState failed={deepseek.failed} reload={deepseek.reload} />}
            {dl && <button type="button" className={s.flat} onClick={onManage}>{dl.keyConfigured ? "管理密钥" : "添加密钥"}</button>}
          </div>
        </section>
      ) : selected === "bailian-tts" ? (
        <section className={s.detail}>
          <ChannelBanner id={selected} action="/admin/features?feature=bailian-tts" subtitle="北京地域 · AI 配音" />
          <div className={s.keySection}>
            <b>语音模型 API Key</b>
            {speech?.view ? <>
              <div className={s.keyRow}>
                <span className={s.keyField}>{speech.view.keyConfigured ? SAVED_SECRET_MASK : "未添加"}</span>
                <button className={s.primary} type="button" onClick={speech.click}>接入设置</button>
              </div>
              <p>{BAILIAN_TTS_MODEL} · {speech.label}</p>
            </> : <ReadState failed={!!speech?.failed} reload={() => speech?.click()} />}
          </div>
        </section>
      ) : (
        <GatewayPanel key={selected} client={client} platformAdmin={platformAdmin} channel={selected} connection={gateway}
          editing={editing === selected} setEditing={open => setEditing(open ? selected : undefined)}
          bindings={bindings} />
      )}
      {adding && <ModelDialog title="添加渠道" onClose={() => setAdding(false)}
        footer={<button type="button" className={s.normal} onClick={() => setAdding(false)}>取消</button>}>
        <p>选择接入用途。已配置的渠道可更换密钥。</p>
        {available.map(id => (
          <button className={s.choice} type="button" key={id} disabled={!data[id]?.view} onClick={() => edit(id)}>
            <ChannelMark id={id} /><b>{names[id]}</b>
            <small>{data[id]?.failed ? "读取失败" : !data[id]?.view ? "读取中" : data[id]?.view?.keyConfigured ? "已配置" : "添加"}</small>
          </button>
        ))}
      </ModelDialog>}
    </section>
  );
}

function ReadState({ failed, reload }: { failed: boolean; reload: () => void }) {
  return failed ? <p role="alert">配置读取失败。<button type="button" className={s.flat} onClick={reload}>重新读取</button></p> : <p role="status">正在读取…</p>;
}

function ChannelBanner({ id, action, subtitle, children }: {
  id: Channel; action: string; subtitle: string; children?: ReactNode;
}) {
  return (
    <div className={s.banner}>
      <ChannelMark id={id} />
      <div><h2>{names[id]}{children}</h2><small>{subtitle}</small></div>
      <a className={s.normal} href={action}>配置功能 →</a>
    </div>
  );
}

function GatewayPanel({ client, channel, connection, bindings, editing, setEditing, platformAdmin }: {
  platformAdmin: boolean;
  client: Client; channel: Gateway;
  connection: ReturnType<typeof useChannelView<FfApiConnectionView>>;
  bindings: ReturnType<typeof useChannelView<ProbeSelection["view"]>>;
  editing: boolean; setEditing: (open: boolean) => void;
}) {
  const { view, setView, failed, reload, epoch } = connection;
  const [syncing, setSyncing] = useState(false);
  const [quoteInvalid, setQuoteInvalid] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [probe, setProbe] = useState<ProbeSelection>();
  const lock = useRef(false);
  const imageOnly = channel === "ff-api-image";
  const listed = view?.status === "listed" && !error && !syncing;
  const failure = catalogFailure(view?.status, view?.message);
  const models = listed ? view.models.filter(m => !imageOnly || m.capability === "image") : [];
  const visible = models.filter(m => m.id.toLowerCase().includes(search.trim().toLowerCase()));
  const feature = imageOnly ? "storyboard" : "writing";
  const keyTitle = imageOnly ? "图片模型 API Key" : "通用 API Key";
  const featureLink = "/admin/features?feature=" + feature + "&vendor=" + channel;
  async function sync() {
    if (!view?.keyConfigured || lock.current) return;
    lock.current = true;
    const token = ++epoch.current;
    setSyncing(true);
    setError("");
    try {
      const next = await client.syncFfApi(view.revision, channel);
      if (token !== epoch.current) return;
      if (!next.keyConfigured || next.revision < view.revision) throw new AdminApiError(409, "ADMIN_CONFIG_CONFLICT");
      setView(next);
      setQuoteInvalid(false);
      bindings.reload();
    } catch (e) {
      if (token === epoch.current) setError(e instanceof AdminApiError && e.status === 409
        ? "配置已变更，请重新读取。" : "未能确认检测结果，请重新读取。");
    } finally {
      setSyncing(false);
      lock.current = false;
    }
  }
  return (
    <section className={s.detail} aria-label={names[channel]}>
      <ChannelBanner id={channel} action={featureLink} subtitle={FF_API_BASE_URL}>
        {view && <StateBadge label={syncing ? "检测中" : listed ? "已连接" : error ? "待核对" : failure ?? ffStatus(view)}
          tone={listed ? "good" : failure ? "error" : "warn"} />}
      </ChannelBanner>
      <div className={s.keySection}>
        <b>{keyTitle}</b>
        {!view ? <ReadState failed={failed} reload={reload} /> : <>
          <div className={s.keyRow}>
            <div className={s.keyField}>
              <img src="/design/tailadmin-v2/icon-key-round.svg" alt="" width={18} height={18} />
              <span>{view.keyConfigured ? SAVED_SECRET_MASK : "请填入密钥"}</span>
              <button type="button" className={s.flat} disabled={syncing} onClick={() => setEditing(true)}>
                {view.keyConfigured ? "更换密钥" : "填入密钥"}
              </button>
            </div>
            {error
              ? <button type="button" className={s.normal} onClick={() => { setError(""); reload(); }}>重新读取</button>
              : <button type="button" className={s.primary} onClick={() => void sync()} disabled={syncing || !view.keyConfigured}>
                {syncing ? "正在检测…" : "检测连接"}
              </button>}
          </div>
          <p role={error ? "alert" : "status"}>
            {error || (syncing ? "正在读取模型和报价…" : listed ? "已读取 " + models.length + " 个模型。检测不会生成内容。" :
              failure === "密钥无效" ? "请核对密钥和模型访问权限。" : failure ? "未能获取模型和报价，请稍后重试。" :
              view.keyConfigured ? "密钥已保存，需重新同步模型。" : "添加密钥后，检测能否读取模型列表。")}
          </p>
        </>}
      </div>
      <div className={s.catalog}>
        <div className={s.listHead}>
          <div className={s.listTitle}>
            <h3>模型列表 <span>{models.length}</span></h3>
            {listed && !quoteInvalid && <SyncedAt at={view.syncedAt} />}
          </div>
          <button type="button" className={s.flat} disabled={!view?.keyConfigured || syncing || !!error} onClick={() => void sync()}>
            <BoardIcon name="reset" size={15} /> 刷新报价
          </button>
        </div>
        {models.length > 5 && <input type="search" aria-label="搜索模型" placeholder="搜索模型 ID" value={search} onChange={e => setSearch(e.target.value)} />}
        {bindings.failed && <ReadState failed reload={bindings.reload} />}
        {quoteInvalid && <p role="status">报价暂不可用，请刷新报价后重新确认。</p>}
        {visible.length ? <div className={s.mtable}>
          <div className={s.mrow} data-heading><span>模型名称</span><span>支持能力</span><span>测试状态</span><span>操作</span></div>
          {visible.map(entry => {
            const image = entry.capability === "image";
            const card = image ? imageBinding(bindings.view) : bindings.view?.features.find(c => c.feature === "writing");
            const slot = card?.slots.find(x => x.vendor === channel);
            const matching = slot?.models.find(x => x.id === entry.id);
            const available = !!matching && (slot?.ffRevision === undefined || slot.ffRevision === view?.revision);
            const quote = !quoteInvalid && imageQuote(entry);
            const bound = imageQuote(matching);
            const priced = quote && quote.unit_price === bound?.unit_price && quote.version === bound.version;
            const tested = available && slot?.model === entry.id && slot.draftStatus === "passed" && !slot.vendorKeyChanged;
            const running = image && slot?.draftStatus === "testing" && !!slot.imageDraftId;
            const status = running && slot.model === entry.id ? "测试中" : image && !quote ? "未获取报价" : tested ? "已验证" : image ? "已获取报价" : "待验证";
            return <div className={s.mrow} key={entry.id} data-model={entry.id}>
              <div><b>{entry.id}</b>{quote && <small className={s.imagePrice}>{perImage(quote.unit_price)}</small>}</div>
              <span>{image ? "文生图" : "编剧"}</span>
              <StateBadge label={status} tone={status === "未获取报价" ? "warn" : tested ? "good" : image ? "ready" : "idle"} />
              <div className={s.modelActions}>
                <button type="button" className={s.flat} disabled={!bindings.view || (running ? slot.model !== entry.id : !available || (image && !priced))}
                  onClick={() => bindings.view && setProbe({ view: bindings.view, model: entry.id, vendor: channel, image })}>
                  <BoardIcon name="play" size={12} /> {running && slot.model === entry.id ? "查看进度" : "测试"}
                </button>
                {available && <a className={s.flat} href={modelLink(channel, entry.id, image)}>选用</a>}
              </div>
              {!image && <TokenRates model={entry} />}
            </div>;
          })}
        </div> : <p className={s.empty}>
          {!listed ? "连接后在这里查看模型。" : models.length ? "没有匹配的模型。" :
            imageOnly ? "当前密钥未列出可用的文生图模型，请核对 FF API 权限。" : "当前密钥没有可用的模型。"}
        </p>}
      </div>
      <p className={s.note}>读取目录不代表已开通模型权限。单独测试可能产生费用，测试前会提示。</p>
      {editing && view && <KeyDialog client={client} channel={channel} view={view}
        onClose={() => setEditing(false)}
        onSaved={next => {
          epoch.current++;
          setView(next);
          setQuoteInvalid(false);
          setError("");
          setSearch("");
          bindings.reload();
          setEditing(false);
        }}
        reload={() => { setEditing(false); setError(""); reload(); }} />}
      {probe && <ModelProbeDialog choice={probe} onView={bindings.setView} onQuoteInvalid={() => setQuoteInvalid(true)}
        onClose={() => setProbe(undefined)} platformAdmin={platformAdmin} fromCatalog />}
    </section>
  );
}

function KeyDialog({ client, channel, view, onClose, onSaved, reload }: {
  client: Client; channel: Gateway; view: FfApiConnectionView;
  onClose: () => void; onSaved: (next: FfApiConnectionView) => void; reload: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [verified, setVerified] = useState<number>();
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const replace = view.keyConfigured;
  async function submit() {
    if (lock.current || conflict) return;
    const apiKey = input.current?.value.trim();
    if (!apiKey || !ffApiKeySchema.safeParse(apiKey).success) {
      setError("请输入 8 至 512 位不含空格的有效密钥。");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (verified === undefined) {
        const result = await client.checkFfApi(channel, view.revision, apiKey);
        if (result.status !== "listed" || result.revision !== view.revision) {
          setError(result.status === "failed" ? "连接被拒绝，请检查密钥和目录访问权限。" : "无法确认连接，请重新检测。");
          return;
        }
        setVerified(result.models.length);
      } else {
        const saved = await client.saveFfApi({
          secretAction: "replace", apiKey, expectedRevision: view.revision, requireCheck: true,
        }, channel);
        if (!saved.keyConfigured || saved.revision <= view.revision) throw new AdminApiError(409, "ADMIN_CONFIG_CONFLICT");
        if (input.current) input.current.value = "";
        onSaved(saved);
      }
    } catch (e) {
      const stale = e instanceof AdminApiError && e.status === 409;
      setConflict(stale);
      setError(stale ? "配置已更新或检测已过期，请重新读取后再试。" :
        verified === undefined ? "无法确认连接，请核对密钥和权限后重试。" : channelError(e));
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  return (
    <ModelDialog title={(replace ? "更换" : "添加") + (channel === "ff-api-image" ? "图片密钥" : "通用密钥")}
      busy={busy} onClose={onClose} footer={<>
        <button className={s.normal} type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className={s.primary} type="button" disabled={busy} onClick={() => conflict ? reload() : void submit()}>
          {busy ? "处理中…" : conflict ? "重新读取" : verified === undefined ? "检测连接" : "保存密钥"}
        </button>
      </>}>
      <div className={s.summary}><ChannelMark id={channel} /><div><b>{names[channel]}</b><small>{FF_API_BASE_URL}</small></div></div>
      <label>API Key
        <input type="password" autoComplete="new-password" spellCheck={false} maxLength={512}
          placeholder="请填入 API Key" ref={input} disabled={busy} onChange={() => { setVerified(undefined); if (!conflict) setError(""); }} />
      </label>
      {error && <p role="alert">{error}</p>}
      {verified !== undefined && !error && <p role="status">连接成功，共读取 {verified} 个模型。{!verified && "请先确认是否开通相应模型。"}</p>}
      <p>{replace ? "保存将更换渠道密钥。新密钥需重新测试并启用，已提交的任务不受影响。" : "检测只读取模型目录，不生成内容。密钥保存后不再回显。"}</p>
    </ModelDialog>
  );
}
