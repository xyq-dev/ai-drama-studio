import { AUTO_VIEWER_CHECK_KEYS, AUTO_VIEWER_CHECK_LABELS, type AutoReviewOutput } from "@ai-drama/contracts";
import autoStyles from "./auto-creation.module.css";
import styles from "./title-writing.module.css";

export function AutoViewerChecks({ checks }: { checks: AutoReviewOutput["viewerChecks"] }) {
  if (!checks) return null;
  return <details className={styles.more}>
    <summary>查看 {AUTO_VIEWER_CHECK_KEYS.length} 项观赏性检查</summary>
    <ul className={autoStyles.list}>
      {AUTO_VIEWER_CHECK_KEYS.map(key => (
        <li key={key}><strong>{AUTO_VIEWER_CHECK_LABELS[key]}</strong>&emsp;{checks[key]}</li>
      ))}
    </ul>
  </details>;
}
