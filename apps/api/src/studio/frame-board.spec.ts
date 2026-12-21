import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { AutoCreationRunView } from "@ai-drama/contracts";
import { runWithStoreCreatorAccess, type DatabasePool } from "@ai-drama/database";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import type { MembershipStore } from "../membership/membership-store";
import { addAsset, addSchema, editBoard, editSchema, initialBoard, parse, planSchema, submitSchema } from "./frame-board";
import { FrameBoardService } from "./frame-board.service";

function writing(): AutoCreationRunView {
  return {
    runId: "run", projectId: "project", state: "completed", packageStatus: "ready", episodeCount: 1,
    idea: "画面比例9:16。 风格：水彩。", currentEpisodes: { "episode:1": "episode:1" },
    stages: [
      { stageKey: "bible", kind: "bible", state: "completed", output: fixtureAutoBible() },
      { stageKey: "episode:1", kind: "episode", state: "completed", output: fixtureAutoEpisode(1) },
    ],
  } as unknown as AutoCreationRunView;
}

describe("storyboard image canvas at dispatch", () => {
  // Keep the board snapshot in memory while exercising quote, reservation and the pre-send hash check.
  async function generate(provider: "ff-api" | "dashscope-media", targetIds: string[], prompt?: string) {
    const run = { ...writing(), projectId: randomUUID(), runId: randomUUID() };
    const scope = { projectId: run.projectId, runId: run.runId, episodeNo: 1 };
    let snapshot: string | undefined;
    const db = {
      release() {},
      async query(sql: string, args: string[]) {
        if (sql.startsWith("SELECT to_regclass")) return { rows: [{ boards: 1, calls: 1, images: 1, history: 1, version: "ads.frame-board.v1" }] };
        if (sql.startsWith("SELECT request_hash")) return { rows: [] };
        if (sql.startsWith("INSERT INTO frame_board(")) snapshot ??= args[6];
        if (sql.startsWith("UPDATE frame_board SET")) snapshot = args[1];
        if (sql.startsWith("SELECT snapshot")) return { rows: snapshot ? [{ snapshot: JSON.parse(snapshot) }] : [] };
        return { rows: [{ revision: 1 }] };
      },
    };
    const prompts: string[] = [], bytes = Buffer.from("mock image");
    const service = new FrameBoardService({
      pool: { connect: async () => db } as unknown as DatabasePool, workspaceId: randomUUID(),
      auto: { get: async () => ({ status: 200, body: { run } }) },
      casting: { resolve: async () => [], checkGrants: async () => {} }, membership: {} as MembershipStore,
      objects: { put: async () => "created", get: async () => Readable.from([bytes]) },
      provider: {
        quote: async () => ({ provider, model: "mock", price: "1.50", version: "1" }),
        async image(text, _refs, _id, _version, authorize) {
          await authorize();
          prompts.push(text);
          return { bytes, mimeType: "image/png" };
        },
        async vision() { throw new Error("unexpected vision call"); },
      },
    });
    return runWithStoreCreatorAccess({ kind: "scoped", ownerAccountId: randomUUID(), actorId: "server-owner" }, async () => {
      const { version } = await service.read(scope);
      const plan = { version, targetIds, mode: targetIds.length > 1 ? "missing" : "single", authorApproved: true, prompt };
      const quote = await service.quote(scope, plan);
      const board = await service.generate(scope, { ...plan, quoteHash: quote.hash, confirmed: true }, randomUUID());
      expect(board.issues).toEqual([]);
      expect(prompts).toHaveLength(targetIds.length);
      return prompts;
    });
  }

  it("uses the FF source canvas for a single override and all three missing shots", async () => {
    const single = await generate("ff-api", ["s1-1"], "红伞特写");
    const batch = await generate("ff-api", initialBoard(writing(), 1).shots.slice(0, 3).map(shot => shot.id));
    expect(single[0]).toContain("红伞特写");
    for (const text of batch) expect(text).toContain("水彩");
    for (const text of [...single, ...batch]) {
      expect(text).toMatch(/^2:3.*1024x1536.*主体居中.*左右/);
      expect(text).not.toContain("9:16");
    }
  });

  it("keeps the DashScope portrait instruction and leaves FF asset prompts alone", async () => {
    const [shot] = await generate("dashscope-media", ["s1-1"]);
    expect(shot).toMatch(/^9:16 竖屏。/);
    const [asset] = await generate("ff-api", ["P1"]);
    expect(asset).toMatch(/^道具静物参考图。/);
  });
});

