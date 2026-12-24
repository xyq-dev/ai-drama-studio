"use client";

import { isActiveModelChannel, type AutoCreationOptionsView } from "@ai-drama/contracts";
import { useAutoCreationOptions } from "../lib/use-auto-creation-options";
import styles from "./feature-config.module.css";

// Only translate known operator diagnostics. No raw API errors, environment values or credential details.
const SWITCHES = [
  ["auto_creation", "自动创作开关", "AUTO_CREATION_ENABLED=true"],
  ["title_writing", "编剧开关", "TITLE_WRITING_ENABLED=true"],
  [
    "production_permission",
    "生产环境编剧授权",
    "TITLE_WRITING_ALLOW_PRODUCTION=true（仅 API 进程环境）",
  ],
  ["site_login", "站点登录", "检查站点登录是否已启用且配置有效"],
] as const;

function missingSettings(options: AutoCreationOptionsView | null) {
  return options?.code === "AUTO_CREATION_DISABLED" && Array.isArray(options.disabledReasons)
    ? SWITCHES.filter(([key]) => options.disabledReasons?.includes(key))
    : [];
}

function statusFor(
  options: AutoCreationOptionsView | null,
  missing: ReturnType<typeof missingSettings>,
) {
  if (!options) return { label: "读取失败", text: "暂时无法读取创作服务状态。" };
  const provider = options.providers.find(
    (entry) =>
      isActiveModelChannel(entry.providerKey) && entry.providerKey === options.defaultProvider,
  );
  const gaps: string[] = [];
  if (options.code === "AUTO_CREATION_DISABLED") {
    gaps.push(
      missing.length
        ? `请核对${missing.map(([, name]) => name).join("、")}。`
        : "请核对自动创作开关、编剧开关和生产授权。",
    );
  } else if (options.code === "AUTO_CREATION_FORBIDDEN" || options.operatorTokenRequired) {
    gaps.push("请核对服务端调用授权。");
  }
  const ffStorageGap = !options.storageReady && options.defaultProvider === "ff-api";
  if (!options.storageReady) gaps.push(ffStorageGap ? "FF API 自动创作存储未就绪，请检查数据库迁移。" : "创作任务存储未就绪。");
  if (!options.episodePlanReady) gaps.push("集数和时长配置未就绪。");
  if (!ffStorageGap && (!provider?.ready || !provider.defaultModel ||
      !Array.isArray(provider.models) || !provider.models.includes(provider.defaultModel))) {
    gaps.push("请核对编剧渠道、密钥及已启用的模型。");
  }
  if (gaps.length)
    return {
      label: options.code === "AUTO_CREATION_DISABLED" ? "未开启" : "待处理",
      text: gaps.join(""),
    };
  if (options.code !== "AUTO_CREATION_READY" || !options.enabled) {
    return { label: "待核对", text: "暂时无法确认自动创作是否可用。" };
  }
  return {
    ready: true,
    label: "配置就绪",
    text: `${provider?.label} · ${provider?.defaultModel}${options.configurationPending ? "（新配置待重启）" : ""}`,
  };
}

/** Read the home preflight rather than inferring readiness from the binding alone. */
export function AutoCreationStatus() {
  const { options, loading, recheck } = useAutoCreationOptions();
  const missing = missingSettings(options);
  const { label, text, ready } = loading
    ? { label: "检查中", text: "", ready: false }
    : statusFor(options, missing);
  return (
    <section id="auto-creation" className={styles.autoStatus} aria-label="首页自动创作">
      <div className={styles.autoSummary} role="status">
        <strong>首页自动创作</strong>
        <span className={styles.status} data-state={loading ? "idle" : ready ? "active" : "draft"}>
          {label}
        </span>
        <span className={styles.autoNote}>{text}</span>
      </div>
      <button type="button" className={styles.autoCheck} disabled={loading} onClick={recheck}>
        重新检查
      </button>
      {!loading && missing.length > 0 && (
        <details>
          <summary>查看开启方法</summary>
          <p>请运维核对以下 API 配置，确认可启用后重启 API，再点「重新检查」。</p>
          <ul>
            {missing.map(([key, name, setting]) => (
              <li key={key}>
                {name} · <code>{setting}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
