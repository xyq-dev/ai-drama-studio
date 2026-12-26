import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_PROMPT_V20, AUTO_CREATION_PROMPT_V21, AUTO_CREATION_PROMPT_V22, AUTO_CREATION_PROMPT_V23, AUTO_CREATION_PROMPT_V24, AUTO_CREATION_PROMPT_VERSION, AUTO_CREATION_STAGE_KEY,
  AUTO_CREATION_REVIEW_SCHEMA, AUTO_REVIEW_DIMENSIONS, AUTO_VIEWER_CHECK_KEYS, autoCreationJsonSchema, autoReviewSchemaFor,
  autoCreationHardCap, autoCreationMaxRevisionRounds, autoCreationStartSchema, autoCreationWorstCalls,
  autoStageEpisodeNo, autoStageRound, autoUsesGlobalReview,
} from "./auto-creation";

describe("automatic creation writing choice", () => {
  const choice = { providerKey: "ff-api", model: "vendor/writer-v1" };

  it("permits namespaced model IDs only when explicitly selecting FF API", () => {
    expect(autoCreationStartSchema.parse(choice)).toMatchObject(choice);
    for (const providerKey of ["deepseek", "ff-api-image", undefined]) {
      expect(autoCreationStartSchema.safeParse({ ...choice, providerKey }).success).toBe(false);
    }
    expect(autoCreationStartSchema.safeParse({ providerKey: "deepseek", model: "deepseek-v4-pro" }).success).toBe(true);
  });

  it("rejects invalid model IDs and client attempts to set the credential or adapter", () => {
    for (const override of [{ model: "two words" }, { model: "m".repeat(129) },
      { providerAdapter: "ff-api.chat-completions.v1" }, { writingCredential: "feature" }]) {
      expect(autoCreationStartSchema.safeParse({ ...choice, ...override }).success).toBe(false);
    }
  });
});

describe("V24 automatic writing limits", () => {
  it("defaults to three complete rounds, keeps the opt-out and retains historical caps only", () => {
    expect(AUTO_CREATION_PROMPT_VERSION).toBe("ads.auto-creation.prompt.v25");
    expect(autoCreationStartSchema.parse({}).revisionRounds).toBe(3);
    expect(autoCreationStartSchema.parse({ revisionRounds: 0 }).revisionRounds).toBe(0);
    expect(autoCreationStartSchema.safeParse({ revisionRounds: 4 }).success).toBe(false);
    expect(autoCreationWorstCalls(1, 3)).toBe(16);
    expect(autoCreationWorstCalls(1, 0)).toBe(6);
    expect(autoCreationWorstCalls(1, 3, AUTO_CREATION_PROMPT_V24)).toBe(15);
    expect(autoCreationWorstCalls(1, 3, AUTO_CREATION_PROMPT_V23)).toBe(12);
    for (let n = 1; n <= 6; n++) {
      expect(autoCreationHardCap(n, 3)).toBeNull();
      expect(autoCreationHardCap(n, 3, AUTO_CREATION_PROMPT_V23)).toBe(12);
    }
    expect(autoCreationHardCap(1, 0)).toBeNull();
    expect(autoCreationHardCap(1, 0, AUTO_CREATION_PROMPT_V23)).toBe(8);
    for (const callBudget of [null, 12, 13, 1_050]) expect(autoCreationStartSchema.parse({ callBudget }).callBudget).toBe(callBudget);
    for (const callBudget of [0, "0", -1, 1.5, 2_147_483_648]) expect(autoCreationStartSchema.safeParse({ callBudget }).success).toBe(false);
    expect(autoCreationMaxRevisionRounds(AUTO_CREATION_PROMPT_V22)).toBe(3);
    expect(autoCreationHardCap(1, 3, AUTO_CREATION_PROMPT_V22)).toBe(12);
    expect(autoCreationMaxRevisionRounds(AUTO_CREATION_PROMPT_V21)).toBe(2);
    expect(autoCreationHardCap(6, 2, AUTO_CREATION_PROMPT_V21)).toBe(12);
    expect(autoCreationHardCap(6, 2, AUTO_CREATION_PROMPT_V20)).toBe(21);
    expect(autoUsesGlobalReview(AUTO_CREATION_PROMPT_V21)).toBe(true);
    expect(autoUsesGlobalReview(AUTO_CREATION_PROMPT_V20)).toBe(false);
  });

  it("recognizes the third patch and fourth check, never a fourth patch", () => {
    expect(autoStageEpisodeNo("revise:3:episode:6")).toBe(6);
    expect(autoStageRound("revise:3:episode:6")).toBe(3);
    expect(autoStageRound("review:4")).toBe(4);
    for (const key of ["review:5", "review:40", "revise:4:episode:1", "revise:3:episode:7"]) {
      expect(AUTO_CREATION_STAGE_KEY.test(key)).toBe(false);
      expect(autoStageRound(key)).toBeNull();
    }
  });
});

describe("V23 viewer checks", () => {
  const review = { schema: AUTO_CREATION_REVIEW_SCHEMA, verdict: "pass", issues: [],
    dimensions: AUTO_REVIEW_DIMENSIONS.map(key => ({ key, assessment: "递笔完成选择。", internalScore: 4 })) };
  const viewerChecks = { hook: "抢笔", emotion: "退让", dialogue: "试探", retention: "悬笔", payoff: "签名" };

  it("keeps the provider schema and the server validator aligned for new and frozen jobs", () => {
    const current = autoReviewSchemaFor(AUTO_CREATION_PROMPT_VERSION);
    const previous = autoReviewSchemaFor(AUTO_CREATION_PROMPT_V22);
    expect(current.safeParse(review).success).toBe(false);
    expect(current.safeParse({ ...review, viewerChecks }).success).toBe(true);
    expect(previous.safeParse(review).success).toBe(true);
    expect(previous.safeParse({ ...review, viewerChecks }).success).toBe(false);
    const schema = autoCreationJsonSchema("review", 1).schema;
    expect(schema.required).toContain("viewerChecks");
    expect(schema).toMatchObject({ properties: { viewerChecks: {
      required: AUTO_VIEWER_CHECK_KEYS, additionalProperties: false, properties: { hook: { maxLength: 100 } },
    } } });
    const frozen = autoCreationJsonSchema("review", 1, null, null, undefined, false, false, AUTO_CREATION_PROMPT_V22);
    expect(frozen.schema).not.toHaveProperty("properties.viewerChecks");
  });

  it.each([{ emotion: undefined }, { dialogue: " " }, { payoff: "字".repeat(101) }, { score: 99 }])(
    "rejects incomplete, oversized or invented check fields %o", change => {
      expect(autoReviewSchemaFor(AUTO_CREATION_PROMPT_VERSION)
        .safeParse({ ...review, viewerChecks: { ...viewerChecks, ...change } }).success).toBe(false);
    });
});
