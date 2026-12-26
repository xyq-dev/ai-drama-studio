/** Real Next.js + Chromium; all business replies below are explicit, isolated API fixtures. No provider is called. */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const web = resolve(root, "apps/web");
const webRequire = createRequire(resolve(web, "package.json"));
const apiRequire = createRequire(resolve(root, "apps/api/package.json"));
const loadTs = apiRequire("tsx/cjs/api").require;
const { filmHash } = apiRequire("@ai-drama/domain");
const f = loadTs(resolve(web, "src/components/film-production.test-fixtures.ts"), import.meta.url);
const { FILM_TEST_PROJECT: projectId, FILM_TEST_RUN: runId, filmFixtureId } = f;
const path = `/projects/${projectId}/film-runs`;
const runPath = `${path}/${runId}`;
const onlyAuto = process.env.FILM_BROWSER_CASE === "auto";
const onlyPostprocess = process.env.FILM_BROWSER_CASE === "postprocess";
const onlyAspect = process.env.FILM_BROWSER_CASE === "aspect";
const onlyInheritance = process.env.FILM_BROWSER_CASE === "inheritance";
const output = resolve(root, process.env.FILM_BROWSER_EVIDENCE ?? (onlyInheritance ? "test-results/film-inheritance-browser" : onlyAspect ? "test-results/film-aspect-browser" : "test-results/film-production-browser"));
const screenshotOutput = resolve(root, process.env.FILM_BROWSER_SCREENSHOTS ?? (onlyAspect || onlyInheritance ? resolve(output, "screenshots") : "docs/design/screenshots/yangzi-studio-v1"));
await mkdir(output, { recursive: true });
await mkdir(screenshotOutput, { recursive: true });
const csrf = "f".repeat(43);
let run = null, media = null, options = f.filmFixtureOptions(), lastWrite = null, postprocessScenario = null;
const calls = [], errors = [], externalRequests = [], screenshots = [], manualVideoAdoptions = [], manualPostprocess = [], aspectSelections = [], inheritanceCases = [];
const receipts = new Map();
const autoDownloads = new Map();
const uploadSessions = new Map();
const imageSessions = new Map();
let uploadedAsset = null;
let nextId = 900;
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="540" height="960" viewBox="0 0 540 960"><rect width="540" height="960" fill="#d9c9b8"/><rect x="36" y="60" width="468" height="520" rx="12" fill="#263745"/><path d="M44 178h452M44 326h452M200 66v506M354 66v506" stroke="#d3b582" stroke-width="12"/><path d="M85 90l-25 100m100-70-25 100m280-80-25 100M85 365l-25 100m100-30-25 100m280-90-25 100" stroke="#95afbf" stroke-width="5"/><path fill="#75624e" d="M0 620l300-80 240 80v340H0z"/><path fill="#f6eddc" stroke="#544431" stroke-width="4" d="M100 730l180-80 155 70-200 95z"/><path fill="none" stroke="#a8957c" stroke-width="4" d="m100 730 160 5 20-85"/><text x="270" y="900" text-anchor="middle" fill="#fff" font-family="sans-serif" font-size="23">ISOLATED TEST FRAME</text></svg>');
const sharp = createRequire(webRequire.resolve("next/package.json"))("sharp");
const png = await sharp(svg).png().toBuffer();
// Playwright's default Chromium omits proprietary H.264/AAC support on some builds.
// Keep this offline fixture decodable without depending on a system Chrome codec bundle.
const videoFile = resolve(output, "synthetic-video.webm");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x263745:s=270x480:r=24", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000", "-t", "12", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "200k", "-pix_fmt", "yuv420p", "-c:a", "libopus", videoFile]);
const video = await readFile(videoFile);
const audioFile = resolve(output, "synthetic-speech.wav");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:a", "pcm_s16le", audioFile]);
const speechAudio = await readFile(audioFile);
const pngHash = createHash("sha256").update(png).digest("hex");
const zip = execFileSync(process.env.CODEX_PRIMARY_RUNTIME_PYTHON ?? "python", ["-c", "import io,zipfile,sys; b=io.BytesIO(); z=zipfile.ZipFile(b,'w'); z.writestr('manifest.json','{\"fixture\":true}'); z.writestr('shot-01.txt','Isolated acceptance prompt'); z.close(); sys.stdout.buffer.write(b.getvalue())"]);
function send(res, body, status = 200, headers = {}) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(body)); }
async function body(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); }
function syncVersion() { if (media && run) { media.runVersion = run.rowVersion; media.runState = run.state; } }
function installReady() { run = f.filmFixtureRun(); media = f.filmFixtureMedia(run); postprocessScenario = null; syncVersion(); }
function installManualVideoCandidate() {
  installReady(); run.input.policy.autoAccept = false; run.input.policy.autoPostprocess = false;
  const pack = media.packages[0], unit = pack.manifest.units[0];
  media.packages = [pack]; media.shots = media.shots.filter(item => unit.shots.some(ref => ref.shotId === item.shot.shotId));
  const packArtifact = { ...f.filmFixtureArtifact("cinedance", 200, ""), id: pack.artifactId, key: "video_package:S01", kind: "video_package",
    content: pack.manifest, contentHash: filmHash(pack.manifest), acceptance: "human_approved" };
  const uploadId = filmFixtureId(nextId++);
  const object = { objectKey: `fixture/${uploadId}.webm`, checksumSha256: createHash("sha256").update(video).digest("hex"), byteSize: video.length, mimeType: "video/webm", durationMs: 12000, width: 270, height: 480 };
  const probe = { width: 270, height: 480, durationMs: 12000, frameRate: 24, videoCodec: "vp8", audioCodec: "opus", hasAudio: true, decoded: true, checksumSha256: object.checksumSha256, byteSize: video.length };
  const content = { unitId: unit.unitId, uploadId, object, probe, shots: unit.shots };
  const candidate = { ...f.filmFixtureArtifact("cinedance", nextId++, ""), key: `external_video:${unit.unitId}`, kind: "external_video", content, contentHash: filmHash(content),
    current: false, acceptance: "validated", source: "external", dependencies: [{ artifactId: packArtifact.id, contentHash: packArtifact.contentHash }],
    scope: { episodeNos: [1], sceneIds: ["S01"], shotIds: unit.shots.map(ref => ref.shotId) } };
  run.artifacts.push(packArtifact, candidate);
  media.uploads = [{ id: uploadId, runId: run.id, packageArtifactId: packArtifact.id, unitId: unit.unitId, fileName: "manual-scene-1.webm", byteSize: video.length,
    receivedBytes: video.length, contentType: "video/webm", state: "READY", error: null, probe, videoArtifactId: candidate.id, createdAt: f.FILM_TEST_DATE, expiresAt: "2027-01-01T00:00:00.000Z" }];
  syncVersion(); return candidate;
}
function installManualPostprocess() {
  const source = installManualVideoCandidate(); source.current = true; source.acceptance = "human_approved";
  const unit = media.packages[0].manifest.units[0];
  for (const ref of unit.shots) media.shots.find(item => item.shot.shotId === ref.shotId).video = { artifactId: source.id, contentUrl: `/api/v1${runPath}/media/${source.id}/content`, startMs: ref.startMs, endMs: ref.endMs };
  const object = { objectKey: "fixture/speech.wav", checksumSha256: createHash("sha256").update(speechAudio).digest("hex"), byteSize: speechAudio.length, mimeType: "audio/wav", durationMs: 2000 };
  const script = run.artifacts.find(artifact => artifact.kind === "screenplay");
  const speech = { ...f.filmFixtureArtifact("postprocess", nextId++, ""), key: "speech:L01", kind: "speech", current: false, acceptance: "validated",
    content: { lineId: "L01", shotId: "S01-SH02", characterId: "LINWAN", text: "这么晚了，会是谁？", object }, dependencies: [{ artifactId: script.id, contentHash: script.contentHash }] };
  speech.contentHash = filmHash(speech.content);
  const delivery = { ...f.filmFixtureArtifact("postprocess", nextId++, ""), key: "delivery:1", kind: "delivery", current: false, acceptance: "validated",
    content: { episodeNo: 1, object: { ...source.content.object, objectKey: "fixture/delivery.webm" }, quality: { status: "PASS", decoded: true, hasAudio: true, findings: [] }, subtitlePolicy: "measured-speech" },
    dependencies: [{ artifactId: source.id, contentHash: source.contentHash }, { artifactId: speech.id, contentHash: speech.contentHash }] };
  delivery.contentHash = filmHash(delivery.content);
  run.artifacts.push(speech); run.state = "NEEDS_ATTENTION"; run.currentStage = "postprocess";
  run.blockers = [{ code: "FILM_ACCEPTANCE_REQUIRED", message: "候选已保存，需要检查或确认采用。", stage: "postprocess" }];
  postprocessScenario = { speech, delivery }; syncVersion(); return postprocessScenario;
}
async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1"), route = url.pathname.replace(/^\/api\/v1/, ""), method = req.method;
  if (method === "GET") {
    const episode = autoDownloads.get(url.pathname);
    if (episode) {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": episode.length, "Cache-Control": "no-store" });
      return res.end(episode);
    }
    if (route === "/auth/session") return send(res, { enabled: true, authenticated: true, role: "creator", username: "隔离验收", accountId: filmFixtureId(4) });
    if (route === `/projects/${projectId}`) return send(res, { id: projectId, title: "雨夜便利店 · 隔离验收示例", version: 1 });
    if (route === `/projects/${projectId}/auto-runs/latest`) return send(res, { run: null });
    if (route === `/projects/${projectId}/script-workbench`) return send(res, { project: { id: projectId }, episodes: [] });
    if (route === "/film-runs/options") return send(res, options);
    if (route === `${path}/latest` || route === runPath) return send(res, { run });
    if (route === `${runPath}/media`) { syncVersion(); return send(res, media); }
    if (/\/media\/[^/]+\/content$/.test(route)) {
      const artifact = run?.artifacts.find(item => route.endsWith(`/media/${item.id}/content`));
      const isAudio = artifact?.kind === "speech";
      const isVideo = artifact?.kind === "delivery" || media?.deliveries.some((item) => route.includes(item.artifactId)) || media?.uploads.some((item) => item.videoArtifactId && route.includes(item.videoArtifactId));
      const bytes = isAudio ? speechAudio : isVideo ? video : png;
      res.writeHead(200, { "Content-Type": isAudio ? "audio/wav" : isVideo ? "video/webm" : "image/png", "Content-Length": bytes.length, "Cache-Control": "no-store" }); return res.end(bytes);
    }
    if (/\/packages\/[^/]+\/download$/.test(route)) { res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="film-scene-fixture.zip"' }); return res.end(zip); }
    return send(res, { error: { code: "FIXTURE_ROUTE_NOT_FOUND", message: route } }, 404);
  }
  assert.equal(req.headers["x-csrf-token"], csrf, "writes must carry the existing session CSRF token");
  const bytes = await body(req);
  const idempotencyKey = req.headers["idempotency-key"];
  calls.push({ method, route, idempotencyKey: idempotencyKey ?? null, byteSize: bytes.length, ...(route.endsWith("/object") ? { sha256: createHash("sha256").update(bytes).digest("hex") } : {}) });
  assert.ok(!/video.generate|VIDEO_GENERATE/.test(route));
  const receiptKey = `${method}:${route}:${idempotencyKey}`;
  if (idempotencyKey && receipts.has(receiptKey)) return send(res, receipts.get(receiptKey));
  if (route.endsWith("/object")) {
    if (route.startsWith("/asset-upload-sessions/")) {
      const session = imageSessions.get(route.split("/")[2]); assert.ok(session); session.status = "UPLOADED";
      return send(res, { uploadSession: session });
    }
    const upload = media.uploads.find((item) => route.includes(item.id)); assert.ok(upload); upload.receivedBytes = bytes.length; upload.state = "UPLOADED"; return send(res, { upload });
  }
  const input = bytes.length ? JSON.parse(bytes.toString()) : {};
  lastWrite = { route, input };
  let reply;
  if (route === path) {
    installReady(); run.input = input; run.state = "RUNNING"; run.currentStage = "screenplay"; run.stages = run.stages.map((stage) => ({ ...stage, state: stage.key === "screenplay" ? "running" : stage.state })); syncVersion(); reply = { run };
  } else if (/\/(pause|resume|cancel)$/.test(route)) {
    assert.equal(input.expectedVersion, run.rowVersion); run.rowVersion++;
    if (postprocessScenario && route.endsWith("/resume")) {
      assert.equal(run.currentStage, "postprocess");
      assert.equal(run.artifacts.some(artifact => artifact.stage === "postprocess" && !artifact.current && !artifact.adoption && !artifact.stale), false, "manual postprocess cannot continue past an unadopted result");
      if (postprocessScenario.delivery.current) { run.state = "PREVIEW_READY"; run.currentStage = null; run.blockers = []; }
      else { assert.equal(postprocessScenario.speech.current, true); run.artifacts.push(postprocessScenario.delivery); run.state = "NEEDS_ATTENTION"; }
    } else run.state = route.endsWith("/pause") ? "PAUSED" : route.endsWith("/cancel") ? "CANCELED" : "RUNNING";
    syncVersion(); reply = { run };
  } else if (route.endsWith("/revisions")) {
    assert.equal(input.expectedVersion, run.rowVersion); const old = run.artifacts.find((item) => route.includes(item.id)); assert.ok(old);
    if (old.kind === "screenplay") {
      assert.ok(Array.isArray(input.content.scenes) && input.content.scenes.length === old.content.scenes.length, "screenplay revisions retain authoritative scenes");
      assert.notDeepEqual(input.content.scenes, old.content.scenes, "a screenplay edit must change production facts, not just prose");
      for (const [index, scene] of input.content.scenes.entries()) {
        const original = old.content.scenes[index];
        assert.equal(scene.sceneId, original.sceneId); assert.equal(scene.heading, original.heading); assert.equal(scene.ending, original.ending);
        assert.deepEqual(scene.dialogue.map(({ lineId, characterId }) => ({ lineId, characterId })), original.dialogue.map(({ lineId, characterId }) => ({ lineId, characterId })));
        assert.ok(input.content.body.includes(scene.action) && scene.dialogue.every(line => input.content.body.includes(line.text)), "prose must contain the same edited production content");
      }
    }
    run.artifacts.push({ ...old, id: filmFixtureId(nextId++), revisionNo: old.revisionNo + 1, current: false, acceptance: "generated", validation: { status: "not_checked", checks: [] }, content: input.content }); run.rowVersion++; syncVersion(); reply = { run };
  } else if (route.endsWith("/accept")) {
    assert.equal(input.expectedVersion, run.rowVersion); const candidate = run.artifacts.find((item) => route.includes(item.id)); assert.ok(candidate);
    const current = run.artifacts.find((item) => item.stage === candidate.stage && item.key === candidate.key && item.current);
    assert.equal(input.expectedCurrentArtifactId, current?.id ?? null); assert.equal(input.contentHash, candidate.contentHash);
    if (current) current.current = false; candidate.current = true; candidate.acceptance = "human_approved";
    if (candidate.kind === "frame") { const shot = media.shots.find((item) => candidate.key === `frame:${item.shot.shotId}`); assert.ok(shot); shot.frame = { artifactId: candidate.id, object: candidate.content.object, contentUrl: `/api/v1${runPath}/media/${candidate.id}/content`, acceptance: candidate.acceptance }; shot.prompt.stale = true; shot.state = "stale"; media.packages.forEach((pack) => { if (pack.manifest.shots.some((item) => item.shot.shotId === shot.shot.shotId)) pack.stale = true; }); }
    if (candidate.kind === "external_video") {
      assert.equal(run.input.policy.autoAccept, false); assert.equal(candidate.validation.status, "passed");
      const pack = media.packages.find(pack => !pack.stale && candidate.dependencies.some(ref => ref.artifactId === pack.artifactId));
      const packArtifact = run.artifacts.find(item => item.id === pack?.artifactId);
      assert.ok(packArtifact?.current && candidate.dependencies.some(ref => ref.artifactId === packArtifact.id && ref.contentHash === packArtifact.contentHash));
      const unit = pack.manifest.units.find(unit => unit.unitId === candidate.content.unitId); assert.ok(unit);
      for (const ref of unit.shots) {
        const shot = media.shots.find(item => item.shot.shotId === ref.shotId); assert.ok(shot);
        shot.video = { artifactId: candidate.id, contentUrl: `/api/v1${runPath}/media/${candidate.id}/content`, startMs: ref.startMs, endMs: ref.endMs };
      }
      if (media.shots.every(shot => shot.video)) { run.currentStage = "postprocess"; run.state = run.input.policy.autoPostprocess ? "POSTPROCESSING" : "PAUSED"; }
    }
    if (["speech", "delivery"].includes(candidate.kind)) {
      assert.ok(postprocessScenario); assert.equal(run.input.policy.autoAccept, false); assert.equal(run.input.policy.autoPostprocess, false);
      assert.ok(candidate.dependencies.every(ref => run.artifacts.some(source => source.id === ref.artifactId && source.contentHash === ref.contentHash && source.current && !source.stale)));
      if (candidate.kind === "delivery") media.deliveries.push({ artifactId: candidate.id, episodeNo: 1, contentUrl: `/api/v1${runPath}/media/${candidate.id}/content`, object: candidate.content.object, quality: candidate.content.quality });
      // Adoption deliberately leaves NEEDS_ATTENTION unchanged. Only the explicit resume route advances the fixture.
      assert.equal(run.state, "NEEDS_ATTENTION");
    }
    run.rowVersion++; syncVersion(); reply = { run };
  } else if (route.endsWith("/prompt")) {
    assert.equal(input.expectedVersion, run.rowVersion); const shot = media.shots.find((item) => route.includes(item.shot.shotId)); assert.ok(shot);
    assert.equal(input.frameArtifactId, shot.frame.artifactId); assert.equal(input.frameSha256, shot.frame.object.checksumSha256);
    shot.prompt.value.text = input.text; shot.prompt.artifactId = filmFixtureId(nextId++); shot.prompt.manual = true; run.rowVersion++; syncVersion(); reply = { run };
  } else if (route.endsWith("/regenerate")) {
    assert.equal(input.expectedVersion, run.rowVersion); const shot = media.shots.find((item) => route.includes(item.shot.shotId)); assert.ok(shot);
    if (input.kind === "image") { shot.frame.artifactId = filmFixtureId(nextId++); shot.frame.object.checksumSha256 = pngHash; shot.prompt.stale = true; shot.state = "stale"; media.packages.forEach((pack) => { if (pack.manifest.shots.some((item) => item.shot.shotId === shot.shot.shotId)) pack.stale = true; }); }
    else { shot.prompt.value.frameArtifactId = shot.frame.artifactId; shot.prompt.value.frameSha256 = shot.frame.object.checksumSha256; shot.prompt.artifactId = filmFixtureId(nextId++); shot.prompt.stale = false; shot.state = "ready"; }
    run.rowVersion++; syncVersion(); reply = { run };
  } else if (route === "/assets/uploads") {
    const id = filmFixtureId(nextId++); const session = { id, projectId, storageProvider: "fixture", temporaryStorageKey: `fixture/${id}`, expectedMimeType: input.mimeType, expectedByteSize: input.byteSize, expectedContentHash: input.contentHash, status: "PENDING", expiresAt: "2027-01-01T00:00:00.000Z", createdBy: "fixture", createdAt: f.FILM_TEST_DATE, completedAt: null, completedAssetId: null, sourceShotRevisionId: null };
    imageSessions.set(id, session); reply = { uploadSession: session, uploadUrl: `/api/v1/asset-upload-sessions/${id}/object` };
  } else if (route.startsWith("/asset-upload-sessions/") && route.endsWith("/complete")) {
    const session = imageSessions.get(route.split("/")[2]); assert.ok(session); session.status = "COMPLETED"; uploadedAsset = filmFixtureId(nextId++); session.completedAssetId = uploadedAsset; reply = { assetId: uploadedAsset };
  } else if (route.endsWith("/frame")) {
    assert.equal(input.assetId, uploadedAsset); const shot = media.shots.find((item) => route.includes(item.shot.shotId)); assert.ok(shot); shot.frame.artifactId = filmFixtureId(nextId++); shot.frame.object.checksumSha256 = pngHash; shot.prompt.stale = true; shot.state = "stale"; run.rowVersion++; syncVersion(); reply = { run };
  } else if (route === `${runPath}/video-uploads`) {
    assert.equal(input.expectedVersion, run.rowVersion); const pack = media.packages.find((item) => item.artifactId === input.packageArtifactId); assert.ok(pack && !pack.stale); assert.equal(input.manifestHash, pack.manifest.manifestHash);
    const upload = { id: filmFixtureId(nextId++), runId, packageArtifactId: input.packageArtifactId, unitId: input.unitId, fileName: input.fileName, byteSize: input.byteSize, receivedBytes: 0, contentType: input.contentType, state: "CREATED", error: null, probe: null, videoArtifactId: null, createdAt: f.FILM_TEST_DATE, expiresAt: "2027-01-01T00:00:00.000Z" }; media.uploads.push(upload); uploadSessions.set(upload.id, input); reply = { upload };
  } else if (route.endsWith("/complete") && route.includes("/video-uploads/")) {
    const upload = media.uploads.find((item) => route.includes(item.id)); assert.ok(upload); upload.state = "READY"; upload.videoArtifactId = filmFixtureId(nextId++); upload.probe = { width: 270, height: 480, durationMs: 12000, frameRate: 24, videoCodec: "vp8", audioCodec: "opus", hasAudio: true, decoded: true, checksumSha256: createHash("sha256").update(video).digest("hex"), byteSize: video.length };
    const pack = media.packages.find((item) => item.artifactId === upload.packageArtifactId); const unit = pack.manifest.units.find((item) => item.unitId === upload.unitId);
    for (const ref of unit.shots) { const shot = media.shots.find((item) => item.shot.shotId === ref.shotId); shot.video = { artifactId: upload.videoArtifactId, contentUrl: `/api/v1${runPath}/media/${upload.videoArtifactId}/content`, startMs: ref.startMs, endMs: ref.endMs }; }
    run.rowVersion++; syncVersion(); reply = { upload, run };
  } else return send(res, { error: { code: "FIXTURE_WRITE_UNKNOWN", message: route } }, 404);
  if (idempotencyKey) receipts.set(receiptKey, structuredClone(reply));
  send(res, reply);
}
const api = createServer((req, res) => { void handle(req, res).catch((error) => { errors.push(String(error)); send(res, { error: { code: "FIXTURE_FAILURE", message: String(error) } }, 500); }); });
await new Promise((ready) => api.listen(0, "127.0.0.1", ready));
const port = Number(process.env.FILM_BROWSER_WEB_PORT ?? 3934), origin = `http://127.0.0.1:${port}`;
const typePath = resolve(web, "next-env.d.ts"), originalTypes = await readFile(typePath, "utf8");
const generatedAgentFiles = await Promise.all(["AGENTS.md", "CLAUDE.md"].map(async (name) => {
  const path = resolve(web, name);
  try { return { path, original: await readFile(path, "utf8") }; }
  catch (error) { if (error.code === "ENOENT") return { path, original: null }; throw error; }
}));
const next = spawn(process.execPath, [webRequire.resolve("next/dist/bin/next"), "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: web, env: { ...process.env, NEXT_PUBLIC_API_BASE_URL: `http://127.0.0.1:${api.address().port}`, NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let log = "", browser, page, playback = null, largeReceipt = null;
next.stdout.on("data", (chunk) => { log += chunk; if (process.env.DEBUG_UI) process.stderr.write(chunk); });
next.stderr.on("data", (chunk) => { log += chunk; if (process.env.DEBUG_UI) process.stderr.write(chunk); });
async function openPage(width, height, view = "flow", startDraft) {
  const context = await browser.newContext({ viewport: { width, height }, locale: "zh-CN", hasTouch: width === 390 });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ["data:", "blob:"].includes(url.protocol)) return route.continue();
    externalRequests.push(url.origin); return route.abort();
  });
  await context.addCookies([{ name: "ads_csrf", value: csrf, url: origin }]);
  if (startDraft) await context.addInitScript(({ key, value }) => {
    if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify(value));
  }, { key: `ads-workbench-draft:film:start:${projectId}`, value: startDraft });
  const nextPage = await context.newPage(); nextPage.setDefaultTimeout(20000);
  nextPage.on("pageerror", (error) => errors.push(error.message));
  await nextPage.goto(`${origin}/projects/${projectId}/film?view=${view}`);
  await nextPage.getByTestId("film-production-workspace").waitFor();
  return nextPage;
}
async function shot(name) {
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  await page.evaluate(() => document.fonts.ready);
  const overflow = await page.evaluate(() => ({ width: innerWidth, actual: document.documentElement.scrollWidth, offenders: [...document.querySelectorAll("body *")].filter((node) => node.getBoundingClientRect().right > innerWidth + 1 && getComputedStyle(node).position !== "fixed").slice(0, 12).map((node) => ({ tag: node.tagName, className: node.className, text: node.textContent?.slice(0, 80) })) }));
  assert.ok(overflow.actual <= overflow.width + 1, `${name}: document overflow ${JSON.stringify(overflow)}`);
  assert.equal(await page.locator('[data-navigation="top"]').count(), 1);
  const file = `${name}.png`; await page.screenshot({ path: resolve(screenshotOutput, file), animations: "disabled" }); screenshots.push(file);
}
const nav = (label) => page.getByRole("navigation", { name: "制作导航" }).getByRole("button", { name: label, exact: true });
try {
  for (let i = 0; i < 60; i++) { if (next.exitCode !== null) throw new Error(`Next exited: ${log.slice(-2000)}`); try { const response = await fetch(`${origin}/projects/${projectId}/film`); if (response.ok) break; } catch {} await delay(500); }
  browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  if (onlyAuto || process.env.FILM_TEST_SNAPSHOT_DIR && !process.env.FILM_BROWSER_CASE) {
    const { checkAutoEpisode } = await import("./film-auto-browser-check.mjs");
    const cases = await checkAutoEpisode({ browser, origin, csrf, directory: process.env.FILM_TEST_SNAPSHOT_DIR, output,
      registerDelivery: (path, bytes) => autoDownloads.set(path, bytes) });
    console.log(JSON.stringify({ passed: true, autoEpisode: cases, paidCalls: 0 }));
  }
  if (!onlyAuto && !onlyPostprocess && !onlyAspect && !onlyInheritance) {
  for (const width of [1440, 390]) {
    page = await openPage(width, width === 390 ? 844 : 960);
    const posted = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes("/api/v1/")) posted.push(new URL(request.url()).pathname);
    });
    await page.route("**/api/v1/film-runs/options", route => route.fulfill({ json: {
      ...f.filmFixtureOptions(), enabled: false, executorReady: false, blockers: [{ code: "FILM_DISABLED", message: "新创作流程尚未启用。" }],
    } }));
    await page.route("**/api/v1/writing/auto-runs/options", route => route.fulfill({ json: {
      enabled: true, storageReady: true, code: "AUTO_CREATION_READY", defaultProvider: "deepseek", viewerIsCreator: true,
      providers: [{ providerKey: "deepseek", label: "DeepSeek", ready: true, models: ["deepseek-v4-pro"], defaultModel: "deepseek-v4-pro" }],
      episodePlanReady: true, research: {}, media: { mockOnly: true, missing: [], realProviders: [] },
      unlimitedCalls: true, directionRetry: true, revisionRounds: { max: 3, default: 3 },
    } }));
    await page.route("**/api/v1/account/membership?preflight=writing", route => route.fulfill({ json: { denial: null } }));
    await page.route("**/api/v1/projects", route => route.fulfill({ status: 201, json: { id: projectId } }));
    const writing = { projectId, runId, state: "running", currentEpisodes: {}, callsUsed: 1, callCap: width === 390 ? 8 : null, stages: [] };
    await page.route(url => url.pathname.startsWith(`/api/v1/projects/${projectId}/auto-runs`), route => route.fulfill({ json: { run: writing } }));
    const start = page.getByRole("button", { name: /AI 自动生成.*(?:本任务不限次数|同意仅按次数控制)/ });
    for (const entry of ["/", "/create#manual-start"]) {
      await page.goto(origin + entry);
      await page.getByRole("heading", { level: 1, name: "一键生成短剧" }).waitFor();
      await start.waitFor();
      assert.equal(await page.getByText(/手动创建|开始构思|高级编辑|剧本工作台|编剧助手|一句话创作/).count(), 0);
      assert.equal(await page.getByLabel("故事灵感").inputValue(), "");
      assert.equal(await page.getByText("文字分镜", { exact: true }).count(), 1);
      assert.match(await start.innerText(), /本任务不限次数.*按实际调用计费，无金额上限/);
      await page.getByText(/选题含无依据的统计数字.*每集每轮最多再纠错 1 次/).waitFor();
      const revisionToggle = page.getByRole("switch", { name: "自动修订和复审" });
      await revisionToggle.click();
      assert.equal(await page.getByText(/选题含无依据的统计数字/).count(), 0);
      await revisionToggle.click();
      await page.getByText(/选题含无依据的统计数字/).waitFor();
    }
    await shot(`00-create-${width}`);
    if (width === 390) {
      await page.setViewportSize({ width: 320, height: 720 });
      await shot("00-create-320");
      await page.setViewportSize({ width, height: 844 });
      await page.getByRole("button", { name: /调用设置/ }).click();
      await page.getByLabel("任务调用次数").selectOption("fixed");
      await page.getByLabel("最多调用（次）").fill("8");
      await page.getByLabel("故事灵感").fill("三年前，便利店店员收到一封来自明天的信。");
      await page.reload();
      await start.waitFor();
      assert.match(await start.innerText(), /最多 8 次/);
      assert.ok((await page.getByLabel("故事灵感").inputValue()).startsWith("三年前"));
    }
    assert.deepEqual(posted, []);
    const sent = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/auto-runs"));
    await start.click();
    const body = (await sent).postDataJSON();
    assert.ok(body.idea.startsWith(width === 390 ? "三年前" : "请自主选择题材"));
    assert.equal(body.callBudget, width === 390 ? 8 : null);
    assert.equal(body.revisionRounds, 3);
    assert.equal(body.autoStoryboardAfterScripts, false);
    await page.waitForURL(`${origin}/projects/${projectId}/film?view=script&writing=${runId}`);
    await page.getByRole("button", { name: "停止编剧" }).waitFor();
    await page.goto(`${origin}/projects/${projectId}/create?step=story`);
    await page.waitForURL(`${origin}/projects/${projectId}/film`);
    await page.getByRole("button", { name: "停止编剧" }).waitFor();
    const { fixtureAutoBible, fixtureAutoEpisode } = apiRequire("@ai-drama/providers/title-writing-fixtures");
    Object.assign(writing, { state: "completed", idea: body.idea, episodeCount: 1, episodeSeconds: 60, quality: "passed",
      packageStatus: "ready", currentEpisodes: { "episode:1": "episode:1" }, stages: [
        { kind: "bible", stageKey: "bible", state: "completed", output: fixtureAutoBible() },
        { kind: "episode", stageKey: "episode:1", state: "completed", output: fixtureAutoEpisode(1) },
      ] });
    await page.goto(`${origin}/projects/${projectId}/film?view=script&writing=${runId}`);
    const plan = page.getByRole("region", { name: "文本制作包" });
    await plan.waitFor();
    await plan.scrollIntoViewIfNeeded();
    await shot(`00-plan-${width}`);
    const download = page.waitForEvent("download");
    await plan.getByRole("button", { name: "导出本集文本制作包" }).click();
    assert.match((await download).suggestedFilename(), /第1集-文本制作包\.txt/);
    assert.deepEqual(posted, ["/api/v1/projects", `/api/v1/projects/${projectId}/auto-runs`]);
    await page.context().close();
  }
  page = await openPage(1440, 1000);
  await page.getByLabel("故事想法").waitFor();
  const startButton = await page.getByRole("button", { name: "开始自动制作", exact: true }).boundingBox();
  assert.ok(startButton && startButton.y + startButton.height <= 1000, "setup primary action remains in the 1440 × 1000 first viewport");
  await shot("01-settings-1440");
  await page.getByLabel("故事想法").fill("雨夜，便利店店员收到一封来自明天的信。");
  await page.getByLabel("费用上限", { exact: true }).fill("10.00");
  await page.getByRole("checkbox", { name: /我确认上述范围/ }).check();
  await page.getByRole("button", { name: "开始自动制作", exact: true }).click();
  await page.getByRole("button", { name: "暂停任务", exact: true }).waitFor(); await shot("02-running-1440");
  await page.getByRole("button", { name: "暂停任务", exact: true }).click(); await page.getByRole("button", { name: "继续任务", exact: true }).waitFor();
  await page.getByRole("button", { name: "继续任务", exact: true }).click(); await page.getByRole("button", { name: "暂停任务", exact: true }).waitFor();
  await nav("剧本").click(); await page.getByTestId("film-artifact-body").filter({ hasText: "雨夜来信" }).waitFor(); await shot("03-screenplay-1440");
  await page.getByRole("button", { name: "编辑正文", exact: true }).click();
  await page.getByLabel("第 1 场可拍动作", { exact: true }).fill("林晚把信放入口袋，转身面对陈默。");
  await page.getByLabel("第 1 场对白 1", { exact: true }).fill("我知道你会来。");
  await page.evaluate(() => scrollTo(0, 0)); await shot("03a-screenplay-edit-1440");
  await page.getByRole("button", { name: "保存新候选", exact: true }).click(); await page.getByRole("button", { name: "采用此版本", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "采用此版本", exact: true }).isEnabled(), false);
  assert.equal(lastWrite.input.content.scenes[0].action, "林晚把信放入口袋，转身面对陈默。");
  assert.equal(lastWrite.input.content.scenes[0].dialogue[0].text, "我知道你会来。");
  assert.ok(lastWrite.input.content.body.includes("林晚：我知道你会来。"));
  installReady(); media = f.filmFixtureMedia(run, false); await page.reload(); await nav("分镜与提示词").click(); await page.getByText("分镜图待生成").first().waitFor(); await shot("04-shots-empty-1440");
  installReady(); await page.reload(); await page.getByLabel("视频提示词正文").waitFor(); await page.locator('img[alt="镜头 1 的分镜图"]').first().evaluate((img) => img.decode()); await shot("05-shots-ready-1440");
  const downloadEvent = page.waitForEvent("download"); await page.getByRole("button", { name: "下载本场制作包", exact: true }).click(); const download = await downloadEvent; assert.equal(download.suggestedFilename(), "film-scene-fixture.zip");
  await page.getByLabel("视频提示词正文").fill("以当前分镜图为首帧，人物缓缓回头，固定镜头，保持服装与空间一致。");
  await page.getByRole("button", { name: "保存提示词版本", exact: true }).click(); await page.getByRole("button", { name: "复制视频提示词", exact: true }).waitFor();
  await page.getByRole("button", { name: "重做画面", exact: true }).first().click(); await page.getByText("来源已更新", { exact: true }).first().waitFor(); assert.equal(await page.getByRole("button", { name: "下载本场制作包", exact: true }).isEnabled(), false); await shot("06-stale-frame-1440");
  installReady(); run.input.policy.autoAccept = false;
  const originalFrame = { ...f.filmFixtureArtifact("cinedance", 100, ""), kind: "frame", key: `frame:${media.shots[0].shot.shotId}`, content: { object: media.shots[0].frame.object } };
  const candidateFrame = { ...originalFrame, id: filmFixtureId(nextId++), revisionNo: 2, current: false, acceptance: "validated" };
  run.artifacts.push(originalFrame, candidateFrame); await page.reload(); await page.getByLabel("分镜图版本").selectOption(candidateFrame.id);
  await page.getByRole("img", { name: "镜头 1 的分镜图候选", exact: true }).evaluate((img) => img.decode());
  assert.equal(await page.getByRole("button", { name: "复制视频提示词", exact: true }).count(), 0); await shot("06a-frame-candidate-1440");
  await page.getByRole("button", { name: "采用这张分镜图", exact: true }).click(); await page.getByText("来源已更新", { exact: true }).first().waitFor();
  assert.equal(lastWrite.input.expectedCurrentArtifactId, originalFrame.id); await shot("06b-frame-adopted-1440");
  installReady(); await page.reload(); await nav("视频回传").click(); await page.getByRole("button", { name: "上传视频", exact: true }).waitFor(); await shot("07-video-return-1440");
  await page.getByRole("button", { name: "上传视频", exact: true }).click(); await page.getByLabel("选择回传视频").waitFor(); await shot("07a-upload-dialog-1440");
  await page.getByLabel("选择回传视频").setInputFiles(videoFile); await page.getByRole("button", { name: "开始上传", exact: true }).click(); await page.getByText("2 / 3 镜已就绪", { exact: true }).waitFor(); await shot("08-video-partial-1440");
  assert.equal(media.uploads.length, 1); assert.equal(new Set(media.shots.filter((item) => item.video).map((item) => item.video.artifactId)).size, 1, "one uploaded source must cover both mapped shots");
  // Size/transport gate only. The isolated mock does not claim to probe this padded sample.
  const largeVideo = Buffer.alloc(12 * 1024 * 1024); video.copy(largeVideo);
  await page.getByRole("button", { name: "上传视频", exact: true }).click();
  await page.getByLabel("选择回传视频").setInputFiles({ name: "transport-only-12mib.webm", mimeType: "video/webm", buffer: largeVideo });
  await page.getByRole("button", { name: "开始上传", exact: true }).click();
  await page.getByRole("dialog", { name: "回传镜头视频" }).waitFor({ state: "hidden" });
  largeReceipt = calls.find((call) => call.route.endsWith("/object") && call.byteSize === largeVideo.length);
  assert.ok(largeReceipt, "Next must forward all 12 MiB, above its general rewrite buffer threshold");
  assert.equal(largeReceipt.sha256, createHash("sha256").update(largeVideo).digest("hex"), "streamed bytes must arrive unchanged");
  await nav("成片预览").click(); await page.getByRole("heading", { name: "等待成片", exact: true }).waitFor(); await shot("09-delivery-waiting-1440");
  const deliveryId = filmFixtureId(nextId++); media.deliveries.push({ artifactId: deliveryId, episodeNo: 1, contentUrl: `/api/v1${runPath}/media/${deliveryId}/content`, object: { objectKey: "fixture/delivery.webm", checksumSha256: createHash("sha256").update(video).digest("hex"), byteSize: video.length, mimeType: "video/webm", durationMs: 12000, width: 270, height: 480 }, quality: { decoded: true, hasAudio: true, passed: true } }); run.rowVersion++; run.state = "PREVIEW_READY"; syncVersion();
  await page.reload(); await page.locator("video").waitFor();
  await page.waitForFunction(() => { const video = document.querySelector("video"); return video?.error || video?.readyState >= 1; });
  const metadata = await page.locator("video").evaluate((video) => ({ error: video.error && { code: video.error.code, message: video.error.message }, duration: video.duration, width: video.videoWidth, height: video.videoHeight, codecSupport: video.canPlayType('video/webm; codecs="vp8, opus"') }));
  assert.equal(metadata.error, null, `candidate video decoding failed: ${JSON.stringify(metadata)}`);
  assert.ok(metadata.codecSupport && Math.abs(metadata.duration - 12) < 0.1 && metadata.width === 270 && metadata.height === 480, `candidate metadata must match actual fixture: ${JSON.stringify(metadata)}`);
  await page.locator("video").evaluate(async (video) => { video.muted = true; await video.play(); });
  await page.waitForFunction(() => { const video = document.querySelector("video"); return video?.error || (video && video.currentTime >= 0.25 && video.getVideoPlaybackQuality().totalVideoFrames > 0); });
  playback = await page.locator("video").evaluate((video) => { video.pause(); return { error: video.error && { code: video.error.code, message: video.error.message }, currentTime: video.currentTime, decodedFrames: video.getVideoPlaybackQuality().totalVideoFrames, duration: video.duration, width: video.videoWidth, height: video.videoHeight }; });
  assert.equal(playback.error, null, `candidate playback failed: ${JSON.stringify(playback)}`);
  assert.ok(playback.currentTime >= 0.25 && playback.decodedFrames > 0, `candidate must actually play decoded frames: ${JSON.stringify(playback)}`);
  await shot("10-delivery-preview-1440");
  for (const viewport of [{ width: 1280, height: 1024 }, { width: 390, height: 844 }]) {
    await page.context().close(); installReady(); media = f.filmFixtureMedia(run, false); page = await openPage(viewport.width, viewport.height, "shots"); await page.getByText("分镜图待生成").first().waitFor(); await shot(`11-shots-empty-${viewport.width}`);
    installReady(); await page.reload(); await page.getByRole("button", { name: "查看镜头 1：雨夜便利店", exact: true }).waitFor(); await shot(`12-shots-ready-${viewport.width}`);
    if (viewport.width === 390) { await page.getByRole("group", { name: "镜头内容" }).getByRole("button", { name: "视频提示词", exact: true }).click(); await page.getByLabel("视频提示词正文").waitFor(); await shot("13-prompt-390"); await page.getByRole("button", { name: "← 返回分镜列表", exact: true }).click(); }
    await nav("视频回传").click(); await page.getByRole("button", { name: "上传视频", exact: true }).waitFor(); await shot(`14-video-return-${viewport.width}`);
    await page.getByRole("button", { name: "上传视频", exact: true }).click(); await page.getByRole("dialog", { name: "回传镜头视频" }).waitFor(); await shot(`15-upload-dialog-${viewport.width}`);
    await page.keyboard.press("Escape"); assert.equal(await page.getByRole("button", { name: "上传视频", exact: true }).evaluate((button) => button === document.activeElement), true);
    if (viewport.width === 390) {
      await nav("剧本").click(); await page.getByRole("button", { name: "编辑正文", exact: true }).click();
      await page.getByLabel("编辑场次", { exact: true }).selectOption("S02");
      await page.getByLabel("第 2 场可拍动作", { exact: true }).fill("陈默收回手，缓慢退到收银台旁。");
      await page.getByLabel("第 2 场对白 1", { exact: true }).fill("你现在可以看了。");
      await page.evaluate(() => scrollTo(0, 0)); await shot("03a-screenplay-edit-390");
      await page.getByRole("button", { name: "保存新候选", exact: true }).click(); await page.getByRole("button", { name: "采用此版本", exact: true }).waitFor();
      assert.equal(lastWrite.input.content.scenes[1].dialogue[0].text, "你现在可以看了。");
      assert.ok(lastWrite.input.content.body.includes("陈默：你现在可以看了。"));
      assert.equal(await page.getByRole("button", { name: "采用此版本", exact: true }).isEnabled(), false);
    }
  }
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await page.context().close();
    const candidate = installManualVideoCandidate(), expectedVersion = run.rowVersion;
    page = await openPage(viewport.width, viewport.height, "videos");
    await page.getByText("新视频待采用", { exact: true }).waitFor();
    assert.equal(await page.getByText("0 / 2 镜已就绪", { exact: true }).count(), 1);
    const acceptButton = page.getByRole("button", { name: "采用视频", exact: true });
    assert.equal(await acceptButton.isEnabled(), true); await acceptButton.scrollIntoViewIfNeeded();
    await shot(`16-video-manual-adoption-${viewport.width}`);
    const previewLink = page.getByRole("link", { name: "预览待采用视频", exact: true }), contentUrl = `/api/v1${runPath}/media/${candidate.id}/content`;
    assert.equal(await previewLink.getAttribute("href"), contentUrl);
    const opened = page.waitForEvent("popup"); await previewLink.click(); const preview = await opened;
    preview.on("pageerror", error => errors.push(error.message));
    await preview.waitForLoadState("domcontentloaded");
    await preview.waitForFunction(() => { const video = document.querySelector("video"); return video?.error || video?.readyState >= 1; });
    const previewMetadata = await preview.locator("video").evaluate(video => ({ error: video.error?.message ?? null, width: video.videoWidth, height: video.videoHeight, duration: video.duration }));
    assert.equal(new URL(preview.url()).pathname, contentUrl); assert.equal(previewMetadata.error, null);
    assert.ok(previewMetadata.width === 270 && previewMetadata.height === 480 && Math.abs(previewMetadata.duration - 12) < 0.1);
    await preview.close(); await page.bringToFront();
    await acceptButton.click();
    await page.getByText("2 / 2 镜已就绪", { exact: true }).waitFor();
    assert.equal(lastWrite.route, `${runPath}/artifacts/${candidate.id}/accept`);
    assert.deepEqual(lastWrite.input, { expectedVersion, expectedCurrentArtifactId: null, contentHash: candidate.contentHash });
    assert.equal(candidate.current, true); assert.equal(run.state, "PAUSED"); assert.equal(run.currentStage, "postprocess");
    assert.equal(await page.getByRole("button", { name: "采用视频", exact: true }).count(), 0);
    await nav("创作流程").click();
    await page.getByRole("definition").filter({ hasText: /^已暂停$/ }).waitFor();
    await page.getByRole("button", { name: "继续任务", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "继续任务", exact: true }).isEnabled(), true);
    manualVideoAdoptions.push({ viewport, artifactId: candidate.id, request: structuredClone(lastWrite), preview: previewMetadata, result: { state: run.state, currentStage: run.currentStage, readyShots: media.shots.filter(shot => shot.video).length } });
  }
  }
  if (!onlyAuto && !onlyAspect && !onlyInheritance) for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    if (page) await page.context().close();
    const { speech, delivery } = installManualPostprocess(), steps = [];
    page = await openPage(viewport.width, viewport.height, "delivery");
    await page.getByRole("button", { name: "采用配音", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "继续后期制作", exact: true }).isEnabled(), false);
    assert.equal(await page.locator("audio").getAttribute("src"), `/api/v1${runPath}/media/${speech.id}/content`);
    await page.waitForFunction(() => { const audio = document.querySelector("audio"); return audio?.error || audio?.readyState >= 1; });
    await page.locator("audio").evaluate(async audio => { audio.muted = true; await audio.play(); });
    await page.waitForFunction(() => { const audio = document.querySelector("audio"); return audio?.error || audio?.currentTime >= 0.15; });
    const audioPlayback = await page.locator("audio").evaluate(audio => { audio.pause(); return { duration: audio.duration, currentTime: audio.currentTime, error: audio.error?.message ?? null }; });
    assert.equal(audioPlayback.error, null); assert.ok(Math.abs(audioPlayback.duration - 2) < 0.1 && audioPlayback.currentTime >= 0.15);
    await shot(`17-postprocess-speech-${viewport.width}`);
    let expectedVersion = run.rowVersion, writeCount = calls.length;
    await page.getByRole("button", { name: "采用配音", exact: true }).click();
    await page.getByRole("button", { name: "采用配音", exact: true }).waitFor({ state: "hidden" });
    assert.equal(calls.length, writeCount + 1); assert.equal(lastWrite.route, `${runPath}/artifacts/${speech.id}/accept`);
    assert.deepEqual(lastWrite.input, { expectedVersion, expectedCurrentArtifactId: null, contentHash: speech.contentHash });
    assert.equal(run.state, "NEEDS_ATTENTION"); assert.equal(run.input.policy.autoPostprocess, false);
    steps.push({ action: "adopt-speech", request: structuredClone(lastWrite), state: run.state });
    expectedVersion = run.rowVersion;
    await page.getByRole("button", { name: "继续后期制作", exact: true }).click();
    await page.getByRole("button", { name: "采用成片", exact: true }).waitFor();
    assert.equal(lastWrite.route, `${runPath}/resume`); assert.deepEqual(lastWrite.input, { expectedVersion });
    steps.push({ action: "explicit-resume", request: structuredClone(lastWrite), state: run.state });
    assert.equal(await page.getByText("候选成片未采用", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "继续后期制作", exact: true }).isEnabled(), false);
    assert.equal(await page.locator("video").getAttribute("src"), `/api/v1${runPath}/media/${delivery.id}/content`);
    await page.waitForFunction(() => { const video = document.querySelector("video"); return video?.error || video?.readyState >= 1; });
    const candidateMetadata = await page.locator("video").evaluate(video => ({ duration: video.duration, width: video.videoWidth, height: video.videoHeight, error: video.error?.message ?? null }));
    assert.equal(candidateMetadata.error, null); assert.ok(candidateMetadata.width === 270 && candidateMetadata.height === 480 && Math.abs(candidateMetadata.duration - 12) < 0.1);
    await page.getByRole("button", { name: "采用成片", exact: true }).scrollIntoViewIfNeeded();
    await shot(`18-postprocess-delivery-candidate-${viewport.width}`);
    expectedVersion = run.rowVersion; writeCount = calls.length;
    await page.getByRole("button", { name: "采用成片", exact: true }).click();
    await page.getByRole("button", { name: "采用成片", exact: true }).waitFor({ state: "hidden" });
    assert.equal(calls.length, writeCount + 1); assert.equal(lastWrite.route, `${runPath}/artifacts/${delivery.id}/accept`);
    assert.deepEqual(lastWrite.input, { expectedVersion, expectedCurrentArtifactId: null, contentHash: delivery.contentHash });
    assert.equal(run.state, "NEEDS_ATTENTION"); assert.equal(delivery.current, true);
    steps.push({ action: "adopt-delivery", request: structuredClone(lastWrite), state: run.state });
    await page.locator("video").evaluate(async video => { video.muted = true; await video.play(); });
    await page.waitForFunction(() => { const video = document.querySelector("video"); return video?.error || (video && video.currentTime >= 0.25 && video.getVideoPlaybackQuality().totalVideoFrames > 0); });
    const deliveryPlayback = await page.locator("video").evaluate(video => { video.pause(); return { currentTime: video.currentTime, decodedFrames: video.getVideoPlaybackQuality().totalVideoFrames, error: video.error?.message ?? null }; });
    assert.equal(deliveryPlayback.error, null); assert.ok(deliveryPlayback.currentTime >= 0.25 && deliveryPlayback.decodedFrames > 0);
    expectedVersion = run.rowVersion;
    await page.getByRole("button", { name: "继续后期制作", exact: true }).click();
    await page.getByRole("button", { name: "继续后期制作", exact: true }).waitFor({ state: "hidden" });
    assert.equal(lastWrite.route, `${runPath}/resume`); assert.deepEqual(lastWrite.input, { expectedVersion });
    assert.equal(run.state, "PREVIEW_READY"); assert.equal(run.currentStage, null); assert.equal(run.generation, 1);
    assert.deepEqual({ autoAccept: run.input.policy.autoAccept, autoPostprocess: run.input.policy.autoPostprocess, audioPolicy: run.input.policy.audioPolicy }, { autoAccept: false, autoPostprocess: false, audioPolicy: "replace-dialogue" });
    steps.push({ action: "explicit-finalize", request: structuredClone(lastWrite), state: run.state });
    await page.evaluate(() => scrollTo(0, 0)); await shot(`19-postprocess-delivery-adopted-${viewport.width}`);
    manualPostprocess.push({ viewport, speechArtifactId: speech.id, deliveryArtifactId: delivery.id, audioPlayback, candidateMetadata, deliveryPlayback, steps, result: { state: run.state, currentStage: run.currentStage, generation: run.generation } });
  }
  if (onlyAspect) for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    if (page) await page.context().close();
    run = null; media = null; options = f.filmFixtureOptions();
    const draft = structuredClone(f.filmFixtureRun().input), originalAspect = viewport.width === 1440 ? "16:9" : "1:1";
    draft.settings.aspectRatio = originalAspect;
    page = await openPage(viewport.width, viewport.height, "flow", draft);
    const select = page.getByRole("combobox", { name: "画幅", exact: true });
    await select.waitFor();
    assert.equal(await select.inputValue(), originalAspect);
    const enabled = await select.locator("option").evaluateAll(options => options.filter(option => !option.disabled).map(option => option.value));
    assert.deepEqual(enabled, ["9:16"]);
    await page.getByText("当前自动制作支持 9:16 竖屏，请改选。", { exact: true }).waitFor();
    const start = page.getByRole("button", { name: "开始自动制作", exact: true }), beforeWrites = calls.length;
    assert.equal(await start.isEnabled(), false);
    await start.evaluate(button => button.form.requestSubmit());
    assert.equal(calls.length, beforeWrites);
    const storedAspect = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).settings.aspectRatio, `ads-workbench-draft:film:start:${projectId}`);
    assert.equal(storedAspect, originalAspect);
    await page.evaluate(() => document.fonts.ready);
    const measureControls = () => Promise.all(["集数", "单集目标时长（秒）", "画幅"].map(async name => ({ name, ...await page.getByLabel(name, { exact: true }).evaluate(element => {
      const bounds = element.getBoundingClientRect(); return { top: bounds.top + scrollY, height: bounds.height };
    }) })));
    const unsupportedControls = await measureControls();
    // Existing inherited line-height makes text inputs 44.390625px; allow only subpixel sizing, not row stretching.
    for (const control of unsupportedControls) assert.ok(Math.abs(control.height - 44) < 1, `${control.name}: field help must not stretch the control (${control.height}px)`);
    assert.equal(unsupportedControls[0].top, unsupportedControls[1].top, "number fields must align at the top");
    if (viewport.width === 1440) assert.equal(unsupportedControls[0].top, unsupportedControls[2].top, "all three desktop controls must align at the top");
    if (viewport.width === 390) await select.scrollIntoViewIfNeeded();
    else await page.evaluate(() => scrollTo(0, 0));
    await shot(`20-settings-unsupported-${viewport.width}`);
    await select.selectOption("9:16");
    assert.equal(await page.getByText("当前自动制作支持 9:16 竖屏，请改选。", { exact: true }).count(), 0);
    const supportedControls = await measureControls();
    assert.deepEqual(supportedControls, unsupportedControls, "field help must not change control position or height from the supported 9:16 state");
    await page.getByRole("checkbox", { name: /我确认上述范围/ }).check();
    await start.click();
    await page.getByRole("button", { name: "暂停任务", exact: true }).waitFor();
    assert.equal(calls.length, beforeWrites + 1); assert.equal(lastWrite.route, path);
    assert.equal(lastWrite.input.settings.aspectRatio, "9:16");
    aspectSelections.push({ viewport, originalAspect, storedAspect, enabled, blockedWrites: 0, unsupportedControls, supportedControls, request: structuredClone(lastWrite) });
  }
  if (onlyInheritance) for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    if (page) await page.context().close();
    installReady(); options = f.filmFixtureOptions();
    const entry = viewport.width === 1440 ? "continue" : "rework", sourceCount = viewport.width === 1440 ? 1 : 2, draftCount = sourceCount === 1 ? 2 : 1;
    run.input.settings = { ...run.input.settings, episodeCount: sourceCount, episodeSeconds: 20, style: "写实电影" };
    run.input.policy.includeWorldbuilding = viewport.width === 1440;
    // Keep this focused source selector short; archived artifacts remain available to the synthetic media DTO.
    for (const artifact of run.artifacts) artifact.current = artifact.kind === "screenplay";
    const sourceSettings = structuredClone(run.input.settings), sourceWorldbuilding = run.input.policy.includeWorldbuilding;
    page = await openPage(viewport.width, viewport.height);
    await page.getByRole("button", { name: "新建接力任务", exact: true }).click();
    await page.getByRole("button", { name: /一句话创作/ }).click();
    await page.getByRole("textbox", { name: "故事想法", exact: true }).fill("保留人物和结局，调整对白节奏。");
    await page.getByRole("spinbutton", { name: "集数", exact: true }).fill(String(draftCount));
    await page.getByRole("spinbutton", { name: "单集目标时长（秒）", exact: true }).fill("30");
    await page.getByRole("textbox", { name: "视觉风格", exact: true }).fill("水彩");
    await page.getByRole("checkbox", { name: /需要独立世界观设定/ }).setChecked(!sourceWorldbuilding);
    await page.getByRole("spinbutton", { name: "费用上限", exact: true }).fill("18.00");
    await page.getByRole("checkbox", { name: /在本次范围与预算内/ }).uncheck();
    await page.getByRole("combobox", { name: /^回传视频的声音处理/ }).selectOption("preserve-original");
    await page.getByRole("checkbox", { name: /视频就绪后/ }).uncheck();
    await page.getByRole("button", { name: entry === "continue" ? /继续已有成果/ : /局部优化/ }).click();
    await page.getByRole("checkbox", { name: /编剧 · screenplay:1/ }).check();
    const draftKey = `ads-workbench-draft:film:start:${projectId}`, before = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), draftKey);
    const count = page.getByRole("spinbutton", { name: "集数", exact: true });
    assert.equal(await count.inputValue(), String(draftCount)); assert.equal(await count.getAttribute("readonly"), "");
    assert.equal(await page.getByRole("spinbutton", { name: "单集目标时长（秒）", exact: true }).inputValue(), "30");
    assert.equal(await page.getByRole("textbox", { name: "视觉风格", exact: true }).inputValue(), "水彩");
    assert.equal(await page.getByRole("combobox", { name: "画幅", exact: true }).isEnabled(), false);
    assert.equal(await page.getByRole("checkbox", { name: /需要独立世界观设定/ }).isEnabled(), false);
    const start = page.getByRole("button", { name: "开始自动制作", exact: true }), beforeWrites = calls.length;
    assert.equal(await start.isEnabled(), false); await start.evaluate(button => button.form.requestSubmit());
    assert.equal(calls.length, beforeWrites);
    await page.getByText("当前草稿与来源创作设置不一致。请沿用来源设置，或从想法、原稿新建任务。", { exact: true }).waitFor();
    await page.getByRole("textbox", { name: "视觉风格", exact: true }).scrollIntoViewIfNeeded();
    await shot(`21-inherited-settings-${viewport.width}`);
    await page.getByRole("button", { name: "沿用来源创作设置", exact: true }).click();
    const restored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), draftKey);
    assert.deepEqual(restored, { ...before, settings: sourceSettings, policy: { ...before.policy, includeWorldbuilding: sourceWorldbuilding } });
    assert.equal(await count.inputValue(), String(sourceCount));
    const consent = page.getByRole("checkbox", { name: /我确认上述范围/ });
    assert.equal(await consent.isChecked(), false); assert.equal(await start.isEnabled(), false);
    await consent.check(); await start.click(); await page.getByRole("button", { name: "暂停任务", exact: true }).waitFor();
    assert.equal(calls.length, beforeWrites + 1);
    assert.deepEqual(lastWrite, { route: path, input: { ...restored, expectedProjectVersion: 1 } });
    const startRequest = structuredClone(lastWrite);

    // An already-created historical request is replayed by exact identity, bypassing new-form compatibility checks.
    const pending = { schema: 1, projectId, runId: null, kind: "start", path, key: `inheritance-replay-${viewport.width}`, body: { ...before, expectedProjectVersion: 1 } };
    run = { ...run, input: structuredClone(pending.body) }; media = f.filmFixtureMedia(run); syncVersion();
    receipts.set(`POST:${path}:${pending.key}`, { run: structuredClone(run) });
    await page.evaluate(({ key, value }) => sessionStorage.setItem(key, JSON.stringify(value)), { key: `ads-workbench-draft:film:pending:${projectId}`, value: pending });
    await page.reload();
    const replayRequest = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === `/api/v1${path}`);
    await page.getByRole("button", { name: "核实原请求", exact: true }).click();
    const replay = await replayRequest;
    assert.deepEqual(replay.postDataJSON(), pending.body); assert.equal(replay.headers()["idempotency-key"], pending.key);
    await page.getByRole("button", { name: "核实原请求", exact: true }).waitFor({ state: "hidden" });
    assert.equal(calls.length, beforeWrites + 2);
    inheritanceCases.push({ viewport, entry, sourceSettings, sourceWorldbuilding, before, restored, blockedWrites: 0, startRequest,
      replay: { key: pending.key, body: pending.body, receivedKey: replay.headers()["idempotency-key"], receivedBody: replay.postDataJSON() } });
  }
  assert.equal(errors.length, 0, errors.join("\n")); assert.equal(externalRequests.length, 0); assert.equal(calls.some((call) => /VIDEO_GENERATE|video\.generate/.test(call.route)), false);
  if (!onlyAuto) {
  const postprocessChecks = ["1440/390 manual speech preview and exact adoption CAS", "adoption preserves policy and does not implicitly resume", "explicit resume exposes the next delivery candidate", "manual delivery preview/adoption and decoded playback", "explicit final resume reaches PREVIEW_READY without changing generation", "no document overflow and shared top navigation"];
  const inheritanceChecks = ["1440/390 continue and rework preserve incompatible draft values and send no write", "creative fields and worldbuilding stay read-only in inheritance modes", "explicit restoration changes only normalized settings and worldbuilding", "start requires renewed consent and preserves objective/source refs/other policy", "historical pending requests replay their exact body and key", "no document overflow and shared top navigation"];
  const evidence = JSON.stringify({ kind: "real-next-chromium-with-stateful-mock-api", case: onlyInheritance ? "inheritance" : onlyAspect ? "aspect" : onlyPostprocess ? "postprocess" : "all", note: "All project, model, quote and media validation replies are synthetic fixtures. FFmpeg creates local playable VP8/Opus WebM and PCM WAV samples only. No real provider or production data is used. Any padded 12 MiB File checks transport integrity only, not media acceptance.", browser: browser.version(), ...(playback ? { playback } : {}), manualVideoAdoptions, manualPostprocess, ...(onlyAspect ? { aspectSelections } : {}), ...(onlyInheritance ? { inheritanceCases } : {}), screenshots, calls, errors, externalRequests, paidCalls: 0, videoGenerationCalls: 0, ...(largeReceipt ? { uploadStreamBytes: largeReceipt.byteSize, uploadStreamSha256: largeReceipt.sha256 } : {}), checks: onlyInheritance ? inheritanceChecks : onlyAspect ? ["1440/390 unsupported historical aspect remains visible and unchanged in draft", "only advertised 9:16 can be selected for a new start", "unsupported submit sends no write", "explicitly choosing 9:16 submits the new selected value", "no document overflow and shared top navigation"] : onlyPostprocess ? postprocessChecks : ["public auto-only routes and old links, V25 unlimited default at 1440 and restored fixed limit at 390, one dispatch after click", "four-entry setup and explicit budget", "pause/resume keep same task", "editable screenplay saves unadopted candidate", "real image bytes rendered", "image change invalidates prompt/package", "scene ZIP download", "File video upload and one-file/two-shot mapping", "12 MiB browser File through Next streaming route reaches API byte-for-byte", "candidate video metadata and advancing decoded playback", "1440/390 manual video preview, exact adoption CAS, and postprocess pause", "1440/1280/390 no document overflow", "shared top navigation without creator sidebar", "upload dialog Escape returns focus", ...postprocessChecks] }, null, 2);
  const evidenceName = onlyInheritance ? "inheritance-evidence.json" : onlyAspect ? "aspect-ratio-evidence.json" : onlyPostprocess ? "postprocess-evidence.json" : "evidence.json";
  await writeFile(resolve(output, evidenceName), evidence);
  await writeFile(resolve(screenshotOutput, evidenceName), evidence);
  console.log(JSON.stringify({ passed: true, screenshots: screenshots.length, writes: calls.length, paidCalls: 0, videoGenerationCalls: 0, output, screenshotOutput }));
  }
} catch (error) {
  if (page) await page.screenshot({ path: resolve(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(error); process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "next.log"), log);
  await writeFile(typePath, originalTypes);
  await browser?.close(); next.kill("SIGTERM"); api.closeAllConnections(); api.close();
  for (const file of generatedAgentFiles) {
    if (file.original !== null) await writeFile(file.path, file.original);
    else await rm(file.path, { force: true });
  }
}
