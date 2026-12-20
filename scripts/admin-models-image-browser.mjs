// Isolated upstream for the real login → Next → Nest → encrypted vault acceptance test.
// No fabricated browser receipts. One response is dropped after the real local API accepts it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const endpoint = "/v1/images/generations";
const model = "gpt-image-2.6-flare";
const pricing = { currency: "CNY", unit: "image", unit_price: "1.5", version: 4 };
const unpriced = "test-unpriced-png";
const imageKey = "fixture-not-a-real-image-key";
const statsPath = "/__fixture/ff-images";
const fixtureUrl = "http://127.0.0.1:3841" + statsPath;
const status = () => fetch(fixtureUrl).then(r => r.json());
async function changeDirectory(mode) {
  const result = await fetch(fixtureUrl, { method: "POST", headers: {
    "x-fixture-run": process.env.ADMIN_MODELS_TEST_PASSWORD, "x-fixture-mode": mode,
  } });
  assert.equal(result.status, 204);
}
function png() {
  function chunk(type, bytes) {
    const header = Buffer.alloc(8), sum = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    header.write(type, 4);
    sum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), bytes])));
    return Buffer.concat([header, bytes, sum]);
  }
  const info = Buffer.alloc(13);
  info.writeUInt32BE(1024); info.writeUInt32BE(1536, 4); info[8] = 8; info[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"), chunk("IHDR",info),
    chunk("IDAT",deflateSync(Buffer.alloc((1024 * 3 + 1) * 1536))), chunk("IEND",Buffer.alloc(0))]);
}

export function imageFixture(sharedKey) {
  const items = [model, unpriced].map(id => ({
    id, object: "model", owned_by: "ff", api_type: "image", billing_unit: "image",
    endpoint, size: "1024x1536", output_format: "png", quality: "max",
  }));
  items[0].pricing = pricing;
  let dedicated = pricing;
  let nextFailure;
  let gatewayKey;
  const receiptId = randomUUID();
  const stats = { checks: 0, generated: 0, shared: 0, invalid: 0 };
  const seen = new Set();
  return {
    items,
    directory(request) {
      const bearer = request.headers.get("authorization");
      if (bearer === "Bearer " + sharedKey) return null;
      stats.checks++;
      if (bearer !== "Bearer " + imageKey) return new Response(null, { status: 403 });
      if (!dedicated) return new Response(null, { status: 503 });
      return Response.json({ object: "list", data: [{ id: "text.model", object: "model" },
        { ...items[0], pricing: dedicated }, items[1], { ...items[0], id: "unsupported-image", size: "512x512" }] });
    },
    receipt(req) {
      if (req.method !== "GET" || req.redirect !== "error" || req.cache !== "no-store"
        || !gatewayKey || req.headers.get("idempotency-key") !== gatewayKey
        || req.headers.get("authorization") !== "Bearer " + sharedKey) {
        stats.invalid++;
        return new Response(null, { status: 403 });
      }
      return Response.json({ request_id: receiptId, model, status: "failed", billing_status: "no_charge",
        charged_cny: "0", error_code: "image_upstream_http_429" });
    },
    async send(req) {
      const h = new Headers(req.headers), key = h.get("idempotency-key"), auth = h.get("authorization");
      const data = JSON.parse(req.body);
      const expected = auth === "Bearer " + sharedKey ? pricing : dedicated;
      if (req.url !== "https://api.playhubs.cn" + endpoint || req.method !== "POST"
        || (auth !== "Bearer " + imageKey && auth !== "Bearer " + sharedKey) || !key || seen.has(key)
        || req.timeoutMs !== 210_000 || !expected || data.expected_price_version !== expected.version
        || data.max_unit_price_cny !== expected.unit_price
        || data.model !== model || !data.prompt || data.size !== "1024x1536" || data.n !== 1
        || data.quality !== "max" || data.output_format !== "png" || data.response_format !== "b64_json") {
        stats.invalid++;
        throw Error("unexpected local FF image request");
      }
      seen.add(key);
      if (auth === "Bearer " + sharedKey) stats.shared++;
      else stats.generated++;
      const failure = nextFailure;
      nextFailure = undefined;
      if (failure === "timeout") return {
        status: 504, headers: { "x-request-id": randomUUID(), "content-type": "application/json" },
        bytes: Buffer.from(JSON.stringify({ error: { code: "image_upstream_timeout", message: "fixture-only-message" } })),
      };
      if (failure === "gateway") gatewayKey = key;
      if (failure === "gateway") return { status: 502, headers: {}, bytes: Buffer.from("Bad Gateway") };
      return { status: 200, headers: { "x-request-id": randomUUID() },
        bytes: Buffer.from(JSON.stringify({ created: 1, data: [{ b64_json: png().toString("base64") }] })) };
    },
    register(app, vault) {
      app.use(statsPath, async (req, res) => {
        if (req.method === "GET") return res.json(stats);
        if (req.method !== "POST" || !process.env.ADMIN_MODELS_TEST_PASSWORD ||
          req.headers["x-fixture-run"] !== process.env.ADMIN_MODELS_TEST_PASSWORD) return res.sendStatus(403);
        switch (req.headers["x-fixture-mode"]) {
          case "reprice": dedicated = { ...pricing, version: 5, unit_price: "1.75" }; break;
          case "offline": dedicated = null; break;
          case "restore": dedicated = { ...pricing, version: 6 }; break;
          case "timeout": case "gateway": nextFailure = req.headers["x-fixture-mode"]; break;
          case "expire": {
            // Age only the local fixture cache, without waiting a full TTL in the browser suite.
            const snapshot = await vault.read();
            await vault.update(doc => { doc.ffApiImage.syncedAt = new Date(0).toISOString(); }, snapshot.revision);
            break;
          }
          default: return res.sendStatus(400);
        }
        res.sendStatus(204);
      });
    },
  };
}

