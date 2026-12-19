"use client";

import { useRef, useState } from "react";
import { frameSettingsSaveSchema, frameCapSchema, type FeatureConfigView, type FrameSettingsView } from "@ai-drama/contracts";
import type { Gateway } from "../lib/admin-models-client";
import { createFeatureConfigClient, FeatureApiError, featureErrorCopy } from "../lib/feature-config-client";
import { aboveFrameCap, ChannelMark, FF_NAMES, ModelDialog, perImage } from "./model-console-controls";
import s from "./model-console.module.css";

const modes = [
  { id: "off", label: "关闭生图" },
  { id: "test", label: "仅管理员试生成" },
  { id: "live", label: "开放给创作者" },
] as const;

type Props = {
  settings: FrameSettingsView;
  revision: number;
  vendor: Gateway;
  model?: string;
  price?: string;
  liveModel?: string;
  onSaved: (next: FeatureConfigView) => void;
  onClose: () => void;
  onReload: () => void;
};

export function FrameSettingsDialog(props: Props) {
  // An intervening catalog refresh must not silently authorize a write against a newer revision.
  const [{ settings, revision, vendor, model, price, liveModel }] = useState(props);
  const [mode, setMode] = useState(settings.mode);
  const [limit, setLimit] = useState(settings.maxSingleCny ?? price ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const locked = useRef(false);
  const enabled = mode !== "off";
  const cap = limit.trim();
  const valid = frameCapSchema.safeParse(cap).success;
  const over = valid && aboveFrameCap(price, cap);
  const conflict = stale || revision !== props.revision;
  const body = frameSettingsSaveSchema.safeParse({
    mode, expectedRevision: revision, maxSingleCny: enabled ? cap : settings.maxSingleCny, confirmCost: enabled && confirmed,
  });

  function edit() {
    setError("");
    setConfirmed(false);
  }

  async function save() {
    if (locked.current || conflict || !body.success) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await createFeatureConfigClient().saveFrameSettings(body.data);
      if (!next.frameSettings || next.frameSettings.mode !== mode || !(next.revision > revision)
        || !Array.isArray(next.features)) {
        setStale(true);
        return;
      }
      props.onSaved(next);
    } catch (cause) {
      if (cause instanceof FeatureApiError && (cause.code === "ADMIN_CONFIG_CONFLICT" || !cause.status)) setStale(true);
      else setError(cause instanceof FeatureApiError && cause.status === 403 ? "没有修改权限，请刷新后重新登录。" : featureErrorCopy(cause));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <ModelDialog title="分镜生图设置" busy={busy} onClose={props.onClose} footer={<>
      <button type="button" className={s.normal} disabled={busy} onClick={props.onClose}>取消</button>
      {conflict
        ? <button type="button" className={s.primary} disabled={busy} onClick={props.onReload}>重新读取</button>
        : <button type="button" className={s.primary} disabled={busy || !body.success}
          onClick={() => void save()}>{busy ? "保存中…" : "保存设置"}</button>}
    </>}>
      <div className={s.summary}>
        <ChannelMark id={vendor} />
        <div><b>{model || "尚未选择模型"}</b><small>{FF_NAMES[vendor]}</small></div>
        {price && <strong className={s.quoteAmount}>{perImage(price)}</strong>}
      </div>
      <fieldset className={s.frameModes} disabled={busy || conflict}>
        <legend>使用范围</legend>
        <div>
          {modes.map(item => (
            <label key={item.id} data-selected={item.id === mode}>
              <input type="radio" name="frame-mode" value={item.id} checked={item.id === mode}
                onChange={() => { edit(); setMode(item.id); }} />
              {item.label}
            </label>
          ))}
        </div>
        <small>适用于 FF API 图片和通用渠道。{mode === "off" ? "停止试生成和创作者的新请求。"
          : mode === "test" ? "只允许有测试权限的管理员试生成。"
            : liveModel ? "保存后创作者可使用已绑定的 " + liveModel + "。"
              : "新模型仍需试生成通过后单独启用。"}</small>
      </fieldset>
      {enabled && <div className={s.frameLimit}>
        <label htmlFor="frame-limit">单张费用上限（元）</label>
        <input id="frame-limit" type="text" autoComplete="off" inputMode="decimal" placeholder="输入金额"
          aria-invalid={!valid} aria-describedby="frame-limit-help" value={limit} disabled={busy || conflict}
          onChange={e => { edit(); setLimit(e.target.value); }} />
        <small id="frame-limit-help" role={!valid ? "alert" : undefined} data-warning={over}>
          {!valid ? "请输入大于 0 的金额，整数和小数部分各不超过 8 位。"
            : over ? "所选模型报价高于上限，保存后将阻止该模型生图。"
              : "单张报价超过上限时自动拦截。批量生图按张计费。"}</small>
      </div>}
      <div className={s.frameInfo}>
        <span>{settings.production ? "生产环境" : "非生产环境"} · {settings.source === "admin" ? "后台设置 v" + settings.version : "服务器配置"}</span>
        <span>{settings.receiptReady ? "回执密钥已就绪" : "保存时自动配置回执密钥"}</span>
      </div>
      {enabled && <label className={s.frameConfirm}>
        <input type="checkbox" aria-label="我已了解生图费用" disabled={busy || conflict} checked={confirmed}
          onChange={e => setConfirmed(e.target.checked)} />
        <span>我已了解{mode === "test" ? "试生成" : "试生成和创作者生图"}可能产生费用，保存设置不会扣费。</span>
      </label>}
      {conflict ? <p role="alert">当前设置无法确认，请重新读取后再修改。</p> : error && <p role="alert">{error}</p>}
    </ModelDialog>
  );
}
