/**
 * Replays only the HTTP boundary. The snapshots and all media, including the
 * downloadable MP4, come from film-auto-episode.acceptance.spec.ts.
 * Invoke via FILM_BROWSER_CASE=auto FILM_TEST_SNAPSHOT_DIR=... node scripts/film-production-browser-check.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const extension = { "video/mp4": "mp4", "audio/wav": "wav", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export async function checkAutoEpisode({ browser, origin, csrf, directory, output, registerDelivery }) {
  assert.ok(directory, "Export the offline acceptance snapshots with FILM_TEST_SNAPSHOT_DIR first");
  const read = async name => JSON.parse(await readFile(resolve(directory, name + ".json"), "utf8"));
  const [options, progress, progressMedia, run, media] = await Promise.all(
    ["options", "progress", "progressMedia", "run", "media"].map(read));
  assert.equal(options.videoGenerationEnabled, true);
  assert.equal(progress.id, run.id);
  assert.equal(progress.projectId, run.projectId);
  assert.equal(progress.state, "POSTPROCESSING");
  assert.equal(progressMedia.runVersion, progress.rowVersion);
  assert.equal(progressMedia.deliveries.length, 0);
  assert.ok(progress.rowVersion < run.rowVersion);
  assert.equal(run.state, "PREVIEW_READY");
  assert.equal(media.runVersion, run.rowVersion);
  assert.equal(media.deliveries.length, 1);
  const delivery = media.deliveries[0];
  assert.equal(delivery.quality.status, "PASS");
  assert.equal(delivery.object.mimeType, "video/mp4");
  assert.equal(delivery.object.durationMs, 60000);
  const project = "/api/v1/projects/" + run.projectId;
  const runs = project + "/film-runs", task = runs + "/" + run.id;
  const result = origin + "/projects/" + run.projectId + "/film?run=" + run.id;
  const sample = resolve(output, "auto-episode");
  await mkdir(sample, { recursive: true });

  // Only expose named, adopted, byte-verified media from this episode.
  const files = new Map();
  for (const item of run.artifacts) {
    const object = item.content.object;
    if (!item.current || item.stale || !object || !Object.hasOwn(extension, object.mimeType)) continue;
    assert.match(item.id, /^[a-f0-9-]{36}$/i);
    const name = (item.kind === "delivery" ? "delivery" : item.id) + "." + extension[object.mimeType];
    const bytes = await readFile(resolve(directory, name));
    assert.equal(bytes.length, object.byteSize, name);
    assert.equal(sha(bytes), object.checksumSha256, name);
    files.set(task + "/media/" + item.id + "/content", { bytes, contentType: object.mimeType });
  }
  assert.equal(sha(files.get(delivery.contentUrl).bytes), delivery.object.checksumSha256);

  // Chromium can hand a download to its network stack outside Playwright interception.
  // The same URL and bytes must also reach it through Next's ordinary API proxy.
  registerDelivery(delivery.contentUrl, files.get(delivery.contentUrl).bytes);
  const evidence = [];
  for (const viewport of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, locale: "zh-CN", hasTouch: viewport.width === 390,
      acceptDownloads: true, serviceWorkers: "block" });
    await context.addCookies([{ name: "ads_csrf", value: csrf, url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const writes = [], keys = new Set(), errors = [], reads = [], images = [];
    let canFinish = false, finished = false, input;
    const screenshot = async name => {
      await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.locator('[data-navigation="top"]').count(), 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name + " overflow");
      const file = name + "-" + viewport.width + ".png";
      await page.screenshot({ path: resolve(sample, file), animations: "disabled" });
      images.push(file);
    };
    page.on("pageerror", e => errors.push(e.message));
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url()), path = url.pathname;
      try {
        if (["blob:", "data:"].includes(url.protocol)) return route.continue();
        assert.equal(url.origin, origin, "external request denied");
        if (!path.startsWith("/api/v1/") || path === "/api/v1/auth/session" && request.method() === "GET") return route.continue();
        const reply = (json, status = 200) => route.fulfill({ json, status, headers: { "cache-control": "no-store" } });
        if (request.method() === "GET") {
          if (path === "/api/v1/film-runs/options") return reply(options);
          assert.equal(writes.length, 3, "run data read before start");
          if (path === project) return reply({ id: run.projectId, title: "AI 原创短剧", version: 1 });
          if (path === task || path === runs + "/latest") {
            finished = canFinish;
            const snapshot = finished ? run : progress;
            reads.push(snapshot.rowVersion);
            return reply({ run: snapshot });
          }
          if (path === task + "/media") return reply(finished ? media : progressMedia);
          const file = files.get(path);
          assert.ok(file, "unexpected media URL " + path);
          if (path === delivery.contentUrl) assert.ok(finished, "premature delivery");
          return route.fulfill({ status: 200, contentType: file.contentType, body: file.bytes });
        }
        assert.equal(request.method(), "POST");
        assert.equal(request.headers()["x-csrf-token"], csrf);
        const key = request.headers()["idempotency-key"];
        assert.ok(key && !keys.has(key), "missing or reused dispatch identity");
        keys.add(key);
        const body = request.postDataJSON();
        const expected = ["/api/v1/film-runs/preflight", "/api/v1/projects", runs];
        assert.equal(path, expected[writes.length], "unexpected or duplicate write");
        writes.push(path);
        if (writes.length === 1) {
          assert.equal(body.entry, "idea");
          assert.equal(body.idea, "");
          assert.deepEqual(body.settings, run.input.settings);
          assert.deepEqual(body.policy, run.input.policy);
          assert.equal(body.policy.autoVideo, true);
          assert.equal(body.policy.allowUnpricedCalls, false);
          assert.equal(body.policy.autoConfigVersion, options.autoVideo.configVersion);
          assert.equal(body.policy.maximumAmount, options.autoVideo.maximumAmount);
          assert.equal(body.policy.maxCalls, options.autoVideo.maxCalls);
          input = body;
          return reply({ ready: true });
        }
        if (writes.length === 2) {
          assert.equal(body.writingStart, true);
          assert.equal(body.episodeCount, 1);
          assert.equal(body.targetEpisodeSeconds, 60);
          return reply({ id: run.projectId }, 201);
        }
        assert.deepEqual(body, input, "start payload changed after preflight");
        return reply({ run: progress }, 202);
      } catch (error) {
        errors.push(String(error));
        await route.abort().catch(() => {});
      }
    });
    try {
      await page.goto(origin + (viewport.width === 390 ? "/create" : "/"));
      const button = name => page.getByRole("button", { name, exact: true });
      const start = button("AI 自动生成");
      await start.waitFor();
      assert.equal(await page.getByRole("textbox", { name: "故事灵感" }).inputValue(), "");
      assert.equal(writes.length, 0);
      await screenshot("entry");
      await start.click();
      await page.waitForURL(result);
      await page.getByTestId("film-auto-progress").waitFor();
      await page.locator('[role="progressbar"][aria-valuenow="5"]').waitFor();
      await button("暂停生成").waitFor();
      await screenshot("progress");
      // Release the final snapshot for the next ordinary poll, without a manual resume or upload.
      canFinish = true;
      await page.getByTestId("film-auto-workbench").waitFor();
      const waitForEpisode = async () => {
        await page.locator('video[src="' + delivery.contentUrl + '"]').first().waitFor({ state: "attached" });
        await button("导出").waitFor();
        assert.ok(await button("导出").isEnabled());
        assert.ok(await button("预览本集").isEnabled());
        assert.ok(await page.locator('section[aria-label="剧本"]').count());
        assert.ok(await page.locator('section[aria-label="本句配音"]').count());
        assert.ok(await page.locator('section[aria-label="镜头提示词"]').count());
      };
      await waitForEpisode();
      await screenshot("workbench");
      const previous = reads.length;
      await page.reload();
      await waitForEpisode();
      assert.ok(reads.length > previous);
      assert.equal(reads.at(-1), run.rowVersion);
      assert.equal(page.url(), result);
      // Some Chromium builds omit H.264/AAC. All builds must actually download and hash the original MP4.
      await button("导出").click();
      const dialog = page.getByRole("dialog", { name: "导出成片" });
      const link = dialog.getByRole("link", { name: "下载视频" });
      assert.equal(await link.getAttribute("href"), delivery.contentUrl);
      await screenshot("export");
      const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
      assert.match(download.suggestedFilename(), /\.mp4$/i);
      assert.equal(await download.failure(), null);
      const bytes = await readFile(await download.path());
      assert.equal(bytes.length, delivery.object.byteSize);
      assert.equal(sha(bytes), delivery.object.checksumSha256);
      assert.equal(writes.length, 3);
      assert.deepEqual(errors, []);
      evidence.push({ viewport, writes, reads, images, delivery: { bytes: bytes.length, sha256: sha(bytes), durationMs: delivery.object.durationMs } });
    } catch (error) {
      await page.screenshot({ path: resolve(sample, "failed-" + viewport.width + ".png"), fullPage: true }).catch(() => {});
      throw new Error([String(error), ...errors].join("\n"), { cause: error });
    } finally {
      await context.close();
    }
  }
  await writeFile(resolve(sample, "evidence.json"), JSON.stringify({ browser: browser.version(),
    source: "Offline FilmProductionService and FilmMediaService snapshots replayed at the browser HTTP boundary",
    paidCalls: 0, cases: evidence }, null, 2));
  return evidence;
}
