"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ApiError } from "../lib/studio-client";
import { assetContentUrl, playable, type BoardLine, type BoardShot, type CreatorBoard } from "../lib/creator-board";
import { buildDubbingArchive, chosen, emptyDraft, episodeCues, inspectRecording, putRecording, timecode,
  type Cue, type Direction, type DubbingDraft, type Slot } from "../lib/dubbing-project";
import { accessDraft, draftKey } from "../lib/dubbing-storage";
import { fetchBailianVoices, previewBailianVoice, type BailianVoiceCatalog } from "../lib/bailian-speech";
import { BoardHeader, BoardIcon as Icon, type BoardView } from "./board-navigation";
import { CreatorShell } from "./creator-shell";
import { DubbingGenerate } from "./dubbing-generate";
import { useDubbingPlayer, type PlayItem } from "./dubbing-player";
import { VoiceRecommendation } from "./voice-recommendation";
import base from "./creator-shot-board.module.css";
import s from "./dubbing-director.module.css";

type Props = {
  projectId: string; board: CreatorBoard | null; selected: BoardShot | null; error: string | null;
  onView: (view: BoardView) => void; onShot: (id: string) => void; onRetry: () => void;
};
type Cast = { id: string; name: string; assetId?: string | null };
const padded = (n: number) => String(n).padStart(2, "0");
const slots = ["A", "B"] as const;

function Avatar({ actor, name }: { actor?: Cast; name: string }) {
  const [failed, setFailed] = useState(false);
  return <span className={s.avatar} aria-hidden="true">{actor?.assetId && !failed
    ? <img alt="" src={assetContentUrl(actor.assetId)} onError={() => setFailed(true)} /> : name.slice(0, 1)}</span>;
}

