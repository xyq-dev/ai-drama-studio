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

it("lists the FF image and shared channels with DeepSeek and never fetches retired credentials", async () => {
  const fetch = install((url) => {
    if (url.endsWith("/features")) return Response.json({ features: [], revision: 0 });
    if (url.endsWith("ff-api") || url.endsWith("ff-api-image"))
      return Response.json({
        baseUrl: "https://api.playhubs.cn/v1",
        revision: 0,
        keyConfigured: false,
        models: [],
        status: "not_synced",
      });
    expect(url).toBe("/api/v1/admin/models/vendors/deepseek");
    return Response.json(view("deepseek", { model: "deepseek-flash" }));
  });
  render(<AiModelCatalog />);
  expect(await screen.findByText("默认模型 · DeepSeek-V4.1-Flash-1017")).toBeTruthy();
  const tabs = within(screen.getByRole("navigation", { name: "模型管理" }));
  expect(screen.getByRole("heading", { name: "AI 大模型" })).toBeTruthy();
  expect(tabs.getByRole("link", { current: "page" }).textContent).toBe("渠道与密钥");
  expect(tabs.getAllByRole("link")).toHaveLength(3);
  expect(tabs.getByRole("link", { name: "调用额度" }).getAttribute("href")).toBe("/admin/ai-models/quota");
  expect(tabs.getByRole("link", { name: "功能配置" }).getAttribute("href")).toBe("/admin/features");
  const list = within(screen.getByRole("region", { name: "渠道与密钥" }));
  expect(list.getByRole("link", { name: "FF API 接入设置" }).getAttribute("href")).toBe("/admin/ai-models/ff-api");
  expect(list.getByRole("link", { name: "DeepSeek" }).getAttribute("href")).toBe("/admin/ai-models/deepseek");
  expect(list.getByText("图片模型 API Key")).toBeTruthy();
  expect(list.getByRole("link", { name: /配置功能/ }).getAttribute("href")).toBe("/admin/features?feature=storyboard&vendor=ff-api-image");
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"]).sort()).toEqual([
    ["/api/v1/auth/session", "GET"],
    ["/api/v1/admin/models/ff-api", "GET"],
    ["/api/v1/admin/models/vendors/deepseek", "GET"],
    ["/api/v1/admin/models/ff-api-image", "GET"],
    ["/api/v1/admin/features", "GET"],
  ].sort());
});

