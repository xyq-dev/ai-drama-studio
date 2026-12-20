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
function fixture(view: FeatureConfigView, write: (current: Write) => Response, isSuperAdmin = false) {
  const calls: Write[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (path.endsWith("/auth/session")) return Response.json({ enabled: true, authenticated: true, role: "operator", isSuperAdmin });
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

function configured(mode: "off" | "test" | "live") {
  const view = settings();
  view.frameSettings = {
    mode, source: "admin", maxSingleCny: mode === "off" ? null : "0.20",
    version: 3, production: true, receiptReady: mode !== "off",
  };
  return view;
}

it("only exposes frame settings to the platform administrator, including on a bookmarked URL", async () => {
  const view = configured("off");
  window.history.replaceState(null, "", "/admin/features?feature=storyboard&vendor=ff-api-image&settings=frame");
  const calls = fixture(view, () => Response.json({}));
  render(<FeatureConfig />);
  await screen.findByText("功能未启用");
  expect(screen.queryByRole("button", { name: "生图设置" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls).toHaveLength(0);
});

it("opens the exact blocked channel and model, saves a confirmed cap, and never starts the probe", async () => {
  const view = configured("off");
  const { unmount } = render(<ModelProbeDialog choice={{ view, vendor: "ff-api", model, image: true }}
    onView={vi.fn()} onClose={vi.fn()} fromCatalog platformAdmin />);
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
  const link = screen.getByRole("link", { name: "去生图设置" }).getAttribute("href");
  expect(link).toBe("/admin/features?feature=storyboard&vendor=ff-api&model=image%2Fgateway-v1&settings=frame");
  unmount();
  window.history.replaceState(null, "", link);
  const next = configured("test");
  next.revision++;
  const calls = fixture(view, () => Response.json(next), true);
  render(<FeatureConfig />);
  const modal = within(await screen.findByRole("dialog", { name: "分镜生图设置" }));
  expect(modal.getByText(model)).toBeTruthy();
  expect(modal.getByText("¥0.18/张")).toBeTruthy();
  fireEvent.click(modal.getByRole("radio", { name: "仅管理员试生成" }));
  const limit = modal.getByLabelText("单张费用上限（元）") as HTMLInputElement;
  const save = modal.getByRole("button", { name: "保存设置" }) as HTMLButtonElement;
  const consent = modal.getByRole("checkbox") as HTMLInputElement;
  expect(limit.value).toBe("0.18");
  expect(save.disabled).toBe(true);
  for (const value of ["0", "01", "-0.01", "1e3", "1.000000001", "999999999", ""]) {
    fireEvent.change(limit, { target: { value } });
    fireEvent.click(consent);
    expect(save.disabled).toBe(true);
    expect(modal.getByRole("alert")).toBeTruthy();
  }
  fireEvent.change(limit, { target: { value: "0.20" } });
  expect(consent.checked).toBe(false);
  fireEvent.click(consent);
  fireEvent.click(modal.getByRole("radio", { name: "开放给创作者" }));
  expect(save.disabled).toBe(true);
  fireEvent.click(modal.getByRole("radio", { name: "仅管理员试生成" }));
  fireEvent.click(consent);
  fireEvent.click(save);
  fireEvent.click(save);
  await screen.findByText("仅试生成");
  expect((screen.getByLabelText("分镜生图渠道") as HTMLSelectElement).value).toBe("ff-api");
  expect(window.location.search).toBe("?feature=storyboard&vendor=ff-api&model=image%2Fgateway-v1");
  expect(calls).toEqual([{ method: "PUT", path: "/api/v1/admin/features/storyboard/settings",
    body: { expectedRevision: 5, mode: "test", maxSingleCny: "0.20", confirmCost: true } }]);
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(false);
});

it("lets an admin disable the service without a channel, price or model; test mode cannot activate or roll back", async () => {
  const view = configured("test");
  const card = view.features[1]!;
  card.canRollback = true;
  const slot = card.slots[0]!;
  slot.vendorKeyConfigured = false;
  slot.models = [];
  slot.model = null;
  const next = configured("off");
  next.revision++;
  const calls = fixture(view, () => Response.json(next), true);
  render(<FeatureConfig />);
  await screen.findByText("缺密钥");
  expect(screen.queryByRole("button", { name: "回退生图配置" })).toBeNull();
  expect((screen.getByRole("button", { name: "保存并启用" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "生图设置" }));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.click(modal.getByRole("radio", { name: "关闭生图" }));
  expect(modal.queryByRole("checkbox")).toBeNull();
  fireEvent.click(modal.getByRole("button", { name: "保存设置" }));
  await screen.findByText(/生图设置已保存/);
  expect(calls.map(c => c.body)).toEqual([{ mode: "off", maxSingleCny: "0.20", confirmCost: false, expectedRevision: 5 }]);
});

it("blocks an over-cap price to the last decimal both on the feature row and in the catalog", async () => {
  const view = configured("live");
  view.frameSettings!.maxSingleCny = "99999999.99999998";
  const option = view.features[1]!.slots[0]!.models[0]!;
  option.imagePriceCny = "99999999.99999999";
  option.pricing = { currency: "CNY", unit: "image", unit_price: option.imagePriceCny, version: 3 };
  const calls = fixture(view, () => Response.json({}), true);
  const { unmount } = render(<FeatureConfig />);
  await screen.findByText("超过上限");
  expect((screen.getByRole("button", { name: "试生成" }) as HTMLButtonElement).disabled).toBe(true);
  unmount();
  render(<ModelProbeDialog choice={{ view, vendor: "ff-api-image", model, image: true }}
    onView={vi.fn()} onClose={vi.fn()} fromCatalog platformAdmin />);
  expect(screen.getByRole("alert").textContent).toContain("超过单张费用上限");
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
  expect(calls).toHaveLength(0);
});

it("on a revision conflict retains inputs, hides private errors and reloads without resubmitting", async () => {
  const view = configured("live");
  const calls = fixture(view, () => {
    view.revision++;
    view.frameSettings!.mode = "off";
    return Response.json({ error: { code: "ADMIN_CONFIG_CONFLICT", message: key } }, { status: 409 });
  }, true);
  render(<FeatureConfig />);
  fireEvent.click(await screen.findByRole("button", { name: "生图设置" }));
  const modal = within(screen.getByRole("dialog"));
  const input = modal.getByRole("textbox") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "0.17" } });
  expect(modal.getByText(/报价高于上限/)).toBeTruthy();
  fireEvent.click(modal.getByRole("checkbox"));
  fireEvent.click(modal.getByRole("button", { name: "保存设置" }));
  await modal.findByRole("alert");
  expect(input.value).toBe("0.17");
  expect(document.body.innerHTML).not.toContain(key);
  fireEvent.click(modal.getByRole("button", { name: "重新读取" }));
  await screen.findByText("功能未启用");
  expect(calls).toHaveLength(1);
});

it("resumes an in-flight image test with a read only and does not accept another draft's passing token", async () => {
  const view = configured("test");
  const current = view.features[1]!.slots[0]!;
  Object.assign(current, { draftStatus: "testing", imageDraftId: "a".repeat(32) });
  const changed = structuredClone(view);
  Object.assign(changed.features[1]!.slots[0]!, { draftStatus: "passed", imageDraftId: "b".repeat(32), testToken: token });
  const calls = fixture(changed, () => { throw Error("unexpected write"); });
  const publish = vi.fn();
  render(<ModelProbeDialog choice={{ vendor: "ff-api-image", model, image: true, view }}
    onView={publish} onClose={() => {}} />);
  await screen.findByText(/原测试的模型或草稿已变更/);
  expect(screen.queryByText(/测试已通过/)).toBeNull();
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
  expect(publish).not.toHaveBeenCalled();
  expect(calls).toHaveLength(0);
});

it("requires separate review for an uncertain image, never replays a POST on status lookup", async () => {
  const view = configured("test");
  Object.assign(view.features[1]!.slots[0]!, { draftStatus: "unknown", imageDraftId: "a".repeat(32),
    failureMessage: "测试费用待核实" });
  const calls = fixture(view, () => { throw Error("unexpected write"); });
  const publish = vi.fn();
  render(<ModelProbeDialog choice={{ vendor: "ff-api-image", model, image: true, view }}
    onView={publish} onClose={() => {}} />);
  expect((screen.getByRole("button", { name: "确认测试" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "查询原结果" }));
  await screen.findByText(/仅查询红果已保存/);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
});

it.each([
  ["succeeded", "charged", "1.5", "FF API 已扣费 ¥1.50"],
  ["succeeded", "charged", "0.000000001", "FF API 已扣费 ¥0.000000001"],
  ["failed", "no_charge", "0", "FF API 确认未扣费"],
  ["processing", "pending", undefined, "FF API 仍在处理"],
  ["unknown", "unknown", undefined, "FF API 扣费状态待核实"],
  ["failed", "charged", "1", "暂时无法确认扣费"],
])("checks the %s/%s receipt read-only without approving the draft", async (status, billingStatus, chargedCny, text) => {
  const view = configured("test");
  const draftId = "a".repeat(32);
  Object.assign(view.features[1]!.slots[0]!, { draftStatus: "unknown", imageDraftId: draftId });
  const fetchReceipt = vi.fn(async () => Response.json({
    requestId: "11111111-1111-5111-8111-111111111111", model, status, billingStatus, chargedCny,
  }));
  vi.stubGlobal("fetch", fetchReceipt);
  const publish = vi.fn();
  render(<ModelProbeDialog choice={{ vendor: "ff-api-image", model, image: true, view }}
    onView={publish} onClose={() => {}} fromCatalog />);
  const check = screen.getByRole("button", { name: "核对 FF API 扣费" });
  fireEvent.click(check);
  fireEvent.click(check);
  await screen.findByText(line => line.includes(text!));
  expect(fetchReceipt).toHaveBeenCalledTimes(1);
  expect(fetchReceipt).toHaveBeenCalledWith("/api/v1/admin/features/storyboard/receipt?vendor=ff-api-image&draftId=" + draftId,
    expect.objectContaining({ method: "GET", cache: "no-store" }));
  expect(publish).not.toHaveBeenCalled();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button", { name: "确认测试" })).toBeNull();
});

it("starts a new billable attempt only after explicit review, confirmation and a new draft", async () => {
  const view = configured("test");
  const slot = view.features[1]!.slots[0]!;
  Object.assign(slot, { draftStatus: "unknown", imageDraftId: "a".repeat(32) });
  const calls = fixture(view, ({path}) => {
    view.revision++;
    if (path.endsWith("/draft")) {
      Object.assign(slot, { draftStatus: "saved", imageDraftId: "b".repeat(32) });
      return Response.json(view);
    }
    Object.assign(slot, { draftStatus: "passed", testToken: token });
    throw new Error("lost acknowledgement");
  });
  render(<ModelProbeDialog choice={{ vendor: "ff-api-image", model, image: true, view }}
    onView={() => {}} onClose={() => {}} />);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(calls).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await screen.findByText(/测试已通过/);
  expect(calls.map(c => c.method)).toEqual(["PUT", "POST"]);
  expect(calls[0]!.body.reviewedPreviousImage).toBe(true);
  expect(calls[1]!.body.confirmCost).toBe(true);
});

it("refreshes the parent when settings prevent dispatch of an accepted test", async () => {
  const view = configured("test");
  Object.assign(view.features[1]!.slots[0]!, { draftStatus: "testing", imageDraftId: "a".repeat(32) });
  const stopped = structuredClone(view);
  stopped.revision++;
  stopped.frameSettings!.mode = "off";
  Object.assign(stopped.features[1]!.slots[0]!, { draftStatus: "saved", failureMessage: "生图设置已改变，未发送测试。" });
  const calls = fixture(stopped, () => { throw Error("unexpected write"); });
  const publish = vi.fn();
  render(<ModelProbeDialog choice={{ vendor: "ff-api-image", model, image: true, view }}
    onView={publish} onClose={() => {}} />);
  await screen.findByText(/未发送测试/);
  expect(publish).toHaveBeenCalledExactlyOnceWith(stopped);
  expect(calls).toHaveLength(0);
});
