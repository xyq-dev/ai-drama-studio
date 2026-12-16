// Run only with admin-ai-models-isolated-server.mjs and the local Next preview.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
const password = process.env.ADMIN_MODELS_TEST_PASSWORD;
assert.equal(process.env.ADMIN_AI_MODELS_ISOLATED, "local-temporary-storage");
assert(password && process.env.ADMIN_AI_MODELS_RUNTIME_DIR);
const origin = "http://127.0.0.1:3822";
const out = process.env.ADMIN_AI_MODELS_REVIEW_DIR;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(9000);
const errors = [];
const keys = [password, randomUUID(), randomUUID(), randomUUID()];
const pending = [];
const writes = [];
const dialog = page.getByRole("dialog");
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const row = (name) => page.getByRole("article", { name });
page.on("pageerror", () => errors.push("page error"));
page.on("request", (r) => {
  if (r.method() !== "GET" && r.url().includes("/api/v1/admin/")) writes.push(new URL(r.url()).pathname);
});
page.on("response", (r) => {
  if (!r.url().includes("/api/v1/admin/")) return;
  if (!r.ok()) errors.push("HTTP " + r.status() + " " + new URL(r.url()).pathname);

  pending.push(
    r.text().then((body) => {
      if (keys.some((key) => body.includes(key))) errors.push("Unredacted response");
    }),
  );
});
async function shot(name, width) {
  await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(120);
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    "overflow " + width,
  );
  for (const el of await page.locator("article button:visible").all()) {
    const rect = await el.boundingBox();
    assert(rect && rect.x >= 0 && rect.x + rect.width <= width, "action clipped " + width);
  }
  const icons = await page.locator("article [data-icon]").evaluateAll((nodes) =>
    nodes.map((icon) => {
      const bounds = icon.closest("article").getBoundingClientRect();
      const rect = icon.getBoundingClientRect();
      return (
        rect.top >= bounds.top &&
        rect.bottom <= bounds.bottom &&
        rect.left >= bounds.left &&
        rect.right <= bounds.right
      );
    }),
  );
  assert.deepEqual(icons, [true, true, true, true], "glyph outside its row at " + width);
  const html = await page.content();
  assert(!keys.some((key) => html.includes(key)), "Unredacted content");
  if (out)
    await page.screenshot({ path: resolve(out, name + "-" + width + ".png"), fullPage: true });
}
try {
  await page.goto(origin + "/login");
  await page.locator('input[name="username"]').fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await button(page, "登录").click();
  await page.waitForURL((url) => url.pathname !== "/login");
  const fixture = await page.request.get(origin + "/api/v1/admin/models/vendors");
  assert(fixture.ok() && fixture.headers()["x-isolated-models"] === "local-temporary-storage", "Isolated API required");
  await page.goto(origin + "/admin/ai-models", { waitUntil: "networkidle" });
  await page
    .getByRole("navigation", { name: "模型管理" })
    .getByRole("link", { name: "阿里云百炼" })
    .click();
  await button(page, "配置生图").waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(writes.length, 0);
  assert(await button(row("镜头视频"), "查权限").isDisabled());
  for (const width of [390, 1440]) await shot("after", width);
  await button(page, "编辑设置").click();
  await dialog.getByRole("combobox", { name: "模型", exact: true }).click();
  await dialog.getByRole("option").filter({ hasText: "Qwen4-Max" }).click();
  await dialog.getByLabel("API Key", { exact: true }).fill(keys[1]);
  await dialog.getByLabel("业务空间 ID").fill("llm-isolated");
  await button(dialog, "保存设置").click();
  await dialog.waitFor({ state: "detached" });
  await button(page, "检测连接").click();
  await page.getByText("已读取模型列表", { exact: true }).waitFor();
  for (const [name, label, index] of [
    ["分镜生图", "媒体密钥", 2],
    ["角色配音", "配音密钥", 3],
  ]) {
    await button(row(name), label).click();
    const key = dialog.getByLabel("API Key", { exact: true });
    await key.fill("sk-sp-" + randomUUID());
    assert(await button(dialog, "保存密钥").isDisabled());
    await key.fill(keys[index]);
    if (index === 3) await dialog.getByLabel("业务空间 ID").fill("llm-isolated");
    await button(dialog, "保存密钥").click();
    await dialog.waitFor({ state: "detached" });
  }
  assert.equal(writes.length, 4);
  await page.reload({ waitUntil: "networkidle" });
  await row("镜头视频").getByText("待定价", { exact: true }).waitFor();
  await row("分镜生图").getByText("已定价", { exact: true }).waitFor();
  for (const name of ["分镜生图", "镜头视频", "角色配音"]) {
    await button(row(name), "查权限").click();
    const space = dialog.getByLabel("业务空间 ID");
    if (name === "角色配音") assert.equal(await space.inputValue(), "llm-isolated");
    else await space.fill("llm-isolated");
    await button(dialog, "查询权限").click();
    await dialog.getByText("当前空间已有推理权限").waitFor();
    await button(dialog, "关闭窗口").click();
  }
  assert.equal(writes.filter((path) => path.endsWith("/permissions")).length, 3);
  for (const [label, name] of [
    ["编剧", "剧本编写"],
    ["生图", "分镜生图"],
    ["配音", "角色配音"],
  ]) {
    await button(row(name), "配置" + label).click();
    assert(await dialog.getByRole("combobox", { name: "调用渠道" }).isDisabled());
    await button(dialog, "保存草稿").click();
    await dialog.getByText("草稿已保存 · 待验证").waitFor();
    const count = writes.length;
    await button(dialog, "验证草稿").click();
    await button(page, "确认验证").waitFor();
    assert.equal(writes.length, count);
    await button(page, "确认验证").click();
    await dialog.getByText("检测通过", { exact: true }).waitFor();
    await button(dialog, "确认启用").click();
    await button(page.getByRole("dialog", { name: "确认启用" }), "确认启用").click();
    await row(name)
      .getByText(/^已绑定/)
      .waitFor();
  }
  await page.reload({ waitUntil: "networkidle" });
  await row("剧本编写").getByText("已绑定 · qwen4-max").waitFor();
  await row("角色配音").getByText("已绑定 · qwen3-tts-flash").waitFor();
  for (const width of [1440, 390, 320]) await shot("bound", width);
  await button(row("角色配音"), "配音密钥").click();
  await button(dialog, "更换").click();
  assert.equal(await dialog.getByLabel("API Key", { exact: true }).inputValue(), "");
  await button(dialog, "取消").click();
  await Promise.all(pending);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: isolated Bailian browser, three feature bindings, four catalog lookups, credential isolation, desktop and mobile",
  );
} catch (e) {
  console.error(errors, writes);
  console.error(
    (await page.locator("body").innerText())
      .split("\n")
      .slice(-24)
      .join(" ")
      .replace(/[0-9a-f]{8}-[0-9a-f-]+/gu, "[redacted]"),
  );
  throw e;
} finally {
  await browser.close();
}
