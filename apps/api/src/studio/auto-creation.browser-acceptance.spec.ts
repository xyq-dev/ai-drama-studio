/// <reference lib="dom" />
/**
 * AI automatic creation in a real browser with the site login on. Chrome drives the built Next app, which reaches the
 * real Nest API through its same-origin /api/v1 rewrite; the API runs on a new, empty, disposable PostgreSQL database
 * with the test site's migration combination (base seven, guarded Claude, candidate and DeepSeek candidate migrations,
 * script breakdown NOT applied) plus the guarded automatic creation, creator-account and membership migrations. NOT part of `test` or `integration`:
 *   pnpm build && pnpm --filter @ai-drama/api auto-creation:browser-acceptance
 * with the title writing acceptance guard variables. What is not real: the model. The automatic creation service the
 * controller uses is built here with the automatic creation double as its transport (DeepSeek wire format, the
 * configured default); it records every request and never opens a network connection.
 * DOM and layout checks are asserted here; the screenshots it saves are for a separate visual review.
 */
import "reflect-metadata";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { type Browser, type BrowserContext, type Locator, type Page, type Request, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTO_CREATION_CHECKS_V21, AUTO_CREATION_CHECKS_VERSION, AUTO_CREATION_PROMPT_VERSION,
  autoCreationNormalCalls, autoCreationWorstCalls, type AutoCreationFrozenInput } from "@ai-drama/contracts";
import {
  AUTO_CREATION_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION,
  BASE_MIGRATIONS,
  CREATOR_ACCOUNT_PLAN_MIGRATION,
  STAFF_MEMBERSHIP_MIGRATION,
  GUARDED_SINGLE_MIGRATIONS,
  PostgresAutoCreationStore,
  SCRIPT_BREAKDOWN_MIGRATION,
  TextChainService,
  WRITING_CANDIDATE_DEEPSEEK_MIGRATION,
  WRITING_CANDIDATE_MIGRATION,
  WRITING_PROVIDER_MIGRATION,
  checkTitleWritingAcceptanceEnv,
  closePostgresPool,
  createPostgresPool,
  runMigrations,
  verifyTitleWritingAcceptanceDatabase,
} from "@ai-drama/database";
import { AutoCreationEngine, hashAutoCreationInput, titleWritingProviderConfigs } from "@ai-drama/providers";
import { autoFixtureTransport, type AutoFixtureExchange, type AutoFixturePlan } from "@ai-drama/providers/title-writing-fixtures";
import { AppModule } from "../app.module";
import { studioWritingProviders } from "./writing-channels";
import { createWritingCreator } from "../../test/creator-browser-acceptance";
import { hashPassword } from "../auth/password-hash";
import { loadApiEnv } from "../config/env";
import { SafeExceptionFilter } from "../http/safe-exception.filter";
import { AutoCreationService } from "./auto-creation.service";
import type { StudioRuntime } from "./studio.runtime";
import { AUTO_CREATION_SERVICE, STUDIO_RUNTIME } from "./tokens";

const decision = checkTitleWritingAcceptanceEnv(process.env);
if (!decision.ok) throw new Error(`Auto creation browser acceptance refused: ${decision.reason}`);
const acceptanceUrl = decision.url;

const ROOT = join(__dirname, "..", "..", "..", "..");
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const API_PORT = 3001;
const WEB_PORT = 3010;
const WEB = `http://127.0.0.1:${String(WEB_PORT)}`;
const API = `http://127.0.0.1:${String(API_PORT)}`;
const PASSWORD = `acceptance-${randomUUID()}`;
const DEEPSEEK_STUB_KEY = `stub-deepseek-not-a-provider-key-${randomUUID()}`;
const DESKTOP = { width: 1280, height: 800 };
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const pool = createPostgresPool({ connectionString: acceptanceUrl, connectionTimeoutMs: 2_000, statementTimeoutMs: 10_000, queryTimeoutMs: 10_000 });
async function q<T = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, values) as { rows: T[] }).rows;
}
const evidenceDir = process.env.TITLE_WRITING_ACCEPTANCE_EVIDENCE_DIR;
const shotsDir = evidenceDir ? join(evidenceDir, "auto-creation-screenshots") : null;
const evidence: Record<string, unknown> = { screenshots: [] as string[], layout: [] as unknown[], flows: {} as Record<string, unknown>, paidCalls: 0 };

let plan: AutoFixturePlan = {};
const seen: AutoFixtureExchange[] = [];
const transport = autoFixtureTransport({ seen, plan: new Proxy({}, { get: (_target, key) => (plan as Record<string | symbol, unknown>)[key] }) as AutoFixturePlan });
const providers = studioWritingProviders(titleWritingProviderConfigs({ DEEPSEEK_API_KEY: DEEPSEEK_STUB_KEY }));

function autoService(runtime: StudioRuntime): AutoCreationService {
  const store = new PostgresAutoCreationStore(runtime.pool, new TextChainService(runtime.pool));
  return new AutoCreationService({
    workspaceId: WORKSPACE, enabled: true, operatorToken: null, siteOperator: true, defaultProvider: "deepseek", providers, store,
    engine: new AutoCreationEngine({ workspaceId: WORKSPACE, store, providers, transport, maxCallsPerDay: 200, timeoutMs: 30_000 }),
    projects: runtime.store, maxCallsPerDay: 200, maxActiveRuns: 2, research: { fetchEnabled: false, allowedHosts: [] },
  });
}

let creator: Awaited<ReturnType<typeof createWritingCreator>>;
let app: INestApplication | undefined;
let web: { child: ChildProcess; logs: () => string } | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page;
const pageErrors: string[] = [];

async function bootApi(): Promise<INestApplication> {
  const env = loadApiEnv({
    NODE_ENV: "test", DATABASE_URL: acceptanceUrl, REDIS_URL: "redis://127.0.0.1:6399", S3_ENDPOINT: "http://127.0.0.1:59000", S3_REGION: "us-east-1",
    S3_BUCKET: "ai-drama-dev", S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test", APP_WORKSPACE_ID: WORKSPACE,
    SITE_AUTH_ENABLED: "true", SITE_AUTH_USERNAME: "admin",
    SITE_AUTH_PASSWORD_HASH: await hashPassword(randomUUID(), { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 }), SITE_AUTH_PUBLIC_ORIGIN: WEB,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(env)] })
    .overrideProvider(AUTO_CREATION_SERVICE).useFactory({ inject: [STUDIO_RUNTIME], factory: (runtime: StudioRuntime) => autoService(runtime) })
    .compile();
  const nest = moduleRef.createNestApplication();
  nest.setGlobalPrefix("api/v1");
  nest.useGlobalFilters(new SafeExceptionFilter());
  await nest.init();
  await nest.listen(API_PORT, "127.0.0.1");
  return nest;
}

