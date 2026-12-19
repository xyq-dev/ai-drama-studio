import { useState } from "react";
import type { FrameAsset, FrameBoard, FrameImage, FrameShot } from "@ai-drama/contracts";
import { boundActor, castingPhoto, statusNames, type CastingView } from "../lib/casting-client";
import { BoardIcon } from "./board-navigation";
import css from "./storyboard-studio.module.css";

export type Target = FrameShot | FrameAsset;
export const kinds = { character: "角色", location: "场景", prop: "道具" };
export const titleOf = (target: Target) => "kind" in target ? target.name : "镜头 " + target.number;
export const chosen = (target: Target) => target.images.find(i => i.id === target.adoptedId);
export const versionName = (index: number) => (index < 26 ? String.fromCharCode(65 + index) : String(index + 1)) + " 版";
export const showError = (e: unknown) => e instanceof Error && !(e instanceof TypeError || e instanceof SyntaxError)
  ? e.message : "暂时无法访问工作台，请检查网络后重读。";

export function assetView(item: FrameAsset, casting: CastingView, run: string) {
  const binding = item.kind === "character" && casting.bindings.find(b => b.writingRunId === run && b.characterId === item.id);
  if (!binding) return {
    src: chosen(item)?.url, status: item.locked ? "已锁定" : item.adoptedId ? "未锁定" : item.images.length ? "待采用" : "缺图",
    assigned: false, ready: item.locked && !!item.adoptedId,
  };
  const person = boundActor(casting, run, item.id);
  const id = person?.actor.photoIds[0];
  const allowed = !!id && person?.grant.status === "approved" && person.grant.uses.includes("image");
  return { assigned: true, grantId: binding.grantId, actor: person?.actor.name, src: allowed ? castingPhoto(id) : undefined, ready: allowed,
    status: allowed ? "已锁定" : person && person.grant.status !== "approved" ? statusNames[person.grant.status] : "未授权" };
}

export type Command = { kind: "add" } | { kind: "edit" | "upload" | "single"; target: Target }
  | { kind: "expand"; image: FrameImage } | { kind: "missing"; targets: FrameShot[] }
  | { kind: "adopt"; target: Target; image: FrameImage }
  | { kind: "imagePrompt" | "videoPrompt" | "vision" | "references"; target: FrameShot };

export type Controls = {
  board: FrameBoard; shot: FrameShot; open: (command: Command) => void;
  assetInfo: (item: FrameAsset) => ReturnType<typeof assetView>;
  showAsset: (asset: FrameAsset) => void; showCasting: (asset: FrameAsset) => void;
  select: (shot: FrameShot) => void; episodeSelect: React.ReactNode;
};

export function Still({ src, label, empty = "待生成" }: { src?: string; label: string; empty?: string }) {
  const [failed, setFailed] = useState("");
  return src && failed !== src ? <img alt={label} src={src} onError={() => setFailed(src)} />
    : <span className={css.placeholder}><BoardIcon name="image" /><span>{src ? "无法读取" : empty}</span></span>;
}

export function Candidates({ target, preview, setPreview }: {
  target: Target; preview?: FrameImage; setPreview: (id: string) => void;
}) {
  if (!target.images.length) return <p className={css.muted}>还没有候选图。</p>;
  return <div className={css.versions} role="group" aria-label={titleOf(target) + "候选版本"}>
    {target.images.map((image, i) => {
      const active = image.id === target.adoptedId;
      const selected = image.id === preview?.id;
      return <button key={image.id} aria-pressed={selected} onClick={() => setPreview(image.id)}>
        <span className={css.thumb}><Still src={image.url} label="" /></span>
        <span className={active ? css.good : ""}>{active && <BoardIcon name="check" size={16} />}
          {versionName(i)}{active ? " · 已采用" : selected ? " · 预览中" : ""}</span>
      </button>;
    })}
  </div>;
}

export function Adopt({ controls: { board, open }, target, preview }: { controls: Controls; target: Target; preview?: FrameImage }) {
  if (!preview) return null;
  const active = preview.id === target.adoptedId;
  const name = versionName(target.images.indexOf(preview));
  return <button className={css.primary} disabled={active || board.pending.includes(target.id)}
    onClick={() => open({ kind: "adopt", target, image: preview })}><BoardIcon name="check" size={18} />{active ? "已采用 " : "采用 "}{name}</button>;
}
