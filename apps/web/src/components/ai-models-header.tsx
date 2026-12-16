import { AI_MODELS_CATALOG_HREF, AI_MODELS_HOME_HREF } from "../lib/ai-model-vendors";
import styles from "./feature-config.module.css";

export function AiModelsHeader({ current }: { current: "features" | "channels" | "bailian" }) {
  return (
    <header className={styles.intro}>
      <h1>AI 大模型</h1>
      <nav className={styles.modelTabs} aria-label="模型管理">
        <a href={AI_MODELS_HOME_HREF} aria-current={current === "features" ? "page" : undefined}>
          功能配置
        </a>
        <a href={AI_MODELS_CATALOG_HREF} aria-current={current === "channels" ? "page" : undefined}>
          渠道与密钥
        </a>
        <a href="/admin/ai-models/bailian" aria-current={current === "bailian" ? "page" : undefined}>
          阿里云百炼
        </a>
      </nav>
    </header>
  );
}