function startWeb() {
  const nextBin = createRequire(join(ROOT, "apps", "web", "package.json")).resolve("next/dist/bin/next");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [nextBin, "start", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)],
    { cwd: createRequire(join(ROOT, "apps/web/package.json"))("./e2e/build-retired-pages.cjs")() as string, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  const append = (chunk: Buffer) => { logs = `${logs}${chunk.toString()}`.slice(-8_000); };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  return { child, logs: () => logs };
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>, ms = 90_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** At 1280×800, 1440×900 and 390×844: no horizontal overflow, the primary action visible inside the viewport and not covered. */
async function viewports(name: string, ready: Locator, primary?: Locator): Promise<void> {
  for (const [label, size] of [["1280", DESKTOP], ["1440", WIDE], ["390", PHONE]] as const) {
    await page.setViewportSize(size);
    await ready.first().waitFor({ state: "visible", timeout: 20_000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${name} ${label}: horizontal overflow`).toBeLessThanOrEqual(0);
    let primaryInView: boolean | null = null;
    if (primary) {
      await primary.scrollIntoViewIfNeeded();
      const box = await primary.boundingBox();
      expect(box, `${name} ${label}: primary action has no box`).not.toBeNull();
      primaryInView = box!.x >= -1 && box!.x + box!.width <= size.width + 1;
      expect(primaryInView, `${name} ${label}: primary action outside the viewport`).toBe(true);
      const covered = await primary.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !(hit && (hit === node || node.contains(hit)));
      });
      expect(covered, `${name} ${label}: primary action is covered`).toBe(false);
    }
    (evidence.layout as unknown[]).push({ name, viewport: label, overflow, primaryInView });
    if (shotsDir) {
      const file = `${name}-${label}.png`;
      // Capture from the top after testing the action. A scrolled full-page capture can
      // otherwise stitch the offscreen fixed skip link over the page heading.
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.screenshot({ path: join(shotsDir, file), fullPage: true });
      (evidence.screenshots as string[]).push(file);
    }
  }
  await page.setViewportSize(DESKTOP);
}

const headline = () => page.getByTestId("auto-headline");

beforeAll(async () => {
  const verified = await verifyTitleWritingAcceptanceDatabase({ query: async (sql, values) => ({ rows: await q(sql, values) }) }, decision.databaseName);
  if (!verified.ok) {
    await closePostgresPool(pool);
    throw new Error(`Auto creation browser acceptance refused: ${verified.reason}`);
  }
  expect((await runMigrations(pool, undefined, { before: SCRIPT_BREAKDOWN_MIGRATION })).applied).toEqual([...BASE_MIGRATIONS]);
  for (const name of [WRITING_PROVIDER_MIGRATION, WRITING_CANDIDATE_MIGRATION, WRITING_CANDIDATE_DEEPSEEK_MIGRATION, AUTO_CREATION_MIGRATION, AUTO_CREATION_V22_MIGRATION, AUTO_CREATION_V24_MIGRATION, AUTO_CREATION_V25_MIGRATION, CREATOR_ACCOUNT_PLAN_MIGRATION, STAFF_MEMBERSHIP_MIGRATION]) {
    expect((await runMigrations(pool, undefined, { only: { name, requires: GUARDED_SINGLE_MIGRATIONS[name]! } })).applied).toEqual([name]);
  }
  const ledger = (await q<{ name: string }>("SELECT name FROM schema_migration ORDER BY name")).map((row) => row.name);
  expect(ledger).not.toContain(SCRIPT_BREAKDOWN_MIGRATION);
  await pool.query(`CREATE TABLE IF NOT EXISTS shot_video_prompt (
    shot_revision_id uuid PRIMARY KEY REFERENCES shot_revision(id),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  evidence.migrationsApplied = ledger;
  await q("INSERT INTO workspace (id, name, status) VALUES ($1, 'auto-creation-browser-acceptance', 'ACTIVE')", [WORKSPACE]);
  creator = await createWritingCreator(pool, WORKSPACE, PASSWORD);
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  app = await bootApi();
  web = startWeb();
  await waitFor("the API", async () => (await fetch(`${API}/api/v1/health/live`)).ok);
  await waitFor("the web app", async () => (await fetch(`${WEB}/login`)).ok);
  // Anonymous: the paid start is refused before anything is written.
  const anonymous = await fetch(`${WEB}/api/v1/projects/${randomUUID()}/auto-runs`, { method: "POST", headers: { origin: WEB, "content-type": "application/json" }, body: "{}" });
  expect(anonymous.status).toBe(401);
  const executablePath = process.env.AUTO_CREATION_ACCEPTANCE_BROWSER_PATH;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chrome" }) });
  context = await browser.newContext({ viewport: DESKTOP, acceptDownloads: true });
  page = await context.newPage();
  page.on("pageerror", (error) => { pageErrors.push(error.message); });
}, 240_000);

afterAll(async () => {
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  await stopChild(web?.child);
  await app?.close().catch(() => undefined);
  await closePostgresPool(pool).catch(() => undefined);
  evidence.stub = { totalSends: seen.length, stages: seen.map((item) => item.stage), endpoints: [...new Set(seen.map((item) => item.url))] };
  evidence.pageErrors = pageErrors;
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
    const text = JSON.stringify(evidence, null, 2);
    if (text.includes(PASSWORD) || text.includes(DEEPSEEK_STUB_KEY) || text.includes(acceptanceUrl)) throw new Error("secret in evidence");
    await writeFile(join(evidenceDir, "auto-creation-browser-acceptance.json"), `${text}\n`, "utf8");
  }
}, 60_000);

let firstProject = "";

describe("AI automatic creation in a real browser (site login, built web, real API, isolated PostgreSQL, model stubbed)", () => {
  it("A: empty idea, one click, the default one sixty-second episode; progress, refresh recovery, statuses and downloads", async () => {
    plan = {};
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/login\?returnTo=%2Fcreate/, { timeout: 30_000 });
    await page.getByLabel("账号").fill(creator.username);
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL(`${WEB}/create`, { timeout: 30_000 });
    const card = page.getByTestId("auto-creation-start");
    await card.waitFor({ timeout: 30_000 });
    await page.getByRole("heading", { level: 1, name: "AI 自动创作", exact: true }).waitFor();
    expect(await page.getByRole("navigation", { name: "创作方式" }).count()).toBe(0);
    expect(await page.locator("#series-start, #title-start, #script-import, #manual-start, #inspiration").count()).toBe(0);
    expect(await page.getByRole("button", { name: "AI 一键创作" }).count()).toBe(0);
    const usage = card.getByText("查看用量明细", { exact: true });
    await usage.waitFor();
    expect(await card.getByTestId("auto-calls").isVisible()).toBe(false);
    await usage.click();
    await card.getByTestId("auto-calls").waitFor();
    // The plan shown before the start: the real provider and model, call counts, research limits.
    await expect.poll(async () => await page.getByTestId("auto-provider-target").textContent(), { timeout: 30_000 }).toContain("DeepSeek · deepseek-flash");
    expect(await page.getByTestId("auto-calls").textContent()).toContain("正常 6 次");
    expect(await page.getByTestId("auto-calls").textContent()).toContain("完整流程预计 16 次");
    expect(await card.getByText(/选题含无依据的统计数字/).isVisible()).toBe(true);
    expect(await page.getByTestId("auto-calls").textContent()).toContain("本任务不限次数。");
    expect(await page.getByTestId("auto-research-mode").textContent()).toContain("AI 创作策划");
    expect(await page.locator("#auto-episodes").inputValue()).toBe("1");
    expect(await page.locator("#auto-seconds").inputValue()).toBe("60");
    await usage.click();
    const startButton = card.getByRole("button", { name: "开始创作", exact: true });
    await viewports("01-auto-start", card, startButton);
    const navigated = page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
    await startButton.click();
    await navigated;
    firstProject = /\/projects\/([0-9a-f-]{36})\/auto$/.exec(page.url())![1]!;
    expect(await q("SELECT owner_account_id FROM project WHERE id = $1", [firstProject])).toEqual([{ owner_account_id: creator.accountId }]);
    await expect.poll(async () => await headline().textContent(), { timeout: 90_000, interval: 300 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
    // Reload: the stored stages and results come back as they are.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    const states = await page.locator("[data-testid=auto-stages] li").evaluateAll((items) => items.map((item) => `${item.getAttribute("data-stage")}=${item.getAttribute("data-state")}`));
    expect(states).toEqual(["sources=completed", "research=completed", "directions=completed", "bible=completed", "outline=completed", "episode:1=completed", "review:1=completed"]);
    expect(await page.getByTestId("auto-quality").textContent()).toContain("不是人工审核");
    expect(await page.getByTestId("auto-video-status").textContent()).toContain("正式生图、视频和配音已暂停");
    expect(await page.getByTestId("auto-call-count").textContent()).toContain("已用 6 次 · 本任务不限次数");
    expect(await page.getByTestId("auto-research").count()).toBe(0);
    expect(await page.getByTestId("auto-sources").count()).toBe(0);
    expect(await page.getByTestId("auto-research-detail").count()).toBe(0);
    await page.getByTestId("auto-direction").getByText("午夜工资单").first().waitFor();
    await viewports("02-auto-run-done", page.getByTestId("auto-status"), page.getByTestId("auto-download-md"));
    const episodes = page.getByTestId("auto-episodes");
    const episode = episodes.locator("details");
    const summary = episode.locator("summary");
    const script = episode.getByRole("heading", { name: "剧本正文" });
    expect(await episodes.textContent()).toContain("已写好 1 / 1 集");
    expect(await summary.textContent()).toContain("第 1 集 · 午夜工资单");
    expect(await script.isVisible()).toBe(false);
    await summary.focus();
    await page.keyboard.press("Enter");
    await episode.getByRole("heading", { name: "出场人物" }).waitFor();
    await episode.getByText("总部巡查员", { exact: true }).waitFor();
    await episode.getByText("第 1 场 · 小区楼道 · 内景 · 夜", { exact: true }).first().waitFor();
    await script.waitFor();
    await episode.getByRole("heading", { name: "集尾交接" }).waitFor();
    await viewports("02c-auto-episode-details", script, summary);
    await summary.click();
    expect(await script.isVisible()).toBe(false);
    expect(seen).toHaveLength(autoCreationNormalCalls(1));
    // Downloads through the same-origin rewrite.
    const [markdown] = await Promise.all([page.waitForEvent("download"), page.getByTestId("auto-download-md").click()]);
    const markdownPath = join(shotsDir ?? ROOT, "auto-package.md");
    await markdown.saveAs(markdownPath);
    const scriptPackage = await readFile(markdownPath, "utf8");
    expect(scriptPackage).toContain("## 逐集剧本");
    expect(scriptPackage).not.toMatch(/## 研究资料与限制|## AI 创作策划|## 受众与市场分析|用户设定与资料记录/u);
    const response = await page.request.get(`${WEB}/api/v1/projects/${firstProject}/auto-runs/${(await q<{ id: string }>("SELECT id FROM auto_creation_run WHERE project_id = $1", [firstProject]))[0]!.id}/package?format=json`);
    expect(response.headers()["content-disposition"]).toContain("attachment");
    const json = await response.json() as { status: Record<string, string>; episodes: unknown[]; research: { sources: { researchMode: string } } };
    expect(json.status).toMatchObject({ scriptPackage: "ready", video: "not_started", humanReview: "not_confirmed" });
    expect(json.research.sources.researchMode).toBe("limited");
    // The database: one run, six calls, billing unknown, a DRAFT story authored by the machine run.
    const run = (await q<{ id: string; state: string; quality: string; calls_used: number; provider_key: string; model: string }>(
      "SELECT id, state, quality, calls_used, provider_key, model FROM auto_creation_run WHERE project_id = $1", [firstProject]));
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ state: "completed", quality: "passed", calls_used: 6, provider_key: "deepseek", model: "deepseek-flash" });
    const stories = await q<{ review_status: string; created_by: string }>("SELECT review_status, created_by FROM story_revision WHERE project_id = $1", [firstProject]);
    expect(stories).toEqual([{ review_status: "DRAFT", created_by: `auto-creation:${run[0]!.id}` }]);
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM auto_creation_call WHERE run_id = $1 AND billing_status = 'unknown'", [run[0]!.id]))[0]!.n).toBe(6);
    (evidence.flows as Record<string, unknown>).A = { stubSends: seen.length, run: run[0], stories };
  }, 240_000);

  it("A2: review the story, place the draft and read it without returning to the run", async () => {
    expect(firstProject).not.toBe("");
    const sendsBefore = seen.length;
    const runId = (await q<{ id: string }>("SELECT id FROM auto_creation_run WHERE project_id = $1", [firstProject]))[0]!.id;
    await page.goto(`${WEB}/projects/${firstProject}/auto`, { waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    // The run's own link opens the story review of the work.
    await page.getByRole("link", { name: "去作品中人工审核故事" }).click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/create?step=story`, { timeout: 30_000 });
    await page.getByRole("heading", { name: "第 1 步 · 定故事" }).waitFor({ timeout: 30_000 });
    const entry = page.getByTestId("auto-run-entry");
    await entry.waitFor({ timeout: 30_000 });
    await entry.getByText("故事待确认").waitFor();
    expect(await entry.getByRole("button", { name: "写入并查看剧本" }).count()).toBe(0);
    const place = page.getByRole("button", { name: "确认故事并写入剧本", exact: true });
    await place.waitFor({ timeout: 20_000 });
    // The entry stays after a refresh, and after signing in again with the work opened directly.
    await page.reload({ waitUntil: "domcontentloaded" });
    await entry.waitFor({ timeout: 30_000 });
    // Leave the work first: a request of the open page answered 401 after the cookies are gone sends that page to the
    // login on its own, which would race (and abort) the direct navigation below.
    await page.goto("about:blank");
    await context!.clearCookies();
    await page.goto(`${WEB}/projects/${firstProject}/create`, { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/login\?returnTo=/, { timeout: 30_000 });
    await page.getByLabel("账号").fill(creator.username);
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/create`, { timeout: 30_000 });
    await entry.waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: /^第 1 步 定故事/ }).click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/create?step=story`);
    await viewports("02b-auto-entry-on-work", place, place);
    const placed = page.waitForResponse((response) => response.request().method() === "POST" && response.url().includes(`/auto-runs/${runId}/scripts`), { timeout: 20_000 });
    const reviews = ["IN_REVIEW", "APPROVED"].map(to => page.waitForResponse(response =>
          response.request().method() === "POST" && response.url().includes(`/projects/${firstProject}/stories/`)
          && response.url().endsWith("/review") && response.request().postDataJSON().to === to, { timeout: 20_000 }));
    await place.click();
    expect((await Promise.all(reviews)).map(response => response.status())).toEqual([200, 200]);
    expect((await placed).status()).toBe(200);
    expect((await q<{ review_status: string }>("SELECT sr.review_status FROM story_revision sr JOIN project p ON p.current_story_revision_id = sr.id WHERE p.id = $1",
      [firstProject]))[0]!.review_status).toBe("APPROVED");
    await page.waitForURL(`${WEB}/projects/${firstProject}/create?step=script`, { timeout: 30_000 });
    await page.getByRole("heading", { name: "第 2 步 · 看剧本" }).waitFor();
    await entry.getByText("分集剧本已写入").waitFor();
    await expect.poll(async () => (await page.locator('textarea[aria-label="正文"]').inputValue({ timeout: 5000 })).trim().length,
      { timeout: 20_000 }).toBeGreaterThan(0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await entry.getByText("分集剧本已写入").waitFor();
    expect(await place.count()).toBe(0);
    await entry.getByRole("link", { name: "查看创作任务" }).click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/auto`, { timeout: 30_000 });
    await page.getByRole("link", { name: "查看分集剧本", exact: true }).waitFor();
    await page.getByTestId("auto-script-save-episode:1").waitFor({ timeout: 20_000 });
    // Refresh: the placement is stored, and nothing was sent to a model.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await page.getByTestId("auto-script-save-episode:1").textContent(), { timeout: 30_000 }).toContain("已写入作品分集草稿");
    // Written by the person who placed them (a DRAFT, to be reviewed like any script), once.
    const scripts = await q<{ review_status: string }>("SELECT review_status FROM script_revision WHERE project_id = $1", [firstProject]);
    expect(scripts).toEqual([{ review_status: "DRAFT" }]);
    expect((await q<{ script_save: string }>("SELECT script_save FROM auto_creation_stage WHERE run_id = $1 AND stage_key = 'episode:1'", [runId]))[0]!.script_save).toBe("saved");
    expect(seen.length).toBe(sendsBefore);
    (evidence.flows as Record<string, unknown>).A2 = { byPage: ["去作品中人工审核故事", "reload", "sign in again", "确认故事并写入剧本", "看剧本", "reload", "查看创作任务", "reload"], scripts, stubSends: 0 };
  }, 240_000);

  it("A3: the completed run opens the added episode in the built script workbench without model calls", async () => {
    expect(firstProject).not.toBe("");
    const sendsBefore = seen.length;
    const plannedCount = async () => (await q<{ episode_count: number }>(
      "SELECT episode_count FROM project WHERE id = $1", [firstProject]))[0]?.episode_count;

    await page.goto(`${WEB}/projects/${firstProject}/auto`, { waitUntil: "domcontentloaded" });
    const episodes = page.getByTestId("auto-episodes");
    await episodes.getByRole("button", { name: "续写下一集", exact: true }).click();
    expect(await plannedCount()).toBe(1);

    await episodes.getByRole("button", { name: "在本作品新增第 2 集", exact: true }).click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/script?episode=2`);
    await page.getByRole("heading", { name: "剧本工作台" }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "编写新版大纲", exact: true }).waitFor({ state: "visible" });
    expect(await plannedCount()).toBe(2);

    await page.goto(`${WEB}/projects/${firstProject}/auto`, { waitUntil: "domcontentloaded" });
    const existing = page.getByTestId("auto-episodes").getByRole("link", { name: "打开第 2 集", exact: true });
    await existing.click();
    await page.waitForURL(`${WEB}/projects/${firstProject}/script?episode=2`);
    await page.getByRole("button", { name: "编写新版大纲", exact: true }).waitFor({ state: "visible" });
    expect(await plannedCount()).toBe(2);
    expect(seen.length).toBe(sendsBefore);
  }, 120_000);

  it("A4: choosing 玄幻修仙 with no idea produces a readable story and its two episodes without a manual writing step", async () => {
    plan = {};
    const sendsBefore = seen.length;
    const writes: Array<{ path: string; body: unknown }> = [];
    const captureWrite = (request: Request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path.startsWith("/api/v1/projects")) writes.push({ path, body: request.postDataJSON() as unknown });
    };
    page.on("request", captureWrite);
    try {
      await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
      const card = page.getByTestId("auto-creation-start");
      const preset = card.getByRole("group", { name: "题材（可选）" }).getByRole("button", { name: "玄幻修仙", exact: true });
      await preset.click();
      expect(await preset.getAttribute("aria-pressed")).toBe("true");
      expect(await card.getByLabel("一句话想法（可不填）").inputValue()).toBe("");
      await card.getByLabel("集数", { exact: true }).selectOption("2");
      const confirmation = card.getByTestId("auto-plan");
      await confirmation.getByText("查看用量明细", { exact: true }).click();
      await confirmation.getByTestId("auto-calls").waitFor();
      await expect.poll(async () => await confirmation.getByTestId("auto-confirm-genre").textContent()).toContain("玄幻修仙");
      const callDetail = await confirmation.getByTestId("auto-calls").textContent();
      expect(callDetail).toContain("正常 7 次");
      expect(callDetail).toContain(`完整流程预计 ${autoCreationWorstCalls(2, 3)} 次`);
      expect(callDetail).toContain("本任务不限次数。");
      expect(callDetail).not.toContain("本次预算上限");
      expect(writes).toEqual([]);
      expect(seen.length).toBe(sendsBefore);

      const opened = page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
      await card.getByRole("button", { name: "开始创作", exact: true }).click();
      await opened;
      const projectId = /\/projects\/([0-9a-f-]{36})\/auto$/.exec(page.url())![1]!;
      await expect.poll(async () => await headline().textContent(), { timeout: 90_000, interval: 300 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
      expect(writes.map((entry) => entry.path)).toEqual(["/api/v1/projects", `/api/v1/projects/${projectId}/auto-runs`]);
      expect(writes[1]?.body).toMatchObject({ idea: "", constraints: { genre: "玄幻修仙" }, episodeCount: 2, episodeSeconds: 60 });

      const [run] = await q<{ id: string; input_json: AutoCreationFrozenInput; calls_used: number; story_save: string }>(
        "SELECT id, input_json, calls_used, story_save FROM auto_creation_run WHERE project_id = $1", [projectId]);
      expect(run).toMatchObject({ input_json: { idea: "", constraints: { genre: "玄幻修仙" }, episodeCount: 2, episodeSeconds: 60,
        promptVersion: AUTO_CREATION_PROMPT_VERSION }, calls_used: autoCreationNormalCalls(2), story_save: "saved" });
      const [outline] = await q<{ output_json: { storyProse: string[] } }>(
        "SELECT output_json FROM auto_creation_stage WHERE run_id = $1 AND stage_key = 'outline'", [run!.id]);
      const prose = outline!.output_json.storyProse;
      expect(prose.length).toBeGreaterThan(2);
      const reader = page.getByTestId("auto-story-prose");
      const trigger = reader.locator("summary");
      const article = reader.getByRole("article", { name: "故事正文" });
      await trigger.waitFor();
      expect(await article.isVisible()).toBe(false);
      await trigger.click();
      await article.getByRole("heading", { name: "《留灯还水》" }).waitFor();
      expect(await article.locator("p").allTextContents()).toEqual(prose);
      expect(await article.textContent()).toContain("井壁深处传来三声空响");
      expect(await article.textContent()).not.toContain("午夜工资单");

      const episodes = page.getByTestId("auto-episodes");
      expect(await episodes.textContent()).toContain("已写好 2 / 2 集");
      const episodeDetails = episodes.locator("details");
      expect(await episodeDetails.count()).toBe(2);
      await episodeDetails.first().locator("summary").click();
      await episodeDetails.first().getByText(/井壁深处传来三声空响/).first().waitFor();
      await episodeDetails.last().locator("summary").click();
      await episodeDetails.last().getByRole("heading", { name: "剧本正文", exact: true }).waitFor();
      expect(seen.slice(sendsBefore).map((item) => item.stage))
        .toEqual(["research", "directions", "bible", "outline", "episode:1", "episode:2", "review:1"]);

      await page.reload({ waitUntil: "domcontentloaded" });
      await trigger.click();
      await article.waitFor();
      expect(await article.locator("p").allTextContents()).toEqual(prose);
      expect(seen.length - sendsBefore).toBe(autoCreationNormalCalls(2));
      expect(writes).toHaveLength(2);
      (evidence.flows as Record<string, unknown>).A4 = {
        genre: "玄幻修仙", episodeCount: 2, paragraphs: prose.length, stubSends: seen.length - sendsBefore, writes: writes.length,
      };
    } finally {
      page.off("request", captureWrite);
    }
  }, 240_000);

  it("B: a one-line idea and hard constraints at 390px; a review issue is revised once; every record is persisted", async () => {
    plan = { review: { highIssueRounds: [1] } };
    const before = seen.length;
    await page.setViewportSize(PHONE);
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("auto-creation-start");
    await card.waitFor({ timeout: 30_000 });
    await card.getByText("查看用量明细", { exact: true }).click();
    await expect.poll(async () => await page.getByTestId("auto-provider-target").textContent(), { timeout: 30_000 }).toContain("DeepSeek");
    await page.locator("#auto-idea").fill("一个外卖骑手在午夜前讨回被扣的工资");
    await card.getByText("高级设置", { exact: true }).click();
    await page.locator("#auto-characters").fill("3");
    await page.locator("#auto-forbidden").fill("复仇");
    await page.locator("#auto-ending").fill("主角拿回工资");
    const navigated = page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
    await card.getByRole("button", { name: "开始创作", exact: true }).click();
    await navigated;
    const projectId = /\/projects\/([0-9a-f-]{36})\/auto$/.exec(page.url())![1]!;
    await expect.poll(async () => await headline().textContent(), { timeout: 90_000, interval: 300 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(seen.length - before).toBe(autoCreationNormalCalls(1) + 2);
    expect(seen.slice(before).every((item) => item.user.includes("一个外卖骑手在午夜前讨回被扣的工资") || item.stage.startsWith("review"))).toBe(true);
    expect(seen.slice(before).every((item) => item.user.includes("禁止题材或元素：复仇"))).toBe(true);
    const summary = page.getByTestId("auto-episodes").locator("summary");
    expect(await summary.textContent()).toContain("第 1 轮修改稿");
    expect(await summary.textContent()).not.toContain("初稿");
    await page.getByTestId("auto-reviews").getByText("R1", { exact: false }).first().waitFor();
    await viewports("03-auto-run-revised", page.getByTestId("auto-reviews"), page.getByTestId("auto-download-md"));
    const run = (await q<{ id: string; calls_used: number; revision_rounds_used: number; input_json: { idea: string; constraints: { maxCharacters: number } } }>(
      "SELECT id, calls_used, revision_rounds_used, input_json FROM auto_creation_run WHERE project_id = $1", [projectId]))[0]!;
    expect(run).toMatchObject({ calls_used: 8, revision_rounds_used: 1 });
    expect(run.input_json.idea).toBe("一个外卖骑手在午夜前讨回被扣的工资");
    expect(run.input_json.constraints.maxCharacters).toBe(3);
    const stages = await q<{ stage_key: string; state: string }>("SELECT stage_key, state FROM auto_creation_stage WHERE run_id = $1 ORDER BY ordinal", [run.id]);
    expect(stages.map((item) => item.stage_key)).toEqual(["sources", "research", "directions", "bible", "outline", "episode:1", "review:1", "revise:1:episode:1", "review:2"]);
    expect(stages.every((item) => item.state === "completed")).toBe(true);
    (evidence.flows as Record<string, unknown>).B = { stubSends: seen.length - before, stages: stages.map((item) => item.stage_key) };
    await page.setViewportSize(DESKTOP);
  }, 240_000);

  it("B1: unsupported planning rationale and oversized scene 4 asset list recover in one run, including reload and downloads", async () => {
    const assets = ["手写单", "长桌", "签字笔", "考勤屏", "手机"];
    plan = { viewingDurationBoundary: "choice", review: { highIssueRounds: [1] }, revisionScene4Assets: assets };
    const before = seen.length;
    await page.setViewportSize(PHONE);
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    const start = page.getByTestId("auto-creation-start").getByRole("button", { name: "开始创作", exact: true });
    await start.click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
    await expect.poll(() => headline().textContent(), { timeout: 90_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    const panel = page.getByTestId("auto-recovery");
    expect(await panel.locator("summary").textContent()).toContain("已自动处理 2 项");
    expect(await panel.locator("dl").isVisible()).toBe(false);
    await page.reload({ waitUntil: "domcontentloaded" });
    await panel.locator("summary").click();
    const notes = await panel.locator("dd").allTextContents();
    expect(notes).toEqual(["已移除缺少依据的观看时长判断，按创意策划继续。", "已整理第 4 场的素材需求，保留全部不同素材。"]);
    await viewports("03e-auto-recovery", panel.locator("dl"), panel.locator("summary"));

    const downloadText = async (format: "md" | "json") => {
      const [file] = await Promise.all([page.waitForEvent("download"), page.getByTestId(`auto-download-${format}`).click()]);
      return readFile(await file.path(), "utf8");
    };
    const markdown = await downloadText("md");
    for (const note of notes) expect(markdown).toContain(note);
    const text = await downloadText("json");
    expect(text + markdown).not.toContain("观众会在前10秒决定是否继续看");
    const data = JSON.parse(text) as { recoveries: unknown[]; episodes: { scenes: { assetNeeds: string[] }[] }[] };
    expect(data.recoveries).toEqual([
      { stageKey: "research", kind: "research_planning" },
      { stageKey: "revise:1:episode:1", kind: "asset_needs_compacted", sceneNos: [4] },
    ]);
    const packed = data.episodes[0]!.scenes[3]!.assetNeeds;
    expect(packed).toHaveLength(4);
    expect(packed.join("、")).toBe(assets.join("、"));
    expect(seen.slice(before).map((call) => call.stage)).toEqual([
      "research", "directions", "bible", "outline", "episode:1", "review:1", "revise:1:episode:1", "review:2",
    ]);
    (evidence.flows as Record<string, unknown>).B1 = { stubSends: seen.length - before, recoveries: data.recoveries };
    plan = {};
  }, 240_000);

  /** Starts from the card with no idea, no revision rounds and a budget of six; returns the new work. */
  async function startZeroRounds(): Promise<string> {
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("auto-creation-start");
    await card.waitFor({ timeout: 30_000 });
    await card.getByText("查看用量明细", { exact: true }).click();
    await expect.poll(async () => await page.getByTestId("auto-provider-target").textContent(), { timeout: 30_000 }).toContain("DeepSeek");
    await card.getByText("高级设置", { exact: true }).click();
    await page.locator("#auto-rounds").selectOption("0");
    await page.locator("#auto-budget").fill("6");
    expect(await page.getByTestId("auto-calls").textContent()).toContain("本次预算上限 6 次");
    const navigated = page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
    await card.getByRole("button", { name: "开始创作", exact: true }).click();
    await navigated;
    return /\/projects\/([0-9a-f-]{36})\/auto$/.exec(page.url())![1]!;
  }

  it("B2: the failed test-site shape (no rounds, budget 6) with story and plan quantities in its research keeps running after the page is left, and is read back unchanged", async () => {
    plan = { creativeQuantities: true };
    const before = seen.length;
    const projectId = await startZeroRounds();
    // Leave at once; the run belongs to the server, not to the page.
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    await waitFor("the run to finish without the page", async () =>
      (await q<{ state: string }>("SELECT state FROM auto_creation_run WHERE project_id = $1", [projectId]))[0]?.state === "completed");
    await page.goto(`${WEB}/projects/${projectId}/auto`, { waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(await page.getByTestId("auto-call-count").textContent()).toContain("已用 6 / 预算 6 次");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(seen.length - before).toBe(6);
    expect((await q<{ review_status: string }>("SELECT review_status FROM story_revision WHERE project_id = $1", [projectId]))).toEqual([{ review_status: "DRAFT" }]);
    expect(await page.getByTestId("auto-research-detail").count()).toBe(0);
    await page.goto(`${WEB}/projects/${projectId}/auto#auto-research-title`);
    // Limited research is shown as such: facts, hypotheses and their unexecuted plans apart; no market validation claimed.
    const limited = page.getByTestId("auto-research-limited");
    await limited.waitFor({ timeout: 30_000 });
    expect(await limited.textContent()).toContain("不是实时市场验证");
    const hypotheses = await page.getByTestId("auto-hypotheses").textContent();
    expect(hypotheses).toContain("两个互不信任的人");
    expect(hypotheses).toContain("验证计划：计划上线后观察七天");
    expect(await page.getByTestId("auto-audience").textContent()).toContain("受众待验证：拟定人群，不是平台真实用户画像");
    // research v4 limited: no findings at all, the server's record says market evidence is unavailable; the method quote stays.
    expect(await page.getByTestId("auto-market-evidence").textContent()).toContain("市场证据：不可用（服务端记录）");
    expect(await page.getByTestId("auto-server-market").textContent()).toContain("市场证据：不可用");
    expect(await page.getByTestId("auto-facts").count()).toBe(0);
    expect(await page.locator("#auto-research-title").textContent()).toBe("AI 创作策划");
    expect(await page.locator("body").textContent()).not.toMatch(/市场验证(已)?完成|已完成市场验证/u);
    expect(await page.getByTestId("auto-call-count").textContent()).toContain("已用 6 / 预算 6 次");
    expect(await page.getByTestId("auto-creation-run").locator("header").textContent()).toContain("deepseek-flash");
    await viewports("03b-auto-research-limited", page.getByTestId("auto-research-detail"), page.getByTestId("auto-download-md"));
    // Research v2: the quoted method and this work's own design are shown apart, a missing quote as self-designed.
    expect(await page.getByTestId("auto-structure-reference").allTextContents()).toEqual([
      "参考方法原文：S-KB-CRAFT「关键结果来自主角的选择和行动，不靠旁人突然解围。」", "参考方法原文：无（自主创作设计）"]);
    expect(await page.getByTestId("auto-structure-application").allTextContents()).toEqual([
      "本剧应用设计：模型替身样例：计划用两次反转推动主角主动选择。：这是本作品的创作设计。",
      "本剧应用设计：模型替身样例：三名骑手被迫合作，三天内找出真相。：自主创作设计，没有对应的方法资料。"]);
    await viewports("03c-auto-research-structure", page.getByTestId("auto-structure"), page.getByTestId("auto-download-md"));
    for (const size of [DESKTOP, PHONE]) {
      await page.setViewportSize(size);
      // Long quotes wrap inside the list: nothing in it is wider than the list itself.
      expect(await page.getByTestId("auto-structure").evaluate((node) => node.scrollWidth - node.clientWidth), `structure ${String(size.width)}`).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize(DESKTOP);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("auto-download-md").click()]);
    const packagePath = join(shotsDir ?? ROOT, "auto-package-creative.md");
    await download.saveAs(packagePath);
    const text = await readFile(packagePath, "utf8");
    expect(text).toContain("## 逐集剧本");
    expect(text).not.toMatch(/验证计划：计划上线后观察七天|参考方法原文|本剧应用设计|## AI 创作策划|市场证据不可用/u);
    // The JSON download is the stored research as it is, and reads back the same after a reload.
    const stored = (await q<{ output_json: unknown }>(
      "SELECT s.output_json FROM auto_creation_stage s JOIN auto_creation_run r ON r.id = s.run_id WHERE r.project_id = $1 AND s.stage_key = 'research'", [projectId]))[0]!.output_json;
    const jsonOf = async () => {
      const [file] = await Promise.all([page.waitForEvent("download"), page.getByTestId("auto-download-json").click()]);
      const path = join(shotsDir ?? ROOT, "auto-package-creative.json");
      await file.saveAs(path);
      return JSON.parse(await readFile(path, "utf8")) as { research: { analysis: unknown } };
    };
    const firstJson = await jsonOf();
    expect(firstJson.research.analysis).toEqual(stored);
    expect(firstJson.research.analysis).toMatchObject({ schema: "ads.auto-creation.research.v4", facts: [], observations: [],
      serverRecord: { executedWith: { answerContract: "limited" }, marketEvidence: { status: "unavailable" } } });
    const sentBeforeReload = seen.length;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect((await jsonOf()).research.analysis).toEqual(firstJson.research.analysis);
    const [again] = await Promise.all([page.waitForEvent("download"), page.getByTestId("auto-download-md").click()]);
    await again.saveAs(`${packagePath}.again`);
    expect(await readFile(`${packagePath}.again`, "utf8")).toBe(text);
    expect(seen.length).toBe(sentBeforeReload);
    // The story review entry stays reachable from the run.
    await page.getByRole("link", { name: "去作品中人工审核故事" }).waitFor();
    (evidence.flows as Record<string, unknown>).B2 = { stubSends: seen.length - before, creativeQuantities: true };
  }, 240_000);

  it("B-age: a story decade passes and an unsupported audience statistic still stops, without retries", async () => {
    const start = async (secondViewingNeed: string) => {
      plan = { secondViewingNeed };
      await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
      await page.locator("#auto-idea").fill("80后当爹");
      await page.getByRole("button", { name: "9:16 竖屏", exact: true }).click();
      await page.getByRole("button", { name: "开始创作", exact: true }).click();
      await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/auto$/, { timeout: 30_000 });
      return page.url().split("/").at(-2)!;
    };
    const before = seen.length;
    const story = "看到80后当爹的日常困境";
    const id = await start(story);
    await expect.poll(() => headline().textContent(), { timeout: 90_000 }).toContain("剧本包已完成");
    expect(seen.slice(before).map(({ stage }) => stage)).toEqual(["research", "directions", "bible", "outline", "episode:1", "review:1"]);
    expect(seen[before + 1]!.user).toContain(story);
    const [row] = await q<{ input_json: AutoCreationFrozenInput; calls_used: number }>(
      "SELECT input_json, calls_used FROM auto_creation_run WHERE project_id = $1", [id]);
    expect(row).toMatchObject({ input_json: { idea: "80后当爹 画面比例9:16。", checksVersion: AUTO_CREATION_CHECKS_VERSION,
      episodeCount: 1, episodeSeconds: 60, callBudget: null, revisionRounds: 3 }, calls_used: 6 });
    await viewports("age-story", page.getByTestId("auto-download-md"), headline());

    const rejectedId = await start("80后观众占比达到70%");
    await expect.poll(() => headline().textContent(), { timeout: 90_000 }).toBe("没有完成");
    const reason = page.getByText(/系统把第 2 条观看需求/u);
    await reason.waitFor();
    const technical = page.getByText(/^停在「/u);
    expect(await technical.isVisible()).toBe(false);
    // The separately collapsed call ledger still carries its original code.
    expect(await page.getByText(/数量或排名缺少可核实的依据/u).count()).toBe(1);
    expect(await page.getByTestId("auto-calls").textContent()).toContain("audience.viewingNeeds[1]");
    expect(await page.getByRole("link", { name: "返回创作页", exact: true }).count()).toBe(0);
    await page.getByText("查看检查详情", { exact: true }).click();
    await technical.waitFor();
    expect(await technical.textContent()).toContain("受众年龄或年龄段");
    const [failed] = await q<{ id: string; input_json: AutoCreationFrozenInput; error_code: string; output_json: unknown }>(
      "SELECT r.id, r.input_json, s.error_code, s.output_json FROM auto_creation_run r JOIN auto_creation_stage s ON s.run_id = r.id WHERE r.project_id = $1 AND s.stage_key = 'research'", [rejectedId]);
    expect(failed).toMatchObject({ error_code: "unsourced_number@audience.viewingNeeds[1]:digits+market_statistic+audience_age", output_json: null });

    // Recreate a stored checks.v21 rejection for the upgrade path. A page reload never resends it.
    const frozen = { ...failed!.input_json, checksVersion: AUTO_CREATION_CHECKS_V21 };
    await q("UPDATE auto_creation_run SET input_json = $2, input_hash = $3 WHERE id = $1",
      [failed!.id, JSON.stringify(frozen), hashAutoCreationInput(rejectedId, frozen)]);
    await page.reload({ waitUntil: "domcontentloaded" });
    const restart = page.getByRole("link", { name: "返回创作页", exact: true });
    await restart.waitFor();
    await viewports("age-refused", reason, restart);
    await restart.click();
    await page.locator("#auto-idea").waitFor();
    expect(seen.slice(before + 6).map(({ stage }) => stage)).toEqual(["research"]);
    plan = {};
    (evidence.flows as Record<string, unknown>).storyGeneration = { completedCalls: 6, rejectedCalls: 1, automaticResends: 0 };
  }, 240_000);

  it("B3: a share hidden in a verification plan stops research after one call; the page names the stage, field, meaning and rule, not the key", async () => {
    plan = { hiddenStatistic: true };
    const before = seen.length;
    const projectId = await startZeroRounds();
    await expect.poll(async () => await headline().textContent(), { timeout: 90_000, interval: 300 }).toBe("没有完成");
    const refused = page.getByTestId("auto-output-refused");
    await refused.waitFor({ timeout: 30_000 });
    expect(await refused.textContent()).toContain("不是密钥或账户问题");
    const stop = await page.getByText(/^停在「/u).textContent();
    expect(stop).toContain("hypotheses[0].howToVerify");
    expect(stop).toContain("数量或排名缺少可核实的依据");
    expect(stop).toContain("百分比或成数");
    expect(stop).toContain("市场或受众统计");
    expect(stop).toContain("比例或成数");
    expect(stop).not.toContain("序数词");
    expect(await page.getByTestId("auto-rejection-diagnostic").count()).toBe(0);
    expect(await refused.textContent()).toContain("不需要更换密钥");
    await viewports("04-auto-research-refused", refused, page.getByTestId("auto-headline"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("没有完成");
    expect(seen.length - before).toBe(1);
    const stage = (await q<{ error_code: string; output_json: unknown }>(
      "SELECT s.error_code, s.output_json FROM auto_creation_stage s JOIN auto_creation_run r ON r.id = s.run_id WHERE r.project_id = $1 AND s.stage_key = 'research'", [projectId]))[0]!;
    expect(stage).toEqual({ error_code: "unsourced_number@hypotheses[0].howToVerify:percent+market_statistic+proportion", output_json: null });
    plan = {};
    (evidence.flows as Record<string, unknown>).B3 = { stubSends: seen.length - before, stageError: stage.error_code };
  }, 240_000);

  it("B3b: explicit rankings identify the ordinal; a legacy refusal without a token reports only the missing evidence", async () => {
    plan = { verificationSample: "ranking" };
    const before = seen.length;
    const projectId = await startZeroRounds();
    const stop = page.getByText(/^停在「/u);
    await expect.poll(() => stop.textContent(), { timeout: 90_000 }).toContain("序数词（如“第三”）被判为排名");
    expect(await stop.textContent()).toContain("hypotheses[0].howToVerify");
    expect(await page.getByTestId("auto-rejection-diagnostic").textContent()).toContain("计划在第一轮试读后比较排名第一的作品");
    const [stage] = await q<{ run_id: string; error_code: string; output_json: unknown }>(
      "SELECT s.run_id, s.error_code, s.output_json FROM auto_creation_stage s JOIN auto_creation_run r ON r.id = s.run_id WHERE r.project_id = $1 AND s.stage_key = 'research'", [projectId]);
    expect(stage).toMatchObject({ error_code: "unsourced_number@hypotheses[0].howToVerify:rank+market_statistic+ranking", output_json: null });
    expect(seen.slice(before).map((call) => call.stage)).toEqual(["research"]);

    // Older stage records contain just the error code, without a field, token type or excerpt.
    await q("UPDATE auto_creation_stage SET error_code = 'unsourced_number', depends_on_json = NULL WHERE run_id = $1 AND stage_key = 'research'", [stage!.run_id]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(() => stop.textContent(), { timeout: 30_000 }).toContain("数量或排名缺少可核实的依据");
    expect(await stop.textContent()).not.toMatch(/位置：|序数词|百分比或成数/u);
    expect(await page.getByTestId("auto-rejection-diagnostic").count()).toBe(0);
    expect(await page.getByTestId("auto-output-refused").textContent()).toContain("不需要更换密钥");
    expect(seen.length - before).toBe(1);
    plan = {};
  }, 240_000);

  it("B4: checks v5, numbers the checks cannot place: the run continues in the background, the notices and the server's record are shown apart and exported", async () => {
    plan = { unplacedQuantities: true };
    const before = seen.length;
    const projectId = await startZeroRounds();
    // Leave at once; the run belongs to the server, not to the page.
    await page.goto(`${WEB}/create`, { waitUntil: "domcontentloaded" });
    await waitFor("the run to finish without the page", async () =>
      (await q<{ state: string }>("SELECT state FROM auto_creation_run WHERE project_id = $1", [projectId]))[0]?.state === "completed");
    await page.goto(`${WEB}/projects/${projectId}/auto`, { waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(seen.length - before).toBe(6);
    expect(await page.getByTestId("auto-call-count").textContent()).toContain("已用 6 / 预算 6 次");
    expect((await q<{ review_status: string }>("SELECT review_status FROM story_revision WHERE project_id = $1", [projectId]))).toEqual([{ review_status: "DRAFT" }]);
    expect(await page.getByTestId("auto-research-detail").count()).toBe(0);
    await page.goto(`${WEB}/projects/${projectId}/auto#auto-research-title`);
    const notices = page.getByTestId("auto-unverified");
    await notices.waitFor({ timeout: 30_000 });
    const listed = await notices.locator("li").allTextContents();
    expect(listed).toEqual([
      "第3条内容结构的本剧应用设计中的「三块」：程序未能判定数字含义，未核实；只属于创作假设或设计，不是有来源的事实或市场结论。",
      "第2条机会中的「五十元」：程序未能判定数字含义，未核实；只属于创作假设或设计，不是有来源的事实或市场结论。",
    ]);
    // The model's words stand as written, marked where a notice is.
    expect(await page.getByTestId("auto-opportunities").textContent()).toContain("主角只剩五十元，必须在午夜前讨回工资。（含未核实数字）");
    const record = await page.getByTestId("auto-server-record").textContent();
    expect(record).toContain("用户设定｜集数：共 1 集");
    expect(record).toContain("资料模式：AI 创作策划（市场证据不可用，不是实时市场验证）");
    expect(record).toContain("市场证据：不可用");
    expect(await page.getByTestId("auto-research-detail").textContent()).toContain("用户设定与资料记录（来自用户设定和服务端记录，不是 AI 调研结论）");
    expect(await page.getByTestId("auto-direction-unverified").textContent()).toContain("方向 D1 的差异点中的「三块」");
    expect(await page.locator("body").textContent()).not.toMatch(/市场验证(已)?完成|已完成市场验证|已核实/u);
    await viewports("03d-auto-research-unverified", notices, page.getByTestId("auto-download-md"));
    for (const size of [DESKTOP, PHONE]) {
      await page.setViewportSize(size);
      for (const id of ["auto-unverified", "auto-server-record", "auto-direction-unverified"]) {
        expect(await page.getByTestId(id).evaluate((node) => node.scrollWidth - node.clientWidth), `${id} ${String(size.width)}`).toBeLessThanOrEqual(0);
      }
    }
    await page.setViewportSize(DESKTOP);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("auto-download-md").click()]);
    const packagePath = join(shotsDir ?? ROOT, "auto-package-unverified.md");
    await download.saveAs(packagePath);
    const text = await readFile(packagePath, "utf8");
    expect(text).not.toMatch(/第2条机会中的「五十元」|用户设定与资料记录|\*\*未核实提示\*\*/u);
    expect(text).toContain("## 逐集剧本");
    // Read back after a reload: the same notices, nothing sent.
    const sent = seen.length;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("剧本包已完成（机器检查通过，仍需人工审核）");
    expect(await page.getByTestId("auto-unverified").locator("li").allTextContents()).toEqual(listed);
    expect(seen.length).toBe(sent);
    const stored = (await q<{ output_json: { unverified: unknown[] } }>(
      "SELECT s.output_json FROM auto_creation_stage s JOIN auto_creation_run r ON r.id = s.run_id WHERE r.project_id = $1 AND s.stage_key = 'research'", [projectId]))[0]!;
    expect(stored.output_json.unverified).toHaveLength(2);
    plan = {};
    (evidence.flows as Record<string, unknown>).B4 = { stubSends: seen.length - before, notices: listed.length };
  }, 240_000);

  it("B5: a limited answer carrying a sourced field stops research after one call; the page names the field and the limited contract", async () => {
    plan = { limitedInjection: ["facts"] };
    const before = seen.length;
    const projectId = await startZeroRounds();
    await expect.poll(async () => await headline().textContent(), { timeout: 90_000, interval: 300 }).toBe("没有完成");
    const refused = page.getByTestId("auto-output-refused");
    await refused.waitFor({ timeout: 30_000 });
    const stop = await page.getByText(/^停在「/u).textContent();
    expect(stop).toContain("位置：facts");
    expect(stop).toContain("本次是 AI 创作策划（市场证据不可用）");
    expect(await refused.textContent()).toContain("不需要更换密钥");
    await viewports("04b-auto-research-limited-contract", refused, page.getByTestId("auto-headline"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(async () => await headline().textContent(), { timeout: 30_000 }).toBe("没有完成");
    expect(seen.length - before).toBe(1);
    const stage = (await q<{ error_code: string; output_json: unknown }>(
      "SELECT s.error_code, s.output_json FROM auto_creation_stage s JOIN auto_creation_run r ON r.id = s.run_id WHERE r.project_id = $1 AND s.stage_key = 'research'", [projectId]))[0]!;
    expect(stage).toEqual({ error_code: "invalid_output@facts:unrecognized_keys+limited_contract+forbidden_field", output_json: null });
    plan = {};
    (evidence.flows as Record<string, unknown>).B5 = { stubSends: seen.length - before, stageError: stage.error_code };
  }, 240_000);

  it("D: real API fills a missing video prompt once at 1440 and 390, and a later fill does not overwrite it", async () => {
    expect(firstProject).toMatch(/^[0-9a-f-]{36}$/u);
    const script = (await q<{ id: string; episode_id: string }>(
      "SELECT id, episode_id FROM script_revision WHERE project_id = $1 ORDER BY revision_no LIMIT 1",
      [firstProject],
    ))[0];
    expect(script?.id).toBeTruthy();
    const hash = "cd".repeat(32);
    const scene = (await q<{ id: string }>(
      "INSERT INTO scene (workspace_id, project_id, episode_id) VALUES ($1, $2, $3) RETURNING id",
      [WORKSPACE, firstProject, script!.episode_id],
    ))[0];
    const sceneRevision = (await q<{ id: string }>(
      `INSERT INTO scene_revision
        (workspace_id, project_id, episode_id, scene_id, revision_no, source_script_revision_id,
         ordinal, heading, summary, content_hash, created_by)
       VALUES ($1,$2,$3,$4,1,$5,1,'INT. ROOM','a room',$6,'author') RETURNING id`,
      [WORKSPACE, firstProject, script!.episode_id, scene!.id, script!.id, hash],
    ))[0];
    await q("UPDATE scene SET current_revision_id = $2 WHERE id = $1", [scene!.id, sceneRevision!.id]);
    async function addShot(ordinal: number, action: string): Promise<{ shotId: string; revisionId: string }> {
      const shot = (await q<{ id: string }>(
        "INSERT INTO shot (workspace_id, project_id, episode_id, scene_id) VALUES ($1,$2,$3,$4) RETURNING id",
        [WORKSPACE, firstProject, script!.episode_id, scene!.id],
      ))[0];
      const revision = (await q<{ id: string }>(
        `INSERT INTO shot_revision
          (workspace_id, project_id, scene_id, shot_id, revision_no, source_scene_revision_id,
           ordinal, shot_type, camera, action, dialogue, prompt_text, content_hash, created_by)
         VALUES ($1,$2,$3,$4,1,$5,$6,'close','缓推',$7,'她：信封里是一把旧钥匙','室内，夜，红信封',$8,'author') RETURNING id`,
        [WORKSPACE, firstProject, scene!.id, shot!.id, sceneRevision!.id, ordinal, action, hash],
      ))[0];
      await q("UPDATE shot SET current_revision_id = $2 WHERE id = $1", [shot!.id, revision!.id]);
      return { shotId: shot!.id, revisionId: revision!.id };
    }
    const second = await addShot(2, "她打开红色信封");
    await addShot(3, "他放下茶杯");
    const posts: string[] = [];
    await page.route("**/shots/*/video-prompt", async (route) => {
      if (route.request().method() === "POST") posts.push(route.request().headers()["idempotency-key"] ?? "");
      if (posts.length === 1) await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue();
    });
    try {
      await page.setViewportSize(WIDE);
      await page.goto(`${WEB}/projects/${firstProject}/board`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /她打开红色信封/u }).click();
      const fill = page.getByRole("button", { name: "补齐视频提示词", exact: true });
      await fill.waitFor({ state: "visible", timeout: 15_000 }).catch(async () => {
        throw new Error(`fill button missing\n${(await page.locator("body").innerText()).slice(0, 2500)}`);
      });
      await fill.click();
      await expect.poll(async () => page.getByRole("button", { name: "正在补齐…", exact: true }).isDisabled(), { timeout: 5_000 }).toBe(true);
      await page.getByText("视频提示词已补齐", { exact: true }).waitFor({ timeout: 20_000 });
      if (shotsDir) await page.screenshot({ path: join(shotsDir, "board-fill-1440.png"), fullPage: true });
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatch(/^[0-9a-f-]{36}$/u);
      expect(await page.getByText("待生成").count()).toBe(0);
      expect(await page.getByText("分镜暂时没有载入").count()).toBe(0);
      await page.getByText("不会用示例图代替").waitFor();
      expect(await page.getByRole("button", { name: "待分配", exact: true }).isDisabled()).toBe(true);
      await page.getByRole("button", { name: /他放下茶杯/u }).click();
      expect(await page.getByText("视频提示词已补齐").count()).toBe(0);
      await page.getByText("待生成").waitFor();
      await page.setViewportSize(PHONE);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await page.getByRole("button", { name: /她打开红色信封/u }).click();
      await page.getByRole("button", { name: "视频提示词", exact: true }).click();
      await page.getByText("视频提示词已补齐", { exact: true }).waitFor();
      if (shotsDir) await page.screenshot({ path: join(shotsDir, "board-fill-390.png"), fullPage: true });
      await context!.grantPermissions(["clipboard-read", "clipboard-write"], { origin: WEB });
      await page.getByRole("button", { name: "复制视频提示词", exact: true }).click();
      await page.getByText("视频提示词已复制", { exact: true }).waitFor();
      const copiedVideo = await page.evaluate(() => navigator.clipboard.readText());
      expect(copiedVideo).toContain("她打开红色信封");
      expect(copiedVideo).not.toContain("室内，夜，红信封");
      await page.getByRole("button", { name: "场景提示词", exact: true }).click();
      await page.getByRole("button", { name: "复制场景提示词", exact: true }).click();
      await page.getByText("场景提示词已复制", { exact: true }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("室内，夜，红信封");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: "导出剧本", exact: true }).click(),
      ]);
      const exported = await readFile(await download.path());
      const exportText = exported.toString("utf8");
      expect(exportText).toContain("场景提示词：室内，夜，红信封");
      expect(exportText).toContain("视频提示词：");
      expect(exportText).toContain("视频提示词：待生成");
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: /她打开红色信封/u }).click();
      await page.getByRole("button", { name: "视频提示词", exact: true }).click();
      expect(await page.getByText("视频提示词已补齐").count()).toBe(0);
      expect(await page.getByRole("button", { name: "补齐视频提示词" }).count()).toBe(0);
      await q("UPDATE shot_video_prompt SET prompt = $2 WHERE shot_revision_id = $1", [second.revisionId, "自定义视频提示词"]);
      const kept = await page.evaluate(async (input: { projectId: string; shotId: string; revisionId: string }) => {
        const token = document.cookie.split(";").map((part) => part.trim()).map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)] as const)
          .find(([name, value]) => (name === "ads_csrf" || name === "__Host-ads_csrf") && /^[A-Za-z0-9_-]{43}$/u.test(value))?.[1] ?? "";
        const response = await fetch(`/api/v1/projects/${input.projectId}/shots/${input.shotId}/video-prompt`, {
          method: "POST", credentials: "include",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID(), "x-csrf-token": token },
          body: JSON.stringify({ shotRevisionId: input.revisionId }),
        });
        return { status: response.status, body: await response.json() as { prompt?: string; created?: boolean } };
      }, { projectId: firstProject, shotId: second.shotId, revisionId: second.revisionId });
      expect(kept).toMatchObject({ status: 200, body: { prompt: "自定义视频提示词", created: false } });
      const conflict = await page.evaluate(async (input: { projectId: string; shotId: string }) => {
        const token = document.cookie.split(";").map((part) => part.trim()).map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)] as const)
          .find(([name, value]) => (name === "ads_csrf" || name === "__Host-ads_csrf") && /^[A-Za-z0-9_-]{43}$/u.test(value))?.[1] ?? "";
        const response = await fetch(`/api/v1/projects/${input.projectId}/shots/${input.shotId}/video-prompt`, {
          method: "POST", credentials: "include",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID(), "x-csrf-token": token },
          body: JSON.stringify({ shotRevisionId: "99999999-9999-4999-8999-999999999999" }),
        });
        return response.status;
      }, { projectId: firstProject, shotId: second.shotId });
      expect(conflict).toBe(409);
      const still = (await q<{ prompt: string }>("SELECT prompt FROM shot_video_prompt WHERE shot_revision_id = $1", [second.revisionId]))[0];
      expect(still?.prompt).toBe("自定义视频提示词");
      expect(posts.filter((key) => key.length > 0).length).toBeGreaterThanOrEqual(1);
      (evidence.flows as Record<string, unknown>).D = { fillPosts: posts.length, viewport: [1440, 390], paidCalls: 0 };
    } finally {
      await page.unroute("**/shots/*/video-prompt");
      await page.setViewportSize(DESKTOP);
    }
  }, 120_000);

  it("C: no page errors and no real model was called", () => {
    expect(pageErrors).toEqual([]);
    expect(new Set(seen.map((item) => item.url))).toEqual(new Set(["https://api.deepseek.com/chat/completions"]));
    evidence.paidCalls = 0;
  });
});
