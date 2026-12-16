import { expect, it, vi } from "vitest";
import Page from "./ai-models/[vendor]/page";
import MediaPage from "./media-keys/page";
import LegacyPage from "./models/page";

vi.mock("next/navigation", () => ({
  redirect: (href: string) => {
    throw new Error(`Redirect to ${href}`);
  },
}));

it.each(["bailian", "openai", "anthropic", "minimax", "google", "qwen", "unknown"])(
  "redirects retired and unknown channel bookmarks (%s) before loading any settings",
  async (vendor) => {
    await expect(Page({ params: Promise.resolve({ vendor }) })).rejects.toThrow(
      "Redirect to /admin/ai-models",
    );
  },
);

it.each(["ff-api", "deepseek"])("loads settings for %s", async (vendor) => {
  const page = await Page({ params: Promise.resolve({ vendor }) });
  expect(page.props.vendorId).toBe(vendor);
});

it("routes legacy configuration links to active screens", () => {
  expect(() => MediaPage()).toThrow("Redirect to /admin/ai-models");
  expect(() => LegacyPage()).toThrow("Redirect to /admin/features?feature=writing");
});
