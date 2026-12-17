"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  isActiveModelChannel,
  ffApiModelIdSchema,
  type FeatureCardView,
  type FeatureConfigView,
  type FeatureSlotView,
  type FeatureVendor,
} from "@ai-drama/contracts";
import { AutoCreationStatus } from "./auto-creation-status";
import { BailianTtsRow } from "./bailian-tts-admin";
import { AiModelsHeader } from "./ai-models-header";
import { AdminFrame, AdminGateView, useOperatorGate } from "./admin-access";
import { SAVED_SECRET_MASK } from "../lib/ai-model-vendors";
import { AdminCreatorSkills } from "./admin-creator-skills";
import { ModelSelect } from "./model-select";
import { useModalKeyboard } from "../lib/modal-keyboard";
import {
  FeatureApiError,
  createFeatureConfigClient,
  featureErrorCopy,
} from "../lib/feature-config-client";
import styles from "./feature-config.module.css";

const feature = "writing" as const;

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <img src={`/design/tailadmin-v2/icon-${name}.svg`} width={size} height={size} alt="" />;
}

function readSelection() {
  const empty = { vendor: null, model: null };
  if (typeof window === "undefined") return empty;
  const params = new URLSearchParams(window.location.search);
  const vendor = params.get("vendor");
  if (params.get("feature") !== feature || !isActiveModelChannel(vendor)) return empty;
  const parsed = ffApiModelIdSchema.safeParse(params.get("model"));
  return { vendor, model: vendor === "ff-api" && parsed.success ? parsed.data : null };
}

function replaceSelection(vendor: FeatureVendor | null) {
  const params = new URLSearchParams(window.location.search);
  params.set("feature", feature);
  params.delete("model");
  if (vendor) params.set("vendor", vendor);
  else params.delete("vendor");
  const query = params.toString();
  window.history.replaceState(
    null,
    "",
    query ? `${window.location.pathname}?${query}` : window.location.pathname,
  );
}

function liveMatches(card: FeatureCardView, slot: FeatureSlotView): boolean {
  if (typeof slot.isLive === "boolean") return slot.isLive;
  return Boolean(card.live && card.live.vendor === slot.vendor && card.live.model === slot.model);
}

function pendingDraft(card: FeatureCardView): FeatureSlotView | null {
  return (
    card.slots.find(
      (item) =>
        item.draftStatus === "saved" ||
        item.draftStatus === "failed" ||
        item.draftStatus === "unknown" ||
        item.draftStatus === "accepted" ||
        item.draftStatus === "timeout" ||
        item.draftStatus === "testing" ||
        (item.draftStatus === "passed" && !liveMatches(card, item)),
    ) ?? null
  );
}

const DRAFT_STATUS_LABEL = {
  saved: "草稿已保存 · 待验证",
  testing: "检测中",
  accepted: "已受理",
  passed: "检测通过",
  failed: "检测失败",
  timeout: "检测超时",
  unknown: "结果未知",
};

function formError(caught: unknown) {
  return {
    message: featureErrorCopy(caught),
    code: caught instanceof FeatureApiError ? caught.code : undefined,
  };
}

