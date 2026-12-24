import { describe, expect, it } from "vitest";
import { autoCreationStartSchema } from "./auto-creation";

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