describe("frame board derived from an explicit automatic writing version", () => {
  it("links only on-screen characters and the scene's location, props and dialogue", () => {
    const run = writing(), board = initialBoard(run, 1);
    expect(board.shots).toHaveLength(6);
    expect(board.shots[0]).toMatchObject({ id: "s1-1", assetIds: ["C1", "C3", "L2", "P1"], seconds: 10, adoptedId: null, images: [] });
    expect(board.shots[0]!.dialogue[0]).toContain("签哪儿");
    expect(board.shots[0]!.imagePrompt).toContain("水彩");
    expect(board.assets.some(a => a.id === "C4")).toBe(false);
    expect(board.assets.find(a => a.id === "P1")?.shotIds).toEqual(["s1-1", "s1-2"]);
    expect(board.version).toBe(initialBoard(run, 1).version);
    expect(board.version).not.toBe(initialBoard({ ...run, runId: "other" }, 1).version);
  });

  it("selects the latest revision and rejects missing, stale or incomplete sources", () => {
    const run = writing(), key = "revise:1:episode:1";
    run.stages.push({ ...run.stages[1]!, stageKey: key, kind: "revise", output: fixtureAutoEpisode(1, { tag: "重写" }) });
    run.stages[1]!.supersededBy = key;
    expect(() => initialBoard(run, 1)).toThrow(/编剧稿/);
    run.currentEpisodes["episode:1"] = key;
    const board = initialBoard(run, 1);
    expect(board.shots[0]!.action).toContain("重写");
    expect(board.version).not.toBe(initialBoard(writing(), 1).version);
    expect(() => initialBoard(run, 2)).toThrow(/编剧稿/);
    expect(() => initialBoard({ ...run, packageStatus: "incomplete" }, 1)).toThrow(/编剧稿/);
    run.stages[2]!.upstreamChanged = true;
    expect(() => initialBoard(run, 1)).toThrow(/编剧稿/);
  });

  it("updates links in both directions without modifying the script or inventing an image", () => {
    const run = writing(), board = initialBoard(run, 1), version = board.version;
    addAsset(board, parse(addSchema, { version, name: "红伞", kind: "prop", description: "木柄", shotIds: ["s1-1"] }));
    const prop = board.assets.at(-1)!;
    expect(board.shots[0]!.assetIds).toContain(prop.id);
    const change = (input: object) => editBoard(board, parse(editSchema, { version, targetId: "s1-1", ...input }));
    change({ assetIds: ["C1"], description: "望向天空", angle: "俯拍", framing: "全景" });
    expect(prop.shotIds).toEqual([]);
    expect(board.shots[0]).toMatchObject({ angle: "俯拍", framing: "全景", description: "望向天空" });
    expect(initialBoard(run, 1).shots[0]!.description).toBe("手写单特写");
    expect(() => change({ assetIds: ["C4"] })).toThrow(/素材/);
    expect(() => change({ videoPrompt: "向上" })).toThrow(/首帧/);
    expect(() => change({ targetId: prop.id, locked: true })).toThrow(/参考图/);
    expect(() => change({ seconds: 200 })).toThrow();
  });

  it("accepts only internal IDs and requires rights and price confirmation", () => {
    const plan = { mode: "missing", targetIds: ["s1-1"], version: "a".repeat(64), authorApproved: true };
    expect(parse(planSchema, plan)).toEqual(plan);
    expect(() => parse(planSchema, { ...plan, authorApproved: false })).toThrow();
    expect(() => parse(planSchema, { ...plan, references: ["https://example.test/image"] })).toThrow();
    expect(() => parse(planSchema, { ...plan, targetIds: ["../actor"] })).toThrow();
    expect(() => parse(submitSchema, { ...plan, quoteHash: plan.version })).toThrow();
    expect(() => parse(submitSchema, { ...plan, confirmed: true })).toThrow();
    expect(() => parse(submitSchema, { ...plan, confirmed: true, quoteHash: plan.version, amount: "0.00" })).toThrow();
  });
});
