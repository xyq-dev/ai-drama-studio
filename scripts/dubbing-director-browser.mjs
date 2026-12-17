// Run against a local build of apps/web, served at 127.0.0.1:3362 with
// NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3862 at build and start time.
// node scripts/dubbing-director-browser.mjs. Only loopback traffic is permitted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:3362";
const output = resolve(process.env.SCREENSHOT_DIR || "test-results/dubbing-director");
const csrf = "e".repeat(43);
const session = randomUUID();
const project = { id: randomUUID(), title: "灯塔", writingMode: "short" };
const episode = { id: randomUUID(), episodeNo: 1, title: "灯塔" };
const projectPath = "/projects/" + project.id;
const episodePath = projectPath + "/episodes/" + episode.id;
const sceneId = randomUUID();
const imageId = randomUUID();
const people = ["阿满", "父亲"].map((name, i) => ({
  id: randomUUID(), name, assetId: randomUUID(), revision: randomUUID(), binding: randomUUID(),
  voice: i === 0 ? "年轻女声，清亮温柔，紧急时吐字清晰。" : "中年男声，浑厚沉稳，亲切。",
}));
const dialogue = [
  [760, 1, "石湾灯塔，听得见吗？"], [3100, 1, "我是海生号。灯怎么灭了？"],
  [6180, 0, "海生号？"], [7950, 0, "那是我爸的船。"], [10400, 0, "二十年前，它就沉了。"],
  [13390, 1, "雾太大了，我找不到回去的路了。"], [16630, 0, "你那边，现在是哪一年？"],
  [19680, 1, "零六年啊。"], [21250, 1, "今天我闺女满六岁。"], [23620, 1, "我答应她，回去陪她吃蛋糕。"],
  [26930, 0, "爸？"], [28130, 1, "你说什么？"], [29610, 0, "别往东开！东边有暗礁！"],
  [32370, 0, "我给你开灯，跟着光往西走！"], [39130, 1, "看见了！我看见了！"], [41530, 1, "谢谢你啊，姑娘。"],
  [46250, 1, "阿满，怎么又不锁门啊？"], [49510, 0, "爸？"], [51040, 1, "说好了，年年陪你过生日。"],
  [54120, 1, "爸哪能食言呢？"],
];

// A silent opening, twelve existing selections, one pending plan and seven raw dialogue rows.
const shots = [[0, null, ""], ...dialogue].map(([start, role, text], i) => {
  const actor = people[role];
  const lineId = randomUUID(), lineInputRevisionId = randomUUID();
  const record = { lineId, lineInputRevisionId, speakerBindingRevisionId: actor?.binding, displayText: text, emotion: i === 13 ? "紧急示警" : "neutral", speed: 1 };
  return {
    source: { entityId: randomUUID(), currentRevisionId: randomUUID(), storyboard: {
      ordinal: i + 1, shotType: "近景", camera: "固定", action: i === 13 ? "紧急示警" : "海上通话",
      dialogue: actor ? actor.name + "：" + text : null, plannedDurationMs: (dialogue[i]?.[0] ?? 60000) - start,
      promptText: "", sourceScene: "灯塔", characters: people.map(({id, name, assetId}) => ({id, name, assetId})),
      candidates: [{ id: imageId, kind: "IMAGE", status: "READY", storageProvider: "s3" }], selectedAssetId: imageId,
    } },
    plan: i > 0 && i <= 13 ? { id: randomUUID(), lines: [record] } : null,
    take: { lineId, lineInputRevisionId, takeAssetId: randomUUID(), usable: true, durationMs: 390 },
  };
});
const boardPath = projectPath + "/board?view=dubbing&shot=" + shots[13].source.currentRevisionId;
const images = new Map();
for (const [id, filename] of [[imageId, "lighthouse"], [people[0].assetId, "aman"], [people[1].assetId, "father"]]) {
  images.set(id, await readFile(resolve(import.meta.dirname, "fixtures/dubbing-director", filename + ".jpg")));
}

