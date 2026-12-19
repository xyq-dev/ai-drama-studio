"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { FeatureConfigView, FeatureSlotView } from "@ai-drama/contracts";
import type { Gateway } from "../lib/admin-models-client";
import { createFeatureConfigClient, FeatureApiError, featureErrorCopy } from "../lib/feature-config-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import s from "./model-console.module.css";

export const FF_NAMES = { "ff-api-image": "FF API · 图片", "ff-api": "FF API · 通用" };
export const NO_QUOTE = "暂无生图报价，请先配置 FRAME_FF_IMAGE_PRICES_CNY。";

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
    (panel.current?.querySelector("input") ?? panel.current)?.focus();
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

export function ModelProbeDialog({ choice, onView, onClose, fromCatalog }: {
  choice: ProbeSelection;
  onView: (view: FeatureConfigView) => void;
  onClose: () => void;
  fromCatalog?: boolean;
}) {
  const { vendor, model, image, view } = choice;
  const feature = image ? "storyboard" : "writing";
  const card = view.features.find((item) => item.feature === feature);
  const slot = card?.slots.find((slot) => slot.vendor === vendor && slot.connected);
  const option = slot?.models.find((entry) => entry.id === model);
  const block = !slot?.vendorKeyConfigured || !option
    ? "渠道或模型已变化，请重新读取配置。"
    : image && !option.imagePriceCny ? NO_QUOTE : slot.vendorKeyChanged ? null : slot.probeBlockReason;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const pending = useRef(false);
  const uncertain = "测试结果未知，可能已计费。请先核对 FF API 调用记录，再决定是否重新测试。";
  async function test() {
    if (block || pending.current || !slot || result) return;
    pending.current = true;
    setBusy(true);
    let called = false;
    try {
      const client = createFeatureConfigClient();
      const draft = await client.saveDraft(feature, {
        vendor, model, secretAction: "bind_vendor", expectedRevision: view.revision,
      });
      onView(draft);
      const saved = draft.features.find((item) => item.feature === feature)?.slots
        .find((item) => item.vendor === vendor && item.model === model);
      const price = saved?.models.find((item) => item.id === model)?.imagePriceCny;
      if (!saved?.keyConfigured || saved.vendorKeyChanged || saved.draftStatus !== "saved" || (!saved.vendorKeyChanged && saved.probeBlockReason)
        || (image && price !== option?.imagePriceCny)) {
        setResult({ ok: false, text: "草稿或报价已变化，本次未发起测试。请重新读取配置。" });
        return;
      }
      called = true;
      const receipt = await client.testDraft(feature, {
        expectedRevision: draft.revision, vendor, confirmCost: true,
      });
      onView(receipt.view);
      const passed = receipt.view.features.find((item) => item.feature === feature)?.slots
        .find((item) => item.vendor === vendor && item.model === model);
      const ok = !!(receipt.probe?.ok && passed?.draftStatus === "passed" && passed.testToken && !passed.vendorKeyChanged);
      setResult({
        ok,
        text: ok ? "测试已通过。确认启用后，新任务才会使用这个模型。"
          : receipt.probe?.outcome === "failed" ? "测试未通过，请核对模型权限、余额和渠道配置。" : uncertain,
      });
    } catch (error) {
      const unknown = !(error instanceof FeatureApiError) || !error.status || error.status === 408 || error.status >= 500;
      setResult({ ok: false, text: called && unknown ? uncertain : featureErrorCopy(error) });
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }
  return (
    <ModelDialog title={image ? "测试分镜生图" : "测试编剧"} busy={busy} onClose={onClose} footer={<>
      <button type="button" className={s.normal} disabled={busy} onClick={onClose}>{result ? "关闭" : "取消"}</button>
      {result?.ok && fromCatalog && <a className={s.primary} href={modelLink(vendor, model, image)}>用于{image ? "分镜生图" : "编剧"}</a>}
      {!result && <button type="button" className={s.primary} disabled={!!block || busy} onClick={() => void test()}>
        {busy ? "正在测试…" : "确认测试"}
      </button>}
    </>}>
      <div className={s.summary}><ChannelMark id={vendor} /><div><b>{model}</b><small>{FF_NAMES[vendor]}</small></div></div>
      {result ? <p role={result.ok ? "status" : "alert"}>{result.text}</p> : block ? <p role="alert">{block}</p> : <>
        <p>{image ? "使用内置示例生成一张分镜图。" : card?.probeScale}</p>
        <p className={s.charge}>确认会更新本渠道的{image ? "生图" : "编剧"}草稿并调用一次模型，
          {image ? "预计费用 ¥" + option?.imagePriceCny + " / 张。" : card?.probeCostNote}
          不会自动启用。
        </p>
        {(slot?.draftStatus === "unknown" || slot?.draftStatus === "timeout" || slot?.draftStatus === "accepted") &&
          <p role="alert">{uncertain}</p>}
      </>}
    </ModelDialog>
  );
}
