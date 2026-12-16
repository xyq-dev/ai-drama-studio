"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  FEATURE_LABELS,
  BAILIAN_PLAN_KEY_MESSAGE,
  isBailianPlanKey,
  isBailianWorkspaceId,
  WRITING_MODEL_CHANNELS,
  type AdminVendorCheckResult,
  type AdminVendorView,
} from "@ai-drama/contracts";
import { AdminFrame, AdminGateView, useOperatorGate } from "./admin-access";
import {
  AI_MODELS_CATALOG_HREF,
  AI_MODEL_VENDORS,
  FF_CHANNEL,
  MINIMAX_CHANNEL,
  type AiModelChannel,
  SAVED_SECRET_MASK,
  aiModelVendor,
  channelFeatures,
  type AiModelVendorDef,
  type AiModelVendorId,
} from "../lib/ai-model-vendors";
import { createAdminModelsClient, AdminApiError } from "../lib/admin-models-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BailianSettings } from "./bailian-settings";
import { AiModelsHeader } from "./ai-models-header";
import { FfApiConnectionCard, ffStatus, useChannelView } from "./ff-api-connection";
import { ChannelSecretEditor } from "./channel-key-ui";
import { ModelSelect } from "./model-select";
import styles from "./ai-model-vendors.module.css";

type Client = ReturnType<typeof createAdminModelsClient>;
type CheckReceipt = Pick<AdminVendorCheckResult, "status" | "message">;
const UNKNOWN_CHECK: CheckReceipt = { status: "unknown", message: "结果未知" };

function channelLabel(view: AdminVendorView) {
  const official = WRITING_MODEL_CHANNELS[view.vendor];
  return view.channel === official.id ? official.label : view.channel;
}

function emptyCatalogHint(view: AdminVendorView) {
  return view.vendor === "openai" || view.vendor === "anthropic"
    ? "请先为此渠道配置可用模型白名单。"
    : "当前渠道暂无可选模型";
}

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
  return (
    <ChannelPage>
      <ChannelKeysPanel />
    </ChannelPage>
  );
}

function ChannelPage({ title, children }: { title?: string; children: ReactNode }) {
  const { gate, reload } = useOperatorGate();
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
        children
      ) : (
        <AdminGateView gate={gate} onRetry={gate === "failed" ? reload : undefined} />
      )}
    </AdminFrame>
  );
}

