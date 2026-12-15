"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { castList, loadLibrary, loadProfile, type LibraryData, type LibraryEpisode } from "../lib/board-library";
import { playable, type BoardShot, type CreatorBoard } from "../lib/creator-board";
import { BoardIcon } from "./board-navigation";
import styles from "./board-library.module.css";

interface Props {
  projectId: string;
  view: "script" | "cast";
  board: CreatorBoard | null;
  selected: BoardShot | null;
  onShot: (shotRevisionId: string) => void;
  onVoice: (shotRevisionId: string, speakerId: string) => void;
}

type Role = ReturnType<typeof castList>[number];
const number = (n: number) => String(n).padStart(2, "0");

export function BoardLibrary(props: Props) {
  const [refresh, setRefresh] = useState(0);
  return <Library key={`${props.projectId}:${props.view}:${refresh}`} {...props} retry={() => setRefresh(value => value + 1)} />;
}

function Library({ retry, ...props }: Props & { retry: () => void }) {
  const { projectId, view } = props;
  const [data, setData] = useState<LibraryData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadLibrary(projectId, view === "cast", signal).then(result => {
      if (!signal.aborted) setData(result);
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, view]);

  const retryButton = <button type="button" className={styles.button} onClick={retry}>重新读取</button>;
  const label = view === "cast" ? "角色资料" : "剧本";
  if (failed) return <div className={styles.notice} role="alert">{label}暂时无法读取。{retryButton}</div>;
  if (!data) return <div className={styles.notice} role="status">正在读取{label}…</div>;
  const path = `/projects/${encodeURIComponent(projectId)}`;
  return <>
    {data.warnings.length > 0 && <div role="alert" className={styles.notice}>{data.warnings.join("，")}。{retryButton}</div>}
    <div className={styles.columns}>
      {view === "script" ? <Scripts {...props} episodes={data.episodes} path={path} />
        : <Cast {...props} data={data} path={path} retry={retry} />}
    </div>
  </>;
}

function Panel({ title, action, children }: { title: string; action: ReactNode; children: ReactNode }) {
  return <section className={styles.panel} aria-label={title}>
    <div className={styles.header}><h2>{title}</h2>{action}</div>
    {children}
  </section>;
}

function Scripts({ episodes, path, board, selected, onShot }: Props & { episodes: LibraryEpisode[]; path: string }) {
  const [choice, setChoice] = useState<string>();
  const sections = useRef<Array<HTMLElement | null>>([]);
  const current = episodes.find(item => item.id === (choice ?? selected?.episodeId)) ?? episodes[0];
  if (!current) return <div className={styles.notice}>还没有分集。<a className={styles.button} href={`${path}/script`}>编写剧本</a></div>;
  const shots = board?.shots.filter(shot => shot.episodeId === current.id) ?? [];
  // Legacy and long-series scripts have a plain editor. Structured short scripts use the workbench.
  const edit = current.legacy || current.episodeNo > 6 ? `${path}?focus=script&episode=${current.episodeNo}` : `${path}/script?episode=${current.episodeNo}`;
  const hasText = current.scenes.length > 0 || Boolean(current.text?.trim());
  const jump = (index: number) => {
    const section = sections.current[index];
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: "start" });
  };
  return <>
    <Panel title="分集目录" action={<small>共 {episodes.length} 集</small>}>
      <div className={styles.list}>
        {episodes.map(item => <button className={`${styles.row} ${styles.episode}`} key={item.id} type="button" aria-pressed={item === current} onClick={() => setChoice(item.id)}>
          <span className={styles.number}>{number(item.episodeNo)}</span>
          <span><strong>{item.title || `第 ${item.episodeNo} 集`}</strong>
            <small>{item.scenes.length > 0 && `${item.scenes.length} 场 · `}{item.draftUrl ? "自动创作稿" : item.status}</small>
          </span>
        </button>)}
      </div>
      {current.scenes.length > 0 && <div className={styles.index}>
        <h3>场次</h3>
        {current.scenes.map((scene, i) => <button type="button" key={i} onClick={() => jump(i)}>
          <span>{number(i + 1)}</span>{scene.title}
        </button>)}
      </div>}
    </Panel>
    <Panel key={current.id} title="剧本正文" action={current.draftUrl
      ? <a className={styles.button} href={`${current.draftUrl}#auto-episodes-title`}>查看创作稿</a>
      : <a className={styles.button} href={edit}>{hasText ? "编辑与审核" : "编写剧本"}</a>}>
      <article className={styles.reading}>
        <h3>第 {current.episodeNo} 集{current.title && ` · ${current.title}`}</h3>
        <small>{current.status}{current.reviewStory && <a className={styles.review} href={`${path}/create?step=story`}>审核故事</a>}</small>
        {!hasText && <p className={styles.empty}>这集还没有可读的正文。</p>}
        {current.text?.trim() && <p>{current.text.trim()}</p>}
        {current.scenes.map((scene, index) => <section className={styles.scene} key={index} tabIndex={-1}
          ref={node => { sections.current[index] = node; }}>
          <h4><span>场 {number(index + 1)}</span>{scene.title}</h4>
          {scene.text.trim().split("\n").map((text, i) => text.startsWith("出场：") || text.startsWith("【声音】")
            ? <small key={i}>{text}</small> : <p key={i}>{current.draftUrl ? text.replace(/^△ /u, "") : text}</p>)}
          {scene.notes && <details><summary>镜头设计与素材</summary><p>{scene.notes.trim()}</p></details>}
        </section>)}
        {current.end && <p className={styles.end}>{current.end}</p>}
      </article>
    </Panel>
    <Shots key={`shots-${current.id}`} shots={shots} selected={selected} onShot={onShot} loaded={!!board}>
      {current.draftUrl && shots.length > 0 && <small>已保存的分镜，未与本稿同步。</small>}
    </Shots>
  </>;
}

