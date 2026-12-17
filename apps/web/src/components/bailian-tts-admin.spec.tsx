// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BAILIAN_SAMPLE_TEXT, BAILIAN_TTS_MODEL, type BailianTtsAdminView } from "@ai-drama/contracts";
import { AiModelCatalog } from "./ai-model-vendors";
import { FeatureConfig } from "./feature-config";

const CSRF = "c".repeat(43);
const SECRET = "synthetic-tts-key";
const endpoint = "/api/v1/admin/bailian-tts";
const initial: BailianTtsAdminView = {
  revision: 0, workspaceId: "ws-fixture", keyConfigured: false, enabled: false, source: "none",
  verification: "untested", verifiedAt: null, productionAllowed: true, recommendationEnabled: true,
  generationEnabled: true, maxCallsPerDay: 100,
};
const configured = { ...initial, revision: 1, keyConfigured: true, source: "console" } as const;
const operator = { role: "operator", staffId: "super-admin", isSuperAdmin: true };
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const click = (name: string) => fireEvent.click(button(name));
const voice = () => screen.findByRole("dialog", { name: "AI 配音配置" });
const json = (data: unknown) => Response.json(data);
const fail = (status: number, code: string) => Response.json({ error: { code, message: SECRET } }, { status });
const wav = () => new Response("RIFF0000WAVE" + "a".repeat(100), { headers: { "Content-Type": "audio/wav" } });

function install(read: () => Response, write?: (path: string, body: Record<string, unknown>) => Response | Promise<Response>, session: object = operator) {
  const calls: { path: string; method: string; headers: Headers; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path.endsWith("/auth/session")) return json({ enabled: true, authenticated: true, ...session });
    if (path.endsWith("/admin/features")) return json({ revision: 1, features: [
      { feature: "writing", live: null, slots: [{ vendor: "deepseek", connected: true, label: "DeepSeek" }] },
    ] });
    if (path.endsWith("/models/ff-api")) return json({
      baseUrl: "https://api.playhubs.cn/v1", models: [], keyConfigured: false, revision: 0, status: "not_synced",
    });
    if (!path.startsWith(endpoint)) return fail(404, "NOT_FOUND");
    const action = path.slice(endpoint.length);
    const body = init.body && JSON.parse(String(init.body));
    calls.push({ path: action, method: init.method ?? "GET", headers: new Headers(init.headers), body });
    if (action === "") return read();
    return write?.(action, body) ?? fail(500, "UNEXPECTED");
  }));
  return calls;
}

beforeEach(() => {
  document.cookie = "ads_csrf=" + CSRF + "; Path=/";
  window.history.replaceState(null, "", "/admin/features?feature=bailian-tts");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.cookie = "ads_csrf=; Max-Age=0; Path=/";
});

it.each([{ role: "operator" }, { role: "operator", staffId: "staff" }])(
  "does not mount or fetch restricted settings for %o", async session => {
    const calls = install(() => json(configured), undefined, session);
    const { unmount } = render(<AiModelCatalog />);
    await screen.findByText("DeepSeek");
    unmount();
    render(<FeatureConfig />);
    await screen.findByRole("button", { name: "配置编剧" });
    expect(screen.queryByText("阿里云百炼")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls).toHaveLength(0);
  },
);

