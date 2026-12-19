import { describe, expect, it, vi } from "vitest";
import { PersistenceError } from "@ai-drama/database";
import { portraitAccess } from "./portrait-access";

function policies() {
  const ok = async () => undefined;
  const casting = { assertUnbound: vi.fn(ok), assertProjectUsage: vi.fn(ok) };
  const frames = { assertProjectUsage: vi.fn(ok) };
  return { casting, frames, policy: portraitAccess(casting, frames) };
}

describe("portrait authorization for downstream use", () => {
  it("requires both current and historical grant checks, including after recasting", async () => {
    const { casting, frames, policy } = policies();
    frames.assertProjectUsage.mockRejectedValue(new PersistenceError("CASTING_NOT_AUTHORIZED", "已撤销"));
    await expect(policy.check("project", "owner", "commercial")).rejects.toMatchObject({ code: "CASTING_NOT_AUTHORIZED" });
    for (const source of [casting, frames]) {
      expect(source.assertProjectUsage).toHaveBeenCalledWith("project", "owner", "commercial");
    }
  });
  it("does not infer actor mapping from the title or a successful video permission check", async () => {
    const { casting, frames, policy } = policies();
    casting.assertUnbound.mockRejectedValue(new PersistenceError("CASTING_MAPPING_REQUIRED", "无法映射"));
    await expect(policy.checkAutomatic("p", "owner")).rejects.toMatchObject({ code: "CASTING_MAPPING_REQUIRED" });
    expect(frames.assertProjectUsage).toHaveBeenCalledWith("p", "owner", "video");
  });
  it("propagates storage failures and does not guess the owner of older runs", async () => {
    const { casting, frames, policy } = policies();
    await policy.checkAutomatic("p", null);
    expect(frames.assertProjectUsage).toHaveBeenCalledWith("p", null, "video");
    casting.assertProjectUsage.mockRejectedValue(new Error("offline"));
    await expect(policy.check("p", "owner", "video")).rejects.toThrow("offline");
  });
});
