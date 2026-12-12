"use client";

import { useEffect, useRef, useState } from "react";
import { TITLE_WRITING_DEFAULT_EPISODE_COUNT } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "../lib/studio-client";
import { bindDirectionToProject, premiseBlock, readSelectedDirection, removeOwned, switchBlock, trackOwned, type OwnedBlock } from "../lib/creative-direction-link";
import { CATEGORIES, DIRECTION_STORAGE_KEY, EMPTY_DIRECTION, type DirectionDraft } from "../lib/creative-taxonomy";
import { IDEA_TEMPLATES, SHORT_EPISODE_COUNTS, START_SCOPE_NOTE, manualProjectInput, suggestTitle } from "../lib/beginner-start";
import { LIMITS, draftStorageKey, nextDraft, readDraft, releaseSubmittedDraft, writeDraft } from "../lib/studio-model";
import { BeginnerShell } from "./beginner-shell";
import { InspirationPicker, type DirectionState } from "./inspiration-picker";
import { TitleWritingStart } from "./title-writing-start";
import { AutoCreationStart } from "./auto-creation-start";
import { SeriesWritingStart } from "./series-writing-start";
import { ScriptImportStart } from "./script-import-start";
import styles from "./creator-entry.module.css";

interface ProjectItem {
  id: string;
  title: string;
}

const START_METHODS = [
  ["auto-start", "AI 自动创作", "自动"],
  ["series-start", "系列编剧", "系列"],
  ["title-start", "标题创作", "标题"],
  ["script-import", "导入剧本", "导入"],
  ["manual-start", "手动构思", "手写"],
] as const;

function revealMethod(id: string) {
  const panel = document.getElementById(id);
  if (panel instanceof HTMLDetailsElement) panel.open = true;
  return panel;
}

