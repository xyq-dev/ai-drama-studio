import { useEffect, useRef, useState } from "react";
import { loadLibrary, type LibraryData } from "../lib/board-library";
import { scriptExport, type CreatorBoard } from "../lib/creator-board";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { BoardIcon } from "./board-navigation";
import styles from "./creator-shot-board.module.css";

function fullText(board: CreatorBoard, library: LibraryData | null) {
  const episodes = (library?.episodes ?? []).map((episode) => {
    const scenes = episode.scenes.map((scene, i) => [`场 ${i + 1}\u3000${scene.title}`, scene.text, scene.notes].filter(Boolean).join("\n"));
    return [`第 ${episode.episodeNo} 集\u3000${episode.title}（${episode.status}）`, episode.text, ...scenes, episode.end].filter(Boolean).join("\n");
  });
  const sections = [board.title, ...(library?.warnings ?? []), ...episodes];
  if (!library) sections.push("分集正文读取失败，以下仅含已保存的分镜。");
  if (board.shots.length) sections.push(scriptExport("分镜与提示词", board.shots));
  else if (!episodes.length) sections.push("还没有可阅读的分集剧本。");
  return sections.join("\n\n");
}

export function BoardScriptActions({ projectId, board, onOpen }: {
  projectId: string; board: CreatorBoard | null; onOpen: () => void;
}) {
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const pending = useRef<AbortController | null>(null);
  const open = Boolean(text);
  useModalKeyboard(open, panel, () => setText(""));
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    return () => trigger.current?.focus();
  }, [open]);

  async function read(download: boolean, button: HTMLElement) {
    if (!board || pending.current) return;
    onOpen();
    trigger.current = button;
    setLoading(true);
    const controller = new AbortController();
    pending.current = controller;
    const library = await loadLibrary(projectId, false, controller.signal).catch(() => null);
    if (controller.signal.aborted) return;
    pending.current = null;
    setLoading(false);
    if (!library && !board.shots.length) {
      setText("分集正文读取失败，请关闭后重试。");
      return;
    }
    const value = fullText(board, library);
    if (!download) {
      setText(value);
      return;
    }
    const url = URL.createObjectURL(new Blob([value], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${board.title}.txt`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <>
    <button className={styles.secondary} type="button" aria-label="完整剧本" onClick={(e) => void read(false, e.currentTarget)} disabled={!board || loading}>完整剧本</button>
    <button className={styles.primary} type="button" aria-label="导出剧本" onClick={(e) => void read(true, e.currentTarget)} disabled={!board || loading}>
      <BoardIcon name="download" /><span>{loading ? "读取中…" : "导出剧本"}</span>
    </button>
    {open && <div className={styles.dialog} role="presentation" onClick={() => setText("")}>
      <div className={styles.sheet} ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="board-script-title" onClick={(event) => event.stopPropagation()}>
        <div className={styles.sheetHead}><h2 id="board-script-title">完整剧本</h2>
          <button className={styles.secondary} type="button" onClick={() => setText("")}>关闭</button>
        </div>
        <pre className={styles.script}>{text}</pre>
      </div>
    </div>}
  </>;
}