function Download({ blob, name }: { blob: Blob; name: string }) {
  return <button aria-label={"下载" + name} title="下载录音" onClick={() => download(blob, name)}><Icon name="download" size={16} /></button>;
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function DubbingDirector({ projectId, board, selected, error, onView, onShot, onRetry }: Props) {
  const episode = selected?.episodeId;
  const shots = useMemo(() => board?.shots.filter(shot => shot.episodeId === episode) ?? [], [board, episode]);
  const [catalog, setCatalog] = useState<BailianVoiceCatalog>();
  const [retry, setRetry] = useState(0);
  const [issue, setIssue] = useState("");
  const [savingError, setSavingError] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const latest = useRef(draft);
  const writes = useRef(Promise.resolve());
  const [message, setMessage] = useState("");
  const [activeKey, setActiveKey] = useState("");
  const [filter, setFilter] = useState("");
  const [panel, setPanel] = useState<"ai" | "generate" | null>(null);
  const [choice, setChoice] = useState<Slot>();
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [failedImage, setFailedImage] = useState("");
  const selectedRow = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const player = useDubbingPlayer(setMessage);
  const samples = useRef(new Map<string, Blob | null>());

  useEffect(() => {
    if (!episode) return;
    const controller = new AbortController();
    const { signal } = controller;
    setIssue("");
    void (async () => {
      const result = await fetchBailianVoices(projectId, signal);
      const data = await accessDraft(draftKey(result.accountId, projectId, episode));
      if (signal.aborted) return;
      latest.current = data;
      setDraft(data);
      setCatalog(result);
    })().catch((error: unknown) => {
      if (!signal.aborted) setIssue(error instanceof ApiError && error.code === "SERIES_MEDIA_NOT_ENABLED" ? "系列作品当前只开放文本创作。" : "未能读取音色或本机录音，请确认已登录并允许浏览器存储。");
    });
    return () => controller.abort();
  }, [projectId, episode, retry]);

  const accountChanged = useEffectEvent(() => {
    player.stop();
    samples.current.clear();
    latest.current = emptyDraft();
    setDraft(latest.current);
    setChoice(undefined);
    setFilter("");
    setCatalog(undefined);
    setIssue("账号或作品权限已变化，请重新读取。");
  });

  // Returning from another tab refreshes only the switches, never the edited draft or a paid operation in progress.
  const accountId = catalog?.accountId;
  useEffect(() => {
    if (!episode || !accountId || panel) return;
    let pending: AbortController | undefined;
    const refresh = async () => {
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const next = await fetchBailianVoices(projectId, signal);
        if (signal.aborted) return;
        if (next.accountId === accountId) {
          setCatalog(next);
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ApiError) || ![401, 403, 404].includes(error.status)) {
          setMessage("未能更新配音设置，请稍后刷新。");
          return;
        }
      }
      accountChanged();
    };
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("focus", refresh); pending?.abort(); };
  }, [projectId, episode, accountId, panel]);

  useEffect(() => {
    if (!message) return;
    const id = window.setTimeout(() => setMessage(""), 3500);
    return () => window.clearTimeout(id);
  }, [message]);

  // Queue CAS writes per episode so fast typing cannot overwrite a completed take.
  function save(change: (current: DubbingDraft) => DubbingDraft) {
    if (!catalog || !episode || savingError) return Promise.reject(new Error("录音存储暂不可用"));
    const current = latest.current;
    const next = { ...change(current), revision: current.revision + 1 };
    latest.current = next;
    setDraft(next);
    const promise = writes.current.then(async () => {
      await accessDraft(draftKey(catalog.accountId, projectId, episode), next);
    });
    writes.current = promise;
    void promise.catch(() => setSavingError("本机保存失败，可能存储已满或其他页面修改了本集。请先导出当前方案，再刷新。"));
    return promise;
  }
  function update(key: string, change: (previous: Direction) => Direction) {
    return save(current => ({ ...current, cues: { ...current.cues, [key]: change(current.cues[key] ?? {}) } }));
  }

  const { cues, durationMs } = useMemo(() => episodeCues(shots, draft), [shots, draft]);
  const actors = useMemo(() => {
    const map = new Map<string, Cast>();
    for (const shot of shots) {
      for (const person of shot.characterOptions ?? []) if (!map.has(person.id) || person.assetId) map.set(person.id, person);
      for (const item of shot.lines) if (item.speakerId && !map.has(item.speakerId)) map.set(item.speakerId, { id: item.speakerId, name: item.speakerName });
    }
    map.set("narrator", { id: "narrator", name: "旁白" });
    return map;
  }, [shots]);
  const speakers = [...actors.keys()].filter(id => cues.some(item => item.speakerId === id));
  const filtered = cues.filter(item => !filter || item.speakerId === filter);
  const cue = filtered.find(item => item.key === activeKey) ?? filtered.find(item => item.shot === selected) ?? filtered[0];
  const index = filtered.findIndex(item => item === cue);
  const direction = cue && draft.cues[cue.key];
  const takes = direction?.takes;
  const focus = choice && takes?.[choice] ? choice : direction?.selected ?? (takes?.A ? "A" : takes?.B ? "B" : undefined);
  const voices = catalog?.available ? catalog.voices : [];
  // Resolve selections through the current catalog. A retired choice cannot authorize a new paid request.
  const voice = voices.find(item => item.voiceId === (cue && draft.voices[cue.speakerId]?.id));
  const instruction = direction?.instruction ?? cue?.delivery ?? "";
  const speed = direction?.speed ?? 1;
  const activeRecording = focus && takes?.[focus];
  const adopted = cues.filter(item => chosen(draft.cues[item.key]) || playable(item));
  const percent = cues.length ? Math.round(adopted.length / cues.length * 100) : 0;
  const writeable = Boolean(catalog && !savingError);
  const unavailable = !catalog?.available ? "阿里云百炼配音未启用，可导入录音。" : null;
  const generationOff = catalog?.available && !catalog.generationEnabled;
  const recommendationOff = catalog?.available && !catalog.recommendationEnabled;
  const editorQuery = cue && new URLSearchParams({ focus: "shot", episode: String(cue.shot.episodeNo),
    scene: cue.shot.sceneId ?? "", shot: cue.shot.shotId });
  useEffect(() => {
    const row = selectedRow.current;
    const list = row?.parentElement;
    if (!row || !list) return;
    const box = row.getBoundingClientRect();
    const container = list.getBoundingClientRect();
    list.scrollTop += box.top - container.top - (container.height - box.height) / 2;
    list.scrollLeft += box.left - container.left;
  }, [cue?.key, filter, accountId]);
  useEffect(() => {
    if (cue && cue.shotRevisionId !== selected?.shotRevisionId) onShot(cue.shotRevisionId);
  }, [cue, selected, onShot]);

  function move(item?: Cue) {
    if (!item) return;
    setChoice(undefined);
    setActiveKey(item.key);
    onShot(item.shotRevisionId);
  }
  function select(item?: Cue) {
    player.stop();
    move(item);
  }
  function listen(whole: boolean) {
    if (player.key) { player.stop(); return; }
    const items: PlayItem[] = [];
    for (const item of whole ? adopted : cue ? [cue] : []) {
      const recording = whole ? chosen(draft.cues[item.key]) : activeRecording;
      const source = recording?.blob ?? (playable(item) && item.assetId ? assetContentUrl(item.assetId) : null);
      if (source) items.push({ key: item.key, source, onStart: whole ? () => { setFilter(""); move(item); } : undefined });
    }
    if (!items.length) { setMessage(whole ? "本集还没有采用的录音。" : "请先生成或导入录音。"); return; }
    player.play(items);
  }
  function setVoice(id: string) {
    const item = voices.find(entry => entry.voiceId === id);
    if (!cue || !item) return;
    player.stop();
    setPanel(null);
    void save(current => ({ ...current, voices: { ...current.voices, [cue.speakerId]: { id, name: item.name } } }));
  }
  function preview(voiceId: string, signal: AbortSignal) {
    const item = voices.find(entry => entry.voiceId === voiceId);
    return item ? previewBailianVoice(projectId, item, samples.current, signal) : Promise.resolve(null);
  }
  function settings(item: BoardLine) {
    const saved = draft.cues[item.key];
    const selected = voices.find(entry => entry.voiceId === draft.voices[item.speakerId]?.id);
    return { voiceId: selected?.voiceId ?? "", voiceName: selected?.name, speed: saved?.speed ?? 1,
      instruction: saved?.instruction ?? item.delivery,
      hasAudio: Boolean(playable(item) || saved?.takes?.A || saved?.takes?.B), full: Boolean(saved?.takes?.A && saved.takes.B) };
  }
  async function add(item: BoardLine, blob: Blob, imported = false) {
    const options = settings(item);
    const take = await inspectRecording(blob, imported ? "导入录音" : options.voiceName ?? "", imported ? 1 : options.speed);
    const slot = latest.current.cues[item.key]?.takes?.A ? "B" : "A";
    await update(item.key, previous => putRecording(previous, take));
    if (selectedRow.current?.dataset.cue === item.key) setChoice(slot);
  }
  async function importTake(file?: File) {
    if (!cue || !file) return;
    setImporting(true);
    player.stop();
    try { await add(cue, file, true); }
    catch (e) { setMessage(e instanceof Error ? e.message : "无法导入录音"); }
    finally { setImporting(false); }
  }
  async function exportPlan() {
    if (!selected || !board) return;
    setExporting(true);
    try {
      const currentVoices: DubbingDraft["voices"] = {};
      for (const [actor, saved] of Object.entries(draft.voices)) {
        const current = voices.find(entry => entry.voiceId === saved.id);
        if (current) currentVoices[actor] = { id: saved.id, name: current.name };
      }
      const blob = await buildDubbingArchive(board.title, selected.episodeNo, cues, { ...draft, voices: currentVoices });
      download(blob, board.title + "-第" + selected.episodeNo + "集-配音方案.zip");
    } catch (e) { setMessage(e instanceof Error ? e.message : "导出失败，请重试。"); }
    finally { setExporting(false); }
  }
  function copy() {
    if (!cue) return;
    const value = [cue.speakerName + "：" + cue.text, voice?.name, "语速 " + speed.toFixed(2) + "×", instruction].filter(Boolean).join("\n");
    void Promise.resolve().then(() => navigator.clipboard.writeText(value))
      .then(() => setMessage("已复制试音指令"), () => setMessage("剪贴板不可用，请手动复制。"));
  }
  const mediaTime = player.key && player.key !== "sample" ? player.time : 0;
  const episodes = new Map(board?.shots.map(shot => [shot.episodeId, shot]));
  return <CreatorShell navigationMode="top" workbenchHeader={<BoardHeader projectId={projectId} title={board?.title ?? "创作工作台"}
    view="dubbing" onView={onView} actions={<>
      <button className={base.secondary} disabled={!adopted.length && !player.key} onClick={() => listen(true)}><Icon name="headphone" />{player.key ? "停止试听" : "整集试听"}</button>
      <button aria-label="导出方案" className={base.primary} disabled={!cues.length || exporting || !catalog} onClick={exportPlan}>
        <Icon name="download" /><span>{exporting ? "导出中" : "导出方案"}</span></button>
    </>} />}>
    <main className={base.page} aria-label="配音工作台">
      {message && <p className={base.toast} role="status">{message}</p>}
      {savingError && <p className={s.warning} role="alert">{savingError}</p>}
      {error || issue ? <div className={base.empty} role="alert"><p>{error || issue}</p>
        <button className={base.secondary} onClick={issue ? () => setRetry(n => n + 1) : onRetry}>重新读取</button></div>
        : !board || (episode && !catalog) ? <p role="status">正在读取本集对白和录音…</p>
        : !cue ? <section className={base.empty}><h2>本集暂无对白</h2>
          {[...episodes.values()].map(shot => <button className={base.secondary} key={shot.episodeId}
            onClick={() => { setFilter(""); onShot(shot.shotRevisionId); }}>第 {shot.episodeNo} 集</button>)}
          <button className={base.primary} onClick={() => onView("shots")}>返回分镜</button></section>
        : <div className={s.grid}>
          <aside className={s.list} aria-label="本集对白">
            <div className={s.listHead}><div className={s.row}><h2>本集对白</h2>
              {episodes.size > 1 && <select aria-label="切换集数" value={episode} onChange={event => {
                const next = episodes.get(event.target.value);
                if (next) onShot(board.shots.find(shot => shot.episodeId === next.episodeId)?.shotRevisionId ?? next.shotRevisionId);
              }}>{[...episodes.values()].map(shot => <option value={shot.episodeId} key={shot.episodeId}>第 {shot.episodeNo} 集</option>)}</select>}
              <small>{cues.length} 句</small></div>
              <div className={s.filters}>{["", ...speakers].map(id => <button key={id} aria-pressed={filter === id}
                onClick={() => { setFilter(id); select(cues.find(item => !id || item.speakerId === id)); }}>
                {id ? actors.get(id)?.name : "全部"}</button>)}</div>
            </div>
            <div className={s.queue}>{filtered.map(item => <button type="button" key={item.key} ref={item === cue ? selectedRow : undefined}
              data-cue={item.key} aria-current={item === cue} onClick={() => select(item)} className={s.line}>
              <span>{padded(item.number)}</span><Avatar actor={actors.get(item.speakerId)} name={item.speakerName} />
              <span className={s.lineData}><span className={s.row}><strong>{item.speakerName}</strong>
                <small>{item.startMs != null ? timecode(item.startMs) : "镜头 " + padded(item.shot.ordinal)}</small>
                {item === cue && <Icon name="wave" size={18} />}</span><span title={item.text}>{item.text}</span></span>
            </button>)}</div>
            <div className={s.total}><div className={s.row}><span>已采用 {adopted.length} / {cues.length}</span><span>{percent}%</span></div>
              <progress value={percent} max={100} /></div>
          </aside>
          <section className={s.preview} aria-label="对白预览">
            <div className={base.frameHead}><h2>第 {cue.shot.episodeNo} 集 / 镜头 {padded(cue.shot.ordinal)}</h2><span>9:16</span>
              <button aria-label="放大预览" onClick={() => frame.current?.requestFullscreen?.().catch(() => setMessage("当前浏览器不支持全屏"))}><Icon name="expand" /></button>
            </div>
            <div className={s.frame} ref={frame}>
              {cue.shot.imageAssetId && cue.shot.imageAssetId !== failedImage
                ? <img key={cue.shot.imageAssetId} alt={cue.shot.label} src={assetContentUrl(cue.shot.imageAssetId, cue.shot.imageStorage)}
                    onError={() => setFailedImage(cue.shot.imageAssetId ?? "")} />
                : <div className={base.placeholder}><Icon name="image" size={38} />{cue.shot.imageAssetId ? "图片暂不可用" : "暂无分镜图"}</div>}
              <strong>{cue.text}</strong>
              <input aria-label="录音播放进度" type="range" min="0" max="1" step="0.001" disabled={!player.duration || player.key === "sample"}
                value={player.key === "sample" || !player.duration ? 0 : mediaTime / player.duration} onChange={e => player.seek(Number(e.target.value))} />
            </div>
            <div className={s.player}>
              <button aria-label="上一句" disabled={index <= 0} onClick={() => select(filtered[index - 1])}><Icon name="left" /></button>
              <button className={base.play} aria-label={player.key ? "停止" : "播放本句"} onClick={() => listen(false)}><Icon name={player.key ? "pause" : "play"} /></button>
              <button aria-label="下一句" disabled={index + 1 === filtered.length} onClick={() => select(filtered[index + 1])}><Icon name="right" /></button>
              <span>{timecode((cue.startMs ?? 0) + mediaTime * 1000)}{durationMs != null && cue.startMs != null && " / " + timecode(durationMs).replace(/\.00$/, "")}</span>
              <Icon name="volume" size={18} /><input aria-label="音量" type="range" min="0" max="1" step="0.01" value={player.volume} onChange={e => player.adjust(Number(e.target.value))} />
            </div>
          </section>
          <section className={s.editor} aria-label="逐句调音">
            <div className={s.intro}>
              <div className={s.row}><h1><Icon name="mic" size={24} />配音工作台</h1><small>第 {cue.number} 句</small></div>
              <div className={s.role}>
                <Avatar key={cue.speakerId} actor={actors.get(cue.speakerId)} name={cue.speakerName} />
                {(cue.status === "unassigned" || !cue.speakerId || direction?.assigned) ? <select aria-label="分配说话角色" value={cue.speakerId} disabled={!writeable || Boolean(takes?.A || takes?.B)}
                  onChange={event => {
                    const assigned = actors.get(event.target.value);
                    if (assigned) {
                      setFilter("");
                      void update(cue.key, data => ({ ...data, assigned: { id: assigned.id, name: assigned.name } }));
                    }
                  }}>
                  {!cue.speakerId && <option value="">选择说话角色</option>}
                  {[...actors.values()].map(actor => <option value={actor.id} key={actor.id}>{actor.name}</option>)}
                </select> : <strong>{cue.speakerName}</strong>}
                {(cue.delivery || cue.shot.action.length <= 6) && <span>{cue.delivery || cue.shot.action}</span>}
                {playable(cue) && <button className={s.text} onClick={() => {
                  if (player.key === "original") player.stop();
                  else if (cue.assetId) player.play([{ key: "original", source: assetContentUrl(cue.assetId) }]);
                }}><Icon name={player.key === "original" ? "pause" : "play"} size={15} />原音</button>}
              </div>
              <div className={s.words}><strong>{cue.text}</strong>
                <a title="在原分镜编辑对白" aria-label="编辑本镜对白" href={"/projects/" + projectId + "?" + editorQuery?.toString()}><Icon name="edit" /></a>
              </div>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>百炼音色</h3>
                <button className={s.ai} disabled={!writeable || !cue.speakerId || !voices.length || recommendationOff}
                  title={recommendationOff ? "AI 推荐已关闭，可手动更换音色" : undefined}
                  onClick={() => { player.stop(); setPanel("ai"); }}><Icon name="spark" size={18} />AI 推荐</button>
                <label className={s.switcher}>更换音色<Icon name="right" size={15} />
                  <select aria-label="更换音色" value={voice?.voiceId ?? ""} disabled={!writeable || !cue.speakerId || !voices.length}
                    onChange={event => setVoice(event.target.value)}>
                    <option disabled value="">选择本集角色音色</option>
                    {voices.map(item => <option key={item.voiceId} value={item.voiceId}>{item.name} · {item.description}</option>)}
                  </select>
                </label>
              </div>
              <div className={s.voice}>
                <span><Icon name="wave" size={24} /></span>
                {voice ? <><strong>{voice.name}</strong><small>中文 · {voice.description}</small>
                  <button className={s.text} onClick={() => player.key === "sample" ? player.stop() :
                    void player.sample(signal => preview(voice.voiceId, signal))}>
                    <Icon name={player.key === "sample" ? "pause" : "play"} size={16} />{player.key === "sample" ? "停止试听" : "试听样音"}
                  </button></> : <span>{unavailable ?? (!cue.speakerId ? "请先选择说话角色" : "为" + cue.speakerName + "选择本集音色")}</span>}
              </div>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>表演指令</h3><small>{unavailable ? "仅保存在本机" : generationOff ? "一键配音已关闭" : "生成时发送至百炼"}</small>
                <button className={s.text} disabled={!writeable} onClick={() => void update(cue.key, data => ({ ...data, speed: 1, instruction: undefined }))}>
                  <Icon name="reset" size={18} />重置</button></div>
              <textarea aria-label="表演指令" maxLength={500} disabled={!writeable} placeholder="例如，压低声音，语气紧张，重读最后两个字" value={instruction}
                onChange={e => { const instruction = e.target.value; void update(cue.key, data => ({ ...data, instruction })); }} />
              <label className={s.rate}>语速<input type="range" min={voice?.speedMin ?? 0.7} max={voice?.speedMax ?? 1.4} step="0.01" aria-label="语速"
                disabled={!writeable} value={speed} onChange={e => { const speed = Number(e.target.value); void update(cue.key, data => ({ ...data, speed })); }} />
                <span>{speed.toFixed(2)}×</span></label>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>录音对比</h3>
                <input ref={input} type="file" hidden accept="audio/*" onChange={event => {
                  const file = event.target.files?.[0]; event.target.value = ""; void importTake(file);
                }} />
                <button className={s.text} disabled={!writeable || importing || Boolean(takes?.A && takes.B)} onClick={() => input.current?.click()}>
                  <Icon name="upload" size={18} />{importing ? "正在导入" : "导入录音"}</button></div>
              {slots.map(slot => {
                const take = takes?.[slot];
                const playing = player.key === cue.key && focus === slot;
                if (!take) return <div key={slot} className={s.blank}><b>{slot} 版</b>等待生成或导入录音</div>;
                return <div key={slot} className={s.take} data-focus={focus === slot}>
                  <button aria-label={(playing ? "停止" : "播放") + slot + "版"} className={s.round} onClick={() => {
                    setChoice(slot);
                    if (playing) player.stop();
                    else player.play([{ key: cue.key, source: take.blob }]);
                  }}><Icon name={playing ? "pause" : "play"} size={17} /></button>
                  <label title={take.voiceName + " " + take.speed.toFixed(2) + "×"}>
                    <b>{slot} 版</b>
                    <span className={s.peaks} aria-hidden="true">{take.peaks.map((value, i) => <i key={i} style={{ height: 3 + 26 * value }} />)}</span>
                    <span>{(take.durationMs / 1000).toFixed(2)} 秒</span>
                    <input type="radio" name="candidate" aria-label={slot + " 版"} checked={focus === slot}
                      onChange={() => { player.stop(); setChoice(slot); }} />
                  </label>
                </div>;
              })}
              <div className={s.tools}><small>{direction?.selected ? "已采用 " + direction.selected + " 版 · " : ""}仅存此浏览器</small>
                {activeRecording && focus && <>
                  <Download blob={activeRecording.blob} name={padded(cue.number) + "-" + focus + "." +
                    (activeRecording.blob.type.split("/")[1]?.replace("x-", "").replace("mpeg", "mp3").replace("mp4", "m4a") ?? "wav")} />
                  <button aria-label={"移除 " + focus + " 版"} onClick={() => {
                    if (!window.confirm("移除本机第 " + cue.number + " 句的 " + focus + " 版录音？此操作无法撤销。")) return;
                    player.stop();
                    setChoice(undefined);
                    void update(cue.key, data => {
                      const remaining = { ...data.takes };
                      delete remaining[focus];
                      return { ...data, takes: remaining, selected: data.selected === focus ? undefined : data.selected };
                    });
                  }}>移除 {focus} 版</button>
                </>}
              </div>
            </div>
            <div className={s.actions}>
              <button className={base.secondary} onClick={copy}><Icon name="copy" size={18} /><span>复制<span className={s.longCopy}>试音</span>指令</span></button>
              <button className={base.secondary} disabled={!writeable || !focus || direction?.selected === focus}
                onClick={() => { if (focus) void update(cue.key, data => ({ ...data, selected: focus })); }}>
                <Icon name="check" size={18} />{focus ? (direction?.selected === focus ? "已采用 " : "采用 ") + focus + " 版" : "采用录音"}</button>
              <button className={base.primary} disabled={!writeable || importing || generationOff} onClick={() => { player.stop(); setPanel("generate"); }}>
                <Icon name="mic" size={18} />一键配音</button>
            </div>
          </section>
          {panel === "ai" && catalog?.recommendationEnabled && <VoiceRecommendation projectId={projectId} line={cue} lines={cues} shots={shots} voices={voices}
            currentVoiceId={voice?.voiceId} instruction={instruction} speed={speed} onChoose={setVoice} onClose={() => setPanel(null)}
            onPreview={preview} />}
          {panel === "generate" && <DubbingGenerate projectId={projectId} line={cue} lines={cues} available={Boolean(catalog?.generationEnabled && writeable)}
            note={savingError || unavailable} settings={settings} onGenerated={add} onClose={() => setPanel(null)} />}
        </div>}
    </main>
  </CreatorShell>;
}
