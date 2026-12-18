import { createHash, randomUUID } from "node:crypto";
import {
  FILM_PRODUCTION_SCHEMA, FILM_SKILL_VERSION, FILM_STAGES, FILM_STAGE_LABELS, FILM_REUSABLE_KINDS, filmMediaObjectSchema, filmSettingsSchema,
  type FilmAcceptance, type FilmArtifact, type FilmArtifactDraft, type FilmArtifactRef,
  type FilmCall, type FilmOperationPlan, type FilmProductionRun, type FilmProductionStart, type FilmScope, type FilmStage,
} from "@ai-drama/contracts";
import { DomainError } from "./errors";

export const FILM_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const FILM_MAX_ARTIFACT_BYTES = 512 * 1024;
export const FILM_EMPTY_SCOPE: FilmScope = { episodeNos: [], sceneIds: [], shotIds: [] };
export const FILM_PAID_KINDS = ["text", "image", "vision", "tts", "video"] as const;
export function filmIsPaid(kind: string): boolean { return (FILM_PAID_KINDS as readonly string[]).includes(kind); }
export function filmCanonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(filmCanonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${filmCanonical(item)}`).join(",")}}`;
}
export function filmHash(value: unknown): string { return createHash("sha256").update(filmCanonical(value)).digest("hex"); }
export function filmClone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function fail(code: string, message: string): never { throw new DomainError(code, message); }
export function assertFilmSnapshotSize(run: FilmProductionRun): void {
  if (Buffer.byteLength(JSON.stringify(run), "utf8") > FILM_MAX_SNAPSHOT_BYTES) fail("FILM_STORAGE_LIMIT", "任务版本记录已达上限，请保存成果并新建接力任务。");
}
export function filmCurrentArtifacts(run: FilmProductionRun): FilmArtifact[] {
  return run.artifacts.filter((a) => a.current && !a.stale && (a.acceptance === "policy_accepted" || a.acceptance === "human_approved"
    || (a.kind === "configuration" && a.acceptance === "validated" && a.adoption?.mode === "configuration-lock")));
}
export function assertFilmDependencies(run: FilmProductionRun, refs: readonly FilmArtifactRef[]): void {
  const current = new Map(filmCurrentArtifacts(run).map((a) => [a.id, a]));
  if (new Set(refs.map((ref) => ref.artifactId)).size !== refs.length) fail("FILM_DEPENDENCY_INVALID", "来源版本重复。");
  for (const ref of refs) {
    const source = current.get(ref.artifactId);
    if (!source || source.contentHash !== ref.contentHash || filmHash(source.content) !== ref.contentHash) {
      fail("FILM_SOURCE_CHANGED", "成果来源已更新，不能继续引用旧版本。");
    }
  }
}
export function filmScopeWithin(candidate: FilmScope, allowed: FilmScope): boolean {
  return (["episodeNos", "sceneIds", "shotIds"] as const).every((key) => !allowed[key].length
    || (candidate[key].length > 0 && candidate[key].every((value) => (allowed[key] as readonly (string | number)[]).includes(value))));
}
export function filmInputHash(projectId: string, input: FilmProductionStart): string {
  return filmHash({ projectId, input, schema: FILM_PRODUCTION_SCHEMA, skillVersion: FILM_SKILL_VERSION });
}
export function newFilmRun(options: {
  workspaceId: string; projectId: string; actorId: string; ownerAccountId: string | null;
  input: FilmProductionStart; now?: string; id?: string;
}): FilmProductionRun {
  const now = options.now ?? new Date().toISOString();
  const run: FilmProductionRun = {
    schema: FILM_PRODUCTION_SCHEMA, id: options.id ?? randomUUID(), workspaceId: options.workspaceId,
    projectId: options.projectId, actorId: options.actorId, ownerAccountId: options.ownerAccountId,
    input: filmClone(options.input), inputHash: filmInputHash(options.projectId, options.input), skillVersion: FILM_SKILL_VERSION,
    state: "READY", rowVersion: 1, generation: 1, currentStage: "synopsis", callsUsed: 0,
    stages: FILM_STAGES.map((key) => ({ key, label: FILM_STAGE_LABELS[key],
      state: key === "worldbuilding" && !options.input.policy.includeWorldbuilding ? "skipped" : "pending", artifactIds: [], revisionRounds: 0 })),
    artifacts: [], calls: [], blockers: [], createdAt: now, updatedAt: now, canceledAt: null,
    leaseOwner: null, leaseUntil: null, rework: null,
  };
  if (options.input.entry === "script") {
    const draft: FilmArtifactDraft = { key: "author-script", kind: "author_script", content: { body: options.input.authorScript },
      scope: options.input.scope, source: "author", dependencies: [], preserveAuthorText: true,
      validation: { status: "passed", checks: [{ code: "AUTHOR_TEXT_PRESERVED", passed: true, message: "作者原稿按原文保存，未经改写。" }] } };
    const artifact = filmMakeArtifact(run, "screenplay", draft, now);
    artifact.current = true;
    artifact.acceptance = "policy_accepted";
    artifact.adoption = { mode: "author-input", actorId: run.actorId, policyHash: filmHash(run.input.policy), generation: run.generation,
      contentHash: artifact.contentHash, dependenciesHash: filmHash(artifact.dependencies), at: now };
    run.artifacts.push(artifact);
  }
  return run;
}

