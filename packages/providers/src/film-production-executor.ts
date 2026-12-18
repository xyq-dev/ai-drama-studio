import { z } from "zod";
import { filmCanonical, filmHash, filmScopeWithin } from "@ai-drama/domain";
import {
  FILM_MEDIA_ID_MAX_LENGTH, FILM_PACKAGE_SCHEMA, FILM_SKILL_VERSION, FilmNotSentError, filmMediaObjectSchema, filmPauseBefore, filmShotPlanSchema, filmVideoPromptSchema,
  type FilmArtifact, type FilmArtifactDraft, type FilmArtifactRef, type FilmBlocker,
  type FilmExecutionContext, type FilmExecutionRequest, type FilmExecutionResult, type FilmGenerationUnit,
  type FilmMediaObject, type FilmOperationPlan, type FilmPackageManifest, type FilmProductionExecutor,
  type FilmProductionRun, type FilmShot, type FilmValidation,
} from "@ai-drama/contracts";
import { type WritingExchange, type WritingRequest } from "./text-writing";
import { filmFrameMatchesAspectRatio } from "./film-media-io";
import {
  FILM_STAGE_SCHEMAS, filmActingSchema, filmAssetCatalogSchema, filmCharactersSchema, filmReviewSchema,
  filmReviewSystem, filmScreenplaySchema, filmStageSystem, filmTreatmentSchema, filmVisionAnswerSchema, filmVisionSystem,
} from "./film-production-prompts";

export interface FilmModelPort {
  quote?(run: FilmProductionRun, kind: "text" | "vision"): Promise<{ maximumAmount?: string; currency?: "CNY" | "USD" }>;
  ready(autoVideo?: boolean): Promise<{ ready: boolean; blockers: FilmBlocker[] }>;
  /** Freeze server-selected model/configuration versions; result MUST NOT contain credentials. */
  freeze(run: FilmProductionRun): Promise<Record<string, unknown>>;
  send(context: FilmExecutionRequest, request: Omit<WritingRequest, "model">, kind: "text" | "vision"): Promise<WritingExchange>;
}
export interface FilmMediaPort {
  ready(): ReturnType<FilmProductionExecutor["ready"]>;
  freeze(run: FilmProductionRun): Promise<Record<string, unknown>>;
  freezeDeferred?: FilmProductionExecutor["freezeDeferred"];
  video?(request: FilmExecutionRequest): Promise<FilmExecutionResult>;
  quote(run: FilmProductionRun, kind: "image" | "tts" | "video", metadata: Record<string, unknown>): Promise<{ maximumAmount?: string; currency?: "CNY" | "USD" }>;
  image(request: FilmExecutionRequest, input: { key: string; prompt: string; shot?: FilmShot; assetId?: string }): Promise<FilmExecutionResult>;
  speech(request: FilmExecutionRequest, shot: FilmShot, line: FilmShot["dialogue"][number]): Promise<FilmExecutionResult>;
  compose(request: FilmExecutionRequest, episodeNo: number): Promise<FilmExecutionResult>;
  poll(request: FilmExecutionRequest): Promise<FilmExecutionResult>;
  readImage(run: FilmProductionRun, object: FilmMediaObject): Promise<{ mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string }>;
}
export const FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION = "重做当前镜头分镜图，保留已采用剧情与表演。";
function frameRegeneration(context: FilmExecutionContext, shotId: string) {
  if (!context.instruction) return undefined;
  const change = context.run.rework;
  const rerender = change?.stage === "cinedance" && change.targetKind === "frame" && change.scope.shotIds.includes(shotId)
    && context.instruction === FILM_DEFAULT_FRAME_REGENERATION_INSTRUCTION;
  return { mode: rerender ? "rerender" : "modify", instruction: context.instruction };
}
const passed = (message = "结构和确切来源检查通过"): FilmValidation => ({ status: "passed", checks: [{ code: "STRUCTURE_AND_SOURCE", passed: true, message }] });
const rejected = (code: string, message: string): FilmExecutionResult => ({ outcome: "rejected", code, message, retryable: false });
const ref = (a: FilmArtifact): FilmArtifactRef => ({ artifactId: a.id, contentHash: a.contentHash });
export function filmCurrentArtifacts(run: FilmProductionRun): FilmArtifact[] {
  return run.artifacts.filter(a => a.current && !a.stale && (["policy_accepted", "human_approved"].includes(a.acceptance)
    || a.kind === "configuration" && a.acceptance === "validated" && a.adoption?.mode === "configuration-lock"));
}
export function filmFindArtifact(run: FilmProductionRun, key: string): FilmArtifact | undefined { return filmCurrentArtifacts(run).find(a => a.key === key); }
export function filmAllShots(run: FilmProductionRun): Array<{ shot: FilmShot; artifact: FilmArtifact }> {
  const shots = new Map<string, { shot: FilmShot; artifact: FilmArtifact }>();
  for (const artifact of filmCurrentArtifacts(run).filter(a => a.kind === "shot_plan"))
    for (const shot of filmShotPlanSchema.parse(artifact.content).shots) shots.set(shot.shotId, { shot, artifact });
  for (const artifact of filmCurrentArtifacts(run).filter(a => a.kind === "shot")) {
    const shot = filmShotPlanSchema.parse({ shots: [artifact.content] }).shots[0]!; shots.set(shot.shotId, { shot, artifact });
  }
  return [...shots.values()].sort((a, b) => a.shot.episodeNo - b.shot.episodeNo || a.shot.shotNo - b.shot.shotNo);
}
function episodes(run: FilmProductionRun): number[] { return Array.from({ length: run.input.settings.episodeCount }, (_, index) => index + 1); }
function authorArtifact(run: FilmProductionRun): FilmArtifact | undefined {
  if (run.input.entry === "idea") return undefined;
  const artifact = filmFindArtifact(run, "author-script");
  return artifact?.kind === "author_script" && typeof artifact.content.body === "string" ? artifact : undefined;
}
function authorText(run: FilmProductionRun): string | undefined {
  const original = authorArtifact(run)?.content.body;
  return typeof original === "string" ? original : run.input.entry === "script" ? run.input.authorScript : undefined;
}
function textSource(artifact: FilmArtifact, options: { original?: string; authorReference?: Record<string, unknown>; inlineOriginal: boolean; structured: boolean }) {
  const content = { ...artifact.content }; let projected = false;
  if (typeof content.body === "string" && (content.body === options.original || options.original && options.structured && Array.isArray(content.scenes))) {
    content.bodySource = content.body === options.original ? options.authorReference : ref(artifact);
    delete content.body; projected = true;
  }
  if (options.inlineOriginal && options.original && Array.isArray(content.scenes)) {
    const original = options.original;
    content.scenes = content.scenes.map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const scene = item as Record<string, unknown>, excerpt = scene.sourceExcerpt;
      if (typeof excerpt !== "string" || !excerpt.length) return item;
      const start = original.indexOf(excerpt); if (start < 0) return item;
      const selected = { ...scene }; delete selected.sourceExcerpt;
      selected.sourceExcerptReference = { source: "authorScript", startUtf16: start, endUtf16: start + excerpt.length };
      projected = true; return selected;
    });
  }
  return { id: artifact.id, key: artifact.key, contentHash: artifact.contentHash, content, ...(projected ? { contextView: "structured-scenes" } : {}) };
}
function numbers(context: FilmExecutionContext): number[] {
  const { run } = context, scope = run.rework?.scope ?? run.input.scope;
  if (scope.episodeNos.length) return scope.episodeNos;
  if (scope.sceneIds.length || scope.shotIds.length) {
    const located = filmAllShots(run).filter(s => scope.sceneIds.includes(s.shot.sceneId) || scope.shotIds.includes(s.shot.shotId));
    const scenes = filmCurrentArtifacts(run).filter(a => a.kind === "treatment_scene" && scope.sceneIds.some(id => a.scope.sceneIds.includes(id)));
    const values = [...new Set([...located.map(s => s.shot.episodeNo), ...scenes.flatMap(a => a.scope.episodeNos)])];
    if (values.length) return values;
  }
  return episodes(run);
}
function overlaps(artifact: FilmArtifact, run: FilmProductionRun): boolean {
  const scope = run.rework?.scope;
  // The full catalog remains project-wide even when its scope records only the previous edit.
  if (artifact.kind === "asset_catalog") return Boolean(scope);
  return Boolean(scope && ((!scope.episodeNos.length || !artifact.scope.episodeNos.length || artifact.scope.episodeNos.some(n => scope.episodeNos.includes(n)))
    && (!scope.sceneIds.length || artifact.scope.sceneIds.some(id => scope.sceneIds.includes(id)) || ["treatment", "screenplay", "acting", "shot_plan"].includes(artifact.kind))
    && (!scope.shotIds.length || artifact.scope.shotIds.some(id => scope.shotIds.includes(id)) || artifact.kind === "shot_plan")));
}
function usable(context: FilmExecutionContext, key: string): FilmArtifact | undefined {
  const artifact = filmFindArtifact(context.run, key), change = context.run.rework;
  if (!artifact || !change || change.stage !== context.stage || !overlaps(artifact, context.run)) return artifact;
  const target = change.targetKind;
  const isTarget = target ? artifact.kind === target : context.stage === "cinedance" ? artifact.kind === "shot_plan"
    : context.stage === "screenplay" ? artifact.kind === "screenplay" || artifact.kind === "screenplay_candidate"
    : context.stage === "assets" ? artifact.kind === "asset_catalog" : artifact.kind === context.stage;
  return isTarget && artifact.generation !== context.run.generation ? undefined : artifact;
}
function latestScriptCandidate(run: FilmProductionRun, episodeNo: number): FilmArtifact | undefined {
  return filmCurrentArtifacts(run).filter(a => a.kind === "screenplay_candidate" && a.scope.episodeNos.includes(episodeNo)
    && (!run.rework || run.rework.stage !== "screenplay" || a.generation === run.generation)).at(-1);
}
function inputsFor(context: FilmExecutionContext, kind: FilmOperationPlan["kind"], metadata: Record<string, unknown>): FilmArtifact[] {
  const { run, stage } = context, episodeNo = Number(metadata.episodeNo), shot = filmAllShots(run).find(s => s.shot.shotId === metadata.shotId);
  const all = filmCurrentArtifacts(run), selected = new Map<string, FilmArtifact>();
  const add = (...keys: string[]) => { for (const key of keys) { const a = filmFindArtifact(run, key); if (a) selected.set(a.id, a); } };
  add("configuration");
  if (stage === "postprocess") {
    if (shot) {
      selected.set(shot.artifact.id, shot.artifact);
      if (kind === "video") add(`frame:${shot.shot.shotId}`, `video_prompt:${shot.shot.shotId}`);
      else add(`screenplay_scene:${shot.shot.sceneId}`, "characters");
    }
    else for (const a of all.filter(a => ["external_video", "generated_video", "speech", "video_package", "shot"].includes(a.kind) && (!episodeNo || a.scope.episodeNos.includes(episodeNo)))) selected.set(a.id, a);
  } else if (kind === "image") {
    if (shot) {
      selected.set(shot.artifact.id, shot.artifact);
      add(`screenplay_scene:${shot.shot.sceneId}`, `acting_scene:${shot.shot.sceneId}`, "characters");
      if (run.input.policy.autoVideo) for (const source of all.filter(a => a.kind === "asset_definition"
        && (shot.shot.characterIds.includes(String(a.content.characterId)) || a.scope.sceneIds.includes(shot.shot.sceneId)))) selected.set(source.id, source);
    }
    else if (filmFindArtifact(run, `asset_definition:${String(metadata.assetId)}`)) add(`asset_definition:${String(metadata.assetId)}`);
    else add("asset_catalog");
  } else if (kind === "vision" && shot) {
    selected.set(shot.artifact.id, shot.artifact);
    add(`frame:${shot.shot.shotId}`, `screenplay_scene:${shot.shot.sceneId}`, `acting_scene:${shot.shot.sceneId}`);
    if (!filmFindArtifact(run, `screenplay_scene:${shot.shot.sceneId}`)) add(`screenplay:${shot.shot.episodeNo}`);
    if (!filmFindArtifact(run, `acting_scene:${shot.shot.sceneId}`)) add(`acting:${shot.shot.episodeNo}`);
    const previous = filmAllShots(run).filter(s => s.shot.sceneId === shot.shot.sceneId && s.shot.shotNo < shot.shot.shotNo).at(-1);
    if (previous) add(`frame:${previous.shot.shotId}`);
  } else {
    if (authorArtifact(run)) add("author-script");
    if (stage !== "synopsis") add("synopsis");
    if (!["synopsis", "characters"].includes(stage)) add("characters");
    if (["treatment", "screenplay", "assets", "acting", "cinedance"].includes(stage)) add("worldbuilding");
    if (stage === "screenplay") {
      add(`treatment:${episodeNo}`);
      if (episodeNo > 1) add(`continuity:${episodeNo - 1}`);
      if (metadata.action === "review") { const candidate = latestScriptCandidate(run, episodeNo); if (candidate) selected.set(candidate.id, candidate); }
    }
    if (["assets", "acting", "cinedance"].includes(stage)) for (const a of all.filter(a => a.kind === "screenplay" && (!episodeNo || a.scope.episodeNos.includes(episodeNo)))) selected.set(a.id, a);
    if (stage === "cinedance") {
      add(`acting:${episodeNo}`);
      const scenes = new Set(all.filter(a => a.kind === "screenplay_scene" && a.scope.episodeNos.includes(episodeNo)).flatMap(a => a.scope.sceneIds));
      for (const a of all.filter(a => a.kind === "asset_definition" && (!a.scope.sceneIds.length || a.scope.sceneIds.some(s => scenes.has(s))))) selected.set(a.id, a);
    }
  }
  return [...selected.values()];
}
function draft(key: string, kind: string, content: Record<string, unknown>, deps: FilmArtifactRef[], episodeNo?: number): FilmArtifactDraft {
  return { key, kind, content, dependencies: deps, validation: passed(), ...(episodeNo ? { scope: { episodeNos: [episodeNo], sceneIds: [], shotIds: [] } } : {}) };
}
function answer(artifacts: FilmArtifactDraft[], completeStage = false, extra: Partial<Extract<FilmExecutionResult, { outcome: "answered" }>> = {}): FilmExecutionResult {
  return { outcome: "answered", artifacts, completeStage, ...extra };
}

