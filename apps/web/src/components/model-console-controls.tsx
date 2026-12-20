"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  FF_API_AUTH_ERROR, ffApiPricingSchema, realMediaAmountSchema, type FeatureConfigView, type FeatureSlotView,
  type FfApiConnectionView, type FfApiModelOption,
} from "@ai-drama/contracts";
import type { Gateway } from "../lib/admin-models-client";
import { createFeatureConfigClient, FeatureApiError, featureErrorCopy } from "../lib/feature-config-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import s from "./model-console.module.css";

export const FF_NAMES = { "ff-api-image": "FF API · 图片", "ff-api": "FF API · 通用" };
export const NO_QUOTE = "未获取生图报价，请刷新报价或在 FF API 核对售价。";

export function catalogFailure(status: FfApiConnectionView["status"] | undefined, message?: string | null) {
  if (status === "failed" && message === FF_API_AUTH_ERROR) return "密钥无效";
  if (status === "failed" || status === "unknown") return "同步失败";
}

export function imageQuote(option?: FfApiModelOption) {
  if (option?.capability !== "image") return;
  const price = ffApiPricingSchema.safeParse(option.pricing);
  if (price.success && price.data.unit === "image" && price.data.unit_price === option.imagePriceCny) return price.data;
}

// Pad, never round: a ¥0.001 quote must not be displayed as ¥0.00.
function yuan(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return "¥" + whole + "." + fraction.replace(/0+$/, "").padEnd(2, "0");
}

export function perImage(amount: string) {
  return yuan(amount) + "/张";
}

// Convert the two validated decimal strings to 10⁻⁸ CNY units, with no binary rounding.
export function aboveFrameCap(price?: string, cap?: string | null) {
  if (!price || !cap || !realMediaAmountSchema.safeParse(cap).success || !realMediaAmountSchema.safeParse(price).success) return false;
  const units = (value: string) => {
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(8, "0"));
  };
  return units(price) > units(cap);
}

export function TokenRates({ model }: { model: FfApiModelOption }) {
  const result = ffApiPricingSchema.safeParse(model.pricing);
  if (!result.success || result.data.unit !== "million_tokens" || model.capability) return null;
  const { rates } = result.data;
  return <small className={s.rates}>
    每百万 Token · 输入 ¥{rates.input}，输出 ¥{rates.output}，缓存读 ¥{rates.cache_read}，缓存写 ¥{rates.cache_write}
  </small>;
}

export function SyncedAt({ at }: { at?: string | null }) {
  if (!at || !Number.isFinite(Date.parse(at))) return null;
  const label = new Date(at).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  return <time dateTime={at} title="北京时间">上次同步 {label}</time>;
}

export function ChannelMark({ id }: { id: string }) {
  return <span aria-hidden="true" className={s.logo} data-brand={id}>
    {id === "deepseek" ? "D" : id === "bailian-tts" ? "百" : "FF"}
  </span>;
}

export function StateBadge({ label, tone = "idle" }: { label: string; tone?: "good" | "warn" | "idle" | "error" | "ready" }) {
  return <span className={s.badge} data-tone={tone} data-state={label === "当前列表不可用" ? "unavailable" : undefined}><i />{label}</span>;
}

export function ModelDialog({ title, children, onClose, busy = false, footer }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean; footer: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useModalKeyboard(true, panel, () => { if (!busy) onClose(); });
  useEffect(() => {
    const anchor = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    (panel.current?.querySelector<HTMLInputElement>("input:checked") ?? panel.current?.querySelector("input") ?? panel.current)?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (anchor instanceof HTMLElement && anchor.isConnected) anchor.focus();
    };
  }, []);
  return createPortal(
    <div className={s.overlay}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-label={title} ref={panel} tabIndex={-1}>
        <header><h2>{title}</h2><button type="button" disabled={busy} aria-label="关闭" onClick={onClose}>×</button></header>
        <div className={s.dialogBody}>{children}</div>
        <footer>{footer}</footer>
      </div>
    </div>, document.body,
  );
}

export function modelLink(vendor: Gateway, id: string, image: boolean) {
  return "/admin/features?" + new URLSearchParams({ feature: image ? "storyboard" : "writing", vendor, model: id });
}

export function imageBinding(view: FeatureConfigView | null) {
  const card = view?.features.find((item) => item.feature === "storyboard");
  if (!card?.slots.some((item) => item.vendor === "ff-api-image" && item.connected)) return null;
  return {
    ...card,
    slots: card.slots.filter((item): item is FeatureSlotView & { vendor: Gateway } =>
      item.connected && (item.vendor === "ff-api" || item.vendor === "ff-api-image")),
  };
}

