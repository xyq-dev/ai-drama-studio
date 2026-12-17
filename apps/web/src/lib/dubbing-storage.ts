import { emptyDraft, type DubbingDraft } from "./dubbing-project";

// IndexedDB stores native Blobs. Never put audio, actor text or bearer data into a URL or localStorage.
const STORE = "episodes";
export function draftKey(account: string, project: string, episode: string) {
  if (!account || !project || !episode) throw new Error("无法确认本集归属，未读取本机录音。");
  return JSON.stringify([account, project, episode]);
}
export function memoryKey(account: string, project: string) {
  if (!account || !project) throw new Error("无法确认作品归属，未读取角色音色。");
  return JSON.stringify(["voices", account, project]);
}
export async function accessDraft(key: string, next?: DubbingDraft): Promise<DubbingDraft> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("hongguo-dubbing-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<DubbingDraft>((resolve, reject) => {
      const tx = db.transaction(STORE, next ? "readwrite" : "readonly");
      const store = tx.objectStore(STORE);
      const get = store.get(key);
      let output: DubbingDraft;
      tx.onabort = () => reject(tx.error ?? new Error("另一窗口已修改本集，请刷新后重试。"));
      tx.oncomplete = () => resolve(output);
      get.onsuccess = () => {
        const prior: DubbingDraft = get.result ?? emptyDraft();
        if (!next) { output = prior; return; }
        if (prior.revision + 1 !== next.revision) { tx.abort(); return; }
        output = next;
        store.put(next, key);
      };
    });
  } finally {
    db.close();
  }
}