function CreationNavigation() {
  const [current, setCurrent] = useState<string>("auto-start");
  const nav = useRef<HTMLElement>(null);

  useEffect(() => {
    const sections = START_METHODS.map(([id]) => document.getElementById(id));
    const update = () => {
      if (!sections[0]) return;
      // Match scroll-margin-top, allowing fractional CSS pixel positions after a jump.
      const top = Math.ceil(parseFloat(getComputedStyle(sections[0]).scrollMarginTop) || 86) + 1;
      const active = sections.findLast(section => section && section.getBoundingClientRect().top <= top);
      setCurrent(active?.id ?? "auto-start");
    };
    // On a deep link, loading model options above the target can move it after
    // the browser's initial jump. Stop compensating as soon as the user interacts.
    let layout: ResizeObserver | undefined;
    const stop = () => layout?.disconnect();
    const jump = () => {
      stop();
      const id = window.location.hash?.slice(1);
      const index = START_METHODS.findIndex(([key]) => key === id);
      if (index < 0) return;
      const target = revealMethod(id);
      if (!target) return;
      const align = () => {
        target.scrollIntoView({ block: "start" });
        update();
      };
      align();
      if (typeof ResizeObserver !== "undefined") {
        layout = new ResizeObserver(align);
        const header = nav.current?.closest("main")?.querySelector("header");
        if (header) layout.observe(header);
        sections.slice(0, index).forEach(section => { if (section) layout?.observe(section); });
      }
    };
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
    inputs.forEach(event => window.addEventListener(event, stop, { passive: true }));
    jump();
    update();
    window.addEventListener("hashchange", jump);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      stop();
      inputs.forEach(event => window.removeEventListener(event, stop));
      window.removeEventListener("hashchange", jump);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  return (
    <nav ref={nav} aria-label="创作方式" className={styles.creationNav}>
      {START_METHODS.map(([id, name, short]) => (
        <a key={id} href={`#${id}`} aria-current={current === id ? "location" : undefined}
          aria-label={name} onClick={() => revealMethod(id)}>
          <span>{name}</span><span>{short}</span>
        </a>
      ))}
    </nav>
  );
}

const client = new StudioClient();
/** Same draft slot as the earlier create dialog, so an unfinished create keeps its idempotency key. */
const CREATE_KEY = draftStorageKey("new", "project", null);

const EDITED_NOTE = "「故事想法」里找不到原样的方向文字（可能已被你修改），为避免误删你写的内容，正文保持不变。";

/** Keeps the chosen direction in the browser slot the inspiration centre used; failing only loses that memory. */
function storeDirection(direction: DirectionDraft | null): void {
  try {
    window.localStorage.setItem(DIRECTION_STORAGE_KEY, JSON.stringify(direction ?? EMPTY_DIRECTION));
  } catch {
    // The direction still applies to this page's draft.
  }
}

/**
 * "你的故事，从这里开始". Typing, choosing a template, or browsing and using a story direction never creates a
 * project: only "确认创建作品" posts the project plan with the draft's idempotency key, which survives a failed or
 * unsure reply. A direction is appended to the idea once; switching or removing it takes out only the exact block
 * this page added, and never guesses at text the user has edited.
 */
export function BeginnerStart({ active }: { active: "/create" | undefined }) {
  const [idea, setIdea] = useState("");
  const [title, setTitle] = useState("");
  const [episodeCount, setEpisodeCount] = useState<number>(TITLE_WRITING_DEFAULT_EPISODE_COUNT);
  const [confirming, setConfirming] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<ProjectItem | null>(null);
  const [direction, setDirection] = useState<DirectionDraft | null>(null);
  const [directionNote, setDirectionNote] = useState<string | null>(null);
  /** The block this page put into the idea and where it is, followed through every edit; null when it owns none. */
  const [owned, setOwned] = useState<OwnedBlock | null>(null);
  /** The user edited the block this page added: from then on that text is theirs and is never changed by the page. */
  const [ownedLost, setOwnedLost] = useState(false);
  /** After an edited block blocked a switch: the direction the user may still add next to the old text. */
  const [keepAndAppend, setKeepAndAppend] = useState<DirectionDraft | null>(null);
  const focusConfirm = useRef(false);
  const confirmHeading = useRef<HTMLHeadingElement>(null);
  const creatingRef = useRef(false);
  const ideaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let restored: string | null = null;
    try {
      const draft = readDraft(window.sessionStorage, CREATE_KEY);
      const payload = draft?.payload as { title?: unknown; premise?: unknown; episodeCount?: unknown } | undefined;
      if (payload && typeof payload.premise === "string") {
        setIdea(payload.premise);
        restored = payload.premise;
      }
      if (payload && typeof payload.title === "string") setTitle(payload.title);
      if (typeof payload?.episodeCount === "number" && SHORT_EPISODE_COUNTS.includes(payload.episodeCount)) {
        setEpisodeCount(payload.episodeCount);
      }
    } catch {
      // A broken draft slot only means nothing is restored.
    }
    // Only an idea that was actually written returns to confirmation; a blank one must pass 开始构思 again.
    if (restored !== null && restored.trim().length > 0) {
      focusConfirm.current = !window.location.hash;
      setConfirming(true);
    }
    try {
      // A stored direction is offered from the old "用这个方向新建作品" flag, or shown again after a reload when the
      // restored idea still carries its block. Ownership is not kept across a reload, so that text counts as the
      // user's own: it is shown as present and never removed by this page.
      const selected = readSelectedDirection(window.localStorage);
      const inIdea = selected !== null && restored !== null && restored.includes(premiseBlock(selected));
      if (selected && (inIdea || new URLSearchParams(window.location.search).get("direction") === "1")) setDirection(selected);
    } catch {
      setDirection(null);
    }
    let alive = true;
    void client.get<{ items: ProjectItem[] }>("/projects").then((page) => {
      if (alive) setLatest(page.items[0] ?? null);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (confirming && focusConfirm.current) confirmHeading.current?.focus();
  }, [confirming]);

  function remember(nextTitle: string, nextIdea: string, nextEpisodeCount = episodeCount) {
    // While a create is in flight the request content is frozen: nothing may change what was submitted.
    if (creatingRef.current) return;
    setTitle(nextTitle);
    setIdea(nextIdea);
    setEpisodeCount(nextEpisodeCount);
    try {
      writeDraft(window.sessionStorage, CREATE_KEY,
        nextDraft(readDraft(window.sessionStorage, CREATE_KEY), manualProjectInput(nextTitle, nextIdea, nextEpisodeCount), null, () => crypto.randomUUID()));
    } catch {
      // Without session storage the page still works; a retry then cannot reuse the key across a reload.
    }
  }

  function startConfirm() {
    if (idea.trim().length === 0) {
      setError("先写下一句你想拍的故事。");
      ideaRef.current?.focus();
      return;
    }
    setError(null);
    remember(title.trim().length > 0 ? title : suggestTitle(idea), idea);
    focusConfirm.current = true;
    if (confirming) confirmHeading.current?.focus();
    else setConfirming(true);
  }

  /** A change the user typed or picked: the owned block follows it, or stops being owned when the change touches it. */
  function editIdea(nextIdea: string) {
    if (creatingRef.current) return;
    if (owned) {
      const tracked = trackOwned(idea, nextIdea, owned);
      setOwned(tracked);
      if (!tracked) setOwnedLost(true);
    }
    setConfirming(false);
    remember(title, nextIdea);
  }

  /** "用这个方向": appends the direction once, or swaps it for the one this page added before. */
  function chooseDirection(next: DirectionDraft, keepOld = false) {
    if (creatingRef.current) return;
    const block = premiseBlock(next);
    setKeepAndAppend(null);
    // The user edited this very direction's text: a fresh copy is added only when they ask for it explicitly.
    if (ownedLost && !keepOld && direction !== null && premiseBlock(direction) === block) {
      setDirectionNote("这个方向的文字你已经改过，页面不会再自动加一份原样的。需要的话可以点下面的按钮仍然加入。");
      setKeepAndAppend(next);
      return;
    }
    // Text the page no longer owns is never taken out; a new direction is only appended after it.
    const result = switchBlock(idea, keepOld || ownedLost ? null : owned, block, LIMITS.premise);
    if (!result.ok) {
      if (result.reason === "edited") {
        setDirectionNote(`${EDITED_NOTE}新方向没有加入；需要的话可以点下面的按钮仍然加入。`);
        setKeepAndAppend(next);
      } else {
        setDirectionNote("加入后会超过梗概长度上限，原内容没有改动。");
      }
      return;
    }
    const switched = !keepOld && !ownedLost && owned !== null && owned.block !== block;
    const editedKept = ownedLost && !keepOld;
    // The previous direction's text is the user's own (e.g. after a reload): it stays where it is.
    const oldKept = owned === null && direction !== null && premiseBlock(direction) !== block
      && idea.includes(premiseBlock(direction));
    if (result.changed) remember(title, result.text);
    setDirection(next);
    // The page owns the block only when it appended it now or already owned it; a copy the user wrote stays theirs.
    setOwned(result.owned);
    setOwnedLost(false);
    storeDirection(next);
    setDirectionNote(!result.changed ? "想法里已经有这段创作方向。"
      : switched ? "已换成新的方向，你写的其他内容没有改动。确认创建后才会保存。"
      : editedKept ? "已加入新方向。你改过的旧方向文字（如果还在）保留在想法里，页面不会删改它。"
      : oldKept ? "已加入新方向。原来那段方向文字无法确认是本页加入的，保留在想法里；不需要可以手动删除。"
      : "已加入创作方向。确认创建后才会保存。");
  }

  /** "移除方向": takes out only the block this page added; edited text stays as written. */
  function removeDirection() {
    if (creatingRef.current) return;
    setKeepAndAppend(null);
    const removed = owned ? removeOwned(idea, owned) : null;
    if (removed?.ok) {
      // An emptied idea cannot stay confirmed: 开始构思 is what checks that an idea was written.
      if (removed.text.trim().length === 0) setConfirming(false);
      remember(title, removed.text);
      setDirectionNote("已移除方向文字，你写的其他内容没有改动。");
    } else if (removed || ownedLost) {
      setDirectionNote(`${EDITED_NOTE}方向已取消选择，需要的话可以手动删改这段文字。`);
    } else if (direction && idea.includes(premiseBlock(direction))) {
      setDirectionNote("已取消选择。想法里这段方向文字不是本页加入的，没有删除。");
    } else {
      setDirectionNote("已取消选择这个方向。");
    }
    setDirection(null);
    setOwned(null);
    setOwnedLost(false);
    storeDirection(null);
  }

  async function create() {
    if (creatingRef.current) return;
    if (idea.trim().length === 0) {
      // However the idea became blank, nothing is sent without one.
      setConfirming(false);
      setError("先写下一句你想拍的故事。");
      ideaRef.current?.focus();
      return;
    }
    const body = manualProjectInput(title, idea, episodeCount);
    let draft;
    try {
      draft = nextDraft(readDraft(window.sessionStorage, CREATE_KEY), body, null, () => crypto.randomUUID());
      writeDraft(window.sessionStorage, CREATE_KEY, draft);
    } catch {
      draft = nextDraft(null, body, null, () => crypto.randomUUID());
    }
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const created = await client.write<ProjectItem>({ path: "/projects", body, idempotencyKey: draft.idempotencyKey });
      try {
        // Clear only the snapshot that was submitted; anything newer stays as this tab's draft.
        releaseSubmittedDraft(window.sessionStorage, CREATE_KEY, draft);
        if (direction && idea.includes(premiseBlock(direction))) bindDirectionToProject(window.localStorage, created.body.id, direction);
      } catch {
        // The project is saved; the browser-only extras are optional.
      }
      window.location.assign(`/projects/${created.body.id}/create`);
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status < 500 && caught.status !== 0
        ? `作品没有创建：${caught.detail}。你的内容还在，修改后可以再试。`
        : "没有确认作品是否已创建（网络或服务异常）。内容还在；再次点击会用同一个请求标识，服务器不会重复创建。");
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  const directionState: DirectionState | null = !direction ? null
    : owned !== null ? "applied" : ownedLost ? "edited"
    : idea.includes(premiseBlock(direction)) ? "present" : "pending";

  return (
    <BeginnerShell active={active ?? "/"}>
      <main className={`${styles.page} ${styles.startPage}`}>
        <header className={styles.headingRow}>
          <div>
            <h1 className={styles.heading}>你的故事，从这里开始</h1>
            <p className={styles.intro}>有想法直接写，没想法也可以先选一个方向。</p>
          </div>
          {latest ? (
            <a className={styles.continueLink} href={`/projects/${latest.id}/create`}>继续上次创作：{latest.title}<span aria-hidden="true">→</span></a>
          ) : null}
        </header>

        <div className={styles.startLayout}>
          <div className={styles.startContent}>
            <CreationNavigation />
            <div id="auto-start" tabIndex={-1}><AutoCreationStart /></div>
            <div id="series-start" tabIndex={-1}><SeriesWritingStart /></div>
            <div id="title-start" tabIndex={-1}><TitleWritingStart /></div>
            <ScriptImportStart />
            <section id="manual-start" className={styles.formCard} aria-label="写下想法">
              <label id="idea-label" className={styles.fieldLabel} htmlFor="idea">你想拍一个什么样的故事？</label>
              <textarea
                ref={ideaRef}
                id="idea"
                className={styles.ideaInput}
                rows={4}
                maxLength={LIMITS.premise}
                placeholder="例如：一个外卖员发现自己每天送餐的那户人家，其实是他失散多年的哥哥。"
                value={idea}
                aria-describedby={error ? "start-error scope-note" : "scope-note"}
                disabled={creating}
                onChange={(event) => editIdea(event.target.value)}
              />
              <p id="scope-note" className={styles.scopeNote}>{START_SCOPE_NOTE}</p>
              <div className={styles.formActions}>
                <button className={confirming ? styles.secondary : styles.primary} type="button" disabled={creating} onClick={startConfirm}>开始构思<span aria-hidden="true">→</span></button>
                <a className={styles.textLink} href="#inspiration">还没想法？选一个故事方向</a>
              </div>
              <div className={styles.templateGroup}>
                <p className={styles.helper}>示例模板（静态示例，点选只会填入输入框，不会创建作品）</p>
                <ul className={styles.templateList}>
                  {IDEA_TEMPLATES.map((template) => (
                    <li key={template.id}>
                      <button className={styles.templateButton} type="button"
                        disabled={creating} onClick={() => editIdea(template.idea)}>
                        示例 · {template.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              {direction ? (
                <p className={styles.directionChip}>
                  已选方向：{CATEGORIES.find((item) => item.id === direction.categoryId)?.name}
                  <a className={styles.textLink} href="#inspiration">查看、更换或移除</a>
                </p>
              ) : null}
            </section>

            <InspirationPicker selected={direction} state={directionState} frozen={creating} note={directionNote}
              keepAndAppend={keepAndAppend} onUse={chooseDirection} onRemove={removeDirection} />

            {confirming ? (
              <section className={`${styles.formCard} ${styles.confirmCard}`} aria-labelledby="confirm-title">
                <h2 id="confirm-title" ref={confirmHeading} tabIndex={-1} className={styles.confirmHeading}>确认创建作品</h2>
                <p className="mt-1 text-[15px] text-[#5F5D66]">点「确认创建作品」后才会保存到服务器。之后在「定故事」一步把想法写成完整故事。</p>
                <label className="mt-4 block font-medium" htmlFor="work-title">作品名称</label>
                <input id="work-title" className={styles.titleInput} maxLength={LIMITS.title} value={title}
                  aria-describedby="title-hint" disabled={creating} onChange={(event) => remember(event.target.value, idea)} />
                <p id="title-hint" className="mt-1 text-sm text-[#5F5D66]">
                  优先使用想法中《》里的作品名，也可以直接修改。
                  <button className="ml-2 underline" type="button" disabled={creating} onClick={() => remember(suggestTitle(idea), idea)}>从想法提取作品名</button>
                </p>
                <label className="mt-4 block font-medium" htmlFor="work-episode-count">集数</label>
                <select id="work-episode-count" className={styles.titleInput} value={episodeCount} disabled={creating}
                  onChange={(event) => remember(title, idea, Number(event.target.value))}>
                  {SHORT_EPISODE_COUNTS.map((count) => <option key={count} value={count}>{count} 集</option>)}
                </select>
                {episodeCount !== TITLE_WRITING_DEFAULT_EPISODE_COUNT ? <p className="mt-1 text-sm text-[#5F5D66]">每集目标时长约 1 分钟。</p> : null}
                <p className="mt-3 font-medium">故事想法</p>
                <p className={styles.premise}>{idea}</p>
                <div className={styles.confirmActions}>
                  <button className={styles.primary} type="button"
                    disabled={creating || title.trim().length === 0} onClick={() => void create()}>
                    {creating ? "正在创建…" : "确认创建作品"}
                  </button>
                  {creating ? <p className="mt-2 text-sm text-[#5F5D66]" role="status">正在创建，内容已锁定，完成前不能修改。</p> : null}
                </div>
              </section>
            ) : null}
            {error ? <p id="start-error" className={styles.notice} role="alert">{error}</p> : null}
          </div>
          <aside className={styles.journey} aria-label="创作流程说明">
            <h2 className={styles.journeyHeading}>创作流程</h2>
            <ol className={styles.journeySteps}>
              {[
                ["定故事", "保存故事，确认后再写分集剧本。"],
                ["看剧本", "逐集修改对白，保存并提交审核。"],
                ["定人物", "设定主要角色、关系和故事场地。"],
                ["试一段", "用演示素材先做一个镜头。"],
                ["出成片", "编排已通过的片段，合成并审核成片。"],
              ].map(([step, description], index) => (
                <li key={step} className={styles.journeyStep}>
                  <span className={styles.journeyNumber} aria-hidden="true">{index + 1}</span>
                  <div>
                    <p className={styles.journeyTitle}>{step}</p>
                    <p className={styles.journeyDescription}>{description}</p>
                  </div>
                </li>
              ))}
            </ol>
          </aside>
        </div>
      </main>
    </BeginnerShell>
  );
}