it("adds the platform-admin row, checks drafts without saving or charging, then clears the input and links to configuration", async () => {
  const calls = install(() => json(initial), path => path === "/check" ? json({ connected: true }) : json(configured));
  render(<AiModelCatalog />);
  const row = (await screen.findByText("阿里云百炼")).closest("li")!;
  await within(row).findByText("待配置");
  const trigger = within(row).getByRole("button", { name: "接入设置" });
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  trigger.focus();
  fireEvent.click(trigger);
  await screen.findByRole("dialog", { name: "百炼接入设置" });
  const key = screen.getByLabelText("API Key") as HTMLInputElement;
  const workspace = screen.getByLabelText("业务空间 ID") as HTMLInputElement;
  expect(key.type).toBe("password");
  expect(workspace.value).toBe("ws-fixture");
  expect(screen.getByRole("link", { name: /获取 API Key/ }).getAttribute("href")).toMatch(/^https:\/\/bailian\.console\.aliyun\.com\/cn-beijing\//);
  click("检测连接");
  expect(screen.getByText(/请填写百炼/)).toBeTruthy();
  fireEvent.change(key, { target: { value: "sk-sp-test-only" } });
  click("保存配置");
  expect(screen.getByText(/Token Plan/)).toBeTruthy();
  fireEvent.change(workspace, { target: { value: "https://invalid.test" } });
  fireEvent.change(key, { target: { value: SECRET } });
  click("检测连接");
  expect(screen.getByText(/请填写北京/)).toBeTruthy();
  expect(calls).toHaveLength(1);
  fireEvent.change(workspace, { target: { value: "ws-fixture" } });
  click("检测连接");
  await screen.findByText(/模型目录连接正常/);
  expect(screen.queryByText("试音通过")).toBeNull();
  expect(calls.map(c => c.path)).toEqual(["", "/check"]);
  expect(calls[1]?.headers.get("x-csrf-token")).toBe(CSRF);
  click("保存配置");
  const link = await screen.findByRole("link", { name: "配置配音" });
  expect(link.getAttribute("href")).toBe("/admin/features?feature=bailian-tts");
  expect(calls.at(-1)).toMatchObject({ path: "/credentials", method: "PUT", body: { workspaceId: "ws-fixture", apiKey: SECRET, revision: 0 } });
  expect(key.value).toBe("");
  expect(document.body.innerHTML).not.toContain(SECRET);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
});

it("keeps saved keys out of requests, warns on rotation and never renders server error payloads", async () => {
  window.history.replaceState(null, "", "/admin/ai-models?channel=bailian-tts");
  const calls = install(() => json({ ...configured, enabled: true }), () => fail(422, "BAILIAN_DIRECTORY_REJECTED"));
  render(<AiModelCatalog />);
  await screen.findByRole("dialog", { name: "百炼接入设置" });
  click("检测连接");
  await screen.findByText(/百炼拒绝连接/);
  expect(document.body.textContent).not.toContain(SECRET);
  expect(calls.at(-1)?.body).toEqual({ revision: 1, workspaceId: "ws-fixture" });
  fireEvent.change(screen.getByLabelText("API Key"), { target: { value: SECRET } });
  expect(screen.getByText(/保存新凭据将停用/)).toBeTruthy();
  click("关闭");
  expect(window.location.search).toBe("");
});

it("requires a credential and production authorization, with a link to the correct channel", async () => {
  const calls = install(() => json({ ...initial, productionAllowed: false }));
  render(<FeatureConfig />);
  const dialog = within(await voice());
  expect(dialog.getByRole("link", { name: "配置百炼密钥" }).getAttribute("href")).toBe("/admin/ai-models?channel=bailian-tts");
  expect(dialog.getByText(/服务器尚未授权/)).toBeTruthy();
  expect(button("模型试音").disabled).toBe(true);
  expect(button("启用配音").disabled).toBe(true);
  expect(calls).toHaveLength(1);
});

it("validates and persists the two switches and quota independently of writing", async () => {
  const calls = install(() => json(configured), (_path, body) => json({ ...configured, ...body, revision: 2 }));
  render(<FeatureConfig />);
  const dialog = within(await voice());
  expect(dialog.getByText(BAILIAN_TTS_MODEL)).toBeTruthy();
  const limit = dialog.getByLabelText("每 24 小时调用上限");
  for (const value of ["", "0", "1.5", "10001"]) {
    fireEvent.change(limit, { target: { value } });
    expect(button("保存设置").disabled).toBe(true);
  }
  fireEvent.change(limit, { target: { value: "60" } });
  for (const name of ["AI 音色推荐", "一键配音"]) fireEvent.click(dialog.getByRole("switch", { name }));
  expect(button("模型试音").disabled).toBe(true);
  click("保存设置");
  await screen.findByText("配音设置已保存。");
  expect(calls.at(-1)).toMatchObject({ path: "/settings", method: "PUT",
    body: { revision: 1, recommendationEnabled: false, generationEnabled: false, maxCallsPerDay: 60 } });
  expect(button("模型试音").disabled).toBe(false);
});

it("requires a separate price confirmation and activation, plays the returned audio without a second charge, and supports disabling", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:trial");
  let current: BailianTtsAdminView = configured;
  const calls = install(() => json(current), (path, body) => {
    if (path === "/trial") {
      current = { ...current, verification: "passed", revision: 3 };
      return wav();
    }
    current = { ...current, enabled: body.enabled === true, revision: current.revision + 1 };
    return json(current);
  });
  render(<FeatureConfig />);
  await voice();
  expect(button("启用配音").disabled).toBe(true);
  click("模型试音");
  expect(screen.getByText(BAILIAN_SAMPLE_TEXT)).toBeTruthy();
  expect(screen.getByText(/预计 <¥0.01/)).toBeTruthy();
  click("取消");
  expect(calls).toHaveLength(1);
  click("模型试音");
  click("确认并试音");
  const player = await screen.findByLabelText("试音播放器");
  expect(player.getAttribute("src")).toBe("blob:trial");
  expect(calls.map(c => c.path)).toEqual(["", "/trial", ""]);
  expect(calls[1]?.headers.get("Idempotency-Key")).toMatch(/^[a-f0-9-]{36}$/);
  expect(calls[1]?.headers.get("X-CSRF-Token")).toBe(CSRF);
  expect(calls[1]?.body).toEqual({ revision: 1, confirmed: true });
  click("启用配音");
  await screen.findByText("已启用配音。");
  expect(button("重新试音").disabled).toBe(true);
  click("停用配音");
  await screen.findByText("已停用配音。");
  expect(calls.slice(-2).map(c => c.body)).toEqual([{ enabled: true, revision: 3 }, { enabled: false, revision: 4 }]);
  click("关闭");
  expect(revoke).toHaveBeenCalledWith("blob:trial");
});

