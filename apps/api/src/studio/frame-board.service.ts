import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { AutoCreationRunView, FrameAsset, FrameBoard, FramePlan, FrameQuote, FrameShot } from "@ai-drama/contracts";
import { PersistenceError, storeActorId, storeOwnerAccountFilter, withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import { creatorAccountIdFromActor, decideReserve, filmAmountUnits, filmHash, membershipDenialMessage } from "@ai-drama/domain";
import { assertComfyUiSourceImage, filmFrameMatchesAspectRatio, filmMaterialize, filmSha256 } from "@ai-drama/providers";
import type { MembershipStore } from "../membership/membership-store";
import type { AutoCreationService } from "./auto-creation.service";
import type { CastingService } from "./casting.service";
import { FF_IMAGE_SIZE, FfImageError } from "./ff-image-transport";
import type { FrameProvider, FrameReference } from "./frame-provider";
import { addAsset, addSchema, adoptSchema, changed, editBoard, editSchema, initialBoard, invalid, parse, planSchema, submitSchema, targetOf } from "./frame-board";
import { FrameStore, type ActorBinding, type FrameContext, type FrameObjects, type FrameScope } from "./frame-board.store";

type Target = FrameAsset | FrameShot;
type Kind = "image" | "vision";
type Operation = {
  targetId: string; kind: Kind; inputHash: string; grantIds: string[]; referenceCount: number;
  actorBindings: ActorBinding[];
  quote: Awaited<ReturnType<FrameProvider["quote"]>>;
};
type Task = Operation & { id: string };
interface Dependencies {
  pool: DatabasePool; workspaceId: string; workDir?: string; objects: FrameObjects;
  auto: Pick<AutoCreationService, "get">; casting: Pick<CastingService, "resolve" | "checkGrants">;
  provider: FrameProvider; membership: MembershipStore;
}

function amount(units: bigint) {
  return String(units / 100000000n) + "." + String(units % 100000000n).padStart(8, "0");
}
function available(board: FrameBoard, id: string, addingImage = false) {
  const target = targetOf(board, id);
  if (board.pending.includes(id)) invalid("此项仍在生成或回执待核实，请勿重复提交。", "IDEMPOTENCY_IN_PROGRESS");
  if (addingImage && target.images.length >= 30) invalid("该项已达 30 个候选版本的上限。");
  return target;
}
function bindings(actors: ActorBinding[]) {
  return actors.map(({ characterId, grantId }) => ({ characterId, grantId }));
}
function requireBindings(actual: ActorBinding[], expected: ActorBinding[]) {
  if (expected.some(a => !actual.some(b => a.characterId === b.characterId && a.grantId === b.grantId)))
    invalid("演员绑定已更换，不能使用未包含当前演员授权的候选图。");
}
function targetAssets(board: FrameBoard, target: Target) {
  return "kind" in target ? [target] : board.assets.filter(a => target.assetIds.includes(a.id));
}
function checkPromptLength(prompt: string) {
  if (prompt.length > 2000) invalid("提示词和参考素材描述合计超过 2000 字，请精简后重试。");
}

/** Separate image workspace. No film worker starts here and no film artifact is silently replaced. */
export class FrameBoardService {
  private readonly store: FrameStore;
  constructor(private readonly deps: Dependencies) { this.store = new FrameStore(deps.pool, deps.objects); }

  private async context(scope: FrameScope): Promise<FrameContext> {
    const owner = storeOwnerAccountFilter(), actor = storeActorId();
    if (!owner || (actor !== "server-owner" && creatorAccountIdFromActor(actor) !== owner))
      invalid("请以作品所有者登录后访问分镜图。", "NOT_FOUND");
    const result = await this.deps.auto.get(scope.projectId, scope.runId);
    const run = (result.body as { run?: AutoCreationRunView }).run;
    if (result.status !== 200 || run?.projectId !== scope.projectId || run.runId !== scope.runId)
      invalid("未找到指定作品的有效编剧稿。", "NOT_FOUND");
    const initial = initialBoard(run, scope.episodeNo);
    const id = filmHash({ owner, workspace: this.deps.workspaceId, source: initial.version });
    initial.version = id;
    return { ...scope, id, workspaceId: this.deps.workspaceId, owner, actor, initial, updatedAt: run.updatedAt };
  }

  private async writable(scope: FrameScope) {
    const ctx = await this.context(scope);
    if (!await this.store.ready()) invalid("分镜图存储尚未启用。", "REAL_MEDIA_STORAGE_NOT_READY");
    return ctx;
  }

  async read(scope: FrameScope) {
    const ctx = await this.context(scope);
    if (!await this.store.ready()) return { ...ctx.initial, blocker: "分镜图存储尚未启用，暂时只读。" };
    return this.store.read(ctx);
  }

  async assertProjectUsage(projectId: string, ownerAccountId: string | null, usage: "video" | "commercial") {
    if (!await this.store.ready()) return;
    const grants = await withFilmTransaction(this.deps.pool, async db => {
      const rows = await db.query<{ grant_id: string; owner_account_id: string }>(`SELECT DISTINCT i.owner_account_id, unnest(i.grant_ids) AS grant_id
        FROM frame_image i WHERE i.workspace_id=$1 AND i.project_id=$2 AND i.ever_adopted AND cardinality(i.grant_ids)>0`,
      [this.deps.workspaceId, projectId]);
      return rows.rows;
    });
    if (!grants.length) return;
    if (!ownerAccountId || grants.some(row => row.owner_account_id !== ownerAccountId))
      invalid("授权材料与作品所有者不一致。", "CASTING_NOT_AUTHORIZED");
    await this.deps.casting.checkGrants(projectId, ownerAccountId, grants.map(row => row.grant_id), usage);
  }

  private async actors(ctx: FrameContext, refs: FrameAsset[]) {
    const ids = refs.filter(a => a.kind === "character").map(a => a.id);
    const list = await this.deps.casting.resolve(ctx.projectId, ctx.owner, ids, "image", ctx.runId, true);
    if (list.some(a => !a.photos[0])) invalid("指定演员缺少有效的正面主图。");
    return list;
  }
  private async check(ctx: FrameContext, grants: string[], download = false) {
    if (!grants.length) return;
    await this.deps.casting.checkGrants(ctx.projectId, ctx.owner, grants, "image");
    if (download) await this.deps.casting.checkGrants(ctx.projectId, ctx.owner, grants, "commercial");
  }

  async content(scope: FrameScope, imageId: string, download: boolean) {
    const ctx = await this.writable(scope);
    const image = await this.store.image(ctx, imageId);
    await this.check(ctx, image.grant_ids, download);
    const response = await this.store.bytes(ctx, image);
    await this.check(ctx, image.grant_ids, download);
    return response;
  }

  async add(scope: FrameScope, body: unknown) {
    const ctx = await this.writable(scope), input = parse(addSchema, body);
    return this.store.mutate(ctx, input.version, "add", input, (_, board) => {
      for (const id of input.shotIds) available(board, id);
      addAsset(board, input);
    });
  }

  async edit(scope: FrameScope, body: unknown) {
    const ctx = await this.writable(scope), input = parse(editSchema, body);
    return this.store.mutate(ctx, input.version, "edit", input, async (_, board) => {
      const target = available(board, input.targetId);
      if ((input.videoPrompt || input.locked) && target.adoptedId) {
        const row = await this.store.image(ctx, target.adoptedId, target.id);
        await this.check(ctx, row.grant_ids);
      }
      editBoard(board, input);
    });
  }

  async adopt(scope: FrameScope, body: unknown) {
    const ctx = await this.writable(scope), input = parse(adoptSchema, body);
    return this.store.mutate(ctx, input.version, "adopt", input, async (db, board) => {
      const target = available(board, input.targetId);
      const row = await this.store.image(ctx, input.imageId, target.id);
      await this.check(ctx, row.grant_ids);
      const actors = await this.actors(ctx, targetAssets(board, target));
      requireBindings(row.actor_bindings, actors);
      if (target.adoptedId === row.id) return false;
      if ("kind" in target) target.locked = true;
      else target.videoPrompt = "";
      target.adoptedId = row.id;
      await db.query("UPDATE frame_image SET ever_adopted=true WHERE id=$1 AND board_id=$2", [row.id, ctx.id]);
    });
  }

  async upload(scope: FrameScope, version: string, targetId: string, bytes: unknown, type: string | undefined, consent: boolean) {
    if (!consent || !Buffer.isBuffer(bytes) || (type !== "image/png" && type !== "image/jpeg"))
      invalid("请确认图片使用权；真人肖像须从演员库上传。");
    const ctx = await this.writable(scope), board = await this.store.read(ctx);
    if (version !== board.version) changed();
    const target = available(board, targetId, true);
    if ("kind" in target && target.kind === "character") invalid("请从演员库上传并核验角色照片。");
    const actors = await this.actors(ctx, targetAssets(board, target));
    const grants = actors.map(a => a.grantId);
    const originalHash = filmSha256(bytes);
    await this.store.checkUpload(ctx, [originalHash], grants);
    let decoded;
    try {
      const { width, height } = assertComfyUiSourceImage(bytes, type);
      if (Math.max(width, height) > Math.min(width, height) * 10) throw new Error();
      decoded = await filmMaterialize(bytes, "IMAGE", { workDir: this.deps.workDir ?? tmpdir() });
    } catch { invalid("请上传可解码的 PNG 或 JPEG 图片，大小不超过 8 MiB，长边不超过 4096 像素。"); }
    if (!("kind" in target) && !filmFrameMatchesAspectRatio(decoded, "9:16")) invalid("分镜图需要 9:16 竖屏。");
    const hashes = [originalHash, filmSha256(decoded.bytes)];
    if (hashes[1] !== originalHash) await this.store.checkUpload(ctx, hashes, grants);
    const row = await this.store.put(ctx, targetId, { bytes: decoded.bytes, mimeType: "image/png" }, grants, bindings(actors), "upload");
    return this.store.mutate(ctx, version, "upload", { targetId, imageId: row.id, consent }, async (db, current) => {
      const now = await this.actors(ctx, targetAssets(current, target));
      if (filmHash(bindings(now)) !== filmHash(row.actor_bindings)) changed();
      await this.store.checkUpload(ctx, hashes, grants);
      await this.store.append(db, ctx, current, row);
    });
  }

  private async member(ctx: FrameContext, kind: Kind, units: number) {
    if (ctx.actor === "server-owner") return;
    const store = this.deps.membership, feature = kind === "image" ? "image" : "writing";
    const now = new Date();
    const membership = await store.currentMembership(ctx.workspaceId, ctx.owner, now);
    const [plans, balances] = await Promise.all([store.listPlans(ctx.workspaceId), store.balances(ctx.workspaceId, ctx.owner)]);
    const result = decideReserve({ now: now.getTime(),
      membership: membership && { status: membership.status, startsAt: Date.parse(membership.startsAt), endsAt: Date.parse(membership.endsAt) },
      featureEnabled: plans.find(p => p.id === membership?.planId)?.features.some(f => f.feature === feature && f.enabled) === true,
      remaining: balances[feature], units, existing: null,
    });
    if (result.action === "deny") invalid(membershipDenialMessage(result.code, feature), result.code);
  }

  private async prepare(ctx: FrameContext, board: FrameBoard, plan: FramePlan, targetId: string, materialize: boolean,
    quoteFor: (kind: Kind, references: number) => Operation["quote"] | Promise<Operation["quote"]>) {
    const kind: Kind = plan.mode === "vision" ? "vision" : "image";
    const target = targetOf(board, targetId);
    const assets = targetAssets(board, target);
    const actors = await this.actors(ctx, assets);
    const grants = new Set(actors.map(a => a.grantId));
    const refs: FrameReference[] = [], hashes: string[] = [];
    const include = async (imageId: string, source: Target, label: string) => {
      const row = await this.store.image(ctx, imageId, source.id);
      await this.check(ctx, row.grant_ids);
      row.grant_ids.forEach(id => grants.add(id));
      if (kind === "vision") requireBindings(row.actor_bindings, actors);
      hashes.push(filmHash({ id: row.id, checksum: row.checksum, label }));
      if (materialize) refs.push({ ...await this.store.bytes(ctx, row), label });
    };
    let prompt: string;
    if ("kind" in target) {
      if (kind === "vision") invalid("仅可为已采用的分镜图生成视频提示词。");
      if (actors.length) invalid("角色已有指定演员，请在演员库管理照片。");
      prompt = [target.kind === "character" ? "虚构角色定妆照，正面，纯净背景" :
        target.kind === "location" ? "无人场景参考图" : "道具静物参考图", target.name, plan.prompt ?? target.description].join("。");
    } else if (kind === "vision") {
      if (!target.adoptedId) invalid("请先采用当前镜头的画面。");
      await include(target.adoptedId, target, "已采用首帧");
      prompt = [target.description, target.framing, target.angle, target.seconds + " 秒", target.action, plan.prompt].filter(Boolean).join("。");
    } else {
      for (const asset of assets) {
        const actor = actors.find(a => a.characterId === asset.id);
        if (actor) {
          const main = actor.photos[0]!;
          hashes.push(filmHash({ characterId: asset.id, grantId: actor.grantId, checksum: filmSha256(main.bytes) }));
          if (materialize) refs.push({ ...main, label: asset.name });
        } else if (asset.locked && asset.adoptedId) {
          await include(asset.adoptedId, asset, asset.name);
        }
      }
      const imagePrompt = plan.prompt ?? target.imagePrompt;
      prompt = [target.framing, target.angle,
        ...(imagePrompt.includes(target.description) ? [] : [target.description]), imagePrompt,
        ...assets.map(asset => asset.name + "：" + asset.description)].join("。");
    }
    checkPromptLength(prompt);
    const quote = await quoteFor(kind, hashes.length);
    if (kind === "image" && !("kind" in target)) {
      // FF supplies the source canvas. materializeFfFrame crops it to the editor's 9:16 after validation.
      const canvas = quote.provider === "ff-api"
        ? `2:3 竖幅原图（${FF_IMAGE_SIZE} 像素），主体居中，左右预留裁切空间，人物和关键道具远离画面边缘`
        : "9:16 竖屏";
      prompt = canvas + "。" + prompt;
      checkPromptLength(prompt);
    }
    if (grants.size && quote.provider !== "dashscope-media") invalid("演员仅授权百炼北京处理，请联系管理员核对模型渠道。");
    const grantIds = Array.from(grants);
    const actorBindings = bindings(actors);
    const inputHash = filmHash({ prompt, hashes, grantIds, actorBindings, targetId, kind, quote });
    const operation: Operation = { targetId, inputHash, kind, grantIds, actorBindings, referenceCount: hashes.length, quote };
    return { operation, refs, prompt };
  }

  private async estimate(ctx: FrameContext, plan: FramePlan) {
    const board = await this.store.read(ctx);
    if (board.version !== plan.version) changed();
    if (new Set(plan.targetIds).size !== plan.targetIds.length || (plan.mode !== "missing" && plan.targetIds.length !== 1)
      || (plan.mode === "missing" && plan.prompt)) invalid("请确认选定的镜头范围，每次仅可重做一项。");
    await this.member(ctx, plan.mode === "vision" ? "vision" : "image", plan.targetIds.length);
    const operations: Operation[] = [];
    // A single plan uses one FF text-to-image tariff. Never share it across requests,
    // across reference counts or with the final pre-dispatch check for each actual call.
    let imageQuote: Operation["quote"] | undefined;
    const quoteFor = async (kind: Kind, references: number) => {
      if (imageQuote && kind === "image" && !references) return imageQuote;
      const value = await this.deps.provider.quote(kind, references);
      if (value.provider === "ff-api" && kind === "image" && !references) imageQuote = value;
      return value;
    };
    for (const id of plan.targetIds) {
      const target = available(board, id, plan.mode !== "vision");
      if (plan.mode === "missing" && ("kind" in target || target.images.length || target.adoptedId))
        invalid("补图只能选择尚无候选图的镜头，请刷新核对。", "REVISION_CONFLICT");
      const { operation } = await this.prepare(ctx, board, plan, id, false, quoteFor);
      operations.push(operation);
    }
    const first = operations[0]!.quote;
    if (operations.some(op => op.quote.model !== first.model || op.quote.provider !== first.provider)) changed();
    const units = operations.map(op => filmAmountUnits(op.quote.price));
    if (units.some(n => n <= 0n)) invalid("不能使用未定价的分镜模型。");
    const quote: FrameQuote = {
      hash: filmHash({ board: ctx.id, plan, operations }),
      amount: amount(units.reduce((a, b) => a + b, 0n)),
      unitPrice: new Set(units).size === 1 ? first.price : "",
      count: operations.length, model: first.model, provider: first.provider,
      items: operations.map(op => ({ targetId: op.targetId, price: op.quote.price, referenceCount: op.referenceCount, actorBindings: op.actorBindings })),
    };
    return { quote, operations };
  }

  async quote(scope: FrameScope, input: unknown) {
    const ctx = await this.writable(scope);
    return (await this.estimate(ctx, parse(planSchema, input))).quote;
  }

  private async replay(ctx: FrameContext, key: string, requestHash: string) {
    return withFilmTransaction(this.deps.pool, async db => {
      const result = await db.query(`SELECT request_hash FROM frame_call WHERE board_id=$1 AND request_key=$2 LIMIT 1`, [ctx.id, key]);
      if (!result.rows.length) return false;
      if (result.rows[0]!.request_hash !== requestHash) invalid("请求标识已用于其他分镜操作。", "IDEMPOTENCY_KEY_REUSED");
      return true;
    });
  }

  async generate(scope: FrameScope, input: unknown, idempotencyKey?: string) {
    const ctx = await this.writable(scope);
    const { quoteHash, confirmed, ...plan } = parse(submitSchema, input);
    const key = parse(z.string().uuid(), idempotencyKey);
    const requestHash = filmHash(input);
    if (await this.replay(ctx, key, requestHash)) return this.store.read(ctx);
    const { quote, operations } = await this.estimate(ctx, plan);
    if (!confirmed) changed();
    if (quote.hash !== quoteHash) {
      if (quote.provider === "ff-api" && plan.mode !== "vision")
        invalid("模型、素材或报价已变化，尚未提交，请核对最新报价。", "FRAME_PRICE_CHANGED");
      changed();
    }
    const tasks = operations.map(op => ({ ...op, id: randomUUID() }));
    // Atomic reservation of the entire confirmed set. Neither membership nor
    // provider calls are consumed if any reservation in the set fails.
    await this.store.mutate(ctx, plan.version, "reserve", { key, plan, quote }, async (db, board) => {
      for (const task of tasks) {
        const { id, targetId, kind, inputHash, grantIds } = task;
        if (ctx.actor !== "server-owner") {
          const hold = await this.deps.membership.reserve(ctx.workspaceId, {
            accountId: ctx.owner, feature: kind === "image" ? "image" : "writing", projectId: ctx.projectId,
            operation: "frame-" + kind, taskKey: id, idempotencyKey: id,
          }, db);
          if (!hold.ok) invalid(hold.message, hold.code);
          if ("skipped" in hold || hold.replay) invalid("会员额度未能预留，未提交任务。", "MEMBERSHIP_REQUIRED");
        }
        await db.query(`INSERT INTO frame_call(id, board_id, request_key, request_hash, quote_hash, target_id,
          kind, price, model, provider, config_version, input_hash, grant_ids, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::uuid[],'reserved')`,
        [id, ctx.id, key, requestHash, quoteHash, targetId, kind, task.quote.price, task.quote.model,
          task.quote.provider, task.quote.version, inputHash, grantIds]);
        board.pending.push(targetId);
        board.issues = board.issues.filter(issue => issue.targetId !== targetId);
      }
    });
    for (const task of tasks) await this.execute(ctx, plan, task);
    return this.store.read(ctx);
  }

  private async execute(ctx: FrameContext, plan: FramePlan, task: Task) {
    const { id, targetId, kind, inputHash, grantIds } = task;
    let submitted = false, returned = false;
    try {
      const board = await this.store.read(ctx);
      // FF image() re-reads the tariff and checks task.quote.version before authorize().
      const { operation, refs, prompt } = await this.prepare(ctx, board, plan, targetId, true, (kind, count) =>
        task.quote.provider === "ff-api" && kind === "image" ? task.quote : this.deps.provider.quote(kind, count));
      if (inputHash !== operation.inputHash) changed();
      const authorize = async (recheck?: () => Promise<void>) => {
        await this.member(ctx, kind, 0);
        await withFilmTransaction(this.deps.pool, async db => {
          const latest = await this.store.read(ctx, true);
          if (inputHash !== (await this.prepare(ctx, latest, plan, targetId, false, () => task.quote)).operation.inputHash) changed();
          const result = await db.query(`UPDATE frame_call SET status='submitted',updated_at=now()
            WHERE id=$1 AND board_id=$2 AND status='reserved' RETURNING id`, [id, ctx.id]);
          if (!result.rows.length) changed();
          // Row locks can wait longer than a settings change. Recheck the local vault only,
          // before committing submitted, so a revoked policy releases the hold as unsent.
          await recheck?.();
        });
        submitted = true;
      };
      const result = kind === "image"
        ? await this.deps.provider.image(prompt, refs, id, task.quote.version, authorize)
        : await this.deps.provider.vision(prompt, refs[0]!, id, task.quote.version, authorize);
      returned = true;
      if (!submitted) invalid("分镜模型未通过发送前检查。");
      const image = typeof result === "string" ? null : await this.store.put(ctx, targetId, result, grantIds, task.actorBindings, "generated");
      const history = { id, targetId, imageId: image?.id, videoPrompt: typeof result === "string" ? result : undefined };
      await this.store.mutate(ctx, null, "generated", history, async (db, current) => {
        await this.check(ctx, grantIds);
        const change = await db.query(`UPDATE frame_call SET status='succeeded',provider_request_id=$3,updated_at=now()
          WHERE id=$1 AND board_id=$2 AND status='submitted' RETURNING id`, [id, ctx.id, typeof result === "string" ? null : result.requestId ?? null]);
        if (!change.rows.length) changed();
        if (image) await this.store.append(db, ctx, current, image);
        else {
          const target = targetOf(current, targetId);
          if (!("videoPrompt" in target) || typeof result !== "string") changed();
          target.videoPrompt = result;
        }
        current.pending = current.pending.filter(item => item !== targetId);
      });
    } catch (error) {
      const rejected = !returned && error instanceof PersistenceError && error.code === "FRAME_PROVIDER_REJECTED";
      const unknown = returned || (submitted && !rejected);
      const status = unknown ? "unknown" : rejected ? "rejected" : "unsent";
      const failure = error instanceof FfImageError ? error : undefined;
      const message = failure ? failure.message : unknown ? "分镜回执或存储结果尚未核实，请勿重复生成。" :
        error instanceof PersistenceError ? error.message : "未发送，请检查素材和权限后重试。";
      await this.store.mutate(ctx, null, status, { id, targetId, message }, async (db, current) => {
        const updated = await db.query(`UPDATE frame_call SET status=$3,message=$4,provider_request_id=$5,updated_at=now() WHERE id=$1 AND board_id=$2
          AND status IN ('reserved','submitted') RETURNING id`, [id, ctx.id, status, message, failure?.requestId ?? null]);
        if (!updated.rows.length) return false;
        if (!unknown) current.pending = current.pending.filter(item => item !== targetId);
        current.issues.push({ targetId, message });
      });
      if (ctx.actor !== "server-owner") await this.deps.membership.noteRun({ runId: id, outcome: unknown ? "unknown" : "unsent" });
      return;
    }
    if (ctx.actor !== "server-owner") await this.deps.membership.noteRun({ runId: id, outcome: "sent" });
  }
}
