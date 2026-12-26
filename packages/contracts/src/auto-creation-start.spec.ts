import { describe, expect, it } from "vitest";
import {
  AUTO_CREATION_PROMPT_V20, AUTO_CREATION_PROMPT_V21, AUTO_CREATION_PROMPT_VERSION, AUTO_CREATION_STAGE_KEY,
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

describe("V22 automatic writing limits", () => {
  it("defaults to three complete rounds, keeps the opt-out and caps every new run at twelve", () => {
    expect(AUTO_CREATION_PROMPT_VERSION).toBe("ads.auto-creation.prompt.v22");
    expect(autoCreationStartSchema.parse({}).revisionRounds).toBe(3);
    expect(autoCreationStartSchema.parse({ revisionRounds: 0 }).revisionRounds).toBe(0);
    expect(autoCreationStartSchema.safeParse({ revisionRounds: 4 }).success).toBe(false);
    expect(autoCreationWorstCalls(1, 3)).toBe(12);
    for (let n = 1; n <= 6; n++) expect(autoCreationHardCap(n, 3)).toBe(12);
    expect(autoCreationHardCap(1, 0)).toBe(8);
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
