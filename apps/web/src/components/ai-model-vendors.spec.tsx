// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  WRITING_MODEL_CHANNELS,
  type AdminVendorKey,
  type AdminVendorView,
} from "@ai-drama/contracts";
import { AiModelCatalog, AiModelVendorSettings } from "./ai-model-vendors";

const CSRF = "c".repeat(43);
const session = { enabled: true, authenticated: true, role: "operator" };
function view(vendor: AdminVendorKey, options: Partial<AdminVendorView> = {}): AdminVendorView {
  const channel = WRITING_MODEL_CHANNELS[vendor];
  return {
    vendor,
    channel: channel.id,
    model: null,
    models: channel.models,
    keyConfigured: false,
    revision: 2,
    ...options,
  };
}
type Request = (url: string, init?: RequestInit) => Response | Promise<Response>;
function install(request: Request) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) =>
    url.endsWith("/auth/session") ? Response.json(session) : request(url, init),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const edit = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "编辑设置" }));
  return within(screen.getByRole("dialog", { name: "编辑设置" }));
};

beforeEach(() => {
  document.cookie = `ads_csrf=${CSRF}; Path=/`;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
});

it("loads local channel settings and shows the saved model even before a key is bound", async () => {
  const rows = (Object.keys(WRITING_MODEL_CHANNELS) as AdminVendorKey[]).map((key) => view(key));
  rows.find((v) => v.vendor === "openai")!.model = "gpt-6-luna";
  const fetch = install((url) => {
    if (url.endsWith("ff-api")) return Response.json({baseUrl: "https://api.playhubs.cn/v1",
      revision: 0, keyConfigured: false, models: [], status: "not_synced"});
    if (url.endsWith("minimax")) return Response.json({revision: 0, keyConfigured: false});
    expect(url).toBe("/api/v1/admin/models/vendors");
    return Response.json(rows);
  });
  render(<AiModelCatalog />);
  expect(await screen.findByText("默认模型 · GPT-6 Luna")).toBeTruthy();
  const tabs = within(screen.getByRole("navigation", { name: "模型管理" }));
  expect(screen.getByRole("heading", { name: "AI 大模型" })).toBeTruthy();
  expect(tabs.getByRole("link", { current: "page" }).textContent).toBe("渠道与密钥");
  expect(tabs.getByRole("link", { name: "功能配置" }).getAttribute("href")).toBe("/admin/features");
  const list = within(screen.getByRole("region", {name: "渠道与密钥"}));
  expect(list.getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(
    ["ff-api", "deepseek", "openai", "bailian", "minimax"].map(id => "/admin/ai-models/" + id));
  expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "GET", "GET"]);
});

it.each([{ keyConfigured: true }, { model: "saved-legacy-model" }])("retains the unbound channel when it has settings %j", async saved => {
  install(url => url.endsWith("/vendors")
    ? Response.json([view("anthropic", saved)])
    : Response.json({ revision: 0, keyConfigured: false, models: [] }));
  render(<AiModelCatalog />);
  await screen.findByText("未接入功能绑定");
  expect(screen.getByRole("link", { name: /Anthropic/ }).getAttribute("href")).toBe("/admin/ai-models/anthropic");
});

