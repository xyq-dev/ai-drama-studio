// Real episode task and object-storage acceptance.
// The page is the built creator workbench. Dubbing routes call DubbingDirectorService,
// which writes the disposable database and a loopback S3-compatible server.
// No production database, production bucket, or paid model is used.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:3362";
const apiOrigin = "http://127.0.0.1:3862";
const databaseUrl = "postgresql://dubbing_test:disposable-only@127.0.0.1:5432/dubbing_director_disposable";
if (process.env.DATABASE_URL === databaseUrl) throw new Error("Refusing to use the application database.");
const shotsDir = resolve(process.env.SCREENSHOT_DIR || "docs/design/ai-dubbing-director/screenshots");
const csrf = "e".repeat(43);
const owner = randomUUID();
const stranger = randomUUID();
const apiRequire = createRequire(resolve("apps/api/package.json"));
const load = file => apiRequire("tsx/cjs/api").require(resolve("apps/api/src/studio", file + ".ts"), import.meta.url);
const { createPostgresPool, runMigrations } = apiRequire("@ai-drama/database");
const { DubbingDirectorService } = load("dubbing-director.service");
const { DubbingDirectorStore } = load("dubbing-director-store");
const { DubbingSqlStore } = load("dubbing-sql");
const { KokoroSpeech } = load("kokoro-speech");
const { KokoroGate } = load("kokoro-gate");
const { MediaS3Client } = apiRequire("@ai-drama/providers");
const { BailianSpeech } = load("bailian-speech");
const catalogBody = (await new BailianSpeech({
  reserve: async () => async () => {},
  render: async () => { throw new Error("验收禁止调用百炼。"); },
}).catalog(owner)).body;

const pool = createPostgresPool({ connectionString: databaseUrl, connectionTimeoutMs: 5_000, statementTimeoutMs: 15_000, queryTimeoutMs: 15_000 });
await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
await runMigrations(pool);
const workspace = await pool.query("INSERT INTO workspace (name) VALUES ('episode-acceptance') RETURNING id");
const workspaceId = workspace.rows[0].id;
const projectRow = await pool.query("INSERT INTO project (workspace_id, title) VALUES ($1, '灯塔') RETURNING id", [workspaceId]);
const projectId = projectRow.rows[0].id;
const characterId = randomUUID();
const episode = { id: randomUUID(), episodeNo: 1, title: "灯塔" };
const sceneId = randomUUID();
const imageId = randomUUID();
const lineText = "别往东开！东边有暗礁！";
const secondText = "我给你开灯，跟着光往西走！";
const bindingId = randomUUID();
const shotIds = [randomUUID(), randomUUID()];
const planIds = [randomUUID(), randomUUID()];
const lineIds = [randomUUID(), randomUUID()];
function storyboard(ordinal, text) {
  return {
    ordinal, shotType: "近景", camera: "固定", action: "紧急示警", dialogue: "阿满：" + text,
    plannedDurationMs: 2600, promptText: "", sourceScene: "灯塔",
    characters: [{ id: characterId, name: "阿满", assetId: imageId }],
    candidates: [{ id: imageId, kind: "IMAGE", status: "READY", storageProvider: "s3" }], selectedAssetId: imageId,
  };
}
const shots = [lineText, secondText].map((text, index) => ({
  source: { entityId: randomUUID(), currentRevisionId: shotIds[index], storyboard: storyboard(index + 1, text) },
  plan: { id: planIds[index], lines: [{ lineId: lineIds[index], lineInputRevisionId: randomUUID(), speakerBindingRevisionId: bindingId, displayText: text, emotion: "紧急示警", speed: 1 }] },
}));
const project = { id: projectId, title: "灯塔", writingMode: "short" };
const projectPath = "/projects/" + projectId;
const boardPath = projectPath + "/board?view=dubbing&shot=" + shotIds[0];
const image = await readFile(resolve(import.meta.dirname, "fixtures/dubbing-director/lighthouse.jpg"));

function wav() {
  const samples = 480;
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF"); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24); data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 2 ? 4000 : -4000, 44 + i * 2);
  return data;
}

