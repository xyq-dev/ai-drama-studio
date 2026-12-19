"use client";

import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  BAILIAN_TTS_MODEL, isFfImageChannel, type FeatureCardView,
  type FeatureConfigView, type FeatureSlotView, type FeatureVendor,
} from "@ai-drama/contracts";
import { AdminApiError, createAdminModelsClient, type Gateway } from "../lib/admin-models-client";
import { createFeatureConfigClient, FeatureApiError, featureErrorCopy } from "../lib/feature-config-client";
import { FrameSettingsDialog } from "./frame-settings-dialog";
import { BailianTtsRow } from "./bailian-tts-admin";
import { BoardIcon } from "./board-navigation";
import {
  aboveFrameCap, ChannelMark, FF_NAMES, imageBinding, ModelDialog, ModelProbeDialog, NO_QUOTE,
  StateBadge, SyncedAt, catalogFailure, imageQuote, needsImageReview, perImage, type ProbeSelection,
} from "./model-console-controls";
import s from "./model-console.module.css";

type WriterChoice = { vendor: FeatureVendor; model: string };
type ImageChoice = { vendor: Gateway; model: string };
type Icon = ComponentProps<typeof BoardIcon>["name"];
function Purpose({ icon, title, subtitle }: { icon: Icon; title: string; subtitle: string }) {
  return <div role="rowheader" className={s.purpose}>
    <span><BoardIcon name={icon} /></span>
    <div><b>{title}</b><small>{subtitle}</small></div>
  </div>;
}

function Field({ title, children }: { title: string; children: ReactNode }) {
  return <div role="cell" className={s.cell}><span className={s.caption}>{title}</span>{children}</div>;
}

function FixedRow({ icon, title, subtitle, channel, model, status, action }: {
  icon: Icon; title: string; subtitle: string; channel: string; model: string; status: string; action?: ReactNode;
}) {
  return <div role="row" className={s.frow} data-feature="other">
    <Purpose icon={icon} title={title} subtitle={subtitle} />
    <Field title="渠道">{channel}</Field>
    <Field title="模型">{model}</Field>
    <div role="cell"><StateBadge label={status} /></div>
    <div role="cell">{action ?? "—"}</div>
  </div>;
}

function fromUrl(): ImageChoice | undefined {
  const query = new URLSearchParams(window.location.search);
  const vendor = query.get("vendor");
  if (query.get("feature") !== "storyboard" || !isFfImageChannel(vendor)) return;
  return { vendor, model: query.get("model") ?? "" };
}

function imageDefault(card: ReturnType<typeof imageBinding>): ImageChoice {
  const changed = card?.slots.find(item => item.draftStatus === "testing" || needsImageReview(item))
    ?? card?.slots.find((item) => item.draftStatus === "passed" && item.testToken && !item.isLive);
  const slot = changed ?? card?.slots.find(item => item.vendor === card.live?.vendor)
    ?? card?.slots.find(item => item.vendor === "ff-api-image");
  return { vendor: slot?.vendor ?? "ff-api-image", model: changed?.model ?? card?.live?.model ?? slot?.model ?? "" };
}

function writingChannel(vendor: string) {
  return vendor === "deepseek" ? "DeepSeek 官方直连" : FF_NAMES["ff-api"];
}