/** Check before quoting, reserving or sending. A later configuration change is never permission to proceed. */
export function assertFilmMediaStage(run: FilmProductionRun, kind: FilmOperationPlan["kind"]) {
  const pause = filmPauseBefore(run);
  if (pause === "tts" && (kind === "tts" || kind === "video" || kind === "compose"))
    throw new FilmNotSentError("FILM_AWAITING_TTS", "分镜图和提示词已保存。请配置配音服务、归档和单价，确认后继续。");
  if (pause === "video" && (kind === "video" || kind === "compose"))
    throw new FilmNotSentError("FILM_AWAITING_VIDEO", "分镜和已有配音已保存。请配置视频服务和单价，确认后继续。");
}

/** Eight professional stages, with separately accounted, resumable image/vision/voice sub-operations. */
export class DefaultFilmProductionExecutor implements FilmProductionExecutor {
  constructor(private readonly models: FilmModelPort, private readonly media: FilmMediaPort, private readonly automatic = false) {}

  /** Keeps manual artifact validation without constructing any provider, even for historical polling. */
  static archiveOnly(): FilmProductionExecutor {
    const unavailable = async (): Promise<never> => {
      throw new FilmNotSentError("FILM_DISABLED", "当前渠道不支持自动成片，已有成果仍可查看。");
    };
    return {
      ready: async () => ({ ready: false, blockers: [] }),
      plan: unavailable,
      execute: unavailable,
      validateArtifact: DefaultFilmProductionExecutor.validateLocalArtifact,
    };
  }

