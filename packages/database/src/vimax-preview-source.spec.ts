import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { SCRIPT_WORKBENCH_SCHEMA, type ScriptWorkbenchScript } from "@ai-drama/contracts";
import { freezeVimaxPlanning, workbenchScriptText } from "@ai-drama/domain";
import { VimaxPreviewSourceStore } from "./vimax-preview-source";
import type { DatabasePool } from "./job-service";

const W = "11111111-1111-4111-8111-111111111111";
const P = "22222222-2222-4222-8222-222222222222";
const E = "33333333-3333-4333-8333-333333333333";
const S = "44444444-4444-4444-8444-444444444444";
const C = "55555555-5555-4555-8555-555555555555";
const R = "66666666-6666-4666-8666-666666666666";
const TEXT = "【场景】车站\r\n【动作】林夏望着远处。\r\n林夏：等我。\r\n";
type Row = Record<string, unknown>;

function setup(options: {
  project?: Row | null; episode?: Row | null; script?: Row | null; characters?: Row[]; error?: boolean;
} = {}) {
  const project = options.project === undefined ? { writing_mode: "short" } : options.project;
  const episode = options.episode === undefined ? { episode_no: 1, current_script_revision_id: S, approved_script_revision_id: S } : options.episode;
  const script = options.script === undefined
    ? { revision_no: 3, content_json: { text: TEXT }, content_hash: "not-the-raw-text-hash", review_status: "APPROVED", freshness_status: "CURRENT" }
    : options.script;
  const characters = options.characters ?? [{ id: C, current_revision_id: R, revision_id: R, name: "林夏", freshness_status: "CURRENT" }];
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const release = vi.fn();
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, ...(values ? { values } : {}) });
    // Any newly introduced write or row lock fails these tests, including on refusal/error paths.
    if (!/^(SELECT|BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY|ROLLBACK)/.test(sql.trim())
      || /\bFOR\s+(UPDATE|SHARE)\b/i.test(sql)) throw new Error("write/lock attempted in preview");
    if (sql.includes("FROM project")) return { rows: project ? [project] : [] };
    if (sql.includes("FROM episode")) return { rows: episode ? [episode] : [] };
    if (sql.includes("FROM script_revision")) {
      if (options.error) throw new Error("database unavailable");
      return { rows: script ? [script] : [] };
    }
    if (sql.includes("FROM character c")) return { rows: characters };
    return { rows: [] };
  });
  const connect = vi.fn(async () => ({ query, release }));
  const store = new VimaxPreviewSourceStore({ connect } as unknown as DatabasePool);
  return { store, calls, release, query };
}

