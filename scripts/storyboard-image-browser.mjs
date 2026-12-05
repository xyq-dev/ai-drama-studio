// Run from the repository root with "node scripts/storyboard-image-browser.mjs".
// Only the actual Next.js workbench talks to the local, stateful fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const web = resolve(root, "apps/web");
const webRequire = createRequire(resolve(web, "package.json"));
const apiRequire = createRequire(resolve(root, "apps/api/package.json"));
const loadTs = apiRequire("tsx/cjs/api").require;
const f = loadTs(resolve(web, "src/lib/vimax-planning-test-fixtures.ts"), import.meta.url).vimaxPlanningFixture();
const { freezeVimaxPlanning } = loadTs(resolve(root, "packages/domain/src/vimax-planning.ts"), import.meta.url);
const { vimaxCandidateShotPlans } = loadTs(resolve(root, "packages/domain/src/vimax-candidate.ts"), import.meta.url);
const { projectId, episodeId, scriptRevisionId, scriptText } = f.source;
const style = "写实竖屏，暖色书店";
const projectPath = "/projects/" + projectId;
const episodePath = projectPath + "/episodes/" + episodeId;
const candidatePath = episodePath + "/vimax-candidates";
const scenePath = episodePath + "/scenes/" + f.target.sceneId;
const csrf = "c".repeat(43);
const list = (items) => ({ items, nextCursor: null });
const now = "2026-11-01T02:00:00Z";
const revision = (id, fields, reviewStatus = "APPROVED") => ({
  id, revisionNo: 1, reviewStatus, freshnessStatus: "CURRENT", reviewVersion: 1, reviewNote: null, createdAt: now, ...fields,
});
const aggregate = (entityId, rev, extras = {}) => ({
  entityId, currentRevisionId: rev.id, currentRevision: rev, rowVersion: rev.reviewVersion,
  approvedRevisionId: rev.reviewStatus === "APPROVED" ? rev.id : null, archived: false, ...extras,
});
const story = revision(randomUUID(), { content: { text: "林晚回到旧书店，找陈默问清一封旧信。" } });
const script = revision(scriptRevisionId, { revisionNo: f.source.scriptRevisionNo, sourceStoryRevisionId: story.id, content: { text: scriptText } });
const project = { id: projectId, title: "旧书店的信", status: "ACTIVE", premise: story.content.text,
  episodeCount: 1, version: 1, writingMode: "short", targetEpisodeSeconds: 60, currentStoryRevisionId: story.id, approvedStoryRevisionId: story.id };
const episode = { id: episodeId, episodeNo: 1, rowVersion: 1, title: "旧书店", currentScriptRevisionId: script.id,
  approvedScriptRevisionId: script.id, currentScriptReviewStatus: "APPROVED", currentScriptFreshnessStatus: "CURRENT", script, history: [script] };
const characters = f.source.characters.map(c => aggregate(c.characterId, revision(c.revisionId, { name: c.name }), { name: c.name }));
const snapshot = { project, story, storyHistory: [story], episodes: [episode] };
let scene, planned, candidate, preview, authKey;
let sceneReceipt = null, shotsReceipt = null;
const shots = [];
const calls = { plan: 0, quote: 0, authorize: 0, generate: 0 };
const errors = [];
const assetId = randomUUID(), jobId = randomUUID(), workflowRunId = randomUUID(), quoteId = randomUUID(), budgetAuthorizationId = randomUUID();
// A recognizable, synthetic storyboard frame (bookshop, letter on desk).
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="270" height="480" viewBox="0 0 270 480"><rect width="270" height="480" fill="#cabca7"/><path fill="#51463f" d="M18 34h234v241H18z"/><defs><pattern id="b" width="37" height="48" patternUnits="userSpaceOnUse"><path fill="#a1927f" d="M1 4h8v39H1zm24-3h9v42h-9z"/><path fill="#786757" d="M12 9l8-2 7 34-8 2z"/></pattern></defs><rect x="28" y="44" width="214" height="216" fill="url(#b)"/><path fill="#66574e" d="M0 323l145-76 125 43v190H0z"/><path fill="#ebdec6" stroke="#493b34" stroke-width="3" d="M54 345l99-45 54 26-95 56z"/><path fill="none" stroke="#695949" stroke-width="3" d="M54 345l89 1 10-46"/></svg>');
const sharp = createRequire(webRequire.resolve("next/package.json"))("sharp");
const png = await sharp(svg).png().toBuffer();
const checksum = createHash("sha256").update(png).digest("hex");
const assets = [];
const screenshotDir = resolve(process.env.SCREENSHOT_DIR ?? resolve(root, "test-results/storyboard-images"));

