// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FEATURE_CAPABILITIES,
  FF_API_BASE_URL,
  FEATURE_LABELS,
  FEATURE_PROBE_COST_NOTE,
  FEATURE_PROBE_SCALE,
  FEATURE_VENDOR_LABELS,
  type FeatureConfigView,
  type FeatureKey,
} from "@ai-drama/contracts";
import { AiModelVendorSettings } from "./ai-model-vendors";
import { FeatureConfig } from "./feature-config";

const CSRF = "c".repeat(43);
const SECRET = "synthetic-storyboard-key";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function operatorSession() {
  return {
    enabled: true,
    authenticated: true,
    role: "operator",
    username: "admin",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

function view(patch: (next: FeatureConfigView) => void = () => undefined): FeatureConfigView {
  const next: FeatureConfigView = {
    revision: 4,
    validation: "local_only",
    features: (["writing"] as const).map((feature) => ({
      feature,
      label: FEATURE_LABELS[feature],
      live: null,
      firstTime: true,
      probeScale: FEATURE_PROBE_SCALE,
      probeCostNote: FEATURE_PROBE_COST_NOTE,
      slots: FEATURE_CAPABILITIES[feature]
        .filter(({ vendor }) => vendor === "deepseek" || vendor === "ff-api")
        .map((capability) => ({
          vendor: capability.vendor,
          label: FEATURE_VENDOR_LABELS[capability.vendor],
          connected: capability.connected,
          gap: capability.gap,
          models: capability.models.map((model) => ({ ...model })),
          model: null,
          keyConfigured: false,
          draftStatus: "blank" as const,
          testToken: null,
          failureMessage: null,
        })),
    })),
  };
  patch(next);
  return next;
}

function card(config: FeatureConfigView, feature: FeatureKey) {
  return config.features.find((item) => item.feature === feature)!;
}

let calls: Array<{ url: string; init?: RequestInit }>;

beforeEach(() => {
  calls = [];
  document.cookie = `ads_csrf=${CSRF}; Path=/`;
  window.history.replaceState(null, "", "/admin/features");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
});

function install(
  session: unknown,
  config?: FeatureConfigView,
  write?: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/auth/session")) return json(session);
      if (write && init?.method && init.method !== "GET") return write(url, init);
      if (url.endsWith("/models/ff-api")) {
        const ff = config && card(config, "writing").slots.find((slot) => slot.vendor === "ff-api");
        return json({
          revision: 0,
          baseUrl: FF_API_BASE_URL,
          keyConfigured: Boolean(ff?.vendorKeyConfigured),
          models: ff?.models ?? [],
          status: ff?.models.length ? "listed" : "not_synced",
          message: null,
          syncedAt: null,
        });
      }
      return json(config ?? view());
    }),
  );
}

function expectFeatureSelected(label: string) {
  expect(within(currentCard()).getByText(label)).toBeTruthy();
}

function currentCard() {
  const selected = screen
    .getAllByRole("row")
    .find((el) => el.getAttribute("aria-current") === "true");
  expect(selected).toBeDefined();
  return selected!;
}

async function openEditor(feature?: string) {
  await screen.findByRole("table", { name: "功能绑定" });
  const button = feature
    ? screen.getByRole("button", { name: `配置${feature}` })
    : within(currentCard()).getByRole("button");
  fireEvent.click(button);
  return within(screen.getByRole("dialog"));
}

function liveWritingView() {
  return view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    writing.live = {
      source: "legacy",
      vendor: "deepseek",
      vendorLabel: "DeepSeek",
      model: "deepseek-flash",
      modelLabel: "DeepSeek Flash",
      version: null,
    };
  });
}

it("shows a loading state with no primary actions while the session is unread", () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  render(<FeatureConfig />);
  expect(screen.getByRole("heading", { name: "正在加载配置" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "AI 大模型" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "检测连接" })).toBeNull();
  expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
  expect(screen.queryByRole("button", { name: "配置编剧" })).toBeNull();
});

it("shows the no-permission state to a creator and does not request configuration", async () => {
  install({ enabled: true, authenticated: true, role: "creator", username: "creator-a" });
  render(<FeatureConfig />);
  expect(await screen.findByRole("heading", { name: "没有配置权限" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "返回创作中心" }).getAttribute("href")).toBe("/studio");
  expect(screen.queryByLabelText("API Key")).toBeNull();
  expect(screen.queryByText("••••••••")).toBeNull();
  expect(calls.some((call) => call.url.includes("/admin/features"))).toBe(false);
  expect(calls.some((call) => call.url.endsWith("/auto-runs/options"))).toBe(false);
});

