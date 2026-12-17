"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  FEATURE_LABELS,
  WRITING_MODEL_CHANNELS,
  type AdminVendorCheckResult,
  type AdminVendorView,
} from "@ai-drama/contracts";
import { AdminFrame, AdminGateView, useOperatorGate } from "./admin-access";
import {
  AI_MODELS_CATALOG_HREF,
  DEEPSEEK_CHANNEL,
  FF_CHANNEL,
  type AiModelChannel,
  SAVED_SECRET_MASK,
  channelFeatures,
} from "../lib/ai-model-vendors";
import { createAdminModelsClient, AdminApiError } from "../lib/admin-models-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BailianTtsRow } from "./bailian-tts-admin";
import { AiModelsHeader } from "./ai-models-header";
import { FfApiConnectionCard, ffStatus, useChannelView } from "./ff-api-connection";
import { ModelSelect } from "./model-select";
import styles from "./ai-model-vendors.module.css";

type Client = ReturnType<typeof createAdminModelsClient>;
type CheckReceipt = Pick<AdminVendorCheckResult, "status" | "message">;
const UNKNOWN_CHECK: CheckReceipt = { status: "unknown", message: "结果未知" };

function SavedModel({ view }: { view: AdminVendorView }) {
  if (!view.model) return <>未设置</>;
  const selected = view.models.find(({ id }) => id === view.model);
  return selected ? (
    <>{selected.label}</>
  ) : (
    <>
      {view.model}
      <small className={styles.detail}>当前列表不可用</small>
    </>
  );
}

export function AiModelCatalog() {
  return <ChannelPage />;
}

function ChannelPage({ title, children }: { title?: string; children?: ReactNode }) {
  const { gate, reload, platformAdmin } = useOperatorGate();
  return (
    <AdminFrame>
      {title ? (
        <>
          <BackLink />
          <header className={styles.intro}>
            <h1>{title}</h1>
          </header>
        </>
      ) : (
        <AiModelsHeader current="channels" />
      )}
      {gate === "ready" ? (
        children ?? <ChannelKeysPanel platformAdmin={platformAdmin} />
      ) : (
        <AdminGateView gate={gate} onRetry={gate === "failed" ? reload : undefined} />
      )}
    </AdminFrame>
  );
}

function supportedFeatures(vendor: AiModelChannel["id"]) {
  const features = channelFeatures(vendor);
  return features.length
    ? features.map((feature) => FEATURE_LABELS[feature]).join("、")
    : "未接入功能绑定";
}

function ChannelRow({
  item,
  view,
  status,
  failed,
  onReload,
  onManage,
  model,
  tone,
}: {
  item: AiModelChannel;
  view: { keyConfigured: boolean } | null;
  status?: string;
  tone?: string;
  failed: boolean;
  onReload: () => void;
  onManage?: () => void;
  model?: AdminVendorView;
}) {
  const via = item.id === "ff-api" ? "统一接入" : "官方直连";
  const badge = !view
    ? failed
      ? "读取失败"
      : "正在读取…"
    : (status ?? (view.keyConfigured ? "密钥已保存" : "待添加密钥"));
  return (
    <li className={styles.row} data-channel={item.id}>
      <div className={styles.vendorCell}>
        <span aria-hidden="true" className={styles.mark} data-vendor={item.id}>
          {item.mark}
        </span>
        <div>
          {!onManage && !failed ? (
            <strong>{item.label}</strong>
          ) : (
            <a href={item.href}>
              {item.label}
              <span aria-hidden="true"> ›</span>
            </a>
          )}
          <small>{via}</small>
        </div>
      </div>
      <div className={styles.uses}>
        {supportedFeatures(item.id)}
        {model?.model && (
          <small className={styles.detail}>
            默认模型 · <SavedModel view={model} />
          </small>
        )}
      </div>
      <div className={styles.badgeWrap}>
        <span
          className={styles.badge}
          role="status"
          data-outcome={failed ? "failed" : (tone ?? (view?.keyConfigured ? "saved" : undefined))}
        >
          {badge}
        </span>
      </div>
      {!onManage && !failed ? (
        <a className={styles.rowAction} href={item.href} aria-label={item.label + " 接入设置"}>
          接入设置
        </a>
      ) : (
        <button
          className={styles.rowAction}
          type="button"
          disabled={!failed && !view}
          onClick={failed ? onReload : onManage}
        >
          {failed ? "重新读取" : view?.keyConfigured ? "管理密钥" : "添加密钥"}
        </button>
      )}
    </li>
  );
}