// Synthetic PCM with varying peaks. No third-party voice, paid API or model is used.
function wav(durationMs, seed) {
  const n = durationMs * 24;
  const result = Buffer.alloc(44 + n * 2);
  result.write("RIFF"); result.writeUInt32LE(result.length - 8, 4); result.write("WAVEfmt ", 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(24000, 24); result.writeUInt32LE(48000, 28);
  result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34); result.write("data", 36); result.writeUInt32LE(2 * n, 40);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    const env = Math.sin(Math.PI * t) * (0.5 + 0.28 * Math.sin(t * (28 + seed)) + 0.2 * Math.sin(t * (79 + seed)));
    result.writeInt16LE(Math.round(6800 * env * Math.sin(i * (0.08 + 0.011 * seed))), 44 + 2 * i);
  }
  return result;
}

const errors = [], posts = [];
const jobs = new Map();
const takeAudio = new Map();
const actors = people.map(p => ({ entityId: p.id, currentRevisionId: p.revision, name: p.name }));
const list = items => ({ items, nextCursor: null });
let accountId = randomUUID();
let enabled = true;
let failOnceFor;
// The browser, catalog, validators and production SSE parser are real. Stub only storage and cloud transport.
const apiRequire = createRequire(resolve("apps/api/package.json"));
const loadStudio = file => apiRequire("tsx/cjs/api").require(resolve("apps/api/src/studio", file + ".ts"), import.meta.url);
const { BailianSpeech } = loadStudio("bailian-speech");
const { renderBailianTts } = loadStudio("bailian-tts-transport");
const requestIds = new Set();
const sends = [];
const cloud = new BailianSpeech({
  reserve: async () => async () => {},
  render: (input, signal) => renderBailianTts({ workspaceId: "ws-offline", apiKey: randomUUID() }, input, signal,
    async (url, init) => {
      assert.equal(new URL(url).hostname, "ws-offline.cn-beijing.maas.aliyuncs.com");
      const payload = JSON.parse(init.body);
      assert.equal(payload.model, "qwen-audio-3.1-tts-plus");
      assert.equal(payload.input.voice, input.voiceId);
      assert.equal(payload.input.rate, input.speed);
      assert.equal(payload.input.instruction, input.instruction);
      sends.push(payload.input);
      const audio = wav(input.text === dialogue[12][2] ? 2480 : 620, 7).subarray(44).toString("base64");
      const event = output => "event:result\ndata:" + JSON.stringify({ output }) + "\n\n";
      return new Response(event({ type: "sentence-synthesis", audio: { data: audio }, finish_reason: "null" })
        + event({ finish_reason: "stop" }), { headers: { "Content-Type": "text/event-stream" } });
    }),
});
const disabled = new BailianSpeech();
const { voices } = (await cloud.catalog(accountId)).body;
assert.equal(voices.length, 4);
const server = createServer(async (req, res) => {
  const path = new URL(req.url, origin).pathname.replace(/^\/api\/v1/, "");
  function send(data, status = 200, type = "application/json") {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "Content-Length": bytes.length });
    res.end(bytes);
  }
  try {
    if (!req.headers.cookie?.includes("ads_session=" + session)) return send({ error: { code: "AUTH_REQUIRED" } }, 401);
    if (req.method === "PUT" && path.endsWith("/dubbing-voices")) {
      let raw = "";
      for await (const part of req) raw += part;
      return send({ ok: true, body: raw ? JSON.parse(raw) : null });
    }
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
    if (req.method === "POST" && (path.endsWith("/dubbing-jobs") || path.endsWith("/resume"))) {
      assert.equal(req.headers["x-csrf-token"], csrf);
      let raw = "";
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      const id = path.endsWith("/resume") ? path.split("/").at(-2) : body.idempotencyKey;
      assert.equal(body.confirmed, true);
      let job = jobs.get(id);
      if (!job) {
        job = { id, engine: "bailian", model: "qwen-audio-3.1-tts-plus", status: "running", lines: (body.lines ?? []).map(line => ({ ...line, status: "pending" })) };
        jobs.set(id, job);
      }
      for (const line of job.lines) {
        if (line.status === "done" || line.status === "skipped") continue;
        const key = randomUUID();
        assert(!requestIds.has(key));
        requestIds.add(key);
        posts.push({ text: line.text, speed: line.speed, voiceId: line.voiceId, confirmed: true });
        if (failOnceFor && line.text === failOnceFor) {
          failOnceFor = undefined;
          line.status = "failed";
          line.error = "合成繁忙，请稍后重试。";
          break;
        }
        const generated = await cloud.generate(
          { voiceId: line.voiceId, text: line.text, speed: line.speed, confirmed: true },
          { actorId: "creator:" + accountId, projectId: project.id, key },
        );
        assert.equal(generated.status, 200);
        const takeId = randomUUID();
        takeAudio.set(takeId, generated.body);
        line.status = "done";
        line.takeId = takeId;
        line.error = undefined;
      }
      job.status = job.lines.some(line => line.status === "failed") ? "partial"
        : job.lines.some(line => line.status === "pending") ? "queued" : "done";
      return send(job);
    }
    if (req.method === "POST") {
      assert.ok(path.endsWith("/bailian-speech") || path.endsWith("/dubbing-speech") || path.endsWith("/dubbing-director/analyze"));
      assert.equal(req.headers["x-csrf-token"], csrf);
      assert(enabled);
      const key = req.headers["idempotency-key"];
      assert.match(key, /^[a-f0-9-]{36}$/);
      assert(!requestIds.has(key));
      requestIds.add(key);
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      assert(voices.some(v => v.voiceId === body.voiceId));
      assert.equal(body.confirmed, true);
      if (body.sample) assert.deepEqual(Object.keys(body).sort(), ["confirmed", "sample", "voiceId"]);
      else {
        assert.deepEqual(Object.keys(body).sort(), ["confirmed", ...(body.instruction ? ["instruction"] : []), "speed", "text", "voiceId"]);
        assert(dialogue.some(([, , text]) => text === body.text));
        assert(body.speed >= 0.7 && body.speed <= 1.4);
      }
      posts.push(body);
      if (failOnceFor && body.text === failOnceFor) {
        failOnceFor = undefined;
        return send({ error: { code: "BAILIAN_SPEECH_BUSY", message: "合成繁忙，请稍后重试。" } }, 429);
      }
      const generated = await cloud.generate(body, { actorId: "creator:" + accountId, projectId: project.id, key });
      assert.equal(generated.status, 200);
      return send(generated.body, 200, "audio/wav");
    }
    assert.equal(req.method, "GET");
    if (path === "/auth/session") return send({ enabled: true, authenticated: true, username: "配音验收", role: "creator", accountId });
    if (path === projectPath) return send(project);
    if (path === projectPath + "/episodes") return send(list([episode]));
    if (path === projectPath + "/script-workbench") return send({ project, episodes: [episode], story: null });
    if (path === projectPath + "/auto-runs/latest") return send({ run: null });
    if (path === projectPath + "/characters") return send(list(actors));
    for (const [i, p] of people.entries()) {
      if (path === projectPath + "/characters/" + p.id + "/revisions") {
        return send({ aggregate: actors[i], items: [{ id: p.revision, content: { voice: p.voice } }] });
      }
    }
    if (path === episodePath + "/scenes") return send(list([{ entityId: sceneId }]));
    if (path === episodePath + "/scenes/" + sceneId + "/shots") return send(list(shots.map(s => s.source)));
    if (path === projectPath + "/speech-capabilities") return send({ available: false, catalogVersion: "none", voices: [] });
    if (path === projectPath + "/voice-bindings") return send(list(people.map((p, i) => ({
      speakerId: p.id, currentRevision: { id: p.binding, name: voices[i].name },
    }))));
    if (path === projectPath + "/bailian-speech") return send((await (enabled ? cloud : disabled).catalog(accountId)).body);
    if (path === projectPath + "/dubbing-studio") {
      const catalog = (await (enabled ? cloud : disabled).catalog(accountId)).body;
      return send({
        engine: "bailian", engineLabel: "阿里云百炼 · 云端", available: catalog.available, reason: null,
        recommendationEnabled: catalog.recommendationEnabled, generationEnabled: catalog.generationEnabled,
        performanceEnabled: true, lockEnabled: true, perTaskLimit: 20, showBatchPreview: true,
        videoUnderstanding: false, voices: catalog.voices, accountId,
      });
    }
    if (path === projectPath + "/dubbing-voices") return send({ voices: [] });
    if (path === projectPath + "/dubbing-takes") return send({ takes: [] });
    if (path === projectPath + "/dubbing-jobs") return send({ jobs: [...jobs.values()] });
    const jobId = path.match(/\/dubbing-jobs\/([0-9a-f-]{36})$/);
    if (jobId) {
      const job = jobs.get(jobId[1]);
      return job ? send(job) : send({ error: { message: "没有找到这个配音任务。" } }, 404);
    }
    const takeId = path.match(/\/dubbing-takes\/([0-9a-f-]{36})$/);
    if (takeId) return send(takeAudio.get(takeId[1]), 200, "audio/wav");
    for (const s of shots) {
      if (path === "/shot-revisions/" + s.source.currentRevisionId + "/speech-plan") {
        return send({ projectId: project.id, shotRevisionId: s.source.currentRevisionId, currentRevision: s.plan });
      }
      if (s.plan && path === "/speech-plans/" + s.plan.id + "/takes") {
        return send({ selected: s === shots[13] ? [] : [s.take], items: [], jobs: [], hasMore: false, rowVersion: 1 });
      }
      if (path === "/real-media/assets/" + s.take.takeAssetId + "/content") return send(wav(390, 5), 200, "audio/wav");
    }
    for (const [id, img] of images) if (path === "/real-media/assets/" + id + "/content") return send(img, 200, "image/jpeg");
    throw new Error("Unexpected request " + req.method + " " + path);
  } catch (e) {
    errors.push(String(e));
    send({ error: { code: "FIXTURE_MISMATCH" } }, 500);
  }
});

