import { describe, expect, it } from "vitest";
import { legacyLiveFor, legacySecretFor, type LegacyModelSnapshot } from "./feature-config.legacy";

const models: LegacyModelSnapshot = {
  defaultProvider: "deepseek",
  providers: {
    deepseek: { apiKey: "synthetic-legacy-writing-key", models: ["deepseek-flash"] },
    openai: { apiKey: "synthetic-legacy-openai-writing", models: ["gpt-6-astra"] },
    anthropic: { apiKey: "synthetic-legacy-claude-key", models: ["claude-opus-5-5"] },
  },
};

describe("legacy feature credentials stay in their original slot", () => {
  it("uses only the configured direct DeepSeek channel for writing", () => {
    expect(legacyLiveFor("writing", models)).toMatchObject({ vendor: "deepseek", model: "deepseek-flash" });
    expect(legacySecretFor("writing", "deepseek", models)).toBe("synthetic-legacy-writing-key");
    for (const vendor of ["bailian", "openai", "anthropic", "minimax", "ff-api"]) {
      expect(legacyLiveFor("writing", { ...models, defaultProvider: vendor })).toBeNull();
      expect(legacySecretFor("writing", vendor, models)).toBeNull();
    }
  });

  it("never cross-binds existing or historical writing credentials to media", () => {
    for (const feature of ["storyboard", "voice"] as const) {
      expect(legacyLiveFor(feature, models)).toBeNull();
      for (const vendor of ["deepseek", "bailian", "openai", "minimax"]) {
        expect(legacySecretFor(feature, vendor, models)).toBeNull();
      }
    }
  });
});
