"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { boundActor, castingClient, castingPhoto, statusNames, type CastingActor, type CastingGrant, type CastingView } from "../lib/casting-client";
import { useModalKeyboard } from "../lib/modal-keyboard";
import { CastingRegistration, photoLabels } from "./casting-registration";
import { FilmUploadIcon } from "./film-icons";
import { BoardIcon } from "./board-navigation";
import styles from "./casting-workspace.module.css";

export type CastingLibraryProps = {
  projectId: string; projectTitle: string; runId: string; episodeNo: number;
  character: { id: string; name: string };
  shots: { id: string; number: number; description: string; thumb?: string }[];
  onClose: () => void; onChanged: () => void;
};

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalKeyboard(true, ref, onClose);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.querySelector("button")?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  return <div className={styles.overlay}>
    <div className={styles.modal} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
      <div className={styles.row}><h2>{title}</h2>
        <button className="ui-button ui-button-secondary" type="button" onClick={onClose} aria-label="关闭"><BoardIcon name="close" /></button>
      </div>
      {children}
    </div>
  </div>;
}

function Proof({ grant, revoke, busy }: { grant: CastingGrant; revoke: () => void; busy: boolean }) {
  return <section className={styles.proofPanel}>
    <div className={styles.row}>
      <b>{statusNames[grant.status]} · {grant.expiresOn} 到期</b>
      {["pending", "approved"].includes(grant.status) &&
        <button type="button" disabled={busy} className={styles.text} onClick={revoke}>撤销授权</button>}
    </div>
    <div className={styles.row}>
      <a target="_blank" rel="noreferrer" className={styles.text} href={castingPhoto(grant.portraitProofId)}>查看肖像授权 ↗</a>
      <a target="_blank" rel="noreferrer" className={styles.text} href={castingPhoto(grant.photoProofId)}>查看照片许可 ↗</a>
    </div>
    {grant.reason && <p className={styles.muted}>{grant.reason}</p>}
  </section>;
}

export function CastingLibrary(props: CastingLibraryProps) {
  return <Library key={JSON.stringify([props.projectId, props.runId, props.character.id])} {...props} />;
}

