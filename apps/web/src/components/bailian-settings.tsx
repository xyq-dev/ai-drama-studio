"use client";

import { useRef, useState } from "react";
import {
  BAILIAN_MEDIA_MODELS,
  BAILIAN_PLAN_KEY_MESSAGE,
  adminBailianSpeechUpdateSchema,
  adminMediaKeyUpdateSchema,
  bailianMediaPermissionSchema,
  isBailianPlanKey,
  type AdminMediaKeysView,
  type AdminVendorView,
  type FeatureKey,
  type BailianMediaPermission,
} from "@ai-drama/contracts";
import { AdminApiError, createAdminMediaKeysClient } from "../lib/admin-media-keys-client";
import type { useOperatorGate } from "./admin-access";
import { FeatureControls, FeatureGlyph, type BailianBindings } from "./feature-config";
import { ChannelDrawer, channelError } from "./channel-key-ui";
import { useChannelView } from "./ff-api-connection";
import ui from "./ff-api-connection.module.css";
import css from "./bailian-settings.module.css";

type Media = BailianMediaPermission["kind"];
type Kind = FeatureKey | "video";
type Drawer = { kind: Media; action: "query" | "edit" };
type Client = ReturnType<typeof createAdminMediaKeysClient>;
const names = { writing: "剧本编写", storyboard: "分镜生图", video: "镜头视频", voice: "角色配音" };
const kinds: Kind[] = ["writing", "storyboard", "video", "voice"];
const messages = {
  listed: "当前空间已有推理权限",
  unavailable: "当前空间未列出该模型",
  unknown: "查询结果未知",
  failed: "查询失败，请核对密钥及业务空间",
};

function bindingLabel(view: BailianBindings["view"], key: FeatureKey) {
  const row = view?.features.find((item) => item.feature === key);
  const slot = row?.slots.find((item) => item.vendor === "bailian");
  if (slot?.vendorKeyChanged) return "密钥有变更，请重新绑定";
  if (row?.live?.vendor === "bailian" && row.live.source === "enabled") {
    return "已绑定 · " + row.live.model;
  }
  if (slot?.draftStatus === "passed") return "已检测 · 待启用";
  if (slot?.model) return "已存草稿 · " + slot.model;
  return row?.live ? "当前使用 " + row.live.vendorLabel : "待绑定";
}

