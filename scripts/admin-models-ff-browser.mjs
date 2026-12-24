// Test harness only. No provider transport, administrative test switch or fixture route ships in the application.
import { imageFixture } from "./admin-models-image-browser.mjs";
import assert from "node:assert/strict";
import { resolve } from "node:path";
const loopback = "http://127.0.0.1:3841";
const models = ["grok-4.7", "gpt-6.2-sol"];
const key = "fixture-not-a-real-channel-key";
const statsPath = "/__fixture/ff-requests";
const pricing = { currency: "CNY", unit: "million_tokens", version: 3,
  time_policy: "beijing_half_v1", time_band: "off_peak",
  rates: { input: "1", output: "4", cache_read: "0.02", cache_write: "0.063" } };

export function ffFixture() {
  const images = imageFixture(key);
  const calls = { catalog: 0, probes: 0, invalid: 0 };
  const fetchMock = async (input, init) => {
    const req = new Request(input, init);
    if (req.url === "https://api.playhubs.cn/v1/images/receipt") return images.receipt(req);
    if (req.url === "https://api.playhubs.cn/v1/models" && req.method === "GET") {
      const imageOnly = images.directory(req);
      if (imageOnly) return imageOnly;
    }
    if (req.headers.get("authorization") === "Bearer " + key) {
      if (req.url === "https://api.playhubs.cn/v1/models" && req.method === "GET") {
        calls.catalog++;
        return Response.json({ object: "list", data: [...models.map(id => ({ id, object: "model", pricing })), ...images.items] });
      }
      if (req.url === "https://api.playhubs.cn/v1/chat/completions" && req.method === "POST") {
        const body = await req.json();
        if (body.model === models[0] && body.messages?.length && !body.stream && !body.tools) {
          calls.probes++;
          return Response.json({ id: "fixture-response", model: body.model, object: "chat.completion",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"title":"雨夜重逢"}' } }],
            usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 } });
        }
      }
    }
    calls.invalid++;
    throw new Error("Unexpected request to local FF fixture");
  };
  return { fetchMock, imageTransport: images.send, register: (app, vault) => {
    images.register(app, vault);
    app.use(statsPath, (_req, res) => res.json(calls));
  } };
}

