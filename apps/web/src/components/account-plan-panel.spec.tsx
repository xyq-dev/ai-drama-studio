// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPlanPanel } from "./account-plan-panel";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("account plan panel (phase 4)", () => {
  it("summarizes records without replacing the traceable ledger or assuming a missing price is zero", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/account/plan")
      ? json({ planName: "体验版" })
      : json({ items: [{
        id: "row", occurredAt: "2026-01-02T00:00:00Z", status: "pending_price", display: "作品 A 的完整记录",
      }] })));
    render(<AccountPlanPanel />);
    const row = await screen.findByTestId("account-ledger-list");
    expect(row.querySelector("summary")?.textContent).toContain("待计价尚未计价");
    expect(row.querySelector("details")?.open).toBe(false);
    expect(row.querySelector("p")?.textContent).toBe("作品 A 的完整记录");
  });

  it("distinguishes an inaccessible ledger from an empty ledger", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/account/plan")
      ? json({ planName: "体验版" }) : json({}, 503)));
    render(<AccountPlanPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain("无法读取账本");
    expect(screen.queryByTestId("account-ledger-empty")).toBeNull();
  });

  it("shows 尚未计价 for unpriced unit price and remaining quota", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/account/plan")) {
        return json({
          accountId: "acct",
          planName: "默认用量计划",
          unitPriceLabel: "尚未计价",
          remainingLabel: "余量 尚未计价",
          entitlementStatus: "unpriced",
          unitPriceAmount: null,
          remainingUnits: null,
        });
      }
      return json({ items: [] });
    }));
    render(<AccountPlanPanel />);
    await waitFor(() => expect(screen.getByTestId("account-plan-unit-price").textContent).toContain("尚未计价"));
    expect(screen.getByTestId("account-plan-remaining").textContent).toContain("尚未计价");
    expect(screen.getByTestId("account-ledger-empty").textContent).toContain("未确认的点击不会写入账本");
  });
});