export function BailianSettings({
  access,
  writing,
  editWriting,
}: {
  access: ReturnType<typeof useOperatorGate>;
  writing: AdminVendorView;
  editWriting: () => void;
}) {
  const [client] = useState(() => createAdminMediaKeysClient());
  const { view, failed, reload, setView } = useChannelView(client.view);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const details = view?.bailian;
  const media = view?.slots?.find((item) => item.slot === "DASHSCOPE_MEDIA_API_KEY");
  const ready = Boolean(details && media && !view?.pendingRestart);
  const edit = (kind: Kind) =>
    kind === "writing" ? editWriting() : setDrawer({ kind, action: "edit" });

  function panel(bindings: BailianBindings) {
    const price = {
      storyboard: details?.imagePriceConfigured,
      video: details?.videoPriceConfigured,
      voice: details?.speechPriceConfigured,
    };
    return (
      <section aria-label="百炼功能配置" className={css.panel}>
        <div className={css.head}>
          <h2>功能配置</h2>
          <span>查权限只读取模型目录。验证草稿可能产生费用，需单独确认。</span>
        </div>
        {(failed || (view && !ready)) && (
          <p className={css.warning}>
            {view?.pendingRestart ? "媒体密钥等待服务加载。" : "媒体配置暂时无法读取。"}
            <button type="button" onClick={reload}>
              重新读取媒体
            </button>
          </p>
        )}
        {bindings.failed && (
          <p className={css.warning}>
            功能绑定读取失败。
            <button type="button" onClick={() => void bindings.refresh()}>
              重新读取绑定
            </button>
          </p>
        )}
        {kinds.map((kind) => {
          const writingRow = kind === "writing";
          const voice = kind === "voice";
          const configured = writingRow
            ? writing.keyConfigured
            : voice
              ? details?.speechKeyConfigured
              : media?.keyConfigured;
          const binding =
            kind === "video"
              ? "与生图共用密钥 · 按秒计价"
              : bindings.failed
                ? "绑定状态未知"
                : bindings.view
                  ? bindingLabel(bindings.view, kind)
                  : "正在读取绑定…";
          return (
            <article className={css.row} key={kind} aria-label={names[kind]}>
              <div className={css.name}>
                <FeatureGlyph feature={kind} />
                <div>
                  <h3>{names[kind]}</h3>
                  <code>
                    {writingRow ? (writing.model ?? "待选模型") : BAILIAN_MEDIA_MODELS[kind]}
                  </code>
                </div>
              </div>
              <div className={css.state}>
                <strong data-saved={Boolean(configured)}>
                  {!writingRow && !ready
                    ? failed || view
                      ? "状态未知"
                      : "读取中…"
                    : configured
                      ? "已配密钥"
                      : "待配密钥"}
                </strong>
                {!writingRow && ready && <span>{price[kind] ? "已定价" : "待定价"}</span>}
                <small>{binding}</small>
                {voice && ready && !details?.speechSelected && <small>服务端未选择百炼配音</small>}
              </div>
              <div className={css.actions}>
                {!writingRow && (
                  <>
                    <button type="button" disabled={!ready} onClick={() => edit(kind)}>
                      {voice ? "配音密钥" : "媒体密钥"}
                    </button>
                    <button
                      type="button"
                      disabled={!ready || !configured}
                      onClick={() => setDrawer({ kind, action: "query" })}
                    >
                      查权限
                    </button>
                  </>
                )}
                {kind !== "video" && (
                  <button
                    type="button"
                    className={css.bind}
                    disabled={
                      bindings.failed ||
                      !bindings.view?.features
                        .find((item) => item.feature === kind)
                        ?.slots.some((s) => s.vendor === "bailian" && s.connected) ||
                      (!writingRow && !ready)
                    }
                    onClick={() => bindings.configure(kind)}
                  >
                    配置{writingRow ? "编剧" : voice ? "配音" : "生图"}
                  </button>
                )}
              </div>
            </article>
          );
        })}
        <div className={css.foot}>
          {ready && !details?.runtimeReady && <strong>媒体运行环境未就绪。</strong>}
          生图和视频共用媒体密钥，配音单独配置。视频使用固定模型，正式生成还需服务端开关和计价配置。
        </div>
        {drawer && view && ready && (
          <MediaDrawer
            client={client}
            view={view}
            drawer={drawer}
            close={() => setDrawer(null)}
            refresh={() => {
              setDrawer(null);
              reload();
              void bindings.refresh();
            }}
            saved={(next) => {
              setView(next);
              setDrawer(null);
              void bindings.refresh();
            }}
          />
        )}
      </section>
    );
  }
  return (
    <FeatureControls
      access={access}
      embedded={{ defaultModel: writing.model, editKey: edit, render: panel }}
    />
  );
}

