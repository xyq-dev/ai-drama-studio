import { describe, expect, it } from "vitest";
import type { SpeechBinding, SpeechPlanView, SpeechTakesPage, SpeechVoice } from "@ai-drama/contracts";
import {
  assembleShot,
  assetContentUrl,
  clearEpisodeVoices,
  ensureRegenKey,
  ideaWithFrame,
  loadBoard,
  matchLineAudio,
  nextPlayable,
  readEpisodeVoices,
  saveEpisodeVoices,
  scriptExport,
  writeRegen,
  type BoardLine,
} from "./creator-board";

const EPISODE = "11111111-1111-4111-8111-111111111111";
const OTHER = "11111111-1111-4111-8111-111111111112";
const SHOT = "22222222-2222-4222-8222-222222222221";
const REVISION = "22222222-2222-4222-8222-222222222229";
const LINE_A = "66666666-6666-4666-8666-666666666661";
const LINE_B = "66666666-6666-4666-8666-666666666662";
const INPUT_A = "55555555-5555-4555-8555-555555555551";
const INPUT_B = "55555555-5555-4555-8555-555555555552";
const ASSET_A = "77777777-7777-4777-8777-777777777771";
const ASSET_B = "77777777-7777-4777-8777-777777777772";
const VOICE = "44444444-4444-4444-8444-444444444441";
const CHARACTER = "33333333-3333-4333-8333-333333333331";

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

function line(key: string, shotRevisionId: string, episodeId: string, status: BoardLine["status"]): BoardLine {
  return {
    key, lineId: key, lineInputRevisionId: key, shotRevisionId, episodeId, speakerId: "narrator", speakerName: "旁白",
    delivery: "", text: key, assetId: status === "ready" ? ASSET_A : null, durationMs: 1000, status,
  };
}

