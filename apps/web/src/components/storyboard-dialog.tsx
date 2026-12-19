import { useEffect, useRef, useState, type ReactNode } from "react";
import type { FrameBoard, FramePlan, FrameQuote } from "@ai-drama/contracts";
import { useModalKeyboard } from "../lib/modal-keyboard";
import type { StoryboardClient } from "../lib/storyboard-client";
import { ApiError } from "../lib/studio-client";
import { BoardIcon } from "./board-navigation";
import { type Controls, type Command, type Target, kinds, showError, titleOf, Still, versionName } from "./storyboard-common";
import css from "./storyboard-studio.module.css";

type Request = {
  controls: Controls; api: StoryboardClient; command: Command; close: () => void;
  finish: (result: FrameBoard, note: string, target?: string) => void;
  recheck: (reason: string) => void;
};
const title = {
  edit: "编辑", imagePrompt: "编辑画面提示词", videoPrompt: "编辑视频提示词", references: "调整本镜参考图",
  upload: "上传图片", adopt: "采用新版本", expand: "查看原图", single: "生成图片",
  vision: "根据首帧生成视频提示词", missing: "补齐本场缺图", add: "添加素材",
};
const checked = (current: string[], id: string) => current.includes(id) ? current.filter(k => k !== id) : [...current, id];

function yuan(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return "¥" + whole + "." + fraction.replace(/0+$/, "").padEnd(2, "0");
}

function QuoteForm({ targets, controls: { board, assetInfo }, mode, quote, submit, busy }: {
  targets: Target[]; mode: FramePlan["mode"]; controls: Controls; quote?: FrameQuote; busy: boolean;
  submit: (plan: FramePlan) => void;
}) {
  const [ids, setIds] = useState(targets.map(t => t.id));
  const [approved, setApproved] = useState(false);
  const first = targets[0]!;
  const vision = mode === "vision";
  const scope = targets.filter(item => ids.includes(item.id));
  const sameScene = "sceneNo" in first ? board.shots.filter(s => s.sceneNo === first.sceneNo) : [];
  const selected = quote ? scope : targets;
  const inputs = (item: Target) => !vision && "assetIds" in item
    ? board.assets.filter(a => item.assetIds.includes(a.id) && assetInfo(a).ready) : [];
  const performers = (item: Target) => "assetIds" in item
    ? board.assets.filter(a => item.assetIds.includes(a.id) && assetInfo(a).assigned) : [];
  const mismatched = quote && scope.some(target => {
    const row = quote.items.find(item => item.targetId === target.id);
    const assigned = performers(target);
    const actors = row?.actorBindings ?? [];
    return row?.referenceCount !== (vision ? 1 : inputs(target).length) || actors.length !== assigned.length
      || assigned.some(a => !actors.some(b => b.characterId === a.id && b.grantId === assetInfo(a).grantId));
  });
  const forbidden = scope.flatMap(performers).filter(a => !assetInfo(a).ready);
  return <>
    <p className={css.muted}>第 {board.episodeNo} 集 · {"sceneNo" in first ? "第 " + first.sceneNo + " 场 · " : ""}{board.title}</p>
    <div className={css.rows}>
      {selected.map(item => {
        const price = quote?.items.find(detail => detail.targetId === item.id);
        const references = inputs(item);
        return <label key={item.id}>
          {mode === "missing" && (quote ? <span className={css.fixed}><BoardIcon name="check" size={14} /></span>
            : <input type="checkbox" disabled={busy} checked={ids.includes(item.id)}
            onChange={() => { setIds(checked(ids, item.id)); setApproved(false); }} />)}
          <span>{titleOf(item)} · {item.description}
            {references.length > 0 && <small>参考图 · {references.map(a => a.name + (assetInfo(a).actor ? "（" + assetInfo(a).actor + "）" : "")).join("、")}</small>}</span>
          {price && <strong>{yuan(price.price)}</strong>}
        </label>;
      })}
    </div>
    <div className={css.row}><span>{vision ? "分析对象" : "生成数量"}</span>{vision ? "本镜已采用的首帧" : ids.length + " 张"}</div>
    {!vision && "number" in first && <div className={css.row}><span>画幅</span>9:16</div>}
    {quote && <>
      {!vision && quote.provider === "ff-api" && <div className={css.row}><span>单张价格</span><strong>{yuan(quote.unitPrice)}/张</strong></div>}
      <div className={css.row}><span>{!vision && quote.provider === "ff-api" ? "预计费用" : "预计费用及上限"}</span><strong>{yuan(quote.amount)}</strong></div>
      <p className={css.muted}>将把{vision ? "本镜文字和已采用首帧" : quote.provider === "ff-api" ? "画面描述" : "对应的画面描述及参考图"}发送到
        {quote.provider === "ff-api" ? " FF API" : "阿里云百炼（北京）"} · {quote.model}。</p>
      {!vision && quote.provider === "ff-api" && <p className={css.muted}>实际费用以 FF API 结算为准。仅使用文字生成，图片从 1024×1536 居中裁切为 9:16。</p>}
    </>}
    <p className={css.note}>{mode === "missing" ? "保留已有的 " + sameScene.filter(s => s.images.length).length + " 张分镜图。"
      : vision ? "将覆盖本镜原视频提示词，不生成视频。" : "新图保留为候选，不自动替换已采用的画面。"}</p>
    {!quote && <label className={css.check}>
      <input type="checkbox" disabled={busy} checked={approved} onChange={e => setApproved(e.target.checked)} />
      已审核本集分镜与参考图，确认有权用于本次生成
    </label>}
    {mismatched && <p className={css.error} role="alert">报价中的参考图与当前分镜不一致，请刷新页面重新核对。</p>}
    {forbidden.length > 0 && <p className={css.error} role="alert">请先在演员库核对{forbidden[0]?.name}的肖像授权。</p>}
    {ids.length > 12 && <p className={css.error}>单次最多选择 12 镜。</p>}
    <button className={css.primary} disabled={!approved || !ids.length || ids.length > 12 || busy || !!forbidden.length || mismatched}
      onClick={() => submit({ targetIds: ids, version: board.version, mode, authorApproved: true })}>
      {busy ? quote ? "正在生成，请勿重复提交…" : "正在核对报价…" : quote ? vision ? "确认生成视频提示词" : "确认生成 " + ids.length + " 张" : "查看报价"}
    </button>
  </>;
}

