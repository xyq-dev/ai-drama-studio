// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FF_API_AUTH_ERROR, FF_API_BASE_URL, type FeatureConfigView, type FeatureSlotView, type FfImageChannel } from "@ai-drama/contracts";
import { FeatureConfig } from "./feature-config";
import { AiModelCatalog } from "./ai-model-vendors";
import { ModelProbeDialog, TokenRates } from "./model-console-controls";

const model = "image/gateway-v1";
const key = "fake-private-admin-key";
const token = "test_only_receipt";
const csrf = "x".repeat(43);

function imageSlot(vendor: FfImageChannel): FeatureSlotView {
  return {
    vendor, label: vendor, connected: true, gap: null,
    ffRevision: 4, ffSyncedAt: new Date().toISOString(), ffStatus: "listed",
    models: [{ id: model, label: model, capability: "image", imagePriceCny: "0.18",
      pricing: { currency: "CNY", unit: "image", unit_price: "0.18", version: 2 } }],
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
  expect(screen.getByText("¥0.18/张")).toBeTruthy();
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
    if (path.endsWith("/sync")) {
      slot.ffRevision = slot.ffRevision! + 1;
      return Response.json({ baseUrl: FF_API_BASE_URL, revision: slot.ffRevision,
        status: "listed", keyConfigured: true, models: slot.models });
    }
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
  await waitFor(() => expect(selected.disabled).toBe(false));
  expect(selected.value).toBe("");
  expect(selected.textContent).not.toContain("writer");
  fireEvent.change(selected, { target: { value: model } });
  const test = screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement;
  await waitFor(() => expect(test.disabled).toBe(false));
  fireEvent.click(test);
  expect(within(screen.getByRole("dialog")).getByText(/预计费用 ¥0\.18\/张/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(calls.map(c => c.path)).toEqual(Array(2).fill("/api/v1/admin/models/ff-api/sync"));
  fireEvent.click(test);
  const confirm = screen.getByRole("button", { name: "确认测试" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByText(/测试已通过/);
  expect(calls.map(c => c.body)).toEqual([
    { expectedRevision: 4 }, { expectedRevision: 5 },
    { vendor: "ff-api", model, secretAction: "bind_vendor", expectedRevision: 7 },
    { vendor: "ff-api", expectedRevision: 8, confirmCost: true, imagePriceCny: "0.18", imagePriceVersion: 2 },
  ]);
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "保存并启用" }));
  expect(calls).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: "确认启用" }));
  await screen.findByText("已启用");
  expect(calls.at(-1)).toMatchObject({
    path: "/api/v1/admin/features/storyboard/enable",
    body: { vendor: "ff-api", testToken: token, expectedRevision: 9 },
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
  await screen.findByText(/未获取生图报价/);
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "保存并启用" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toHaveLength(0);
});

it.each(["amount", "version"])("blocks a trial when the quote %s changes during draft creation", async (change) => {
  const view = settings();
  const next = settings();
  const changed = next.features[1]!.slots[0]!.models[0]!;
  if (change === "version") changed.pricing!.version++;
  else if (changed.pricing?.unit === "image") changed.pricing.unit_price = changed.imagePriceCny = "0.21";
  const calls = fixture(view, () => Response.json(next));
  render(<ModelProbeDialog choice={{ view, vendor: "ff-api-image", model, image: true }} onView={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await screen.findByText(/报价已变化/);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.path).toBe("/api/v1/admin/features/storyboard/draft");
});

it("refreshes only expired channels on open, then replaces prices at full precision without losing selection", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[0]!;
  slot.ffSyncedAt = new Date(0).toISOString();
  const calls = fixture(view, ({ body }) => {
    const amount = body.ifStale ? "1.5" : "0.001";
    const row = slot.models[0]!;
    row.imagePriceCny = amount;
    row.pricing = { unit: "image", unit_price: amount, currency: "CNY", version: ++slot.ffRevision! };
    slot.ffSyncedAt = new Date().toISOString();
    view.revision++;
    return Response.json({ baseUrl: FF_API_BASE_URL, revision: slot.ffRevision, models: slot.models, status: "listed", keyConfigured: true });
  });
  render(<FeatureConfig />);
  await screen.findByText("¥1.50/张");
  expect(screen.getByText(/上次同步/)).toBeTruthy();
  expect(calls).toEqual([{ path: "/api/v1/admin/models/ff-api-image/sync", method: "POST", body: { expectedRevision: 4, ifStale: true } }]);
  fireEvent.click(screen.getByRole("button", { name: "刷新报价" }));
  await screen.findByText("¥0.001/张");
  expect((screen.getByLabelText("分镜生图模型") as HTMLSelectElement).value).toBe(model);
  expect(calls[1]?.body).toEqual({ expectedRevision: 5 });
  expect(screen.queryByText("¥1.50/张")).toBeNull();
});

it("hides a cached price after a failed refresh and blocks approval", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[0]!;
  slot.ffSyncedAt = null;
  slot.testToken = token;
  slot.draftStatus = "passed";
  const calls = fixture(view, () => Response.json({ error: { message: key } }, { status: 503 }));
  render(<FeatureConfig />);
  await screen.findByText("同步失败");
  expect(screen.queryByText(/0\.18/)).toBeNull();
  expect(document.body.textContent).not.toContain(key);
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "保存并启用" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toHaveLength(1);
});

it("distinguishes rejected keys from network failures", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[0]!;
  slot.ffStatus = "failed";
  slot.ffMessage = FF_API_AUTH_ERROR;
  slot.models = [];
  fixture(view, () => Response.json({}));
  render(<FeatureConfig />);
  await screen.findByText("密钥无效");
  expect(screen.getByRole("link", { name: "更换密钥" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "试生成" })).toBeNull();
});

it("shows an integer price without enabling paid generation when the feature is off", async () => {
  const view = settings();
  const slot = view.features[1]!.slots[0]!;
  const row = slot.models[0]!;
  row.imagePriceCny = "1";
  row.pricing = { currency: "CNY", unit: "image", version: 4, unit_price: "1" };
  slot.probeBlockReason = "独立分镜生成尚未启用，请联系管理员。";
  slot.vendorKeyChanged = true;
  const calls = fixture(view, () => Response.json({}));
  render(<FeatureConfig />);
  await screen.findByText("功能未启用");
  expect(screen.getByText("¥1.00/张")).toBeTruthy();
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toHaveLength(0);
});

it("requires fresh confirmation and never replays a rejected trial", async () => {
  const view = settings();
  const calls = fixture(view, ({ path }) => {
    if (path.endsWith("/draft")) return Response.json(view);
    return Response.json({ error: { code: "FEATURE_IMAGE_PRICE_CHANGED", message: key } }, { status: 409 });
  });
  render(<FeatureConfig />);
  fireEvent.click(await screen.findByRole("button", { name: "试生成" }));
  fireEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await screen.findByText("报价已变化，请刷新报价后重新确认。");
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
  expect(document.body.textContent).not.toContain(key);
  fireEvent.keyDown(window, { key: "Escape" });
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls).toHaveLength(2);
});

it("renders effective token rates without applying the off-peak discount again", () => {
  render(<TokenRates model={{ id: "t", label: "t", pricing: {
    unit: "million_tokens", currency: "CNY", version: 3, time_policy: "beijing_half_v1", time_band: "off_peak",
    rates: { input: "1", output: "4", cache_read: "0.0005", cache_write: "2.5" },
  } }} />);
  expect(screen.getByText(/输入 ¥1，输出 ¥4，缓存读 ¥0.0005，缓存写 ¥2.5/)).toBeTruthy();
});
