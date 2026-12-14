"use client";

import { useEffect, useRef, useState } from "react";
import {
  AUTO_CREATION_RESEND_ALLOWANCE,
  autoCreationHardCap,
  autoCreationNormalCalls,
  autoCreationRevisionsPerRound,
  autoCreationWorstCalls,
  type TitleWritingProviderKey,
} from "@ai-drama/contracts";
import { formatAutoCreationBillingAmount, formatAutoCreationStartBillingNote } from "@ai-drama/domain/auto-creation-cost-display";
import {
  AUTO_CREATION_DASHSCOPE_IMAGE_PROVIDER,
  AUTO_CREATION_MINIMAX_TTS_PROVIDER,
  AUTO_CREATION_OPENAI_IMAGE_PROVIDER,
  AUTO_CREATION_VIDEO_PROVIDER,
  formatAutoCreationMediaDeliveryNote,
  formatImageUnitPrice,
  formatStoryboardUploadSourceNote,
} from "@ai-drama/domain/auto-creation-media-capability";
import type { AutoStoryboardImageProviderKey } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "../lib/studio-client";
import { LIMITS } from "../lib/studio-model";
import { suggestTitle } from "../lib/beginner-start";
import { ideaWithFrame } from "../lib/creator-board";
import { TitleWritingError, TitleWritingUnconfirmedError, isEntityId, providerTarget, tokenRequired } from "../lib/title-writing-client";
import {
  AutoCreationClient,
  autoOptionsUnavailable,
  type AutoCreationOptionsView,
  type AutoStartBody,
} from "../lib/auto-creation-client";
import { useAutoCreationOptions } from "../lib/use-auto-creation-options";
import { WritingStartReceipt } from "./writing-start-receipt";
import { useCreatorWritingAccess } from "../lib/creator-writing-access";
import styles from "./title-writing.module.css";
import autoStyles from "./auto-creation.module.css";

const studio = new StudioClient();
const auto = new AutoCreationClient();
const DRAFT_KEY = "auto-creation:start";
const EPISODE_COUNTS = [1, 2, 3, 4, 5, 6];
const SECONDS = [{ value: 60, label: "约 1 分钟" }, { value: 90, label: "约 1.5 分钟" }];
const GENRES = ["玄幻修仙", "都市情感", "豪门甜宠", "穿越重生", "悬疑推理", "年代家庭"] as const;
const FRAMES = [{ value: "", label: "AI 自选" }, { value: "9:16", label: "9:16 竖屏" }, { value: "16:9", label: "16:9 横屏" }, { value: "1:1", label: "1:1" }] as const;

/** One start whose result is not confirmed: the frozen request and the keys of both writes. */
interface PendingAutoStart {
  version: 1;
  title: string;
  request: AutoStartBody;
  projectKey: string;
  projectId: string | null;
  runKey: string;
}

function readPending(): PendingAutoStart | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY);
    const parsed = raw ? JSON.parse(raw) as Partial<PendingAutoStart> : null;
    if (!parsed || parsed.version !== 1 || typeof parsed.projectKey !== "string" || typeof parsed.runKey !== "string"
      || typeof parsed.title !== "string" || !parsed.request || typeof parsed.request.episodeCount !== "number") return null;
    return parsed as PendingAutoStart;
  } catch {
    return null;
  }
}

/** Saved and read back before the write that uses it; false means no request may be sent. */
function savePending(draft: PendingAutoStart, slot: "empty" | "own"): boolean {
  try {
    const stored = readPending();
    if (slot === "empty" ? stored !== null : !stored || stored.projectKey !== draft.projectKey || stored.runKey !== draft.runKey) return false;
    const text = JSON.stringify(draft);
    window.sessionStorage.setItem(DRAFT_KEY, text);
    return window.sessionStorage.getItem(DRAFT_KEY) === text;
  } catch {
    return false;
  }
}

function clearPending(draft: PendingAutoStart): void {
  try {
    const stored = readPending();
    if (stored && stored.projectKey === draft.projectKey && stored.runKey === draft.runKey) window.sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // Nothing to keep.
  }
}

/** An optional whole number: empty is "not set"; anything else must be an integer within the range, or it is invalid. */
function wholeNumber(value: string, min: number, max: number): { kind: "empty" } | { kind: "ok"; value: number } | { kind: "invalid" } {
  const trimmed = value.trim();
  if (trimmed === "") return { kind: "empty" };
  if (!/^\d+$/u.test(trimmed)) return { kind: "invalid" };
  const parsed = Number(trimmed);
  return parsed >= min && parsed <= max ? { kind: "ok", value: parsed } : { kind: "invalid" };
}

const valueOr = <T,>(parsed: ReturnType<typeof wholeNumber>, fallback: T): number | T => parsed.kind === "ok" ? parsed.value : fallback;

