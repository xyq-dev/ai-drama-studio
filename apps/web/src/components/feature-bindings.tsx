"use client";

import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  BAILIAN_TTS_MODEL, isFfImageChannel, type FeatureCardView,
  type FeatureConfigView, type FeatureSlotView, type FeatureVendor,
} from "@ai-drama/contracts";
import { type Gateway } from "../lib/admin-models-client";
import { createFeatureConfigClient, featureErrorCopy } from "../lib/feature-config-client";
import { BailianTtsRow } from "./bailian-tts-admin";
import { BoardIcon } from "./board-navigation";
import {
  ChannelMark, FF_NAMES, imageBinding, ModelDialog, ModelProbeDialog, NO_QUOTE,
  StateBadge, type ProbeSelection,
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
  const changed = card?.slots.find((item) => item.draftStatus === "passed" && item.testToken && !item.isLive);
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
  const card = imageBinding(view);
  const [choice, setChoice] = useState<ImageChoice | undefined>(fromUrl);
  const [probe, setProbe] = useState<ProbeSelection>();
  const [dialog, setDialog] = useState<"enable" | "rollback" | "local">();
  const [busy, setBusy] = useState(false);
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
  const priced = !!option?.imagePriceCny;
  const block = image?.vendorKeyChanged ? null : image?.probeBlockReason;
  const canEnable = !!(verified && !active && priced && !block && !image?.enableBlockReason);
  const status = !image?.vendorKeyConfigured ? "缺密钥" : !image.models.length ? "待同步" : !current.model ? "待选择"
    : !option ? "已下架" : !priced ? "缺报价" : active ? "已启用" : canEnable ? "待启用" :
      matches && image.draftStatus === "failed" ? "测试失败" : verified ? "待处理" : "待测试";

  function choose(next: ImageChoice) {
    setChoice(next);
    setError("");
    const url = new URL(window.location.href);
    url.searchParams.set("feature", "storyboard");
    url.searchParams.set("vendor", next.vendor);
    if (next.model) url.searchParams.set("model", next.model);
    else url.searchParams.delete("model");
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  }
  async function activate() {
    if (!card || lock.current || !image || !dialog || dialog === "local") return;
    const rollback = dialog === "rollback";
    if (rollback ? !card.canRollback : !canEnable || !image.testToken) return;
    lock.current = true;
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
      choose({ vendor: enabled.vendor, model: enabled.model });
    } catch (e) {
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
        {card && <button type="button" className={s.primary} disabled={!canEnable}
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
              <select aria-label="分镜生图渠道" value={current.vendor} onChange={e => {
                const vendor = e.target.value;
                if (isFfImageChannel(vendor)) choose({ vendor, model: "" });
              }}>
                {card.slots.map(item => <option key={item.vendor} value={item.vendor}>{FF_NAMES[item.vendor]}</option>)}
              </select></div>
            </Field>
            <Field title="模型">
              <select aria-label="分镜生图模型" value={current.model} disabled={!image.models.length || !image.vendorKeyConfigured}
                onChange={e => choose({ ...current, model: e.target.value })}>
                <option disabled value="">{!image.vendorKeyConfigured ? "请先配置密钥" : image.models.length ? "选择模型" : "请先同步模型"}</option>
                {current.model && !option && <option disabled value={current.model}>模型已不可用</option>}
                {image.models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
              </select>
            </Field>
            <div role="cell"><StateBadge label={status} tone={active ? "good" : canEnable ? "ready" : "warn"} /></div>
            <div role="cell">
              {!image.vendorKeyConfigured || !image.models.length
                ? <a className={s.flat} href={"/admin/ai-models?channel=" + image.vendor}>
                  {image.vendorKeyConfigured ? "同步模型" : "配置密钥"}</a>
                : <button type="button" className={s.small} disabled={!priced || !!block || busy || !!probe}
                  onClick={() => setProbe({ vendor: image.vendor, model: current.model, image: true, view })}>试生成</button>}
            </div>
          </div>
          <FixedRow icon="image" title="图片编辑" subtitle="参考图与局部修改" channel="FF API" model="当前渠道只支持文字生图" status="未接入" />
          <FixedRow icon="video" title="图生视频" subtitle="将分镜图转为视频" channel="未配置" model="暂无可用视频渠道" status="未接入" />
          <FixedRow icon="sliders" title="智能剪辑" subtitle="剪切、混音与字幕" channel="本地处理" model="内置剪辑规则 · 无需密钥" status="本地"
            action={<button type="button" className={s.flat} onClick={() => setDialog("local")}>查看</button>} />
        </>}
      </div>
      {card && <div className={s.fnote}>
        {error && <p role="alert">{error} <button type="button" className={s.flat} onClick={() => { setError(""); void refresh(); }}>重新读取</button></p>}
        {option && !priced && <p role="status">{NO_QUOTE}</p>}
        {image?.vendorKeyChanged && <p role="status">密钥已更换，请使用新密钥重新测试并启用。</p>}
        {block && <p role="status">{block}</p>}
        {verified && image?.enableBlockReason && <p role="status">{image.enableBlockReason}</p>}
        {matches && image?.failureMessage && <p role="status">{image.failureMessage}</p>}
        {live && !active && <p>当前生图模型 · {live.vendorLabel} / {live.model}{live.modelUnavailable ? "（不可用）" : ""}
          {choice && <button type="button" className={s.flat} onClick={() => {
            if (isFfImageChannel(live.vendor)) choose({ vendor: live.vendor, model: live.model });
          }}>恢复当前选择</button>}</p>}
        <p>分镜生图{storyScope}</p>
        {card.canRollback && <button type="button" className={s.flat} onClick={() => setDialog("rollback")}>回退生图配置</button>}
      </div>}
      <div className={s.fbase}>
        <span>启用后只影响新任务，正在生成的内容沿用原配置。</span>
        {platformAdmin && <a className={s.flat} href="/admin/dubbing-director">AI 配音导演</a>}
        <a className={s.flat} href="/admin/ai-models">管理渠道与密钥</a>
      </div>
      {probe && <ModelProbeDialog choice={probe} onView={onView} onClose={() => setProbe(undefined)} />}
      {dialog && <ModelDialog title={dialog === "local" ? "智能剪辑" : dialog === "enable" ? "启用分镜生图" : "回退生图配置"}
        busy={busy} onClose={() => setDialog(undefined)} footer={<>
          <button type="button" className={s.normal} disabled={busy} onClick={() => setDialog(undefined)}>{dialog === "local" ? "知道了" : "取消"}</button>
          {dialog !== "local" && <button type="button" className={s.primary} disabled={busy}
            onClick={() => void activate()}>{dialog === "enable" ? "确认启用" : "确认回退"}</button>}
        </>}>
        {dialog === "local" ? <p>工作台使用内置剪辑、混音和字幕处理，不调用外部模型。</p>
          : <>
            <b>{dialog === "enable" ? FF_NAMES[current.vendor] + " · " + current.model : "恢复上一个生图配置版本"}</b>
            <p>{storyScope}仅影响新任务。</p>
          </>}
      </ModelDialog>}
    </section>
  );
}