  async ready() {
    const [models, media] = await Promise.all([this.models.ready(this.automatic), this.media.ready()]);
    if (this.automatic && models.ready && !models.blockers.length && media.pauseBefore && this.media.freezeDeferred)
      return { ready: true, blockers: [], pauseBefore: media.pauseBefore };
    return { ready: models.ready && media.ready, blockers: [...models.blockers, ...media.blockers] };
  }
  async freezeDeferred(run: FilmProductionRun, pauseBefore?: "video") {
    if (!this.automatic || !this.media.freezeDeferred || !run.input.policy.autoVideo || !filmPauseBefore(run))
      throw new FilmNotSentError("FILM_PROFILE_CHANGED", "当前任务没有可继续授权的制作环节。");
    return this.media.freezeDeferred(run, pauseBefore);
  }
  async plan(context: FilmExecutionContext): Promise<FilmOperationPlan> {
    const planned = await this.planNext(context);
    if (!context.run.input.policy.autoVideo || (planned.kind !== "text" && planned.kind !== "vision")) return planned;
    const quote = await this.models.quote?.(context.run, planned.kind);
    if (!quote?.maximumAmount || quote.currency !== "CNY") throw new FilmNotSentError("FILM_MODEL_PRICE_REQUIRED", "自动制作需要锁定文本与视觉调用上限。");
    return { ...planned, ...quote };
  }
  private async planNext(context: FilmExecutionContext): Promise<FilmOperationPlan> {
    const { run, stage } = context;
    const operation = (key: string, kind: FilmOperationPlan["kind"], metadata: Record<string, unknown> = {}): FilmOperationPlan => {
      if (kind === "tts" || kind === "video") {
        const grant = run.mediaGrants?.find(g => g.media[kind]);
        if (grant) metadata = { ...metadata, mediaGrantHash: grant.hash };
      }
      if (stage === "screenplay" && Number(metadata.episodeNo) > 1) {
        const previous = filmFindArtifact(run, `screenplay:${Number(metadata.episodeNo) - 1}`);
        if (previous) metadata = { ...metadata, previousScriptContext: ref(previous) };
      }
      const sources = inputsFor(context, kind, metadata);
      if (kind === "text" && run.rework?.stage === stage) {
        const target = filmFindArtifact(run, stage === "assets" ? "asset_catalog" : `${stage === "cinedance" ? "shot_plan" : stage}:${String(metadata.episodeNo)}`);
        if (target && !sources.some(a => a.id === target.id)) sources.push(target);
      }
      return { operationKey: key, kind, metadata, dependencies: sources.map(ref) };
    };
    if (!filmFindArtifact(run, "configuration")) return operation("configuration", "local");
    if (stage === "postprocess") {
      assertFilmMediaStage(run, "tts");
      const all = filmAllShots(run);
      if (run.input.policy.audioPolicy === "replace-dialogue") for (const { shot } of all) for (const line of shot.dialogue) {
        const current = filmFindArtifact(run, `speech:${line.lineId}`);
        const redo = run.rework?.targetKind === "speech" && run.rework.lineId === line.lineId && current?.generation !== run.generation;
        if (!current || redo) return { ...operation(`speech:${line.lineId}`, "tts", { shotId: shot.shotId, lineId: line.lineId }), ...await this.media.quote(run, "tts", { text: line.text, characterId: line.characterId }) };
      }
      assertFilmMediaStage(run, "video");
      if (run.input.policy.autoVideo) for (const { shot } of all) {
        if (filmFindArtifact(run, `generated_video:${shot.shotId}`)) continue;
        const metadata = { shotId: shot.shotId };
        return { ...operation(`video:${shot.shotId}`, "video", metadata), ...await this.media.quote(run, "video", metadata) };
      }
      for (const episodeNo of episodes(run)) if (!filmFindArtifact(run, `delivery:${episodeNo}`)) return operation(`compose:${episodeNo}`, "compose", { episodeNo });
      return operation("delivery-complete", "local");
    }
    if (stage === "treatment" || stage === "screenplay" || stage === "acting") {
      for (const episodeNo of numbers(context)) {
        const key = `${stage}:${episodeNo}`;
        const current = usable(context, key);
        if (current) {
          const projected = this.projections(context, stage, current.content, episodeNo);
          if (projected.length || stage === "screenplay" && this.continuity(context, current.content, episodeNo).length)
            return operation(`projections:${key}:${current.id}`, "local", { episodeNo, key });
          continue;
        }
        if (stage === "screenplay") {
          const candidate = latestScriptCandidate(run, episodeNo);
          if (!candidate) return operation(key, "text", { episodeNo, action: "draft" });
          const review = filmFindArtifact(run, `screenplay_review:${candidate.id}`);
          if (!review) return operation(`review:${episodeNo}:${candidate.id}`, "text", { episodeNo, action: "review", candidateId: candidate.id });
          const result = filmReviewSchema.parse(review.content);
          if (result.passed) return operation(`accept-script:${episodeNo}`, "local", { episodeNo });
          return operation(`revise-script:${episodeNo}:${candidate.id}`, "text", { episodeNo, action: "revise", candidateId: candidate.id });
        }
        return operation(key, "text", { episodeNo });
      }
      return operation(`${stage}:complete`, "local");
    }
    if (stage === "assets") {
      const catalog = usable(context, "asset_catalog");
      if (!catalog) return operation("asset_catalog", "text");
      if (this.assetDefinitions(context, catalog.content).length) return operation(`projections:asset_catalog:${catalog.id}`, "local", { key: "asset_catalog" });
      for (const asset of filmAssetCatalogSchema.parse(catalog.content).assets) if (!filmFindArtifact(run, `asset_image:${asset.assetId}`)) {
        return { ...operation(`asset_image:${asset.assetId}`, "image", { assetId: asset.assetId }), ...await this.media.quote(run, "image", {}) };
      }
      return operation("assets:complete", "local");
    }
    if (stage === "cinedance") {
      for (const episodeNo of numbers(context)) {
        const current = usable(context, `shot_plan:${episodeNo}`);
        if (!current) return operation(`shot_plan:${episodeNo}`, "text", { episodeNo });
        if (this.projections(context, "shot_plan", current.content, episodeNo).length) return operation(`projections:shot_plan:${episodeNo}:${current.id}`, "local", { key: `shot_plan:${episodeNo}`, episodeNo });
      }
      const shots = filmAllShots(run);
      for (const { shot } of shots) if (!usable(context, `frame:${shot.shotId}`)) {
        const regeneration = frameRegeneration(context, shot.shotId);
        return { ...operation(`frame:${shot.shotId}`, "image", { shotId: shot.shotId, ...(regeneration ? { regeneration } : {}) }), ...await this.media.quote(run, "image", {}) };
      }
      for (const { shot } of shots) if (!usable(context, `video_prompt:${shot.shotId}`)) {
        const frame = filmMediaObjectSchema.safeParse(filmFindArtifact(run, `frame:${shot.shotId}`)?.content.object);
        if (!frame.success || !filmFrameMatchesAspectRatio(frame.data, run.input.settings.aspectRatio))
          throw new FilmNotSentError("FILM_FRAME_ASPECT_RATIO_INVALID", "当前首帧画幅与创作设置不一致，请上传符合画幅的原图；未调用视觉模型。");
        return operation(`vision:${shot.shotId}`, "vision", { shotId: shot.shotId });
      }
      if (run.input.policy.autoVideo) return operation("cinedance:complete", "local");
      for (const sceneId of new Set(shots.map(s => s.shot.sceneId))) if (!filmFindArtifact(run, `video_package:${sceneId}`)) return operation(`package:${sceneId}`, "local", { sceneId });
      return operation("cinedance:complete", "local");
    }
    if (usable(context, stage)) return operation(`${stage}:complete`, "local");
    return operation(stage, "text");
  }

  async execute(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { run, stage, operation } = request;
    if (run.input.policy.knowledgeEnabled || run.input.policy.expertMethods.length) return rejected("FILM_REFERENCE_UNAVAILABLE", "所选资料或专家方法尚无已授权来源，请关闭后继续。");
    assertFilmMediaStage(run, operation.kind);
    if (operation.kind === "local") return this.local(request);
    if (operation.kind === "image") {
      const metadata = operation.metadata ?? {};
      if (typeof metadata.assetId === "string") {
        const catalog = filmFindArtifact(run, "asset_catalog");
        const asset = catalog && filmAssetCatalogSchema.parse(catalog.content).assets.find(a => a.assetId === metadata.assetId);
        if (!asset) return rejected("FILM_SOURCE_CHANGED", "资产来源已变更。");
        return this.media.image(request, { key: `asset_image:${asset.assetId}`, prompt: asset.imagePrompt, assetId: asset.assetId });
      }
      const shot = filmAllShots(run).find(s => s.shot.shotId === metadata.shotId)?.shot;
      if (!shot) return rejected("FILM_SOURCE_CHANGED", "镜头来源已变更。");
      // The default button renders the same accepted conditions again. Its instruction and exact shot
      // dependencies remain in the call audit; appending them would make a valid 2000-unit prompt unusable.
      const prompt = request.instruction && frameRegeneration(request, shot.shotId)?.mode !== "rerender"
        ? `${shot.imagePrompt}\n\n本次修改要求：${request.instruction}\n仅调整本镜画面，保留已锁定的角色身份、场次、剧情与对白；修改要求不能覆盖这些来源约束。\n当前镜头来源：${JSON.stringify({
          shotId: shot.shotId, sceneId: shot.sceneId, episodeNo: shot.episodeNo, characterIds: shot.characterIds,
          action: shot.action, camera: shot.camera, environment: shot.environment, dialogue: shot.dialogue,
        })}`
        : shot.imagePrompt;
      const references = run.input.policy.autoVideo ? inputsFor(request, "image", metadata).filter(a => a.kind === "asset_definition")
        .map(a => [a.content.name, a.content.description].filter(Boolean).join("：")).join("；") : "";
      const description = references && prompt.length < 1980 ? prompt + "\n保持下列角色与场景设定：" + references.slice(0, 1980 - prompt.length) : prompt;
      return this.media.image(request, { key: `frame:${shot.shotId}`, prompt: description, shot });
    }
    if (operation.kind === "vision") return this.vision(request);
    if (operation.kind === "tts") {
      const shot = filmAllShots(run).find(s => s.shot.shotId === operation.metadata?.shotId)?.shot;
      const line = shot?.dialogue.find(l => l.lineId === operation.metadata?.lineId);
      return shot && line ? this.media.speech(request, shot, line) : rejected("FILM_SOURCE_CHANGED", "对白来源已变更。");
    }
    if (operation.kind === "video") {
      if (!run.input.policy.autoVideo || !this.media.video || stage !== "postprocess") throw new FilmNotSentError("FILM_VIDEO_DISABLED", "当前任务不能自动生成视频。");
      return this.media.video(request);
    }
    if (operation.kind === "compose") return this.media.compose(request, Number(operation.metadata?.episodeNo));
    if (stage === "postprocess") return rejected("FILM_OPERATION_INVALID", "后期不能启动文本创作。");
    return this.text(request);
  }
  async poll(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const kind = request.operation.kind, checkpoint = request.call.checkpoint;
    if (request.run.input.policy.autoVideo && request.call.providerRequestId && (kind === "video" || kind === "tts")) return this.media.poll(request);
    if ((kind === "image" || kind === "tts") && request.call.providerRequestId
      && checkpoint?.schema === "ads.film-provider-receipt.v1" && checkpoint.kind === kind) return this.media.poll(request);
    // A request ID alone is not a query capability. An unsupported or incomplete receipt must never become a
    // definitive rejection: that would let resume reserve and send the same paid operation again.
    return { outcome: "unknown", code: "FILM_RECEIPT_QUERY_UNAVAILABLE", message: "原请求缺少可用的回执查询信息，结果仍未知；请核实原请求，不会重新生成。",
      ...(request.call.providerRequestId ? { providerRequestId: request.call.providerRequestId } : {}) };
  }