export function filmMakeArtifact(run: FilmProductionRun, stage: FilmStage | "postprocess", draft: FilmArtifactDraft, now: string,
  options: { historical?: boolean; derived?: boolean; manualRevisionOf?: string } = {}): FilmArtifact {
  if (!draft.key || draft.key.length > 200 || !draft.kind || draft.kind.length > 100
    || !draft.content || typeof draft.content !== "object" || Array.isArray(draft.content)
    || Buffer.byteLength(JSON.stringify(draft.content), "utf8") > FILM_MAX_ARTIFACT_BYTES) fail("FILM_ARTIFACT_INVALID", "成果结构或大小无效。");
  const scope = filmClone(draft.scope ?? run.rework?.scope ?? run.input.scope);
  const refs = filmClone(draft.dependencies ?? []);
  // Only the orchestrator may mark derived projections/assembly. A scoped change can require a
  // wider scene package or episode delivery, but it must retain exact source provenance.
  if (options.derived && run.rework) {
    if (!refs.length) fail("FILM_DEPENDENCY_REQUIRED", "派生成果必须包含确切来源版本。");
  } else if (!filmScopeWithin(scope, run.rework?.scope ?? run.input.scope)) fail("FILM_SCOPE_EXCEEDED", "生成结果超出了本次允许修改的范围。");
  if (options.historical) {
    for (const ref of refs) {
      const source = run.artifacts.find((a) => a.id === ref.artifactId);
      if (!source || source.contentHash !== ref.contentHash || filmHash(source.content) !== ref.contentHash) fail("FILM_SOURCE_INVALID", "历史来源版本无法核实。");
    }
  } else assertFilmDependencies(run, refs);
  // Only the explicit edit command supplies this identity; automatic execution retains the author-text guard.
  const manualSource = options.manualRevisionOf ? run.artifacts.find(a => a.id === options.manualRevisionOf) : null;
  if (options.manualRevisionOf && (!manualSource || manualSource.source === "author" || manualSource.kind === "author_script"
    || manualSource.stage !== stage || manualSource.key !== draft.key || manualSource.kind !== draft.kind || draft.source !== "generated"))
    fail("FILM_MANUAL_REVISION_INVALID", "手工修订必须来自已有的独立候选版本，不能改写作者原稿。");
  const original = draft.preserveAuthorText || draft.kind === "author_script" || draft.key === "author-script" || draft.source === "author";
  if (run.input.entry === "script" && (original || draft.kind === "screenplay" && !run.rework && !manualSource)
    && draft.content.body !== run.input.authorScript) fail("FILM_AUTHOR_SCRIPT_CHANGED", "作者原稿不能被自动改写。");
  const checked = draft.validation.status === "passed" && draft.validation.checks.length > 0 && draft.validation.checks.every((check) => check.passed);
  if (draft.validation.status === "passed" && !checked) fail("FILM_VALIDATION_INVALID", "检查通过必须包含逐项通过的检查证据。");
  return {
    id: randomUUID(), runId: run.id, stage, key: draft.key, kind: draft.kind, scope,
    revisionNo: Math.max(0, ...run.artifacts.filter((a) => a.key === draft.key && a.stage === stage).map((a) => a.revisionNo)) + 1,
    generation: run.generation,
    content: filmClone(draft.content), contentHash: filmHash(draft.content), dependencies: refs,
    validation: filmClone(draft.validation), acceptance: checked ? "validated" : "generated", current: false, stale: false,
    source: draft.source ?? "generated", skillVersion: run.skillVersion, createdAt: now,
    adoption: null,
  };
}

