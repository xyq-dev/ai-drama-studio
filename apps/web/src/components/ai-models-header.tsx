import { AI_MODELS_CATALOG_HREF, AI_MODELS_HOME_HREF } from "../lib/ai-model-vendors";
import styles from "./feature-config.module.css";

export function AiModelsHeader({ current }: { current: "features" | "channels" }) {
  return (
    <header className={styles.intro}>
      <h1>AI 大模型</h1>
      <nav className={styles.modelTabs} aria-label="模型管理">
        <a href={AI_MODELS_CATALOG_HREF} aria-current={current === "channels" ? "page" : undefined}>
          <img src="/design/tailadmin-v2/icon-key-round.svg" alt="" width={17} height={17} />
          渠道与密钥
        </a>
        <a href={AI_MODELS_HOME_HREF} aria-current={current === "features" ? "page" : undefined}>
          <img src="/design/tailadmin-v2/icon-sliders-horizontal.svg" alt="" width={17} height={17} />
          功能配置
        </a>
      </nav>
    </header>
  );
}
