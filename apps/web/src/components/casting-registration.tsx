"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { castingClient, castingFileError, castingPhoto, useNames, type CastingActor, type CastingUse } from "../lib/casting-client";
import styles from "./casting-workspace.module.css";

export const photoLabels = ["正面主图", "斜侧面", "侧面"];
const proofLabels = ["演员肖像授权", "照片使用许可"];
function Selection({ label, onChange, children, disabled, className }: {
  label: string; onChange: (file: File) => void; children: ReactNode; disabled?: boolean; className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input hidden type="file" accept="image/jpeg,image/png" aria-label={label} ref={input} disabled={disabled}
      onChange={e => { const file = e.target.files?.[0]; if (file) onChange(file); e.target.value = ""; }} />
    <button type="button" className={className ?? styles.text} aria-label={label} disabled={disabled}
      onClick={() => input.current?.click()}>{children}</button>
  </>;
}

function Preview({ file, alt }: { file: File; alt: string }) {
  const [url, set] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(file);
    set(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url ? <img src={url} alt={alt} /> : null;
}

export function CastingRegistration({ actor, projectId, projectTitle, character, onCancel, onSubmitted }: {
  actor?: CastingActor; projectId: string; projectTitle: string; character: string;
  onCancel: () => void; onSubmitted: (actorId: string, grantId: string) => void;
}) {
  const [photos, setPhotos] = useState<File[]>([]);
  const [proofs, setProofs] = useState<File[]>([]);
  const [name, setName] = useState(actor?.name ?? "");
  const [uses, setUses] = useState<CastingUse[]>(["image"]);
  const [expiry, setExpiry] = useState("");
  const [consent, setConsent] = useState(false);
  const [details, setDetails] = useState(!!actor);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const uploads = useRef({ photo: new WeakMap<File, string>(), proof: new WeakMap<File, string>() });
  const sending = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !!(photos.length || proofs.some(Boolean) || expiry || consent || name !== (actor?.name ?? ""));
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function cancel() {
    if (!dirty || window.confirm("放弃尚未提交的照片和授权资料？")) onCancel();
  }
  function step(next: boolean) {
    setDetails(next);
    setError("");
    form.current?.scrollIntoView?.({ block: "start" });
  }
  function select(kind: "photo" | "proof", index: number, file: File) {
    const problem = castingFileError(file);
    setError(problem);
    if (problem) return;
    const files = [...(kind === "photo" ? photos : proofs)];
    files[index] = file;
    if (kind === "photo") setPhotos(files); else setProofs(files);
    setConsent(false);
  }

  async function upload(file: File, kind: "photo" | "proof") {
    const cache = uploads.current[kind];
    const existing = cache.get(file);
    if (existing) return existing;
    const { id } = await castingClient.upload(file, kind);
    if (!id) throw new Error("上传未确认，请重新核对。");
    cache.set(file, id);
    return id;
  }

  async function submit() {
    if (sending.current) return;
    if (!actor && !photos[0]) { setDetails(false); setError("请先添加正面主图。"); return; }
    if (!name.trim() || !proofs[0] || !proofs[1] || !expiry || !consent) {
      setError("请填写演员名称、两项凭证和有效期，并确认授权范围。"); return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const photoIds: string[] = [];
      for (const photo of photos) photoIds.push(await upload(photo, "photo"));
      const portraitProofId = await upload(proofs[0], "proof");
      const photoProofId = await upload(proofs[1], "proof");
      const result = await castingClient.submit(projectId, {
        ...(actor ? { actorId: actor.id } : { name: name.trim(), photoIds }), portraitProofId, photoProofId, uses,
        expiresOn: expiry, explicitConsent: true,
      });
      onSubmitted(result.actorId, result.grantId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交未确认，请刷新后核对。");
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }
  const primary = actor?.photoIds[0];
  const photo = primary ? <img src={castingPhoto(primary)} alt="正面主图" />
    : photos[0] ? <Preview file={photos[0]} alt="正面主图" /> : null;
  return <form className={styles.registration} ref={form} onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className={styles.title}><h1 className={styles.desktop}>{actor ? "补充使用授权" : "添加指定演员"}</h1>
      <span className={styles.desktop}>{projectTitle} · {character}</span>
      <h1 className={styles.mobile}>{details ? "登记使用授权" : "为" + character + "指定演员"}</h1>
      {details && <button type="button" className={styles.mobile} onClick={() => actor ? cancel() : step(false)} disabled={busy}>
        {actor ? "取消" : "返回照片"}</button>}
    </div>
    {error && <p className="ui-notice" role="alert">{error}</p>}
    <fieldset disabled={busy} className={styles.formGrid} data-step={details ? "rights" : "photos"}>
      <section className={styles.panel}>
        <div className={styles.row}><h2 className={styles.desktop}>照片与演员资料</h2>
          <strong className={styles.mobile}>上传照片</strong>
          <button className="ui-button ui-button-secondary" type="button" onClick={cancel}>从演员库选择</button>
        </div>
        <div className={styles.primaryPhoto}>{photo ??
          <Selection label="正面主图" onChange={file => select("photo", 0, file)} className={styles.placeholder}>＋ 添加正面主图</Selection>}
        </div>
        <div className={styles.row}><b>正面主图</b>
          {photos[0] && <Selection label="更换正面主图" onChange={file => select("photo", 0, file)}>更换</Selection>}
        </div>
        <div className={styles.formPhotos}>{actor ? actor.photoIds.slice(1).map((p, i) =>
          <img key={p} src={castingPhoto(p)} alt={photoLabels[i + 1]} />) : [1, 2].map(i => <div key={i}>
          <Selection label={photoLabels[i]!} disabled={!photos[i - 1]} className={styles.placeholder}
            onChange={file => select("photo", i, file)}>{photos[i] ? <Preview file={photos[i]!} alt={photoLabels[i]!} /> : "＋"}</Selection>
          <small>{photos[i] ? photoLabels[i] : "添加" + photoLabels[i] + "照"}</small>
          {photos[i] && !photos[i + 1] && <button type="button" className={styles.text} onClick={() => {
            setPhotos(photos.slice(0, i)); setConsent(false);
          }}>移除</button>}
        </div>)}</div>
        <p className={styles.muted}>{actor ? "补充授权沿用原照片。更换照片请新建档案。" : "正面照必填，其他角度选填。"}<br />
          JPG / PNG，每张不超过 4 MiB，宽高不超过 4096 像素。</p>
        {!actor && <p className={styles.private}>{busy ? "正在提交" : "提交审核前仅在本机预览"}</p>}
        <button type="button" className={"ui-button ui-button-primary " + styles.mobile} disabled={!photos[0]} onClick={() => step(true)}>下一步，填写授权</button>
      </section>
      <section className={styles.panel}>
        <h2 className={styles.desktop}>登记使用授权</h2>
        <label className={styles.actorName}><span className={styles.mobile}>{photo}</span>
          <strong>演员名称<span className={styles.mobile}> · 《{projectTitle}》</span></strong>
          <input type="text" aria-label="演员名称" value={name} maxLength={64} disabled={!!actor} required placeholder="填写姓名或代号"
            onChange={e => { setName(e.target.value); setConsent(false); }} />
        </label>
        <div className={styles.section}>
          <div className={styles.row}><h3>授权凭证</h3><span className={styles.muted}>JPG / PNG，每份不超过 4 MiB</span></div>
          <div className={styles.proofs}>{proofLabels.map((label, i) => <div className={styles.row} key={label}>
            <div><b>{label}</b>{proofs[i] && <small className={styles.muted}>{proofs[i]!.name}</small>}</div>
            <Selection label={label} onChange={file => select("proof", i, file)}>{proofs[i] ? "更换" : "添加"}</Selection>
          </div>)}</div>
          {proofs[0] && (!proofs[1] || proofs[0] === proofs[1]) && <label className={styles.check}><input type="checkbox" checked={proofs[0] === proofs[1]} onChange={e => {
            setProofs(e.target.checked ? [proofs[0]!, proofs[0]!] : [proofs[0]!]); setConsent(false);
          }} />两项许可在同一份文件中</label>}
        </div>
        <div className={styles.section}><h3>授权用途</h3>
          <div className={styles.uses}>{(Object.keys(useNames) as CastingUse[]).map(use =>
            <label className={styles.check} key={use}><input type="checkbox" checked={uses.includes(use)} disabled={use === "image"}
              onChange={e => { setUses(e.target.checked ? [...uses, use] : uses.filter(u => u !== use)); setConsent(false); }} />
              {useNames[use]}</label>)}</div>
        </div>
        <div className={styles.section}>
          <div className={styles.row + " " + styles.desktop}>适用作品<span>《{projectTitle}》</span></div>
          <label className={styles.row}>有效期至<input type="date" min={new Intl.DateTimeFormat("sv-SE",{ timeZone: "Asia/Shanghai" }).format(new Date())} required value={expiry}
            onChange={e => { setExpiry(e.target.value); setConsent(false); }} /></label>
        </div>
        <p className={styles.notice}>照片与凭证将保存至私有库，仅本人和授权审核员可查看。核验通过并绑定后，生成时仅向阿里云百炼（北京）发送适用照片或分镜图及提示词，不发送凭证。</p>
        <label className={styles.check}><input type="checkbox" required checked={consent} onChange={e => setConsent(e.target.checked)} />
          我已取得演员对上述处理的单独同意和相应的照片使用许可。</label>
        <div className={styles.actions}>
          <button type="button" className="ui-button ui-button-secondary" onClick={cancel}>取消</button>
          <button type="submit" className="ui-button ui-button-primary" disabled={busy || !consent || !proofs[0] || !proofs[1] || !expiry || !name.trim() || !photo}>{busy ? "提交中…" : "提交审核"}</button>
        </div>
      </section>
    </fieldset>
  </form>;
}