function EditForm({ command, controls: { board, shot }, api, save, busy }: Omit<Request, "finish" | "recheck" | "close"> & {
  save: (run: () => Promise<FrameBoard>, message: string, target?: string) => void; busy: boolean;
}) {
  const [file, setFile] = useState<File>();
  const [rights, setRights] = useState(false);
  const { version } = board;
  const target = "target" in command ? command.target : shot;
  const id = target.id;
  const [links, setLinks] = useState(command.kind === "add" ? [shot.id] : "assetIds" in target ? target.assetIds : []);
  const [description, setDescription] = useState(command.kind === "add" ? "" : target.description);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<"prop" | "location">("prop");
  const [angle, setAngle] = useState("angle" in target ? target.angle : "");
  const [framing, setFraming] = useState("framing" in target ? target.framing : "");
  const [locked, setLocked] = useState("locked" in target && target.locked);
  const [prompt, setPrompt] = useState(command.kind === "imagePrompt" ? command.target.imagePrompt
    : command.kind === "videoPrompt" ? command.target.videoPrompt : "");
  const button = (action: () => void, disabled = false, label = "保存") =>
    <button className={css.primary} disabled={busy || disabled || board.pending.includes(id) && command.kind !== "add"} onClick={action}>
      {busy ? "提交中…" : label}
    </button>;
  const choice = (item: Target) => <label key={item.id}><input type="checkbox" checked={links.includes(item.id)}
    onChange={() => setLinks(checked(links, item.id))} />{"kind" in item ? kinds[item.kind] : "镜头 " + item.number} · {"kind" in item ? item.name : item.description}</label>;
  switch (command.kind) {
    case "expand": return <div className={css.full}><Still src={command.image.url} label="选中版本原图" /></div>;
    case "upload": return <>
      <p>仅上传有使用权的非真人素材。真人照片请从「指定演员」上传并核验授权。</p>
      <p className={css.muted}>PNG 或 JPEG，8 MiB 以内，宽高不超过 4096 像素。{"number" in target ? "分镜图须为 9:16 竖屏。" : "宽高比 1:10 至 10:1。"}</p>
      <input type="file" aria-label="选择图片" accept="image/png,image/jpeg" onChange={e => { setFile(e.target.files?.[0]); setRights(false); }} />
      <label className={css.check}><input type="checkbox" checked={rights} onChange={e => setRights(e.target.checked)} />本人拥有图片使用权，图片不含真人肖像</label>
      {button(() => file && save(() => api.upload(version, id, file), "已上传候选图，请预览后采用。", id), !file || !rights, "上传为候选图")}
    </>;
    case "adopt": return <>
      <p>{titleOf(target)} · {versionName(target.images.indexOf(command.image))}</p>
      <p>{"number" in target ? "替换画面后，原版本保留，需重新核对视频提示词。" : "参考图变更仅用于后续生成，现有分镜图保留。"}</p>
      {button(() => save(() => api.adopt(version, id, command.image.id), "已采用新版本。"), false, "确认采用")}
    </>;
    case "imagePrompt":
    case "videoPrompt": {
      const image = command.kind === "imagePrompt";
      const limit = image ? 1600 : 2000;
      return <>
        <textarea aria-label="提示词内容" rows={7} value={prompt} onChange={e => setPrompt(e.target.value)} />
        <small>{prompt.length} / {limit} · 仅保存文字，不发起模型调用。</small>
        {button(() => save(() => api.edit(version, { targetId: id, [command.kind]: prompt }), "提示词已保存。"), !prompt.trim() || prompt.length > limit)}
      </>;
    }
    case "references": return <>
      <p>角色采用指定演员主图。其他素材需采用并锁定后才能作为参考图。</p>
      <div className={css.rows}>{board.assets.map(choice)}</div>
      {button(() => save(() => api.edit(version, { targetId: id, assetIds: links }), "本镜引用已更新。"))}
    </>;
    case "edit":
    case "add": {
      const add = command.kind === "add";
      const isShot = !add && "number" in target;
      return <>
        {add && <>
          <label>素材类别<select value={category} onChange={e => setCategory(e.target.value === "prop" ? "prop" : "location")}><option value="prop">道具</option><option value="location">场景</option></select></label>
          <label>名称<input value={name} maxLength={40} onChange={e => setName(e.target.value)} /></label>
        </>}
        <label>{isShot ? "镜头描述" : "外观描述"}<textarea rows={3} value={description} maxLength={isShot ? 120 : 500} onChange={e => setDescription(e.target.value)} /></label>
        {add && <><strong>关联镜头</strong><div className={css.rows}>{board.shots.map(choice)}</div></>}
        {isShot && <>
          <label>景别<input value={framing} maxLength={20} onChange={e => setFraming(e.target.value)} /></label>
          <label>角度<input value={angle} maxLength={20} onChange={e => setAngle(e.target.value)} /></label>
          <small>仅修改本镜设置，原剧本及镜头时长保持不变。</small>
        </>}
        {!add && "kind" in target && target.adoptedId && <label className={css.check}>
          <input type="checkbox" checked={locked} onChange={e => setLocked(e.target.checked)} />锁定已采用的参考图，应用到关联镜头
        </label>}
        {button(() => save(() => add ? api.add(version, { name, description, kind: category, shotIds: links })
          : api.edit(version, { targetId: id, description, ...(isShot ? { framing, angle } : { locked }) }), add ? "已添加素材。" : "已保存设置。"),
          !description.trim() || add && !name.trim() || isShot && (!framing.trim() || !angle.trim()))}
      </>;
    }
    default: return null;
  }
}

