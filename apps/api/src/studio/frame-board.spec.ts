import { describe, expect, it } from "vitest";
import type { AutoCreationRunView } from "@ai-drama/contracts";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import { addAsset, addSchema, editBoard, editSchema, initialBoard, parse, planSchema, submitSchema } from "./frame-board";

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