describe("creator board voice matching", () => {
  it("matches a take by line and input revision when the lists are reversed", () => {
    const audio = matchLineAudio(
      { lineId: LINE_A, lineInputRevisionId: INPUT_A },
      [
        { assetId: ASSET_B, lineId: LINE_B, lineInputRevisionId: INPUT_B, durationMs: 2500, selectable: true },
        { assetId: ASSET_A, lineId: LINE_A, lineInputRevisionId: INPUT_A, durationMs: 2900, selectable: true },
      ],
      [
        { lineId: LINE_B, takeAssetId: ASSET_B, lineInputRevisionId: INPUT_B },
        { lineId: LINE_A, takeAssetId: ASSET_A, lineInputRevisionId: INPUT_A },
      ],
    );
    expect(audio).toEqual({ assetId: ASSET_A, durationMs: 2900, status: "ready" });
    expect(matchLineAudio(
      { lineId: LINE_A, lineInputRevisionId: INPUT_A },
      [],
      [{ lineId: LINE_A, takeAssetId: ASSET_A, lineInputRevisionId: INPUT_A, usable: true, durationMs: 2900 }],
    )).toEqual({ assetId: ASSET_A, durationMs: 2900, status: "ready" });
  });

  it("shows generating and failed speech from the generation job, not the take asset status", () => {
    const line = { lineId: LINE_A, lineInputRevisionId: INPUT_A };
    const asset = { assetId: ASSET_A, lineId: LINE_A, lineInputRevisionId: INPUT_A, durationMs: 0, selectable: false, status: "FAILED" };
    expect(matchLineAudio(line, [asset], []).status).toBe("missing");
    expect(matchLineAudio(line, [], [], [{ lineId: LINE_A, state: "RUNNING" }]).status).toBe("generating");
    expect(matchLineAudio(line, [], [], [{ lineId: LINE_A, state: "FAILED" }]).status).toBe("failed");
    expect(matchLineAudio(line, [{ ...asset, selectable: true, durationMs: 2900 }], [], [{ lineId: LINE_A, state: "FAILED" }]).status).toBe("missing");
  });

  it("marks audio stale when the selected take belongs to an older line revision", () => {
    expect(matchLineAudio(
      { lineId: LINE_A, lineInputRevisionId: INPUT_A },
      [{ assetId: ASSET_A, lineId: LINE_A, lineInputRevisionId: INPUT_B, durationMs: 2900, selectable: true }],
      [{ lineId: LINE_A, takeAssetId: ASSET_A, lineInputRevisionId: INPUT_B }],
    ).status).toBe("stale");
  });

  it("keeps same-title scenes distinct, numbers the export across scenes and restarts each episode", async () => {
    const board = await loadBoard({
      project: async () => ({ title: "回信" }),
      episodes: async () => ({ items: [{ id: EPISODE, episodeNo: 1 }, { id: OTHER, episodeNo: 2 }] }),
      scenes: async (id) => ({ items: id === EPISODE ? [{ entityId: "a" }, { entityId: "b" }] : [{ entityId: "c" }] }),
      shots: async (_episode, id) => ({ items: [{ entityId: id, currentRevisionId: "revision-" + id }] }),
      bindings: async () => [], capabilities: async () => null, plan: async () => null, takes: async () => null,
    });
    expect(board.shots.map(shot => [shot.sceneId, shot.sceneNo, shot.ordinal])).toEqual([["a", 1, 1], ["b", 2, 2], ["c", 1, 1]]);
    expect(scriptExport(board.title, board.shots)).toContain("第1集 镜头2");
  });

  it("routes the chosen frame by its own storage and reads speech from authenticated real media", () => {
    for (const storageProvider of ["mock-object-store", "s3"] as const) {
      const shot = assembleShot({ id: EPISODE, episodeNo: 1 }, { entityId: SHOT, storyboard: {
        ordinal: 1, shotType: "近景", camera: "固定", action: "", dialogue: null, durationHint: null,
        plannedDurationMs: null, promptText: "", sourceScene: "", location: null, characters: [],
        candidates: [
          { id: ASSET_A, kind: "IMAGE", status: "ACTIVE", storageProvider: "mock-object-store" },
          { id: ASSET_B, kind: "IMAGE", status: "ACTIVE", storageProvider },
        ], selectedAssetId: ASSET_B,
      } }, [], null, null);
      expect(shot.imageStorage).toBe(storageProvider);
      expect(assetContentUrl(shot.imageAssetId!, shot.imageStorage)).toBe(storageProvider === "s3"
        ? `/api/v1/real-media/assets/${ASSET_B}/content` : `/api/v1/assets/${ASSET_B}/content`);
    }
    expect(assetContentUrl(ASSET_A)).toBe(`/api/v1/real-media/assets/${ASSET_A}/content`);
  });

  it("keeps the shot when the voice plan cannot be read", async () => {
    const board = await loadBoard({
      project: async () => ({ title: "末班车暗号" }),
      episodes: async () => ({ items: [{ id: EPISODE, episodeNo: 1 }] }),
      scenes: async () => ({ items: [{ entityId: "scene-1" }] }),
      shots: async () => ({ items: [{ entityId: SHOT, currentRevisionId: REVISION, storyboard: {
        ordinal: 2, shotType: "近景", camera: "固定", action: "她打开红色信封", dialogue: "师傅，这封信是谁放的？",
        durationHint: null, plannedDurationMs: 10000, promptText: "雨夜车厢，红色信封", sourceScene: "雨夜上车",
        location: "末班车", characters: [], candidates: [], selectedAssetId: null,
      } }] }),
      capabilities: async () => null,
      bindings: async () => [],
      plan: async () => { throw new Error("voice unread"); },
      takes: async () => null,
    });
    expect(board.shots).toHaveLength(1);
    expect(board.shots[0]?.lines[0]?.text).toBe("师傅，这封信是谁放的？");
    expect(board.shots[0]?.lines[0]?.status).toBe("unassigned");
    expect(board.voiceNote).toContain("对白和剧本仍在");
    expect(board.shots[0]?.imageStatus).toBe("missing");
    expect(board.shots[0]?.scenePrompt).toBe("雨夜车厢，红色信封");
    expect(board.shots[0]?.videoPrompt).toBe("");
  });

  it("matches a preview to the exact binding and catalog revision, retaining the shot characters for editing", () => {
    const catalog: SpeechVoice = {
      catalogVoiceId: "warm", name: "温暖女声", voiceId: "A", providerKey: "test", providerConfigurationId: REVISION,
      providerConfigurationVersion: "1", model: "test-speech", modelVersion: "1", locale: "zh-CN", rightsRef: "test",
      capabilities: { emotions: ["neutral"], speedMin: 1, speedMax: 1 },
    };
    const binding = { id: CHARACTER, speakerId: CHARACTER, rowVersion: 1, currentRevision: { ...catalog, id: VOICE } } as SpeechBinding;
    const plan = { currentRevision: { lines: [{
      lineId: LINE_A, lineInputRevisionId: INPUT_A, speakerBindingRevisionId: VOICE, emotion: "压低声音", displayText: "师傅，这封信是谁放的？",
    }] } } as SpeechPlanView;
    const takes = {
      items: [{ assetId: ASSET_B, lineId: LINE_B, lineInputRevisionId: INPUT_B, durationMs: 1, selectable: true }, { assetId: ASSET_A, lineId: LINE_A, lineInputRevisionId: INPUT_A, durationMs: 2900, selectable: true }],
      selected: [{ lineId: LINE_A, takeAssetId: ASSET_A, lineInputRevisionId: INPUT_A }],
    } as SpeechTakesPage;
    const assemble = (voice: SpeechVoice, revision = REVISION) => assembleShot({ id: EPISODE, episodeNo: 1 }, {
      entityId: SHOT, currentRevisionId: revision, storyboard: {
        ordinal: 2, shotType: "近景", camera: "固定", action: "她打开红色信封", dialogue: "旧文本",
        durationHint: null, plannedDurationMs: 10000, promptText: "雨夜车厢", sourceScene: "雨夜上车",
        location: "末班车", characters: [{ id: CHARACTER, name: "林夏" }], candidates: [], selectedAssetId: null,
      },
    }, [binding], plan, takes, [voice]);
    const shot = assemble(catalog);
    const next = assemble(catalog, OTHER);
    const lineKey = shot.lines[0]!.key;
    expect(next.lines[0]!.key).not.toBe(lineKey);
    expect(nextPlayable([...shot.lines, ...next.lines], { lineKey, paused: false, scope: "episode" })).toBe(next.lines[0]!.key);
    expect(shot.shotRevisionId).toBe(REVISION);
    expect(shot.shotId).toBe(SHOT);
    expect(shot.characterOptions).toEqual([{ id: CHARACTER, name: "林夏" }]);
    expect(shot.lines[0]).toMatchObject({ lineId: LINE_A, speakerName: "林夏", assetId: ASSET_A, status: "ready", catalogVoiceId: "warm" });
    for (const change of [{ providerConfigurationVersion: "2" }, { voiceId: "B" }, { modelVersion: "2" }, { catalogVoiceId: "cold" }]) {
      const unmatched = assemble({ ...catalog, ...change }).lines[0]!;
      expect(unmatched.catalogVoiceId).toBeUndefined();
      expect(unmatched.assetId).toBe(ASSET_A);
    }
  });

  it("walks the next playable line in the episode and stops inside one shot", () => {
    const lines = [
      line(LINE_A, SHOT, EPISODE, "ready"),
      line(LINE_B, SHOT, EPISODE, "stale"),
      line("next", "shot-2", EPISODE, "ready"),
      line("other", "shot-3", OTHER, "ready"),
    ];
    expect(nextPlayable(lines, { lineKey: LINE_A, paused: false, scope: "episode" })).toBe("next");
    expect(nextPlayable(lines, { lineKey: "next", paused: false, scope: "episode" })).toBeNull();
    expect(nextPlayable(lines, { lineKey: LINE_A, paused: false, scope: "shot" })).toBeNull();
    expect(nextPlayable(lines, { lineKey: LINE_A, paused: false, scope: "line" })).toBeNull();
  });

  it("stores a voice choice on one episode only and reuses one regeneration key", () => {
    const storage = memory();
    saveEpisodeVoices(storage, "project", EPISODE, [{ speakerId: CHARACTER, catalogVoiceId: "warm", speed: 1 }]);
    saveEpisodeVoices(storage, "project", OTHER, [{ speakerId: CHARACTER, catalogVoiceId: "low", speed: 0.9 }]);
    expect(readEpisodeVoices(storage, "project")[EPISODE]?.[0]?.catalogVoiceId).toBe("warm");
    expect(readEpisodeVoices(storage, "project")[OTHER]?.[0]?.catalogVoiceId).toBe("low");
    clearEpisodeVoices(storage, "project", EPISODE);
    expect(readEpisodeVoices(storage, "project")[EPISODE]).toBeUndefined();
    expect(readEpisodeVoices(storage, "project")[OTHER]?.[0]?.catalogVoiceId).toBe("low");

    const first = ensureRegenKey(storage, INPUT_A);
    writeRegen(storage, INPUT_A, { ...first, quoteId: "quote-1", jobId: null, maximumAmount: "1.00" });
    const second = ensureRegenKey(storage, INPUT_A);
    expect(second.key).toBe(first.key);
    expect(second.quoteId).toBe("quote-1");
    expect(ensureRegenKey(storage, INPUT_B).key).not.toBe(first.key);
  });

  it("adds a frame note only when a person picks one", () => {
    const empty = ideaWithFrame("", "");
    const framed = ideaWithFrame("雨夜来信", "9:16");
    expect(empty.ok && empty.idea).toBe("");
    expect(framed.ok && framed.idea).toBe("雨夜来信 画面比例9:16。");
    expect(ideaWithFrame("词".repeat(300), "9:16").ok).toBe(false);
  });
});