/** A new candidate does not invalidate anything. Only exact adoption changes the active graph. */
export function filmAdoptArtifact(run: FilmProductionRun, artifactId: string, expectedCurrentArtifactId: string | null,
  acceptance: Extract<FilmAcceptance, "policy_accepted" | "human_approved">, expectedHash?: string,
  actorId = run.actorId, now = new Date().toISOString()): string[] {
  const candidate = run.artifacts.find((a) => a.id === artifactId);
  if (candidate?.kind === "configuration") fail("FILM_INTERNAL_ARTIFACT", "运行配置由启动设置锁定，不能作为创作成果改写或审批。");
  if (!candidate || candidate.stale || (expectedHash !== undefined && candidate.contentHash !== expectedHash)
    || filmHash(candidate.content) !== candidate.contentHash) fail("FILM_ARTIFACT_CHANGED", "候选成果已更新或不存在。");
  if (candidate.validation.status !== "passed" || !candidate.validation.checks.length || candidate.validation.checks.some((v) => !v.passed)) {
    fail("FILM_VALIDATION_REQUIRED", "该候选尚未通过必要检查。");
  }
  assertFilmDependencies(run, candidate.dependencies);
  const current = run.artifacts.find((a) => a.key === candidate.key && a.stage === candidate.stage && a.current);
  if ((current?.id ?? null) !== expectedCurrentArtifactId) fail("FILM_ADOPTION_CONFLICT", "当前采用版本已改变，请重新读取后比较。");
  if (current?.id === candidate.id) {
    if (acceptance === "human_approved") { candidate.acceptance = acceptance; candidate.humanApproval ??= { actorId, contentHash: candidate.contentHash, at: now }; }
    return [];
  }
  if (candidate.adoption) fail("FILM_HISTORY_IMMUTABLE", "历史采用版本不能重写，请另存新候选后采用。");
  if (acceptance === "policy_accepted" && !run.input.policy.autoAccept) fail("FILM_POLICY_REFUSED", "当前策略没有授权自动采用。");
  if (current?.acceptance === "human_approved" && acceptance === "policy_accepted" && !run.rework) fail("FILM_HUMAN_APPROVAL_PROTECTED", "已人工采用的成果需要明确修改范围后才能替换。");
  if (current?.source === "author" && candidate.source !== "author" && !run.rework) fail("FILM_AUTHOR_SCRIPT_CHANGED", "不能自动替换作者原稿。");
  const stale = new Set<string>();
  if (current) {
    current.current = false;
    stale.add(current.id);
    let changed = true;
    while (changed) {
      changed = false;
      for (const artifact of run.artifacts) {
        if (artifact.id === candidate.id || stale.has(artifact.id)) continue;
        if (artifact.dependencies.some((ref) => stale.has(ref.artifactId))) {
          stale.add(artifact.id); artifact.stale = true; artifact.current = false; changed = true;
        }
      }
    }
  }
  candidate.acceptance = acceptance; candidate.current = true;
  candidate.adoption = { mode: acceptance === "policy_accepted" ? "policy" : "human", actorId,
    policyHash: filmHash(run.input.policy), generation: run.generation, contentHash: candidate.contentHash,
    dependenciesHash: filmHash(candidate.dependencies), at: now };
  if (acceptance === "human_approved") candidate.humanApproval = { actorId, contentHash: candidate.contentHash, at: now };
  if (stale.size) {
    for (const stage of run.stages) {
      if (stage.key === candidate.stage || stage.state === "skipped") continue;
      const affected = run.artifacts.some((a) => a.stage === stage.key && stale.has(a.id));
      if (affected && stage.state === "complete") stage.state = "pending";
    }
  }
  return [...stale];
}

/** Internal frozen settings are run facts, not policy approval or a person's creative approval. */
export function filmLockConfiguration(run: FilmProductionRun, artifactId: string, now: string): void {
  const a = run.artifacts.find((item) => item.id === artifactId);
  if (!a || a.kind !== "configuration" || a.key !== "configuration" || a.source !== "generated" || a.dependencies.length
    || a.stale || a.adoption || a.validation.status !== "passed" || !a.validation.checks.length || a.validation.checks.some(c => !c.passed)
    || a.contentHash !== filmHash(a.content) || a.content.skillVersion !== run.skillVersion || a.content.videoMode !== (run.input.policy.autoVideo ? "automatic" : "external-upload")
    || !a.content.models || typeof a.content.models !== "object" || Array.isArray(a.content.models)
    || !a.content.media || typeof a.content.media !== "object" || Array.isArray(a.content.media)
    || Object.keys(a.content).some(key => !["models", "media", "skillVersion", "videoMode"].includes(key))
    || run.artifacts.some(item => item.id !== a.id && item.kind === "configuration" && item.current)) {
    fail("FILM_CONFIGURATION_INVALID", "运行配置锁定结构或版本无效。");
  }
  a.current = true; a.acceptance = "validated";
  a.adoption = { mode: "configuration-lock", actorId: run.actorId, policyHash: filmHash(run.input.policy), generation: run.generation,
    contentHash: a.contentHash, dependenciesHash: filmHash([]), at: now };
}

