// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FF_API_BASE_URL, type FeatureConfigView, type FeatureSlotView, type FfImageChannel } from "@ai-drama/contracts";
import { FeatureConfig } from "./feature-config";
import { AiModelCatalog } from "./ai-model-vendors";
import { ModelProbeDialog } from "./model-console-controls";

const model = "image/gateway-v1";
const key = "fake-private-admin-key";
const token = "test_only_receipt";
const csrf = "x".repeat(43);

function imageSlot(vendor: FfImageChannel): FeatureSlotView {
  return {
    vendor, label: vendor, connected: true, gap: null,
    models: [{ id: model, label: model, capability: "image", imagePriceCny: "0.18" }],
    model, keyConfigured: true, vendorKeyConfigured: true, isLive: false,
    testToken: null, draftStatus: "saved", failureMessage: null,
  };
}

function settings(): FeatureConfigView {
  const common = { live: null, firstTime: false, probeScale: "一次", probeCostNote: "按次收费" };
  return {
    revision: 5, validation: "local_only",
    features: [
      { ...common, feature: "writing", label: "编剧", slots: [{
        ...imageSlot("ff-api"), model: "writer", models: [{ id: "writer", label: "writer" }],
      }] },
      { ...common, feature: "storyboard", label: "分镜生图", slots: [imageSlot("ff-api-image"), imageSlot("ff-api")] },
    ],
  };
}

type Write = { path: string; method: string; body: Record<string, unknown> };
function fixture(view: FeatureConfigView, write: (current: Write) => Response) {
  const calls: Write[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (path.endsWith("/auth/session")) return Response.json({ enabled: true, authenticated: true, role: "operator" });
    if (method === "GET" && path.endsWith("/features")) return Response.json(view);
    if (method === "GET" && path.includes("/models/ff-api")) return Response.json({
      baseUrl: FF_API_BASE_URL, revision: 3, keyConfigured: false, models: [], status: "not_synced",
    });
    if (method === "GET") return Response.json({}, { status: 503 });
    expect(new Headers(init.headers).get("x-csrf-token")).toBe(csrf);
    const current = { path, method, body: JSON.parse(String(init.body)) };
    calls.push(current);
    return write(current);
  }));
  return calls;
}

beforeEach(() => {
  document.cookie = "ads_csrf=" + csrf + "; Path=/";
  window.history.replaceState(null, "", "/admin/features");
});
afterEach(() => {
  cleanup();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("preflights only the dedicated key and invalidates the check after editing", async () => {
  const calls = fixture(settings(), ({ method }) => Response.json({
    baseUrl: FF_API_BASE_URL, revision: method === "PUT" ? 4 : 3,
    keyConfigured: method === "PUT", status: "listed", models: imageSlot("ff-api-image").models,
  }));
  render(<AiModelCatalog />);
  fireEvent.click(await screen.findByRole("button", { name: "填入密钥" }));
  const popup = within(screen.getByRole("dialog"));
  const input = popup.getByLabelText("API Key");
  fireEvent.change(input, { target: { value: key } });
  fireEvent.click(popup.getByRole("button", { name: "检测连接" }));
  await popup.findByRole("button", { name: "保存密钥" });
  expect(document.body.innerHTML).not.toContain(key);
  expect(calls).toHaveLength(1);
  fireEvent.change(input, { target: { value: key + "-new" } });
  expect(popup.queryByRole("button", { name: "保存密钥" })).toBeNull();
  fireEvent.click(popup.getByRole("button", { name: "检测连接" }));
  fireEvent.click(await popup.findByRole("button", { name: "保存密钥" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls.map(c => c.path)).toEqual(["/api/v1/admin/models/ff-api-image/check", "/api/v1/admin/models/ff-api-image/check", "/api/v1/admin/models/ff-api-image"]);
  expect(calls[2]?.body).toEqual({ apiKey: key + "-new", secretAction: "replace", expectedRevision: 3, requireCheck: true });
  expect(document.body.innerHTML).not.toContain(key);
  expect(window.location.href).not.toContain(key);
});

it("only sends the explicitly selected channel after the price confirmation and requires a separate activation receipt", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[1]!;
  const calls = fixture(view, ({ path }) => {
    view.revision++;
    if (path.endsWith("/draft")) return Response.json(view);
    if (path.endsWith("/test")) {
      slot.draftStatus = "passed";
      slot.testToken = token;
      return Response.json({ view, probe: { ok: true } });
    }
    slot.isLive = true;
    view.features[1]!.live = { source: "enabled", vendor: "ff-api", vendorLabel: "FF API", model, modelLabel: model, version: "v3" };
    return Response.json(view);
  });
  render(<FeatureConfig />);
  const vendor = await screen.findByLabelText("分镜生图渠道");
  fireEvent.change(vendor, { target: { value: "ff-api" } });
  const selected = screen.getByLabelText("分镜生图模型") as HTMLSelectElement;
  expect(selected.value).toBe("");
  expect(selected.textContent).not.toContain("writer");
  fireEvent.change(selected, { target: { value: model } });
  const test = screen.getByRole("button", { name: "试生成" });
  fireEvent.click(test);
  expect(screen.getByText(/0\.18/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(calls).toHaveLength(0);
  fireEvent.click(test);
  const confirm = screen.getByRole("button", { name: "确认测试" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByText(/测试已通过/);
  expect(calls.map(c => c.body)).toEqual([
    { vendor: "ff-api", model, secretAction: "bind_vendor", expectedRevision: 5 },
    { vendor: "ff-api", expectedRevision: 6, confirmCost: true },
  ]);
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "保存并启用" }));
  expect(calls).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "确认启用" }));
  await screen.findByText("已启用");
  expect(calls.at(-1)).toMatchObject({
    path: "/api/v1/admin/features/storyboard/enable",
    body: { vendor: "ff-api", testToken: token, expectedRevision: 7 },
  });
});

it("blocks stale receipts after a key rotation or missing price, even if the directory lists the model", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[0]!;
  slot.draftStatus = "passed";
  slot.testToken = token;
  slot.vendorKeyChanged = true;
  delete slot.models[0]!.imagePriceCny;
  const calls = fixture(view, () => Response.json({}));
  render(<FeatureConfig />);
  await screen.findByText(/FRAME_FF_IMAGE_PRICES_CNY/);
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "保存并启用" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toHaveLength(0);
});

it("does not proceed with a trial when the quoted price changes during draft creation", async () => {
  const view = settings();
  const next = settings();
  next.features[1]!.slots[0]!.models[0]!.imagePriceCny = "0.21";
  const calls = fixture(view, () => Response.json(next));
  render(<ModelProbeDialog choice={{ view, vendor: "ff-api-image", model, image: true }} onView={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await screen.findByText(/报价已变化/);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.path).toBe("/api/v1/admin/features/storyboard/draft");
});
