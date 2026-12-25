import type { ReactNode } from "react";
import { AI_MODELS_CATALOG_HREF, AI_MODELS_HOME_HREF, AI_MODELS_QUOTA_HREF } from "../lib/ai-model-vendors";
import styles from "./feature-config.module.css";

export function AiModelsHeader({ current, action }: { current: "features" | "channels" | "quota"; action?: ReactNode }) {
  return (
    <header className={styles.intro}>
      <div className={styles.modelHeading}>
        <h1>AI 大模型</h1>
        {action}
      </div>
      <nav className={styles.modelTabs} aria-label="模型管理">
        <a href={AI_MODELS_CATALOG_HREF} aria-current={current === "channels" ? "page" : undefined}>
          <img src="/design/tailadmin-v2/icon-key-round.svg" alt="" width={17} height={17} />
          渠道与密钥
        </a>
        <a href={AI_MODELS_HOME_HREF} aria-current={current === "features" ? "page" : undefined}>
          <img src="/design/tailadmin-v2/icon-sliders-horizontal.svg" alt="" width={17} height={17} />
          功能配置
        </a>
        <a href={AI_MODELS_QUOTA_HREF} aria-current={current === "quota" ? "page" : undefined}>
          <svg width="17" height="17" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M3 19a10 10 0 1 1 18 0M12 14l5-5" />
            <circle cx="12" cy="14" r="1.6" />
          </svg>
          调用额度
        </a>
      </nav>
    </header>
  );
}
