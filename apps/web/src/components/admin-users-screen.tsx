"use client";

import { useEffect, useState } from "react";
import { AdminDirectory } from "./admin-directory";
import { AdminStaffPanel } from "./admin-staff-panel";
import styles from "./admin-directory.module.css";

export function AdminUsersScreen() {
  const [tab, setTab] = useState<"creators" | "staff">("creators");
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("tab");
    if (requested === "staff") setTab("staff");
  }, []);
  function selectTab(next: typeof tab) {
    const url = new URL(window.location.href);
    if (next === "staff") url.searchParams.set("tab", "staff");
    else url.searchParams.delete("tab");
    window.history.replaceState(window.history.state, "", url);
    setTab(next);
  }

  return (
    <div className={styles.page}>
      <header className={styles.intro}>
        <h1>用户与权限</h1>
      </header>
      <div className={styles.userTabs} role="group" aria-label="账号类型">
        <button type="button" aria-pressed={tab === "creators"} onClick={() => selectTab("creators")}>
          创作者
        </button>
        <button type="button" aria-pressed={tab === "staff"} onClick={() => selectTab("staff")}>
          管理员
        </button>
      </div>
      {tab === "creators" ? <AdminDirectory kind="users" /> : <AdminStaffPanel />}
    </div>
  );
}