it("offers only connected channels, requires a deliberate choice, and keeps video closed", async () => {
  window.history.replaceState(null, "", "/admin/features?feature=writing");
  install(operatorSession(), view());
  render(<FeatureConfig />);
  const editor = await openEditor();
  expectFeatureSelected("编剧");
  expect(within(currentCard()).getByText("待配置")).toBeTruthy();
  const vendor = editor.getByLabelText("调用渠道");
  expect((vendor as HTMLSelectElement).value).toBe("");
  const model = () => editor.getByRole("combobox", { name: "模型" }) as HTMLButtonElement;
  expect(model().disabled).toBe(true);
  fireEvent.change(vendor, { target: { value: "deepseek" } });
  expect(model().textContent).toBe("请选择模型");
  fireEvent.click(model());
  expect(
    editor.getByRole("option", {
      name: FEATURE_CAPABILITIES.writing.find(({ vendor }) => vendor === "deepseek")!.models[0]!
        .label,
    }),
  ).toBeTruthy();
  fireEvent.click(editor.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("row", { name: /镜头视频/ })).toBeNull();
  expect(screen.queryByText("暂未开放")).toBeNull();
  expect(screen.getAllByRole("rowheader")).toHaveLength(1);
});

it("selects live writing when the feature query is absent", async () => {
  install(operatorSession(), liveWritingView());
  render(<FeatureConfig />);
  expect(await screen.findByRole("table", { name: "功能绑定" })).toBeTruthy();
  expect(within(currentCard()).getByText("DeepSeek 官方直连")).toBeTruthy();
  expect(within(currentCard()).getByText("deepseek-flash")).toBeTruthy();
  expect(within(currentCard()).getByText("已启用")).toBeTruthy();
  expect(screen.queryByText("暂无草稿")).toBeNull();
  expectFeatureSelected("编剧");
  expect(window.location.pathname).toBe("/admin/features");
  expect(window.location.search).toBe("");
});