function Library({ projectId, projectTitle, runId, episodeNo, character, shots, onClose, onChanged }: CastingLibraryProps) {
  const [data, setData] = useState<CastingView | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<{ actorId: string; grantId?: string }>();
  const [photoIndex, setPhotoIndex] = useState(0);
  const [useReference, setUseReference] = useState(true);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<"proofs" | "photos" | "scope" | null>(null);
  const [register, setRegister] = useState<CastingActor | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let live = true;
    setError("");
    setData(null);
    castingClient.read(projectId).then(view => { if (live) setData(view); }).catch(e => {
      if (live) setError(e.message);
    });
    return () => { live = false; };
  }, [projectId, refresh]);

  const assigned = data?.bindings.find(b => b.writingRunId === runId && b.characterId === character.id);
  const bound = data && boundActor(data, runId, character.id);
  const actor = data?.actors.find(a => a.id === selection?.actorId) ?? bound?.actor ?? data?.actors[0];
  const grants = data?.grants.filter(g => g.actorId === actor?.id && g.projectId === projectId) ?? [];
  const grant = grants.find(g => g.id === selection?.grantId)
    ?? grants.find(g => g.id === assigned?.grantId) ?? grants.find(g => g.status === "approved") ?? grants[0];
  const approved = grant?.status === "approved" && grant.uses.includes("image");
  const boundHere = !!grant && assigned?.grantId === grant.id;
  const activePhoto = actor?.photoIds[photoIndex] ?? actor?.photoIds[0];
  const matches = data?.actors.filter(a => a.name.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const refreshList = () => { setRefresh(r => r + 1); };
  function start(actor?: CastingActor) {
    setDialog(null); setError(""); setNotice(""); setRegister(actor ?? "new");
  }
  function choose(actorId: string, grantId?: string) {
    setSelection({ actorId, grantId }); setUseReference(true); setPhotoIndex(0); setNotice(""); setError("");
  }
  async function mutate(change: () => Promise<{ ok: true }>, close: boolean) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true); setError(""); setNotice(""); setDialog(null);
    try {
      await change();
      onChanged();
      if (close) onClose();
      else { setNotice("授权已撤销，关联画面受限。"); refreshList(); }
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作未确认，请刷新核对。");
    } finally { lock.current = false; setBusy(false); }
  }
  function bind(next: string | null) {
    if (!next && !assigned) { onClose(); return; }
    if (assigned && !window.confirm((next ? "更换" : "解除") + character.name + "的演员绑定？将应用到这版编剧稿中该角色的所有出场镜头，保留已采用的画面。")) return;
    void mutate(() => castingClient.bind(projectId, {
      writingRunId: runId, characterId: character.id, grantId: next, expectedGrantId: assigned?.grantId ?? null,
    }), true);
  }

  if (register) return <CastingRegistration actor={register === "new" ? undefined : register} projectId={projectId}
    projectTitle={projectTitle} character={character.name} onCancel={() => setRegister(null)}
    onSubmitted={(actorId, grantId) => {
      setRegister(null); choose(actorId, grantId); setQuery(""); setNotice("申请已提交。审核通过后可绑定到角色。");
      refreshList(); onChanged();
    }} />;

  const message = error ? <div role="alert" className={"ui-notice " + styles.row}>{error}
    <button type="button" className="ui-button ui-button-secondary" onClick={refreshList}>重新读取</button></div>
    : notice && <p role="status" className="ui-notice">{notice}</p>;
  if (!data) return <div className={styles.wrap}>{message || <p role="status">正在读取私有演员库…</p>}</div>;
  const grantStatus = grant ? statusNames[grant.status] : "待登记";
  return <div className={styles.wrap}>
    <div className={styles.title}><h1>为{character.name}指定演员</h1>
      <span>第 {episodeNo} 集 · 关联 {shots.length} 镜</span>
      <div className={styles.actions}>
        <button className={useReference ? styles.active : "ui-button ui-button-secondary"} type="button" aria-pressed={useReference}
          onClick={() => { setUseReference(true); document.getElementById("casting-search")?.focus(); }} disabled={busy}>指定人物</button>
        <button type="button" className={useReference ? "ui-button ui-button-secondary" : styles.active} aria-pressed={!useReference}
          onClick={() => setUseReference(false)} disabled={busy}>AI 原创</button>
      </div>
    </div>
    {message}
    <div className={styles.mobileTabs}>
      <button type="button" onClick={() => start()}>上传照片</button>
      <strong>从演员库选择</strong>
    </div>
    <div className={styles.grid}>
      <section className={styles.panel}>
        <div className={styles.row}><h2>我的演员库</h2><span className={styles.muted}>私有</span></div>
        <button type="button" className={styles.upload} onClick={() => start()} disabled={busy}><FilmUploadIcon size={19} />上传指定照片</button>
        <input id="casting-search" type="search" className={styles.search} placeholder="搜索我的演员库" aria-label="搜索演员" value={query} onChange={e => setQuery(e.target.value)} />
        <div className={styles.actors}>{matches.map(person =>
          <button key={person.id} type="button" disabled={busy} aria-pressed={person.id === actor?.id} onClick={() => {
            choose(person.id);
          }}>
            {person.photoIds[0] && <img alt="" src={castingPhoto(person.photoIds[0])} />}
            <span>{person.name}</span>{person.id === bound?.actor.id && <small>当前绑定</small>}
          </button>)}</div>
        {!matches.length && <p className={styles.muted}>{data.actors.length ? "没有匹配的演员。" : "暂无演员，请上传已获许可的照片。"}</p>}
        <p className={styles.private}>演员库仅自己可见</p>
      </section>
      <section className={styles.panel}>
        {actor && activePhoto ? <>
          <div className={styles.row}><h2>{actor.name}</h2><small className={approved ? styles.good : styles.caution}>{grantStatus}</small><button type="button" className="ui-button ui-button-secondary"
            onClick={() => setDialog("photos")}>管理照片</button></div>
          <img className={styles.portrait} alt={actor.name + "定妆照"} src={castingPhoto(activePhoto)} />
          <div className={styles.photos}>{actor.photoIds.map((id, i) =>
            <button type="button" key={id} aria-pressed={activePhoto === id} onClick={() => setPhotoIndex(i)}>
              <img src={castingPhoto(id)} alt="" />{i === 0 ? "正面 · 主图" : i === 1 ? "四分之三侧面" : "侧面"}</button>)}</div>
          <div className={styles.lock}>
            <div className={styles.row}><b>锁定人物外貌</b>
              <button type="button" role="switch" aria-label="锁定人物外貌" aria-checked={useReference} className={styles.switch}
                disabled={busy} onClick={() => setUseReference(!useReference)}><span /></button>
            </div>
            <p className={styles.muted}>{useReference ? "绑定后引用人物照。服装和发型可按场次调整。" : "改用 AI 原创后，后续生成不再引用演员照片。"}</p>
          </div>
        </> : <><h2>人物参考照</h2><p className={styles.notice}>选择演员后，可在这里切换不同角度的照片。</p></>}
      </section>
      <section className={styles.panel}>
        <div className={styles.row}><h2>使用授权</h2>
          {grant && <button type="button" className={styles.text} onClick={() => setDialog("proofs")}>查看凭证</button>}
        </div>
        <div className={styles.section}>
          {["演员肖像授权", "照片使用许可"].map(label => <div key={label} className={styles.row + " " + styles.desktop}>
            <span className={styles.muted}>{label}</span>
            <b className={approved ? styles.good : styles.caution}>{approved && "✓ "}{grantStatus}</b>
          </div>)}
          {grants.length > 1 && <label className={styles.row}>切换授权<select value={grant?.id} disabled={busy}
            onChange={e => actor && choose(actor.id, e.target.value)}>
            {grants.map((g, index) => <option key={g.id} value={g.id}>{index + 1} · {statusNames[g.status]} · {g.expiresOn}</option>)}
          </select></label>}
          <dl className={styles.summary}>
            <div><dt>适用作品</dt><dd>《{projectTitle}》</dd></div>
            <div><dt>{approved ? "允许用途" : "申请用途"}</dt><dd>{grant?.uses.map(u => ({ image: "AI 分镜", video: "视频", commercial: "商业发行" })[u]).join("、") || "—"}</dd></div>
            <div><dt>有效期至</dt><dd>{grant?.expiresOn ?? "—"}</dd></div>
            <div><dt>其他作品</dt><dd>需另行授权</dd></div>
          </dl>
          {grant?.reason && <p className={styles.notice}>{grant.reason}</p>}
          {!approved && actor && <div className={styles.row}>
            <button type="button" className={styles.text} onClick={refreshList}>刷新审核状态</button>
            {grant?.status !== "pending" && <button type="button" className={styles.text} onClick={() => start(actor)}>登记使用授权</button>}
          </div>}
        </div>
        <div className={styles.section}>
          <div className={styles.row + " " + styles.desktop}><h2>绑定到角色</h2>
            <button type="button" className={styles.text} onClick={() => setDialog("scope")}>查看范围</button></div>
          <div className={styles.character}><h2>{character.name}</h2><span>第 {episodeNo} 集 · {shots.length} 镜</span></div>
          <div className={styles.shots}>{shots.map(s => <figure key={s.id}>
            {s.thumb ? <img src={s.thumb} alt="" /> : <span>待生成</span>}
            <figcaption title={s.description}>{String(s.number).padStart(2, "0")} {s.description}</figcaption>
          </figure>)}</div>
          <p className={styles.muted}><span className={styles.mobile}>本集关联 {shots.length} 镜。</span>用于本版编剧稿的后续生成，保留已采用的画面。</p>
        </div>
        <button type="button" className={"ui-button ui-button-primary " + styles.bind} disabled={busy || (useReference && (!approved || boundHere))}
          onClick={() => useReference ? grant && bind(grant.id) : bind(null)}>
          {(approved || !useReference) && <BoardIcon name="check" />}
          {!useReference ? (assigned ? "解除绑定，改用 AI 原创" : "返回使用 AI 原创") : approved ? (boundHere ? "已绑定到" : "确认绑定到") + character.name : grantStatus + "，暂不能绑定"}
        </button>
      </section>
    </div>
    {dialog && <Dialog title={{ proofs: "使用凭证", photos: "管理照片", scope: "适用范围" }[dialog]} onClose={() => setDialog(null)}>
      {dialog === "photos" && actor && <>
        <div className={styles.photos}>{actor.photoIds.map((p, i) => <a href={castingPhoto(p)} target="_blank" rel="noreferrer" key={p}>
          <img src={castingPhoto(p)} alt={photoLabels[i]} />{photoLabels[i]} ↗</a>)}</div>
        <p>更换照片将建立新档案，需重新审核。当前档案和已采用画面不变。</p>
        <button type="button" className="ui-button ui-button-primary" onClick={() => start()}>上传新版照片</button>
      </>}
      {dialog === "scope" && <>
        <p>绑定适用于《{projectTitle}》这版编剧稿中所有引用{character.name}的镜头。生成前请逐镜核对人物参考。</p>
        {shots.map(s => <p key={s.id}>第 {episodeNo} 集 · 镜头 {s.number} {s.description}</p>)}
      </>}
      {dialog === "proofs" && actor && <>
        {grants.map(g => <Proof key={g.id} grant={g} busy={busy} revoke={() => {
          if (window.confirm("撤销本作品的这份授权？关联镜头的后续使用和导出将受限。")) {
            void mutate(() => castingClient.revoke(projectId, g.id), false);
          }
        }} />)}
        <button type="button" className="ui-button ui-button-primary" onClick={() => start(actor)}>补充授权</button>
      </>}
    </Dialog>}
  </div>;
}