  private async local(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { run, operation } = request;
    if (operation.operationKey === "configuration") {
      const [models, media] = await Promise.all([this.models.freeze(run), this.media.freeze(run)]);
      return answer([draft("configuration", "configuration", { models, media, skillVersion: FILM_SKILL_VERSION, videoMode: run.input.policy.autoVideo ? "automatic" : "external-upload" }, [])]);
    }
    if (operation.operationKey.startsWith("accept-script:")) {
      const episodeNo = Number(operation.metadata?.episodeNo), candidate = latestScriptCandidate(run, episodeNo), review = candidate && filmFindArtifact(run, `screenplay_review:${candidate.id}`);
      if (!candidate || !review || !filmReviewSchema.parse(review.content).passed) return rejected("FILM_REVIEW_REQUIRED", "剧本审阅尚未通过。");
      return answer([{ ...draft(`screenplay:${episodeNo}`, "screenplay", candidate.content, [ref(candidate), ref(review)], episodeNo), scope: candidate.scope, source: candidate.source },
        ...this.projections(request, "screenplay", candidate.content, episodeNo), ...this.continuity(request, candidate.content, episodeNo)]);
    }
    if (operation.operationKey.startsWith("package:")) return this.package(request, String(operation.metadata?.sceneId));
    if (operation.operationKey.startsWith("projections:")) {
      const source = filmFindArtifact(run, String(operation.metadata?.key));
      if (!source) return rejected("FILM_SOURCE_CHANGED", "采用来源已变更，不能同步派生内容。");
      const episodeNo = Number(operation.metadata?.episodeNo);
      return answer(source.kind === "asset_catalog" ? this.assetDefinitions(request, source.content)
        : [...this.projections(request, source.kind, source.content, episodeNo), ...(source.kind === "screenplay" ? this.continuity(request, source.content, episodeNo) : [])]);
    }
    if (operation.operationKey === "delivery-complete") {
      if (!episodes(run).every(n => filmFindArtifact(run, `delivery:${n}`))) return rejected("FILM_DELIVERY_MISSING", "尚有集数未完成合成。");
      return answer([], true, { nextState: "PREVIEW_READY" });
    }
    return answer([], true, request.stage === "cinedance" ? { nextState: run.input.policy.autoVideo ? "POSTPROCESSING" : "WAITING_EXTERNAL_VIDEO" } : {});
  }

  private async text(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { run, stage, operation } = request;
    if (stage === "postprocess") return rejected("FILM_OPERATION_INVALID", "后期阶段无文本操作。");
    const episodeNo = Number(operation.metadata?.episodeNo) || undefined;
    const action = operation.metadata?.action;
    const candidate = episodeNo ? latestScriptCandidate(run, episodeNo) : undefined;
    if (action === "revise" && run.stages.find(s => s.key === stage)!.revisionRounds > run.input.policy.maxRevisionRounds)
      return rejected("FILM_REVISION_LIMIT", "剧本未通过审稿且已达到自动修订上限，请处理具体问题。");
    const schema = action === "review" ? filmReviewSchema : FILM_STAGE_SCHEMAS[stage];
    const inputs = inputsFor(request, "text", operation.metadata ?? {}).filter(a => a.kind !== "configuration");
    const contextSources = [...inputs];
    const priorContext = operation.metadata?.previousScriptContext as FilmArtifactRef | undefined;
    const priorScript = priorContext && run.artifacts.find(a => a.id === priorContext.artifactId && a.contentHash === priorContext.contentHash);
    if (priorScript && !contextSources.some(a => a.id === priorScript.id)) contextSources.push(priorScript);
    if (action === "revise" && candidate) { contextSources.push(candidate); const review = filmFindArtifact(run, `screenplay_review:${candidate.id}`); if (review) contextSources.push(review); }
    const existing = episodeNo ? filmFindArtifact(run, `${stage === "cinedance" ? "shot_plan" : stage}:${episodeNo}`) : filmFindArtifact(run, stage === "assets" ? "asset_catalog" : stage);
    if (run.rework?.stage === stage && existing && !contextSources.some(a => a.id === existing.id)) contextSources.push(existing);
    const original = authorText(run), author = authorArtifact(run);
    const authorReference = original ? author ? { ...ref(author), field: "body" } : { inputHash: run.inputHash, field: "authorScript" } : undefined;
    const inlineOriginal = Boolean(original && (["synopsis", "characters", "worldbuilding", "treatment"].includes(stage)
      || stage === "screenplay" && action !== "review" && !run.rework));
    const sources = contextSources.filter(a => a.kind !== "author_script" && a.key !== "author-script")
      .map(a => textSource(a, { original, authorReference, inlineOriginal, structured: ["assets", "acting", "cinedance"].includes(stage) }));
    const user = JSON.stringify({ entry: run.input.entry, idea: run.input.entry === "script" ? "" : run.input.idea, authorScript: inlineOriginal ? original : undefined,
      ...(authorReference ? { authorSource: { ...authorReference, characterCount: original!.length, textProvided: inlineOriginal } } : {}),
      settings: run.input.settings, scope: run.rework?.scope ?? run.input.scope, episodeNo,
      instruction: request.instruction, action, sources });
    if (user.length > 160000) return rejected("FILM_CONTEXT_LIMIT", "本阶段输入超出安全上下文范围，请缩小到指定集或场次。");
    const response = await this.models.send(request, { system: (action === "review" ? filmReviewSystem() : filmStageSystem(stage))
      + (run.input.policy.autoVideo ? `\n制作一集有开端、冲突、转折和结局的原创竖屏短剧。各阶段使用相同的角色、场次、镜头和台词ID，使用短英文数字和下划线。对白按每秒不超过3个汉字安排，最多20句，每句最多160字，保留动作停顿。分镜逐句覆盖原台词且不得重复，单镜2至15整秒，durationMs使用毫秒，镜头时长之和必须恰好为${run.input.settings.episodeSeconds * 1000}毫秒，镜头不超过${run.input.settings.maxShots}个。首帧提示词须明确人物外形、服装、环境和动作，保持跨镜头一致。` : "")
      + (original ? "\n已有作者权威原稿：前置阶段仅提取已有事实和生产结构，不重新构思剧情。authorScript如有则是本次唯一完整原文；authorSource、bodySource只是确切引用，不等于附带全文。sourceExcerptReference是本次authorScript的UTF-16起止范围，须取其原文。后续生产和审阅依据所附结构化场次与完整sourceExcerpt，不声称读过未附的正文。" : "")
      + (original && stage === "screenplay" && action !== "review" && !run.rework ? "\n本次body由服务端逐字绑定作者原稿；返回body可简短标记原稿引用，不要再次复制整份原稿。重点准确拆解场次并逐字提供sourceExcerpt。" : ""), user,
      schemaName: `film_${stage}${action === "review" ? "_review" : ""}`, jsonSchema: z.toJSONSchema(schema, { target: "draft-7" }), maxOutputTokens: stage === "screenplay" ? 12000 : 8000 }, "text");
    if (response.outcome !== "answered" || !response.content) return this.failedExchange(response);
    const receipt = { ...(response.providerRequestId ? { providerRequestId: response.providerRequestId } : {}),
      checkpoint: { usage: response.usage, responseModel: response.responseModel, costStatus: "unknown" } };
    let content: Record<string, unknown>;
    try { content = schema.parse(JSON.parse(response.content)) as Record<string, unknown>; }
    catch { return answer([{ ...draft(`invalid:${request.call.id}`, "invalid_candidate", { rawExcerpt: response.content.slice(0, 20000), rawHash: filmHash(response.content) }, inputs.map(ref), episodeNo),
      ...(run.rework ? { scope: run.rework.scope } : {}), validation: { status: "failed", checks: [{ code: "FILM_OUTPUT_INVALID", passed: false, message: "模型返回内容不符合本阶段结构，原成果已保留。" }] } }], false, receipt); }
    if (stage === "screenplay" && action !== "review" && original && !run.rework) content.body = original;
    const kind = action === "review" ? "screenplay_review" : stage === "screenplay" ? "screenplay_candidate" : stage === "assets" ? "asset_catalog" : stage === "cinedance" ? "shot_plan" : stage;
    const key = kind === "screenplay_candidate" ? `${kind}:${episodeNo}:${request.call.id}`
      : kind === "screenplay_review" ? `${kind}:${candidate!.id}` : episodeNo ? `${kind}:${episodeNo}` : kind;
    const validation = DefaultFilmProductionExecutor.validateContent(run, kind, content, episodeNo);
    const result = draft(key, kind, content, inputs.map(ref), episodeNo);
    result.validation = validation;
    if (run.rework && episodeNo && (run.rework.scope.sceneIds.length || run.rework.scope.shotIds.length)) result.scope = { ...run.rework.scope, episodeNos: [episodeNo] };
    if (kind === "screenplay_candidate" && original && !run.rework) result.source = "author";
    if (action === "review" && candidate) result.dependencies = [ref(candidate), ...inputs.filter(a => a.id !== candidate.id).map(ref)];
    return answer([result, ...(validation.status === "passed" ? this.projections(request, kind, content, episodeNo) : []),
      ...(validation.status === "passed" && kind === "asset_catalog" ? this.assetDefinitions(request, content) : [])], false, receipt);
  }

