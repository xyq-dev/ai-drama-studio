"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ffApiKeySchema, minimaxChannelSaveSchema } from "@ai-drama/contracts";
import { SAVED_SECRET_MASK } from "../lib/ai-model-vendors";
import { AdminApiError } from "../lib/admin-models-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import ui from "./ff-api-connection.module.css";

// Keep raw upstream messages (including credentials) out of the view.
export function channelError(error: unknown) {
  if (error instanceof AdminApiError) {
    if (error.status === 401 || error.status === 403) return "请使用有配置权限的账号重新登录。";
    if (error.status === 409) return "配置已更新，请重新读取后再操作。";
    if (error.status === 400) return "请核对密钥格式后再保存。";
  }
  return "保存结果未知，请重新读取配置。";
}

export function ChannelDrawer({
  title,
  caption,
  busy = false,
  onClose,
  footer,
  children,
}: {
  title: string;
  caption?: string;
  busy?: boolean;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const modal = useRef<HTMLDivElement>(null);
  useModalKeyboard(true, modal, () => {
    if (!busy) onClose();
  });
  useEffect(() => {
    const previous = document.activeElement;
    const element = modal.current;
    (element?.querySelector<HTMLElement>("input:not([readonly])") ?? element)?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return createPortal(
    <div className={ui.overlay}>
      <div
        ref={modal}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        className={ui.drawer}
      >
        <header>
          <div>
            {caption && <small>{caption}</small>}
            <h2 id={id}>{title}</h2>
          </div>
          <button
            className={ui.close}
            aria-label="关闭"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className={ui.drawerBody}>{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

export function ChannelSecretEditor({
  name,
  configured,
  baseUrl,
  onSave,
  onClose,
  onReload,
}: {
  name: string;
  configured: boolean;
  baseUrl?: string;
  onSave: (key: string) => Promise<void>;
  onClose: () => void;
  onReload: () => void;
}) {
  const id = useId();
  const [replacing, setReplacing] = useState(!configured);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; reread?: boolean } | null>(null);
  const locked = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (replacing) input.current?.focus();
  }, [replacing]);
  const mayClose = () => !locked.current && (!key || window.confirm("放弃未保存的修改？"));
  const cancel = () => {
    if (mayClose()) onClose();
  };
  async function save() {
    const secret = key.trim();
    if (locked.current || !replacing || error?.reread) return;
    const schema = baseUrl ? ffApiKeySchema : minimaxChannelSaveSchema.shape.apiKey;
    if (!schema.safeParse(secret).success) {
      setError({ message: "请填写 " + name + " 签发的完整密钥。" });
      return;
    }
    locked.current = true;
    setSaving(true);
    setError(null);
    try {
      await onSave(secret);
      setKey("");
      onClose();
    } catch (caught) {
      setError({
        message: channelError(caught),
        reread: !(caught instanceof AdminApiError && [400, 401, 403].includes(caught.status)),
      });
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }
  return (
    <ChannelDrawer
      title={baseUrl ? name + " 接入设置" : name + " 渠道密钥"}
      caption={baseUrl ? "统一接入" : "官方直连 · 角色配音"}
      busy={saving}
      onClose={cancel}
      footer={
        <>
          <button type="button" disabled={saving} onClick={cancel}>
            取消
          </button>
          {error?.reread ? (
            <button
              type="button"
              className={ui.primary}
              onClick={() => {
                if (mayClose()) {
                  onClose();
                  onReload();
                }
              }}
            >
              重新读取
            </button>
          ) : (
            <button
              className={ui.primary}
              type="button"
              disabled={!key.trim() || saving}
              onClick={() => void save()}
            >
              {saving ? "正在保存…" : "保存密钥"}
            </button>
          )}
        </>
      }
    >
      {baseUrl && (
        <label className={ui.field}>
          服务地址
          <input readOnly value={baseUrl} />
        </label>
      )}
      <div className={ui.field}>
        <label htmlFor={replacing ? id : undefined}>API Key</label>
        {replacing ? (
          <input
            ref={input}
            id={id}
            type="password"
            value={key}
            autoComplete="new-password"
            spellCheck={false}
            placeholder={"输入 " + name + " 密钥"}
            disabled={saving || error?.reread}
            aria-invalid={!!error}
            aria-describedby={error ? id + "-error" : undefined}
            onChange={(e) => {
              setKey(e.target.value);
              setError(null);
            }}
          />
        ) : (
          <div className={ui.mask}>
            <span aria-label="已保存密钥">{SAVED_SECRET_MASK}</span>
            <button type="button" onClick={() => setReplacing(true)}>
              更换
            </button>
          </div>
        )}
        {configured && replacing && (
          <small>{baseUrl ? "更换后需要重新同步模型。" : "保存后将替换现有密钥。"}</small>
        )}
        {error && (
          <p id={id + "-error"} role="alert" className={ui.error}>
            {error.message}
          </p>
        )}
      </div>
    </ChannelDrawer>
  );
}