export async function checkFfImages(page, output, evidence) {
  const origin = new URL(page.url()).origin;
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const read = async path => {
    const r = await page.request.get(origin + "/api/v1/admin/" + path);
    assert.equal(r.status(), 200);
    assert.match(r.headers()["cache-control"], /no-store/);
    const body = await r.json();
    assert(!JSON.stringify(body).includes(imageKey));
    return body;
  };
  const active = async feature => (await read("features")).features.find(f => f.feature === feature).live;
  const originalWriting = await active("writing");
  const storyboard = page.locator('[data-feature="storyboard"]');
  const provider = page.getByLabel("分镜生图渠道", { exact:true });
  const selected = page.getByLabel("分镜生图模型", { exact:true });
  const settings = page.getByRole("dialog", { name:"分镜生图设置", exact:true });
  const openSettings = () => button("生图设置",storyboard).click();
  const modes = { off:"关闭生图", test:"仅管理员试生成", live:"开放给创作者" };
  const modeControl = mode => settings.getByRole("radio", { name:modes[mode], exact:true });
  const cap = settings.getByLabel("单张费用上限（元）", { exact:true });
  const save = button("保存设置",settings);
  const shots = async name => {
    for (const [device, width, height] of [["mobile",390,844], ["desktop",1440,1000]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0,0); });
      assert(await page.evaluate(token => !JSON.stringify([localStorage, sessionStorage,
        document.body.innerHTML, document.cookie, location.href]).includes(token), imageKey));
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "overflow in " + name);
      const file = "models-" + name + "-" + device + ".png";
      await page.screenshot({ path: resolve(output,file), animations: "disabled" });
      evidence.screenshots.push({ file, width, height });
    }
  };

  async function saveAccess(mode, limit, capture) {
    const previous = (await read("features")).frameSettings;
    const before = await status();
    await modeControl(mode).check();
    if (mode !== "off") {
      await cap.fill(limit);
      assert(await save.isDisabled(), "Paid access requires explicit confirmation");
      await settings.getByRole("checkbox", {name:"我已了解生图费用",exact:true}).check();
    }
    if (capture) await shots(capture);
    const result = page.waitForResponse(r => r.url().endsWith("/features/storyboard/settings") && r.request().method() === "PUT");
    await save.click();
    const response = await result;
    assert.equal(response.status(),200);
    await settings.waitFor({ state:"hidden" });
    const persisted = (await read("features")).frameSettings;
    assert.deepEqual(persisted, (await response.json()).frameSettings);
    assert.equal(persisted.mode, mode);
    assert.equal(persisted.source, "admin");
    assert(persisted.version > previous.version);
    if (mode !== "off") {
      assert.equal(Number(persisted.maxSingleCny), Number(limit));
      assert.equal(persisted.receiptReady, true);
    }
    assert(!Object.keys(persisted).some(k => /key|secret|token/i.test(k)));
    const after = await status();
    for (const name of ["generated", "shared", "invalid"]) assert.equal(after[name], before[name]);
  }

  // A platform administrator can open the dialog before any dedicated image key, trial, or activation.
  assert.equal((await read("features")).frameSettings.mode,"off");
  await openSettings();
  assert(await modeControl("off").isChecked());
  await button("取消",settings).click();
  await settings.waitFor({state:"hidden"});
  await page.goto(origin + "/admin/ai-models");
  await button("填入密钥").click();
  const input = dialog.getByLabel("API Key", { exact: true });
  assert.equal(await input.getAttribute("type"), "password");
  await shots("add-key");
  await input.fill("fixture-no-image-permission");
  await button("检测连接",dialog).click();
  await dialog.getByRole("alert").first().waitFor();
  assert.equal((await read("models/ff-api-image")).keyConfigured,false);
  await input.fill(imageKey);
  await button("检测连接",dialog).click();
  await button("保存密钥",dialog).waitFor();
  assert.equal((await read("models/ff-api-image")).keyConfigured,false);
  assert.deepEqual(await status(), { checks:2, generated:0, shared:0, invalid:0 });
  // Changing the input must invalidate a successful connection test.
  await input.fill("fixture-not-the-checked-key");
  await button("检测连接",dialog).waitFor();
  assert.equal(await button("保存密钥",dialog).count(),0);
  await input.fill(imageKey);
  await button("检测连接",dialog).click();
  await button("保存密钥",dialog).click();
  await dialog.waitFor({state:"hidden"});
  const row = id => page.locator('[data-model="'+id+'"]');
  await row(model).waitFor();
  await row(unpriced).getByText("未获取报价", {exact:true}).waitFor();
  const singlePrice = /¥1\.50\s*\/\s*张/;
  await row(model).getByText(singlePrice).waitFor();
  const catalog = await read("models/ff-api-image");
  assert.deepEqual(catalog.models.map(x=>x.id).sort(), [model,unpriced].sort());
  assert.deepEqual(catalog.models.find(x=>x.id === model).pricing, pricing);
  assert(!catalog.models.find(x=>x.id === unpriced).pricing);
  assert(catalog.syncedAt && catalog.status === "listed");
  assert.equal(await row("text.model").count(),0);
  assert.equal(await row("unsupported-image").count(),0);
  await button("更换密钥").click();
  await input.waitFor();
  assert.equal(await input.inputValue(),"");
  await shots("key");
  await button("取消",dialog).click();
  assert.deepEqual(await status(), { checks:3, generated:0, shared:0, invalid:0 });
  assert(await button("测试",row(unpriced)).isDisabled());
  // Follow the disabled probe directly to the settings for this exact channel and model.
  await button("测试",row(model)).click();
  const manage = dialog.getByRole("link", { name:"去生图设置", exact:true });
  await manage.waitFor();
  assert.equal(await button("确认测试",dialog).count(),0);
  await shots("frame-blocked");
  await manage.click();
  await settings.waitFor();
  assert.equal(await provider.inputValue(),"ff-api-image");
  assert.equal(await selected.inputValue(),model);
  await modeControl("test").check();
  assert.equal(Number(await cap.inputValue()),1.5);
  await cap.fill("0");
  assert.equal(await cap.getAttribute("aria-invalid"),"true");
  assert(await save.isDisabled());
  await saveAccess("test","2.00","frame-settings");
  assert.equal(new URL(page.url()).searchParams.get("settings"),null);
  await page.reload();
  await storyboard.getByText("仅试生成",{exact:true}).waitFor();
  await openSettings();
  assert(await modeControl("test").isChecked());
  assert.equal(Number(await cap.inputValue()),2);
  await button("取消",settings).click();
  await settings.waitFor({state:"hidden"});
  await page.goto(origin + "/admin/ai-models");
  await button("测试",row(model)).click();
  await dialog.getByText(singlePrice).waitFor();
  await shots("quote");
  await button("取消",dialog).click();
  const untested = await active("storyboard");
  assert.deepEqual(await status(), { checks:3, generated:0, shared:0, invalid:0 });
  // A stale confirmation must not submit even when the old price is below the cost ceiling.
  await button("测试",row(model)).click();
  await dialog.getByText(singlePrice).waitFor();
  await changeDirectory("reprice");
  const refused = page.waitForResponse(r => r.url().endsWith("/features/storyboard/test") && r.request().method() === "POST");
  await button("确认测试",dialog).click();
  const conflict = await refused;
  assert.equal(conflict.status(), 409);
  assert.equal((await conflict.json()).error.code, "FEATURE_IMAGE_PRICE_CHANGED");
  await dialog.getByRole("alert").filter({ hasText: /报价已变化/ }).waitFor();
  await button("关闭",dialog).last().click();
  assert.deepEqual(await status(), { checks:4, generated:0, shared:0, invalid:0 });
  await button("刷新报价").click();
  await row(model).getByText(/¥1\.75\s*\/\s*张/).waitFor();
  assert.deepEqual((await read("models/ff-api")).models.find(x=>x.id === model).pricing, pricing);
  await changeDirectory("offline");
  await button("刷新报价").click();
  await page.getByText(/同步失败/).first().waitFor();
  assert.equal(await row(model).count(),0);
  assert.deepEqual((await read("models/ff-api-image")).models,[]);
  await changeDirectory("restore");
  await button("刷新报价").click();
  await row(model).getByText(singlePrice).waitFor();
  const restored = await read("models/ff-api-image");
  assert.deepEqual(restored.models.find(x=>x.id === model).pricing, { ...pricing, version:6 });
  assert.deepEqual(await status(), { checks:7, generated:0, shared:0, invalid:0 });
  await button("测试",row(model)).click();
  await dialog.getByText(singlePrice).waitFor();
  const featuresUrl = origin + "/api/v1/admin/features";
  const testUrl = featuresUrl + "/storyboard/test";
  const isRead = r => r.url() === featuresUrl && r.request().method() === "GET";
  // Simulate losing the initial acknowledgement. Forward this POST exactly once, then
  // discard the response. Recovery must read the same draft through Next and Nest.
  let droppedStatus;
  await page.route(testUrl, async route => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    droppedStatus = response.status();
    await route.abort("connectionreset");
  }, { times: 1 });
  const recovered = page.waitForResponse(r => droppedStatus !== undefined && isRead(r));
  await button("确认测试",dialog).click();
  assert.equal((await recovered).status(),200);
  assert.equal(droppedStatus,202);
  await dialog.getByRole("link", { name:"用于分镜生图" }).waitFor();
  assert.deepEqual(await active("storyboard"),untested);
  assert.deepEqual(await status(), { checks:8, generated:1, shared:0, invalid:0 });
  await dialog.getByRole("link", { name:"用于分镜生图" }).click();
  await provider.waitFor();
  assert.equal(await provider.inputValue(),"ff-api-image");
  assert.equal(await selected.inputValue(),model);
  assert(await button("保存并启用").isDisabled());
  await openSettings();
  await page.setViewportSize({width:390,height:844});
  await saveAccess("live","2.00");
  assert.deepEqual(await active("storyboard"),untested);
  await button("保存并启用").click();
  await button("确认启用",dialog).click();
  await dialog.waitFor({state:"hidden"});
  await changeDirectory("expire");
  const automatic = page.waitForResponse(r => r.url().endsWith("/models/ff-api-image/sync") &&
    r.request().method() === "POST" && r.request().postDataJSON().ifStale === true);
  await page.reload();
  assert((await automatic).ok());
  await storyboard.getByText("已启用",{exact:true}).waitFor();
  await storyboard.getByText(singlePrice).first().waitFor();
  assert(Date.parse((await read("models/ff-api-image")).syncedAt) > 0);
  const live = await active("storyboard");
  assert.equal(live.vendor,"ff-api-image");
  assert.equal(live.model,model);
  assert.deepEqual(await active("writing"),originalWriting);
  await shots("features");
  // The phone's first viewport ends above this control. Capture the scrolled state as well.
  await page.setViewportSize({ width:390, height:844 });
  await storyboard.evaluate(element => element.scrollIntoView({ block:"center", behavior:"instant" }));
  for (const item of [storyboard.getByText(singlePrice).first(), button("刷新报价",storyboard), button("试生成",storyboard), button("生图设置",storyboard)]) {
    const rect = await item.boundingBox();
    assert(rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 390 && rect.y + rect.height <= 844);
  }
  const file = "models-pricing-mobile.png";
  await page.screenshot({ path:resolve(output,file), animations:"disabled" });
  evidence.screenshots.push({ file, width:390, height:844 });
  await page.setViewportSize({ width:1440, height:1000 });
  await page.goto(origin + "/admin/ai-models");
  await row(model).getByText(/已验证|已启用/).waitFor();
  await shots("channels");
  await page.goto(origin + "/admin/features?feature=storyboard");
  await provider.waitFor();
  const generate = async () => {
    const result = await fetch("http://127.0.0.1:3841/__fixture/activated-frame", {
      method: "POST", headers: { "x-fixture-run": process.env.ADMIN_MODELS_TEST_PASSWORD },
    });
    assert.equal(result.status,200);
    assert.deepEqual(await result.json(), {
      model, provider: "ff-api", price: "1.50000000", authorized: true, mime: "image/png", width:864, height:1536,
    });
  };
  const before = await status();
  assert(before.checks >= 10, "Enable and expired directory must re-read the current tariff");
  await generate();
  assert.deepEqual(await status(), { checks:before.checks + 2, generated:2, shared:0, invalid:0 });
  const selectAndSync = async (control, value) => {
    const refreshed = page.waitForResponse(r => r.url().endsWith("/models/ff-api/sync") &&
      r.request().method() === "POST" && !r.request().postDataJSON().ifStale);
    await control.selectOption(value);
    assert((await refreshed).ok());
  };
  await selectAndSync(provider, "ff-api");
  assert(!(await selected.locator("option").allTextContents()).includes("grok-4.7"));
  await selectAndSync(selected, unpriced);
  await storyboard.getByText("未获取报价", {exact:true}).waitFor();
  assert(await button("试生成",storyboard).isDisabled());
  await selectAndSync(selected, model);
  await storyboard.getByText(singlePrice).first().waitFor();
  assert(await button("保存并启用").isDisabled());
  await button("试生成",storyboard).click();
  await button("确认测试",dialog).click();
  await dialog.getByText(/测试已通过/).waitFor();
  await button("关闭",dialog).last().click();
  assert.deepEqual(await active("storyboard"),live);
  await button("保存并启用").click();
  await button("确认启用",dialog).click();
  await dialog.waitFor({state:"hidden"});
  assert.equal((await active("storyboard")).vendor,"ff-api");
  assert.deepEqual(await active("writing"),originalWriting);
  await generate();
  assert.deepEqual(await status(), { checks:before.checks + 2, generated:2, shared:2, invalid:0 });
  // Saved access policy must apply immediately to the previously enabled shared binding as well.
  const shared = await active("storyboard");
  for (const [mode, limit, code] of [
    ["live","1.49","FRAME_PRICE_EXCEEDED"], ["test","2.00","FRAME_GENERATION_DISABLED"],
    ["off",null,"FRAME_GENERATION_DISABLED"],
  ]) {
    await openSettings();
    await saveAccess(mode,limit);
    const result = await fetch("http://127.0.0.1:3841/__fixture/activated-frame", {
      method: "POST", headers: { "x-fixture-run": process.env.ADMIN_MODELS_TEST_PASSWORD, "x-fixture-mode":"quote" },
    });
    assert.equal(result.status,409);
    assert.deepEqual(await result.json(),{code});
    assert.deepEqual(await active("storyboard"),shared);
    assert.equal(await button("试生成",storyboard).isDisabled(),mode !== "test");
  }
  assert.deepEqual(await active("writing"),originalWriting);
  assert.equal((await status()).shared,2);
  // Only a native FF timeout with a trusted receipt proves a release. A bare
  // intermediary error must stay uncertain and must not offer a blind retry.
  await openSettings();
  await saveAccess("test","2.00");
  const failProbe = async (mode, expected, calls) => {
    await changeDirectory(mode);
    await button("试生成",storyboard).click();
    const accepted = page.waitForResponse(r => r.url() === testUrl && r.request().method() === "POST");
    await button("确认测试",dialog).click();
    assert.equal((await accepted).status(),202);
    await dialog.getByText(expected).first().waitFor();
    assert.equal(await dialog.getByText(/fixture-only-message|Bad Gateway/).count(),0);
    assert.equal(await button("确认测试",dialog).count(),0);
    assert.equal((await status()).shared,calls);
    assert.deepEqual(await active("storyboard"),shared);
  };
  await failProbe("timeout",/未扣费|不扣费/,3);
  assert.match(await dialog.innerText(),/超时/);
  await shots("probe-timeout");
  await button("关闭",dialog).last().click();
  await failProbe("gateway",/可能已计费|待核实|未确认/,4);
  const lookup = button("查询原结果",dialog);
  await lookup.waitFor();
  assert.doesNotMatch(await dialog.innerText(),/未扣费|不扣费/);
  await shots("probe-unknown");
  const beforeLookup = await status();
  const writes = [];
  const recordWrite = req => {
    if (req.url().startsWith(featuresUrl) && req.method() !== "GET") writes.push(req.method());
  };
  page.on("request",recordWrite);
  const reread = page.waitForResponse(isRead);
  await lookup.click();
  assert.equal((await reread).status(),200);
  const receipt = page.waitForResponse(r => r.url().startsWith(featuresUrl + "/storyboard/receipt?")
    && r.request().method() === "GET");
  await button("核对 FF API 扣费", dialog).click();
  assert.equal((await receipt).status(),200);
  await dialog.getByText(/FF API 确认未扣费/).waitFor();
  assert.match(await dialog.innerText(), /FF API 请求号/);
  assert.equal(await button("确认测试",dialog).count(), 0);
  await shots("probe-receipt");
  await button("关闭",dialog).last().click();
  await button("试生成",storyboard).click();
  const confirm = button("确认测试",dialog);
  const acknowledge = dialog.getByRole("checkbox");
  assert(await confirm.isDisabled());
  assert(!(await acknowledge.isChecked()));
  await acknowledge.check();
  assert(await confirm.isEnabled());
  await button("关闭",dialog).first().click();
  page.off("request",recordWrite);
  assert.deepEqual(writes,[]);
  assert.deepEqual(await status(),beforeLookup);
  assert.deepEqual(await active("storyboard"),shared);
  assert.deepEqual(await active("writing"),originalWriting);
  await openSettings();
  await saveAccess("off",null);
  evidence.checks.probeRecovery = { droppedAcknowledgement:true, nativeTimeout:true,
    ambiguousGateway:true, readOnlyReceipt:true, readOnlyLookup:true, repeatConsent:true, realCalls:0 };
  evidence.checks.frameSettings = { noEnvironmentFlags:true, catalogShortcut:true, explicitConsent:true,
    survivesReload:true, trialOnly:true, separateActivation:true, capEnforced:true, offEnforced:true, realCalls:0 };
  evidence.checks.ffImages = { catalogFilter:true, invalidKey:true, priceRequired:true,
    priceRefresh:true, selectionRefresh:true, staleConfirmationBlocked:true, stalePriceCleared:true, automaticRefresh:true,
    canceled:true, separateEnable:true, frameProvider:true, dedicatedAndShared:true, writingUnchanged:true, realCalls:0 };
  await page.goto(origin + "/admin/features");
}
