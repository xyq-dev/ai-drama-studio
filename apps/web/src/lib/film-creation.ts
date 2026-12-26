import {
  AUTO_CREATION_MAX_REVISION_ROUNDS, autoCreationNormalCalls, autoCreationStartSchema,
  filmPolicySchema, filmProductionStartSchema, isActiveModelChannel,
  type AutoCreationOptionsView, type FilmProductionOptions, type FilmProductionStart,
} from "@ai-drama/contracts";
import { AutoCreationClient, autoOptionsUnavailable, normalizeAutoOptions, type AutoStartBody } from "./auto-creation-client";
import { writingTaskCap } from "./writing-quota";
import { suggestTitle } from "./beginner-start";
import { storyEndings, storyPaces, subgenresFor } from "./film-genres";
import { FilmProductionClient } from "./film-production-client";
import { isEntityId, tokenRequired } from "./title-writing-client";

// Only known missing production capabilities allow the independently authorized writer.
// Unknown errors, denied access, disabled skills and missing storage must stay blocked.
const mediaGaps = new Set([
  "FILM_DISABLED", "FILM_TEXT_MODEL_UNAVAILABLE", "FILM_VISION_UNVERIFIED", "FILM_MODEL_CONFIG_REQUIRED",
  "FILM_PRICE_UNAVAILABLE", "FILM_IMAGE_CONFIG_REQUIRED", "FILM_MEDIA_UNAVAILABLE", "FILM_LOCAL_MEDIA_UNAVAILABLE",
  "FILM_IMAGE_PROFILE_UNSUPPORTED", "FILM_TTS_ARCHIVE_REQUIRED", "FILM_TTS_DISABLED", "FILM_VIDEO_CONFIG_REQUIRED", "FILM_TTS_PRICE_REQUIRED", "FILM_TTS_UNAVAILABLE",
]);

export function writingOnly(options: FilmProductionOptions | null) {
  return !!options && options.storageReady && options.entryModes.includes("idea") && options.supportedAspectRatios.includes("9:16")
    && options.blockers.length > 0 && options.blockers.every(b => mediaGaps.has(b?.code))
    && (!options.enabled || !options.executorReady);
}

export function writingSuffix(style: string) {
  return ` 画面比例9:16。${style.trim() ? ` 风格：${style.trim()}。` : ""}`;
}

type Direction = { genre?: string; subgenre?: string; pace?: string; endingRequirement?: string };
// Only the writing route uses this field. Legacy drafts expressed limits via policy.maxCalls.
type WritingInput = FilmProductionStart & { writingBudget?: number | null };
export type FilmStartDraft = WritingInput & Direction;

// V23 never accepted a writer limit above its ceiling. Larger values were media defaults.
export function restoredWritingBudget(input: WritingInput) {
  if (input.writingBudget !== undefined) return input.writingBudget;
  // Turning review off temporarily lowered the visible limit, but did not clear an author's saved number.
  const priorCap = writingTaskCap(input.settings.episodeCount, AUTO_CREATION_MAX_REVISION_ROUNDS);
  return priorCap !== null && input.policy.maxCalls <= priorCap ? input.policy.maxCalls : null;
}

// The home form also holds text-only requests. Do not give video/media retries the writer's third round.
export const writingDraftPolicySchema = filmPolicySchema.extend({
  maxRevisionRounds: autoCreationStartSchema.shape.revisionRounds,
});
const writingJournalSchema = filmProductionStartSchema.safeExtend({
  policy: writingDraftPolicySchema, writingBudget: autoCreationStartSchema.shape.callBudget,
});