const bucket = new Map();
const objectServer = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ""));
  if (request.method === "PUT") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bucket.set(key, Buffer.concat(chunks));
    response.writeHead(200, { ETag: "\"created\"" });
    response.end();
    return;
  }
  const body = bucket.get(key);
  if (!body) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { "content-type": "audio/wav", "content-length": body.length });
  response.end(request.method === "HEAD" ? undefined : body);
});
await new Promise(resolve => objectServer.listen(0, "127.0.0.1", resolve));
const objectPort = objectServer.address().port;
const media = new MediaS3Client({ endpoint: `http://127.0.0.1:${objectPort}`, region: "us-east-1", bucket: "dubbing-isolated",
  accessKeyId: "isolated", secretAccessKey: "isolated-secret", forcePathStyle: true });
let puts = 0;
const objects = {
  put: async input => {
    puts += 1;
    if (puts === 2) throw new Error("isolated bucket rejected the second object");
    return media.put(input);
  },
  get: key => media.get(key),
};
let releaseHold = () => {};
// Start the safety timeout only when synthesis begins, after any cold web build.
const hold = () => new Promise(resolve => {
  const timeout = setTimeout(resolve, 45_000);
  timeout.unref();
  releaseHold = () => { clearTimeout(timeout); resolve(); };
});
let syntheses = 0;
let bailianCalls = 0;
const probe = Buffer.from(JSON.stringify({ ok: true, speakers: 103, sampleRate: 24000 }));
const runner = async job => {
  if (job.probe) return probe;
  syntheses += 1;
  if (syntheses === 1) await hold();
  return wav();
};
const kokoro = new KokoroSpeech(runner, new KokoroGate(join(tmpdir(), "episode-acceptance-" + randomUUID() + ".lock")), join(tmpdir(), "episode-acceptance-" + randomUUID()));
const records = new DubbingSqlStore(pool, workspaceId, objects);
const director = new DubbingDirectorService({
  store: new DubbingDirectorStore(null), kokoro, records,
  bailian: async () => ({ ready: true, reason: null, keyConfigured: true, maxCallsPerDay: 20, revision: 1 }),
  textBinding: async () => null,
});
const switched = await director.setDefault({ revision: 0, engine: "kokoro" }, "验收");
assert.equal(switched.body.defaultEngine, "kokoro");
await director.saveVoice(owner, projectId, { characterId, voiceId: "kokoro:zf_005", speed: 1, instruction: "", locked: true });
const bailian = async () => { bailianCalls += 1; throw new Error("验收禁止调用百炼。"); };