export function StoryboardDialog(props: Request) {
  const { api, command, controls, close, finish, recheck } = props;
  const [quote, setQuote] = useState<FrameQuote>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const running = useRef(false);
  useModalKeyboard(true, panel, () => { if (!running.current) close(); });
  useEffect(() => {
    const active = document.activeElement;
    panel.current?.focus();
    return () => { if (active instanceof HTMLElement) active.focus(); };
  }, []);
  async function dispatch(run: () => Promise<FrameBoard | FrameQuote>, message: string, target?: string, sending = false) {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError("");
    try {
      const result = await run();
      if ("hash" in result) setQuote(result);
      else finish(result, message, target);
    } catch (e) {
      if (sending || e instanceof ApiError && e.status === 409) {
        recheck(sending && !(e instanceof ApiError) ? "无法确认生成结果，请核对原任务，勿再次提交。" : showError(e));
      } else setError(showError(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  function submit(plan: FramePlan) {
    if (!quote) void dispatch(() => api.quote(plan), "");
    else void dispatch(async () => {
      try {
        return await api.generate(plan, quote);
      } catch (error) {
        // This conflict is raised before reservation. Only fetch a new estimate, never retry generation.
        if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "FRAME_PRICE_CHANGED") throw error;
        setQuote(undefined);
        const updated = await api.quote(plan);
        setError("模型、素材或报价已变化，尚未提交。请核对新报价后再次确认。");
        return updated;
      }
    }, "已收到生成结果，请核对各项状态。", plan.mode === "single" ? plan.targetIds[0] : undefined, true);
  }
  let body: ReactNode;
  if (command.kind === "single" || command.kind === "missing" || command.kind === "vision") {
    body = <QuoteForm targets={command.kind === "missing" ? command.targets : [command.target]} controls={controls}
      mode={command.kind} submit={submit} busy={busy} quote={quote} />;
  } else body = <EditForm {...props} busy={busy} save={dispatch} />;
  return <div className={css.overlay}>
    <div role="dialog" aria-modal="true" aria-labelledby="story-title" ref={panel} tabIndex={-1} className={css.dialog}>
      <div className={css.row}><h2 id="story-title">{title[command.kind]}</h2>
        <button aria-label="关闭" disabled={busy} onClick={close}><BoardIcon name="close" /></button>
      </div>
      {body}
      {error && <p className={css.error} role="alert">{error}</p>}
      <button className={css.outline} disabled={busy} onClick={close}>{command.kind === "expand" ? "关闭原图" : "取消"}</button>
    </div>
  </div>;
}