export function validGenre(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

// Only restore visible options. A stale child selection must never follow a new parent.
export function storyDirection({ genre, subgenre, pace, endingRequirement }: Direction): Direction {
  const parent = validGenre(genre) ? genre.trim() : "";
  return {
    ...(parent ? { genre: parent } : {}),
    ...(subgenre && subgenresFor(parent).includes(subgenre) ? { subgenre } : {}),
    ...(pace && storyPaces.includes(pace) ? { pace } : {}),
    ...(endingRequirement && storyEndings.includes(endingRequirement) ? { endingRequirement } : {}),
  };
}

function originalBrief(runKey: string, genre = "", ending = "") {
  if (ending) return `请${genre ? `以「${genre}」为题材` : "自主选择题材，"}原创中文短剧，自主选择人物和场景。用可拍摄的动作和对白推动情节。创意种子 ${runKey.slice(0, 8)} 仅用于区分选题，不写入正文。`;
  if (genre) return `请以「${genre}」为题材原创中文短剧，自主选择人物和场景。用可拍摄的动作和对白推动情节，结尾呼应开场。创意种子 ${runKey.slice(0, 8)} 仅用于区分选题，不写入正文。`;
  return `请自主选择题材、人物和场景，原创中文短剧。开场设置悬念，用可拍摄的动作和对白推动冲突，结尾有反转。创意种子 ${runKey.slice(0, 8)} 仅用于区分选题，不写入正文。`;
}

export function activeWriter(options: AutoCreationOptionsView | null) {
  if (!options || !Number.isSafeInteger(options.revisionRounds?.max) || options.revisionRounds.max < 0 || autoOptionsUnavailable(options) || tokenRequired(options) || !isActiveModelChannel(options.defaultProvider)) return null;
  const provider = options.providers.find(p => p?.providerKey === options.defaultProvider);
  return provider?.ready && provider.defaultModel && Array.isArray(provider.models) && provider.models.includes(provider.defaultModel) ? provider : null;
}

// The text service accepts call counts only. Never translate a monetary limit into
// unpriced consent, submit the author's script as an idea, or authorize media.
export function writingRequest(input: WritingInput, options: AutoCreationOptionsView, runKey?: string, direction: Direction | string = {}): AutoStartBody {
  const { genre = "", subgenre, pace, endingRequirement = "" } = storyDirection(typeof direction === "string" ? { genre: direction } : direction);
  const provider = activeWriter(options);
  if (!provider?.defaultModel) throw Error("编剧配置已变化，请刷新后重新确认。");
  const { episodeCount, episodeSeconds, aspectRatio, style } = input.settings;
  const { maxCalls, maximumAmount, allowUnpricedCalls, maxRevisionRounds } = input.policy;
  const brief = input.idea.trim() || (runKey && isEntityId(runKey) ? originalBrief(runKey, genre, endingRequirement) : "");
  if (input.entry !== "idea" || input.policy.autoVideo || !brief || maximumAmount !== undefined || !allowUnpricedCalls)
    throw Error("自动编剧仅支持按调用次数计费，请确认本次费用方式。");
  if (episodeCount < 1 || episodeCount > 6 || ![60, 90].includes(episodeSeconds) || aspectRatio !== "9:16")
    throw Error("自动编剧支持 1–6 集，每集 60 或 90 秒，画幅为 9:16。");
  const revisionRounds = Math.min(maxRevisionRounds, options.revisionRounds.max);
  const ceiling = writingTaskCap(episodeCount, revisionRounds, options.unlimitedCalls);
  const callBudget = ceiling === null ? restoredWritingBudget(input)
    : input.writingBudget === undefined ? Math.min(maxCalls, ceiling) : input.writingBudget;
  if (ceiling !== null && (callBudget === null || callBudget > ceiling)) throw Error("调用上限已变化，请刷新后重新确认。");
  if (callBudget !== null && callBudget < autoCreationNormalCalls(episodeCount)) throw Error(`本次编剧至少需要 ${autoCreationNormalCalls(episodeCount)} 次调用。`);
  const idea = brief + writingSuffix(style);
  if (idea.length > 300) throw Error("故事想法、画幅与风格合计不能超过 300 字，请缩短后重试。");
  const request: AutoStartBody = {
    idea, episodeCount, episodeSeconds, revisionRounds, callBudget,
    providerKey: provider.providerKey, model: provider.defaultModel,
    constraints: { genre, ...(subgenre ? { subgenre } : {}), ...(pace ? { pace } : {}),
      audience: "", maxCharacters: null, maxLocations: null, forbiddenThemes: [], endingRequirement },
    materials: [], autoStoryboardAfterScripts: false, storyboardSource: "upload",
  };
  if (!autoCreationStartSchema.safeParse(request).success) throw Error("请检查编剧设置和可用模型。");
  return request;
}

export type NewFilmRequest = Direction & {
  projectKey: string; runKey: string; projectId: string | null;
  input: WritingInput; writing: AutoStartBody | null; creator: boolean;
};
// Preflight, launch and same-key replay must see the same brief, including for old journals.
// Keep the author’s text intact in the project premise and do not annotate imported scripts.
function videoDirectionPrefix(direction: Direction) {
  const { genre, subgenre, pace, endingRequirement } = storyDirection(direction);
  return [genre && `剧本类型：${genre}。`, subgenre && `细分题材：${subgenre}。`,
    pace && `剧情节奏：${pace}。`, endingRequirement && `结局方式：${endingRequirement}。`].filter(Boolean).join("");
}

export function filmInputForRequest(request: NewFilmRequest): FilmProductionStart {
  const { input, runKey, genre, endingRequirement } = request;
  if (input.entry !== "idea" || !input.policy.autoVideo) return input;
  const prefix = videoDirectionPrefix(request);
  if (!prefix) return input;
  if (!input.idea && !request.subgenre && !request.pace && !endingRequirement)
    return { ...input, idea: originalBrief(runKey, genre) };
  return { ...input, idea: `${prefix}\n${input.idea || originalBrief(runKey, genre, endingRequirement)}` };
}

function consistentDirection(value: NewFilmRequest) {
  const fields = ["genre", "subgenre", "pace", "endingRequirement"] as const;
  const clean = value.input.entry === "idea" ? storyDirection(value) : {};
  return fields.every(key => value[key] === clean[key] &&
    (!value.writing || (value.writing.constraints?.[key] ?? "") === (clean[key] ?? "")));
}

export const NEW_FILM_PENDING = "ads-workbench-draft:film:new:pending";
export const NEW_FILM_DRAFT = "ads-workbench-draft:film:new:form";

export function readNewFilmRequest(): NewFilmRequest | null {
  const raw = sessionStorage.getItem(NEW_FILM_PENDING);
  if (!raw) return null;
  const value = JSON.parse(raw) as NewFilmRequest;
  // Validate a blank journal against its *frozen* brief, never invent a new one on reload.
  const blank = value?.writing && value.input?.idea === "";
  const input = blank ? { ...value.input, idea: value.writing?.idea } : value?.input;
  if (!isEntityId(value?.projectKey) || !isEntityId(value.runKey) || typeof value.creator !== "boolean" ||
      (value.projectId !== null && !isEntityId(value.projectId)) ||
      !(value.writing ? writingJournalSchema : filmProductionStartSchema).safeParse(input).success ||
      !consistentDirection(value) ||
      (value.input.entry === "idea" ? value.input.authorScript !== undefined : !!value.input.idea) ||
      (blank && value.writing?.idea !== originalBrief(value.runKey, value.genre, value.endingRequirement) + writingSuffix(value.input.settings.style)) ||
      (value.writing !== null && (!autoCreationStartSchema.safeParse(value.writing).success ||
        value.writing.storyboardSource !== "upload" || value.writing.autoStoryboardAfterScripts ||
        (value.input.writingBudget !== undefined ? value.writing.callBudget !== value.input.writingBudget :
          value.writing.callBudget === null || !Number.isInteger(value.writing.callBudget) || value.writing.callBudget > value.input.policy.maxCalls) ||
        value.writing.revisionRounds > value.input.policy.maxRevisionRounds ||
        value.writing.episodeCount !== value.input.settings.episodeCount || value.writing.episodeSeconds !== value.input.settings.episodeSeconds ||
        value.input.entry !== "idea" || value.input.policy.autoVideo || !value.input.policy.allowUnpricedCalls || value.input.policy.maximumAmount !== undefined))) {
    throw Error("上次请求无法核实，请先在我的作品查看进度。");
  }
  return value;
}

export function retainRequest(request: NewFilmRequest) {
  const previous = readNewFilmRequest();
  if (previous && previous.runKey !== request.runKey) throw Error("上次请求尚未确认，请刷新后核实。");
  sessionStorage.setItem(NEW_FILM_PENDING, JSON.stringify(request));
}

export function releaseRequest(request: NewFilmRequest) {
  if (readNewFilmRequest()?.runKey === request.runKey) sessionStorage.removeItem(NEW_FILM_PENDING);
}

// Only the explicit submit handler calls this. A lost receipt reuses both identities,
// including when creation succeeded but the browser did not receive the project ID.
export async function submitNewFilm(request: NewFilmRequest, film: FilmProductionClient,
  writer: AutoCreationClient, onCreated: (next: NewFilmRequest) => void, live: () => boolean) {
  const { input, writing, projectKey, runKey } = request;
  let id = request.projectId;
  if (!id) {
    const { episodeCount, episodeSeconds } = input.settings;
    const source = input.entry === "script" ? input.authorScript! : input.idea;
    const plan = episodeCount <= 6 && [60, 90].includes(episodeSeconds)
      ? { episodeCount, targetEpisodeSeconds: episodeSeconds } : {};
    const { body } = await film.studio.write<{ id: string }>({ path: "/projects", idempotencyKey: projectKey,
      body: { title: suggestTitle(source) || (input.policy.autoVideo || writing ? `AI 原创短剧 · ${projectKey.slice(0, 8)}` : "未命名作品"), premise: input.entry === "idea" && source.length <= 4000 ? source : "",
        ...plan, ...(request.creator ? { writingStart: true } : {}) } });
    if (!isEntityId(body?.id)) throw Error("未收到作品编号，请核实原请求。");
    if (!live()) return;
    id = body.id;
    const saved = { ...request, projectId: id };
    retainRequest(saved);
    onCreated(saved);
  }
  if (!live()) return;
  if (writing) {
    const run = await writer.start(id, writing, { token: "", idempotencyKey: runKey });
    return `/projects/${id}/film?view=script&writing=${run.runId}`;
  }
  const run = await film.submit({ ...film.startRequest(id, filmInputForRequest(request)), key: runKey });
  if (!isEntityId(run.id)) throw Error("未收到制作任务编号，请核实原请求。");
  return `/projects/${id}/film?run=${run.id}`;
}

export async function currentWriter(writer: AutoCreationClient) {
  return normalizeAutoOptions(await writer.options());
}