it("links the missing DeepSeek credential to the dedicated channel instead of accepting a second key", async () => {
  window.history.replaceState(null, "", "/admin/features?feature=writing&vendor=deepseek");
  install(operatorSession(), view());
  render(<FeatureConfig />);
  const editor = await openEditor();
  fireEvent.click(editor.getByRole("combobox", { name: "模型" }));
  fireEvent.click(editor.getByRole("option", { name: /DeepSeek-V4.1-Flash/ }));
  expect(editor.queryByLabelText("API Key")).toBeNull();
  expect(editor.getByRole("link", { name: "配置密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models/deepseek",
  );
  expect(screen.getByRole("link", { name: "渠道与密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models",
  );
  expect((editor.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
});

it("shows a fresh storage rejection if readiness changed after the page loaded", async () => {
  const config = ffView();
  const slot = card(config, "writing").slots.find((item) => item.vendor === "ff-api")!;
  Object.assign(slot, {
    model: ffModel,
    keyConfigured: true,
    draftStatus: "passed",
    testToken: "tt_fixture_passed",
  });
  window.history.replaceState(null, "", "/admin/features?feature=writing&vendor=ff-api");
  install(operatorSession(), config, () =>
    json({ error: { code: "FEATURE_WRITING_STORAGE_UNAVAILABLE" } }, 503),
  );
  render(<FeatureConfig />);
  const editor = await openEditor();
  fireEvent.click(editor.getByRole("button", { name: "确认启用" }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "确认启用" })).getByRole("button", {
      name: "确认启用",
    }),
  );
  await editor.findByText("编剧存储尚未就绪，请联系运维");
  expect((editor.getByRole("button", { name: "确认启用" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(within(currentCard()).getByText("DeepSeek 官方直连")).toBeTruthy();
  expect(calls.filter(({ url }) => url.endsWith("/enable"))).toHaveLength(1);
});

it.each([
  "feature=storyboard",
  "feature=voice&vendor=minimax",
  "feature=writing&vendor=bailian&model=qwen4-max",
])(
  "ignores a retired deep link and never offers archived bindings or drafts (%s)",
  async (query) => {
    window.history.replaceState(null, "", "/admin/features?" + query);
    const config = view();
    const writing = card(config, "writing");
    config.features.push({ ...writing, feature: "voice" }, { ...writing, feature: "storyboard" });
    writing.canRollback = true;
    writing.live = {
      source: "enabled",
      vendor: "bailian",
      vendorLabel: "阿里云百炼",
      model: "qwen4-max",
      modelLabel: "Qwen4-Max",
      version: "ver_old",
    };
    writing.slots.unshift({
      vendor: "openai",
      label: "OpenAI",
      connected: true,
      gap: null,
      keyConfigured: true,
      model: "legacy",
      models: [{ id: "legacy", label: "legacy" }],
      draftStatus: "passed",
      testToken: "old_receipt",
      failureMessage: null,
    });
    install(operatorSession(), config);
    render(<FeatureConfig />);
    await screen.findByRole("table", { name: "功能绑定" });
    expectFeatureSelected("编剧");
    expect(screen.getAllByRole("rowheader")).toHaveLength(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(currentCard()).getByText("待配置")).toBeTruthy();
    const editor = await openEditor();
    const select = editor.getByLabelText("调用渠道") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(Array.from(select.options, (option) => option.value).sort()).toEqual([
      "",
      "deepseek",
      "ff-api",
    ]);
    expect(document.body.textContent).not.toMatch(
      /阿里云|百炼|qwen|OpenAI|MiniMax|Anthropic|回退到上一配置|检测通过|生图配置|配音配置/i,
    );
    expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
  },
);

it("offers retry rather than a loading loop or an empty editor when no active slots are returned", async () => {
  const config = view();
  card(config, "writing").slots = [];
  install(operatorSession(), config);
  render(<FeatureConfig />);
  await screen.findByRole("heading", { name: "配置读取失败" });
  expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "配置编剧" })).toBeNull();
});

it("can restore a surviving previous channel only on explicit confirmation from a filtered API", async () => {
  const config = view();
  const writing = card(config, "writing");
  writing.canRollback = true;
  install(operatorSession(), config, () => json(liveWritingView()));
  render(<FeatureConfig />);
  const editor = await openEditor();
  expect(calls.some(({ url }) => url.endsWith("/rollback"))).toBe(false);
  fireEvent.click(editor.getByRole("button", { name: "回退到上一配置版本" }));
  await screen.findByText("已启用");
  const rollbacks = calls.filter(({ url }) => url.endsWith("/rollback"));
  expect(rollbacks).toHaveLength(1);
  expect(rollbacks[0]?.url).toBe("/api/v1/admin/features/writing/rollback");
  expect(JSON.parse(String(rollbacks[0]?.init?.body))).toEqual({
    expectedRevision: config.revision,
  });
});

it("defaults to writing when no feature is live and the query is absent", async () => {
  install(operatorSession(), view());
  render(<FeatureConfig />);
  expect(await screen.findByRole("button", { name: "配置编剧" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "AI 大模型" })).toBeTruthy();
  expect(within(currentCard()).getByText("待配置")).toBeTruthy();
  const tabs = within(screen.getByRole("navigation", { name: "模型管理" }));
  expect(tabs.getByRole("link", { current: "page" }).textContent).toBe("功能配置");
  expect(tabs.getByRole("link", { name: "渠道与密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models",
  );
  expect(screen.queryByRole("link", { name: "管理渠道" })).toBeNull();
  expectFeatureSelected("编剧");
  expect(window.location.search).toBe("");
});

it("cancels a test without calling the vendor and shows the selected credential scope", async () => {
  window.history.replaceState(null, "", "/admin/features?feature=writing");
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    writing.live = {
      source: "enabled",
      vendor: "deepseek",
      vendorLabel: "DeepSeek",
      model: "deepseek-v4-pro",
      modelLabel: "DeepSeek V4 Pro",
      version: "ver_live",
    };
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "saved";
    deepseek.model = "deepseek-v4-pro";
  });
  install(operatorSession(), config);
  render(<FeatureConfig />);
  const draft = await openEditor();
  expect(draft.getByText("草稿已保存 · 待验证")).toBeTruthy();
  const probe = draft.getByRole("button", { name: "验证草稿" });
  probe.focus();
  fireEvent.click(probe);
  const confirmation = within(screen.getByRole("dialog", { name: "验证草稿" }));
  expect(confirmation.getByText(FEATURE_PROBE_COST_NOTE)).toBeTruthy();
  expect(document.activeElement).toBe(confirmation.getByRole("button", { name: "取消" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "验证草稿" })).toBeNull();
  expect(document.activeElement).toBe(probe);
  expect(calls.some((call) => call.url.includes("/test"))).toBe(false);
  expect(draft.getByRole("link", { name: "管理密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models/deepseek",
  );
  fireEvent.change(draft.getByLabelText("调用渠道"), { target: { value: "ff-api" } });
  expect(draft.queryByLabelText("已保存密钥")).toBeNull();
  expect(draft.getByRole("link", { name: "配置密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models/ff-api",
  );
  expect(draft.queryByLabelText("API Key")).toBeNull();
  expect(JSON.stringify(calls)).not.toContain(SECRET);
});

it("sends confirmCost only after the operator confirms, and keeps a failed draft", async () => {
  window.history.replaceState(null, "", "/admin/features?feature=writing");
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "saved";
    deepseek.model = "deepseek-v4-pro";
  });
  const failed = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "failed";
    deepseek.failureMessage = "测试没有通过，草稿已保留，可以重试。";
    deepseek.model = "deepseek-v4-pro";
  });
  install(operatorSession(), config, () =>
    json({ view: failed, probe: { ok: false, message: "测试没有通过，草稿已保留，可以重试。" } }),
  );
  render(<FeatureConfig />);
  const editor = await openEditor();
  fireEvent.click(editor.getByRole("button", { name: "验证草稿" }));
  expect(calls.filter((call) => call.url.endsWith("/test"))).toHaveLength(0);
  const confirm = screen.getByRole("button", { name: "确认验证" });
  act(() => {
    fireEvent.click(confirm);
    fireEvent.click(confirm);
  });
  const draft = within(await screen.findByRole("dialog", { name: "编剧配置" }));
  expect(await draft.findByText("检测失败")).toBeTruthy();
  expect(draft.getByRole("status").dataset.outcome).toBe("failed");
  expect(calls.filter((call) => call.url.endsWith("/test"))).toHaveLength(1);
  expect(screen.getByText("测试没有通过，草稿已保留，可以重试。")).toBeTruthy();
  const testCall = calls.find((call) => call.url.includes("/test"));
  expect(testCall?.init?.method).toBe("POST");
  expect(JSON.parse(String(testCall?.init?.body))).toMatchObject({
    confirmCost: true,
    vendor: "deepseek",
  });
  expect(JSON.stringify(testCall)).not.toContain("apiKey");
});

it("does not treat a passed draft as enabled until it matches the live config", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    writing.live = {
      source: "enabled",
      vendor: "deepseek",
      vendorLabel: "DeepSeek",
      model: "deepseek-flash",
      modelLabel: "DeepSeek Flash",
      version: "ver_live",
    };
    const ff = ffSlot(next);
    ff.models = [{ id: ffModel, label: ffModel }];
    ff.keyConfigured = true;
    ff.draftStatus = "passed";
    ff.testToken = "tt_passed-token";
    ff.model = ffModel;
  });
  install(operatorSession(), config);
  render(<FeatureConfig />);
  await screen.findByRole("table", { name: "功能绑定" });
  expect(within(currentCard()).getByText("DeepSeek 官方直连")).toBeTruthy();
  const editor = await openEditor();
  expect(editor.getByText("检测通过")).toBeTruthy();
  expect(editor.getByRole("status").dataset.outcome).toBe("passed");
  expect(editor.getByRole("button", { name: "确认启用" })).toBeTruthy();
  expect(screen.queryByText("本次变更仅对本功能的新任务生效。")).toBeNull();
});

it("lets a rotated key on the live vendor and model be enabled once it passes", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    writing.live = {
      source: "enabled",
      vendor: "deepseek",
      vendorLabel: "DeepSeek",
      model: "deepseek-flash",
      modelLabel: "DeepSeek Flash",
      version: "ver_live",
    };
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "passed";
    deepseek.testToken = "tt_rotated-token";
    deepseek.model = "deepseek-flash";
    deepseek.isLive = false;
  });
  const enabled = structuredClone(config);
  enabled.revision++;
  const enabledCard = card(enabled, "writing");
  enabledCard.slots.find(({ vendor }) => vendor === "deepseek")!.isLive = true;
  enabledCard.canRollback = true;
  const rolledBack = liveWritingView();
  rolledBack.revision = enabled.revision + 1;
  install(operatorSession(), config, (url) =>
    json(url.endsWith("/rollback") ? rolledBack : enabled),
  );
  render(<FeatureConfig />);
  const draft = await openEditor();
  expect(draft.getByText("检测通过")).toBeTruthy();
  fireEvent.click(draft.getByRole("button", { name: "确认启用" }));
  let confirmation = within(screen.getByRole("dialog", { name: "确认启用" }));
  expect(confirmation.getByText(/新的「AI 一键创作」任务/)).toBeTruthy();
  fireEvent.click(confirmation.getByRole("button", { name: "取消" }));
  expect(calls.some(({ url }) => url.endsWith("/enable"))).toBe(false);
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "编剧配置" })).getByRole("button", {
      name: "确认启用",
    }),
  );
  confirmation = within(screen.getByRole("dialog", { name: "确认启用" }));
  fireEvent.click(confirmation.getByRole("button", { name: "确认启用" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const reopened = await openEditor();
  const rollback = reopened.getByRole("button", { name: "回退到上一配置版本" });
  const enableCalls = calls.filter(({ url }) => url.endsWith("/writing/enable"));
  expect(enableCalls).toHaveLength(1);
  expect(JSON.parse(String(enableCalls[0]!.init?.body))).toMatchObject({
    expectedRevision: config.revision,
    vendor: "deepseek",
    testToken: "tt_rotated-token",
  });
  fireEvent.click(rollback);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "回退到上一配置版本" })).toBeNull(),
  );
  const rollbackCalls = calls.filter(({ url }) => url.endsWith("/writing/rollback"));
  expect(rollbackCalls).toHaveLength(1);
  expect(JSON.parse(String(rollbackCalls[0]!.init?.body))).toEqual({
    expectedRevision: enabled.revision,
  });
});

