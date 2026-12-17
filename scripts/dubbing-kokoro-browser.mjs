// Kokoro and Bailian browser checks against the local web build.
// The API is an in-process fixture. No paid model, production database or object bucket is used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:3362";
const shotsDir = resolve(process.env.SCREENSHOT_DIR || "docs/design/ai-dubbing-director/screenshots");
const csrf = "e".repeat(43);
const project = { id: randomUUID(), title: "灯塔", writingMode: "short" };
const episode = { id: randomUUID(), episodeNo: 1, title: "灯塔" };
const projectPath = "/projects/" + project.id;
const episodePath = projectPath + "/episodes/" + episode.id;
const sceneId = randomUUID();
const imageId = randomUUID();
const person = { id: randomUUID(), name: "阿满", assetId: randomUUID(), revision: randomUUID(), binding: randomUUID() };
const lineText = "别往东开！东边有暗礁！";
const secondText = "我给你开灯，跟着光往西走！";
const apiRequire = createRequire(resolve("apps/api/package.json"));
const { KOKORO_MODEL, KOKORO_CAPABILITIES, KOKORO_VERIFIED_VOICES, dubbingVoiceEditSchema } = apiRequire("@ai-drama/contracts");
const kokoroVoices = KOKORO_VERIFIED_VOICES.map(({ voiceId, name, gender, ageFeeling, traits, roles }) => ({
  voiceId, name, provider: "kokoro", model: KOKORO_MODEL, gender, ageFeeling, traits, roles,
  description: traits[0], enabled: true, verified: true, capabilities: KOKORO_CAPABILITIES, verifiedLabel: "已验证音色",
}));
const shotId = randomUUID();
const planId = randomUUID();
const lineId = randomUUID();
const shotId2 = randomUUID();
const planId2 = randomUUID();
function storyboard(ordinal, text) {
  return {
    ordinal, shotType: "近景", camera: "固定", action: "紧急示警", dialogue: "阿满：" + text,
    plannedDurationMs: 2600, promptText: "", sourceScene: "灯塔",
    characters: [{ id: person.id, name: person.name, assetId: person.assetId }],
    candidates: [{ id: imageId, kind: "IMAGE", status: "READY", storageProvider: "s3" }], selectedAssetId: imageId,
  };
}
const shots = [
  { id: shotId, planId, text: lineText },
  { id: shotId2, planId: planId2, text: secondText },
].map(item => ({
  source: { entityId: randomUUID(), currentRevisionId: item.id, storyboard: storyboard(item === undefined ? 1 : 0, item.text) },
  plan: { id: item.planId, lines: [{ lineId: item.id === shotId ? lineId : randomUUID(), lineInputRevisionId: randomUUID(), speakerBindingRevisionId: person.binding, displayText: item.text, emotion: "紧急示警", speed: 1 }] },
}));
shots[0].source.storyboard.ordinal = 1;
shots[1].source.storyboard.ordinal = 2;
const boardPath = projectPath + "/board?view=dubbing&shot=" + shotId;
const image = await readFile(resolve(import.meta.dirname, "fixtures/dubbing-director/lighthouse.jpg"));

function wav() {
  const n = 480;
  const result = Buffer.alloc(44 + n * 2);
  result.write("RIFF"); result.writeUInt32LE(result.length - 8, 4); result.write("WAVEfmt ", 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(24000, 24); result.writeUInt32LE(48000, 28);
  result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34); result.write("data", 36); result.writeUInt32LE(2 * n, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.sin(Math.PI * i / n) * (0.3 + 0.7 * Math.abs(Math.sin(i / 17)));
    result.writeInt16LE(Math.round(12000 * env * Math.sin(i / 4)), 44 + 2 * i);
  }
  return result;
}

let engine = "bailian";
let revision = 1;
const savedVoices = [];
let jobs = [];
const takeAudio = new Map();
let bailianPosts = 0;
let speechPosts = 0;
const errors = [];
const accountId = randomUUID();
const { BailianSpeech } = apiRequire("tsx/cjs/api").require(resolve("apps/api/src/studio/bailian-speech.ts"), import.meta.url);
const catalogBody = (await new BailianSpeech({
  reserve: async () => async () => {},
  render: async () => { throw new Error("验收禁止调用百炼。"); },
}).catalog(accountId)).body;