describe("ViMax platform source is a scoped read-only database snapshot", () => {
  it("returns exact text, its raw UTF-8 hash and stable character identities without a write", async () => {
    const { store, calls, release } = setup();
    const result = await store.read(W, P, E);
    expect(result).toEqual({ kind: "ok", source: {
      schema: "ads.vimax-platform-source.v1", projectId: P, episodeId: E, episodeNo: 1,
      scriptRevisionId: S, scriptRevisionNo: 3, scriptText: TEXT,
      scriptContentHash: createHash("sha256").update(TEXT, "utf8").digest("hex"),
      characters: [{ key: "C1", characterId: C, revisionId: R, name: "林夏" }],
    } });
    expect(calls[0]!.sql).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(calls.at(-1)!.sql).toBe("ROLLBACK");
    expect(calls.find(({ sql }) => sql.includes("FROM project"))!.values).toEqual([P, W, null]);
    expect(calls.find(({ sql }) => sql.includes("FROM episode"))!.values).toEqual([E, P, W]);
    expect(calls.find(({ sql }) => sql.includes("FROM script_revision"))!.values).toEqual([S, E, P, W]);
    expect(calls.find(({ sql }) => sql.includes("FROM character c"))!.values).toEqual([P, W, 31]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("freezes a normally saved workbench episode using the same scene text and identities as its transaction recheck", async () => {
    const character = { id: "R1", name: "林夏", appearance: "雨衣", voice: "轻声", aliases: "", knownInformation: "" };
    const script: ScriptWorkbenchScript = {
      title: "末班车", previousRevisionId: null, previousHandoff: "", openingHook: "车门要关了", change: "司机收到照片",
      endingHandoff: "车开走了", characterKnowledge: "无", unresolvedThreads: "无",
      scenes: [{ id: "scene1", heading: "公交车站", interiorExterior: "EXT", timeOfDay: "NIGHT", characterIds: ["R1"],
        beats: [{ id: "b1", kind: "action", text: "林夏追上来。", seconds: 2 }, { id: "b2", kind: "dialogue", text: "师傅，照片！", characterId: "R1", seconds: 2 }] }],
    };
    const plan = { brief: { genre: "剧情", audience: "大众", productionConstraints: "公交车站", logline: "还照片", targetEpisodeSeconds: 60, dialogueQuota: 4 },
      bible: { ending: "物归原主", characters: [character], openThreads: "" },
      outline: { episodes: [{ episodeNo: 1, title: script.title, openingHook: script.openingHook, change: script.change, endingHandoff: script.endingHandoff }] } };
    const { store, query } = setup({ script: {
      revision_no: 2, content_json: { text: workbenchScriptText(script, [character]), workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, script } },
      source_story_content: { workbench: { schema: SCRIPT_WORKBENCH_SCHEMA, plan } }, review_status: "APPROVED", freshness_status: "CURRENT",
    } });
    const read = await store.read(W, P, E);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") throw new Error("expected the locked workbench source");
    const { source } = read;
    const spoken = "林夏：师傅，照片！";
    const expected = ["【场景】公交车站", "【动作】外景·夜", "【动作】出场：林夏", "【动作】林夏追上来。（2秒）", spoken].join("\n");
    expect(source.scriptText).toBe(expected);
    expect(source.scriptContentHash).toBe(createHash("sha256").update(expected).digest("hex"));
    expect(await store.readInTransaction({ query } as Parameters<typeof store.readInTransaction>[0], W, P, E)).toEqual(read);
    const target = { sceneId: C, sceneRevisionId: R, sourceScriptRevisionId: S, ordinal: 1, rowVersion: 1, heading: "公交车站", timeOfDay: "夜", summary: "归还照片", locationRevisionId: null };
    expect(freezeVimaxPlanning(source, target, {
      schema: "ads.vimax-planning.start.v1", confirmedTextSend: true, source: { scriptRevisionId: S, scriptContentHash: source.scriptContentHash, characters: source.characters },
      target: { sceneId: C, sceneRevisionId: R, rowVersion: 1 }, requirements: { aspectRatio: "9:16", targetSceneSeconds: 10, style: "纪实" },
      sceneSpans: [{ key: "S1", start: 0, end: expected.length, heading: target.heading, timeOfDay: "夜", description: target.summary }], selectedSceneKeys: ["S1"],
      sourceDialogue: [{ id: "D1", start: expected.indexOf(spoken), end: expected.length, speaker: "林夏", line: "师傅，照片！", characterKey: "C1" }],
    }, "deepseek", "example-model").ok).toBe(true);
  });

  it.each([{ project: null }, { episode: null }])("never exposes another scope's data (%o)", async (options) => {
    const { store, calls, release } = setup(options);
    expect(await store.read(W, P, E)).toEqual({ kind: "not_found" });
    expect(calls.at(-1)!.sql).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("refuses series before reading scripts or roles", async () => {
    const { store, calls } = setup({ project: { writing_mode: "series" } });
    expect(await store.read(W, P, E)).toEqual({ kind: "series_not_enabled" });
    expect(calls).toHaveLength(3);
  });

  it.each([
    { episode: { episode_no: 1, current_script_revision_id: null, approved_script_revision_id: null } },
    { episode: { episode_no: 1, current_script_revision_id: S, approved_script_revision_id: R } },
    { script: null },
    { script: { content_json: { text: TEXT }, review_status: "IN_REVIEW", freshness_status: "CURRENT" } },
    { script: { content_json: { text: TEXT }, review_status: "APPROVED", freshness_status: "STALE" } },
  ])("refuses missing, unapproved and stale current scripts (%o)", async (options) => {
    const { store } = setup(options);
    expect(await store.read(W, P, E)).toEqual({ kind: "script_review_required" });
  });

  it.each([{ scene: "unsupported" }, { text: "" }, { text: "a".repeat(20_001) }, { text: "bad\u0000text" }])(
    "never rewrites or truncates unsupported source content (%o)", async (content_json) => {
      const { store } = setup({ script: { revision_no: 1, content_json, review_status: "APPROVED", freshness_status: "CURRENT" } });
      expect(await store.read(W, P, E)).toEqual({ kind: "script_unsupported" });
    },
  );

  it("refuses 31 characters instead of silently choosing 30", async () => {
    const { store } = setup({ characters: Array.from({ length: 31 }, () => ({ id: C })) });
    expect(await store.read(W, P, E)).toEqual({ kind: "too_many_characters" });
  });

  it.each([
    { id: C, current_revision_id: R, revision_id: R, freshness_status: "STALE", name: "林夏" },
    { id: C, current_revision_id: null, revision_id: null, freshness_status: null, name: "林夏" },
    { id: C, current_revision_id: R, revision_id: R, freshness_status: "CURRENT", name: "名".repeat(21) },
  ])("refuses unready characters instead of removing them (%o)", async (character) => {
    const { store } = setup({ characters: [character] });
    expect(await store.read(W, P, E)).toEqual({ kind: "characters_unsupported" });
  });

  it("propagates database failure while rolling back and releasing its connection", async () => {
    const { store, calls, release } = setup({ error: true });
    await expect(store.read(W, P, E)).rejects.toThrow("database unavailable");
    expect(calls.at(-1)!.sql).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledTimes(1);
  });
});
