"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FfApiConnectionView } from "@ai-drama/contracts";
import { SAVED_SECRET_MASK } from "../lib/ai-model-vendors";
import { AdminApiError, createAdminModelsClient } from "../lib/admin-models-client";
import { ChannelDrawer, ChannelSecretEditor } from "./channel-key-ui";
import ui from "./ff-api-connection.module.css";

export function ffStatus(view: FfApiConnectionView) {
  if (!view.keyConfigured) return "待添加密钥";
  switch (view.status) {
    case "listed":
      return "已读取模型列表";
    case "unknown":
      return "结果未知";
    case "failed":
      return "同步失败";
    case "not_synced":
      return "密钥已保存 · 待同步";
  }
}

// Read local settings only. Lists are refreshed from the gateway exclusively by syncFfApi.
export function useChannelView<T>(read: () => Promise<T>) {
  const [view, setView] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const epoch = useRef(0);
  const reload = useCallback(() => {
    const id = ++epoch.current;
    setFailed(false);
    setView(null);
    void read().then(
      (data) => {
        if (id === epoch.current) setView(data);
      },
      () => {
        if (id === epoch.current) setFailed(true);
      },
    );
  }, [read]);
  useEffect(() => {
    reload();
    return () => {
      epoch.current++;
    };
  }, [reload]);
  return { view, setView, failed, reload, epoch };
}

export function FfApiConnectionCard({
  onChanged,
  onChooseModel,
}: {
  onChanged?: () => void;
  onChooseModel?: (id: string) => void;
}) {
  const [client] = useState(() => createAdminModelsClient());
  const { view, setView, failed, reload, epoch } = useChannelView(client.ffApi);
  const [drawer, setDrawer] = useState<"settings" | "catalog" | null>(null);
  const [syncing, setSyncing] = useState(false);
  const pending = useRef<number | null>(null);
  const [syncProblem, setSyncProblem] = useState<"unknown" | "failed" | "conflict" | null>(null);

  async function save(apiKey: string) {
    if (!view) return;
    const id = epoch.current;
    const next = await client.saveFfApi({
      expectedRevision: view.revision,
      secretAction: "replace",
      apiKey,
    });
    if (epoch.current !== id) return;
    epoch.current++;
    pending.current = null;
    setSyncing(false);
    setView(next);
    setSyncProblem(null);
    onChanged?.();
  }

  async function sync() {
    if (!view?.keyConfigured || pending.current !== null) return;
    const id = epoch.current;
    pending.current = id;
    setSyncing(true);
    setSyncProblem(null);
    try {
      const next = await client.syncFfApi(view.revision);
      if (epoch.current !== id) return;
      if (next.revision < view.revision || !next.keyConfigured)
        throw new AdminApiError(409, "ADMIN_CONFIG_CONFLICT");
      setView(next);
      onChanged?.();
    } catch (error) {
      if (epoch.current !== id) return;
      const code = error instanceof AdminApiError ? error.status : 0;
      setSyncProblem(
        code === 409
          ? "conflict"
          : code >= 400 && code < 500 && code !== 408
            ? "failed"
            : "unknown",
      );
    } finally {
      if (id === pending.current) {
        pending.current = null;
        setSyncing(false);
      }
    }
  }
  function reread() {
    setSyncProblem(null);
    reload();
    onChanged?.();
  }

  const text = !view
    ? failed
      ? "读取失败"
      : "正在读取…"
    : syncing
      ? "正在同步…"
      : syncProblem === "conflict"
        ? "配置已更新"
        : syncProblem === "failed"
          ? "同步失败"
          : syncProblem === "unknown"
            ? "结果未知"
            : ffStatus(view);
  const tone = failed ? "failed" : !view || syncing ? undefined : (syncProblem ?? view.status);
  const selectable = !syncing && !syncProblem && view?.status === "listed";
  const close = () => setDrawer(null);
  const requiresRead = failed || syncProblem !== null;
  function choose(id: string) {
    close();
    if (onChooseModel) onChooseModel(id);
    else
      window.location.assign(
        "/admin/features?feature=writing&vendor=ff-api&model=" + encodeURIComponent(id),
      );
  }
  return (
    <>
      <section aria-label="FF API 接入" className={ui.gateway}>
        <div className={ui.gatewayHeading}>
          <span className={ui.ffIcon} aria-hidden="true">
            FF
          </span>
          <div>
            <div className={ui.ffTitle}>
              <h2>FF API</h2>
              <mark>统一接入</mark>
            </div>
            <p className={ui.caption}>文本模型 · 可用于编剧</p>
          </div>
          <span className={ui.ticket} role="status" data-outcome={tone}>
            {text}
          </span>
        </div>
        <div className={ui.metrics}>
          {view && (
            <>
              <div className={ui.metric}>
                <span>服务地址</span>
                <code>{view.baseUrl}</code>
              </div>
              <div className={ui.metric}>
                <span>通用密钥</span>
                <b>{view.keyConfigured ? SAVED_SECRET_MASK : "未保存"}</b>
              </div>
              <div className={ui.metric}>
                <span>模型目录</span>
                <button
                  aria-label="查看模型目录"
                  type="button"
                  disabled={!selectable}
                  onClick={() => setDrawer("catalog")}
                >
                  {selectable ? view.models.length + " 个模型 ›" : "待同步"}
                </button>
              </div>
            </>
          )}
          <div className={ui.actions}>
            {view && (
              <button type="button" onClick={() => setDrawer("settings")}>
                接入设置
              </button>
            )}
            {requiresRead ? (
              <button type="button" className={ui.sync} onClick={reread}>
                重新读取
              </button>
            ) : (
              view && (
                <button
                  type="button"
                  className={ui.sync}
                  disabled={!view.keyConfigured || syncing}
                  onClick={() => void sync()}
                >
                  <img width="15" height="15" src="/design/tailadmin-v2/icon-refresh.svg" alt="" />{" "}
                  同步模型
                </button>
              )
            )}
          </div>
        </div>
        {!syncing && !syncProblem && view?.status === "failed" && (
          <p className={ui.caption}>请核对 FF API 配置、密钥和模型访问权限。</p>
        )}
      </section>
      {drawer === "settings" && view && (
        <ChannelSecretEditor
          name="FF API"
          configured={view.keyConfigured}
          baseUrl={view.baseUrl}
          onSave={save}
          onClose={close}
          onReload={reread}
        />
      )}
      {drawer === "catalog" && view && selectable && (
        <FfModelCatalog models={view.models} onClose={close} onChoose={choose} />
      )}
    </>
  );
}

function FfModelCatalog({
  models,
  onClose,
  onChoose,
}: {
  models: FfApiConnectionView["models"];
  onClose: () => void;
  onChoose: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filter = query.trim().toLowerCase();
  const visible = models.filter(
    ({ id, label }) => id.toLowerCase().includes(filter) || label.toLowerCase().includes(filter),
  );
  return (
    <ChannelDrawer caption="FF API" title="模型目录" onClose={onClose}>
      {models.length ? (
        <>
          <label className={ui.field}>
            搜索模型名称或 ID
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          {visible.length ? (
            <ul className={ui.models}>
              {visible.map(({ id, label }) => (
                <li key={id}>
                  <div>
                    <strong>{label}</strong>
                    {label !== id && <code>{id}</code>}
                  </div>
                  <button type="button" onClick={() => onChoose(id)}>
                    用于编剧
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">没有匹配的模型。</p>
          )}
        </>
      ) : (
        <p>当前密钥没有可选的编剧模型，请核对 FF API 的模型权限。</p>
      )}
    </ChannelDrawer>
  );
}