function FfKeyRow({ client }: { client: Client }) {
  const { view, failed, reload } = useChannelView(client.ffApi);
  return (
    <ChannelRow
      item={FF_CHANNEL}
      view={view}
      failed={failed}
      onReload={reload}
      status={view ? ffStatus(view) : undefined}
      tone={view?.status}
    />
  );
}

function DeepSeekKeyRow({ client }: { client: Client }) {
  const { view, setView, failed, reload } = useChannelView(client.deepseek);
  const [editing, setEditing] = useState(false);
  return (
    <>
      <ChannelRow
        item={DEEPSEEK_CHANNEL}
        view={view}
        model={view ?? undefined}
        failed={failed}
        onReload={reload}
        onManage={() => setEditing(true)}
      />
      {editing && view && (
        <VendorEditor
          credentialsOnly
          client={client}
          initial={view}
          onClose={() => setEditing(false)}
          onChange={() => {}}
          onSave={(next) => {
            setView(next);
            setEditing(false);
          }}
        />
      )}
    </>
  );
}

function ChannelKeysPanel({ platformAdmin }: { platformAdmin: boolean }) {
  const [client] = useState(() => createAdminModelsClient());
  return (
    <section className={styles.table} aria-label="渠道与密钥">
      <div className={styles.columns} aria-hidden="true">
        <span>接入渠道</span>
        <span>支持的功能</span>
        <span>配置状态</span>
        <span>操作</span>
      </div>
      <ul>
        <FfKeyRow client={client} />
        <DeepSeekKeyRow client={client} />
        {platformAdmin && <BailianTtsRow surface="channel" />}
      </ul>
    </section>
  );
}

export function AiModelVendorSettings({ vendorId }: { vendorId: string }) {
  if (vendorId === "ff-api")
    return (
      <ChannelPage title="FF API 接入设置">
        <FfApiConnectionCard />
      </ChannelPage>
    );
  if (vendorId === DEEPSEEK_CHANNEL.id) return <VendorScreen />;
  return (
    <AdminFrame>
      <p className={styles.fail}>没有这家供应商。</p>
      <BackLink />
    </AdminFrame>
  );
}

function BackLink() {
  return (
    <a className={styles.back} href={AI_MODELS_CATALOG_HREF}>
      全部渠道
    </a>
  );
}

function VendorScreen() {
  const { gate, reload } = useOperatorGate();
  return (
    <AdminFrame>
      <BackLink />
      <header className={styles.intro}>
        <div className={styles.vendorTitle}>
          <span className={styles.mark} data-vendor={DEEPSEEK_CHANNEL.id}>
            {DEEPSEEK_CHANNEL.mark}
          </span>
          <div>
            <h1>{DEEPSEEK_CHANNEL.label}</h1>
            <p>供应商设置</p>
          </div>
        </div>
      </header>
      {gate === "ready" ? (
        <DeepSeekSettings />
      ) : (
        <AdminGateView gate={gate} onRetry={gate === "failed" ? reload : undefined} />
      )}
    </AdminFrame>
  );
}

function DeepSeekSettings() {
  const [client] = useState(() => createAdminModelsClient());
  const { view, setView, failed, reload } = useChannelView(client.deepseek);
  if (failed) return <AdminGateView gate="failed" onRetry={reload} />;
  if (!view) return <AdminGateView gate="loading" />;
  return <VendorSettings client={client} view={view} onSave={setView} />;
}

function apiError(error: unknown) {
  if (error instanceof AdminApiError) {
    if (error.status === 409) return "配置已更新，请刷新后再操作。";
    if (error.status === 401 || error.status === 403) return "请使用有配置权限的账号重新登录。";
  }
  return "操作未完成，请检查连接后再试。";
}