export async function checkFfBindings(page, output, evidence) {
  const button = name => page.getByRole("button", {name, exact:true});
  const expectCalls = async (catalog, probes) =>
    assert.deepEqual(await (await fetch(loopback + statsPath)).json(), {catalog,probes,invalid:0});
  const live = async () => {
    const state = await page.evaluate(async () => (await fetch("/api/v1/admin/features")).json());
    assert(!JSON.stringify(state).includes(key));
    return state.features.find(item => item.feature === "writing").live;
  };
  const shot = async name => {
    await page.evaluate(async () => {window.scrollTo(0,0);await document.fonts.ready;});
    assert(!await page.evaluate(secret => document.documentElement.outerHTML.includes(secret) ||
      JSON.stringify([Object.values(localStorage),Object.values(sessionStorage)]).includes(secret),key));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const file = "ff-" + name + ".png";
    await page.screenshot({ path: resolve(output, file), animations: "disabled" });
    evidence.screenshots.push({ file, ...page.viewportSize() });
  };
  page.setDefaultTimeout(8000);
  const tabs = page.getByRole("navigation", { name: "模型管理" });
  const openFf = async () => {
    await button("配置编剧").waitFor();
    assert.equal(await page.getByRole("region", { name: "FF API 接入" }).count(), 0);
    assert.equal(await button("同步模型").count(), 0);
    await tabs.getByRole("link", { name: "渠道与密钥", exact: true }).click();
    await tabs.locator('a[aria-current="page"][href="/admin/ai-models"]').waitFor();
    if (page.viewportSize().width > 900) await page.getByRole("link", {name:"FF API 接入设置"}).click();
    else await page.goto(new URL("/admin/ai-models/ff-api", page.url()).href);
    await page.getByRole("region", { name: "FF API 接入" }).waitFor();
  };
  const original = await live();
  await openFf();
  await button("添加密钥").click();
  assert.equal(await page.getByLabel("服务地址").inputValue(), "https://api.playhubs.cn/v1");
  await page.getByLabel("API Key",{exact:true}).fill(key);
  await button("保存密钥").click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  // Saving a new shared key must fetch its own directory without a paid probe.
  await expectCalls(1,0);
  const saved = await (await page.request.get(new URL("/api/v1/admin/models/ff-api", page.url()).href)).json();
  assert.deepEqual(saved.models.find(item => item.id === models[0])?.pricing, pricing);
  assert(saved.syncedAt && saved.status === "listed");
  await button("管理密钥").waitFor();
  await shot("desktop-settings");
  await button("同步模型").click();
  await button("查看模型目录").click();
  await page.getByRole("searchbox").fill(models[0]);
  assert.equal(await button("用于编剧").count(),1);
  await button("用于编剧").click();
  await button("保存草稿").click();
  await button("验证草稿").waitFor();
  await expectCalls(2,0);
  assert.deepEqual(await live(),original);
  await shot("desktop-draft");
  await page.reload();
  await button("配置编剧").click();
  await button("验证草稿").click();
  await page.getByText(/可能产生供应商费用/).waitFor();
  await button("取消").click();
  await expectCalls(2,0);
  await button("验证草稿").click();
  await button("确认验证").dblclick();
  await button("确认启用").waitFor();
  await expectCalls(2,1);
  assert.deepEqual(await live(),original);
  await button("确认启用").click();
  await page.getByRole("dialog",{name:"确认启用"}).getByRole("button",{name:"确认启用"}).click();
  await page.waitForFunction(name => document.querySelector('select[aria-label="编剧模型"]')?.value === name, models[0]);
  const homeStatus = page.getByRole("region", { name: "首页自动创作" });
  await homeStatus.getByText("配置就绪").waitFor();
  await homeStatus.getByText("FF API · " + models[0]).waitFor();
  await page.reload();
  assert.equal((await live()).vendor,"ff-api");
  assert.equal((await live()).model,models[0]);
  await page.waitForFunction(name => document.querySelector('select[aria-label="编剧模型"]')?.value === name, models[0]);
  await homeStatus.getByText("配置就绪").waitFor();
  await homeStatus.getByText("FF API · " + models[0]).waitFor();
  await expectCalls(2,1);
  await shot("desktop");
  const start = page.url();
  await page.setViewportSize({width:390,height:844});
  await shot("mobile");
  await openFf();
  await button("管理密钥").waitFor();
  await shot("mobile-settings");
  await button("查看模型目录").click();
  await page.getByRole("searchbox").fill(models[1]);
  await button("用于编剧").click();
  await button("保存草稿").waitFor();
  await shot("mobile-edit");
  // Navigate away without saving. Read-only browsing cannot change the live selection.
  await page.goto(start);
  await page.getByRole("link",{name:"渠道与密钥",exact:true}).click();
  const deepseek = page.locator('[data-channel="deepseek"]');
  await page.getByLabel("切换接入渠道").selectOption("deepseek");
  await button("添加密钥").waitFor();
  const channelIds = () => page.locator("[data-channel]").evaluateAll(items => items.map(item => item.dataset.channel));
  assert.deepEqual(await channelIds(), ["ff-api-image", "deepseek", "bailian-tts", "ff-api"]);
  await button("添加密钥").click();
  await page.getByLabel("API Key", {exact: true}).fill("fake-deepseek-admin-browser-key-not-real");
  await button("保存密钥").click();
  await button("管理密钥").waitFor();
  await shot("mobile-channels");
  await page.setViewportSize({width:1440,height:1000});
  await shot("desktop-channels");
  await tabs.getByRole("link", { name: "功能配置", exact: true }).click();
  await tabs.locator('a[aria-current="page"][href="/admin/features"]').waitFor();
  assert.equal((await live()).model,models[0]);
  await expectCalls(2,1);
  assert.equal(await button("配置配音").count(), 0);
  await page.getByLabel("分镜生图渠道", { exact: true }).waitFor();
  await button("配置编剧").click();
  const vendor = page.getByRole("combobox", {name:"调用渠道"});
  await vendor.waitFor();
  const values = await vendor.locator("option").evaluateAll(items => items.filter(item => !item.disabled).map(item => item.value));
  assert.deepEqual(values.sort(), ["deepseek", "ff-api"]);
  await vendor.selectOption("deepseek");
  await shot("desktop-deepseek");
  await button("关闭面板").click();
  await expectCalls(2,1);
  const origin = new URL(start).origin;
  for (const path of ["ai-models/openai", "ai-models/bailian", "ai-models/anthropic", "ai-models/minimax", "media-keys"]) {
    await page.goto(origin + "/admin/" + path);
    await page.waitForURL(origin + "/admin/ai-models");
    await deepseek.getByRole("button", {name:"管理密钥"}).waitFor();
    assert.deepEqual(await channelIds(), ["ff-api-image", "deepseek", "bailian-tts", "ff-api"]);
  }
  await page.goto(start);
  assert.equal((await live()).model, models[0]);
  evidence.checks.channels = { visible: ["ff-api-image", "deepseek", "bailian-tts", "ff-api"], retiredLinksRedirected: true, isolatedKeys: true };
  evidence.checks.ffApi = { model: models[0], mockDirectoryCalls:2, mockWritingCalls:1, realProviderCalls:0, costCancel:true, survivesReload:true };
}