export type ProbeSelection = {
  vendor: Gateway;
  model: string;
  image: boolean;
  view: FeatureConfigView;
};

type ProbeNotice = { ok: boolean; text: string; receipt?: boolean; query?: string; at?: string };

export function needsImageReview(slot?: FeatureSlotView) {
  return !!slot && ["unknown", "timeout", "accepted"].includes(slot.draftStatus);
}

const imageUnverified = "测试结果待核实，可能已计费。请先核对 FF API 调用记录，勿重复提交。";
const imageChanged = "原测试的模型或草稿已变更，请核对 FF API 调用记录。本次没有重新提交。";
function passedText(view: FeatureConfigView, image: boolean) {
  return image && view.frameSettings?.mode === "test"
    ? "测试已通过。请先在生图设置中开放给创作者，再启用模型。"
    : "测试已通过。确认启用后，新任务才会使用这个模型。";
}

// Status reads never send a prompt or call a supplier. A success from another bind of
// the same model must not be accepted as the receipt for this attempt.
async function readImageResult(id: string, vendor: Gateway, model: string, signal: AbortSignal,
  publish: (view: FeatureConfigView) => void): Promise<ProbeNotice> {
  const client = createFeatureConfigClient();
  const started = Date.now();
  let seen = false;
  let failures = 0;
  const unread = { ok: false, query: id, text: "暂时无法确认原测试结果，请稍后查询。查询不会再次生图。" };
  for (let attempt = 0; attempt < 100 && Date.now() - started < 245_000; attempt++) {
    if (attempt) await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, attempt < 4 ? 1100 : 3000);
      signal.addEventListener("abort", done, { once: true });
    });
    if (signal.aborted) return unread;
    let next: FeatureConfigView;
    // Older iOS WebViews have AbortController but no AbortSignal.any().
    const request = new AbortController();
    const abort = () => request.abort();
    const timer = setTimeout(abort, 10_000);
    signal.addEventListener("abort", abort, { once: true });
    try {
      next = await client.imageProgress(request.signal);
      failures = 0;
    } catch (cause) {
      if (signal.aborted || ++failures >= 4 || (cause instanceof FeatureApiError && [401, 403].includes(cause.status))) return unread;
      continue;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    if (signal.aborted) return unread;
    const current = next.features?.find(row => row.feature === "storyboard")?.slots?.find(slot => slot.vendor === vendor);
    if (!current || current.imageDraftId !== id || current.model !== model || current.vendorKeyChanged) {
      return { ok: false, text: imageChanged };
    }
    if (current.draftStatus === "saved") {
      if (current.failureMessage) {
        publish(next);
        return { ok: false, text: current.failureMessage };
      }
      // A proxy can lose its response before the API finishes checking the confirmed price.
      if (seen || Date.now() - started > 15_000) return unread;
      continue;
    }
    if (!seen || current.draftStatus !== "testing") publish(next);
    seen = true;
    if (current.draftStatus === "testing") continue;
    if (current.draftStatus === "passed" && current.testToken)
      return { ok: true, text: passedText(next, true), at: current.imageTestAt };
    if (current.draftStatus === "failed")
      return { ok: false, text: current.failureMessage || "测试未通过，请核对模型权限和余额。", at: current.imageTestAt };
    return { ok: false, text: current.failureMessage || imageUnverified, at: current.imageTestAt, query: id };
  }
  return unread;
}