it("can save only a secret without picking any default or changing a feature", async () => {
  const original = view("openai");
  const fetch = install((url, init) => {
    expect(url).toBe("/api/v1/admin/models/vendors/openai");
    if (init?.method !== "PUT") return Response.json(original);
    expect(JSON.parse(String(init.body))).toEqual({
      expectedRevision: 2,
      channel: "openai-direct",
      model: null,
      secretAction: "replace",
      apiKey: "local-fixture-key",
    });
    return Response.json({ ...original, revision: 3, keyConfigured: true });
  });
  render(<AiModelVendorSettings vendorId="openai" />);
  const dialog = await edit();
  expect(dialog.getByRole("combobox", { name: "模型" }).textContent).toBe("请选择模型");
  fireEvent.change(dialog.getByLabelText("API Key"), { target: { value: "local-fixture-key" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  expect(await screen.findByText("密钥已保存 · 连接待测试")).toBeTruthy();
  expect(screen.queryByDisplayValue("local-fixture-key")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("shows a retired model and permits key rotation without rewriting that ID", async () => {
  const original = view("deepseek", { keyConfigured: true, model: "old-model" });
  let saveBody: unknown;
  install((_url, init) => {
    if (init?.method === "PUT") saveBody = JSON.parse(String(init.body));
    return Response.json(original);
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
  expect(await screen.findByText("当前列表不可用")).toBeTruthy();
  expect((screen.getByRole("button", { name: "检测连接" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  const dialog = await edit();
  expect(dialog.getByRole("combobox", { name: "模型" }).textContent).toBe("old-model");
  fireEvent.click(dialog.getByRole("button", { name: "更换" }));
  fireEvent.change(dialog.getByLabelText("API Key"), { target: { value: "local-replacement" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  await screen.findByText("请更换模型后再检测");
  expect(saveBody).toMatchObject({ model: "old-model", secretAction: "replace" });
});

it("blocks a pasted subscription key at the field and submits only the corrected Bailian key", async () => {
  const original = view("bailian", { keyConfigured: true, model: "qwen-plus", workspaceId: "ws-old" });
  const writes: unknown[] = [];
  install((_url, init) => {
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
    return Response.json(original);
  });
  render(<AiModelVendorSettings vendorId="bailian" />);
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("button", { name: "更换" }));
  const key = dialog.getByLabelText("API Key");
  const save = dialog.getByRole("button", { name: "保存设置" }) as HTMLButtonElement;
  fireEvent.change(key, { target: { value: "sk-sp-test-fixture" } });
  expect(dialog.getByRole("alert").textContent).toBe("这是套餐密钥，请使用百炼按量付费 API Key");
  expect(save.disabled).toBe(true);
  fireEvent.click(save);
  expect(writes).toHaveLength(0);
  fireEvent.change(key, { target: { value: "sk-fake-regular" } });
  expect(dialog.queryByRole("alert")).toBeNull();
  fireEvent.change(dialog.getByLabelText("业务空间 ID"), { target: { value: "ws-new" } });
  fireEvent.click(save);
  await screen.findByText("密钥已保存 · 连接待测试");
  expect(writes).toEqual([{ expectedRevision: 2, model: "qwen-plus", channel: "bailian-cn",
    secretAction: "replace", apiKey: "sk-fake-regular", workspaceAction: "replace", workspaceId: "ws-new" }]);
});

it("saves a missing Beijing workspace without rotating the key and restores it on refresh", async () => {
  let saved = view("bailian", { keyConfigured: true, model: "qwen-plus" });
  const writes: unknown[] = [];
  install((_url, init) => {
    if (init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      saved = { ...saved, workspaceId: "ws-test", revision: 3 };
    }
    return Response.json(saved);
  });
  const page = render(<AiModelVendorSettings vendorId="bailian" />);
  expect(await screen.findByText("请先在编辑设置中保存业务空间 ID")).toBeTruthy();
  expect((screen.getByRole("button", { name: "检测连接" }) as HTMLButtonElement).disabled).toBe(true);
  const dialog = await edit();
  const space = dialog.getByLabelText("业务空间 ID");
  fireEvent.change(space, { target: { value: "https://wrong.invalid/" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  expect(dialog.getByRole("alert").textContent).toContain("无需填写网址");
  expect(writes).toHaveLength(0);
  fireEvent.change(space, { target: { value: "ws-test" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  await screen.findByText("密钥已保存 · 连接待测试");
  expect(writes).toEqual([{ expectedRevision: 2, channel: "bailian-cn", model: "qwen-plus",
    secretAction: "keep", workspaceAction: "replace", workspaceId: "ws-test" }]);
  page.unmount();
  render(<AiModelVendorSettings vendorId="bailian" />);
  expect((await screen.findByRole("button", { name: "检测连接" }) as HTMLButtonElement).disabled).toBe(false);
  expect(((await edit()).getByLabelText("业务空间 ID") as HTMLInputElement).value).toBe("ws-test");
});

it("points a legacy subscription key back to the credential field even when it is masked", async () => {
  const original = view("bailian", { keyConfigured: true, model: "qwen-plus", workspaceId: "ws-test" });
  install((_url, init) => init?.method === "PUT"
    ? Response.json({ error: { code: "ADMIN_CONFIG_BAILIAN_PLAN_KEY" } }, { status: 400 })
    : Response.json(original));
  render(<AiModelVendorSettings vendorId="bailian" />);
  const editor = await edit();
  fireEvent.click(editor.getByRole("button", { name: "保存设置" }));
  expect((await editor.findByRole("alert")).textContent).toBe("这是套餐密钥，请使用百炼按量付费 API Key");
  expect(editor.getByLabelText("已保存密钥")).toBeTruthy();
  fireEvent.click(editor.getByRole("button", { name: "更换" }));
  expect(editor.queryByRole("alert")).toBeNull();
  expect((editor.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
});

it("clears model and secret on vendor change and ignores an earlier vendor detail returning late", async () => {
  let release!: (value: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetch = install((url) => {
    if (url.endsWith("/openai")) return late;
    return Response.json(
      url.endsWith("/bailian") ? view("bailian", { model: "qwen-plus" }) : view("deepseek"),
    );
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  fireEvent.click(
    dialog.getByRole("option", { name: WRITING_MODEL_CHANNELS.deepseek.models[0].label }),
  );
  fireEvent.change(dialog.getByLabelText("API Key"), { target: { value: "discard-on-switch" } });
  const vendor = dialog.getByRole("combobox", { name: "供应商" });
  fireEvent.change(vendor, { target: { value: "openai" } });
  fireEvent.change(vendor, { target: { value: "bailian" } });
  await dialog.findByText(WRITING_MODEL_CHANNELS.bailian.label);
  await act(async () => {
    release(Response.json(view("openai", { model: "gpt-6-astra" })));
  });
  expect((dialog.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  expect(dialog.getByRole("combobox", { name: "模型" }).textContent).toBe("请选择模型");
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  expect(
    dialog
      .getAllByRole("option")
      .filter((el) => el.tagName === "LI")
      .map((el) => el.textContent),
  ).toEqual(WRITING_MODEL_CHANNELS.bailian.models.map(item => item.label));
  expect(fetch.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});

it("filters by ID, accepts one keyboard selection and sends the saved ID and channel", async () => {
  let saved = view("openai", { keyConfigured: true });
  let putBody: unknown;
  install((_url, init) => {
    if (init?.method === "PUT") {
      putBody = JSON.parse(String(init.body));
      saved = { ...saved, model: "gpt-6.1-sol", revision: 3 };
    }
    return Response.json(saved);
  });
  render(<AiModelVendorSettings vendorId="openai" />);
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  const search = dialog.getByRole("searchbox", { name: "搜索模型" });
  fireEvent.change(search, { target: { value: "6.1-sol" } });
  expect(dialog.getByRole("listbox").children).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(dialog.getByRole("listbox")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  await screen.findByRole("button", { name: "检测连接" });
  expect(putBody).toEqual({
    expectedRevision: 2,
    channel: "openai-direct",
    model: "gpt-6.1-sol",
    secretAction: "keep",
  });
});

it("does not issue duplicate checks or let a late receipt override a changed draft", async () => {
  const saved = view("deepseek", { keyConfigured: true, model: "deepseek-flash" });
  const evidence = {
    vendor: "deepseek",
    channel: saved.channel,
    model: saved.model,
    revision: 2,
    status: "listed",
    message: "已读取模型列表",
  };
  let finish!: (response: Response) => void;
  const wait = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let probes = 0;
  install((url, init) => {
    if (!url.endsWith("/check")) return Response.json(saved);
    probes++;
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedRevision: 2,
      channel: saved.channel,
      model: saved.model,
    });
    return wait;
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
  const check = await screen.findByRole("button", { name: "检测连接" });
  fireEvent.click(check);
  fireEvent.click(check);
  expect(probes).toBe(1);
  expect(screen.getByText("正在读取模型列表…").hasAttribute("data-outcome")).toBe(false);
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  fireEvent.click(
    dialog.getByRole("option", { name: WRITING_MODEL_CHANNELS.deepseek.models[1].label }),
  );
  await act(async () => {
    finish(Response.json(evidence));
  });
  expect(screen.queryByText("已读取模型列表")).toBeNull();
  expect(screen.getByText("密钥已保存 · 连接待测试").hasAttribute("data-outcome")).toBe(false);
});

it.each([
  ["listed", "已读取模型列表"],
  ["unavailable", "已读取模型列表，当前凭证未列出所选模型。"],
  ["failed", "无法读取模型列表，请检查密钥及访问权限。"],
  ["unknown", "结果未知"],
])("labels the actual %s evidence and does not retry", async (status, expected) => {
  const saved = view("openai", { keyConfigured: true, model: "gpt-6-luna" });
  const fetch = install((url) =>
    Response.json(
      url.endsWith("/check")
        ? {
            ...saved,
            status,
            message: expected,
          }
        : saved,
    ),
  );
  render(<AiModelVendorSettings vendorId="openai" />);
  fireEvent.click(await screen.findByRole("button", { name: "检测连接" }));
  expect((await screen.findByText(expected)).dataset.outcome).toBe(status);
  expect(screen.queryByText("检测通过")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([
  [403, "请使用有配置权限的账号重新登录。", "failed"],
  [504, "结果未知", "unknown"],
] as const)(
  "clears previous success when a check returns HTTP %i",
  async (code, message, outcome) => {
    const saved = view("openai", { keyConfigured: true, model: "gpt-6-luna" });
    let checks = 0;
    install((url) => {
      if (!url.endsWith("/check")) return Response.json(saved);
      if (++checks === 1)
        return Response.json({ ...saved, status: "listed", message: "已读取模型列表" });
      return Response.json({}, { status: code });
    });
    render(<AiModelVendorSettings vendorId="openai" />);
    const check = await screen.findByRole("button", { name: "检测连接" });
    fireEvent.click(check);
    expect((await screen.findByText("已读取模型列表")).dataset.outcome).toBe("listed");
    fireEvent.click(check);
    expect((await screen.findByText(message)).dataset.outcome).toBe(outcome);
    expect(checks).toBe(2);
  },
);

it("explains the empty project allowlist at the picker", async () => {
  install(() => Response.json(view("openai", { models: [] })));
  render(<AiModelVendorSettings vendorId="openai" />);
  const dialog = await edit();
  expect(dialog.getByText(/配置可用模型白名单/)).toBeTruthy();
  expect((dialog.getByRole("combobox", { name: "模型" }) as HTMLButtonElement).disabled).toBe(true);
});

it("allows a new saved revision to be checked while the old revision's result is outstanding", async () => {
  let saved = view("openai", { keyConfigured: true, model: "gpt-6-astra" });
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let checks = 0;
  install((url, init) => {
    if (url.endsWith("/check")) {
      checks++;
      if (checks === 1) return late;
      return Response.json({ ...saved, status: "listed", message: "已读取模型列表" });
    }
    if (init?.method === "PUT") saved = { ...saved, model: "gpt-6-luna", revision: 3 };
    return Response.json(saved);
  });
  render(<AiModelVendorSettings vendorId="openai" />);
  fireEvent.click(await screen.findByRole("button", { name: "检测连接" }));
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  fireEvent.click(dialog.getByRole("option", { name: "GPT-6 Luna" }));
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  fireEvent.click(await screen.findByRole("button", { name: "检测连接" }));
  expect(await screen.findByText("已读取模型列表")).toBeTruthy();
  await act(async () => {
    release(
      Response.json({
        ...saved,
        revision: 2,
        model: "gpt-6-astra",
        status: "unknown",
        message: "结果未知",
      }),
    );
  });
  expect(screen.getByText("已读取模型列表")).toBeTruthy();
  expect(checks).toBe(2);
});

it("keeps media pricing separate, rejects subscription credentials and never sends a key for permission queries", async () => {
  let data = {
    savedRevision: 3, pendingRestart: false,
    slots: [{ slot: "DASHSCOPE_MEDIA_API_KEY", keyConfigured: true }],
    bailian: { imagePriceConfigured: true, videoPriceConfigured: false, runtimeReady: false,
      speechKeyConfigured: false, speechSelected: false, speechWorkspaceId: "" },
  };
  const sent: unknown[] = [];
  install((url, init) => {
    if (url.endsWith("/features")) return Response.json({revision: 0,features:[]});
    if (url.endsWith("/media-keys")) return Response.json(data);
    if (url.endsWith("/bailian")) return Response.json(view("bailian"));
    sent.push(JSON.parse(String(init?.body)));
    if (url.endsWith("/bailian-speech")) {
      data = {...data,savedRevision:4,bailian:{...data.bailian,speechKeyConfigured:true,speechWorkspaceId:"ws-beijing"}};
      return Response.json(data);
    }
    if (url.endsWith("/permissions")) {
      // The server returned a different model. Its positive result must not be shown.
      return Response.json({revision:4, model:"qwen-image-3.0", status:"listed"});
    }
    throw new Error("Unexpected request");
  });
  render(<AiModelVendorSettings vendorId="bailian" />);
  const speech = within(await screen.findByRole("article", {name:"角色配音"}));
  await within(screen.getByRole("article", {name:"分镜生图"})).findByText("已定价");
  expect(within(screen.getByRole("article", {name:"镜头视频"})).getByText("待定价")).toBeTruthy();
  expect((speech.getByText("查权限") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(speech.getByText("配音密钥"));
  const modal = within(screen.getByRole("dialog"));
  const key = modal.getByLabelText("API Key");
  fireEvent.change(key, {target: {value:"sk-sp-invalid-test"}});
  expect((modal.getByText("保存密钥") as HTMLButtonElement).disabled).toBe(true);
  expect(sent).toEqual([]);
  fireEvent.change(key, {target: {value:"fake-speech-test"}});
  fireEvent.change(modal.getByLabelText("业务空间 ID"), {target: {value:"ws-beijing"}});
  fireEvent.click(modal.getByText("保存密钥"));
  await speech.findByText("已配密钥");
  fireEvent.click(speech.getByText("查权限"));
  fireEvent.click(screen.getByText("查询权限"));
  await screen.findByText("查询结果未知");
  expect(sent).toEqual([
    {expectedRevision:3, apiKey:"fake-speech-test", workspaceId:"ws-beijing"},
    {expectedRevision:4, kind:"voice", workspaceId:"ws-beijing"},
  ]);
  expect(document.body.innerHTML).not.toContain("fake-speech-test");
});