function adminView() {
  return {
    revision, defaultEngine: engine,
    engines: [
      { id: "kokoro", label: "Kokoro · 本地", detail: "本机合成，不产生百炼语音费用。", ready: true, reason: null, voiceCount: 6, current: engine === "kokoro", local: true, priced: false },
      { id: "bailian", label: "阿里云百炼 · 云端", detail: "按量计费。", ready: true, reason: null, voiceCount: 4, current: engine === "bailian", local: false, priced: true, keyConfigured: true, maxCallsPerDay: 20 },
    ],
    strategies: { recommend: true, visual: false, lockVoice: true, performance: true, oneClick: true },
    cost: { confirmBeforePaid: true, showBatchPreview: true, unavailable: "pause", perTaskLimit: 40 },
    sampleText: "有些事情，小时候我们不明白，等到自己当了父母，才知道当年的他们有多不容易。",
    videoUnderstanding: false,
    textModel: { configured: false, priced: true, provider: null, model: null },
    voices: kokoroVoices,
  };
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, origin).pathname.replace(/^\/api\/v1/, "");
  const send = (data, status = 200, type = "application/json") => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "Content-Length": bytes.length });
    res.end(bytes);
  };
  try {
    if (!req.headers.cookie?.includes("ads_session=")) return send({ error: { code: "AUTH_REQUIRED" } }, 401);
    if (req.method === "POST" && path.endsWith("/dubbing-takes/audio")) {
      assert.equal(req.headers["content-type"], "application/octet-stream");
      const meta = JSON.parse(Buffer.from(req.headers["x-dubbing-metadata"], "base64").toString("utf8"));
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const audio = Buffer.concat(chunks);
      assert(audio.length > 0 && meta.lineId);
      const id = randomUUID();
      takeAudio.set(id, audio);
      return send({ ...meta, id }, 201);
    }
    if (req.method === "POST" && path.endsWith("/dubbing-takes")) {
      let raw = "";
      for await (const part of req) raw += part;
      const { takeId, lineId } = JSON.parse(raw);
      assert(takeAudio.has(takeId) && lineId);
      return send({ id: takeId, lineId, adopted: true });
    }
    if (req.method === "POST" || req.method === "PUT") {
      let raw = "";
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      if (path === "/admin/dubbing-director/voices" && req.method === "PUT") {
        assert.equal(req.headers["x-csrf-token"], csrf);
        const { revision: expected, ...edit } = body;
        const parsed = dubbingVoiceEditSchema.safeParse(edit);
        const voice = kokoroVoices.find(row => row.voiceId === edit.voiceId);
        if (!parsed.success || !voice) return send({ error: { message: "提交了无效音色资料。" } }, 400);
        if (expected !== revision) return send({ error: { message: "音色资料已更新，请重新读取。" } }, 409);
        Object.assign(voice, parsed.data);
        revision += 1;
        return send({ revision });
      }
      if (path === "/admin/dubbing-director/default") {
        engine = body.engine;
        revision += 1;
        return send({ revision });
      }
      if (path.endsWith("/dubbing-voices")) {
        savedVoices.splice(0, savedVoices.length, { characterId: body.characterId, voiceId: body.voiceId, locked: body.locked });
        return send({ ok: true });
      }
      if (path.endsWith("/cancel") || path.endsWith("/resume")) {
        const task = jobs.find(job => job.id === path.split("/").at(-2));
        if (!task) return send({ error: { message: "未找到配音任务。" } }, 404);
        task.status = path.endsWith("/cancel") ? "cancelled" : "partial";
        task.detached = false;
        return send(task);
      }
      if (path.endsWith("/dubbing-jobs")) {
        assert.equal(body.confirmed, false);
        const id = body.idempotencyKey;
        const lines = (body.lines ?? []).map(line => {
          speechPosts += 1;
          const takeId = randomUUID();
          takeAudio.set(takeId, wav());
          return { ...line, status: "done", takeId };
        });
        const task = { id, engine: "kokoro", model: "kokoro-multi-lang-v1_1", status: "done", lines };
        jobs = [task, ...jobs];
        return send(task);
      }
      if (path.endsWith("/bailian-speech")) { bailianPosts += 1; return send({ error: { message: "验收夹具拒绝百炼语音。" } }, 409); }
      if (path.endsWith("/dubbing-speech")) {
        speechPosts += 1;
        if (!body.sample) jobs = [{ id: randomUUID(), engine: "kokoro", model: "kokoro-multi-lang-v1_1", status: "running", detached: true,
          lines: shots.map(({ plan }, index) => ({ episodeId: episode.id, lineId: plan.lines[0].lineId,
            text: plan.lines[0].displayText, status: index ? "pending" : "failed" })) }];
        return send(wav(), 200, "audio/wav");
      }
      return send({ error: { message: "未实现 " + path } }, 404);
    }
    if (path === "/auth/session") return send({ enabled: true, authenticated: true, username: "配音验收", role: "operator", isSuperAdmin: true, accountId });
    if (path === "/admin/dubbing-director") return send(adminView());
    if (path === projectPath) return send(project);
    if (path === projectPath + "/episodes") return send({ items: [episode], nextCursor: null });
    if (path === projectPath + "/script-workbench") return send({ project, episodes: [episode], story: null });
    if (path === projectPath + "/auto-runs/latest") return send({ run: null });
    if (path === projectPath + "/characters") return send({ items: [{ entityId: person.id, currentRevisionId: person.revision, name: person.name }], nextCursor: null });
    if (path === projectPath + "/characters/" + person.id + "/revisions") {
      return send({ aggregate: { entityId: person.id, currentRevisionId: person.revision, name: person.name }, items: [{ id: person.revision, content: { voice: "年轻女声" } }] });
    }
    if (path === episodePath + "/scenes") return send({ items: [{ entityId: sceneId }], nextCursor: null });
    if (path === episodePath + "/scenes/" + sceneId + "/shots") return send({ items: shots.map(item => item.source), nextCursor: null });
    if (path === projectPath + "/speech-capabilities") return send({ available: false, catalogVersion: "none", voices: [] });
    if (path === projectPath + "/voice-bindings") return send({ items: [{ speakerId: person.id, currentRevision: { id: person.binding, name: "清亮女声" } }], nextCursor: null });
    if (path === projectPath + "/bailian-speech") return send(catalogBody);
    if (path === projectPath + "/dubbing-studio") return send({
      engine, engineLabel: engine === "kokoro" ? "Kokoro · 本地" : "阿里云百炼 · 云端", available: true, reason: null,
      recommendationEnabled: true, generationEnabled: true, videoUnderstanding: false,
      performanceEnabled: true, lockEnabled: true, perTaskLimit: 20, showBatchPreview: true,
      voices: engine === "kokoro" ? kokoroVoices : catalogBody.voices, accountId,
    });
    if (path.endsWith("/dubbing-voices")) return send({ voices: savedVoices });
    if (path.endsWith("/dubbing-takes")) return send({ takes: [] });
    if (path.endsWith("/dubbing-jobs")) return send({ jobs });
    const jobId = path.match(/\/dubbing-jobs\/([0-9a-f-]{36})$/);
    if (jobId) return send(jobs.find(job => job.id === jobId[1]) ?? { status: "running", lines: [] });
    const takeId = path.match(/\/dubbing-takes\/([0-9a-f-]{36})$/);
    if (takeId) return send(takeAudio.get(takeId[1]) ?? wav(), 200, "audio/wav");
    if (path.startsWith("/shot-revisions/") && path.endsWith("/speech-plan")) {
      const id = path.split("/")[2];
      const found = shots.find(item => item.source.currentRevisionId === id);
      return send({ projectId: project.id, shotRevisionId: id, currentRevision: found?.plan ?? null });
    }
    if (path.startsWith("/speech-plans/") && path.endsWith("/takes")) return send({ selected: [], items: [], jobs: [], hasMore: false, rowVersion: 1 });
    if (path === "/real-media/assets/" + imageId + "/content" || path === "/real-media/assets/" + person.assetId + "/content") return send(image, 200, "image/jpeg");
    throw new Error("Unexpected " + req.method + " " + path);
  } catch (error) {
    errors.push(String(error));
    send({ error: { code: "FIXTURE_MISMATCH", message: String(error) } }, 500);
  }
});