function VendorSettings({
  client,
  view,
  onSave,
}: {
  client: Client;
  view: AdminVendorView;
  onSave: (next: AdminVendorView) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [receipt, setReceipt] = useState<CheckReceipt | null>(null);
  const [pendingRevision, setPendingRevision] = useState<number | null>(null);
  const checking = view.revision === pendingRevision;
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const epoch = useRef(0);
  const pending = useRef(new Set<number>());
  const selected = view.models.some((item) => item.id === view.model);
  const canCheck = view.keyConfigured && selected;
  const status =
    receipt?.message ??
    (!view.keyConfigured
      ? "请先保存密钥"
      : view.model && !selected
        ? "请更换模型后再检测"
        : "密钥已保存 · 连接待测试");

  useEffect(() => {
    if (!editing && restoreFocus.current) {
      editButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [editing]);

  function invalidate() {
    epoch.current++;
    setReceipt(null);
  }
  async function check() {
    if (!canCheck || !view.model || pending.current.has(view.revision)) return;
    const generation = ++epoch.current;
    pending.current.add(view.revision);
    setPendingRevision(view.revision);
    setReceipt(null);
    try {
      const result = await client.checkDeepseek({
        expectedRevision: view.revision,
        channel: view.channel,
        model: view.model,
      });
      if (generation !== epoch.current) return;
      if (
        result.revision !== view.revision ||
        result.vendor !== view.vendor ||
        result.channel !== view.channel ||
        result.model !== view.model ||
        !result.message
      ) {
        setReceipt(UNKNOWN_CHECK);
        return;
      }
      setReceipt({ status: result.status, message: result.message });
    } catch (error) {
      if (generation === epoch.current) {
        setReceipt(
          error instanceof AdminApiError &&
            error.status > 0 &&
            error.status < 500 &&
            error.status !== 408
            ? { status: "failed", message: apiError(error) }
            : UNKNOWN_CHECK,
        );
      }
    } finally {
      pending.current.delete(view.revision);
      setPendingRevision((revision) => (revision === view.revision ? null : revision));
    }
  }
  function close() {
    restoreFocus.current = true;
    setEditing(false);
  }

  return (
    <>
      <section className={styles.current} aria-label="当前配置">
        <div className={styles.currentHead}>
          <h2>当前配置</h2>
          <div className={styles.buttons}>
            <button
              type="button"
              className={styles.secondary}
              disabled={!canCheck || checking}
              aria-describedby="vendor-check-status"
              onClick={() => void check()}
            >
              {checking ? "正在检测…" : "检测连接"}
            </button>
            <button
              ref={editButton}
              type="button"
              className={styles.primary}
              onClick={() => setEditing(true)}
            >
              编辑设置
            </button>
          </div>
        </div>
        <dl className={styles.facts}>
          <div>
            <dt>默认模型</dt>
            <dd>
              {!view.model && view.keyConfigured && view.models.length ? (
                "请先选择并保存模型"
              ) : (
                <SavedModel view={view} />
              )}
            </dd>
          </div>
          <div>
            <dt>API 凭证</dt>
            <dd>{view.keyConfigured ? SAVED_SECRET_MASK : "未绑定"}</dd>
          </div>
          <div>
            <dt>配置状态</dt>
            <dd id="vendor-check-status" role="status" data-outcome={receipt?.status}>
              {checking ? "正在读取模型列表…" : status}
            </dd>
          </div>
        </dl>
      </section>
      <section className={styles.channel} aria-label="接入渠道">
        <h2>接入渠道</h2>
        <span>{WRITING_MODEL_CHANNELS.deepseek.label}</span>
      </section>
      <section className={styles.models} aria-label="可选模型">
        <h2>可选模型</h2>
        {view.models.length ? (
          <ul>
            {view.models.map((item) => (
              <li key={item.id}>
                <span>{item.label}</span>
                <code>{item.id}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.hint}>当前渠道暂无可选模型</p>
        )}
      </section>
      {editing && (
        <VendorEditor
          client={client}
          initial={view}
          onChange={invalidate}
          onClose={close}
          onSave={(next) => {
            invalidate();
            close();
            onSave(next);
          }}
        />
      )}
    </>
  );
}

function VendorEditor({
  credentialsOnly = false,
  client,
  initial: view,
  onClose,
  onSave,
  onChange,
}: {
  client: Client;
  credentialsOnly?: boolean;
  initial: AdminVendorView;
  onClose: () => void;
  onSave: (view: AdminVendorView) => void;
  onChange: () => void;
}) {
  const [model, setModel] = useState(view.model ?? "");
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<{
    field: "key" | "model" | "form";
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef(false);
  const requestNumber = useRef(0);
  const modal = useRef<HTMLDivElement>(null);

  function fieldError(field: "key" | "model" | "form") {
    return (
      error?.field === field && (
        <p className={styles.fail} role="alert" id={`vendor-${field}-error`}>
          {error.text}
        </p>
      )
    );
  }
  function clearField(field: "key" | "model") {
    setError((previous) => (previous?.field === field ? null : previous));
  }

  const dirty = Boolean(key || (model && model !== view.model));
  function cancel() {
    if (!pendingSave.current && (!dirty || window.confirm("放弃未保存的修改？"))) onClose();
  }
  useModalKeyboard(true, modal, cancel);
  useEffect(() => {
    const previous = document.activeElement;
    (
      modal.current?.querySelector<HTMLElement>('[role="combobox"],input') ?? modal.current
    )?.focus();
    return () => {
      requestNumber.current++;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  async function save() {
    if (pendingSave.current) return;
    const secret = key.trim();
    const replace = replacing || secret.length > 0;
    if (replace && (secret.length < 8 || secret.length > 256 || /\s/u.test(secret))) {
      setError({ field: "key", text: "请输入 8 至 256 个不含空格的密钥字符。" });
      return;
    }
    if (!credentialsOnly && !model && (view.model || !replace)) {
      setError({ field: "model", text: "请选择模型" });
      return;
    }
    const request = requestNumber.current;
    pendingSave.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = await client.saveDeepseek({
        expectedRevision: view.revision,
        channel: view.channel,
        model: model || null,
        secretAction: replace ? "replace" : "keep",
        ...(replace ? { apiKey: secret } : {}),
      });
      if (request === requestNumber.current) onSave(next);
    } catch (caught) {
      if (request !== requestNumber.current) return;
      if (
        caught instanceof AdminApiError &&
        [
          "ADMIN_CONFIG_KEY_KIND",
          "ADMIN_CONFIG_KEY_FORMAT",
          "ADMIN_CONFIG_DEEPSEEK_KEY_FORMAT",
        ].includes(caught.code)
      ) {
        setError({ field: "key", text: "密钥格式不符，请填写此供应商签发的 API Key。" });
      } else {
        setError({ field: "form", text: apiError(caught) });
      }
    } finally {
      pendingSave.current = false;
      setSaving(false);
    }
  }

  const title = credentialsOnly ? DEEPSEEK_CHANNEL.label + " 渠道密钥" : "编辑设置";
  const form = (
    <div className={styles.modal} data-credentials-only={credentialsOnly}>
      <div
        ref={modal}
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className={styles.drawerHead}>
          <h2>{title}</h2>
          <button type="button" className={styles.quiet} onClick={cancel} disabled={saving}>
            取消
          </button>
        </div>
        {!credentialsOnly && (
          <>
            <small className={styles.detail}>{WRITING_MODEL_CHANNELS.deepseek.label}</small>
            <div className={styles.field}>
              <ModelSelect
                label="模型"
                value={model}
                options={view.models}
                disabled={saving || !view.models.length}
                onChange={(value) => {
                  setModel(value);
                  clearField("model");
                  onChange();
                }}
              />
              {fieldError("model")}
              {!view.models.length && <small className={styles.detail}>当前渠道暂无可选模型</small>}
            </div>
          </>
        )}
        <div className={styles.field}>
          <span>{credentialsOnly ? "API Key" : "API 凭证"}</span>
          {view.keyConfigured && !replacing ? (
            <div className={styles.keyRow}>
              <span aria-label="已保存密钥">{SAVED_SECRET_MASK}</span>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setReplacing(true);
                  clearField("key");
                  onChange();
                }}
              >
                更换
              </button>
            </div>
          ) : (
            <>
              <input
                aria-label="API Key"
                aria-invalid={error?.field === "key"}
                aria-describedby={error?.field === "key" ? "vendor-key-error" : undefined}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={key}
                disabled={saving}
                onChange={(event) => {
                  setKey(event.target.value);
                  clearField("key");
                  onChange();
                }}
              />
              {replacing && <small className={styles.detail}>保存后将替换现有密钥。</small>}
            </>
          )}
          {fieldError("key")}
        </div>
        {fieldError("form")}
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primary}
            disabled={
              saving ||
              (credentialsOnly && (!dirty || ((!view.keyConfigured || replacing) && !key.trim())))
            }
            onClick={() => void save()}
          >
            {saving
              ? "正在保存…"
              : credentialsOnly && (replacing || !view.keyConfigured)
                ? "保存密钥"
                : "保存设置"}
          </button>
        </div>
      </div>
    </div>
  );
  return credentialsOnly ? createPortal(form, document.body) : form;
}
