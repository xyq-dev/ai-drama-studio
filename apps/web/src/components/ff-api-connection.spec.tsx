// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FF_API_BASE_URL, type FfApiConnectionView } from "@ai-drama/contracts";
import { AiModelCatalog, AiModelVendorSettings } from "./ai-model-vendors";
import { FfApiConnectionCard } from "./ff-api-connection";

const ff = "/api/v1/admin/models/ff-api";
const secret = "fixture-channel-credential";
const csrf = "c".repeat(43);
const initial: FfApiConnectionView = {
  baseUrl: FF_API_BASE_URL,
  revision: 0,
  keyConfigured: false,
  status: "not_synced",
  message: null,
  syncedAt: null,
  models: [],
};
const stored = { ...initial, revision: 1, keyConfigured: true };
const listed: FfApiConnectionView = {
  ...stored,
  revision: 2,
  status: "listed",
  models: [
    { id: "writer-a", label: "模型甲" },
    { id: "writer:revision.2", label: "模型乙" },
  ],
};
function install(
  reply: (url: string, init?: RequestInit) => Promise<Response> | Response,
  creator = false,
) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) =>
    url.endsWith("auth/session")
      ? Response.json({
          enabled: true,
          authenticated: true,
          role: creator ? "creator" : "operator",
        })
      : reply(url, init),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function button(name: string) {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}
function enter(value = secret) {
  const input = screen.getByLabelText("API Key") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.change(input, { target: { value } });
}
function saveKey() {
  fireEvent.click(button("管理密钥"));
  const replace = screen.queryByRole("button", { name: "更换" });
  if (replace) fireEvent.click(replace);
  enter();
  fireEvent.click(button("保存密钥"));
}
function defer() {
  let finish!: (value: Response) => void;
  const wait = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return { finish, wait };
}
beforeEach(() => {
  document.cookie = "ads_csrf=" + csrf + "; Path=/";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
});

it("saves once at a pinned address without synchronizing, persists a mask after refresh, then explicitly lists and selects a writing ID", async () => {
  let view = initial;
  const choose = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const fetch = install((url, init) => {
    if (init?.method === "PUT") view = stored;
    if (url.endsWith("/sync")) view = listed;
    return Response.json(view);
  });
  const mount = () => render(<FfApiConnectionCard />);
  const page = mount();
  await screen.findByText("待添加密钥");
  expect(button("同步模型").disabled).toBe(true);
  fireEvent.click(button("添加密钥"));
  const base = screen.getByLabelText("服务地址") as HTMLInputElement;
  expect(base.readOnly).toBe(true);
  expect(base.value).toBe(FF_API_BASE_URL);
  enter();
  const save = button("保存密钥");
  fireEvent.click(save);
  fireEvent.click(save);
  await screen.findByText("密钥已保存 · 待同步");
  expect(button("查看模型目录").disabled).toBe(true);
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(document.body.textContent).not.toContain(secret);
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    [ff, "GET"],
    [ff, "PUT"],
  ]);
  expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("X-CSRF-Token")).toBe(csrf);
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({
    expectedRevision: 0,
    secretAction: "replace",
    apiKey: secret,
  });
  page.unmount();
  mount();
  await screen.findByText("••••••••");
  const sync = button("同步模型");
  fireEvent.click(sync);
  fireEvent.click(sync);
  expect((await screen.findByText("已读取模型列表")).dataset.outcome).toBe("listed");
  expect(screen.queryByText("检测通过")).toBeNull();
  fireEvent.click(button("查看模型目录"));
  const search = screen.getByRole("searchbox", { name: "搜索模型名称或 ID" });
  fireEvent.change(search, { target: { value: "没有" } });
  expect(screen.getByText("没有匹配的模型。")).toBeDefined();
  fireEvent.change(search, { target: { value: "模型乙" } });
  expect(screen.queryByText("模型甲")).toBeNull();
  fireEvent.change(search, { target: { value: "REVISION.2" } });
  fireEvent.click(button("用于编剧"));
  expect(choose).toHaveBeenCalledExactlyOnceWith(
    "/admin/features?feature=writing&vendor=ff-api&model=writer%3Arevision.2",
  );
  expect(fetch.mock.calls.slice(2).map(([url, init]) => [url, init?.method])).toEqual([
    [ff, "GET"],
    [ff + "/sync", "POST"],
  ]);
  expect(fetch.mock.calls[3]![1]?.body).toBe('{"expectedRevision":1}');
});