const sessions = new Map([[owner, owner], [stranger, stranger]]);
function accountFrom(req) {
  const match = req.headers.cookie?.match(/ads_session=([^;]+)/);
  return match ? sessions.get(match[1]) : undefined;
}
async function sendResult(res, result) {
  const body = Buffer.isBuffer(result.body) ? result.body : Buffer.from(JSON.stringify(result.body ?? {}));
  res.writeHead(result.status, { "Content-Type": Buffer.isBuffer(result.body) ? "audio/wav" : "application/json", "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(body);
}
const server = createServer(async (req, res) => {
  const path = new URL(req.url, apiOrigin).pathname.replace(/^\/api\/v1/, "");
  const send = (data, status = 200, type = "application/json") => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "Content-Length": bytes.length });
    res.end(bytes);
  };
  try {
    const accountId = accountFrom(req);
    if (!accountId) return send({ error: { code: "AUTH_REQUIRED" } }, 401);
    if (path.startsWith(projectPath) && accountId !== owner) return send({ error: { code: "PROJECT_FORBIDDEN", message: "不能查看其他账号的作品。" } }, 403);
    if (req.method === "POST" || req.method === "PUT") {
      if (path.endsWith("/dubbing-takes/audio")) {
        const meta = JSON.parse(Buffer.from(req.headers["x-dubbing-metadata"], "base64").toString("utf8"));
        const chunks = [];
        for await (const part of req) chunks.push(part);
        return sendResult(res, await director.adoptTake(accountId, projectId, meta, Buffer.concat(chunks)));
      }
      let raw = "";
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      if (path.endsWith("/dubbing-voices")) return sendResult(res, await director.saveVoice(accountId, projectId, body));
      if (path.endsWith("/dubbing-jobs") && !path.endsWith("/resume") && !path.endsWith("/cancel")) {
        return sendResult(res, await director.createJob(accountId, projectId, body, undefined, bailian));
      }
      if (path.endsWith("/resume")) return sendResult(res, await director.resumeJob(accountId, projectId, path.split("/").at(-2), undefined, bailian, body.confirmed === true));
      if (path.endsWith("/cancel")) return sendResult(res, await director.cancelJob(accountId, projectId, path.split("/").at(-2)));
      if (path.endsWith("/dubbing-speech")) return sendResult(res, await director.routeSpeech(body, undefined, bailian));
      if (path.endsWith("/dubbing-takes")) return sendResult(res, await director.adoptTake(accountId, projectId, body));
      return send({ error: { message: "未实现 " + path } }, 404);
    }
    if (path === "/auth/session") return send({ enabled: true, authenticated: true, username: accountId === owner ? "配音验收" : "其他账号", role: "creator", accountId });
    if (path === projectPath) return send(project);
    if (path === projectPath + "/episodes") return send({ items: [episode], nextCursor: null });
    if (path === projectPath + "/script-workbench") return send({ project, episodes: [episode], story: null });
    if (path === projectPath + "/auto-runs/latest") return send({ run: null });
    if (path === projectPath + "/characters") return send({ items: [{ entityId: characterId, currentRevisionId: characterId, name: "阿满" }], nextCursor: null });
    if (path === projectPath + "/characters/" + characterId + "/revisions") {
      return send({ aggregate: { entityId: characterId, currentRevisionId: characterId, name: "阿满" }, items: [{ id: characterId, content: {} }] });
    }
    if (path === projectPath + "/episodes/" + episode.id + "/scenes") return send({ items: [{ entityId: sceneId }], nextCursor: null });
    if (path === projectPath + "/episodes/" + episode.id + "/scenes/" + sceneId + "/shots") return send({ items: shots.map(item => item.source), nextCursor: null });
    if (path === projectPath + "/speech-capabilities") return send({ available: false, catalogVersion: "none", voices: [] });
    if (path === projectPath + "/voice-bindings") return send({ items: [{ speakerId: characterId, currentRevision: { id: bindingId, name: "清亮女声" } }], nextCursor: null });
    if (path === projectPath + "/bailian-speech") return send(catalogBody);
    if (path === projectPath + "/dubbing-studio") return sendResult(res, await director.studio(accountId));
    if (path.endsWith("/dubbing-voices")) return sendResult(res, await director.listVoices(accountId, projectId));
    if (path.endsWith("/dubbing-takes") && !path.match(/\/dubbing-takes\/[0-9a-f-]{36}$/)) {
      return sendResult(res, await director.listTakes(accountId, projectId));
    }
    if (path.endsWith("/dubbing-jobs") && !path.match(/\/dubbing-jobs\/[0-9a-f-]{36}$/)) return sendResult(res, await director.listJobs(accountId, projectId));
    const jobId = path.match(/\/dubbing-jobs\/([0-9a-f-]{36})$/);
    if (jobId) return sendResult(res, await director.readJob(accountId, projectId, jobId[1]));
    const takeId = path.match(/\/dubbing-takes\/([0-9a-f-]{36})$/);
    if (takeId) {
      return sendResult(res, await director.readTake(accountId, projectId, takeId[1]));
    }
    if (path.startsWith("/shot-revisions/") && path.endsWith("/speech-plan")) {
      const id = path.split("/")[2];
      return send({ projectId, shotRevisionId: id, currentRevision: shots.find(item => item.source.currentRevisionId === id)?.plan ?? null });
    }
    if (path.startsWith("/speech-plans/") && path.endsWith("/takes")) return send({ selected: [], items: [], jobs: [], hasMore: false, rowVersion: 1 });
    if (path === "/real-media/assets/" + imageId + "/content") return send(image, 200, "image/jpeg");
    return send({ error: { message: "未实现 " + path } }, 404);
  } catch (error) {
    console.error(error);
    send({ error: { message: error instanceof Error ? error.message : "服务异常" } }, 500);
  }
});
server.listen(3862, "127.0.0.1");
await once(server, "listening");

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
  await context.addCookies([
    { name: "ads_session", value: owner, url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const button = name => page.getByRole("button", { name, exact: true });
  await page.goto(origin + boardPath, { timeout: 60000 });
  await page.getByText("Kokoro · 本地").waitFor().catch(async error => {
    console.error(await page.locator("body").innerText().catch(() => ""));
    console.error(page.url());
    throw error;
  });
  await button("一键配音").click();
  await page.getByText("不产生阿里云百炼语音费用").waitFor();
  assert.equal(bailianCalls, 0);
  await button("本集缺音").click();
  await button("开始生成 2 句").click();
  await page.getByText("已保存 0 / 2 句").waitFor();
  await mkdir(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, "episode-task-created.png") });
  await page.screenshot({ path: join(shotsDir, "episode-task-progress.png") });
  let tasks = { rows: [] };
  for (let attempt = 0; attempt < 50 && tasks.rows.length === 0; attempt += 1) {
    tasks = await pool.query("SELECT id, status, engine FROM dubbing_task WHERE project_id = $1", [projectId]);
    if (tasks.rows.length === 0) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.rows[0].engine, "kokoro");
  const lines = await pool.query("SELECT status FROM dubbing_task_line WHERE task_id = $1 ORDER BY ordinal", [tasks.rows[0].id]);
  assert.equal(lines.rows.length, 2);
  await page.reload();
  await page.getByText("配音任务 进行中").waitFor().catch(async error => {
    console.error(await page.locator("body").innerText().catch(() => ""));
    const rows = await pool.query("SELECT status, error FROM dubbing_task_line WHERE project_id = $1", [projectId]);
    const task = await pool.query("SELECT status FROM dubbing_task WHERE project_id = $1", [projectId]);
    console.error(task.rows, rows.rows);
    throw error;
  });
  await page.screenshot({ path: join(shotsDir, "episode-task-restored.png") });
  releaseHold();
  await page.getByText(/对象存储|没有记为已保存|归档没有完成/).waitFor().catch(async error => {
    console.error(await page.locator("body").innerText().catch(() => ""));
    const rows = await pool.query("SELECT status, error FROM dubbing_task_line WHERE project_id = $1", [projectId]);
    console.error(rows.rows);
    throw error;
  });
  await page.screenshot({ path: join(shotsDir, "object-storage-error.png") });
  const alertText = await page.locator("body").innerText();
  assert.match(alertText, /对象存储/);
  const stored = await pool.query(
    `SELECT a.object_key, a.checksum_sha256, a.source_kind, a.storage_provider
       FROM dubbing_recording r JOIN asset a ON a.id = r.asset_id
      WHERE r.project_id = $1`, [projectId]);
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].source_kind, "DUBBING");
  assert.equal(stored.rows[0].storage_provider, "s3");
  const bytes = bucket.get(stored.rows[0].object_key);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), stored.rows[0].checksum_sha256);
  await page.getByText("0.02 秒").first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shotsDir, "episode-recordings.png") });

  const restored = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
  await restored.addCookies([
    { name: "ads_session", value: owner, url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  const again = await restored.newPage();
  await again.goto(origin + boardPath, { timeout: 60000 });
  await again.getByText("Kokoro · 本地").waitFor();
  await again.getByRole("switch", { name: "跨集锁定音色" }).waitFor();
  assert.equal(await again.getByRole("switch", { name: "跨集锁定音色" }).isChecked(), true);
  await again.getByText("0.02 秒").waitFor().catch(async error => {
    console.error("RESTORE", await again.locator("body").innerText().catch(() => ""));
    throw error;
  });
  await again.getByText("0.02 秒").first().scrollIntoViewIfNeeded();
  await again.screenshot({ path: join(shotsDir, "cross-browser-restore.png") });

  const other = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 }, serviceWorkers: "block" });
  await other.addCookies([
    { name: "ads_session", value: stranger, url: origin, httpOnly: true },
    { name: "ads_csrf", value: csrf, url: origin },
  ]);
  const denied = await other.newPage();
  const forbidden = denied.waitForResponse(response => response.url().includes(projectPath) && response.status() === 403);
  await denied.goto(origin + boardPath, { timeout: 60000 });
  await forbidden;
  assert.equal(await denied.getByText("0.02 秒").count(), 0);

  await director.setDefault({ revision: 1, engine: "bailian" }, "验收");
  const blocked = await director.createJob(owner, projectId, {
    idempotencyKey: randomUUID(),
    lines: [{ lineId: "extra", text: "未确认。", voiceId: "longanlingxin_v3.1", speed: 1, characterId }],
  }, undefined, bailian);
  assert.equal(blocked.body.error.code, "DUBBING_COST_CONFIRMATION");
  assert.equal(bailianCalls, 0);
  console.log("Episode object acceptance passed. Bailian calls:", bailianCalls, "Kokoro syntheses:", syntheses, "Objects:", bucket.size);
} finally {
  await browser.close();
  server.close();
  media.destroy();
  objectServer.close();
  await pool.end();
}