function send(res, body, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
function savedCandidate(template) {
  return { ...template, requestKey: candidate.requestKey, frozen: candidate.frozen, sceneReceipt, shotsReceipt };
}
function installShots() {
  const projected = vimaxCandidateShotPlans(candidate.frozen);
  for (const [i, receipt] of shotsReceipt.shots.entries()) {
    const plan = projected[i];
    const rev = revision(receipt.shotRevisionId, { ordinal: i + 1, shotType: plan.shotType, camera: plan.camera, action: plan.action,
      dialogue: plan.dialogue.map(d => d.speaker + "：" + d.line).join("\n"), plannedDurationMs: plan.plannedSeconds * 1000,
      promptText: plan.promptText, sourceSceneRevisionId: scene.id }, "DRAFT");
    shots.push({ id: receipt.shotId, rev });
  }
}
function shotRow({ id, rev }) {
  return aggregate(id, rev, { storyboard: { ...rev, sourceScene: f.target.heading, location: "旧书店", durationHint: null, characters: [],
    candidates: assets.filter(a => a.sourceShotRevisionId === rev.id), selectedAssetId: null } });
}
async function fixture(req, res) {
  const path = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/api\/v1/, "");
  if (process.env.DEBUG_UI && req.method !== "GET") console.error(req.method, path);
  const key = req.headers["idempotency-key"];
  if (req.method === "GET") {
    if (path === "/auth/session") return send(res, { enabled: true, authenticated: true, role: "creator", username: "分镜验收" });
    if (path === projectPath) return send(res, project);
    if (path === projectPath + "/script-workbench") return send(res, snapshot);
    if (path === projectPath + "/episodes") return send(res, list([episode]));
    if (path === projectPath + "/stories") return send(res, list([story]));
    if (path === projectPath + "/characters") return send(res, list(characters));
    if (path === projectPath + "/workflow-runs") return send(res, []);
    if (path === episodePath + "/scripts") return send(res, list([script]));
    if (path === episodePath + "/scenes") return send(res, list(scene ? [aggregate(f.target.sceneId, scene)] : []));
    if (path === scenePath + "/revisions" && scene) return send(res, { ...list([scene]), aggregate: aggregate(f.target.sceneId, scene) });
    if (path === scenePath + "/shots") return send(res, list(shots.map(shotRow)));
    const shot = shots.find(s => path === scenePath + "/shots/" + s.id + "/revisions");
    if (shot) return send(res, { ...list([shot.rev]), aggregate: shotRow(shot) });
    if (path === episodePath + "/vimax-preview/source") return send(res, f.source);
    if (path.endsWith("/vimax-planning/options")) return send(res, f.options);
    if (path.endsWith("/vimax-planning/requests")) return send(res, { schema: "ads.vimax-planning.page.v1", items: planned ? [planned] : [] });
    if (path.endsWith("/vimax-planning/requests/" + planned?.requestId)) return send(res, { schema: "ads.vimax-planning.response.v1", request: planned, replayed: false });
    if (path === candidatePath + "/targets") return send(res, { ...f.targets, targets: scene ? f.targets.targets : [] });
    if (path === candidatePath) return send(res, { ...f.page, items: candidate ? [candidate] : [] });
    if (candidate && path === candidatePath + "/" + f.candidateId) return send(res, candidate);
    if (path === "/real-media/capabilities" || path === projectPath + "/real-media/capabilities")
      return send(res, { available: true, readAvailable: true, capabilities: ["image.generate"], reasonCode: null, comfyui: { status: "disabled", workflows: [] } });
    if (/\/shot-revisions\/[^/]+\/assets$/.test(path)) return send(res, list(assets.filter(a => path === "/shot-revisions/" + a.sourceShotRevisionId + "/assets")));
    if (path === "/real-media/assets/" + assetId + "/content" && assets.length) {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length }); return res.end(png);
    }
    if (path === "/generation-jobs/" + jobId) return send(res, { id: jobId, state: "SUCCEEDED", errorCode: null });
    if (path === "/providers/capabilities") return send(res, { compose: { episode: false } });
    if (path.startsWith(projectPath) && /\/(locations|composites|assets)$/.test(path)) return send(res, list([]));
    return send(res, { error: { code: "NOT_FOUND", message: "本地验收未配置该辅助功能。" } }, 404);
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  assert.equal(req.headers["x-csrf-token"], csrf);
  if (path === episodePath + "/scenes") {
    assert.equal(scene, undefined);
    assert.equal(body.heading, f.target.heading);
    scene = revision(f.target.sceneRevisionId, { ...f.target, ...body }, "DRAFT");
    return send(res, { entityId: f.target.sceneId, revisionId: scene.id, rowVersion: f.target.rowVersion }, 201);
  }
  if (path.endsWith("/vimax-planning/requests")) {
    assert.ok(scene && key); assert.equal(++calls.plan, 1);
    assert.equal(body.source.scriptRevisionId, scriptRevisionId); assert.equal(body.target.sceneId, f.target.sceneId);
    assert.deepEqual(body.sourceDialogue, f.body.sourceDialogue); assert.equal(body.confirmedTextSend, true); assert.equal(body.requirements.style, style);
    const request = { ...f.request, source: body.source, sceneSpans: body.sceneSpans, selectedSceneKeys: body.selectedSceneKeys,
      sourceDialogue: body.sourceDialogue, requirements: body.requirements };
    assert.equal(body.skill, "short-drama-storyboard");
    assert.equal(body.instruction, undefined);
    const frozen = freezeVimaxPlanning(f.source, f.target, body, f.options.providerKey, f.options.model);
    assert.ok(frozen.ok, "The server must accept the exact submitted source/skill identity");
    planned = { ...f.completed, requestKey: key, input: frozen.input, output: { ...f.create, request } };
    return send(res, { schema: "ads.vimax-planning.response.v1", request: planned, replayed: false });
  }
  if (path === episodePath + "/vimax-preview") {
    assert.deepEqual(body, planned.output.request);
    preview = structuredClone(f.previewResponse);
    const selectedScene = body.sceneSpans[0];
    Object.assign(preview.report.review, { scene: selectedScene, sourceSceneText: scriptText.slice(selectedScene.start, selectedScene.end),
      requirements: body.requirements, targetSceneSeconds: body.requirements.targetSceneSeconds });
    preview.report.provenance.selectedSceneKey = body.selectedSceneKeys[0];
    return send(res, preview);
  }
  if (path === candidatePath) {
    assert.deepEqual(body, planned.output);
    candidate = { ...f.stored, requestKey: key, frozen: { ...f.stored.frozen, request: body.request, evaluation: preview.report } };
    return send(res, { schema: "ads.vimax-candidate.create-response.v1", replayed: false, candidate });
  }
  if (path === candidatePath + "/" + f.candidateId + "/scene") {
    assert.equal(candidate.state, "stored"); assert.equal(body.expectedVersion, candidate.rowVersion);
    sceneReceipt = { ...f.sceneReceipt, idempotencyKey: key };
    candidate = savedCandidate(f.sceneSaved);
    scene = revision(sceneReceipt.sceneRevisionId, { ...f.target }, "DRAFT");
    return send(res, { schema: "ads.vimax-candidate.write-response.v1", replayed: false, receipt: sceneReceipt });
  }
  if (path === candidatePath + "/" + f.candidateId + "/shots") {
    assert.equal(scene.reviewStatus, "APPROVED"); assert.equal(body.expectedVersion, candidate.rowVersion);
    shotsReceipt = { ...f.shotsReceipt, idempotencyKey: key }; candidate = savedCandidate(f.shotsSaved); installShots();
    return send(res, { schema: "ads.vimax-candidate.write-response.v1", replayed: false, receipt: shotsReceipt });
  }
  if (path.endsWith("/review")) {
    const rev = path === scenePath + "/revisions/" + scene.id + "/review" ? scene
      : shots.find(s => path === scenePath + "/shots/" + s.id + "/revisions/" + s.rev.id + "/review")?.rev;
    assert.ok(rev); assert.equal(body.expectedReviewVersion, rev.reviewVersion);
    assert.equal(body.to, rev.reviewStatus === "DRAFT" ? "IN_REVIEW" : "APPROVED");
    rev.reviewStatus = body.to; rev.reviewVersion++;
    if (rev === scene && body.to === "APPROVED") candidate = savedCandidate(f.approved);
    return send(res, { revisionId: rev.id, reviewVersion: rev.reviewVersion });
  }
  const first = shots[0]?.rev;
  if (path === projectPath + "/shot-revisions/" + first?.id + "/real-media/quote") {
    assert.equal(first.reviewStatus, "APPROVED"); assert.deepEqual(body, { capability: "image.generate" }); assert.equal(++calls.quote, 1);
    return send(res, { quoteId, inputHash: "a".repeat(64), capability: "image.generate", currency: "CNY", estimatedAmount: "0.50",
      maximumAmount: "1.00", providerConfigurationId: randomUUID(), providerConfigurationVersion: "1", priceVersion: "fixture",
      expiresAt: new Date(Date.now() + 600000).toISOString(), actualCost: "unknown", singleOperation: true, uncertainJobIds: [] });
  }
  if (path === projectPath + "/real-media/authorize") {
    assert.equal(body.quoteId, quoteId); assert.ok(body.confirmSinglePaidOperation); assert.ok(key); assert.equal(++calls.authorize, 1);
    authKey = key; return send(res, { quoteId, budgetAuthorizationId });
  }
  if (path === projectPath + "/shot-revisions/" + first?.id + "/real-media/generate") {
    assert.deepEqual(body, { quoteId, budgetAuthorizationId }); assert.ok(authKey); assert.equal(key, authKey); assert.equal(++calls.generate, 1);
    assets.push({ id: assetId, kind: "IMAGE", status: "ACTIVE", mimeType: "image/png", durationMs: null, storageProvider: "s3",
      sourceGenerationJobId: jobId, sourceShotRevisionId: first.id, checksumSha256: checksum });
    return send(res, { jobId, workflowRunId }, 202);
  }
  throw new Error("Unexpected mutation " + req.method + " " + path);
}