function supportedFeatures(vendor: AiModelChannel["id"]) {
  if (vendor === "bailian") return "编剧、分镜生图、镜头视频、角色配音";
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
  current,
}: {
  item: AiModelChannel;
  view: { keyConfigured: boolean } | null;
  status?: string;
  tone?: string;
  failed: boolean;
  onReload: () => void;
  onManage?: () => void;
  model?: AdminVendorView;
  current?: boolean;
}) {
  const via =
    item.id === "ff-api" ? "统一接入" : item.id === "bailian" ? "北京 · 按量付费" : "官方直连";
  const badge = !view
    ? failed
      ? "读取失败"
      : "正在读取…"
    : item.id === "bailian" ? (view.keyConfigured ? "编剧密钥已保存" : "待配编剧密钥")
    : (status ?? (view.keyConfigured ? "密钥已保存" : "待添加密钥"));
  return (
    <li className={styles.row} data-channel={item.id}>
      <div className={styles.vendorCell}>
        <span aria-hidden="true" className={styles.mark} data-vendor={item.id}>
          {item.mark}
        </span>
        <div>
          {current || (!onManage && !failed) ? (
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

function MiniMaxKeyRow({ client, current }: { client: Client; current?: boolean }) {
  const { view, setView, failed, reload } = useChannelView(client.miniMaxKey);
  const [editing, setEditing] = useState(false);
  return (
    <>
      <ChannelRow
        item={MINIMAX_CHANNEL}
        current={current}
        view={view}
        failed={failed}
        onReload={reload}
        onManage={() => setEditing(true)}
      />
      {editing && view && (
        <ChannelSecretEditor
          name="MiniMax"
          configured={view.keyConfigured}
          onClose={() => setEditing(false)}
          onReload={reload}
          onSave={async (apiKey) => {
            setView(await client.saveMiniMaxKey(view.revision, apiKey));
          }}
        />
      )}
    </>
  );
}

function DirectKeyRows({ client }: { client: Client }) {
  const { view: views, setView, failed, reload } = useChannelView(client.vendors);
  const [editing, setEditing] = useState<AdminVendorView | null>(null);
  return (
    <>
      {AI_MODEL_VENDORS.map((item) => {
        const view = views?.find(({ vendor }) => vendor === item.id) ?? null;
        // Never hide saved credentials, a legacy model or a failed read.
        if (view && !view.keyConfigured && !view.model && !channelFeatures(item.id).length) return null;
        return (
          <ChannelRow
            key={item.id}
            item={item}
            view={view}
            model={view ?? undefined}
            failed={failed || (views !== null && !view)}
            onReload={reload}
            onManage={() => setEditing(view)}
          />
        );
      })}
      {editing && (
        <VendorEditor
          credentialsOnly
          client={client}
          initial={editing}
          onClose={() => setEditing(null)}
          onChange={() => {}}
          onSave={(next) => {
            setView(
              (previous) =>
                previous?.map((item) => (item.vendor === next.vendor ? next : item)) ?? null,
            );
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

export function ChannelKeysPanel({ miniMaxOnly = false }: { miniMaxOnly?: boolean }) {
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
        {!miniMaxOnly && (
          <>
            <FfKeyRow client={client} />
            <DirectKeyRows client={client} />
          </>
        )}
        <MiniMaxKeyRow client={client} current={miniMaxOnly} />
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
  if (vendorId === "minimax")
    return (
      <ChannelPage title="MiniMax 渠道密钥">
        <ChannelKeysPanel miniMaxOnly />
      </ChannelPage>
    );
  const vendor = aiModelVendor(vendorId);
  if (vendor) return <VendorScreen key={vendor.id} vendor={vendor} />;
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

function VendorScreen({ vendor }: { vendor: AiModelVendorDef }) {
  const [client] = useState(() => createAdminModelsClient());
  const access = useOperatorGate();
  const { gate, reload } = access;
  const bailian = vendor.id === "bailian";
  const [view, setView] = useState<AdminVendorView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (gate !== "ready") return;
    let current = true;
    setFailed(false);
    client
      .vendor(vendor.id)
      .then((received) => {
        if (current) setView(received);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [client, gate, vendor]);

  const state = gate !== "ready" ? gate : failed ? "failed" : !view ? "loading" : "ready";
  return (
    <AdminFrame>
      {bailian ? <AiModelsHeader current="bailian" /> : <BackLink />}
      <header className={styles.intro}>
        <div className={styles.vendorTitle}>
          <span className={styles.mark} data-vendor={vendor.id}>
            {vendor.mark}
          </span>
          <div>
            {bailian ? <>
              <h2>{vendor.label}</h2>
              <p>北京地域 · 按量付费 · <a href="https://docs.bailian.console.aliyun.com/zh/model-studio/what-is-model-studio" target="_blank" rel="noreferrer">官方文档 ↗</a></p>
            </> : <><h1>{vendor.label}</h1><p>供应商设置</p></>}
          </div>
        </div>
      </header>
      {state !== "ready" ? (
        <AdminGateView gate={state} onRetry={state === "failed" ? reload : undefined} />
      ) : (
        view && (
          <VendorSettings
            access={access}
            client={client}
            view={view}
            onSave={(next) => {
              if (next.vendor === vendor.id) setView(next);
              else window.location.assign(aiModelVendor(next.vendor)!.href);
            }}
          />
        )
      )}
    </AdminFrame>
  );
}

function apiError(error: unknown) {
  if (error instanceof AdminApiError) {
    if (error.code === "ADMIN_CONFIG_BAILIAN_PLAN_KEY") return BAILIAN_PLAN_KEY_MESSAGE;
    if (error.code === "ADMIN_CONFIG_BAILIAN_WORKSPACE_FORMAT")
      return "请核对北京地域的业务空间 ID。";
    if (error.status === 409) return "配置已更新，请刷新后再操作。";
    if (error.status === 401 || error.status === 403) return "请使用有配置权限的账号重新登录。";
  }
  return "操作未完成，请检查连接后再试。";
}

function VendorSettings({
  access,
  client,
  view,
  onSave,
}: {
  access: ReturnType<typeof useOperatorGate>;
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
  const needsWorkspace = view.vendor === "bailian" && !isBailianWorkspaceId(view.workspaceId ?? "");
  const canCheck = view.keyConfigured && selected && !needsWorkspace;
  const status =
    receipt?.message ??
    (!view.keyConfigured
      ? "请先保存密钥"
      : view.model && !selected
        ? "请更换模型后再检测"
        : needsWorkspace && selected
          ? "请先在编辑设置中保存业务空间 ID"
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
      const result = await client.checkVendor(view.vendor, {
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
          <h2>{view.vendor === "bailian" ? "编剧接入" : "当前配置"}</h2>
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
      {view.vendor === "bailian" ? (
        <BailianSettings key={view.revision} access={access} writing={view} editWriting={() => setEditing(true)} />
      ) : <>
      <section className={styles.channel} aria-label="接入渠道">
        <h2>接入渠道</h2>
        <span>{channelLabel(view)}</span>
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
          <p className={styles.hint}>{emptyCatalogHint(view)}</p>
        )}
      </section>
      </>}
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
  initial,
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
  const [vendor, setVendor] = useState(initial.vendor);
  const [view, setView] = useState<AdminVendorView | null>(initial);
  const [model, setModel] = useState(initial.model ?? "");
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [workspace, setWorkspace] = useState(initial.workspaceId ?? "");
  const bailian = vendor === "bailian";
  const planKey = bailian && isBailianPlanKey(key);
  const [error, setError] = useState<{
    field: "key" | "workspace" | "model" | "form";
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef(false);
  const requestNumber = useRef(0);
  const modal = useRef<HTMLDivElement>(null);

  function fieldError(field: "key" | "workspace" | "model" | "form") {
    return (
      error?.field === field && (
        <p className={styles.fail} role="alert" id={`vendor-${field}-error`}>
          {error.text}
        </p>
      )
    );
  }
  function clearField(field: "key" | "workspace" | "model") {
    setError((previous) => (previous?.field === field ? null : previous));
  }

  const dirty = Boolean(
    key || (model && model !== view?.model) || workspace !== (view?.workspaceId ?? ""),
  );
  function cancel() {
    if (!pendingSave.current && (!dirty || window.confirm("放弃未保存的修改？"))) onClose();
  }
  useModalKeyboard(true, modal, cancel);
  useEffect(() => {
    const previous = document.activeElement;
    (modal.current?.querySelector<HTMLElement>("select,input") ?? modal.current)?.focus();
    return () => {
      requestNumber.current++;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  async function switchVendor(id: AiModelVendorId) {
    const request = ++requestNumber.current;
    setVendor(id);
    setView(null);
    setModel("");
    setKey("");
    setWorkspace("");
    setError(null);
    setReplacing(false);
    onChange();
    try {
      const next = await client.vendor(id);
      if (request !== requestNumber.current) return;
      setView(next);
      setWorkspace(next.workspaceId ?? "");
    } catch (caught) {
      if (request === requestNumber.current) setError({ field: "form", text: apiError(caught) });
    }
  }

  async function save() {
    if (!view || pendingSave.current || planKey) return;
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
    const spaceId = workspace.trim();
    if (bailian && spaceId && (!isBailianWorkspaceId(spaceId) || spaceId.startsWith("sk-") || (key.trim() && spaceId.includes(key.trim())))) {
      setError({ field: "workspace", text: "请填写北京地域的业务空间 ID，无需填写网址。" });
      return;
    }
    const updateWorkspace =
      (bailian && (replace || spaceId !== (view.workspaceId ?? ""))) ||
      (vendor === "anthropic" && replace);
    const request = requestNumber.current;
    pendingSave.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = await client.saveVendor(view.vendor, {
        expectedRevision: view.revision,
        channel: view.channel,
        model: model || null,
        secretAction: replace ? "replace" : "keep",
        ...(replace ? { apiKey: secret } : {}),
        ...(updateWorkspace
          ? spaceId
            ? { workspaceAction: "replace", workspaceId: spaceId }
            : { workspaceAction: "clear" }
          : {}),
      });
      if (request === requestNumber.current) onSave(next);
    } catch (caught) {
      if (request !== requestNumber.current) return;
      if (caught instanceof AdminApiError && caught.code === "ADMIN_CONFIG_BAILIAN_PLAN_KEY") {
        setError({ field: "key", text: BAILIAN_PLAN_KEY_MESSAGE });
      } else if (
        caught instanceof AdminApiError &&
        caught.code === "ADMIN_CONFIG_BAILIAN_WORKSPACE_FORMAT"
      ) {
        setError({ field: "workspace", text: apiError(caught) });
      } else if (
        caught instanceof AdminApiError &&
        [
          "ADMIN_CONFIG_KEY_KIND",
          "ADMIN_CONFIG_KEY_FORMAT",
          "ADMIN_CONFIG_DEEPSEEK_KEY_FORMAT",
        ].includes(caught.code)
      ) {
        setError({ field: "key", text: "密钥格式不符，请填写此供应商签发的 API Key。" });
      } else if (
        caught instanceof AdminApiError &&
        caught.code === "ADMIN_CONFIG_WORKSPACE_FORMAT"
      ) {
        setError({ field: "workspace", text: "请核对 Workspace ID 的格式。" });
      } else {
        setError({ field: "form", text: apiError(caught) });
      }
    } finally {
      pendingSave.current = false;
      setSaving(false);
    }
  }

  const title = credentialsOnly ? aiModelVendor(vendor)?.label + " 渠道密钥" : "编辑设置";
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
            <label className={styles.field}>
              <span>供应商</span>
              <select
                value={vendor}
                disabled={saving}
                onChange={(event) => void switchVendor(event.target.value as AiModelVendorId)}
              >
                {AI_MODEL_VENDORS.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {view && <small className={styles.detail}>{channelLabel(view)}</small>}
            <div className={styles.field}>
              <ModelSelect
                key={vendor}
                label="模型"
                value={model}
                options={view?.models ?? []}
                disabled={saving || !view?.models.length}
                onChange={(value) => {
                  setModel(value);
                  clearField("model");
                  onChange();
                }}
              />
              {fieldError("model")}
              {view && !view.models.length && (
                <small className={styles.detail}>{emptyCatalogHint(view)}</small>
              )}
            </div>
          </>
        )}
        {view && (
          <>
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
                      setWorkspace("");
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
                    aria-invalid={planKey || error?.field === "key"}
                    aria-describedby={
                      planKey || error?.field === "key" ? "vendor-key-error" : undefined
                    }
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
              {planKey ? (
                <p id="vendor-key-error" role="alert" className={styles.fail}>
                  {BAILIAN_PLAN_KEY_MESSAGE}
                </p>
              ) : (
                fieldError("key")
              )}
            </div>
            {(bailian || (vendor === "anthropic" && (replacing || !view.keyConfigured))) && (
              <div className={styles.field}>
                <label htmlFor="vendor-workspace">
                  {bailian ? "业务空间 ID" : "Workspace ID（可选）"}
                </label>
                <input
                  id="vendor-workspace"
                  value={workspace}
                  disabled={saving}
                  spellCheck={false}
                  aria-invalid={error?.field === "workspace"}
                  aria-describedby={
                    error?.field === "workspace"
                      ? "vendor-workspace-error"
                      : bailian && !workspace
                        ? "vendor-workspace-hint"
                        : undefined
                  }
                  onChange={(event) => {
                    setWorkspace(event.target.value);
                    clearField("workspace");
                    onChange();
                  }}
                />
                {bailian && !workspace && error?.field !== "workspace" && (
                  <small id="vendor-workspace-hint" className={styles.detail}>
                    检测连接时需要，请从百炼控制台北京地域复制。
                  </small>
                )}
                {fieldError("workspace")}
              </div>
            )}
          </>
        )}
        {fieldError("form")}
        <div className={styles.actions}>
          {!view && error ? (
            <button
              type="button"
              className={styles.secondary}
              onClick={() => void switchVendor(vendor)}
            >
              重新读取
            </button>
          ) : (
            <button
              type="button"
              className={styles.primary}
              disabled={
                saving ||
                !view ||
                planKey ||
                (credentialsOnly && (!dirty || ((!view.keyConfigured || replacing) && !key.trim())))
              }
              onClick={() => void save()}
            >
              {saving
                ? "正在保存…"
                : credentialsOnly && (replacing || !view?.keyConfigured)
                  ? "保存密钥"
                  : "保存设置"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return credentialsOnly ? createPortal(form, document.body) : form;
}