function Cast({ projectId, path, data, board, selected, onShot, onVoice, retry }:
  Props & { path: string; data: LibraryData; retry: () => void }) {
  const roles = useMemo(() => castList(data, board?.shots ?? []), [data, board]);
  const [choice, setChoice] = useState<string>();
  const activeId = choice ?? selected?.lines.find(line => line.speakerId)?.speakerId ?? selected?.characterOptions?.[0]?.id;
  const role = roles.find(item => item.id === activeId) ?? roles[0];
  const edit = `${path}?focus=character`;
  if (!role) return <div className={styles.notice}>还没有角色资料。<a className={styles.button} href={edit}>添加角色</a></div>;
  const sample = role.lines.find(line => line.shotRevisionId === selected?.shotRevisionId && playable(line)) ?? role.lines.find(playable);
  const voice = board?.voiceNames?.[role.id] ?? board?.voices.find(item =>
    role.lines.some(line => line.catalogVoiceId === item.catalogVoiceId))?.name;
  const source = { story: "剧本设定", project: "已保存角色", auto: "自动创作稿", shot: "分镜角色" }[role.source];
  const fromAuto = role.source === "auto" && data.runUrl;
  const url = fromAuto ? `${data.runUrl}#auto-bible-title` : role.source === "story" ? `${path}/script`
    : role.source === "project" || role.source === "shot" ? `${edit}&character=${encodeURIComponent(role.id)}` : edit;
  return <>
    <Panel title="角色列表" action={<small>共 {roles.length} 人</small>}>
      <div className={styles.list}>
        {roles.map(person => <button key={person.id} className={styles.row} type="button" aria-pressed={person === role}
          onClick={() => setChoice(person.id)}>
          <span aria-hidden="true" className={styles.avatar}>{Array.from(person.name)[0]}</span>
          <span><strong>{person.name}</strong><small>{person.shots.length} 个镜头 · {person.lines.length} 句台词</small></span>
        </button>)}
      </div>
    </Panel>
    <Panel key={role.id} title="角色资料" action={<a className={styles.button} href={url}>
      {fromAuto ? "查看设定" : role.source === "story" ? "编辑设定" : "编辑角色"}
    </a>}>
      <div className={styles.identity}>
        <span aria-hidden="true" className={styles.avatar}>{Array.from(role.name)[0]}</span>
        <div><h3>{role.name}</h3><small>{[role.fields.身份, source].filter(Boolean).join(" · ")}</small></div>
      </div>
      {role.revisionId ? <SavedProfile key={role.revisionId} projectId={projectId} id={role.id} revisionId={role.revisionId} retry={retry} />
        : <Fields fields={role.fields} />}
    </Panel>
    <Shots key={`shots-${role.id}`} shots={role.shots} role={role} selected={selected} onShot={onShot} loaded={!!board}>
      <div className={styles.voice}>
        <div><small>当前音色</small><strong>{voice || "暂无音色信息"}</strong></div>
        <button className={styles.button} type="button" disabled={!sample}
          onClick={() => { if (sample) onVoice(sample.shotRevisionId, sample.speakerId); }}>
          试听台词
        </button>
        {!sample && <small>暂无可试听的已选录音。</small>}
      </div>
    </Shots>
  </>;
}

function SavedProfile({ projectId, id, revisionId, retry }: { projectId: string; id: string; revisionId: string; retry: () => void }) {
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void loadProfile(projectId, id, revisionId, controller.signal).then(result => {
      if (!controller.signal.aborted) setFields(result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, id, revisionId]);
  if (failed) return <div className={styles.notice} role="alert">角色设定无法读取。<button type="button" className={styles.button} onClick={retry}>重新读取</button></div>;
  return fields ? <Fields fields={fields} /> : <p role="status">正在读取角色设定…</p>;
}

function Fields({ fields }: { fields: Record<string, string> }) {
  const entries = Object.entries(fields).filter(([, value]) => value.trim());
  return entries.length ? <dl className={styles.fields}>
    {entries.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl> : <p className={styles.empty}>暂无详细设定。</p>;
}

function Shots({ shots, onShot, selected, role, children, loaded }: Pick<Props, "onShot" | "selected"> &
  { shots: BoardShot[]; role?: Role; children: ReactNode; loaded: boolean }) {
  const showEpisode = role && new Set(shots.map(item => item.episodeId)).size > 1;
  return <Panel title={role ? "关联镜头" : "本集镜头"} action={<small>{shots.length} 个镜头</small>}>
    {children}
    {!shots.length && <p className={styles.empty}>{loaded ? "暂无关联镜头。" : "暂时无法读取分镜。"}</p>}
    <div className={`${styles.list} ${styles.shots}`}>
      {shots.map(shot => {
        const line = role && shot.lines.find(item => item.speakerId === role.id);
        return <button type="button" className={styles.row} key={shot.shotRevisionId}
          aria-label={`前往第 ${shot.episodeNo} 集镜头 ${number(shot.ordinal)} ${shot.label}`}
          aria-current={selected?.shotRevisionId === shot.shotRevisionId ? "true" : undefined} onClick={() => onShot(shot.shotRevisionId)}>
          <span className={styles.number}>{number(shot.ordinal)}</span>
          <span><strong>{shot.label}</strong>
            <small>{showEpisode && `第 ${shot.episodeNo} 集 · `}{shot.sceneHeading} · {shot.shotType} · {shot.durationLabel}</small>
            {line && <span className={styles.quote}>“{line.text}”</span>}
          </span>
          <BoardIcon name="right" size={18} />
        </button>;
      })}
    </div>
  </Panel>;
}