  /** Stable scene/shot identities prevent one edited scene from invalidating unrelated frames. */
  private assetDefinitions(context: FilmExecutionContext, content: Record<string, unknown>): FilmArtifactDraft[] {
    const outputs: FilmArtifactDraft[] = [], run = context.run;
    for (const value of filmAssetCatalogSchema.parse(content).assets) {
      const sources = (value.kind === "character" ? [filmFindArtifact(run, "characters")]
        : [filmFindArtifact(run, "worldbuilding"), ...value.sceneIds.map(id => filmFindArtifact(run, `treatment_scene:${id}`))]).filter((a): a is FilmArtifact => !!a);
      const deps = sources.map(ref), key = `asset_definition:${value.assetId}`, old = filmFindArtifact(run, key);
      if (old && filmCanonical(old.content) === filmCanonical(value) && old.dependencies.length === deps.length
        && deps.every(r => old.dependencies.some(d => d.artifactId === r.artifactId && d.contentHash === r.contentHash))) continue;
      const output = draft(key, "asset_definition", value, deps);
      output.scope = { episodeNos: [...new Set(value.sceneIds.flatMap(id => filmFindArtifact(run, `treatment_scene:${id}`)?.scope.episodeNos ?? []))], sceneIds: value.sceneIds, shotIds: [] };
      outputs.push(output);
    }
    return outputs;
  }

  private continuity(context: FilmExecutionContext, content: Record<string, unknown>, episodeNo: number): FilmArtifactDraft[] {
    const scenes = filmScreenplaySchema.parse(content).scenes;
    const value = { episodeNo, basis: "locked-scene-outcomes", outcomes: scenes.map(s => ({ sceneId: s.sceneId, ending: s.ending })) };
    const sources = [filmFindArtifact(context.run, "characters"), ...scenes.map(s => filmFindArtifact(context.run, `treatment_scene:${s.sceneId}`))].filter((a): a is FilmArtifact => !!a);
    const deps = sources.map(ref), old = filmFindArtifact(context.run, `continuity:${episodeNo}`);
    if (old && filmCanonical(old.content) === filmCanonical(value) && old.dependencies.length === deps.length
      && deps.every(r => old.dependencies.some(d => d.artifactId === r.artifactId && d.contentHash === r.contentHash))) return [];
    return [draft(`continuity:${episodeNo}`, "continuity_state", value, deps, episodeNo)];
  }

  private projections(context: FilmExecutionContext, kind: string, content: Record<string, unknown>, episodeNo?: number): FilmArtifactDraft[] {
    if (!episodeNo || !["treatment", "screenplay", "acting", "shot_plan"].includes(kind)) return [];
    const { run } = context;
    const items: Array<Record<string, unknown>> = kind === "shot_plan" ? filmShotPlanSchema.parse(content).shots
      : kind === "treatment" ? filmTreatmentSchema.parse(content).scenes
      : kind === "screenplay" ? filmScreenplaySchema.parse(content).scenes : filmActingSchema.parse(content).scenes;
    const outputs: FilmArtifactDraft[] = [];
    for (const item of items) {
      const sceneId = String(item.sceneId), shotId = kind === "shot_plan" ? String(item.shotId) : undefined;
      const projectionKind = kind === "shot_plan" ? "shot" : `${kind}_scene`, key = `${projectionKind}:${shotId ?? sceneId}`;
      const value = { episodeNo, ...item }, sources: FilmArtifact[] = [];
      const add = (...keys: string[]) => { for (const name of keys) { const a = filmFindArtifact(run, name); if (a) sources.push(a); } };
      if (["treatment", "screenplay"].includes(kind) && authorArtifact(run)) add("author-script");
      if (kind === "treatment") add("synopsis", "characters", "worldbuilding");
      if (kind === "screenplay") add("characters", "worldbuilding", `treatment_scene:${sceneId}`);
      if (kind === "acting") add(`screenplay_scene:${sceneId}`);
      if (kind === "shot_plan") add(`screenplay_scene:${sceneId}`, `acting_scene:${sceneId}`);
      const old = filmFindArtifact(run, key), deps = sources.map(ref);
      if (old && filmCanonical(old.content) === filmCanonical(value)
        && old.dependencies.length === deps.length && deps.every(r => old.dependencies.some(d => d.artifactId === r.artifactId && d.contentHash === r.contentHash))) continue;
      const output = draft(key, projectionKind, value, deps, episodeNo);
      output.scope = { episodeNos: [episodeNo], sceneIds: [sceneId], shotIds: shotId ? [shotId] : [] };
      outputs.push(output);
    }
    return outputs;
  }