/** Inherit the explicit source closure, keeping exact content and validation; no generation. */
export function filmInheritArtifacts(run: FilmProductionRun, source: FilmProductionRun, requested: FilmArtifactRef[], now: string): void {
  if (source.workspaceId !== run.workspaceId || source.projectId !== run.projectId) fail("FILM_SOURCE_INVALID", "接力来源必须属于当前作品。");
  // Completed plans and immutable images retain their source's creative settings and worldbuilding scope.
  // This release does not reinterpret inherited content; execution/budget/audio policies remain independent.
  const settings = filmSettingsSchema.safeParse(run.input.settings), sourceSettings = filmSettingsSchema.safeParse(source.input.settings);
  if (!settings.success || !sourceSettings.success || filmCanonical(settings.data) !== filmCanonical(sourceSettings.data)
    || (run.input.policy.includeWorldbuilding ?? false) !== (source.input.policy.includeWorldbuilding ?? false)) fail("FILM_SOURCE_SETTINGS_MISMATCH",
    "接力与局部优化须沿用来源的创作设置和世界观开关。请恢复来源设置，或从想法、原稿新建任务。");
  assertFilmDependencies(source, requested);
  const reusable = new Set<string>(FILM_REUSABLE_KINDS);
  for (const ref of requested) if (!reusable.has(source.artifacts.find((a) => a.id === ref.artifactId)!.kind)) {
    fail("FILM_SOURCE_NOT_REUSABLE", "该成果包含原任务的配置或媒体身份，请选用文本成果接力并重新制作媒体。");
  }
  const selected = new Set<string>();
  const visit = (id: string): void => {
    if (selected.has(id)) return;
    const item = source.artifacts.find((a) => a.id === id);
    if (!item || !item.current || item.stale) fail("FILM_SOURCE_CHANGED", "接力来源已失效。");
    // Old configuration describes credentials/model routing of that run, never reusable story content.
    if (item.kind === "configuration") return;
    if (!reusable.has(item.kind)) fail("FILM_SOURCE_NOT_REUSABLE", "接力依赖包含不能跨任务复制的媒体，请选择较早的文本版本。");
    if (filmHash(item.content) !== item.contentHash) fail("FILM_SOURCE_CHANGED", "接力来源内容校验失败。");
    if (item.kind === "frame" || item.kind === "asset_image") assertReusableImage(source, item);
    selected.add(id); for (const dependency of item.dependencies) visit(dependency.artifactId);
  };
  for (const ref of requested) visit(ref.artifactId);
  const ids = new Map([...selected].map((id) => [id, randomUUID()]));
  for (const original of source.artifacts.filter((a) => selected.has(a.id))) {
    const dependencies = original.dependencies.filter((ref) => ids.has(ref.artifactId)).map((ref) => ({ ...ref, artifactId: ids.get(ref.artifactId)! }));
    const candidateId = original.kind === "screenplay_review" ? original.key.slice("screenplay_review:".length) : null;
    const key = candidateId && ids.has(candidateId) ? `screenplay_review:${ids.get(candidateId)!}` : original.key;
    run.artifacts.push({ ...filmClone(original), id: ids.get(original.id)!, key, runId: run.id, dependencies,
      source: "inherited", createdAt: now, generation: run.generation, acceptance: "policy_accepted", current: true, stale: false,
      adoption: { mode: "inheritance", actorId: run.actorId, policyHash: filmHash(run.input.policy), generation: run.generation,
        contentHash: original.contentHash, dependenciesHash: filmHash(dependencies), at: now } });
  }
  for (const stage of run.stages) {
    const inherited = run.artifacts.filter((a) => a.stage === stage.key && a.current);
    stage.artifactIds = inherited.map((a) => a.id);
    const sourceStage = source.stages.find((s) => s.key === stage.key);
    // A partial stage is not relabelled complete merely because one of its artifacts was imported.
    const required = sourceStage?.artifactIds.filter((id) => source.artifacts.find((a) => a.id === id)?.kind !== "configuration") ?? [];
    if (sourceStage?.state === "complete" && required.length && required.every((id) => selected.has(id))) stage.state = "complete";
  }
  run.currentStage = run.stages.find((s) => s.state === "pending")?.key ?? null;
}
function assertReusableImage(source: FilmProductionRun, artifact: FilmArtifact): void {
  const parsed = filmMediaObjectSchema.safeParse(artifact.content.object);
  const identity = artifact.kind === "frame" ? "shotId" : "assetId";
  if (!parsed.success || !["image/png", "image/jpeg", "image/webp"].includes(parsed.data.mimeType)
    || typeof artifact.content[identity] !== "string" || !artifact.content[identity]
    || Object.keys(artifact.content).some((key) => ![identity, "object", "uploadedAssetId"].includes(key))) {
    fail("FILM_SOURCE_NOT_REUSABLE", "接力媒体必须是带确切原图对象的不可变图片，不能复制旧运行内部指针。");
  }
  const object = parsed.data, parts = object.objectKey.split("/"), uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const ext = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" }[object.mimeType as "image/png" | "image/jpeg" | "image/webp"];
  const owned = parts[1] === source.workspaceId && parts[2] === source.projectId;
  const generated = parts.length === 6 && parts[0] === "film-media" && uuid.test(parts[3]!) && uuid.test(parts[4]!);
  const uploaded = parts.length === 5 && parts[0] === "uploads" && uuid.test(parts[3]!);
  if (!owned || (!generated && !uploaded) || parts.at(-1) !== `${object.checksumSha256}.${ext}`) {
    fail("FILM_SOURCE_NOT_REUSABLE", "接力媒体的作品范围或 SHA-256 对象身份不匹配。");
  }
}
export function filmCompleteStage(run: FilmProductionRun, stage: FilmStage | "postprocess"): void {
  if (stage === "postprocess") {
    if (!filmCurrentArtifacts(run).some((a) => {
      const object = a.content.object as Record<string, unknown> | null;
      return a.kind === "delivery" && !!object && typeof object.objectKey === "string" && typeof object.checksumSha256 === "string"
        && /^[a-f0-9]{64}$/.test(object.checksumSha256) && Number(object.byteSize) > 0 && object.mimeType === "video/mp4";
    })) fail("FILM_DELIVERY_REQUIRED", "尚无实际成片文件，不能标记成片完成。");
    run.currentStage = null; run.state = "PREVIEW_READY"; return;
  }
  const view = run.stages.find((s) => s.key === stage)!;
  view.state = "complete";
  view.artifactIds = filmCurrentArtifacts(run).filter((a) => a.stage === stage).map((a) => a.id);
  const next = run.stages.find((s) => s.state === "pending" || s.state === "blocked");
  if (next) { run.currentStage = next.key; run.state = "RUNNING"; }
  else {
    const current = filmCurrentArtifacts(run);
    const missing: string[] = [];
    for (let episodeNo = 1; episodeNo <= run.input.settings.episodeCount; episodeNo++) {
      for (const kind of ["screenplay", "acting", "shot_plan"]) {
        if (!current.some(a => a.kind === kind && a.key === `${kind}:${episodeNo}` && a.scope.episodeNos.includes(episodeNo))) missing.push(`${kind}:${episodeNo}`);
      }
    }
    if (missing.length) fail("FILM_EPISODES_INCOMPLETE", `仍有集数的剧本、表演或镜头规划失效，不能标记制作包就绪：${missing.slice(0, 6).join("、")}`);
    if (run.input.policy.autoVideo) { run.currentStage = "postprocess"; run.state = "POSTPROCESSING"; }
    else { run.currentStage = null; run.state = "WAITING_EXTERNAL_VIDEO"; }
  }
}
export function filmCallInputHash(run: FilmProductionRun, stage: FilmStage | "postprocess", operation: unknown): string {
  return filmHash({ runId: run.id, generation: run.generation, stage, operation,
    sources: filmCurrentArtifacts(run).map((a) => ({ artifactId: a.id, contentHash: a.contentHash })), instruction: run.rework?.instruction ?? null });
}
export function filmRecoverExpired(run: FilmProductionRun, now: string): boolean {
  if (!run.leaseOwner || !run.leaseUntil || run.leaseUntil > now) return false;
  for (const call of run.calls.filter((c) => c.generation === run.generation)) {
    if (call.state === "submitted") { call.state = "unknown"; call.errorCode = "FILM_REQUEST_UNKNOWN"; call.finishedAt = now; }
    if (call.state === "reserved") { call.state = "rejected"; call.errorCode = "FILM_NOT_SENT"; call.finishedAt = now; }
  }
  const uncertain = run.calls.some((c) => c.generation === run.generation && c.state === "unknown");
  if (uncertain && run.state !== "CANCELED") {
    run.state = "NEEDS_ATTENTION";
    run.blockers = [{ code: "FILM_REQUEST_UNKNOWN", message: "上次请求结果未知，已停止新调用，请核实原请求。" }];
  }
  run.leaseOwner = null; run.leaseUntil = null;
  return true;
}
export function filmAmountUnits(value: string): bigint {
  if (!/^\d{1,9}(?:\.\d{1,8})?$/.test(value)) fail("FILM_PRICE_INVALID", "费用格式无效。");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 100000000n + BigInt(fraction.padEnd(8, "0"));
}
export function filmNewCall(run: FilmProductionRun, stage: FilmStage | "postprocess", operation: FilmOperationPlan, now: string): FilmCall {
  if (!/^[a-zA-Z0-9_.:/-]{1,240}$/.test(operation.operationKey)) fail("FILM_OPERATION_INVALID", "阶段操作身份无效。");
  if (!["local", "text", "image", "vision", "tts", "compose"].includes(operation.kind) && !(run.input.policy.autoVideo && operation.kind === "video")) fail("FILM_VIDEO_GENERATION_FORBIDDEN", "该创作模式不调用视频生成。");
  assertFilmDependencies(run, operation.dependencies ?? []);
  if (filmIsPaid(operation.kind)) {
    const limits = run.budgetRevisions?.at(-1) ?? run.input.policy;
    if (run.input.policy.autoVideo && (!limits.maximumAmount || !operation.maximumAmount || filmAmountUnits(operation.maximumAmount) === 0n))
      fail("FILM_PRICE_UNAVAILABLE", "缺少有效的本次费用上限或供应商报价。");
    if (run.callsUsed >= limits.maxCalls) fail("FILM_CALL_BUDGET_EXCEEDED", "已达到本次允许的调用次数。");
    if (limits.maximumAmount !== undefined) {
      if (operation.maximumAmount === undefined || operation.currency === undefined) fail("FILM_PRICE_UNAVAILABLE", "当前步骤缺少可信费用上限，不能保证本次金额预算。");
      if (operation.currency !== run.input.policy.currency) fail("FILM_CURRENCY_MISMATCH", "当前步骤报价币种与本次预算不一致。");
      const prior = run.calls.filter((c) => filmIsPaid(c.kind) && c.errorCode !== "FILM_NOT_SENT");
      if (prior.some((call) => call.maximumAmount === null || call.currency !== run.input.policy.currency)) fail("FILM_PRICE_UNAVAILABLE", "已有请求费用未知，不能承诺剩余金额预算。");
      const held = prior.reduce((sum, call) => sum + filmAmountUnits(call.maximumAmount!), 0n);
      if (held + filmAmountUnits(operation.maximumAmount) > filmAmountUnits(limits.maximumAmount)) fail("FILM_MONEY_BUDGET_EXCEEDED", "当前步骤超出本次剩余预算，已保留已有成果。");
    } else if (!run.input.policy.allowUnpricedCalls) {
      fail("FILM_BUDGET_REQUIRED", "请设定本次最高费用，或明确允许在调用次数上限内使用价格待核实的能力。");
    }
    if (operation.maximumAmount !== undefined) {
      filmAmountUnits(operation.maximumAmount);
      if (operation.currency === undefined) fail("FILM_PRICE_UNAVAILABLE", "报价缺少币种。");
    }
  }
  const id = randomUUID();
  return { id, runId: run.id, generation: run.generation, stage, operationKey: operation.operationKey, kind: operation.kind,
    state: "reserved", clientRequestKey: `film:${run.id}:${id}`, providerRequestId: null,
    maximumAmount: operation.maximumAmount ?? null, currency: operation.currency ?? null, operation: filmClone(operation),
    artifactIds: [],
    inputHash: filmCallInputHash(run, stage, operation), checkpoint: null, errorCode: null, createdAt: now, finishedAt: null };
}