export function FeatureConfig() {
  const { gate, reload, platformAdmin } = useOperatorGate();
  const client = useMemo(() => createFeatureConfigClient(), []);
  const [initial] = useState(readSelection);
  const [vendor, setVendor] = useState<FeatureVendor | null>(initial.vendor);
  const [editing, setEditing] = useState(Boolean(initial.model));
  const [view, setView] = useState<FeatureConfigView | null>(null);
  const [failed, setFailed] = useState(false);
  const [rebind, setRebind] = useState(false);
  const [editedModel, setEditedModel] = useState<string | null>(initial.model);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ message: string; code?: string; unknown?: boolean } | null>(
    null,
  );
  const [dialog, setDialog] = useState<"test" | "enable" | null>(null);
  const selectionVersion = useRef(0);
  const priorVendor = useRef<FeatureVendor | null>(initial.vendor);
  const viewEpoch = useRef(0);
  const drawerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const drawerOpen = Boolean(editing && view);
  useModalKeyboard(drawerOpen && !dialog, drawerRef, cancelEdit);
  useModalKeyboard(Boolean(dialog), dialogRef, () => setDialog(null));
  const busyRef = useRef(false);

  useEffect(() => {
    if (!drawerOpen) return;
    const opener = document.activeElement;
    drawerRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [drawerOpen]);

  useEffect(() => {
    if (!dialog) return;
    const trigger = document.activeElement;
    dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        drawerRef.current?.contains(trigger)
      ) {
        trigger.focus();
      } else {
        drawerRef.current?.querySelector<HTMLElement>("button")?.focus();
      }
    };
  }, [dialog]);

  // Catalog sync and key replacement can invalidate saved tests. Refresh the binding view
  // after either action; a slower read must not hide a more recent mutation.
  const refresh = useCallback(async () => {
    const epoch = ++viewEpoch.current;
    try {
      const next = await client.view();
      if (!Array.isArray(next?.features)) throw new Error("Invalid feature settings");
      if (epoch === viewEpoch.current) {
        setFailed(false);
        acceptView(next);
      }
    } catch {
      if (epoch === viewEpoch.current) setFailed(true);
    }
  }, [client]);

  useEffect(() => {
    if (gate !== "ready") return;
    setFailed(false);
    setView(null);
    void refresh();
    // A trip to channel settings can invalidate an earlier verification.
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) void refresh();
    };
    window.addEventListener("pageshow", onRestore);
    return () => {
      window.removeEventListener("pageshow", onRestore);
      viewEpoch.current++;
    };
  }, [refresh, gate]);

  // A rolling upgrade can still return snapshots from the old multi-provider API.
  // Keep retired live bindings and drafts out of both the summary and mutation flows.
  const card = useMemo(() => {
    const writing = view?.features.find((item) => item.feature === feature);
    if (!writing) return null;
    const live = writing.live && isActiveModelChannel(writing.live.vendor) ? writing.live : null;
    const slots = writing.slots.filter(
      (item) => isActiveModelChannel(item.vendor) && item.connected,
    );
    // Only the new API verifies that the previous version belongs to an active channel.
    const canRollback =
      writing.canRollback && live === writing.live && slots.length === writing.slots.length;
    return { ...writing, live, slots, canRollback };
  }, [view]);
  const slot = card?.slots.find((item) => item.vendor === vendor) ?? null;
  const fieldKey = slot ? `${feature}:${slot.vendor}` : "";
  const savedModel = slot?.model ?? (card?.live?.vendor === vendor ? card?.live?.model : "") ?? "";
  const model = slot ? (editedModel ?? savedModel) : "";
  const available = Boolean(slot?.models.some((entry) => entry.id === model));
  const canBindVendor = Boolean(
    slot?.vendorKeyConfigured && (!slot.keyConfigured || rebind || slot.vendor === "ff-api"),
  );
  const canSave = Boolean(available && !busy && (canBindVendor || slot?.keyConfigured));
  const savedStatus =
    available &&
    slot?.keyConfigured &&
    slot.draftStatus !== "blank" &&
    editedModel === null &&
    model === slot.model &&
    !rebind
      ? slot.draftStatus
      : null;
  const needsTest =
    savedStatus === "saved" ||
    savedStatus === "failed" ||
    savedStatus === "unknown" ||
    savedStatus === "accepted" ||
    savedStatus === "timeout";
  const canTest = Boolean(needsTest && !busy && !slot?.probeBlockReason);
  const visibleStatus = savedStatus && busy === `test:${fieldKey}` ? "testing" : savedStatus;
  const needsEnable = Boolean(savedStatus === "passed" && card && slot && !liveMatches(card, slot));
  const storageError = needsEnable && error?.code === "FEATURE_WRITING_STORAGE_UNAVAILABLE";
  const enableBlockReason = slot?.enableBlockReason || (storageError ? error.message : null);
  const canEnable = Boolean(needsEnable && slot?.testToken && !enableBlockReason && !busy);

  // A newer server revision may be adopted after navigation; its receipt must not close a new editor.
  function acceptView(next: FeatureConfigView) {
    setView((previous) => (previous && previous.revision > next.revision ? previous : next));
  }

  async function rollback() {
    if (!view || !card?.canRollback || busyRef.current) return;
    const version = selectionVersion.current;
    busyRef.current = true;
    setBusy("rollback");
    setError(null);
    try {
      const next = await client.rollback(feature, { expectedRevision: view.revision });
      acceptView(next);
      if (selectionVersion.current === version) cancelEdit();
    } catch (caught) {
      if (selectionVersion.current === version) setError(formError(caught));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  function selectVendor(next: FeatureVendor) {
    if (!isActiveModelChannel(next)) return;
    selectionVersion.current++;
    setEditedModel("");
    setRebind(false);
    setVendor(next);
    setEditing(true);
    setDialog(null);
    setError(null);
    replaceSelection(next);
  }

  function cancelEdit() {
    selectionVersion.current++;
    setEditedModel(null);
    setRebind(false);
    setVendor(priorVendor.current);
    setEditing(false);
    setError(null);
    replaceSelection(priorVendor.current);
  }

  function beginConfigure() {
    if (!card) return;
    selectionVersion.current++;
    priorVendor.current = vendor;
    const preferred = card.slots.find((entry) => entry.vendor === priorVendor.current);
    const current = card.slots.find((entry) => entry.vendor === card.live?.vendor);
    const next = (preferred ?? pendingDraft(card) ?? current)?.vendor ?? null;
    setVendor(next);
    setRebind(false);
    setEditedModel(null);
    setEditing(true);
    setError(null);
    replaceSelection(next);
  }

  async function save() {
    if (!card || !slot || !view || !canSave || busyRef.current) return;
    const version = selectionVersion.current;
    busyRef.current = true;
    setBusy("save");
    setError(null);
    try {
      const next = await client.saveDraft(feature, {
        expectedRevision: view.revision,
        vendor: slot.vendor,
        model,
        secretAction: canBindVendor ? "bind_vendor" : "keep",
      });
      acceptView(next);
      if (selectionVersion.current !== version) return;
      priorVendor.current = slot.vendor;
      replaceSelection(slot.vendor);
      setEditedModel(null);
      setRebind(false);
    } catch (caught) {
      if (selectionVersion.current === version) setError(formError(caught));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  async function confirmTest() {
    if (!card || !slot || !view || !canTest || busyRef.current) return;
    const version = selectionVersion.current;
    busyRef.current = true;
    setBusy(`test:${fieldKey}`);
    setDialog(null);
    setError(null);
    try {
      const result = await client.testDraft(feature, {
        expectedRevision: view.revision,
        vendor: slot.vendor,
        confirmCost: true,
      });
      acceptView(result.view);
    } catch (caught) {
      if (version === selectionVersion.current) {
        const unknown =
          caught instanceof FeatureApiError &&
          (caught.status === 0 || caught.status === 408 || caught.status === 504);
        setError({
          unknown,
          code: caught instanceof FeatureApiError ? caught.code : undefined,
          message: unknown
            ? "结果未知，请刷新配置并核对供应商调用记录。"
            : featureErrorCopy(caught),
        });
      }
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  async function confirmEnable() {
    if (!card || !slot?.testToken || !view || !canEnable || busyRef.current) return;
    const version = selectionVersion.current;
    busyRef.current = true;
    setBusy("enable");
    setDialog(null);
    setError(null);
    try {
      const next = await client.enable(feature, {
        expectedRevision: view.revision,
        vendor: slot.vendor,
        testToken: slot.testToken,
      });
      acceptView(next);
      if (selectionVersion.current === version) {
        priorVendor.current = slot.vendor;
        cancelEdit();
      }
    } catch (caught) {
      if (selectionVersion.current === version) setError(formError(caught));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  if (gate !== "ready") {
    return (
      <AdminFrame>
        <AiModelsHeader current="features" />
        <AdminGateView gate={gate} onRetry={gate === "failed" ? reload : undefined} />
      </AdminFrame>
    );
  }
  if (failed || (view && !card?.slots.length)) {
    return (
      <AdminFrame>
        <AiModelsHeader current="features" />
        <AutoCreationStatus />
        <AdminGateView
          gate="failed"
          onRetry={() => {
            setFailed(false);
            reload();
          }}
        />
      </AdminFrame>
    );
  }
  if (!view || !card) {
    return (
      <AdminFrame>
        <AiModelsHeader current="features" />
        <AdminGateView gate="loading" />
      </AdminFrame>
    );
  }

  const dialogs = (
    <>
      {editing && card ? (
        <div className={`${styles.modal} ${styles.drawerBackdrop}`} hidden={Boolean(dialog)}>
          <div
            ref={drawerRef}
            className={styles.drawer}
            role="dialog"
            aria-modal="true"
            aria-label="编剧配置"
          >
            <Editor
              card={card}
              slot={slot}
              model={model}
              rebind={rebind}
              busy={busy}
              onVendor={selectVendor}
              onModel={(value) => {
                selectionVersion.current++;
                setEditedModel(value);
                setError(null);
              }}
              onRebind={() => {
                selectionVersion.current++;
                setRebind((value) => !value);
                setError(null);
              }}
              onRollback={() => void rollback()}
              onClose={cancelEdit}
            >
              {visibleStatus && !error && (
                <div role="status" className={styles.draftStatus} data-outcome={visibleStatus}>
                  <strong>{DRAFT_STATUS_LABEL[visibleStatus]}</strong>
                  {(visibleStatus === "failed" ||
                    visibleStatus === "unknown" ||
                    visibleStatus === "accepted" ||
                    visibleStatus === "timeout") &&
                    slot?.failureMessage && <p>{slot.failureMessage}</p>}
                </div>
              )}
              {error && !storageError && (
                <p className={error.unknown ? styles.hint : styles.fail} role="alert">
                  {error.message}
                </p>
              )}
              {needsEnable && enableBlockReason && (
                <p id="feature-enable-block" className={styles.hint}>
                  {enableBlockReason}
                </p>
              )}
              {slot?.probeBlockReason && !rebind && (
                <p id="feature-probe-block" className={styles.hint}>
                  {slot.probeBlockReason}
                </p>
              )}
              <div className={styles.drawerFooter}>
                <button type="button" className={styles.secondary} onClick={cancelEdit}>
                  关闭
                </button>
                {!savedStatus || (savedStatus === "testing" && !busy) ? (
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={!canSave}
                    onClick={() => void save()}
                  >
                    {busy === "save" ? "正在保存…" : "保存草稿"}
                  </button>
                ) : null}
                {needsTest && (
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={!canTest}
                    aria-describedby={slot?.probeBlockReason ? "feature-probe-block" : undefined}
                    onClick={() => setDialog("test")}
                  >
                    验证草稿
                  </button>
                )}
                {needsEnable && (
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={!canEnable}
                    aria-describedby={enableBlockReason ? "feature-enable-block" : undefined}
                    onClick={() => setDialog("enable")}
                  >
                    {busy === "enable" ? "正在启用…" : "确认启用"}
                  </button>
                )}
              </div>
            </Editor>
          </div>
        </div>
      ) : null}
      {dialog === "test" && slot ? (
        <div className={styles.modal}>
          <div
            ref={dialogRef}
            className={styles.dialog}
            role="dialog"
            aria-modal="true"
            aria-label="验证草稿"
          >
            <h2>验证草稿</h2>
            <p>
              {slot.label} · {slot.models.find((item) => item.id === model)?.label ?? model}
            </p>
            <p>{card.probeScale}</p>
            <p>{card.probeCostNote}</p>
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondary} onClick={() => setDialog(null)}>
                取消
              </button>
              <button type="button" className={styles.primary} onClick={() => void confirmTest()}>
                确认验证
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {dialog === "enable" && slot ? (
        <div className={styles.modal}>
          <div
            ref={dialogRef}
            className={styles.dialog}
            role="dialog"
            aria-modal="true"
            aria-label="确认启用"
          >
            <h2>确认启用</h2>
            <p>
              启用后，新的「AI 一键创作」任务使用 {slot.label} ·{" "}
              {slot.models.find((item) => item.id === model)?.label ?? model}
              。已提交的任务继续使用原配置。
            </p>
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondary} onClick={() => setDialog(null)}>
                取消
              </button>
              <button type="button" className={styles.primary} onClick={() => void confirmEnable()}>
                确认启用
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
  return (
    <AdminFrame>
      <AiModelsHeader current="features" />
      <AutoCreationStatus />
      <FeatureBindings card={card} onEdit={beginConfigure}>
        {platformAdmin && <BailianTtsRow surface="feature" />}
        {platformAdmin && <a href="/admin/dubbing-director">AI 配音导演</a>}
      </FeatureBindings>
      {dialogs}
      <AdminCreatorSkills client={client} onUpdated={refresh} />
    </AdminFrame>
  );
}

function channelLabel(vendor: string, label: string) {
  if (vendor === "deepseek") return "DeepSeek 官方直连";
  return label;
}

function channelSummary(card: FeatureCardView) {
  if (card.live) return channelLabel(card.live.vendor, card.live.vendorLabel);
  return "可选 " + card.slots.map(({ label }) => label).join(" / ");
}

function FeatureBindings({ card, onEdit, children }: { card: FeatureCardView; onEdit: () => void; children: ReactNode }) {
  const live = card.live;
  const pending = !!pendingDraft(card);
  const status = live?.modelUnavailable
    ? "当前列表不可用"
    : live
      ? "已启用"
      : pending
        ? "有草稿"
        : "待配置";
  return (
    <section className={styles.bindings} aria-label="功能绑定">
      <div role="table" aria-label="功能绑定">
        <div className={styles.bindingColumns} role="row">
          {["创作功能", "接入渠道", "生效模型", "配置状态", "操作"].map((name) => (
            <span key={name} role="columnheader">
              {name}
            </span>
          ))}
        </div>
        <div role="row" className={styles.bindingRow} data-feature={feature} aria-current="true">
          <div role="rowheader" className={styles.purpose}>
            <span className={styles.glyph} data-icon={feature} aria-hidden="true">
              <Icon size={21} name="script-manual" />
            </span>
            <div>
              <strong>编剧</strong>
              <small>AI 一键创作</small>
            </div>
          </div>
          <span className={styles.channel} role="cell">
            {channelSummary(card)}
          </span>
          <span role="cell" className={styles.modelId} data-empty={!live} title={live?.modelLabel}>
            {live?.model ?? "—"}
          </span>
          <span role="cell" className={styles.bindingStatus}>
            <span
              className={styles.status}
              data-state={
                live?.modelUnavailable
                  ? "unavailable"
                  : live
                    ? "active"
                    : pending
                      ? "draft"
                      : "idle"
              }
            >
              {status}
            </span>
            {live && pending && <small>有草稿</small>}
          </span>
          <div role="cell" className={styles.configure}>
            <button type="button" aria-label="配置编剧" onClick={onEdit}>
              配置
              <Icon name="chevron-right" size={13} />
            </button>
          </div>
        </div>
        {children}
      </div>
    </section>
  );
}

function Editor({
  card,
  slot,
  model,
  rebind,
  busy,
  onVendor,
  onModel,
  onRebind,
  onRollback,
  children,
  onClose,
}: {
  card: FeatureCardView;
  slot: FeatureSlotView | null;
  model: string;
  rebind: boolean;
  busy: string;
  onVendor: (vendor: FeatureVendor) => void;
  onModel: (model: string) => void;
  onRebind: () => void;
  onRollback: () => void;
  children: ReactNode;
  onClose: () => void;
}) {
  const hasKey = slot?.keyConfigured || slot?.vendorKeyConfigured;
  const isFF = slot?.vendor === "ff-api";
  const channelHref = slot ? `/admin/ai-models/${slot.vendor}` : "/admin/ai-models";
  return (
    <section className={styles.bindingSheet} aria-label="编剧草稿">
      <header className={styles.sheetHead}>
        <div>
          <small>功能配置</small>
          <h2>编剧配置</h2>
        </div>
        <button type="button" className={styles.close} onClick={onClose} aria-label="关闭面板">
          <Icon name="x" />
        </button>
      </header>
      <div className={styles.live}>
        <span>当前生效配置</span>
        <strong>
          {card.live
            ? `${channelLabel(card.live.vendor, card.live.vendorLabel)} · ${card.live.model}`
            : "尚未启用"}
        </strong>
        {card.live?.modelUnavailable && (
          <p className={styles.hint}>当前模型已不在渠道目录中，请选择新模型，验证后启用。</p>
        )}
        {card.canRollback && (
          <button
            type="button"
            className={styles.rebind}
            disabled={Boolean(busy)}
            onClick={onRollback}
          >
            {busy === "rollback" ? "正在回退…" : "回退到上一配置版本"}
          </button>
        )}
      </div>
      <div className={styles.fields}>
        <label className={styles.field}>
          <span>调用渠道</span>
          <select
            value={slot?.vendor ?? ""}
            onChange={(event) => onVendor(event.target.value as FeatureVendor)}
            disabled={busy === "save"}
          >
            <option value="" disabled>
              请选择渠道
            </option>
            {card.slots.map((item) => (
              <option key={item.vendor} value={item.vendor}>
                {channelLabel(item.vendor, item.label)}
              </option>
            ))}
          </select>
        </label>
        <ModelSelect
          key={slot?.vendor ?? "blank"}
          label="模型"
          value={model}
          options={slot?.models ?? []}
          onChange={onModel}
          disabled={!slot?.models.length || busy === "save"}
        />
        {slot && !slot.models.length && (!isFF || hasKey) && (
          <p className={styles.hint}>
            {isFF ? (
              <>
                当前没有可用模型，请先<a href={channelHref}>同步模型目录</a>。
              </>
            ) : (
              "当前渠道暂无可选模型。"
            )}
          </p>
        )}
        {isFF && <p className={styles.hint}>FF API 按模型计费，红果按会员额度计次。</p>}
        {slot &&
          (isFF && hasKey ? (
            <p className={styles.ffNote}>
              <Icon name="key-round" />
              使用 FF API 通用密钥
            </p>
          ) : (
            <div className={styles.field}>
              <span>{isFF ? "通用密钥" : "渠道密钥"}</span>
              <div className={styles.keyRow}>
                {hasKey ? (
                  <span aria-label="已保存密钥">{SAVED_SECRET_MASK}</span>
                ) : (
                  <span>尚未添加</span>
                )}
                <a href={channelHref}>{hasKey ? "管理密钥" : "配置密钥"}</a>
              </div>
              {slot.vendorKeyChanged && (
                <label className={styles.useLatest}>
                  <input
                    type="checkbox"
                    checked={rebind}
                    disabled={Boolean(busy)}
                    onChange={onRebind}
                  />
                  使用渠道最新密钥（需重新验证）
                </label>
              )}
            </div>
          ))}
      </div>
      {children}
    </section>
  );
}