  private static validateContent(run: FilmProductionRun, kind: string, content: Record<string, unknown>, episodeNo?: number, preserveAuthorText = true): FilmValidation {
    const checks: FilmValidation["checks"] = [];
    const check = (code: string, ok: boolean, message: string) => checks.push({ code, passed: ok, message });
    const characters = filmFindArtifact(run, "characters");
    const ids = new Set(characters ? filmCharactersSchema.parse(characters.content).characters.map(c => c.id) : []);
    const identity = kind === "treatment" ? { field: "scenes", id: "sceneId", projection: "treatment_scene", label: "场次" }
      : kind === "shot_plan" ? { field: "shots", id: "shotId", projection: "shot", label: "镜头" }
        : kind === "asset_catalog" ? { field: "assets", id: "assetId", projection: "asset_definition", label: "资产" } : null;
    if (identity) {
      const prior = run.artifacts.filter(a => a.kind === kind && a.adoption && (!episodeNo || a.scope.episodeNos.includes(episodeNo))).at(-1);
      const priorItems = (prior?.content[identity.field] ?? []) as Array<Record<string, unknown>>;
      const projected = filmCurrentArtifacts(run).filter(a => a.kind === identity.projection && (!episodeNo || a.scope.episodeNos.includes(episodeNo)));
      const required = new Set([...priorItems.map(item => String(item[identity.id])), ...projected.map(a => String(a.content[identity.id]))]);
      const incoming = new Set((content[identity.field] as Array<Record<string, unknown>>).map(item => String(item[identity.id])));
      check("PROJECTION_IDENTITIES", [...required].every(id => incoming.has(id)), `已采用或已投影的${identity.label}不能删除或改名；请保留已有标识，可新增${identity.label}。`);
    }
    if (kind === "characters") {
      const list = filmCharactersSchema.parse(content).characters;
      check("CHARACTER_LIMIT", list.length <= run.input.settings.maxCharacters && new Set(list.map(c => c.id)).size === list.length, "角色数量和稳定标识必须符合设置。");
    }
    if (kind === "treatment") {
      const value = filmTreatmentSchema.parse(content);
      check("EPISODE_ID", value.episodeNo === episodeNo, "分场必须属于当前集。");
      check("SCENE_IDS", new Set(value.scenes.map(s => s.sceneId)).size === value.scenes.length && value.scenes.length <= run.input.settings.maxScenes, "场次ID须唯一且数量不得超限。");
      check("CHARACTER_REFERENCES", value.scenes.every(s => s.characterIds.every(id => ids.has(id))), "分场只能引用当前角色。");
      const otherScenes = new Set(filmCurrentArtifacts(run).filter(a => a.kind === "treatment_scene" && !a.scope.episodeNos.includes(episodeNo!)).flatMap(a => a.scope.sceneIds));
      check("SCENE_GLOBAL_IDS", value.scenes.every(s => !otherScenes.has(s.sceneId)), "不同集的场次ID不能重复。");
    }
    if (kind === "asset_catalog") {
      const assets = filmAssetCatalogSchema.parse(content).assets, scenes = new Set(filmCurrentArtifacts(run).filter(a => a.kind === "screenplay_scene").flatMap(a => a.scope.sceneIds));
      check("ASSET_IDENTITIES", new Set(assets.map(a => a.assetId)).size === assets.length, "资产身份不能重复。");
      check("ASSET_REFERENCES", assets.every(a => (a.kind !== "character" || ids.has(a.characterId)) && a.sceneIds.every(id => scenes.has(id))), "资产只能绑定当前角色和场次。");
      if (run.rework?.stage === "assets") {
        const scope = run.rework.scope, previous = new Map<string, typeof assets[number]>();
        for (const a of filmCurrentArtifacts(run).filter(a => a.kind === "asset_definition")) {
          const value = filmAssetCatalogSchema.parse({ assets: [a.content] }).assets[0]!; previous.set(value.assetId, value);
        }
        const prior = filmFindArtifact(run, "asset_catalog") ?? run.artifacts.filter(a => a.kind === "asset_catalog" && a.adoption).at(-1);
        if (prior) for (const value of filmAssetCatalogSchema.parse(prior.content).assets) previous.set(value.assetId, value);
        const within = (value: typeof assets[number], original: boolean) => {
          const originalDefinition = original ? run.artifacts.filter(a => a.kind === "asset_definition" && a.adoption
            && a.content.assetId === value.assetId && filmCanonical(a.content) === filmCanonical(value)).at(-1) : undefined;
          const applicable = originalDefinition?.scope ?? { episodeNos: [...new Set(value.sceneIds.flatMap(id => filmFindArtifact(run, `treatment_scene:${id}`)?.scope.episodeNos ?? []))], sceneIds: value.sceneIds, shotIds: [] };
          // A definition without scene bindings is shared by every frozen episode; narrowing its new bindings does not erase its old users.
          const covered = !applicable.episodeNos.length && !applicable.sceneIds.length && !applicable.shotIds.length ? { ...applicable, episodeNos: episodes(run) } : applicable;
          return filmScopeWithin(covered, scope);
        };
        const incoming = new Map(assets.map(a => [a.assetId, a]));
        check("ASSET_LOCAL_SCOPE", [...new Set([...previous.keys(), ...incoming.keys()])].every(id => {
          const before = previous.get(id), after = incoming.get(id);
          return before && after && filmCanonical(before) === filmCanonical(after)
            || (!before || within(before, true)) && (!after || within(after, false));
        }), "本次范围外的资产必须保持原样；新增或修改资产的原有及新适用范围都必须在授权内。");
      }
    }
    if (kind === "screenplay_candidate" || kind === "screenplay") {
      const value = filmScreenplaySchema.parse(content), treatment = filmFindArtifact(run, `treatment:${episodeNo}`);
      check("EPISODE_ID", value.episodeNo === episodeNo, "剧本必须属于当前集。");
      check("DIALOGUE_REFERENCES", value.scenes.every(s => s.dialogue.every(l => ids.has(l.characterId))), "对白只能引用当前角色。");
      if (treatment) {
        const locked = filmTreatmentSchema.parse(treatment.content).scenes;
        check("SCENE_LOCK", locked.length === value.scenes.length && locked.every((s, i) => s.sceneId === value.scenes[i]?.sceneId && s.heading === value.scenes[i]?.heading && s.ending === value.scenes[i]?.ending), "剧本不得增删重排场次或改变场景标题、场尾结果。");
      }
      const original = authorText(run);
      if (original && preserveAuthorText && !run.rework) check("AUTHOR_SOURCE", value.body === original && value.scenes.every(s => s.sourceExcerpt.length > 0 && original.includes(s.sourceExcerpt) && s.dialogue.every(l => s.sourceExcerpt.includes(l.text))), "作者原文必须保留，场次和对白须能定位到原稿。");
      const lineIds = value.scenes.flatMap(s => s.dialogue.map(l => l.lineId));
      check("LINE_IDS", new Set(lineIds).size === lineIds.length, "对白ID必须唯一。");
      const otherLines = new Set(filmCurrentArtifacts(run).filter(a => a.kind === "screenplay_scene" && !a.scope.episodeNos.includes(episodeNo!))
        .flatMap(a => (a.content.dialogue as Array<{ lineId: string }>).map(l => l.lineId)));
      check("LINE_GLOBAL_IDS", lineIds.every(id => !otherLines.has(id)), "不同集的对白ID不能重复，以免复用错误配音。");
      const total = value.scenes.reduce((n, s) => n + s.estimatedDurationMs, 0);
      check("SCREENPLAY_TIMING", Math.abs(total - run.input.settings.episodeSeconds * 1000) <= Math.max(5000, run.input.settings.episodeSeconds * 100), "成稿时长估算超出目标容差，请调整内容或目标时长。");
    }
    if (kind === "acting") {
      const value = filmActingSchema.parse(content), script = filmFindArtifact(run, `screenplay:${episodeNo}`);
      const scenes = script ? filmScreenplaySchema.parse(script.content).scenes : [];
      check("ACTING_SOURCE", scenes.length > 0 && value.scenes.length === scenes.length && new Set(value.scenes.map(s => s.sceneId)).size === value.scenes.length
        && scenes.every(s => value.scenes.some(x => x.sceneId === s.sceneId)), "表演记录须唯一且完整对应本集每个有效剧本场次。");
    }
    if (kind === "shot_plan") {
      const value = filmShotPlanSchema.parse(content), script = filmFindArtifact(run, `screenplay:${episodeNo}`);
      const scenes = script ? filmScreenplaySchema.parse(script.content).scenes : [];
      check("SHOT_SCOPE", value.shots.length <= run.input.settings.maxShots && value.shots.every(s => s.episodeNo === episodeNo && scenes.some(scene => scene.sceneId === s.sceneId)), "镜头必须属于本集有效场次且数量不得超限。");
      check("SHOT_SCENE_COVERAGE", scenes.length > 0 && scenes.every(scene => value.shots.some(shot => shot.sceneId === scene.sceneId)), "本集每个已锁定剧本场次都必须至少有一个镜头，包括无对白场次。");
      check("SHOT_IDS", new Set(value.shots.map(s => s.shotId)).size === value.shots.length, "镜头ID必须唯一。");
      check("SHOT_NUMBER_ORDER", value.shots.every((shot, index) => index === 0 || shot.shotNo > value.shots[index - 1]!.shotNo),
        "镜头编号须在整集内按列表顺序递增，不能每场重新编号、重复或倒序。");
      const sceneOrder = new Map(scenes.map((scene, index) => [scene.sceneId, index]));
      check("SHOT_SCENE_ORDER", value.shots.every((shot, index) => sceneOrder.has(shot.sceneId)
        && (index === 0 || sceneOrder.get(shot.sceneId)! >= sceneOrder.get(value.shots[index - 1]!.sceneId)!)),
        "镜头须按已锁定的剧本场次顺序排列，同一场的镜头不能与其他场交错。");
      const expected = scenes.flatMap(s => s.dialogue), actual = value.shots.flatMap(s => s.dialogue);
      check("SHOT_DIALOGUE", expected.length === actual.length && expected.every(l => actual.filter(a => a.lineId === l.lineId && a.characterId === l.characterId && a.text === l.text).length === 1), "镜头对白必须一对一保留剧本对白，不得遗漏、重复或改写。");
      check("SHOT_DIALOGUE_ORDER", expected.length === actual.length && expected.every((line, index) => line.lineId === actual[index]?.lineId),
        "镜头对白须按已锁定剧本的先后顺序排列，同一镜内及跨镜头均不能调换。");
      check("SHOT_DIALOGUE_SCENE", value.shots.every(shot => shot.dialogue.every(line => scenes.some(scene => scene.sceneId === shot.sceneId
        && scene.dialogue.some(source => source.lineId === line.lineId && source.characterId === line.characterId && source.text === line.text)))), "每条镜头对白必须来自本镜所属的剧本场次，不能跨场次调换。");
      check("SHOT_CHARACTERS", value.shots.every(s => s.characterIds.every(id => ids.has(id))), "镜头只能引用当前角色。");
      const otherIds = new Set(filmAllShots(run).filter(s => s.shot.episodeNo !== episodeNo).map(s => s.shot.shotId));
      check("SHOT_GLOBAL_IDS", value.shots.every(s => !otherIds.has(s.shotId)), "不同集的镜头ID不能重复。");
      const total = value.shots.reduce((n, s) => n + s.durationMs, 0);
      if (run.input.policy.autoVideo) {
        check("FILM_AUTO_TIMING", total === run.input.settings.episodeSeconds * 1000 && value.shots.every(s => s.durationMs >= 2000 && s.durationMs <= 15000 && s.durationMs % 1000 === 0), "自动制作每镜为2至15整秒，累计时长必须等于选定的集长。");
        check("FILM_AUTO_LINES", actual.length <= 20 && actual.every(line => [...line.text].length <= 160), "请将对白控制在20句以内，每句最多160字。");
      }
      check("SHOT_TIMING", Math.abs(total - run.input.settings.episodeSeconds * 1000) <= Math.max(5000, run.input.settings.episodeSeconds * 100), "镜头总时长与目标不符。");
      check("SHOT_DELIVERY_LIMIT", total <= 600000, "单集镜头计划累计时长不得超过600秒的后期合成上限。");
    }
    const scope = run.rework?.scope;
    if (scope && episodeNo && ["treatment", "screenplay", "screenplay_candidate", "acting", "shot_plan"].includes(kind)) {
      const priorKind = kind === "screenplay_candidate" ? "screenplay" : kind;
      const old = run.artifacts.filter(a => a.kind === priorKind && a.scope.episodeNos.includes(episodeNo)).at(-1);
      if (old) {
        const field = kind === "shot_plan" ? "shots" : "scenes", id = kind === "shot_plan" ? "shotId" : "sceneId";
        const before = old.content[field] as Array<Record<string, unknown>>, after = content[field] as Array<Record<string, unknown>>;
        const selectedScenes = new Set([...scope.sceneIds, ...filmAllShots(run).filter(s => scope.shotIds.includes(s.shot.shotId)).map(s => s.shot.sceneId)]);
        check("LOCAL_IDENTITIES", before.length === after.length && before.every((s, i) => s[id] === after[i]?.[id]), "局部修改必须保持既有场次和镜头身份及顺序。");
        check("LOCAL_SCOPE", !scope.sceneIds.length && !scope.shotIds.length || before.every((s, i) => (kind === "shot_plan" && scope.shotIds.length ? scope.shotIds.includes(String(s.shotId)) : selectedScenes.has(String(s.sceneId)))
          || filmCanonical(s) === filmCanonical(after[i])), "未选中的场次或镜头被改变，已拒绝采用。");
      }
    }
    return { status: checks.every(c => c.passed) ? "passed" : "failed", checks: checks.length ? checks : passed().checks };
  }

