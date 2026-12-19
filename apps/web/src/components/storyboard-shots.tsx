import { useEffect, useRef, useState } from "react";
import type { FrameShot } from "@ai-drama/contracts";
import { downloadFrame } from "../lib/storyboard-client";
import { BoardIcon } from "./board-navigation";
import { Adopt, Candidates, chosen, type Controls, kinds, showError, Still } from "./storyboard-common";
import css from "./storyboard-studio.module.css";

function ScenePicker({ board, shot, select }: Controls) {
  const scenes = board.shots.filter((s, i, all) => all.findIndex(item => item.sceneNo === s.sceneNo) === i);
  return <select className={css.scene} aria-label="切换场次" value={shot.sceneNo}
    onChange={e => select(scenes.find(s => s.sceneNo === Number(e.target.value))!)}>
    {scenes.map(s => <option key={s.sceneNo} value={s.sceneNo}>第 {s.sceneNo} 场 · {board.title}</option>)}
  </select>;
}

function Prompt({ controls: { shot, board, open }, pending }: { controls: Controls; pending: boolean }) {
  const [video, setVideo] = useState(false);
  const [message, setMessage] = useState("");
  const prompt = video ? shot.videoPrompt : shot.imagePrompt;
  const edit = video ? "videoPrompt" : "imagePrompt";
  const blocked = pending || video && !shot.adoptedId;
  async function copy() {
    try { await navigator.clipboard.writeText(prompt); setMessage("已复制"); }
    catch { setMessage("请手动复制"); }
  }
  return <div className={css.prompt}>
    <div className={css.tabs}>
      {["画面提示词", "视频提示词"].map((label, i) => <button key={label} aria-pressed={video === !!i}
        onClick={() => { setVideo(!!i); setMessage(""); }}>{label}</button>)}
      <button className={css.text} onClick={copy} disabled={!prompt}><BoardIcon name="copy" size={16} />{message || "复制"}</button>
    </div>
    <button className={css.promptBody} disabled={blocked} onClick={() => open({ kind: edit, target: shot })}>
      {prompt || (shot.adoptedId ? "点击手动填写，也可根据已采用的画面生成。" : "请先采用分镜图。")}
    </button>
    <div className={css.actions}>
      {video ? <>
        <button className={css.outline} disabled={blocked} onClick={() => open({ kind: edit, target: shot })}>编辑提示词</button>
        <button className={css.outline} disabled={blocked || !!board.blocker}
          onClick={() => open({ kind: "vision", target: shot })}>从首帧生成提示词</button>
      </> : <>
        <button className={css.outline} disabled={pending} onClick={() => open({ kind: "upload", target: shot })}>
          <BoardIcon name="upload" size={17} />上传图片
        </button>
        <button className={css.outline} disabled={pending || !!board.blocker} onClick={() => open({ kind: "single", target: shot })}>
          {shot.images.length ? "重新生成本镜" : "生成本镜"}
        </button>
      </>}
    </div>
  </div>;
}

