// Local test fixture only. The API and browser never need a real provider credential.
import assert from "node:assert/strict";
import { resolve } from "node:path";
const fake = "sk-browser-tts-fixture";
const workspaceId = "llm-browser-test";

export function ttsFixture() {
  const seen = new Set();
  const request = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer " + fake);
    assert.equal(init.redirect, "error");
    const base = "https://" + workspaceId + ".cn-beijing.maas.aliyuncs.com/api/v1";
    if (url === base + "/models?page_no=1&page_size=1" && init.method === "GET") {
      return Response.json({ success: true, output: { models: [{ model: "fixture" }] } });
    }
    assert.equal(url, base + "/services/audio/tts/SpeechSynthesizer");
    assert.equal(init.method, "POST");
    const payload = JSON.parse(init.body);
    assert.equal(payload.input.voice, "longanlingxin_v3.1");
    assert.equal(payload.model, "qwen-audio-3.1-tts-plus");
    const pcm = Buffer.alloc(48000);
    for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(Math.sin(i * Math.PI / 40) * 3200), 2 * i);
    const part = "data:" + JSON.stringify({ output: { type: "sentence-synthesis", audio: { data: pcm.toString("base64") } } });
    return new Response(part + '\n\ndata:{"output":{"finish_reason":"stop"}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  };
  return { request, reserveFor: limit => async ({ key, actorId, sample }) => {
    assert.equal(actorId, "server-owner");
    assert.equal(sample, true);
    assert.equal(limit, 42);
    assert(!seen.has(key));
    seen.add(key);
    return async () => {};
  } };
}

export async function checkBailian(page, output, evidence) {
  const origin = new URL(page.url()).origin;
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const calls = [];
  const capture = request => {
    if (request.url().includes("/admin/bailian-tts/")) calls.push(new URL(request.url()).pathname.split("/").pop());
  };
  const read = async () => {
    const result = await page.request.get(origin + "/api/v1/admin/bailian-tts");
    assert.equal(result.status(), 200);
    assert.equal(result.headers()["cache-control"], "private, no-store");
    const view = await result.json();
    assert(!("apiKey" in view) && !JSON.stringify(view).includes(fake));
    return view;
  };
  const shots = async name => {
    for (const [device,width,height] of [["mobile",390,844],["desktop",1440,1000]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready);
      const bounds = await page.evaluate(secret => {
        const d = document.querySelector('[role="dialog"]')?.getBoundingClientRect();
        assertNoSecrets();
        function assertNoSecrets() {
          if (JSON.stringify([localStorage, sessionStorage, document.body.innerHTML]).includes(secret)) throw Error("leaked test key");
        }
        return { overflow: document.documentElement.scrollWidth > innerWidth, clipped: d && (d.left < 0 || d.right > innerWidth || d.bottom > innerHeight + 1) };
      }, fake);
      assert(!bounds.overflow && !bounds.clipped);
      const file = `tts-${name}-${device}.png`;
      await page.screenshot({ path: resolve(output,file), animations: "disabled" });
      evidence.screenshots.push({ file, width, height });
    }
  };
  page.on("request", capture);
  const channel = page.locator('[data-channel="bailian-tts"]');
  await page.goto(origin + "/admin/ai-models");
  await channel.getByText("待配置", {exact:true}).waitFor();
  await shots("channels");
  await channel.getByRole("button", {name:"接入设置"}).click();
  await page.getByLabel("业务空间 ID").fill(workspaceId);
  const input = page.getByLabel("API Key", {exact:true});
  await input.fill("sk-sp-fixture-test");
  await button("检测连接").click();
  await dialog.getByRole("alert").first().waitFor();
  assert.deepEqual(calls, []);
  await shots("error");
  await input.fill(fake);
  await shots("key");
  await button("检测连接").click();
  await dialog.getByText(/模型目录连接正常/).waitFor();
  assert.equal((await read()).keyConfigured, false);
  await button("保存配置").click();
  await dialog.getByRole("link", { name:"配置配音" }).click();
  await dialog.getByText("qwen-audio-3.1-tts-plus").waitFor();
  assert(await button("启用配音").isDisabled());
  await shots("feature");
  await button("关闭").click();
  await shots("settings");
  await button("配置 AI 配音").click();
  const limit = page.getByLabel("每 24 小时调用上限");
  await limit.fill("0");
  assert(await button("保存设置").isDisabled());
  await limit.fill("42");
  await page.getByRole("switch",{name:"一键配音"}).click();
  await button("保存设置").click();
  await dialog.getByText("配音设置已保存。").waitFor();
  assert.equal((await read()).generationEnabled, false);
  await page.getByRole("switch",{name:"一键配音"}).click();
  await button("保存设置").click();
  await dialog.getByText("配音设置已保存。").waitFor();
  await button("模型试音").click();
  await button("取消").click();
  assert.equal(calls.filter(x=>x==="trial").length,0);
  await button("模型试音").click();
  await shots("confirm");
  await button("确认并试音").click();
  await page.getByLabel("试音播放器").waitFor();
  await dialog.getByText("试音通过",{ exact:true }).waitFor();
  await page.locator("audio").evaluate(el=>el.play());
  await page.locator("audio").evaluate(el=>{el.pause();el.currentTime=0;});
  await shots("success");
  assert.equal((await read()).enabled,false);
  await button("启用配音").click();
  await button("停用配音").waitFor();
  await page.reload();
  await page.locator('[data-feature="bailian-tts"]').getByText("已启用").waitFor();
  await shots("enabled");
  await button("配置 AI 配音").click();
  assert.equal(await limit.inputValue(),"42");
  assert.equal((await read()).generationEnabled,true);
  await button("停用配音").click();
  await button("启用配音").waitFor();
  assert.equal((await read()).enabled,false);
  assert.deepEqual(calls, ["check","credentials","settings","settings","trial","activation","activation"]);
  page.off("request", capture);
  await page.goto(origin + "/admin/features");
  await button("配置编剧").waitFor();
  evidence.checks.bailianTts = { realCalls:0, directory:1, mockTrial:1, blockedPlanKey:true, canceledTrial:true, restored:true, disabled:true };
}