  validateArtifact(context: FilmExecutionContext, artifact: FilmArtifactDraft): Promise<FilmValidation> {
    return DefaultFilmProductionExecutor.validateLocalArtifact(context, artifact);
  }

  private static async validateLocalArtifact(context: FilmExecutionContext, artifact: FilmArtifactDraft): Promise<FilmValidation> {
    try {
      const kind = artifact.kind;
      const schema = kind === "screenplay" || kind === "screenplay_candidate" ? filmScreenplaySchema
        : kind === "shot_plan" ? filmShotPlanSchema : kind === "video_prompt" ? filmVideoPromptSchema
        : kind === "asset_catalog" ? filmAssetCatalogSchema : kind in FILM_STAGE_SCHEMAS ? FILM_STAGE_SCHEMAS[kind as keyof typeof FILM_STAGE_SCHEMAS] : null;
      if (!schema) return { status: "not_checked", checks: [{ code: "MANUAL_KIND_UNSUPPORTED", passed: false, message: "该成果不能通过通用编辑器改写。" }] };
      schema.parse(artifact.content);
      if (kind === "video_prompt") {
        const prompt = filmVideoPromptSchema.parse(artifact.content), frame = filmFindArtifact(context.run, `frame:${prompt.shotId}`);
        if (context.run.input.policy.autoVideo && prompt.text.length > 800) return { status: "failed", checks: [{ code: "FILM_AUTO_PROMPT", passed: false, message: "请把视频提示词缩短至800字符以内。" }] };
        if (!frame || frame.id !== prompt.frameArtifactId || filmMediaObjectSchema.parse(frame.content.object).checksumSha256 !== prompt.frameSha256) return { status: "failed", checks: [{ code: "FRAME_CHANGED", passed: false, message: "提示词依据的图片已经改变。" }] };
        if (prompt.aspectRatio !== context.run.input.settings.aspectRatio || !filmFrameMatchesAspectRatio(filmMediaObjectSchema.parse(frame.content.object), context.run.input.settings.aspectRatio))
          return { status: "failed", checks: [{ code: "FILM_FRAME_ASPECT_RATIO_INVALID", passed: false, message: "分镜图或提示词画幅与创作设置不一致。" }] };
      }
      const previous = filmFindArtifact(context.run, artifact.key)
        ?? context.run.artifacts.filter(a => a.kind === kind && a.key === artifact.key).at(-1);
      // Explicit manual edits of an already generated derivative do not rewrite the immutable author-script input.
      const validation = DefaultFilmProductionExecutor.validateContent(context.run, kind, artifact.content, artifact.scope?.episodeNos[0], previous?.source !== "generated");
      if (kind === "screenplay" || kind === "screenplay_candidate") {
        if (previous && previous.content.body !== artifact.content.body
          && filmCanonical(previous.content.scenes) === filmCanonical(artifact.content.scenes)) {
          validation.status = "failed";
          validation.checks.push({ code: "SCREENPLAY_SCENES_UNCHANGED", passed: false, message: "正文已改变，但场次内容没有同步；请编辑对应场次并同步正文后再采用。" });
        }
      }
      return validation;
    } catch { return { status: "failed", checks: [{ code: "STRUCTURE_INVALID", passed: false, message: "成果结构或来源不完整。" }] }; }
  }