/** Every setting the card shows, in the form's own terms; built from the form, or from a frozen request. */
interface ShownSettings {
  idea: string;
  episodeCount: number;
  seconds: number;
  storyboardSource: "model" | "upload";
  storyboardImageProvider: AutoStoryboardImageProviderKey;
  autoStoryboardAfterScripts: boolean;
  genre: string;
  audience: string;
  maxCharacters: string;
  maxLocations: string;
  forbidden: string;
  ending: string;
  rounds: number;
  budget: string;
  materialTitle: string;
  materialText: string;
  materialRights: boolean;
  providerKey: string;
}

/** The frozen request as the card shows it: what a retry replays, never the current form or the current server defaults. */
function frozenSettings(request: AutoStartBody): ShownSettings {
  // Read from browser storage: a missing part shows as empty instead of breaking the card (and its way to give up).
  const constraints: Partial<AutoStartBody["constraints"]> = request.constraints ?? {};
  const material = request.materials?.[0];
  const storyboardSource = request.storyboardSource === "upload" ? "upload" as const : "model" as const;
  return {
    idea: request.idea ?? "", episodeCount: request.episodeCount, seconds: request.episodeSeconds,
    storyboardSource,
    storyboardImageProvider: request.storyboardImageProvider === "dashscope-media" ? "dashscope-media" : "openai-media",
    autoStoryboardAfterScripts: storyboardSource === "upload" ? false : request.autoStoryboardAfterScripts === true,
    genre: constraints.genre ?? "", audience: constraints.audience ?? "",
    maxCharacters: typeof constraints.maxCharacters === "number" ? String(constraints.maxCharacters) : "",
    maxLocations: typeof constraints.maxLocations === "number" ? String(constraints.maxLocations) : "",
    forbidden: constraints.forbiddenThemes?.join("，") ?? "", ending: constraints.endingRequirement ?? "",
    rounds: request.revisionRounds, budget: String(request.callBudget),
    materialTitle: material?.title ?? "", materialText: material?.text ?? "", materialRights: material !== undefined,
    providerKey: request.providerKey ?? "",
  };
}

function startError(caught: unknown, projectCreated: boolean): string {
  const work = projectCreated ? "作品已经创建。" : "";
  if (caught instanceof TitleWritingError) {
    if (caught.code === "AUTO_CREATION_DAILY_QUOTA_LOW") {
      return `${work}最近 24 小时还剩 ${String(caught.details?.remainingCalls ?? "?")} 次调用，这次创作正常需要 ${String(caught.details?.requiredCalls ?? "?")} 次。没有创建任务，也没有发出调用。`;
    }
    if (caught.status > 0 && caught.status < 500) return `${work}${caught.detail} 没有创建新任务。`;
  }
  if (caught instanceof ApiError && caught.status > 0 && caught.status < 500) return `作品没有创建：${caught.detail}`;
  return "没有确认是否已经启动（网络或服务异常）。设置已保留，重试会使用同一个请求标识，不会重复创建或重复收费。";
}

type ImageOption = AutoCreationOptionsView["media"]["imageProviders"][number];

function creatorFacing(text: string): string {
  return text
    .replace(/DASHSCOPE_TTS_API_KEY/g, "百炼配音密钥")
    .replace(/DASHSCOPE_MEDIA_API_KEY/g, "百炼生图密钥")
    .replace(/DASHSCOPE_TTS_WORKSPACE_ID/g, "百炼语音空间")
    .replace(/MINIMAX_API_KEY/g, "配音密钥")
    .replace(/OPENAI_MEDIA_API_KEY/g, "OpenAI 生图密钥")
    .replace(/OPENAI_API_KEY/g, "写作密钥")
    .replace(/ELEVENLABS_[A-Z0-9_]+/g, "另一套语音配置")
    .replace(/REAL_MEDIA_[A-Z0-9_]+/g, "媒体服务配置")
    .replace(/\b[A-Z][A-Z0-9_]{3,}\b/g, "配置项");
}

function imagePriceNote(image: ImageOption | undefined) {
  if (!image) return "未返回生图状态";
  const price = formatImageUnitPrice(image.unitPrice);
  const gap = image.connected ? "" : creatorFacing(image.missing[0] ?? "后台还没有启用这个生图渠道的密钥或单价");
  return [image.connected ? "已接通" : `暂未接通：${gap}`, price === "尚未计价" ? price : `${price} ${image.currency ?? ""} / 张`].join(" · ");
}

function MediaSummary({ image, voice, writing }: { image: string; voice: string; writing: string }) {
  const rows = [["完整剧本", writing], ["剧情图片", image], ["角色配音", voice]] as const;
  return (
    <aside className={autoStyles.rail} aria-label="创作内容" data-testid="creation-summary">
      <h2>本次创作</h2>
      <dl>
        {rows.map(([name, status]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd data-state={status === "暂未接通" || status === "暂不可用" ? "missing"
              : status === "自动编写" || status === "确认费用后生成" ? "ready" : "neutral"}>{status}</dd>
          </div>
        ))}
      </dl>
      <h3>场景与视频提示词</h3>
      <p>分镜就绪后可复制</p>
    </aside>
  );
}