it("shows the saved failure only in the drawer for the vendor with the pending draft", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "failed";
    deepseek.failureMessage = "供应商拒绝了这次检测。";
    deepseek.model = "deepseek-flash";
  });
  install(operatorSession(), config);
  render(<FeatureConfig />);
  await screen.findByRole("table", { name: "功能绑定" });
  expect(screen.queryByRole("heading", { name: "配置变更" })).toBeNull();
  expect(screen.queryByRole("button", { name: /验证草稿|检测连接/ })).toBeNull();
  expect(screen.queryByText("检测失败")).toBeNull();
  expect(screen.queryByText("供应商拒绝了这次检测。")).toBeNull();
  const draft = await openEditor();
  expect((draft.getByLabelText("调用渠道") as HTMLSelectElement).value).toBe("deepseek");
  expect(draft.getByText("检测失败")).toBeTruthy();
  expect(draft.getByText("供应商拒绝了这次检测。")).toBeTruthy();
  expect(screen.queryByText("演示")).toBeNull();
  expect(document.body.textContent).not.toMatch(/演示|模拟/);
});

it("hides a saved result while editing and restores it when discarded key edits are reopened", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.keyConfigured = true;
    deepseek.draftStatus = "passed";
    deepseek.testToken = "tt_passed-token";
    deepseek.vendorKeyConfigured = true;
    deepseek.vendorKeyChanged = true;
    deepseek.model = "deepseek-flash";
  });
  install(operatorSession(), config);
  render(<FeatureConfig />);
  let drawer = await openEditor();
  expect(drawer.getByText("检测通过")).toBeTruthy();
  expect((drawer.getByRole("button", { name: "确认启用" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  fireEvent.click(drawer.getByRole("checkbox", { name: /使用渠道最新密钥/ }));
  expect(drawer.queryByText("检测通过")).toBeNull();
  expect(drawer.queryByRole("button", { name: "确认启用" })).toBeNull();
  fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("检测通过")).toBeNull();
  expect(screen.queryByDisplayValue(SECRET)).toBeNull();

  drawer = await openEditor();
  expect(drawer.getByText("检测通过")).toBeTruthy();
  expect((drawer.getByRole("button", { name: "确认启用" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect(drawer.getByLabelText("已保存密钥")).toBeTruthy();
  expect(drawer.queryByLabelText("API Key")).toBeNull();
  expect(calls.filter((call) => call.init?.method && call.init.method !== "GET")).toHaveLength(0);
});

it("binds a vendor-saved DeepSeek credential and lists both official writing models", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    writing.firstTime = false;
    const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
    deepseek.vendorKeyConfigured = true;
    deepseek.model = null;
  });
  install(operatorSession(), config, (url, init) => {
    expect(url).toContain("/features/writing/draft");
    const body = JSON.parse(String(init?.body)) as {
      vendor: string;
      model: string;
      secretAction: string;
      apiKey?: string;
    };
    expect(body).toMatchObject({
      vendor: "deepseek",
      model: "deepseek-v4-pro",
      secretAction: "bind_vendor",
    });
    expect(body).not.toHaveProperty("apiKey");
    const saved = view((next) => {
      const writing = card(next, "writing");
      writing.firstTime = false;
      const deepseek = writing.slots.find((item) => item.vendor === "deepseek")!;
      deepseek.vendorKeyConfigured = true;
      deepseek.keyConfigured = true;
      deepseek.draftStatus = "saved";
      deepseek.model = "deepseek-v4-pro";
    });
    return json(saved);
  });
  window.history.replaceState(null, "", "/admin/features?feature=writing");
  render(<FeatureConfig />);
  fireEvent.click(await screen.findByRole("button", { name: "配置编剧" }));
  const drawer = await screen.findByRole("dialog", { name: "编剧配置" });
  fireEvent.change(within(drawer).getByLabelText("调用渠道"), { target: { value: "deepseek" } });
  const picker = within(drawer).getByRole("combobox", { name: "模型" });
  expect(picker.textContent).toBe("请选择模型");
  fireEvent.click(picker);
  expect(within(drawer).getByRole("option", { name: /DeepSeek-V4.1-Flash-1017/ })).toBeTruthy();
  fireEvent.click(within(drawer).getByRole("option", { name: /DeepSeek-V4-Pro-0813/ }));
  expect(within(drawer).getByLabelText("已保存密钥")).toBeTruthy();
  expect(within(drawer).queryByLabelText("API Key")).toBeNull();
  expect(within(drawer).getByRole("link", { name: "管理密钥" }).getAttribute("href")).toBe(
    "/admin/ai-models/deepseek",
  );
  fireEvent.click(within(drawer).getByRole("button", { name: "保存草稿" }));
  expect(await within(drawer).findByText("草稿已保存 · 待验证")).toBeTruthy();
  expect(within(drawer).getByRole("button", { name: "验证草稿" })).toBeTruthy();
  expect(calls.some(({ url }) => url.endsWith("/test") || url.endsWith("/enable"))).toBe(false);
  expect(JSON.stringify(calls.map((call) => call.init?.body))).not.toContain(SECRET);
});

it("keeps a retired draft ID and requires a new model after every vendor change", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    const saved = writing.slots.find((item) => item.vendor === "deepseek")!;
    Object.assign(saved, {
      model: "old-model",
      keyConfigured: true,
      draftStatus: "passed",
      testToken: "tt_previous-token",
    });
    const other = writing.slots.find((item) => item.vendor === "ff-api")!;
    Object.assign(other, {
      model: ffModel,
      models: [{ id: ffModel, label: ffModel }],
      keyConfigured: true,
      draftStatus: "passed",
      testToken: "tt_other-token",
    });
  });
  install(operatorSession(), config);
  window.history.replaceState(null, "", "/admin/features?feature=writing&vendor=deepseek");
  render(<FeatureConfig />);
  const editor = await openEditor();
  expect(editor.queryByRole("button", { name: "确认启用" })).toBeNull();
  expect(editor.queryByText("检测通过")).toBeNull();
  const model = () => editor.getByRole("combobox", { name: "模型" });
  const vendor = editor.getByLabelText("调用渠道");
  expect(model().textContent).toBe("old-model");
  expect(editor.getByText("当前列表不可用")).toBeTruthy();
  expect((editor.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.change(vendor, { target: { value: "ff-api" } });
  expect(model().textContent).toBe("请选择模型");
  fireEvent.click(model());
  expect(
    within(editor.getByRole("listbox")).queryByRole("option", { name: /deepseek/i }),
  ).toBeNull();
  fireEvent.click(editor.getByRole("option", { name: ffModel }));
  expect(editor.queryByText("检测通过")).toBeNull();
  expect(editor.queryByRole("button", { name: "确认启用" })).toBeNull();
  expect((editor.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  fireEvent.change(vendor, { target: { value: "deepseek" } });
  expect(model().textContent).toBe("请选择模型");
  expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
});

it("keeps a new vendor selection when the previous probe finishes and never enables a timeout", async () => {
  const config = view((next) => {
    const writing = card(next, "writing");
    const saved = writing.slots.find((item) => item.vendor === "deepseek")!;
    Object.assign(saved, { model: "deepseek-v4-pro", keyConfigured: true, draftStatus: "saved" });
  });
  const timedOut = structuredClone(config);
  timedOut.revision++;
  Object.assign(
    card(timedOut, "writing").slots.find(({ vendor }) => vendor === "deepseek")!,
    {
      draftStatus: "unknown",
      failureMessage: "请求超时，请核对供应商调用记录。",
    },
  );
  let finish!: (response: Response) => void;
  install(
    operatorSession(),
    config,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(<FeatureConfig />);
  const initial = await openEditor();
  fireEvent.click(initial.getByRole("button", { name: "验证草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "确认验证" }));
  const editor = within(screen.getByRole("dialog", { name: "编剧配置" }));
  fireEvent.change(editor.getByLabelText("调用渠道"), { target: { value: "ff-api" } });
  await act(async () => {
    finish(json({ view: timedOut, probe: { ok: false, outcome: "unknown", message: "超时" } }));
  });
  expect((editor.getByLabelText("调用渠道") as HTMLSelectElement).value).toBe("ff-api");
  expect(editor.getByRole("combobox", { name: "模型" }).textContent).toBe("请选择模型");
  expect(editor.queryByText("结果未知")).toBeNull();
  fireEvent.click(editor.getByRole("button", { name: "关闭" }));
  const saved = await openEditor();
  expect(saved.getByText("结果未知")).toBeTruthy();
  expect(saved.getByRole("status").dataset.outcome).toBe("unknown");
  expect(screen.queryByText("检测失败")).toBeNull();
  expect(screen.queryByRole("button", { name: "确认启用" })).toBeNull();
  expect(calls.filter(({ url }) => url.endsWith("/test"))).toHaveLength(1);
});
const ffModel = "openai/writing-model-v2";

function ffSlot(config: FeatureConfigView) {
  return card(config, "writing").slots.find(({ vendor }) => vendor === "ff-api")!;
}
function ffView() {
  const config = liveWritingView();
  Object.assign(ffSlot(config), {
    vendorKeyConfigured: true,
    models: [{ id: ffModel, label: ffModel }],
  });
  return config;
}

it("uses a catalog ID unchanged for the FF draft and requires separate cost and activation confirmations", async () => {
  const config = ffView();
  const slot = ffSlot(config);
  install(operatorSession(), config, (url) => {
    config.revision++;
    if (url.endsWith("/draft")) {
      Object.assign(slot, { model: ffModel, keyConfigured: true, draftStatus: "saved" });
      return json(config);
    }
    if (url.endsWith("/test")) {
      Object.assign(slot, { draftStatus: "passed", testToken: "token_ff_fixture123" });
      return json({ view: config, probe: { ok: true, message: "检测通过" } });
    }
    if (url.endsWith("/enable")) {
      slot.isLive = true;
      card(config, "writing").live = {
        source: "enabled",
        vendor: slot.vendor,
        vendorLabel: slot.label,
        model: ffModel,
        modelLabel: ffModel,
        version: "enabled",
      };
      return json(config);
    }
    throw new Error("unexpected write");
  });
  window.history.replaceState(
    null,
    "",
    "/admin/features?feature=writing&vendor=ff-api&model=" + encodeURIComponent(ffModel),
  );
  render(<FeatureConfig />);
  await screen.findByRole("dialog", { name: "编剧配置" });
  expect(screen.queryByRole("region", { name: "FF API 接入" })).toBeNull();
  expect(calls.some(({ url }) => url.endsWith("/models/ff-api"))).toBe(false);
  const writes = () => calls.filter(({ init }) => init?.method && init.method !== "GET");
  const drawer = within(screen.getByRole("dialog", { name: "编剧配置" }));
  expect((drawer.getByLabelText("调用渠道") as HTMLSelectElement).value).toBe("ff-api");
  expect(drawer.getByRole("combobox", { name: "模型" }).textContent).toBe(ffModel);
  expect(drawer.queryByLabelText("API Key")).toBeNull();
  expect(drawer.getAllByText(ffModel)).toHaveLength(1);
  expect(drawer.getByText("使用 FF API 通用密钥")).toBeTruthy();
  expect(writes()).toHaveLength(0);
  fireEvent.click(drawer.getByRole("button", { name: "保存草稿" }));
  const verify = await drawer.findByRole("button", { name: "验证草稿" });
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.url).toBe("/api/v1/admin/features/writing/draft");
  expect(JSON.parse(String(writes()[0]?.init?.body))).toEqual({
    expectedRevision: 4,
    vendor: "ff-api",
    model: ffModel,
    secretAction: "bind_vendor",
  });
  const current = within(currentCard());
  expect(current.getByText("deepseek-flash")).toBeTruthy();
  expect(current.getByText("有草稿")).toBeTruthy();
  fireEvent.click(verify);
  expect(screen.getByText(FEATURE_PROBE_COST_NOTE)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(writes()).toHaveLength(1);
  fireEvent.click(verify);
  const confirm = screen.getByRole("button", { name: "确认验证" });
  act(() => {
    fireEvent.click(confirm);
    fireEvent.click(confirm);
  });
  expect(await drawer.findByText("检测通过")).toBeTruthy();
  expect(writes()).toHaveLength(2);
  expect(JSON.parse(String(writes()[1]?.init?.body))).toEqual({
    expectedRevision: 5,
    vendor: "ff-api",
    confirmCost: true,
  });
  expect(current.getByText("deepseek-flash")).toBeTruthy();
  fireEvent.click(drawer.getByRole("button", { name: "确认启用" }));
  expect(writes()).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "确认启用" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes()).toHaveLength(3);
  expect(JSON.parse(String(writes()[2]?.init?.body))).toEqual({
    expectedRevision: 6,
    vendor: "ff-api",
    testToken: "token_ff_fixture123",
  });
  expect(current.getByText(ffModel)).toBeTruthy();
  expect(current.getByText("FF API · 通用")).toBeTruthy();
  expect(current.getByText("已启用")).toBeTruthy();
  expect(current.queryByText("有草稿")).toBeNull();
});

it("accepts a catalog deep link without saving, and drops the chosen model when the channel changes", async () => {
  window.history.replaceState(
    null,
    "",
    "/admin/features?feature=writing&vendor=ff-api&model=" + encodeURIComponent(ffModel),
  );
  install(operatorSession(), ffView());
  render(<FeatureConfig />);
  const drawer = within(await screen.findByRole("dialog", { name: "编剧配置" }));
  const model = () => drawer.getByRole("combobox", { name: "模型" });
  expect(model().textContent).toBe(ffModel);
  fireEvent.change(drawer.getByLabelText("调用渠道"), { target: { value: "deepseek" } });
  expect(model().textContent).toBe("请选择模型");
  expect(window.location.search).toBe("?feature=writing&vendor=deepseek");
  fireEvent.change(drawer.getByLabelText("调用渠道"), { target: { value: "ff-api" } });
  expect(model().textContent).toBe("请选择模型");
  fireEvent.click(model());
  expect(
    within(drawer.getByRole("listbox"))
      .getAllByRole("option")
      .map((e) => e.textContent),
  ).toEqual([ffModel]);
  expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
});

it("refreshes the binding after FF catalog sync and prevents probing or enabling a removed model", async () => {
  const config = ffView();
  const slot = ffSlot(config);
  Object.assign(slot, {
    model: ffModel,
    keyConfigured: true,
    draftStatus: "passed",
    testToken: "token_initial",
  });
  install(operatorSession(), config, () => {
    config.revision++;
    Object.assign(slot, { models: [], testToken: null, draftStatus: "saved" });
    return json({
      revision: 1,
      baseUrl: FF_API_BASE_URL,
      keyConfigured: true,
      models: [],
      status: "listed",
      message: null,
      syncedAt: "2026-12-05T00:00:00Z",
    });
  });
  const settings = render(<AiModelVendorSettings vendorId="ff-api" />);
  const sync = await screen.findByRole("button", { name: "同步模型" });
  await act(async () => {
    fireEvent.click(sync);
  });
  settings.unmount();
  render(<FeatureConfig />);
  const drawer = await openEditor("编剧");
  expect(drawer.getByRole("combobox", { name: "模型" }).textContent).toBe(ffModel);
  expect(drawer.getByText("当前列表不可用")).toBeTruthy();
  expect(drawer.queryByText("检测通过")).toBeNull();
  expect(drawer.queryByRole("button", { name: "确认启用" })).toBeNull();
  expect(drawer.queryByRole("button", { name: "验证草稿" })).toBeNull();
  expect((drawer.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(within(currentCard()).getByText("deepseek-flash")).toBeTruthy();
  expect(
    calls.filter(({ init }) => init?.method && init.method !== "GET").map((c) => c.url),
  ).toEqual(["/api/v1/admin/models/ff-api/sync"]);
});

it("does not allow a passed FF draft to activate without writing storage", async () => {
  const config = ffView();
  const reason = "编剧存储尚未就绪，请联系运维";
  Object.assign(ffSlot(config), {
    model: ffModel,
    keyConfigured: true,
    draftStatus: "passed",
    testToken: "token_passed",
    enableBlockReason: reason,
  });
  install(operatorSession(), config);
  render(<FeatureConfig />);
  const drawer = await openEditor("编剧");
  const enable = drawer.getByRole("button", {
    name: "确认启用",
    description: reason,
  }) as HTMLButtonElement;
  expect(enable.disabled).toBe(true);
  fireEvent.click(enable);
  expect(within(currentCard()).getByText("deepseek-flash")).toBeTruthy();
  expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
});

it("disables draft verification when the server reports no runtime probe", async () => {
  const config = view();
  const reason = "编剧草稿验证尚未接入。";
  Object.assign(
    card(config, "writing").slots.find(({ vendor }) => vendor === "deepseek")!,
    {
      model: "deepseek-flash",
      vendorKeyConfigured: true,
      keyConfigured: true,
      draftStatus: "saved",
      probeBlockReason: reason,
    },
  );
  install(operatorSession(), config);
  render(<FeatureConfig />);
  const drawer = await openEditor("编剧");
  const verify = drawer.getByRole("button", {
    name: "验证草稿",
    description: reason,
  }) as HTMLButtonElement;
  expect(verify.disabled).toBe(true);
  fireEvent.click(verify);
  expect(screen.queryByRole("dialog", { name: "验证草稿" })).toBeNull();
  expect(calls.filter(({ init }) => init?.method && init.method !== "GET")).toHaveLength(0);
});

it.each([false, true])(
  "retains a legacy per-feature credential until the new channel key is explicitly selected (%s)",
  async (replace) => {
    const config = liveWritingView();
    const deepseek = card(config, "writing").slots.find((slot) => slot.vendor === "deepseek")!;
    Object.assign(deepseek, {
      model: "deepseek-flash",
      keyConfigured: true,
      vendorKeyConfigured: true,
      vendorKeyChanged: true,
      draftStatus: "passed",
      testToken: "legacy_key_token",
      isLive: true,
    });
    install(operatorSession(), config, () => {
      Object.assign(deepseek, {
        model: "deepseek-v4-pro",
        draftStatus: "saved",
        testToken: null,
        isLive: false,
      });
      return json(config);
    });
    render(<FeatureConfig />);
    const drawer = await openEditor("编剧");
    const select = drawer.getByRole("checkbox", { name: /使用渠道最新密钥/ }) as HTMLInputElement;
    expect(select.checked).toBe(false);
    if (replace) fireEvent.click(select);
    fireEvent.click(drawer.getByRole("combobox", { name: "模型" }));
    fireEvent.click(drawer.getByRole("option", { name: /V4-Pro/ }));
    fireEvent.click(drawer.getByRole("button", { name: "保存草稿" }));
    await drawer.findByText("草稿已保存 · 待验证");
    const post = calls.filter(({ init }) => init?.method && init.method !== "GET");
    expect(post).toHaveLength(1);
    expect(JSON.parse(String(post[0]?.init?.body))).toEqual({
      expectedRevision: 4,
      vendor: "deepseek",
      model: "deepseek-v4-pro",
      secretAction: replace ? "bind_vendor" : "keep",
    });
    expect(within(currentCard()).getByText("deepseek-flash")).toBeTruthy();
  },
);

it("keeps the enabled FF ID visible when its credential can no longer access the model", async () => {
  const config = ffView();
  const writing = card(config, "writing");
  writing.live = {
    source: "enabled",
    vendor: "ff-api",
    vendorLabel: "FF API",
    model: "retired/ff",
    modelLabel: "retired/ff",
    version: "prior-version",
    modelUnavailable: true,
  };
  install(operatorSession(), config);
  render(<FeatureConfig />);
  await screen.findByRole("table", { name: "功能绑定" });
  const row = within(currentCard());
  expect(row.getByText("retired/ff")).toBeTruthy();
  expect(row.getByText("当前列表不可用").dataset.state).toBe("unavailable");
  expect(row.queryByText("已启用")).toBeNull();
  const drawer = await openEditor("编剧");
  expect(drawer.getByText(/请选择新模型，验证后启用/)).toBeTruthy();
  expect(drawer.getByText("当前列表不可用")).toBeTruthy();
  fireEvent.click(drawer.getByRole("combobox", { name: "模型" }));
  fireEvent.click(drawer.getByRole("option", { name: ffModel }));
  expect((drawer.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect(row.getByText("retired/ff")).toBeTruthy();
});

it("reloads bindings after returning from channel settings through the back-forward cache", async () => {
  install(operatorSession(), ffView());
  render(<FeatureConfig />);
  await screen.findByRole("table", { name: "功能绑定" });
  const reads = () => calls.filter(({ url }) => url.endsWith("/admin/features")).length;
  expect(reads()).toBe(1);
  await act(async () => {
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  });
  expect(reads()).toBe(2);
  expect(calls.some(({ url }) => url.endsWith("/models/ff-api"))).toBe(false);
});