await mkdir(shotsDir, { recursive: true });
server.listen(3862, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const sizes = [[1536, 1024], [1440, 960], [1920, 1080], [1366, 768], [390, 844]];
try {
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === "data:" || url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") return route.continue();
    errors.push("Unexpected network destination: " + url.origin);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const button = name => page.getByRole("button", { name, exact: true });
  const shoot = async (name, width, height) => {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => { await document.fonts.ready; });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow: " + name);
    await page.screenshot({ path: resolve(shotsDir, name + ".png"), animations: "disabled" });
  };

  await context.addCookies([
    { name: "ads_session", value: randomUUID(), url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  await page.goto(origin + "/admin/dubbing-director", { timeout: 60000 });
  await page.getByText("阿里云百炼 · 云端").waitFor().catch(async error => {
    console.error(await page.locator("body").innerText());
    console.error(errors);
    throw error;
  });
  for (const [width, height] of sizes) await shoot(`admin-bailian-${width}x${height}`, width, height);
  await page.setViewportSize({ width: 1440, height: 960 });
  const kokoroCard = page.locator("article", { hasText: "Kokoro · 本地" });
  await kokoroCard.getByRole("button", { name: "设为默认" }).click();
  await page.getByText("已将 Kokoro 设为默认").waitFor();
  assert.equal(engine, "kokoro");
  for (const [width, height] of sizes) await shoot(`admin-kokoro-${width}x${height}`, width, height);
  await page.getByRole("tab", { name: "音色库" }).click();
  await page.getByText("清亮女声").waitFor();
  await shoot("admin-voices-1440x960", 1440, 960);
  // Save through the strict update endpoint, read back and restore the fixture for creation checks.
  const voiceRow = page.getByRole("listitem").filter({ hasText: "kokoro:zf_005" });
  for (const name of ["清亮女声试改", "清亮女声"]) {
    const prior = revision;
    await voiceRow.getByRole("button", { name: "编辑" }).click();
    await page.getByLabel("显示名称").fill(name);
    const reloaded = page.waitForResponse(response => response.url().endsWith("/admin/dubbing-director") && response.request().method() === "GET");
    await button("保存音色").click();
    const fresh = await (await reloaded).json();
    assert.equal(fresh.revision, prior + 1);
    assert.equal(fresh.voices.find(row => row.voiceId === "kokoro:zf_005").name, name);
    await voiceRow.getByText(name, { exact: true }).waitFor();
  }

  await page.goto(origin + boardPath, { timeout: 60000 });
  await page.getByText("Kokoro · 本地").waitFor().catch(async error => {
    console.error(await page.locator("body").innerText());
    console.error(page.url());
    console.error(errors);
    throw error;
  });
  await button("AI 推荐").click();
  for (const name of ["清亮女声", "温柔女声", "活泼女声"]) await page.getByRole("radio", { name: new RegExp(name) }).waitFor();
  await button("换一组").click();
  for (const name of ["浑厚男声", "清朗男声", "低沉男声"]) await page.getByRole("radio", { name: new RegExp(name) }).waitFor();
  await button("换一组").click();
  const before = speechPosts;
  await button("试听清亮女声").click();
  await page.locator('[aria-label="推荐音色"] i').first().waitFor();
  await button("停止试听清亮女声").click();
  await button("选择音色").click();
  const saved = page.waitForResponse(response => response.url().includes("/dubbing-voices") && response.request().method() === "PUT");
  await button("采用音色").click();
  await saved;
  assert.equal(savedVoices[0]?.voiceId, "kokoro:zf_005");
  assert.equal(savedVoices[0]?.locked, true);
  await button("一键配音").click();
  await page.getByText("不产生阿里云百炼语音费用").waitFor();
  await button("开始生成本句").click();
  await page.getByText("新录音已保存为候选版本").waitFor();
  await button("返回试听").click();
  await button("一键配音").click();
  await button("本集缺音").click();
  await page.getByRole("button", { name: "开始生成 1 句" }).click();
  await page.getByText("新录音已保存为候选版本").waitFor();
  await button("返回试听").click();
  await button("一键配音").click();
  await button("本集缺音").click();
  assert(await page.getByRole("button", { name: "开始生成 0 句" }).isDisabled());
  await button("关闭").click();
  assert.equal(bailianPosts, 0);
  assert(speechPosts > before);
  await button("AI 推荐").click();
  await page.getByRole("radio", { name: /清亮女声/ }).waitFor();
  await button("试听清亮女声").click();
  await page.locator('[aria-label="推荐音色"] i').first().waitFor();
  await button("停止试听清亮女声").click();
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.locator('[aria-label="推荐音色"]').scrollIntoViewIfNeeded();
    await shoot(`creator-kokoro-${width}x${height}`, width, height);
  }

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.reload();
  await button("继续未完成任务").waitFor();
  await page.getByText("配音任务 执行已中断").scrollIntoViewIfNeeded();
  await shoot("creator-recovery-1440x960", 1440, 960);
  await button("取消任务").click();
  await page.getByText("配音任务 已停止").waitFor();
  await button("继续未完成任务").waitFor();

  const second = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
  await second.addCookies([
    { name: "ads_session", value: randomUUID(), url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  const restored = await second.newPage();
  await restored.goto(origin + boardPath, { timeout: 60000 });
  await restored.getByText("Kokoro · 本地").waitFor();
  const lock = restored.getByRole("switch", { name: "跨集锁定音色" });
  await lock.waitFor();
  assert.equal(await lock.isChecked(), true);

  engine = "bailian";
  jobs = [];
  const posted = speechPosts;
  await page.goto(origin + boardPath, { timeout: 60000 });
  await page.getByText("阿里云百炼 · 云端").waitFor();
  await button("AI 推荐").click();
  await page.getByRole("radio", { name: /龙安灵心/ }).waitFor();
  await button("选择音色").click();
  await button("一键配音").click();
  await page.getByText("预计费用").waitFor();
  await button("关闭").click();
  assert.equal(speechPosts, posted);
  assert.equal(bailianPosts, 0);
  for (const [width, height] of sizes) await shoot(`creator-bailian-${width}x${height}`, width, height);
  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("Kokoro browser checks passed. Bailian speech requests:", bailianPosts);
} finally {
  await browser.close();
  server.close();
}