/** The optional genre and idea share a request with the size, budget and model shown before starting. */
export function AutoCreationStart() {
  const { options, loading, recheck } = useAutoCreationOptions();
  const access = useCreatorWritingAccess(options?.viewerIsCreator === true);
  const loaded = !loading;
  const [idea, setIdea] = useState("");
  const [title, setTitle] = useState("");
  const [selectedEpisodeCount, setSelectedEpisodeCount] = useState<number | null>(null);
  const [selectedSeconds, setSelectedSeconds] = useState<number | null>(null);
  const [storyboardSource, setStoryboardSource] = useState<"model" | "upload">("model");
  const [imageChoice, setStoryboardImageProvider] = useState<AutoStoryboardImageProviderKey | null>(null);
  const [quoteChoice, setAutoStoryboardAfterScripts] = useState<boolean | null>(null);
  const [genre, setGenre] = useState("");
  const [frame, setFrame] = useState("");
  const [audience, setAudience] = useState("");
  const [maxCharacters, setMaxCharacters] = useState("");
  const [maxLocations, setMaxLocations] = useState("");
  const [forbidden, setForbidden] = useState("");
  const [ending, setEnding] = useState("");
  const [rounds, setRounds] = useState(2);
  const [budget, setBudget] = useState("");
  const [materialTitle, setMaterialTitle] = useState("");
  const [materialText, setMaterialText] = useState("");
  const [materialRights, setMaterialRights] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<TitleWritingProviderKey | null>(null);
  const providerKey = selectedProvider ?? options?.defaultProvider ?? "";
  const [token, setToken] = useState("");
  const [pending, setPending] = useState<PendingAutoStart | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef<object | null>(null);

  useEffect(() => {
    setPending(readPending());
    return () => { operation.current = null; };
  }, []);

  const canInspect = options?.code === "AUTO_CREATION_DISABLED" && !options.viewerIsCreator
    && Array.isArray(options.disabledReasons) && options.disabledReasons.length > 0;
  const target = options ? providerTarget(options.providers, providerKey, selectedProvider !== null) : { kind: "none" as const };
  const unavailable = loaded ? autoOptionsUnavailable(options) ?? (target.kind === "none" && !pending
    ? "模型服务列表已变化，请在高级设置中重新选择模型服务。" : null) : null;
  const chosen = target.kind === "ready" ? target.option : null;
  const readyProviders = options?.providers.filter((item) => item.ready) ?? [];
  const needsToken = tokenRequired(options);
  const episodeCount = selectedEpisodeCount ?? options?.episodePlan?.defaultEpisodes ?? 1;
  const seconds = selectedSeconds ?? options?.episodePlan?.defaultSeconds ?? 60;
  // While a start is pending, the card shows the request a retry replays; loaded options and defaults never change it.
  const media = options?.media;
  const imageProviders = media?.imageProviders ?? [];
  const imageLock = media?.lockedImageProvider;
  const storyboardImageProvider = imageLock ?? imageChoice ?? media?.defaultImageProvider
    ?? imageProviders.find((item) => item.connected)?.providerKey ?? AUTO_CREATION_OPENAI_IMAGE_PROVIDER;
  // Only open a quote when the script is approved and the shots are ready. Never authorize a charge here.
  const autoStoryboardAfterScripts = quoteChoice ?? imageProviders.some((item) => item.providerKey === storyboardImageProvider && item.connected);
  const frozen = pending?.request ?? null;
  const shown: ShownSettings = frozen ? frozenSettings(frozen) : {
    idea, episodeCount, seconds, storyboardSource, storyboardImageProvider,
    autoStoryboardAfterScripts: storyboardSource === "upload" ? false : autoStoryboardAfterScripts,
    genre, audience, maxCharacters, maxLocations, forbidden, ending, rounds, budget,
    materialTitle, materialText, materialRights, providerKey,
  };
  const openaiImage = imageProviders.find((item) => item.providerKey === AUTO_CREATION_OPENAI_IMAGE_PROVIDER);
  const dashscopeImage = imageProviders.find((item) => item.providerKey === AUTO_CREATION_DASHSCOPE_IMAGE_PROVIDER);
  const selectedImage = imageProviders.find((item) => item.providerKey === shown.storyboardImageProvider);
  const imageReady = selectedImage?.connected === true && (!imageLock || imageLock === shown.storyboardImageProvider);
  const voiceReady = media?.voiceProvider?.connected ?? media?.realProviders.includes(AUTO_CREATION_MINIMAX_TTS_PROVIDER);
  const waiting = !loaded ? "检查中" : !media ? "未获取" : null;
  const imageStatus = waiting ?? (shown.storyboardSource === "upload" ? "自行上传" : !imageReady ? "暂未接通"
    : shown.autoStoryboardAfterScripts ? "确认费用后生成" : "手动报价");
  const voiceStatus = waiting ?? (voiceReady ? "确认费用后生成" : "暂未接通");
  const writingStatus = waiting ?? (unavailable || access.blocked || target.kind !== "ready" ? "暂不可用" : "自动编写");
  const shownGenre = shown.genre.trim();
  const frozenProvider = frozen?.providerKey ? options?.providers.find((item) => item.providerKey === frozen.providerKey) ?? null : null;
  const providerChanged = frozen?.providerKey && options
    ? !frozenProvider?.ready || (frozen.model !== undefined && !(frozenProvider.models ?? []).includes(frozen.model)) : false;
  const normal = autoCreationNormalCalls(shown.episodeCount);
  const worst = autoCreationWorstCalls(shown.episodeCount, shown.rounds);
  const hardCap = autoCreationHardCap(shown.episodeCount, shown.rounds);
  const budgetParsed = wholeNumber(budget, 1, 60);
  const budgetValue = frozen ? frozen.callBudget : valueOr(budgetParsed, hardCap);
  const charactersParsed = wholeNumber(maxCharacters, 1, 8);
  const locationsParsed = wholeNumber(maxLocations, 1, 6);
  // Every number is checked before anything is created: an invalid value is never treated as "not set".
  // A frozen request was checked when it was made and is replayed as it is, so only the form is checked here.
  const budgetProblem = frozen ? null : budgetParsed.kind === "invalid" ? "调用预算必须是整数。"
    : budgetValue < normal ? `调用预算至少要 ${String(normal)} 次（正常流程所需）。`
      : budgetValue > hardCap ? `调用预算最多 ${String(hardCap)} 次。` : null;
  const forbiddenThemes = forbidden.split(/[,，、]/u).map((item) => item.trim()).filter(Boolean);
  // A hard constraint is never dropped: more than five themes, or a theme over 20 characters, is refused instead.
  const constraintProblem = frozen ? null : charactersParsed.kind === "invalid" ? "出场人物最多人数必须是 1–8 的整数，或留空由 AI 决定。"
    : locationsParsed.kind === "invalid" ? "地点最多个数必须是 1–6 的整数，或留空由 AI 决定。"
      : forbiddenThemes.length > 5 ? `禁止的题材或元素最多 5 项（现在 ${String(forbiddenThemes.length)} 项），请合并或删减后再开始。`
        : forbiddenThemes.some((item) => item.length > 20) ? "每项禁止的题材或元素最多 20 字。" : null;
  const providerText = frozen
    ? frozen.providerKey ? `${frozenProvider?.label ?? frozen.providerKey} · ${frozen.model ?? ""}` : "原请求没有指定模型服务"
    : chosen ? `${chosen.label} · ${chosen.defaultModel ?? ""}` : target.kind === "blocked" ? target.reason : "未选择";
  // The provider select shows the request's own provider even when it is no longer among the ready ones.
  const strayProvider = frozen ? !readyProviders.some((item) => item.providerKey === shown.providerKey) : target.kind !== "ready";
  const locked = busy || pending !== null;

  async function send(draft: PendingAutoStart, fresh = false) {
    const mine = {};
    operation.current = mine;
    const live = () => operation.current === mine;
    setBusy(true);
    setError(null);
    let current = draft;
    try {
      if (!current.projectId) {
        const latest = await auto.options();
        if (!live()) return;
        const blocked = autoOptionsUnavailable(latest);
        const requested = current.request;
        const slot = latest.providers.find((item) => item.providerKey === requested.providerKey);
        const modelBlocked = Boolean(requested.providerKey) && (!slot?.ready || (requested.model ? !slot.models.includes(requested.model) : slot.defaultModel === null));
        if (blocked || modelBlocked) {
          throw new TitleWritingError(409, latest.code === "AUTO_CREATION_READY" ? "AUTO_CREATION_MODEL_UNAVAILABLE" : latest.code,
            blocked ?? "当前启用的编剧模型不可用，没有改用其他模型，也没有发出调用。", null);
        }
        if (!await access.check() || !live()) {
          if (fresh && live()) {
            clearPending(current);
            setPending(null);
          }
          return;
        }
        const created = await studio.write<unknown>({ path: "/projects", idempotencyKey: current.projectKey,
          body: { ...(options?.viewerIsCreator && { writingStart: true }), title: current.title, premise: current.request.idea, episodeCount: current.request.episodeCount, targetEpisodeSeconds: current.request.episodeSeconds } });
        if (!live()) return;
        const id = created.body && typeof created.body === "object" ? (created.body as { id?: unknown }).id : undefined;
        if (!isEntityId(id)) throw new TitleWritingUnconfirmedError(created.status);
        const next = { ...current, projectId: id };
        if (!savePending(next, "own")) {
          setError("浏览器没能保存这次请求的标识，为避免重复创建，没有继续。");
          return;
        }
        current = next;
        setPending(next);
      }
      await auto.start(current.projectId!, current.request, { token: needsToken ? token.trim() : "", idempotencyKey: current.runKey });
      if (!live()) return;
      clearPending(current);
      window.location.assign(`/projects/${current.projectId!}/auto`);
    } catch (caught) {
      if (!live()) return;
      if (!current.projectId && caught instanceof TitleWritingError && caught.status >= 400 && caught.status < 500) {
        clearPending(current);
        setPending(null);
        setError(startError(caught, false));
      } else if (access.recordRefusal(caught)) {
        if (!current.projectId) {
          clearPending(current);
          setPending(null);
        }
      } else setError(startError(caught, current.projectId !== null));
    } finally {
      if (live()) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  async function start() {
    if (operation.current || !loaded || access.blocked) return;
    if (unavailable && !pending?.projectId) return;
    if (pending) {
      await send(pending);
      return;
    }
    if (target.kind === "blocked") return setError(target.reason);
    if (budgetProblem || constraintProblem) return;
    if (needsToken && token.trim().length === 0) return setError("请先填写操作者令牌。");
    if (materialText.trim().length > 0 && !materialRights) return setError("请确认你拥有这份资料的使用权限，或清空资料。");
    const framed = ideaWithFrame(idea, frame);
    if (!framed.ok) return setError(framed.error);
    const source = storyboardSource === "upload" ? "upload" as const : "model" as const;
    const request: AutoStartBody = {
      idea: framed.idea,
      constraints: {
        genre: genre.trim(), audience: audience.trim(), maxCharacters: valueOr(charactersParsed, null), maxLocations: valueOr(locationsParsed, null),
        forbiddenThemes, endingRequirement: ending.trim(),
      },
      materials: materialText.trim().length > 0
        ? [{ title: materialTitle.trim() || "我的资料", kind: "notes", text: materialText, rightsConfirmed: true }] : [],
      episodeCount, episodeSeconds: seconds, revisionRounds: rounds, callBudget: budgetValue,
      storyboardSource: source,
      ...(source === "model"
        ? {
          storyboardImageProvider,
          autoStoryboardAfterScripts,
        }
        : { autoStoryboardAfterScripts: false }),
      ...(chosen ? { providerKey: chosen.providerKey, ...(chosen.defaultModel ? { model: chosen.defaultModel } : {}) } : {}),
    };
    const draft: PendingAutoStart = {
      version: 1,
      title: title.trim() || suggestTitle(idea) || `AI 自动创作 ${new Date().toLocaleDateString("zh-CN")}`,
      request, projectKey: crypto.randomUUID(), projectId: null, runKey: crypto.randomUUID(),
    };
    if (!savePending(draft, "empty")) return setError("浏览器没能保存这次请求的标识（会话存储不可用），为避免重复创建或重复收费，没有发送。");
    setPending(draft);
    await send(draft, true);
  }

  function abandon() {
    if (operation.current || !pending) return;
    clearPending(pending);
    setPending(null);
    setError(null);
  }

  const research = options?.research;
  return (
    <div className={autoStyles.home} data-testid="auto-creation-start">
    <section id="auto-start" aria-labelledby="auto-start-title">
      <header className={autoStyles.intro}>
        <h1 id="auto-start-title">AI 自动创作</h1>
        <p>灵感可以留空，AI 会先写出故事和分集剧本。</p>
      </header>
      <div className={`${styles.startCard} ${autoStyles.autoCard}`}>
        {pending && !busy ? (
          <div className={styles.notice} role="status">
            {!access.blocked && <p>上次的启动请求还没有确认结果。重试会原样重放，使用同一个请求标识，不会重复创建或收费。</p>}
            <p className={styles.actions}>
              {pending.projectId && access.reason ? <WritingStartReceipt key={pending.runKey} target={{ kind: "auto", projectId: pending.projectId }}
                requestKey={pending.runKey} onRecovered={() => clearPending(pending)} /> : null}
              {pending.projectId ? <a className={styles.secondary} href={`/projects/${pending.projectId}/auto`}>查看进度</a> : null}
              <button className={styles.textLink} type="button" onClick={abandon}>放弃上次请求，重新填写</button>
            </p>
          </div>
        ) : null}
        <div className={autoStyles.genreHeading}>
          <span className={autoStyles.fieldTitle} id="auto-genre-title">题材（可选）</span>
          <button className={autoStyles.autoChoice} type="button" aria-pressed={shownGenre === ""} disabled={locked} onClick={() => setGenre("")}>AI 自选</button>
        </div>
        <fieldset aria-labelledby="auto-genre-title" className={autoStyles.genres} disabled={locked}>
          <div className={autoStyles.genreCards}>
            {GENRES.map((option) => (
              <button className={autoStyles.genreCard} key={option} type="button"
                aria-label={option} aria-pressed={shownGenre === option}
                onClick={() => setGenre((current) => current.trim() === option ? "" : option)}>
                <span>{option}</span>
              </button>
            ))}
          </div>
        </fieldset>
        <div className={autoStyles.plan}>
          <div className={autoStyles.idea}>
            <label className={autoStyles.fieldTitle} htmlFor="auto-idea">一句话想法（可不填）</label>
            <input id="auto-idea" className={styles.input} maxLength={300} placeholder="例如，末班车开回了十年前。" value={shown.idea}
              disabled={locked} onChange={(event) => setIdea(event.target.value)} />
          </div>
          <div>
            <label className={autoStyles.fieldTitle} htmlFor="auto-episodes">集数</label>
            <select id="auto-episodes" className={styles.input} value={shown.episodeCount} disabled={locked}
              onChange={(event) => setSelectedEpisodeCount(Number(event.target.value))}>
              {EPISODE_COUNTS.map((value) => <option key={value} value={value}>{value} 集</option>)}
            </select>
          </div>
          <div>
            <label className={autoStyles.fieldTitle} htmlFor="auto-seconds">每集时长</label>
            <select id="auto-seconds" className={styles.input} value={shown.seconds} disabled={locked}
              onChange={(event) => setSelectedSeconds(Number(event.target.value))}>
              {SECONDS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>
        </div>
        <fieldset className={autoStyles.frames} disabled={locked}>
          <legend className={autoStyles.fieldTitle}>画面比例</legend>
          <div role="group" aria-label="画面比例">
            {FRAMES.map((option) => (
              <button key={option.value || "auto"} type="button" aria-pressed={frame === option.value} onClick={() => setFrame(option.value)}>{option.label}</button>
            ))}
          </div>
        </fieldset>
        <details className={autoStyles.settings}>
          <summary>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="M3 7h3m6 0h9M3 17h9m6 0h3" /><circle cx="9" cy="7" r="3" /><circle cx="15" cy="17" r="3" />
            </svg>
            高级设置
          </summary>
          <div className={autoStyles.settingsBody}>
            <p className={styles.helper}>留空由 AI 决定。填写的创作要求将作为硬性限制。</p>
            <label className={styles.label} htmlFor="auto-work-title">作品名（可选）</label>
            <input id="auto-work-title" className={styles.input} maxLength={LIMITS.title} value={pending?.title ?? title}
              placeholder="给短剧起个名字" disabled={locked} onChange={(event) => setTitle(event.target.value)} />
            <label className={styles.label} htmlFor="auto-genre">题材</label>
            <input id="auto-genre" className={styles.input} maxLength={20} value={shown.genre} disabled={locked} onChange={(event) => setGenre(event.target.value)} />
            <label className={styles.label} htmlFor="auto-audience">目标观众</label>
            <input id="auto-audience" className={styles.input} maxLength={40} value={shown.audience} disabled={locked} onChange={(event) => setAudience(event.target.value)} />
            <label className={styles.label} htmlFor="auto-characters">出场人物最多（人）</label>
            <input id="auto-characters" className={styles.input} inputMode="numeric" value={shown.maxCharacters} disabled={locked} onChange={(event) => setMaxCharacters(event.target.value)} />
            <label className={styles.label} htmlFor="auto-locations">地点最多（个）</label>
            <input id="auto-locations" className={styles.input} inputMode="numeric" value={shown.maxLocations} disabled={locked} onChange={(event) => setMaxLocations(event.target.value)} />
            <label className={styles.label} htmlFor="auto-forbidden">禁止的题材或元素（用逗号分隔）</label>
            <input id="auto-forbidden" className={styles.input} maxLength={110} value={shown.forbidden} disabled={locked} onChange={(event) => setForbidden(event.target.value)} />
            <label className={styles.label} htmlFor="auto-ending">结局要求</label>
            <input id="auto-ending" className={styles.input} maxLength={100} value={shown.ending} disabled={locked} onChange={(event) => setEnding(event.target.value)} />
            <label className={styles.label} htmlFor="auto-rounds">最多修改轮次</label>
            <select id="auto-rounds" className={styles.input} value={shown.rounds} disabled={locked} onChange={(event) => setRounds(Number(event.target.value))}>
              {[0, 1, 2].map((value) => <option key={value} value={value}>{value} 轮</option>)}
            </select>
            <label className={styles.label} htmlFor="auto-budget">调用预算（次，默认 {hardCap}）</label>
            <input id="auto-budget" className={styles.input} inputMode="numeric" placeholder={String(hardCap)} value={shown.budget} disabled={locked} onChange={(event) => { setBudget(event.target.value); setError(null); }} />
            <label className={styles.label} htmlFor="auto-material-title">我的参考资料（剧本、字幕或笔记文字，可不填）</label>
            <input id="auto-material-title" className={styles.input} maxLength={60} placeholder="资料名称" value={shown.materialTitle} disabled={locked} onChange={(event) => setMaterialTitle(event.target.value)} />
            <textarea className={styles.input} aria-label="资料文字" rows={3} maxLength={6000} value={shown.materialText} disabled={locked} onChange={(event) => setMaterialText(event.target.value)} />
            <label className={styles.check}>
              <input type="checkbox" checked={shown.materialRights} disabled={locked} onChange={(event) => setMaterialRights(event.target.checked)} />
              我拥有这份资料的使用权限。AI 只分析结构和需求，不复制台词、人物组合或具体情节。
            </label>
            {readyProviders.length > 1 || (strayProvider && readyProviders.length > 0) ? (
              <>
                <label className={styles.label} htmlFor="auto-provider">模型服务</label>
                <select id="auto-provider" className={styles.input} value={shown.providerKey} disabled={locked}
                  onChange={(event) => setSelectedProvider(event.target.value as TitleWritingProviderKey)}>
                  {strayProvider ? <option value={shown.providerKey} disabled>{options?.providers.find((item) => item.providerKey === shown.providerKey)?.label ?? shown.providerKey}{shown.providerKey ? "（暂不可用）" : "原请求未指定"}</option> : null}
                  {readyProviders.map((item) => <option key={item.providerKey} value={item.providerKey}>{item.label}</option>)}
                </select>
              </>
            ) : null}
            <h2 className={autoStyles.mediaTitle}>分镜设置</h2>
            <fieldset className={autoStyles.source} disabled={locked} data-testid="auto-storyboard-source">
              <legend className={styles.label}>分镜来源</legend>
              <label className={styles.check}>
                <input type="radio" name="auto-storyboard-source" checked={shown.storyboardSource === "model"} disabled={locked}
                  onChange={() => setStoryboardSource("model")} />
                用模型生成
              </label>
              <label className={styles.check}>
                <input type="radio" name="auto-storyboard-source" checked={shown.storyboardSource === "upload"} disabled={locked}
                  onChange={() => setStoryboardSource("upload")} />
                自己上传图片
              </label>
            </fieldset>
            {shown.storyboardSource === "model" ? (
              <>
                <fieldset className={autoStyles.providers} disabled={locked || !!imageLock} data-testid="auto-storyboard-image-provider">
                  <legend className={styles.label}>{imageLock ? "生图模型（后台已指定）" : "生图模型"}</legend>
                  <label className={styles.check}>
                    <input type="radio" name="auto-storyboard-image-provider" checked={shown.storyboardImageProvider === "openai-media"}
                      onChange={() => setStoryboardImageProvider("openai-media")} />
                    OpenAI {openaiImage?.model}
                  </label>
                  <p className={styles.helper} data-testid="auto-storyboard-openai-status">{imagePriceNote(openaiImage)}</p>
                  <label className={styles.check}>
                    <input type="radio" name="auto-storyboard-image-provider" checked={shown.storyboardImageProvider === "dashscope-media"}
                      onChange={() => setStoryboardImageProvider("dashscope-media")} />
                    百炼 {dashscopeImage?.model}
                  </label>
                  <p className={styles.helper} data-testid="auto-storyboard-dashscope-status">{imagePriceNote(dashscopeImage)}</p>
                </fieldset>
                <label className={styles.check}>
                  <input type="checkbox" checked={shown.autoStoryboardAfterScripts} disabled={locked}
                    onChange={(event) => setAutoStoryboardAfterScripts(event.target.checked)} />
                  分镜就绪后自动打开生图报价
                </label>
                <p className={styles.helper}>剧本通过审核、写入分集并备好镜头后才能报价。确认费用后才会生成图片。</p>
              </>
            ) : (
              <p className={styles.helper} data-testid="auto-storyboard-upload-note">{formatStoryboardUploadSourceNote()}</p>
            )}
            {options ? (
              <details className={autoStyles.serviceStatus}>
                <summary>查看生图、配音与成片服务状态</summary>
                <p className={styles.helper} data-testid="auto-storyboard-image-status">
                  {shown.storyboardSource === "upload" ? "分镜图片由你上传。" : imageReady
                    ? "生图已接通，确认费用后才生成。"
                    : `生图暂未接通。${creatorFacing(options.media.missing.find((item) => item.includes("生图")) ?? "后台还没有启用生图模型、密钥或单价。")}仍可写剧本或自行上传图片。`}
                </p>
                <p className={styles.helper} data-testid="auto-voice-status">
                  {voiceReady ? "正式配音已接通，选好音色并确认费用后才生成。"
                    : `还没有接通正式配音。${creatorFacing(options.media.missing.find((item) => item.includes("配音") || item.includes("语音")) ?? "后台还没有启用配音模型和密钥。")}仍可查看对白。`}
                  {media?.voiceProvider?.vendor === "bailian" ? " 当前服务为阿里云百炼。" : ""}
                </p>
                <p className={styles.helper} data-testid="auto-finished-video-status">
                  {options.media.realProviders.includes(AUTO_CREATION_VIDEO_PROVIDER)
                    ? options.media.missing.some((item) => item.includes("成片合成") || item.includes("成片导出"))
                      ? "视频生成已接通，成片合成或导出暂不可用。" : "真实视频与成片已接通，需单独审核并确认费用。"
                    : "还没有接通真实视频与成片，分镜就绪后可复制提示词。"}
                </p>
              </details>
            ) : null}
          </div>
        </details>

        <div className={autoStyles.footer}>
          <section className={autoStyles.review} aria-label="本次创作" data-testid="auto-plan">
            {!loaded ? <p className={styles.helper} role="status">正在读取服务端配置…</p> : null}
            {unavailable ? (
              <div className={autoStyles.issue}>
                <span role="status">{canInspect ? "首页自动创作暂未开启。" : unavailable}</span>
                {canInspect && <a href="/admin/features#auto-creation" target="_blank" rel="noopener noreferrer">查看后台配置 ↗</a>}
                <button type="button" disabled={busy} onClick={recheck}>重新检查</button>
              </div>
            ) : null}
            {loaded && options && !unavailable ? (
              <div className={autoStyles.usage}>
                <div className={autoStyles.mediaLine} data-testid="mobile-media-status">
                  <span>生图 <strong data-missing={!imageReady && shown.storyboardSource === "model"}>{imageStatus}</strong></span>
                  <span>配音 <strong data-missing={!voiceReady}>{voiceStatus}</strong></span>
                </div>
                <p>预计调用 <strong>{normal}</strong> 次{!budgetProblem && <>，最多 <strong>{budgetValue}</strong> 次</>}。金额{formatAutoCreationBillingAmount(options.billing)}，以服务商账单为准。</p>
                <details className={autoStyles.usageDetails}>
                  <summary>查看用量明细</summary>
                  <ul className={autoStyles.list}>
                    {shownGenre ? <li data-testid="auto-confirm-genre">题材：{shownGenre}</li> : null}
                    <li data-testid="auto-provider-target">模型：{providerText}（所有阶段使用同一个模型，不会自动改用其他服务）</li>
                    <li data-testid="auto-calls">调用次数：正常 {normal} 次；含最多 {shown.rounds} 轮修改（每轮最多改 {autoCreationRevisionsPerRound(shown.episodeCount)} 集并复查）最坏 {worst} 次；
                      包括你确认的续跑重发（{AUTO_CREATION_RESEND_ALLOWANCE} 次）在内，本次预算上限 {budgetValue} 次，不会超出。</li>
                    <li data-testid="auto-billing-note">每次输出上限 {options.maxOutputTokensPerCall} tokens，输入不超过约 {options.maxPromptChars} 字。{formatAutoCreationStartBillingNote(options.billing)}。</li>
                    <li>管理员限额：最近 24 小时最多 {options.maxCallsPerDay} 次调用（与其他 AI 创作共用），同时最多 {options.maxActiveRuns} 个创作任务。</li>
                    <li data-testid="auto-research-mode">研究方式：内置资料快照 {research?.builtInSources} 条（其中可读的市场资料 {research?.readableMarketSources} 条）
                      {research?.fetchEnabled ? `，并读取公开页面（${research.allowedHosts.join("、")}）` : "；服务端未开启公开页面读取"}；没有视频画面分析能力，只分析文字。
                      {research?.expectedMode === "limited" ? "预计为「AI 创作策划」：市场证据不可用，受众待验证；方法资料和你的资料仍可作为方法引用，不是实时市场验证。最终以开始后服务端保存的资料快照为准。" : null}</li>
                    <li>每集时长是写作目标，不代表成片长度。完成后保存为「AI 自动生成草稿」，机器质量检查不等于人工审核，也不会自动发布。</li>
                    <li data-testid="auto-media-delivery">{creatorFacing(formatAutoCreationMediaDeliveryNote(options.media))}</li>
                  </ul>
                </details>
              </div>
            ) : null}
            {providerChanged ? (
              <p data-testid="auto-provider-changed" role="status" className={styles.warning}>服务端当前配置已变化：原请求的模型服务或模型现在不可用。重试仍原样发送原请求，由服务端决定是否接受，不会改用其他服务或模型。</p>
            ) : null}
            {loaded && !frozen && target.kind === "blocked" && !unavailable ? <p role="status" className={styles.warning}>{target.reason}</p> : null}
            {budgetProblem ? <p className={styles.warning} role="status">{budgetProblem}</p> : null}
            {constraintProblem ? <p className={styles.warning} role="status">{constraintProblem}</p> : null}
            {loaded && needsToken && options && !unavailable ? (
              <>
                <label className={styles.label} htmlFor="auto-token">AI 自动创作的操作者令牌</label>
                <input id="auto-token" className={styles.input} type="password" autoComplete="off" value={token} disabled={busy} onChange={(event) => setToken(event.target.value)} />
              </>
            ) : null}
          </section>
          <div className={autoStyles.launch}>
            <button className={`${styles.primary} ${autoStyles.start}`} type="button" disabled={busy || access.blocked || !loaded || (!pending?.projectId && unavailable !== null)} onClick={() => void start()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
                <path d="m10 3 2.5 7.5L20 13l-7.5 2.5L10 23l-2.5-7.5L1 13l6.5-2.5L10 3ZM19 2v6m-3-3h6" />
              </svg>
              {busy ? "正在启动…" : pending && !access.blocked ? "重试上次请求" : "开始创作"}
            </button>
          </div>
        </div>
        {access.reason ? <p className={styles.warning} role="status">{access.reason}</p> : null}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
      </div>
    </section>
    <MediaSummary image={imageStatus} voice={voiceStatus} writing={writingStatus} />
    </div>
  );
}