it("ignores a late sync receipt after a newer key was saved and keeps the new operation pending", async () => {
  const old = defer(),
    current = defer();
  let n = 0;
  const fetch = install((url, init) => {
    if (url.endsWith("/sync")) return ++n === 1 ? old.wait : current.wait;
    return Response.json(init?.method === "PUT" ? { ...stored, revision: 3 } : listed);
  });
  render(<FfApiConnectionCard />);
  await screen.findByText("已读取模型列表");
  fireEvent.click(button("同步模型"));
  saveKey();
  await screen.findByText("密钥已保存 · 待同步");
  expect(button("查看模型目录").disabled).toBe(true);
  fireEvent.click(button("同步模型"));
  await act(async () => old.finish(Response.json(listed)));
  expect(button("同步模型").disabled).toBe(true);
  expect(screen.queryByText("已读取模型列表")).toBeNull();
  await act(async () => current.finish(Response.json({ ...listed, revision: 4, models: [] })));
  fireEvent.click(button("查看模型目录"));
  expect(screen.getByText(/当前密钥没有可选的编剧模型/)).toBeTruthy();
  expect(screen.queryByText("模型甲")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each([
  ["failed", "同步失败"],
  ["unknown", "结果未知"],
])(
  "never reuses the old success label or retries when sync returns %s",
  async (status, message) => {
    const fetch = install((url) =>
      Response.json(
        url.endsWith("/sync") ? { ...stored, revision: 3, status, message: secret } : listed,
      ),
    );
    render(<FfApiConnectionCard />);
    await screen.findByText("已读取模型列表");
    fireEvent.click(button("同步模型"));
    expect((await screen.findByText(message)).dataset.outcome).toBe(status);
    expect(screen.queryByText("已读取模型列表")).toBeNull();
    expect(document.body.textContent).not.toContain(secret);
    expect(button("查看模型目录").disabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it("does not allow selection on a broken success receipt or retry a timed-out request", async () => {
  const fetch = install((url) =>
    Response.json(
      url.endsWith("/sync")
        ? { ...listed, models: [{ id: "bad model id", label: "invalid" }] }
        : listed,
    ),
  );
  render(<FfApiConnectionCard />);
  await screen.findByText("已读取模型列表");
  fireEvent.click(button("同步模型"));
  await screen.findByText("结果未知");
  expect(button("查看模型目录").disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(button("重新读取"));
  await screen.findByText("已读取模型列表");
  expect(fetch.mock.calls[2]![1]?.method).toBe("GET");
});

it("requires fresh settings after a revision conflict and omits reflected key details", async () => {
  const fetch = install((_url, init) =>
    init?.method === "PUT"
      ? Response.json({ error: { message: secret } }, { status: 409 })
      : Response.json(stored),
  );
  render(<FfApiConnectionCard />);
  await screen.findByText("密钥已保存 · 待同步");
  saveKey();
  expect((await screen.findByRole("alert")).textContent).toBe("配置已更新，请重新读取后再操作。");
  expect(document.body.textContent).not.toContain(secret);
  expect(screen.queryByRole("button", { name: "保存密钥" })).toBeNull();
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  fireEvent.click(button("重新读取"));
  await screen.findByText("密钥已保存 · 待同步");
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("keeps credentials inside the drawer and restores focus when the edit is cancelled", async () => {
  const fetch = install(() => Response.json(initial));
  render(<FfApiConnectionCard />);
  await screen.findByText("待添加密钥");
  const open = button("添加密钥");
  open.focus();
  fireEvent.click(open);
  expect(document.activeElement).toBe(screen.getByLabelText("API Key"));
  enter("short");
  fireEvent.click(button("保存密钥"));
  expect(screen.getByRole("alert").textContent).toContain("完整密钥");
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(button("取消"));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(open);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not mount FF settings for a creator", async () => {
  const fetch = install(() => Response.json(initial), true);
  render(<AiModelVendorSettings vendorId="ff-api" />);
  await screen.findByText("没有配置权限");
  expect(screen.queryByRole("button", { name: /添加密钥|管理密钥/ })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("finds FF and MiniMax under channel management while existing direct settings remain independent", async () => {
  const mini = "/api/v1/admin/models/minimax";
  let miniState = { revision: 0, keyConfigured: false };
  let ffState = initial;
  const writes: unknown[] = [];
  const fetch = install((url, init) => {
    if (init?.method === "PUT") writes.push([url, JSON.parse(String(init.body))]);
    if (url === mini) {
      if (init?.method === "PUT") miniState = { revision: 1, keyConfigured: true };
      return Response.json(miniState);
    }
    if (url === ff) {
      if (init?.method === "PUT") ffState = stored;
      return Response.json(ffState);
    }
    return Response.json({}, { status: 503 });
  });
  const catalog = render(<AiModelCatalog />);
  const miniRow = within((await screen.findByRole("link", { name: "MiniMax" })).closest("li")!);
  await miniRow.findByText("待添加密钥");
  fireEvent.click(miniRow.getByRole("button", { name: "添加密钥" }));
  expect(screen.getByRole("dialog", { name: "MiniMax 渠道密钥" })).toBeDefined();
  enter();
  fireEvent.click(button("保存密钥"));
  await miniRow.findByText("密钥已保存");
  const link = screen.getByRole("link", { name: "FF API 接入设置" });
  expect(link.getAttribute("href")).toBe("/admin/ai-models/ff-api");
  expect(within(link.closest("li")!).queryByRole("button", { name: "添加密钥" })).toBeNull();
  catalog.unmount();
  render(<AiModelVendorSettings vendorId="ff-api" />);
  await screen.findByText("待添加密钥");
  fireEvent.click(button("添加密钥"));
  enter();
  fireEvent.click(button("保存密钥"));
  await screen.findByText("密钥已保存 · 待同步");
  expect(writes).toEqual([
    [mini, { expectedRevision: 0, apiKey: secret }],
    [ff, { expectedRevision: 0, secretAction: "replace", apiKey: secret }],
  ]);
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(8);
});

it("can save the OpenAI channel credential from the list without a model or a successful FF settings read", async () => {
  const vendor = {
    vendor: "openai",
    revision: 2,
    channel: "openai-direct",
    keyConfigured: false,
    model: null,
    models: [],
  };
  const writes: unknown[] = [];
  install((url, init) => {
    if (url.endsWith("/openai")) {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ ...vendor, revision: 3, keyConfigured: true });
    }
    if (url.endsWith("vendors")) return Response.json([vendor]);
    return Response.json({}, { status: 503 });
  });
  render(<AiModelCatalog />);
  const row = within((await screen.findByRole("link", { name: "OpenAI" })).closest("li")!);
  await row.findByText("待添加密钥");
  fireEvent.click(row.getByRole("button", { name: "添加密钥" }));
  expect(screen.queryByRole("combobox")).toBeNull();
  enter();
  fireEvent.click(button("保存密钥"));
  await row.findByText("密钥已保存");
  expect(screen.queryByDisplayValue(secret)).toBeNull();
  expect(writes).toEqual([
    {
      expectedRevision: 2,
      channel: "openai-direct",
      model: null,
      secretAction: "replace",
      apiKey: secret,
    },
  ]);
});