const api = createServer((req, res) => fixture(req, res).catch(error => {
  errors.push(String(error)); console.error(error); send(res, { error: { code: "FIXTURE_REQUEST_REJECTED" } }, 400);
}));
await new Promise(ready => api.listen(0, "127.0.0.1", ready));
const port = Number(process.env.STORYBOARD_UI_WEB_PORT || 3921);
const origin = "http://127.0.0.1:" + port;
const typePath = resolve(web, "next-env.d.ts");
const originalTypes = await readFile(typePath, "utf8");
const next = spawn(process.execPath, [webRequire.resolve("next/dist/bin/next"), "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: web, env: { PATH: process.env.PATH, HOME: process.env.HOME, NEXT_PUBLIC_API_BASE_URL: "http://127.0.0.1:" + api.address().port, NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"],
});
let log = ""; next.stdout.on("data", d => { log += d; if (process.env.DEBUG_UI) process.stderr.write(d); }); next.stderr.on("data", d => { log += d; if (process.env.DEBUG_UI) process.stderr.write(d); });
await mkdir(screenshotDir, { recursive: true });
let browser, page;
const outside = [];
async function newPage(viewport) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", hasTouch: viewport.width === 390 });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    outside.push(url.origin); return route.abort();
  });
  await context.addCookies([{ name: "ads_csrf", value: csrf, url: origin }]);
  page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", err => { errors.push(err.message); console.error(err); });
  return page;
}
const button = name => page.getByRole("button", { name, exact: true });
async function expand(name) {
  const b = button(name);
  await b.waitFor();
  if (await b.getAttribute("aria-expanded") !== "true") await b.click();
}
async function assertSavedPrompt() {
  const prompt = await page.locator("#shot-prompt").inputValue();
  assert.equal(prompt, shots[0].rev.promptText);
  for (const fragment of ["内景 旧书店", "中景", style, "林晚把旧信放在桌上，抬头看向陈默。"]) {
    assert.ok(prompt.includes(fragment), "Missing reviewed visual detail: " + fragment);
  }
  assert.doesNotMatch(prompt, /[<>]/);
}
async function shotImage() {
  const img = page.locator('.storyboard-shot-editor img[src*="' + assetId + '"]').filter({ visible: true }).first();
  await img.waitFor({ state: "visible" });
  await img.scrollIntoViewIfNeeded();
  await img.evaluate(el => el.decode());
  assert.equal(await img.evaluate(el => el.naturalWidth), 270);
}
async function screenshot(name) {
  await page.addStyleTag({ content: "nextjs-portal { display:none !important }" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "viewport overflow");
  for (let attempt = 1; attempt <= 3; attempt++) {
    await shotImage();
    const frame = await page.screenshot({ animations: "disabled" });
    // A Next dev refresh can replace a loaded shot with a loading skeleton between two frames.
    // Check the actual screenshot for the synthetic bookcase colour before saving the evidence.
    const { data, info } = await sharp(frame).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let pixels = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] === 81 && data[i + 1] === 70 && data[i + 2] === 63) pixels++;
    }
    if (pixels > 200) { await writeFile(resolve(screenshotDir, name + ".png"), frame); return; }
  }
  throw new Error("Screenshot did not contain the storyboard frame: " + name);
}
async function approve() {
  await button("提交审核").filter({ visible: true }).first().click();
  await button("通过").filter({ visible: true }).first().click();
}

