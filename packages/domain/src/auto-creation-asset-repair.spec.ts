import { AUTO_CREATION_EPISODE_SCHEMA, autoEpisodeSchema, autoRevisionSchema } from "@ai-drama/contracts";
import { describe, expect, it } from "vitest";
import { repairAutoEpisodeAssetNeeds } from "./auto-creation-asset-repair";

function episode(...lists: unknown[]) {
  return {
    schema: AUTO_CREATION_EPISODE_SCHEMA, episodeNo: 1, title: "最后一班车",
    scenes: lists.map((assetNeeds, index) => ({
      sceneNo: index + 1, locationId: "L1", timeOfDay: "夜", characterIds: ["C1"],
      action: "司机摊开车票。", dialogue: [], sound: "",
      shots: [{ shotNo: 1, framing: "特写", description: "票面印着昨天的日期。", seconds: 3 }],
      assetNeeds,
    })),
    handoffFacts: ["车票已经过期。"],
  };
}

const five = ["车票", "站牌", "时钟", "雨伞", "公交车"];
function expectUnchanged(input: unknown) {
  const { value, repairs } = repairAutoEpisodeAssetNeeds(input);
  expect(value).toBe(input);
  expect(repairs).toEqual([]);
}

describe("repairAutoEpisodeAssetNeeds", () => {
  it("repairs the scene 4 revision overflow, preserving every item and the revision issue", () => {
    const input = { ...episode([], [], [], five), changes: [{ issueId: "R1", change: "补充车站的素材需要。" }] };
    const before = structuredClone(input);
    const schema = autoRevisionSchema(1);
    expect(schema.safeParse(input).error?.issues).toMatchObject([{ path: ["scenes", 3, "assetNeeds"], code: "too_big" }]);
    const { value, repairs } = repairAutoEpisodeAssetNeeds(input);
    expect(input).toEqual(before);
    expect(repairs).toEqual([{ sceneNo: 4, deduplicated: 0, merged: 1 }]);
    const result = schema.parse(value);
    expect(result.changes).toEqual(input.changes);
    expect(result.scenes[3]?.assetNeeds).toEqual(["车票、站牌", "时钟", "雨伞", "公交车"]);
    expectUnchanged(value);
  });

  it("deduplicates exact matches first, preserving whitespace, order, and legal lists", () => {
    const input = episode(["钟", "钟"], ["车票", " 车票", "车票", "站牌", "站牌", "雨伞"],
      [...five, "车票", "时钟", "公交车"]);
    const { value, repairs } = repairAutoEpisodeAssetNeeds(input);
    expect(repairs).toEqual([
      { sceneNo: 2, deduplicated: 2, merged: 0 },
      { sceneNo: 3, deduplicated: 3, merged: 1 },
    ]);
    const result = autoEpisodeSchema(1).parse(value);
    expect(result.scenes[0]?.assetNeeds).toEqual(["钟", "钟"]);
    expect(result.scenes[1]?.assetNeeds).toEqual(["车票", " 车票", "站牌", "雨伞"]);
    expect(result.scenes[2]?.assetNeeds.join("、")).toBe(five.join("、"));
  });

  it("counts separators in the 60-unit limit and only groups adjacent items that fit", () => {
    const a = "票".repeat(60);
    const b = "钟".repeat(29);
    const c = "灯".repeat(30);
    const { value } = repairAutoEpisodeAssetNeeds(episode([a, b, c, "雨", "车"]));
    expect(autoEpisodeSchema(1).parse(value).scenes[0]?.assetNeeds).toEqual([a, b + "、" + c, "雨", "车"]);
  });

  it("does not drop long items, rewrite other fields or partly repair multiple scenes", () => {
    const tooWide = five.map((entry) => entry.padEnd(30, "灯"));
    expectUnchanged(episode(five, tooWide));
    expectUnchanged(episode(five, [42]));
    expectUnchanged(episode(Array(9).fill("票")));
    expectUnchanged(episode(...Array(11).fill(five)));
    const extra = { ...episode(five), extra: "不能丢弃的未知字段" };
    const { value } = repairAutoEpisodeAssetNeeds(extra);
    expect(value).toHaveProperty("extra", extra.extra);
    expect(autoEpisodeSchema(1).safeParse(value).success).toBe(false);
  });

  it.each([null, false, 123, {}, " ", "票".repeat(61), "钟\u0001表"])("never hides an invalid item %j", (item) => {
    expectUnchanged(episode([...five, item]));
  });

  it("ignores other schemas, malformed scene numbers, empty and already legal lists", () => {
    expectUnchanged(null);
    expectUnchanged({ ...episode(five), schema: "other" });
    expectUnchanged(episode([], ["票", "票", "钟", "灯"]));
    expectUnchanged(episode("票"));
    const wrongNumber = episode(five);
    wrongNumber.scenes[0]!.sceneNo = 4;
    expectUnchanged(wrongNumber);
  });
});