function WriterRow({ card, pending, onEdit }: {
  card: FeatureCardView; pending: FeatureSlotView | null; onEdit: (choice?: WriterChoice) => void;
}) {
  const [choice, setChoice] = useState<WriterChoice>();
  const live = card.live;
  const slot = card.slots.find(entry => entry.vendor === (choice?.vendor ?? live?.vendor));
  const value = choice?.model ?? live?.model ?? "";
  const status = choice ? "待配置" : live?.modelUnavailable ? "当前列表不可用" : live ? "已启用" : pending ? "有草稿" : "待配置";
  const models = slot?.models ?? [];
  return <div role="row" className={s.frow} data-feature="writing" aria-current="true">
    <Purpose icon="edit" title="编剧" subtitle="AI 一键创作" />
    <Field title="渠道">
      <div className={s.dropdown}>
        {slot && <ChannelMark id={slot.vendor} />}
        <select aria-label="编剧渠道" value={slot?.vendor ?? ""} onChange={(e) => {
          const vendor = card.slots.find(entry => entry.vendor === e.target.value);
          if (vendor) setChoice({ vendor: vendor.vendor, model: "" });
        }}>
          <option disabled value="">选择渠道</option>
          {card.slots.map(entry => <option key={entry.vendor} value={entry.vendor}>{writingChannel(entry.vendor)}</option>)}
        </select>
      </div>
    </Field>
    <Field title="模型">
      <select aria-label="编剧模型" value={value} disabled={!models.length}
        onChange={e => slot && setChoice({ vendor: slot.vendor, model: e.target.value })}>
        <option value="" disabled>{slot && !models.length ? "暂无可选模型" : "选择模型"}</option>
        {value && !models.some(m => m.id === value) && <option value={value} disabled>{value}</option>}
        {models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
      </select>
    </Field>
    <div role="cell" className={s.state}>
      <StateBadge label={status} tone={status === "已启用" ? "good" : "warn"} />
      {live && pending && <small>有草稿</small>}
    </div>
    <div role="cell"><button type="button" aria-label="配置编剧" className={s.small}
      onClick={() => { onEdit(choice); setChoice(undefined); }}>配置</button></div>
  </div>;
}

const storyScope = "用于作品中的分镜图文字生图，不含参考图、图片编辑或自动成片。";

export function FeatureBindings({ writing, pending, onEdit, platformAdmin, view, onView, refresh }: {
  writing: FeatureCardView; pending: FeatureSlotView | null; onEdit: (choice?: WriterChoice) => void;
  platformAdmin: boolean; view: FeatureConfigView; onView: (next: FeatureConfigView) => void; refresh: () => Promise<void>;
}) {
  const [client] = useState(() => createFeatureConfigClient());
  const [catalog] = useState(() => createAdminModelsClient());
  const card = imageBinding(view);
  const [choice, setChoice] = useState<ImageChoice | undefined>(fromUrl);
  const [settingsOpen, setSettingsOpen] = useState(() => platformAdmin && !!choice
    && new URLSearchParams(window.location.search).get("settings") === "frame");
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [probe, setProbe] = useState<ProbeSelection>();
  const [dialog, setDialog] = useState<"enable" | "rollback" | "local">();
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [quoteInvalid, setQuoteInvalid] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const current = choice ?? imageDefault(card);
  const image = card?.slots.find(item => item.vendor === current.vendor);
  const option = image?.models.find(entry => entry.id === current.model);
  const live = card?.live;
  const matches = option && !image?.vendorKeyChanged && image?.model === current.model;
  const verified = matches && image?.draftStatus === "passed" && image.testToken;
  const active = live && !live.modelUnavailable && live.vendor === current.vendor && live.model === current.model
    && !image?.vendorKeyChanged && image?.isLive;
  const failure = catalogFailure(image?.ffStatus, image?.ffMessage);
  const quote = !syncing && !quoteInvalid && !failure && image?.vendorKeyConfigured ? imageQuote(option) : undefined;
  const settings = view.frameSettings;
  const over = aboveFrameCap(quote?.unit_price, settings?.maxSingleCny);
  const block = settings?.mode === "off" ? (platformAdmin ? "独立分镜生图已关闭，可在「生图设置」中开启。" : "独立分镜生图已关闭。")
    : over ? "当前报价超过单张费用上限。" : image?.probeBlockReason;
  const allowActivation = !settings || settings.mode === "live";
  const canEnable = !!(verified && !active && quote && !block && allowActivation && !image?.enableBlockReason);
  const running = image?.draftStatus === "testing" && !!image.imageDraftId;
  const status = running ? "测试中" : needsImageReview(image) ? "待核实" : !image?.vendorKeyConfigured ? "缺密钥" : syncing ? "同步中" : failure ? failure : quoteInvalid ? "待刷新"
    : settings?.mode === "off" ? "功能未启用" : over ? "超过上限"
    : !image.models.length ? image.ffStatus === "listed" ? "模型不可用" : "待同步" : !current.model ? "待选择"
    : !option ? "模型不可用" : !quote ? "未获取报价" : block ? "功能未启用" : settings?.mode === "test" ? "仅试生成"
    : active ? "已启用" : canEnable ? "待启用"
      : matches && image.draftStatus === "failed" ? "测试失败" : verified ? "待处理" : "已获取报价";

  function closeSettings() {
    setSettingsOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get("settings") === "frame") {
      url.searchParams.delete("settings");
      window.history.replaceState(window.history.state, "", url.pathname + url.search);
    }
  }

  async function syncQuote(vendor: Gateway) {
    const slot = card?.slots.find(item => item.vendor === vendor);
    if (lock.current || !slot?.vendorKeyConfigured || slot.ffRevision === undefined) return;
    lock.current = true;
    setSettingsSaved(false);
    setSyncing(true);
    setError("");
    try {
      const receipt = await catalog.syncFfApi(slot.ffRevision, vendor);
      const next = await client.view();
      const updated = imageBinding(next)?.slots.find(item => item.vendor === vendor);
      if (!updated || (updated.ffRevision ?? -1) < receipt.revision || next.revision < view.revision) {
        throw new AdminApiError(409, "ADMIN_CONFIG_CONFLICT");
      }
      onView(next);
      setQuoteInvalid(false);
    } catch (e) {
      setQuoteInvalid(true);
      setError(e instanceof AdminApiError && e.status === 409
        ? "渠道已变更，请重新读取配置。" : "报价同步失败，请刷新报价后再试。");
    } finally {
      setSyncing(false);
      lock.current = false;
    }
  }

  function choose(next: ImageChoice, sync = true) {
    setChoice(next);
    setError("");
    setQuoteInvalid(false);
    if (sync) void syncQuote(next.vendor);
    const url = new URL(window.location.href);
    url.searchParams.set("feature", "storyboard");
    url.searchParams.set("vendor", next.vendor);
    if (next.model) url.searchParams.set("model", next.model);
    else url.searchParams.delete("model");
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  }
  async function activate() {
    if (!card || lock.current || !image || !dialog || dialog === "local" || !allowActivation) return;
    const rollback = dialog === "rollback";
    if (rollback ? !card.canRollback : !canEnable || !image.testToken) return;
    lock.current = true;
    setSettingsSaved(false);
    setBusy(true);
    try {
      const next = rollback
        ? await client.rollback("storyboard", { expectedRevision: view.revision })
        : await client.enable("storyboard", {
          vendor: image.vendor, expectedRevision: view.revision, testToken: image.testToken!,
        });
      onView(next);
      const enabled = imageBinding(next)?.live;
      if (!enabled || !isFfImageChannel(enabled.vendor) || (!rollback &&
        (enabled.vendor !== current.vendor || enabled.model !== current.model))) throw new Error("No enablement receipt");
      choose({ vendor: enabled.vendor, model: enabled.model }, false);
    } catch (e) {
      if (e instanceof FeatureApiError && e.code === "FEATURE_IMAGE_PRICE_CHANGED") setQuoteInvalid(true);
      setError(featureErrorCopy(e));
    } finally {
      setDialog(undefined);
      setBusy(false);
      lock.current = false;
    }
  }
  return (
    <section aria-label="功能绑定" className={s.features}>
      <div className={s.fhead}>
        <div><h2>创作功能</h2><p>选好渠道后，只显示支持该功能的模型。</p></div>
        {card && <button type="button" className={s.primary} disabled={!canEnable || busy || !!probe}
          onClick={() => setDialog("enable")}><BoardIcon name="check" size={16} />保存并启用</button>}
      </div>
      <div role="table" aria-label="功能绑定">
        <div className={s.frow} role="row" data-heading>
          {["功能", "接入渠道", "使用模型", "状态", "操作"].map(h => <span key={h} role="columnheader">{h}</span>)}
        </div>
        <WriterRow card={writing} pending={pending} onEdit={onEdit} />
        {card && <FixedRow icon="copy" title="剧本编辑" subtitle="润色、改写对白" status="随编剧"
          channel={writing.live ? writingChannel(writing.live.vendor) : "随编剧配置"}
          model={writing.live?.model ?? "编剧尚未启用"} />}
        {platformAdmin && <BailianTtsRow surface="feature">
          {({ failed, view: speech, issue, label, click }) => (
            <div role="row" className={s.frow} data-feature="bailian-tts">
              <Purpose icon="mic" title="AI 配音" subtitle="旁白与角色对白" />
              <Field title="渠道"><div className={s.dropdown}><ChannelMark id="bailian-tts" />
                <select aria-label="AI 配音渠道" disabled><option>阿里云百炼 · 语音</option></select></div></Field>
              <Field title="模型"><select aria-label="AI 配音模型" disabled><option>{BAILIAN_TTS_MODEL}</option></select></Field>
              <div role="cell"><StateBadge label={label} tone={issue ? "error" : speech?.enabled ? "good" : "warn"} /></div>
              <div role="cell"><button type="button" className={s.small} disabled={!speech && !failed}
                aria-label={failed ? "重新读取 AI 配音" : "配置 AI 配音"} onClick={click}>{failed ? "重试" : "配置"}</button></div>
            </div>
          )}
        </BailianTtsRow>}
        {card && image && <>
          <div className={s.frow} role="row" data-feature="storyboard" data-draft={!!current.model && !active}>
            <Purpose icon="image" title="分镜生图" subtitle="按镜头描述生成图片" />
            <Field title="渠道"><div className={s.dropdown}><ChannelMark id={current.vendor} />
              <select aria-label="分镜生图渠道" value={current.vendor} disabled={busy || syncing} onChange={e => {
                const vendor = e.target.value;
                if (isFfImageChannel(vendor)) choose({ vendor, model: "" });
              }}>
                {card.slots.map(item => <option key={item.vendor} value={item.vendor}>{FF_NAMES[item.vendor]}</option>)}
              </select></div>
            </Field>
            <Field title="模型">
              <div className={s.modelChoice}>
                <select aria-label="分镜生图模型" value={current.model} disabled={busy || syncing || !image.models.length || !image.vendorKeyConfigured}
                  onChange={e => choose({ ...current, model: e.target.value })}>
                  <option disabled value="">{!image.vendorKeyConfigured ? "请先配置密钥" : image.models.length ? "选择模型" : "暂无可用模型"}</option>
                  {current.model && !option && <option disabled value={current.model}>{failure ? "请刷新报价" : "模型已不可用"}</option>}
                  {image.models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
                </select>
                {image.vendorKeyConfigured && <div className={s.quoteLine} aria-live="polite">
                  {quote && <strong>{perImage(quote.unit_price)}</strong>}
                  {!syncing && !quoteInvalid && <SyncedAt at={image.ffSyncedAt} />}
                  <button type="button" className={s.flat} disabled={syncing || busy || !!probe || image.ffRevision === undefined}
                    onClick={() => void syncQuote(current.vendor)}>
                    <BoardIcon name="reset" size={13} />{syncing ? "刷新中…" : "刷新报价"}
                  </button>
                </div>}
              </div>
            </Field>
            <div role="cell"><StateBadge label={status} tone={status === "已启用" ? "good" : failure ? "error" :
              canEnable || status === "已获取报价" ? "ready" : "warn"} /></div>
            <div role="cell" className={s.frameActions}>
              {!image.vendorKeyConfigured || failure === "密钥无效"
                ? <a className={s.flat} href={"/admin/ai-models?channel=" + image.vendor}>
                  {image.vendorKeyConfigured ? "更换密钥" : "配置密钥"}</a>
                : <button type="button" className={s.small} disabled={(!running && (!quote || !!block)) || busy || !!probe}
                  onClick={() => {
                    setSettingsSaved(false);
                    setProbe({ vendor: image.vendor, model: running ? image.model! : current.model, image: true, view });
                  }}>{running ? "查看进度" : "试生成"}</button>}
              {platformAdmin && settings && <button type="button" className={s.flat} disabled={busy || syncing}
                onClick={() => { setSettingsSaved(false); setSettingsOpen(true); }}>生图设置</button>}
            </div>
          </div>
          <FixedRow icon="image" title="图片编辑" subtitle="参考图与局部修改" channel="FF API" model="当前渠道只支持文字生图" status="未接入" />
          <FixedRow icon="video" title="图生视频" subtitle="将分镜图转为视频" channel="未配置" model="暂无可用视频渠道" status="未接入" />
          <FixedRow icon="sliders" title="智能剪辑" subtitle="剪切、混音与字幕" channel="本地处理" model="内置剪辑规则 · 无需密钥" status="本地"
            action={<button type="button" className={s.flat} onClick={() => setDialog("local")}>查看</button>} />
        </>}
      </div>
      {card && <div className={s.fnote}>
        {settingsSaved && <p role="status" className={s.frameSaved}>生图设置已保存。</p>}
        {error && <p role="alert">{error} <button type="button" className={s.flat} onClick={() => { setError(""); void refresh(); }}>重新读取</button></p>}
        {!syncing && !error && (failure || quoteInvalid) && <p role="status">{failure === "密钥无效"
          ? "请核对 FF API 密钥和模型访问权限。" : "报价暂不可用，请刷新报价后重新确认。"}</p>}
        {!syncing && !failure && !quoteInvalid && option && !quote && <p role="status">{NO_QUOTE}</p>}
        {image?.vendorKeyChanged && <p role="status">密钥已更换，请使用新密钥重新测试并启用。</p>}
        {block && <p role="status">{block}</p>}
        {verified && settings?.mode === "test" && !block && <p role="status">已通过试生成，请在「生图设置」中开放给创作者后再启用模型。</p>}
        {verified && allowActivation && !block && image?.enableBlockReason && <p role="status">{image.enableBlockReason}</p>}
        {matches && image?.failureMessage && <p role="status">{image.failureMessage}</p>}
        {live && !active && <p>当前生图模型 · {live.vendorLabel} / {live.model}{live.modelUnavailable ? "（不可用）" : ""}
          {choice && <button type="button" className={s.flat} disabled={syncing || busy} onClick={() => {
            if (isFfImageChannel(live.vendor)) choose({ vendor: live.vendor, model: live.model });
          }}>恢复当前选择</button>}</p>}
        <p>分镜生图{storyScope}</p>
        {card.canRollback && allowActivation && <button type="button" className={s.flat} disabled={syncing || busy} onClick={() => setDialog("rollback")}>回退生图配置</button>}
      </div>}
      <div className={s.fbase}>
        <span>启用后只影响新任务，正在生成的内容沿用原配置。</span>
        {platformAdmin && <a className={s.flat} href="/admin/dubbing-director">AI 配音导演</a>}
        <a className={s.flat} href="/admin/ai-models">管理渠道与密钥</a>
      </div>
      {platformAdmin && settingsOpen && settings && <FrameSettingsDialog
        settings={settings} revision={view.revision} vendor={current.vendor} model={option?.id} price={quote?.unit_price}
        liveModel={live && !live.modelUnavailable ? live.model : undefined}
        onClose={closeSettings} onReload={() => { closeSettings(); void refresh(); }}
        onSaved={next => {
          closeSettings();
          onView(next);
          setSettingsSaved(true);
        }} />}
      {probe && <ModelProbeDialog choice={probe} onView={onView} onQuoteInvalid={() => setQuoteInvalid(true)} onClose={() => setProbe(undefined)} />}
      {dialog && <ModelDialog title={dialog === "local" ? "智能剪辑" : dialog === "enable" ? "启用分镜生图" : "回退生图配置"}
        busy={busy} onClose={() => setDialog(undefined)} footer={<>
          <button type="button" className={s.normal} disabled={busy} onClick={() => setDialog(undefined)}>{dialog === "local" ? "知道了" : "取消"}</button>
          {dialog !== "local" && <button type="button" className={s.primary} disabled={busy}
            onClick={() => void activate()}>{dialog === "enable" ? "确认启用" : "确认回退"}</button>}
        </>}>
        {dialog === "local" ? <p>工作台使用内置剪辑、混音和字幕处理，不调用外部模型。</p>
          : <>
            <b>{dialog === "enable" ? FF_NAMES[current.vendor] + " · " + current.model : "恢复上一个生图配置版本"}</b>
            {dialog === "enable" && quote && <p>当前报价 {perImage(quote.unit_price)}</p>}
            <p>{storyScope}仅影响新任务。</p>
          </>}
      </ModelDialog>}
    </section>
  );
}
