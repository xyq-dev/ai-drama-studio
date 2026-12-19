import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { expect } from "vitest";
import { PersistenceError, runWithStoreCreatorAccess, withFilmTransaction, type DatabasePool } from "@ai-drama/database";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import { CastingService } from "../src/studio/casting.service";
import { FrameBoardService } from "../src/studio/frame-board.service";
import { FfImageError } from "../src/studio/ff-image-transport";
import type { FrameProvider } from "../src/studio/frame-provider";
import { PostgresMembershipStore } from "../src/membership/membership-store";

/** Called only by the guarded local PostgreSQL acceptance. The network and object storage are doubles. */
export async function verifyFrameBoard(pool: DatabasePool) {
  const owner = randomUUID(), projectId = randomUUID(), runId = randomUUID();
  const bible = fixtureAutoBible(), episode = fixtureAutoEpisode(1), updatedAt = new Date().toISOString();
  const workspaceId = await withFilmTransaction(pool, async db => {
    const workspace = (await db.query<{ id: string }>("INSERT INTO workspace(name) VALUES($1) RETURNING id", [randomUUID()])).rows[0]!.id;
    await db.query("INSERT INTO creator_account(id,workspace_id,username,password_hash,status) VALUES ($1,$2,'writer','fixture','ACTIVE')", [owner, workspace]);
    await db.query("INSERT INTO project(id,workspace_id,owner_account_id,title) VALUES ($1,$2,$3,'frame fixture')", [projectId, workspace, owner]);
    await db.query(`INSERT INTO auto_creation_run(id,workspace_id,project_id,actor_id,idempotency_key,input_hash,input_json,
      provider_key,model,state,call_cap,created_at,updated_at)
      VALUES($1,$2,$3,'fixture','fixture',repeat('a',64),'{}','deepseek','fixture','completed',10,$4,$4)`,
    [runId, workspace, projectId, updatedAt]);
    await db.query(`INSERT INTO auto_creation_stage(run_id,workspace_id,stage_key,ordinal,state,output_json,output_hash,updated_at)
      VALUES($1,$2,'bible',0,'completed',$3,repeat('b',64),now())`, [runId, workspace, JSON.stringify(bible)]);
    return workspace;
  });
  const run = { projectId, runId, packageStatus: "ready", episodeCount: 1, currentEpisodes: { "episode:1": "episode:1" },
    state: "completed", updatedAt, idea: "画面比例9:16。", stages: [
      { stageKey: "episode:1", kind: "episode", output: episode, state: "completed" },
      { stageKey: "bible", kind: "bible", output: bible, state: "completed" },
    ] };
  const scope = { projectId, runId, episodeNo: 1 };
  const make = async (color: string) => (await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=c=" + color + ":size=90x160", "-vframes", "1", "-threads", "1", "-c:v", "png", "-f", "image2pipe", "-"], { encoding: "buffer" })).stdout;
  const primary = await make("blue"), proof = await make("white"), picture = await make("orange");
  const objects = new Map<string, Uint8Array>();
  const casting = new CastingService(pool, workspaceId), membership = new PostgresMembershipStore(pool);
  let calls = 0, quotes = 0, modelVersion = "v1", ff = false;
  const releasedId = randomUUID(), lostId = randomUUID();
  let failure: "rejected" | "unknown" | "source" | "disabled" | null = null;
  const provider: FrameProvider = {
    async quote(_kind, references) { quotes++; return { price: ff ? "1.5" : references ? "0.30" : "0.20", model: "offline", version: modelVersion,
      provider: ff ? "ff-api" : "dashscope-media" }; },
    async image(_prompt, references, _key, _version, authorize) {
      if (failure === "source") {
        await withFilmTransaction(pool, db => db.query("UPDATE auto_creation_run SET updated_at=updated_at + interval '1 second' WHERE id=$1", [runId]));
      }
      await authorize(failure === "disabled" ? async () => {
        throw new PersistenceError("FRAME_PRICE_CHANGED", "disabled before dispatch");
      } : undefined);
      calls++;
      expect(references[0]?.bytes).toEqual(primary);
      expect(references[0]?.label).toBe("陈默");
      if (failure === "rejected") throw new FfImageError("timeout", releasedId);
      if (failure === "unknown") throw new FfImageError("bad_response", lostId);
      return { bytes: picture, mimeType: "image/png" };
    },
    async vision(_prompt, frame, _key, _version, authorize) {
      await authorize();
      expect(frame.bytes).toEqual(picture);
      return "首帧中镜头缓缓推进。";
    },
  };
  const service = new FrameBoardService({ pool, workspaceId, membership, casting, provider, auto: { async get() { return { status: 200, body: { run } }; } },
    objects: { async put({ key, bytes }) { objects.set(key, bytes); return "created"; }, async get(key) { return Readable.from([objects.get(key)!]); } },
  });
  const user = <T>(account: string, work: () => T) =>
    runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: account, actorId: "creator:" + account }, work);
  await expect(service.read(scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await user(owner, async () => {
    const board = await service.read(scope), shot = board.shots[0]!.id;
    expect(board.shots).toHaveLength(6);
    const one = { version: board.version, authorApproved: true, targetIds: [shot], mode: "single" };
    await expect(service.quote(scope, one)).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
    const plan = await membership.savePlan(workspaceId, { name: "frame test", code: "frame", description: "", active: true,
      unitPriceAmount: null, unitPriceCurrency: null, features: [
        { feature: "image", includedUnits: 8, enabled: true }, { feature: "writing", includedUnits: 1, enabled: true },
      ] });
    await membership.grant(workspaceId, { accountId: owner, planId: plan.id,
      reason: "fixture", grantedBy: null, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 300000) });
    // A changed price version with the same amount must not reserve any membership credit.
    ff = true;
    const initialBatch = { ...one, mode: "missing", targetIds: board.shots.map(s => s.id) };
    const initialQuote = await service.quote(scope, initialBatch);
    expect(initialQuote).toMatchObject({ amount: "9.00000000", unitPrice: "1.5", count: 6 });
    expect(quotes).toBe(1);
    modelVersion = "v2";
    await expect(service.generate(scope, { ...initialBatch, quoteHash: initialQuote.hash, confirmed: true }, randomUUID()))
      .rejects.toMatchObject({ code: "FRAME_PRICE_CHANGED" });
    expect(quotes).toBe(2);
    expect(calls).toBe(0);
    expect((await membership.balances(workspaceId, owner)).image).toBe(8);
    ff = false;
    modelVersion = "v1";
    const original = await service.quote(scope, one);
    const main = await casting.upload("photo", "image/png", primary), permit = await casting.upload("proof", "image/png", proof);
    const { grantId } = await casting.submit(projectId, { name: "Private actor", explicitConsent: true,
      portraitProofId: permit.id, photoProofId: permit.id, uses: ["image"], expiresOn: "2099-01-01", photoIds: [main.id] });
    await casting.review(grantId, { decision: "approved", reason: "fixture" }, randomUUID());
    await casting.bind(projectId, { characterId: "C1", grantId, expectedGrantId: null, writingRunId: runId });
    const stale = { ...one, quoteHash: original.hash, confirmed: true };
    await expect(service.generate(scope, stale, randomUUID())).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    const quote = await service.quote(scope, one);
    expect(quote.items).toEqual([{ targetId: shot, price: "0.30", referenceCount: 1, actorBindings: [{ characterId: "C1", grantId }] }]);
    expect(quote.amount).toBe("0.30000000");
    const input = { ...one, quoteHash: quote.hash, confirmed: true };
    modelVersion = "v2";
    await expect(service.generate(scope, input, randomUUID())).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    modelVersion = "v1";
    expect(calls).toBe(0);
    const key = randomUUID();
    const generated = await service.generate(scope, input, key);
    expect(generated.issues).toEqual([]);
    expect([...objects.keys()][0]).toMatch(/\.bin$/);
    expect(generated.shots[0]!.adoptedId).toBeNull();
    const imageId = generated.shots[0]!.images[0]!.id;
    await service.generate(scope, input, key);
    expect(calls).toBe(1);
    await expect(service.generate(scope, { ...input, prompt: "changed" }, key)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const selected = await service.adopt(scope, { version: generated.version, targetId: shot, imageId });
    await expect(service.quote(scope, { ...one, version: selected.version, mode: "missing" })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await service.content(scope, imageId, false)).bytes).toEqual(picture);
    await expect(service.content(scope, imageId, true)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await expect(user(randomUUID(), () => service.content(scope, imageId, false))).rejects.toThrow();
    const vision = { ...one, version: selected.version, mode: "vision" };
    ff = true;
    await expect(service.quote(scope, vision)).rejects.toThrow(/百炼北京/);
    ff = false;
    const revised = await service.generate(scope, { ...vision, quoteHash: (await service.quote(scope, vision)).hash, confirmed: true }, randomUUID());
    expect(revised.shots[0]!.videoPrompt).toContain("首帧");
    await expect(service.upload(scope, revised.version, "C1", picture, "image/png", true)).rejects.toThrow(/演员库/);
    await expect(service.upload(scope, revised.version, shot, primary, "image/png", true)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await expect(service.upload(scope, revised.version, "L2", proof, "image/png", true)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    const second = await service.upload(scope, revised.version, shot, picture, "image/png", true);
    expect(second.shots[0]!.adoptedId).toBe(imageId);
    const replaced = await service.adopt(scope, { version: second.version, targetId: shot, imageId: second.shots[0]!.images[1]!.id });
    expect(replaced.shots[0]!.videoPrompt).toBe("");
    const batch = { ...one, version: replaced.version, mode: "missing", targetIds: board.shots.slice(1, 3).map(x => x.id) };
    const more = await service.generate(scope, { ...batch, confirmed: true, quoteHash: (await service.quote(scope, batch)).hash }, randomUUID());
    expect(more.shots.map(s => s.images.length)).toEqual([2,1,1,0,0,0]);
    expect((await membership.balances(workspaceId, owner)).image).toBe(5);
    failure = "disabled";
    const held = { ...one, version: more.version };
    const revoked = await service.generate(scope, { ...held, confirmed: true, quoteHash: (await service.quote(scope, held)).hash }, randomUUID());
    expect(revoked.pending).toEqual([]);
    expect(revoked.issues).toEqual([{ targetId: shot, message: "disabled before dispatch" }]);
    expect((await membership.balances(workspaceId, owner)).image).toBe(5);
    expect(calls).toBe(3);
    failure = "rejected";
    const retry = { ...one, version: revoked.version };
    const failed = await service.generate(scope, { ...retry, confirmed: true, quoteHash: (await service.quote(scope, retry)).hash }, randomUUID());
    expect(failed.pending).toEqual([]);
    expect(failed.issues).toEqual([{ targetId: shot, message: expect.stringContaining("未扣费") }]);
    expect((await pool.query("SELECT status FROM frame_call WHERE provider_request_id=$1", [releasedId])).rows)
      .toEqual([{ status: "rejected" }]);
    expect((await membership.balances(workspaceId, owner)).image).toBe(5);
    failure = "source";
    const obsolete = { ...batch, version: failed.version, targetIds: board.shots.slice(3, 5).map(x => x.id) };
    const obsoleteInput = { ...obsolete, confirmed: true, quoteHash: (await service.quote(scope, obsolete)).hash };
    await expect(service.generate(scope, obsoleteInput, randomUUID())).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await membership.balances(workspaceId, owner)).image).toBe(5);
    expect(calls).toBe(4);
    await withFilmTransaction(pool, db => db.query("UPDATE auto_creation_run SET updated_at=$2 WHERE id=$1", [runId, updatedAt]));
    failure = "unknown";
    const lost = { ...one, version: (await service.read(scope)).version };
    const frozen = await service.generate(scope, { ...lost, confirmed: true, quoteHash: (await service.quote(scope, lost)).hash }, randomUUID());
    expect(frozen.pending).toEqual([shot]);
    expect((await pool.query("SELECT status FROM frame_call WHERE provider_request_id=$1", [lostId])).rows)
      .toEqual([{ status: "unknown" }]);
    expect((await membership.balances(workspaceId, owner)).image).toBe(4);
    await expect(service.quote(scope, { ...one, version: frozen.version })).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
    await casting.revoke(projectId, { grantId });
    await casting.bind(projectId, { characterId: "C1", writingRunId: runId, grantId: null, expectedGrantId: grantId });
    await expect(service.upload(scope, frozen.version, "L2", picture, "image/png", true)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await expect(service.content(scope, imageId, false)).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await expect(service.assertProjectUsage(projectId, owner, "commercial")).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    await expect(service.assertProjectUsage(projectId, null, "video")).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
  });
}
