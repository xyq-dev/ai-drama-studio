// Isolated upstream for the real login → Next → Nest → encrypted vault acceptance test.
// Browser requests are not intercepted and the test never reads a provider credential.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const endpoint = "/v1/images/generations";
const model = "gpt-image-2.5-sunburst";
const unpriced = "test-unpriced-png";
const imageKey = "fixture-not-a-real-image-key";
const statsPath = "/__fixture/ff-images";
const status = () => fetch("http://127.0.0.1:3841" + statsPath).then(r => r.json());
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
  const stats = { checks: 0, generated: 0, shared: 0, invalid: 0 };
  const seen = new Set();
  return {
    items,
    directory(request) {
      const bearer = request.headers.get("authorization");
      if (bearer === "Bearer " + sharedKey) return null;
      stats.checks++;
      if (bearer !== "Bearer " + imageKey) return new Response(null, { status: 403 });
      return Response.json({ object: "list", data: [{ id: "text.model", object: "model" }, ...items,
        { ...items[0], id: "unsupported-image", size: "512x512" }] });
    },
    async send(req) {
      const h = new Headers(req.headers), key = h.get("idempotency-key"), auth = h.get("authorization");
      const data = JSON.parse(req.body);
      if (req.url !== "https://api.playhubs.cn" + endpoint || req.method !== "POST"
        || (auth !== "Bearer " + imageKey && auth !== "Bearer " + sharedKey) || !key || seen.has(key)
        || data.model !== model || !data.prompt || data.size !== "1024x1536" || data.n !== 1
        || data.quality !== "max" || data.output_format !== "png" || data.response_format !== "b64_json") {
        stats.invalid++;
        throw Error("unexpected local FF image request");
      }
      seen.add(key);
      if (auth === "Bearer " + sharedKey) stats.shared++;
      else stats.generated++;
      return { status: 200, headers: { "x-request-id": randomUUID() },
        bytes: Buffer.from(JSON.stringify({ created: 1, data: [{ b64_json: png().toString("base64") }] })) };
    },
    register(app) { app.use(statsPath, (_req, res) => res.json(stats)); },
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
  await row(unpriced).getByText("缺报价").waitFor();
  assert.deepEqual((await read("models/ff-api-image")).models.map(x=>x.id).sort(), [model,unpriced].sort());
  assert.equal(await row("text.model").count(),0);
  assert.equal(await row("unsupported-image").count(),0);
  await button("更换密钥").click();
  await input.waitFor();
  assert.equal(await input.inputValue(),"");
  await shots("key");
  await button("取消",dialog).click();
  assert.deepEqual(await status(), { checks:3, generated:0, shared:0, invalid:0 });
  await button("测试",row(unpriced)).click();
  assert(await button("确认测试",dialog).isDisabled());
  await button("取消",dialog).click();
  await button("测试",row(model)).click();
  await dialog.getByText(/0\.18/).waitFor();
  await button("取消",dialog).click();
  const untested = await active("storyboard");
  assert.deepEqual(await status(), { checks:3, generated:0, shared:0, invalid:0 });
  await button("测试",row(model)).click();
  await button("确认测试",dialog).click();
  await dialog.getByRole("link", { name:"用于分镜生图" }).waitFor();
  assert.deepEqual(await active("storyboard"),untested);
  assert.deepEqual(await status(), { checks:3, generated:1, shared:0, invalid:0 });
  await dialog.getByRole("link", { name:"用于分镜生图" }).click();
  const provider = page.getByLabel("分镜生图渠道", { exact:true });
  const selected = page.getByLabel("分镜生图模型", { exact:true });
  await provider.waitFor();
  assert.equal(await provider.inputValue(),"ff-api-image");
  assert.equal(await selected.inputValue(),model);
  await button("保存并启用").click();
  await button("确认启用",dialog).click();
  await dialog.waitFor({state:"hidden"});
  await page.reload();
  await page.locator('[data-feature="storyboard"]').getByText("已启用",{exact:true}).waitFor();
  const live = await active("storyboard");
  assert.equal(live.vendor,"ff-api-image");
  assert.equal(live.model,model);
  assert.deepEqual(await active("writing"),originalWriting);
  await shots("features");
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
      model, provider: "ff-api", authorized: true, mime: "image/png", width:864, height:1536,
    });
  };
  await generate();
  assert.deepEqual(await status(), { checks:3, generated:2, shared:0, invalid:0 });
  await provider.selectOption("ff-api");
  assert(!(await selected.locator("option").allTextContents()).includes("grok-4.7"));
  await selected.selectOption(model);
  assert(await button("保存并启用").isDisabled());
  await button("试生成",page.locator('[data-feature="storyboard"]')).click();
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
  assert.deepEqual(await status(), { checks:3, generated:2, shared:2, invalid:0 });
  evidence.checks.ffImages = { catalogFilter:true, invalidKey:true, priceRequired:true,
    canceled:true, separateEnable:true, frameProvider:true, dedicatedAndShared:true, writingUnchanged:true, realCalls:0 };
  await page.goto(origin + "/admin/features");
}