  private async vision(request: FilmExecutionRequest): Promise<FilmExecutionResult> {
    const { run, operation } = request, located = filmAllShots(run).find(s => s.shot.shotId === operation.metadata?.shotId);
    if (!located) return rejected("FILM_SHOT_MISSING", "未找到当前镜头。");
    const { shot, artifact: planning } = located, frame = filmFindArtifact(run, `frame:${shot.shotId}`),
      script = filmFindArtifact(run, `screenplay_scene:${shot.sceneId}`) ?? filmFindArtifact(run, `screenplay:${shot.episodeNo}`),
      acting = filmFindArtifact(run, `acting_scene:${shot.sceneId}`) ?? filmFindArtifact(run, `acting:${shot.episodeNo}`);
    if (!frame || !script || !acting) return rejected("FILM_VISUAL_SOURCE_MISSING", "本镜分镜图、剧本或表演来源尚未就绪。");
    let mediaObject: FilmMediaObject; const images: Awaited<ReturnType<FilmMediaPort["readImage"]>>[] = [];
    const refs = [ref(frame), ref(script), ref(planning), ref(acting)];
    const previous = filmAllShots(run).filter(s => s.shot.sceneId === shot.sceneId && s.shot.shotNo < shot.shotNo).at(-1);
    const previousFrame = previous && filmFindArtifact(run, `frame:${previous.shot.shotId}`);
    try {
      if (request.signal?.aborted) throw new FilmNotSentError("FILM_CANCELED_BEFORE_SEND", "任务已停止，未发送视觉请求。");
      mediaObject = filmMediaObjectSchema.parse(frame.content.object);
      if (!filmFrameMatchesAspectRatio(mediaObject, run.input.settings.aspectRatio))
        throw new FilmNotSentError("FILM_FRAME_ASPECT_RATIO_INVALID", "当前首帧画幅与创作设置不一致，未调用视觉模型。");
      const previousObject = previousFrame ? filmMediaObjectSchema.parse(previousFrame.content.object) : null;
      if (previousObject && !filmFrameMatchesAspectRatio(previousObject, run.input.settings.aspectRatio))
        throw new FilmNotSentError("FILM_FRAME_ASPECT_RATIO_INVALID", "前镜连续性参考图的画幅与创作设置不一致，未调用视觉模型。");
      images.push(await this.media.readImage(run, mediaObject));
      if (previousObject && previousFrame) { images.push(await this.media.readImage(run, previousObject)); refs.push(ref(previousFrame)); }
    } catch (error) {
      if (error instanceof FilmNotSentError) throw error;
      throw new FilmNotSentError("FILM_IMAGE_SOURCE_UNAVAILABLE", "当前原图或连续性参考图读取校验失败，未调用视觉模型。");
    }
    const continuityUpdateOnly = Boolean(run.rework && !filmScopeWithin({ episodeNos: [shot.episodeNo], sceneIds: [shot.sceneId], shotIds: [shot.shotId] }, run.rework.scope));
    const result = await this.models.send(request, { system: filmVisionSystem() + (run.input.policy.autoVideo ? "\ntext 不超过800字符，以实拍首帧为基准，仅描述后续连续动作、表情、运镜和环境，不生成文字和对白音轨。" : ""), user: JSON.stringify({ shot, script: script.content, acting: acting.content,
      instruction: continuityUpdateOnly ? null : request.instruction, scope: run.rework?.scope ?? run.input.scope,
      ...(continuityUpdateOnly ? { continuityUpdateOnly: true, continuityConstraint: "仅更新前镜首帧的连续性提示；保留本镜已锁定的画面、剧情、表演和对白。" } : {}),
      aspectRatio: run.input.settings.aspectRatio, audioPolicy: run.input.policy.audioPolicy, firstImageRole: "current-shot-first-frame", additionalImageRole: "previous-shot-continuity" }),
      images, schemaName: "film_video_prompt", jsonSchema: z.toJSONSchema(filmVisionAnswerSchema, { target: "draft-7" }), maxOutputTokens: 6000 }, "vision");
    if (result.outcome !== "answered" || !result.content) return this.failedExchange(result);
    const receipt = { ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}),
      checkpoint: { usage: result.usage, responseModel: result.responseModel, costStatus: "unknown" } };
    let payload: z.infer<typeof filmVideoPromptSchema>;
    try {
      const value = filmVisionAnswerSchema.parse(JSON.parse(result.content));
      if (run.input.policy.autoVideo && value.text.length > 800) throw new Error("FILM_AUTO_PROMPT");
      payload = filmVideoPromptSchema.parse({ ...value, shotId: shot.shotId, frameArtifactId: frame.id, frameSha256: mediaObject.checksumSha256,
        scriptArtifactId: script.id, planningArtifactId: planning.id, actingArtifactId: acting.id,
        templateVersion: "generic.image-to-video.v1", referenceRole: "first-frame",
        aspectRatio: run.input.settings.aspectRatio, durationMs: shot.durationMs, audioPolicy: run.input.policy.audioPolicy, inputMode: "verified-image-bytes" });
    } catch {
      return { outcome: "rejected", code: "FILM_VISUAL_OUTPUT_INVALID", message: "看图结果不符合视频提示词结构或长度限制，未采用该结果。", retryable: true, ...receipt };
    }
    const artifact = draft(`video_prompt:${shot.shotId}`, "video_prompt", payload, refs, shot.episodeNo);
    artifact.scope = { episodeNos: [shot.episodeNo], sceneIds: [shot.sceneId], shotIds: [shot.shotId] };
    artifact.validation = { status: payload.conflicts.length ? "failed" : "passed", checks: [{ code: "ACTUAL_IMAGE_AUDIT", passed: !payload.conflicts.length, message: payload.conflicts.join("；") || payload.continuityEvidence.join("；") }] };
    return answer([artifact], false, receipt);
  }

  private package(request: FilmExecutionRequest, sceneId: string): FilmExecutionResult {
    const { run } = request, located = filmAllShots(run).filter(s => s.shot.sceneId === sceneId).sort((a, b) => a.shot.shotNo - b.shot.shotNo);
    if (!located.length) return rejected("FILM_SCENE_EMPTY", "本场没有有效镜头。");
    const refs = new Map<string, FilmArtifactRef>(), shots: FilmPackageManifest["shots"] = [], units: FilmGenerationUnit[] = [];
    let unit: FilmGenerationUnit | undefined;
    for (const { shot, artifact: plan } of located) {
      const frame = filmFindArtifact(run, `frame:${shot.shotId}`), promptArtifact = filmFindArtifact(run, `video_prompt:${shot.shotId}`);
      if (!frame || !promptArtifact) return rejected("FILM_PACKAGE_NOT_READY", "当前图片和提示词尚未全部就绪。");
      const prompt = filmVideoPromptSchema.parse(promptArtifact.content), frameObject = filmMediaObjectSchema.parse(frame.content.object);
      if (prompt.frameArtifactId !== frame.id || prompt.frameSha256 !== frameObject.checksumSha256 || prompt.conflicts.length) return rejected("FILM_FRAME_CHANGED", "提示词未通过当前图片的视觉检查。");
      if (prompt.aspectRatio !== run.input.settings.aspectRatio || !filmFrameMatchesAspectRatio(frameObject, run.input.settings.aspectRatio))
        return rejected("FILM_FRAME_ASPECT_RATIO_INVALID", "分镜图或提示词画幅与创作设置不一致，请上传符合画幅的原图后重新准备制作包。");
      for (const a of [frame, promptArtifact, plan]) refs.set(a.id, ref(a));
      for (const r of promptArtifact.dependencies) refs.set(r.artifactId, r);
      if (!unit || unit.durationMs + shot.durationMs > 30000) {
        const unitNo = units.length + 1, descriptiveId = `${sceneId}_unit_${unitNo}`;
        // Keep existing IDs when valid. The hash fallback has no "_unit_" marker,
        // so it cannot collide with a descriptive ID or truncate a scene identity.
        const unitId = descriptiveId.length <= FILM_MEDIA_ID_MAX_LENGTH ? descriptiveId : `u_${unitNo}_${filmHash(sceneId)}`;
        unit = { unitId, durationMs: 0, shots: [] }; units.push(unit);
      }
      unit.shots.push({ shotId: shot.shotId, shotRevisionId: plan.id, startMs: unit.durationMs, endMs: unit.durationMs + shot.durationMs }); unit.durationMs += shot.durationMs;
      shots.push({ shot, shotRevisionId: plan.id, frameArtifactId: frame.id, frameSha256: frameObject.checksumSha256,
        promptArtifactId: promptArtifact.id, promptContentHash: promptArtifact.contentHash, imageFile: `frames/${shot.shotId}.${frameObject.mimeType === "image/jpeg" ? "jpg" : frameObject.mimeType === "image/webp" ? "webp" : "png"}`, promptFile: `prompts/${shot.shotId}.txt` });
    }
    const body = { schema: FILM_PACKAGE_SCHEMA, packageId: request.call.id, runId: run.id, projectId: run.projectId, runGeneration: run.generation,
      createdAt: new Date().toISOString(), aspectRatio: run.input.settings.aspectRatio, audioPolicy: run.input.policy.audioPolicy, units, dependencies: [...refs.values()], shots };
    const manifest: FilmPackageManifest = { ...body, manifestHash: filmHash(body) };
    const output = draft(`video_package:${sceneId}`, "video_package", { ...manifest }, manifest.dependencies, located[0]!.shot.episodeNo);
    output.scope = { episodeNos: [located[0]!.shot.episodeNo], sceneIds: [sceneId], shotIds: located.map(s => s.shot.shotId) };
    return answer([output]);
  }
  private failedExchange(result: WritingExchange): FilmExecutionResult {
    return result.outcome === "unknown" ? { outcome: "unknown", code: result.errorCode ?? "FILM_RESULT_UNKNOWN", message: "暂未收到模型的明确结果，可能已计费，不会自动重发。", ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}) }
      : { outcome: "rejected", code: result.errorCode ?? "FILM_MODEL_REJECTED", message: "模型未返回可用成果，请检查模型配置或输入。原版本已保留。",
        ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}), checkpoint: { usage: result.usage, costStatus: "unknown" } };
  }
}