function MediaDrawer({
  client,
  view,
  drawer,
  close,
  saved,
  refresh,
}: {
  client: Client;
  view: AdminMediaKeysView;
  drawer: Drawer;
  close: () => void;
  saved: (next: AdminMediaKeysView) => void;
  refresh: () => void;
}) {
  const { kind, action } = drawer;
  const voice = kind === "voice";
  const query = action === "query";
  const configured = voice
    ? view.bailian?.speechKeyConfigured
    : view.slots.find((s) => s.slot === "DASHSCOPE_MEDIA_API_KEY")?.keyConfigured;
  const space = (voice ? view.bailian?.speechWorkspaceId : view.bailian?.imageWorkspaceId) ?? "";
  const [workspace, setWorkspace] = useState(space);
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(!configured);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [mustRefresh, setMustRefresh] = useState(false);
  const lock = useRef(false);
  const plan = isBailianPlanKey(key);
  const cancel = () => {
    if (
      !lock.current &&
      (query || (!key && workspace === space) || window.confirm("放弃未保存的修改？"))
    )
      close();
  };
  async function submit() {
    if (lock.current || mustRefresh || (!query && (!replacing || plan))) return;
    const expectedRevision = view.savedRevision;
    const workspaceId = workspace.trim();
    const apiKey = key.trim();
    setError("");
    setResult("");
    lock.current = true;
    setBusy(true);
    try {
      if (query) {
        const req = bailianMediaPermissionSchema.safeParse({ kind, workspaceId, expectedRevision });
        if (!req.success) return setError("请填写北京地域的业务空间 ID。");
        const receipt = await client.permissions(req.data);
        setResult(
          receipt.model === BAILIAN_MEDIA_MODELS[kind] && receipt.revision === expectedRevision
            ? (messages[receipt.status] ?? messages.unknown)
            : messages.unknown,
        );
        return;
      }
      let next: AdminMediaKeysView;
      if (voice) {
        const req = adminBailianSpeechUpdateSchema.safeParse({
          apiKey,
          workspaceId,
          expectedRevision,
        });
        if (!req.success) return setError("请核对配音密钥和北京地域的业务空间 ID。");
        next = await client.saveSpeech(req.data);
      } else {
        const req = adminMediaKeyUpdateSchema.safeParse({
          apiKey,
          expectedRevision,
          slot: "DASHSCOPE_MEDIA_API_KEY",
          secretAction: "replace",
        });
        if (!req.success) return setError("请填写完整的百炼媒体密钥。");
        next = await client.update(req.data);
      }
      if (!next.bailian || next.savedRevision !== expectedRevision + 1)
        throw new AdminApiError(0, "INVALID_RESPONSE");
      setKey("");
      saved(next);
    } catch (err) {
      const stale = err instanceof AdminApiError && err.status === 409;
      setError(query && !stale ? messages.failed : channelError(err));
      setMustRefresh(
        stale ||
          (!query && (!(err instanceof AdminApiError) || err.status === 0 || err.status >= 500)),
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <ChannelDrawer
      title={query ? names[kind] + "权限" : voice ? "百炼配音密钥" : "生图与视频密钥"}
      caption="阿里云百炼 · 北京"
      busy={busy}
      onClose={cancel}
      footer={
        <>
          <button type="button" disabled={busy} onClick={cancel}>
            {query ? "关闭窗口" : "取消"}
          </button>
          {mustRefresh ? (
            <button type="button" onClick={refresh}>
              重新读取
            </button>
          ) : (
            <button
              type="button"
              className={ui.primary}
              disabled={busy || (!query && (!replacing || plan))}
              onClick={() => void submit()}
            >
              {busy ? "处理中…" : query ? "查询权限" : "保存密钥"}
            </button>
          )}
        </>
      }
    >
      {query ? (
        <p>查询 {BAILIAN_MEDIA_MODELS[kind]} 的推理权限，不发送生成请求。</p>
      ) : (
        <>
          <p>
            {voice
              ? "仅用于百炼逐句配音，保存后不会切换当前配音服务。"
              : "生图和视频将同时使用这把密钥。更换前请先等在途任务结束。"}
          </p>
          <div className={ui.field}>
            {replacing ? (
              <>
                <label htmlFor="bailian-secret">API Key</label>
                <input
                  type="password"
                  id="bailian-secret"
                  autoComplete="new-password"
                  disabled={busy}
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    setError("");
                  }}
                />
                <small>仅使用按量付费密钥。换钥后请重新核对功能绑定。</small>
              </>
            ) : (
              <div className={ui.mask}>
                已保存密钥
                <button type="button" onClick={() => setReplacing(true)}>
                  更换
                </button>
              </div>
            )}
          </div>
        </>
      )}
      {(query || voice) && (
        <div className={ui.field}>
          <label htmlFor="bailian-space">业务空间 ID</label>
          <input
            id="bailian-space"
            value={workspace}
            readOnly={query ? Boolean(space) : !replacing}
            disabled={busy}
            autoComplete="off"
            onChange={(e) => {
              setWorkspace(e.target.value);
              setError("");
              setResult("");
            }}
          />
          {query && !space && <small>仅供本次权限查询，不随密钥保存。</small>}
        </div>
      )}
      {(plan || error) && (
        <p className={ui.error} role="alert">
          {plan ? BAILIAN_PLAN_KEY_MESSAGE : error}
        </p>
      )}
      {result && <p role="status">{result}</p>}
    </ChannelDrawer>
  );
}
