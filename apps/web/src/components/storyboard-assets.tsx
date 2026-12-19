import { useEffect, useRef, useState } from "react";
import type { FrameAsset } from "@ai-drama/contracts";
import { Adopt, Candidates, chosen, type Controls, kinds, Still } from "./storyboard-common";
import { BoardIcon } from "./board-navigation";
import css from "./storyboard-studio.module.css";

export function StoryboardAssets({ controls, selected, preferred }: {
  controls: Controls; selected?: string; preferred?: string;
}) {
  const { board, shot, assetInfo, showAsset, episodeSelect, select, showCasting, open } = controls;
  const [filter, setFilter] = useState<"all" | FrameAsset["kind"]>("all");
  const filtered = board.assets.filter(item => filter === "all" || item.kind === filter);
  const asset = filtered.find(a => a.id === selected) ?? filtered[0];
  const detail = useRef<HTMLDivElement>(null);
  const [previewId, preview] = useState(preferred);
  const counts = (type: string) => board.assets.filter(a => a.kind === type).length;
  const linked = board.shots.filter(s => asset?.shotIds.includes(s.id));
  const trial = linked.find(s => s.id === shot.id) ?? linked[0];
  const reference = asset && assetInfo(asset);
  const candidate = asset?.images.find(i => i.id === previewId) ?? (asset && chosen(asset)) ?? asset?.images.at(-1);
  const bound = reference?.assigned;
  const blocked = !!board.blocker;
  const pending = asset && board.pending.includes(asset.id);
  useEffect(() => { preview(preferred); }, [preferred, asset?.id]);
  const trialButton = trial && <>
    <button className={css.primary} disabled={blocked || !!bound && !reference?.ready || board.pending.includes(trial.id)}
      onClick={() => { select(trial); open({ kind: "single", target: trial }); }}>
      <BoardIcon name="spark" size={17} />试生成镜头 {trial.number}
    </button>
    <small>{bound && !reference.ready ? "请先核对演员肖像授权" : reference?.ready
      ? "确认费用后生成 1 张" : "未锁定参考图，仅使用此素材的文字描述"}</small>
  </>;
  return <main className={css.assets}>
    <div className={css.assetsTitle}>
      <h1>本集素材</h1>
      <span className={css.desktop}>{episodeSelect}</span>
      <p>{counts("character")} 个角色 · {counts("location")} 个场景 · {counts("prop")} 件道具</p>
      <button className={css.outline} onClick={() => open({ kind: "add" })}>＋ 添加<span>素材</span></button>
    </div>
    <div className={css.columns}>
      <section className={css.catalog} aria-label="素材清单">
        <div className={css.tabs}>
          {(["all", "character", "location", "prop"] as const).map(key => <button key={key} aria-pressed={filter === key}
            onClick={() => setFilter(key)}>{key === "all" ? "全部 " + board.assets.length : kinds[key] + " " + counts(key)}</button>)}
        </div>
        <div className={css.catalogList}>
          {filtered.map(item => {
            const state = assetInfo(item);
            return <button key={item.id} aria-pressed={asset === item} onClick={() => {
              showAsset(item);
              if (window.matchMedia("(max-width:960px)").matches) detail.current?.scrollIntoView?.({ block: "start" });
            }}>
              <span className={css.thumb}><Still src={state.src} label="" empty={state.status} /></span>
              <span><strong>{item.name}</strong><small>{kinds[item.kind]} · <span className={css.desktop}>{item.description}</span>
                <span className={css.mobile}>关联 {item.shotIds.length} 镜</span></small></span>
              <small className={css.desktop}>关联 {item.shotIds.length} 镜</small>
              <small>{state.status}</small>
            </button>;
          })}
          {!filtered.length && <p className={css.muted}>本集没有这一类素材。</p>}
        </div>
        {trial && <div className={css.phoneTrial}>
          <label className={css.row}>试拍镜头<select value={trial.id} onChange={e => select(linked.find(s => s.id === e.target.value)!)}>
            {linked.map(s => <option key={s.id} value={s.id}>{s.number} · {s.description}</option>)}
          </select></label>
          {trialButton}
        </div>}
      </section>
      {asset && reference && <section className={css.info} ref={detail} aria-label="素材详情">
        <div className={css.row}>
          <h2>{asset.name}</h2>
          {asset.kind === "character" && <button className={css.text} onClick={() => showCasting(asset)}>{bound ? "管理演员" : "指定演员"}</button>}
        </div>
        <div className={css.assetImage}>
          <Still src={bound ? reference.src : candidate?.url} label={asset.name} empty={reference.status} />
        </div>
        {bound ? <p className={css.note}>{reference.ready ? "已绑定指定演员，关联镜头使用已授权的主图。" : "请在演员库核对授权，当前不可使用此人像。"}</p> :
          <>
            <div className={css.actions}>
              <button className={css.outline} disabled={pending} onClick={() => asset.kind === "character" ? showCasting(asset) : open({ kind: "upload", target: asset })}>上传参考图</button>
              <button className={css.outline} disabled={pending || blocked} onClick={() => open({ kind: "single", target: asset })}>{candidate ? "重新生成" : "生成参考图"}</button>
            </div>
            {(asset.images.length > 1 || candidate && !asset.adoptedId) && <div className={css.assetVersions}>
              <Candidates target={asset} preview={candidate} setPreview={preview} />
              <Adopt controls={controls} preview={candidate} target={asset} />
            </div>}
          </>}
        <div className={css.description}>
          <div className={css.row}><h3>外观描述</h3>
            {!bound && <button className={css.text} aria-label="编辑外观和锁定设置" onClick={() => open({ kind: "edit", target: asset })}>
              {!asset.locked && asset.adoptedId && "锁定参考图"}<BoardIcon name="edit" size={17} />
            </button>}
          </div>
          <p>{asset.description}</p>
        </div>
        <div className={css.linked}><h3>关联镜头</h3>{trial && <span>第 {trial.sceneNo} 场 · {board.title}</span>}</div>
        {trial ? <>
          <div className={css.links}>{linked.map(s =>
            <button key={s.id} className={css.outline} aria-pressed={s === trial} title={s.description}
              onClick={() => select(s)}>{s.number} {s.description}</button>)}</div>
          <p className={css.muted}>{trial.action}</p>
          <div className={css.trial}>{trialButton}</div>
        </> : <p className={css.muted}>尚无关联镜头。返回分镜后，点击「调整」关联这项素材。</p>}
      </section>}
    </div>
  </main>;
}