export function StoryboardShots({ controls, sceneShots, missing, onAssets, preferred }: {
  controls: Controls; sceneShots: FrameShot[]; missing: number; onAssets: () => void; preferred?: string;
}) {
  const { shot, board, open, select, assetInfo, showAsset, episodeSelect } = controls;
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [panel, setPanel] = useState(shot.images.length ? "候选版本" : "提示词");
  const [previewId, setPreview] = useState(preferred);
  const strip = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const preview = shot.images.find(image => image.id === previewId) ?? chosen(shot) ?? shot.images.at(-1);
  const index = board.shots.indexOf(shot);
  const pending = board.pending.includes(shot.id);
  const last = board.shots[index - 1];
  const next = board.shots[index + 1];
  const count = shot.number + " / " + String(board.shots.length).padStart(2, "0");
  const references = board.assets.filter(a => shot.assetIds.includes(a.id));
  useEffect(() => {
    const item = current.current, list = strip.current;
    if (item && list) list.scrollLeft = item.offsetLeft - list.clientWidth / 2 + item.clientWidth / 2;
  }, [shot.id]);
  const prevButton = <button aria-label="上一镜" className={css.outline} disabled={!last} onClick={() => last && select(last)}>
    <BoardIcon name="left" size={16} /><span className={css.desktop}>上一镜</span></button>;
  const nextButton = <button aria-label="下一镜" className={css.outline} disabled={!next} onClick={() => next && select(next)}>
    <span className={css.desktop}>下一镜</span><BoardIcon name="right" size={16} /></button>;
  const download = preview && <button className={css.icon} aria-label="下载图片" disabled={downloading} onClick={() => {
    setDownloading(true); setDownloadError("");
    void downloadFrame(preview).catch(e => setDownloadError(showError(e))).finally(() => setDownloading(false));
  }}><BoardIcon name="download" size={18} /></button>;
  return <>
    {downloadError && <p className={css.notice} role="alert">{downloadError}<button className={css.text} onClick={() => setDownloadError("")}>关闭</button></p>}
    <main className={css.desk} data-panel={panel}>
    <aside className={css.script} aria-label="剧本拆解">
      <div className={css.row}><h2>剧本拆解</h2>{episodeSelect}</div>
      <div className={css.desktop}><ScenePicker {...controls} /></div>
      <p className={css.muted}>{shot.location}</p>
      <p className={css.note}>{shot.action}</p>
      {shot.dialogue.map((line, i) => {
        const speaker = line.indexOf("：");
        return <p className={css.dialogue} key={i}>{speaker > 0 && <strong>{line.slice(0, speaker)}</strong>}{line.slice(speaker + 1)}</p>;
      })}
      <div className={css.row}><h3>本镜参考图</h3>
        <button className={css.text} onClick={() => open({ kind: "references", target: shot })}>调整</button>
      </div>
      {references.map(item => {
        const ref = assetInfo(item);
        return <button key={item.id} className={css.reference} onClick={() => showAsset(item)}>
          <span className={css.thumb}><Still src={ref.src} label="" empty={ref.status} /></span>
          <span><small>{kinds[item.kind]}{ref.assigned ? " · 指定演员" : ""}</small><strong>{item.name}</strong></span>
          {!ref.ready && <small>{ref.status}</small>}
        </button>;
      })}
      {!references.length && <button className={css.outline} onClick={onAssets}>查看本集素材</button>}
    </aside>
    <section className={css.viewer} aria-label="图片预览">
      <div className={css.row}>
        <h2>镜头 {shot.number}</h2><span>9:16</span>
        <button className={css.outline} aria-label="放大图片" disabled={!preview}
          onClick={() => preview && open({ kind: "expand", image: preview })}><BoardIcon name="expand" size={18} /></button>
      </div>
      <div className={css.photo}>
        <div className={css.mobile}>{prevButton}</div>
        <button className={css.portrait} disabled={!preview} aria-label="查看原图" onClick={() => preview && open({ kind: "expand", image: preview })}>
          <Still src={preview?.url} label={shot.description} empty={pending ? "待核对结果" : "待生成"} />
        </button>
        <div className={css.mobile}>{nextButton}</div>
      </div>
      <div className={css.row}>{prevButton}<span>{count}</span>{nextButton}{download}</div>
    </section>
    <section className={css.editor} aria-label="镜头编辑">
      <div className={css.settings}>
        <div className={css.row}><h1>{shot.description}</h1>
          <button className={css.icon} aria-label="编辑镜头" onClick={() => open({ kind: "edit", target: shot })}><BoardIcon name="edit" size={18} /></button>
        </div>
        <div className={css.tags}>
          {[shot.framing, shot.angle].map((label, i) => <button className={css.outline} key={i}
            onClick={() => open({ kind: "edit", target: shot })}>{label}<BoardIcon name="down" size={15} /></button>)}
          <span>{shot.seconds} 秒</span>
        </div>
      </div>
      <Prompt controls={controls} pending={pending} />
      <div className={css.choices}>
        <h3 className={css.desktop}>候选版本</h3>
        <Candidates preview={preview} setPreview={setPreview} target={shot} />
        <div className={css.actions}>
          <div className={css.mobile}>
            <button className={css.outline} disabled={pending || !!board.blocker} onClick={() => open({ kind: "single", target: shot })}>
              {shot.images.length ? "重新生成" : "生成本镜"}
            </button>
          </div>
          <Adopt controls={controls} preview={preview} target={shot} />
        </div>
      </div>
    </section>
    <section className={css.strip} aria-label="本场分镜">
      <div className={css.desktop}><h3>本场分镜</h3><small>共 {sceneShots.length} 镜 · 缺 {missing} 张</small></div>
      <div className={css.mobile}><ScenePicker {...controls} /><span>{count}</span></div>
      <div ref={strip} className={css.frames}>
        {sceneShots.map(item => {
          const image = item.id === shot.id ? preview : chosen(item) ?? item.images.at(-1);
          return <button key={item.id} aria-label={"镜头 " + item.number + " " + item.description} aria-pressed={shot === item}
            ref={shot === item ? current : undefined} onClick={() => select(item)}>
            <Still src={image?.url} label="" empty={board.pending.includes(item.id) ? "待确认" : "待生成"} />
            <span className={css.number}>{item.number}</span>
          </button>;
        })}
      </div>
    </section>
    <div className={css.phoneTabs}>
      {["参考图", "提示词", "候选版本"].map(label => <button key={label} aria-pressed={panel === label} onClick={() => setPanel(label)}>{label}</button>)}
      {download}
    </div>
    </main>
  </>;
}