try {
  for (let i = 0; i < 120 && !log.includes("Ready in"); i++) {
    if (next.exitCode !== null) throw new Error(log);
    await delay(250);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox"] });
  await newPage({ width: 1440, height: 900 });
  await page.goto(origin + projectPath + "/script", { timeout: 90000 });
  await page.getByText("已锁定 v2", { exact: true }).first().waitFor();
  await page.getByRole("tab", { name: /定稿交接/ }).click();
  const handoff = page.getByRole("link", { name: "从定稿制作分镜" });
  const href = await handoff.getAttribute("href"); assert.match(href, /#storyboard-plan$/); assert.ok(href.includes(scriptRevisionId));
  await handoff.scrollIntoViewIfNeeded();
  assert.equal(await handoff.evaluate(link => {
    const range = document.createRange(); range.selectNodeContents(link);
    return range.getClientRects().length;
  }), 1, "The primary handoff action must fit on one line at desktop width");
  await page.addStyleTag({ content: "nextjs-portal { display:none !important }" });
  await page.screenshot({ path: resolve(screenshotDir, "script-to-storyboard-desktop.png"), animations: "disabled" });
  await handoff.click();
  const select = page.getByLabel("选择空场景及原文范围");
  await select.selectOption({ label: "1. " + f.target.heading + "（待建立）" });
  await button("从剧本建立场景").click();
  await page.getByLabel("规划风格").fill(style);
  await page.getByLabel("我已核对选中原文范围、每句对白与具体角色身份").check();
  await expand("在线单场景规划");
  await page.getByLabel("我确认发送当前单场景文本，接受一次规划费用未知").check();
  assert.deepEqual(calls, { plan: 0, quote: 0, authorize: 0, generate: 0 });
  await button("预约并生成分镜规划").click();
  await button("导入候选供人工核对").click();
  await page.getByText("结构校验通过，可以人工对照").waitFor();
  await expand("保存与审核分镜候选");
  await page.getByRole("combobox", { name: /^目标场景/ }).selectOption(f.target.sceneId);
  const checked = () => page.getByLabel("我已人工核对原文、角色、对白与目标场景").check();
  await checked(); await button("保存候选").click();
  await button("保存场景草稿").waitFor(); await checked(); await button("保存场景草稿").click();
  await button("打开场景审核").click();
  await approve();
  await page.goto(origin + href);
  await expand("保存与审核分镜候选");
  await checked(); await button("写入镜头草稿").click();
  await page.getByText(/镜头草稿写入回执已确认/).waitFor();
  await button("打开场景审核").click();
  await button("镜头 1").click();
  await assertSavedPrompt();
  await approve();
  await button("制作分镜图").click();
  assert.deepEqual(calls, { plan: 1, quote: 0, authorize: 0, generate: 0 });
  await button("查看本次费用").click();
  const consent = page.getByLabel("我确认本次可能收费，只提交一次生成。");
  await consent.check();
  const generate = button("确认生成图片");
  await generate.evaluate(b => { b.click(); b.click(); });
  await shotImage();
  await screenshot("storyboard-image-desktop");
  const reopen = page.url();
  await page.context().close();
  await newPage({ width: 390, height: 844 });
  await page.goto(reopen);
  await assertSavedPrompt();
  await shotImage();
  await screenshot("storyboard-image-mobile");
  assert.equal(shots.length, f.request.supplements.shots.length);
  assert.ok(shots.slice(1).every(shot => shotRow(shot).storyboard.candidates.length === 0));
  assert.equal(assets[0].sourceShotRevisionId, shots[0].rev.id);
  assert.deepEqual(calls, { plan: 1, quote: 1, authorize: 1, generate: 1 });
  assert.deepEqual(outside, []); assert.deepEqual(errors, []);
  console.log("Passed script → plan → approved shot → image → reopened. Simulated calls:", calls, screenshotDir);
} catch (err) {
  if (page && !page.isClosed()) {
    console.error(err); console.error("Browser stopped at", page.url(), (await page.locator("body").innerText({timeout: 1000}).catch(() => "")).slice(-4200));
    await page.screenshot({ path: resolve(screenshotDir, "failure.png"), timeout: 1500 }).catch(() => {});
  }
  await writeFile(resolve(screenshotDir, "next.log"), log);
  throw err;
} finally {
  await browser?.close(); next.kill("SIGTERM"); api.closeAllConnections(); api.close();
  const after = await readFile(typePath, "utf8");
  if (after !== originalTypes && after === originalTypes.replaceAll("./.next/types/", "./.next/dev/types/")) {
    await writeFile(typePath, originalTypes);
  }
}