await mkdir(output, { recursive: true });
server.listen(3862, "127.0.0.1");
await once(server, "listening");
let browser, page;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const desktop = { width: 1440, height: 960 };
  const phone = { width: 390, height: 844 };
  const context = await browser.newContext({ locale: "zh-CN", viewport: desktop, serviceWorkers: "block" });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === "data:") return route.continue();
    errors.push("Unexpected network destination: " + url.origin);
    return route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(60000);
  page.on("pageerror", error => errors.push(String(error)));
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const assertCurrentLine = async () => {
    const row = page.locator('aside button[aria-current="true"]');
    assert((await row.innerText()).includes(dialogue[12][2]));
    await page.waitForFunction(() => {
      const selected = document.querySelector('aside button[aria-current="true"]');
      if (!selected) return false;
      const box = selected.getBoundingClientRect(), list = selected.parentElement.getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1
        && box.left >= list.left - 1 && box.right <= list.right + 1;
    });
  };
  const snapshot = async name => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].filter(img => img.offsetWidth).map(img => img.decode()));
    });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Horizontal overflow: " + name);
    await page.screenshot({ path: resolve(output, "browser-" + name + ".png"), animations: "disabled" });
  };

  await page.goto(origin + boardPath, { timeout: 60000 });
  assert.equal(new URL(page.url()).pathname, "/login");
  await context.addCookies([
    { name: "ads_session", value: session, url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  const identity = await context.request.get(origin + "/api/v1/auth/session");
  assert.equal((await identity.json()).accountId, accountId, "The local Web must use the isolated fixture API");
  await page.goto(origin + boardPath, { timeout: 60000 });
  await page.getByText(/第\s*13\s*句/).first().waitFor();
  const instruction = "第一句短而急，换一小口气。\n第二句重读「暗礁」，吐字清晰。";
  const input = page.getByLabel("表演指令");
  await input.fill(instruction);
  const speed = page.getByRole("slider", { name: /语速/ });
  const setRate = async offset => {
    for (let k = 0; k < Math.abs(offset); k++) await speed.press(offset < 0 ? "ArrowLeft" : "ArrowRight");
  };
  await setRate(12);
  assert.equal(await speed.inputValue(), "1.12");
  await button("AI 推荐").click();
  await page.getByText("按角色资料和表演要求匹配。", { exact: false }).waitFor();
  const voice = page.getByRole("radio", { name: /龙安灵心/ });
  assert(await voice.isChecked());
  // Declining a paid sample must leave both the application endpoint and provider untouched.
  assert.equal(posts.length, 0);
  let notice = "";
  page.once("dialog", async modal => { notice = modal.message(); await modal.dismiss(); });
  await button("试听龙安灵心").click();
  await button("试听龙安灵心").waitFor();
  assert.match(notice, /阿里云百炼/);
  assert.match(notice, /1\.40/);
  assert.equal(posts.length, 0);
  page.once("dialog", modal => modal.accept());
  await button("试听龙安灵心").click();
  await button("停止试听龙安灵心").waitFor();
  await button("试听龙安灵心").waitFor();
  assert.deepEqual(posts, [{ voiceId: "longanlingxin_v3.1", sample: true, confirmed: true }]);
  await button("试听龙安灵心").click();
  await button("停止试听龙安灵心").waitFor();
  await button("停止试听龙安灵心").click();
  assert.equal(posts.length, 1);
  await button("选择音色").click();
  await page.getByRole("radio", { name: /龙安灵心/ }).waitFor({ state: "hidden" });

  await button("一键配音").click();
  await button("开始生成本句").waitFor();
  assert.equal(posts.length, 1);
  await button("开始生成本句").click();
  await button("返回试听").click();
  assert.deepEqual(posts[1], { voiceId: "longanlingxin_v3.1", text: dialogue[12][2], speed: 1.12, instruction, confirmed: true });
  assert.equal(sends[1].instruction, instruction);
  await button("一键配音").click();
  await button("开始生成本句").waitFor();
  await snapshot("single");
  await button("关闭").click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "B.wav", mimeType: "audio/wav", buffer: wav(2620, 15),
  });
  await page.getByText(/2\.62\s*秒/).waitFor();
  // Confirm that the batch skips both originals and unadopted A/B candidates.
  await button("一键配音").click();
  assert(await button("开始生成本句").isDisabled());
  await button("本集缺音").click();
  await dialog.getByText("另有 5 句将跳过").waitFor();
  await button("关闭").click();
  for (const [offset, expected] of [[8, "1.08"], [9, "1.09"], [-6, "0.94"]]) {
    await button("下一句").click();
    await setRate(offset);
    assert.equal(await speed.inputValue(), expected);
    if (offset === 9) await page.getByLabel("更换音色").selectOption(voices[1].voiceId);
  }
  await page.goto(origin + boardPath);
  await page.getByText(/2\.62\s*秒/).waitFor();
  assert.equal(await input.inputValue(), instruction);
  assert.equal(await speed.inputValue(), "1.12");
  assert.equal(posts.length, 2);
  await button("采用 A 版").waitFor();
  await assertCurrentLine();
  await snapshot("desktop");
  await button("AI 推荐").click();
  await page.getByRole("radio", { name: /龙安灵心/ }).waitFor();
  await snapshot("recommend");
  await button("取消").click();
  await button("一键配音").click();
  assert(await button("开始生成本句").isDisabled());
  await snapshot("generate");
  await button("本集缺音").click();
  await dialog.getByText("待生成 7 句").waitFor();
  await snapshot("batch");
  await button("关闭").click();
  await page.setViewportSize(phone);
  await page.reload();
  await button("采用 A 版").waitFor();
  await assertCurrentLine();
  await snapshot("mobile");
  await button("一键配音").click();
  await button("开始生成本句").waitFor();
  await snapshot("mobile-generate");
  await button("本集缺音").click();
  await dialog.getByText("待生成 7 句").waitFor();
  await snapshot("mobile-batch");
  await button("关闭").click();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await snapshot("mobile-editor");
  await button("AI 推荐").click();
  await page.getByRole("radio", { name: /龙安灵心/ }).waitFor();
  await snapshot("mobile-recommend");
  await page.keyboard.press("Escape");
  await page.getByRole("radio", { name: /龙安灵心/ }).waitFor({ state: "hidden" });
  await page.setViewportSize(desktop);
  await page.reload();
  await button("播放B版").click();
  await button("停止B版").waitFor();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="录音播放进度"]')?.value) > 0);
  await button("停止B版").click();
  await page.getByRole("radio", { name: "A 版" }).check();
  await button("采用 A 版").click();
  await page.getByText(/已采用\s*13\s*\/\s*20/).waitFor();
  await page.reload();
  await page.getByText(/已采用\s*13\s*\/\s*20/).waitFor();
  const download = page.waitForEvent("download");
  await button("导出方案").click();
  const archive = await download;
  assert(archive.suggestedFilename().endsWith(".zip"));
  const file = await readFile(await archive.path());
  assert.equal(file.readUInt32LE(), 0x04034b50);
  const start = 30 + file.readUInt16LE(26) + file.readUInt16LE(28);
  const entries = JSON.parse(file.toString("utf8", start, start + file.readUInt32LE(18))).lines;
  assert.equal(entries.length, 20);
  assert.equal(entries.filter(e => e.selected).length, 13);
  assert.equal(entries[12].selected, "A");
  assert.equal(entries[12].startMs, 29610);
  assert.deepEqual(entries[12].takes.map(take => take.durationMs), [2480, 2620]);
  assert(file.includes(Buffer.from("00:00:29,610 --> 00:00:32,090")));
  assert(!file.includes(Buffer.from(accountId)));

  await button("一键配音").click();
  await button("本集缺音").click();
  await dialog.getByText("已有录音 13 句").waitFor();
  // Fail the second line. Resume must leave the first saved candidate untouched.
  failOnceFor = dialogue[14][2];
  await button("开始生成 7 句").click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByText("已保存 1 / 7 句").waitFor();
  assert.equal(posts.length, 4);
  await Promise.all([
    page.waitForEvent("dialog").then(async modal => { notice = modal.message(); await modal.dismiss(); }),
    button("继续生成 6 句").click(),
  ]);
  assert.match(notice, /百炼.*发送 6 句.*费用/);
  assert.equal(posts.length, 4);
  page.once("dialog", modal => modal.accept());
  await button("继续生成 6 句").click();
  await button("返回试听").click();
  assert.deepEqual(posts.slice(2).map(p => p.text), [dialogue[13][2], dialogue[14][2], ...dialogue.slice(14).map(d => d[2])]);

  assert.deepEqual(posts.slice(2, 6).map(p => p.speed), [1.08, 1.09, 1.09, 0.94]);
  assert.deepEqual(posts.slice(2, 6).map(p => p.voiceId), [voices[0].voiceId, voices[1].voiceId, voices[1].voiceId, voices[1].voiceId]);
  await page.getByText(/已采用\s*13\s*\/\s*20/).waitFor();
  await button("整集试听").click();
  await page.getByText("第 2 句", { exact: true }).waitFor();
  await button("停止试听").click();
  await button("阿满").click();
  assert.equal(await page.locator("aside button[aria-current]").count(), 8);
  assert.equal(await page.locator('aside button[aria-current="true"]').count(), 1);
  await button("全部").click();

  enabled = false;
  await page.goto(origin + boardPath);
  await page.getByText(/已采用\s*13\s*\/\s*20/).waitFor();
  assert(await button("AI 推荐").isDisabled());
  await snapshot("disabled");
  await button("一键配音").click();
  await dialog.getByText("阿里云百炼配音未启用，可导入录音。").waitFor();
  assert.equal(await button("开始生成本句").count(), 0);
  await button("关闭").click();
  accountId = randomUUID();
  await page.reload();
  await page.getByText(/已采用\s*12\s*\/\s*20/).waitFor();
  assert.equal(await input.inputValue(), "紧急示警");
  assert.equal(await page.getByText(/2\.62\s*秒/).count(), 0);
  assert(await button("导入录音").isEnabled());
  await page.locator('input[type="file"]').setInputFiles({
    name: "manual.wav", mimeType: "audio/wav", buffer: wav(1680, 9),
  });
  await page.getByText(/1\.68\s*秒/).waitFor();
  await button("采用 A 版").click();
  await page.getByText(/已采用\s*13\s*\/\s*20/).waitFor();
  page.once("dialog", dialog => dialog.accept());
  await button("移除 A 版").click();
  await page.getByText(/已采用\s*12\s*\/\s*20/).waitFor();
  assert.equal(posts.length, 10);
  assert.equal(sends.length, 9);
  assert.equal(requestIds.size, posts.length);
  assert.deepEqual(errors, []);
  console.log("Dubbing browser checks passed. Offline Bailian requests:", posts.length);
} catch (e) {
  if (page && !page.isClosed()) {
    console.error(await page.locator("body").innerText({ timeout: 2500 }).catch(() => ""));
    console.error(errors);
    await page.screenshot({ path: "test-results/dubbing-error.png" }).catch(() => {});
  }
  throw e;
} finally {
  await browser?.close();
  server.close();
  server.closeAllConnections();
}