it("refreshes after unknown charges and warns again before manual resubmission", async () => {
  let current: BailianTtsAdminView = configured;
  const calls = install(() => json(current), () => {
    current = { ...configured, verification: "unknown", revision: 2 };
    return fail(502, "BAILIAN_SPEECH_UNKNOWN");
  });
  render(<FeatureConfig />);
  await voice();
  click("模型试音");
  click("确认并试音");
  await screen.findByText("重新试音");
  expect(screen.getByText(/可能重复收费/)).toBeTruthy();
  expect(button("启用配音").disabled).toBe(true);
  click("重新试音");
  expect(screen.getByText(/可能重复收费/)).toBeTruthy();
  click("取消");
  expect(calls.map(c => c.path)).toEqual(["", "/trial", ""]);
});

it("fails closed on stale edits and explicitly reloads the current version", async () => {
  let current: BailianTtsAdminView = configured;
  const calls = install(() => json(current), () => {
    current = { ...configured, maxCallsPerDay: 25, revision: 4 };
    return fail(409, "ADMIN_CONFIG_CONFLICT");
  });
  render(<FeatureConfig />);
  await voice();
  click("保存设置");
  const refresh = await screen.findByRole("button", { name: "重新读取" });
  expect(button("保存设置").disabled).toBe(true);
  fireEvent.click(refresh);
  await waitFor(() => expect((screen.getByLabelText("每 24 小时调用上限") as HTMLInputElement).value).toBe("25"));
  expect(calls.map(c => c.path)).toEqual(["", "/settings", ""]);
});


it("disables the active environment configuration before switching to console settings", async () => {
  const calls = install(() => json({ ...configured, revision: 0, enabled: true, source: "environment" }), () => json(configured));
  render(<FeatureConfig />);
  await voice();
  expect(button("保存设置").disabled).toBe(true);
  expect(button("模型试音").disabled).toBe(true);
  click("停用配音");
  await screen.findByText("已停用配音。");
  expect(calls.at(-1)).toMatchObject({ path: "/activation", body: { revision: 0, enabled: false } });
  expect(button("保存设置").disabled).toBe(false);
  expect(button("模型试音").disabled).toBe(false);
});

it("does not reuse a refreshed revision to overwrite settings after a trial conflict", async () => {
  let current: BailianTtsAdminView = configured;
  const calls = install(() => json(current), () => {
    current = { ...configured, maxCallsPerDay: 12, revision: 2 };
    return fail(409, "ADMIN_CONFIG_CONFLICT");
  });
  render(<FeatureConfig />);
  await voice();
  click("模型试音");
  click("确认并试音");
  const reload = await screen.findByRole("button", { name: "重新读取" });
  expect(calls.map(c => c.path)).toEqual(["", "/trial", ""]);
  expect(button("保存设置").disabled).toBe(true);
  fireEvent.click(reload);
  await waitFor(() => expect((screen.getByLabelText("每 24 小时调用上限") as HTMLInputElement).value).toBe("12"));
});