it.each(["openai", "anthropic", "bailian", "minimax", "google", "unknown"])(
  "cannot mount retired or unknown channel %s",
  async (vendorId) => {
    const fetch = install(() => Response.json({}));
    render(<AiModelVendorSettings vendorId={vendorId} />);
    expect(screen.getByRole("link", { name: "全部渠道" }).getAttribute("href")).toBe(
      "/admin/ai-models",
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("refuses a mismatched legacy channel response without showing its settings", async () => {
  const fetch = install(() =>
    Response.json(view("bailian", { model: "qwen4-max", keyConfigured: true })),
  );
  render(<AiModelVendorSettings vendorId="deepseek" />);
  await screen.findByRole("heading", { name: "配置读取失败" });
  expect(document.body.textContent).not.toMatch(/qwen4-max|密钥已保存|编辑设置/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("can save only a secret without picking any default or changing a feature", async () => {
  const original = view("deepseek");
  const fetch = install((url, init) => {
    expect(url).toBe("/api/v1/admin/models/vendors/deepseek");
    if (init?.method !== "PUT") return Response.json(original);
    expect(JSON.parse(String(init.body))).toEqual({
      expectedRevision: 2,
      channel: "deepseek-direct",
      model: null,
      secretAction: "replace",
      apiKey: "local-fixture-key",
    });
    return Response.json({ ...original, revision: 3, keyConfigured: true });
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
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

it("filters by ID, accepts one keyboard selection and sends the saved ID and channel", async () => {
  let saved = view("deepseek", { keyConfigured: true });
  let putBody: unknown;
  install((_url, init) => {
    if (init?.method === "PUT") {
      putBody = JSON.parse(String(init.body));
      saved = { ...saved, model: "deepseek-v4-pro", revision: 3 };
    }
    return Response.json(saved);
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  const search = dialog.getByRole("searchbox", { name: "搜索模型" });
  fireEvent.change(search, { target: { value: "v4-pro" } });
  expect(dialog.getByRole("listbox").children).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(dialog.getByRole("listbox")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  await screen.findByRole("button", { name: "检测连接" });
  expect(putBody).toEqual({
    expectedRevision: 2,
    channel: "deepseek-direct",
    model: "deepseek-v4-pro",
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
  const saved = view("deepseek", { keyConfigured: true, model: "deepseek-flash" });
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
  render(<AiModelVendorSettings vendorId="deepseek" />);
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
    const saved = view("deepseek", { keyConfigured: true, model: "deepseek-flash" });
    let checks = 0;
    install((url) => {
      if (!url.endsWith("/check")) return Response.json(saved);
      if (++checks === 1)
        return Response.json({ ...saved, status: "listed", message: "已读取模型列表" });
      return Response.json({}, { status: code });
    });
    render(<AiModelVendorSettings vendorId="deepseek" />);
    const check = await screen.findByRole("button", { name: "检测连接" });
    fireEvent.click(check);
    expect((await screen.findByText("已读取模型列表")).dataset.outcome).toBe("listed");
    fireEvent.click(check);
    expect((await screen.findByText(message)).dataset.outcome).toBe(outcome);
    expect(checks).toBe(2);
  },
);

it("explains the empty project allowlist at the picker", async () => {
  install(() => Response.json(view("deepseek", { models: [] })));
  render(<AiModelVendorSettings vendorId="deepseek" />);
  const dialog = await edit();
  expect(dialog.getByText(/暂无可选模型/)).toBeTruthy();
  expect((dialog.getByRole("combobox", { name: "模型" }) as HTMLButtonElement).disabled).toBe(true);
});

it("allows a new saved revision to be checked while the old revision's result is outstanding", async () => {
  let saved = view("deepseek", { keyConfigured: true, model: "deepseek-v4-pro" });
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
    if (init?.method === "PUT") saved = { ...saved, model: "deepseek-flash", revision: 3 };
    return Response.json(saved);
  });
  render(<AiModelVendorSettings vendorId="deepseek" />);
  fireEvent.click(await screen.findByRole("button", { name: "检测连接" }));
  const dialog = await edit();
  fireEvent.click(dialog.getByRole("combobox", { name: "模型" }));
  fireEvent.click(dialog.getByRole("option", { name: "DeepSeek-V4.1-Flash-1017" }));
  fireEvent.click(dialog.getByRole("button", { name: "保存设置" }));
  fireEvent.click(await screen.findByRole("button", { name: "检测连接" }));
  expect(await screen.findByText("已读取模型列表")).toBeTruthy();
  await act(async () => {
    release(
      Response.json({
        ...saved,
        revision: 2,
        model: "deepseek-v4-pro",
        status: "unknown",
        message: "结果未知",
      }),
    );
  });
  expect(screen.getByText("已读取模型列表")).toBeTruthy();
  expect(checks).toBe(2);
});

it.each([
  [{ enabled: false }, "管理员后台尚未就绪"],
  [{ enabled: true, authenticated: false }, "没有配置权限"],
  [{ enabled: true, authenticated: true, role: "creator" }, "没有配置权限"],
] as const)(
  "never loads DeepSeek credentials without operator access (%j)",
  async (access, heading) => {
    const fetch = vi.fn(async () => Response.json(access));
    vi.stubGlobal("fetch", fetch);
    render(<AiModelVendorSettings vendorId="deepseek" />);
    await screen.findByRole("heading", { name: heading });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "编辑设置" })).toBeNull();
  },
);

it("retains an unsaved key on a conflict, never duplicates a write or reflects the message", async () => {
  const inputKey = "fresh-fixture-key";
  let finish!: (response: Response) => void;
  const wait = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetch = install((_url, init) =>
    init?.method === "PUT" ? wait : Response.json(view("deepseek")),
  );
  render(<AiModelVendorSettings vendorId="deepseek" />);
  const dialog = await edit();
  const field = dialog.getByLabelText("API Key") as HTMLInputElement;
  expect(field.type).toBe("password");
  fireEvent.change(field, { target: { value: inputKey } });
  const save = dialog.getByRole("button", { name: "保存设置" });
  fireEvent.click(save);
  fireEvent.click(save);
  expect((save as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    finish(Response.json({ error: { message: inputKey } }, { status: 409 }));
  });
  expect(dialog.getByRole("alert").textContent).toContain("配置已更新");
  expect(field.value).toBe(inputKey);
  expect(document.body.textContent).not.toContain(inputKey);
  expect(JSON.stringify([localStorage, sessionStorage, document.cookie])).not.toContain(inputKey);
  expect(fetch).toHaveBeenCalledTimes(3);
});