export function ModelProbeDialog({ choice, onView, onClose, fromCatalog, onQuoteInvalid, platformAdmin }: {
  platformAdmin?: boolean;
  choice: ProbeSelection;
  onView: (view: FeatureConfigView) => void;
  onClose: () => void;
  fromCatalog?: boolean;
  onQuoteInvalid?: () => void;
}) {
  const { vendor, model, image, view } = choice;
  const feature = image ? "storyboard" : "writing";
  const card = view.features.find((item) => item.feature === feature);
  const slot = card?.slots.find((slot) => slot.vendor === vendor && slot.connected);
  const option = slot?.models.find((entry) => entry.id === model);
  const quote = image ? imageQuote(option) : undefined;
  const over = aboveFrameCap(quote?.unit_price, view.frameSettings?.maxSingleCny);
  const block = !slot?.vendorKeyConfigured || !option
    ? "渠道或模型已变化，请重新读取配置。"
    : image && !quote ? NO_QUOTE : !image && slot.vendorKeyChanged ? null
    : image && view.frameSettings?.mode === "off" ? "独立分镜生图已关闭。"
    : over ? "当前报价超过单张费用上限。" : slot.probeBlockReason;
  const showSettings = image && platformAdmin && view.frameSettings && fromCatalog && block && quote;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProbeNotice>();
  const [reviewed, setReviewed] = useState(false);
  const review = image && needsImageReview(slot);
  const [lookup, setLookup] = useState(image && slot?.draftStatus === "testing" ? slot.imageDraftId : undefined);
  const publish = useRef(onView);
  useEffect(() => { publish.current = onView; }, [onView]);
  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    const finish = (notice: ProbeNotice) => {
      if (!controller.signal.aborted) { setResult(notice); setLookup(undefined); }
    };
    void readImageResult(lookup, vendor, model, controller.signal, view => publish.current(view))
      .then(finish, () => finish({ ok: false, text: imageUnverified, query: lookup }));
    return () => controller.abort();
  }, [lookup, vendor, model]);
  const pending = useRef(false);
  const uncertain = "测试结果未知，可能已计费。请先核对 FF API 调用记录，再决定是否重新测试。";
  const receiptRequest = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => receiptRequest.current?.abort(), []);
  const billingId = image && !lookup && !slot?.vendorKeyChanged
    ? result?.query ?? (!result && review && slot?.model === model ? slot.imageDraftId : undefined)
    : undefined;
  async function checkReceipt(id: string) {
    if (pending.current || busy || receiptRequest.current) return;
    const controller = new AbortController();
    receiptRequest.current = controller;
    setChecking(true);
    setResult({ ok: false, receipt: true, text: "正在核对 FF API 扣费，不会再次生图。" });
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const receipt = await createFeatureConfigClient().imageReceipt(vendor, id, controller.signal);
      if (receipt.model !== model || controller.signal.aborted) throw new Error("Receipt unavailable");
      const { billingStatus, chargedCny, failureHint, requestId } = receipt;
      const confirmed = billingStatus === "charged" || billingStatus === "no_charge";
      const text = billingStatus === "charged" && chargedCny
        ? "FF API 已扣费 " + yuan(chargedCny) + "。扣费回执不能恢复图片，请勿重复提交。"
        : billingStatus === "no_charge" ? "FF API 确认未扣费。" + (failureHint || "本次测试未通过。")
        : billingStatus === "pending" ? "FF API 仍在处理，请稍后核对，勿重复提交。"
        : "FF API 扣费状态待核实，请核对调用记录，勿重复提交。";
      // A billing receipt never proves that this client received a valid picture.
      setResult({ ok: false, receipt: true, text: text + " 请求号 " + requestId, query: confirmed ? undefined : id });
    } catch {
      setResult({ ok: false, receipt: true, query: id, text: "暂时无法确认扣费，请核对 FF API 调用记录，勿重复提交。" });
    } finally {
      clearTimeout(timer);
      receiptRequest.current = null;
      setChecking(false);
    }
  }
  async function test() {
    if (block || pending.current || receiptRequest.current || !slot || result || lookup || (review && !reviewed)) return;
    let draftId: string | undefined;
    pending.current = true;
    setBusy(true);
    let called = false;
    try {
      const client = createFeatureConfigClient();
      const draft = await client.saveDraft(feature, {
        vendor, model, secretAction: "bind_vendor", expectedRevision: view.revision,
        ...(review && { reviewedPreviousImage: true as const }),
      });
      onView(draft);
      const saved = draft.features.find((item) => item.feature === feature)?.slots
        .find((item) => item.vendor === vendor && item.model === model);
      const price = imageQuote(saved?.models.find((item) => item.id === model));
      if (!saved?.keyConfigured || saved.vendorKeyChanged || saved.draftStatus !== "saved" || (!saved.vendorKeyChanged && saved.probeBlockReason)
        || (image && (!quote || price?.unit_price !== quote.unit_price || price.version !== quote.version))) {
        if (image) onQuoteInvalid?.();
        setResult({ ok: false, text: "草稿或报价已变化，本次未发起测试。请重新读取配置。" });
        return;
      }
      draftId = image ? saved.imageDraftId : undefined;
      called = true;
      const receipt = await client.testDraft(feature, {
        expectedRevision: draft.revision, vendor, confirmCost: true,
        ...(quote && { imagePriceCny: quote.unit_price, imagePriceVersion: quote.version }),
      });
      if (draftId) {
        const accepted = imageBinding(receipt.view)?.slots.find(item => item.vendor === vendor);
        if (accepted?.imageDraftId === draftId && accepted.model === model) onView(receipt.view);
        setLookup(draftId);
        return;
      }
      onView(receipt.view);
      const passed = receipt.view.features.find((item) => item.feature === feature)?.slots
        .find((item) => item.vendor === vendor && item.model === model);
      const ok = !!(receipt.probe?.ok && passed?.draftStatus === "passed" && passed.testToken && !passed.vendorKeyChanged);
      setResult({
        ok,
        text: ok ? passedText(receipt.view, image)
          : receipt.probe?.outcome === "failed" ? "测试未通过，请核对模型权限、余额和渠道配置。" : uncertain,
      });
    } catch (error) {
      if (image && error instanceof FeatureApiError && ["FEATURE_IMAGE_PRICE_CHANGED", "FEATURE_PROBE_REFUSED"].includes(error.code)) {
        onQuoteInvalid?.();
        setResult({ ok: false, text: error.code === "FEATURE_IMAGE_PRICE_CHANGED" ? featureErrorCopy(error)
          : "试生成未发出。请刷新报价并核对生图权限和单次费用上限。" });
        return;
      }
      const unknown = !(error instanceof FeatureApiError) || !error.status || error.status === 408 || error.status >= 500;
      if (draftId && (unknown || (error instanceof FeatureApiError && error.code === "FEATURE_TEST_STALE"))) {
        setLookup(draftId);
        return;
      }
      setResult({ ok: false, text: called && unknown ? uncertain : featureErrorCopy(error) });
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }
  return (
    <ModelDialog title={image ? "测试分镜生图" : "测试编剧"} busy={busy} onClose={onClose} footer={<>
      <button type="button" className={s.normal} disabled={busy} onClick={onClose}>{result || lookup ? "关闭" : "取消"}</button>
      {!lookup && (result?.query || (!result && review && slot?.imageDraftId && slot.model === model)) &&
        <button type="button" className={s.normal} disabled={busy}
          onClick={() => setLookup(result?.query ?? slot?.imageDraftId)}>查询原结果</button>}
      {result?.ok && fromCatalog && <a className={s.primary} href={modelLink(vendor, model, image)}>用于{image ? "分镜生图" : "编剧"}</a>}
      {!lookup && !result && showSettings && <a className={s.primary} href={modelLink(vendor, model, true) + "&settings=frame"}>去生图设置</a>}
      {!lookup && !showSettings && !result && <button type="button" className={s.primary} disabled={!!block || busy || (review && !reviewed)} onClick={() => void test()}>
        {busy ? "正在测试…" : "确认测试"}
      </button>}
    </>}>
      <div className={s.summary}><ChannelMark id={vendor} /><div><b>{model}</b><small>{FF_NAMES[vendor]}{block && quote && " · " + perImage(quote.unit_price)}</small></div></div>
      {lookup ? <p role="status">正在查询原测试结果。可关闭窗口，稍后查看进度，不会重复生图。</p> : result ? <>
        <p role={result.ok || result.receipt ? "status" : "alert"}>{result.text.split(" 请求号 ")[0]}</p>
        {result.text.includes(" 请求号 ") && <small className={s.probeId}>FF API 请求号
          <code>{result.text.split(" 请求号 ")[1]}</code></small>}
        {result.at && <small>结果更新时间（北京时间） {new Date(result.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>}
        {result.query && !result.receipt && <small>仅查询红果已保存的测试结果。核对扣费不会再次生图。</small>}
      </> : block ? <p role="alert">{block}</p> : <>
        <p>{image ? "使用内置示例生成一张分镜图。" : card?.probeScale}</p>
        <p className={s.charge}>确认会更新本渠道的{image ? "生图" : "编剧"}草稿并调用一次模型，
          {quote ? "预计费用 " + perImage(quote.unit_price) + "。" : card?.probeCostNote}
          不会自动启用。
        </p>
        {review ? <>
          <p role="alert">上次测试 · {slot?.model} · {slot?.failureMessage || imageUnverified}</p>
          <label className={s.frameConfirm}><input type="checkbox" checked={reviewed} disabled={busy}
            onChange={event => setReviewed(event.target.checked)} />
            我已核对 FF API 调用记录，确认重新测试可能再次计费。</label>
        </> : !image && needsImageReview(slot) && <p role="alert">{uncertain}</p>}
      </>}
      {billingId && <button type="button" className={s.normal} disabled={busy || checking}
        onClick={() => void checkReceipt(billingId)}>核对 FF API 扣费</button>}
    </ModelDialog>
  );
}
