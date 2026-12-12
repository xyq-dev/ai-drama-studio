// Runs inside the script-workbench browser harness against its empty, loopback PostgreSQL database.
import assert from "node:assert/strict";
import { resolve } from "node:path";

const story = [
  "雨夜，阿岚在空旷站台等末班车。司机老周要她说出暗号才肯开门。",
  "她说出哥哥留下的那句话，车门打开，车厢里坐着三年前的乘客。",
  "每一站都藏着哥哥失踪前的线索。老周似乎认得她，却始终不肯开口。",
  "终点站之前，阿岚必须在找回哥哥和让全车乘客下车之间做出选择。",
].join("\n");
const lines = [
  "场 01  车门对峙 · 外/内 · 夜",
  "动作：两人在半开车门两侧对视，雨帘隔在中间。",
  "阿岚：师傅，末班车……还会开吗？",
  "老周：暗号对了，就开。",
  "阿岚：（深吸一口气）雨声里藏着站名。",
  "老周：那你上车。说错了，你只能等天亮。",
  "场 02  车厢 · 内 · 夜",
  "动作：车厢灯一盏盏亮起，座位上坐着三年前的乘客。",
  "乘客甲：小姑娘，你也是来找人的？",
  "阿岚：我找我哥。他三年前坐过这班车。",
  "老周（画外）：下一站，旧城桥。",
];
const original = lines.join("\n");
const mine = original.replace(lines[4], "阿岚：（压低声音）雨声里，藏着站名。");
const theirs = original.replace(lines[3], "老周：暗号对了，车门就开。");

export async function runProjectEditor({ page, pool, web, request, output, username, password, evidence }) {
  async function seed() {
    const project = await request("/projects", {
      title: "末班车暗号", premise: "雨夜末班车上，阿岚必须说对一句暗号，才能找回失踪三年的哥哥。", episodeCount: 3, targetEpisodeSeconds: 60,
    });
    const owner = await pool.query("SELECT owner_account_id FROM project WHERE id=$1", [project.id]);
    assert.equal(owner.rows[0]?.owner_account_id, session.accountId);
    const base = `/projects/${project.id}`;
    async function seededReview(path, revision, to, reviewNote) {
      const inReview = await request(`${path}/${revision.revisionId}/review`, { to: "IN_REVIEW", expectedReviewVersion: 1 }, revision.rowVersion);
      return request(`${path}/${revision.revisionId}/review`, { to, expectedReviewVersion: inReview.reviewVersion, reviewNote }, inReview.rowVersion);
    }
    const stories = `${base}/stories`;
    const first = await request(stories, { content: { text: "雨夜，阿岚走向站台。" } }, project.version);
    const rejected = await seededReview(stories, first, "REJECTED", "请补充阿岚的目标。");
    const second = await request(stories, { content: { text: story } }, rejected.rowVersion);
    await seededReview(stories, second, "APPROVED");
    // The API creates placeholder episode names at story approval. Name only the isolated test fixtures.
    await pool.query("UPDATE episode SET title = CASE episode_no WHEN 1 THEN '末班车站' ELSE '上车之后' END WHERE project_id=$1 AND episode_no IN (1,2)", [project.id]);
    const episodes = (await request(`${base}/episodes`)).items;
    const scripts = ep => `${base}/episodes/${ep.id}/scripts`;
    const scriptBody = text => ({ sourceStoryRevisionId: second.revisionId, content: { text } });
    const e1 = episodes.find(ep => ep.episodeNo === 1), e2 = episodes.find(ep => ep.episodeNo === 2);
    const firstScript = await request(scripts(e1), scriptBody("阿岚站在末班车站。"), e1.rowVersion);
    await seededReview(scripts(e1), firstScript, "APPROVED");
    let version = e2.rowVersion;
    for (const text of ["第一稿", "第二稿", original]) version = (await request(scripts(e2), scriptBody(text), version)).rowVersion;
    return { base, scripts: scripts(e2), scriptBody, version };
  }

  await page.goto(`${web}/studio`);
  await page.waitForURL(/\/login/);
  await page.getByLabel("账号", { exact: true }).fill(username);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL(`${web}/studio`);
  const session = await request("/auth/session");
  assert.equal(session.authenticated, true);
  assert.equal(session.role, "creator");
  assert.ok(session.accountId);

  const body = page.getByRole("textbox", { name: "正文", exact: true });
  const button = name => page.getByRole("button", { name, exact: true });
  async function clickAndRead(name, path, wantStatus) {
    const response = page.waitForResponse(response =>
      response.url() === web + "/api/v1" + path && response.request().method() === "POST");
    await button(name).first().click();
    const result = await response;
    assert.equal(result.status(), wantStatus, `${name}: ${await result.text()}`);
    return result.json();
  }
  async function capture(name, progress = false) {
    await page.evaluate(() => document.fonts.ready);
    if (!progress) await page.evaluate(() => window.scrollTo(0, 0));
    const layout = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    assert.ok(layout.scroll <= layout.width, `${name}: document overflows by ${layout.scroll - layout.width}px`);
    const file = `${name}-${page.viewportSize().width}.png`;
    await page.screenshot({ path: resolve(output, file), animations: "disabled" });
    evidence.screenshots.push(file);
  }

  for (const width of [1440, 390]) {
    const mobile = width === 390;
    await page.setViewportSize({ width, height: mobile ? 844 : 1000 });
    const data = await seed();
    await page.goto(web + data.base);
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), story);
    await capture("story");
    if (mobile) {
      const open = button("打开作品目录");
      await open.click();
      const directory = page.getByRole("dialog", { name: "作品目录" });
      await directory.waitFor();
      await capture("directory");
      await page.keyboard.press("Escape");
      await directory.waitFor({ state: "hidden" });
      assert.equal(await open.evaluate(el => el === document.activeElement), true);
      await open.click();
    }
    await button("第 2 集").click();
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), original);
    await body.fill(mine);
    const saveLabel = "保存为第 4 版", reviewLabel = "提交第 4 版审核";
    await button(saveLabel).first().waitFor();
    if (!mobile) assert.ok(await button(reviewLabel).first().isDisabled());
    await capture("episode-edit");
    if (mobile) {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const internalScroll = await body.evaluate(el => el.scrollHeight - el.clientHeight);
      assert.ok(internalScroll <= 2, "the mobile textarea expands to show the whole script");
      const field = await body.boundingBox(), action = await button(saveLabel).first().boundingBox();
      assert.ok(field && action && field.y + field.height <= action.y, "last line clears the sticky save action at end of page");
      const bar = await button(saveLabel).first().evaluate(el => el.closest(".wb-writing-actions").getBoundingClientRect().top);
      const lastBlock = await page.locator(".wb-mobile-premise").boundingBox();
      assert.ok(lastBlock && lastBlock.y >= 0, "last fold is visible after scrolling to the bottom");
      const gap = bar - lastBlock.y - lastBlock.height;
      assert.ok(gap >= 0, `last fold extends ${-gap}px below the fixed action bar`);
      evidence.mobileBottomClearancePx = Math.round(gap);
      await capture("episode-end", true);
    }
    const saved = await clickAndRead(saveLabel, data.scripts, 201);
    assert.equal(saved.revisionNo, 4);
    let current = (await request(data.scripts)).items.find(rev => rev.id === saved.revisionId);
    assert.equal(current.reviewStatus, "DRAFT");
    assert.equal(current.content.text, mine);
    await page.waitForFunction(label => [...document.querySelectorAll("button")].some(button => button.offsetWidth && button.textContent.trim() === label && !button.disabled), reviewLabel);
    assert.equal(await body.inputValue(), mine);
    await capture("episode-saved");
    await clickAndRead(reviewLabel, `${data.scripts}/${saved.revisionId}/review`, 200);
    await page.getByText(/^当前\s*第 4 版\s*[·\s]*审核中$/u).first().waitFor();
    assert.ok(await button("保存为第 5 版").first().isDisabled());
    current = (await request(data.scripts)).items.find(rev => rev.id === saved.revisionId);
    assert.equal(current.reviewStatus, "IN_REVIEW");
    assert.equal(current.content.text, mine);
    assert.equal(await body.inputValue(), mine);
    await capture("episode-review");
    evidence.checks.push(`${width}px: story, directory, v3 → save v4 → submit the same v4; persisted text and review state match.`);

    // Another writer advances the revision while the browser keeps its original editor baseline.
    const race = await seed();
    await page.goto(web + race.base + "?focus=script&episode=2");
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), original);
    await body.fill(mine);
    const server = await request(race.scripts, race.scriptBody(theirs), race.version);
    assert.equal(server.revisionNo, 4);
    await clickAndRead(saveLabel, race.scripts, 409);
    const resolveLabel = "用我的内容保存为第 5 版";
    await button(resolveLabel).first().waitFor();
    assert.equal(await body.inputValue(), mine);
    for (const [lineNo, serverText, localText] of [[4, theirs.split("\n")[3], lines[3]], [5, lines[4], mine.split("\n")[4]]]) {
      const pair = page.getByRole("region", { name: `第 ${lineNo} 行差异` });
      assert.ok(await pair.getByText(serverText, { exact: true }).isVisible());
      assert.ok(await pair.getByText(localText, { exact: true }).isVisible());
    }
    if (mobile) {
      await page.getByRole("region", { name: "第 4 行差异" }).evaluate(el => el.scrollIntoView({ block: "center" }));
    } else {
      await page.setViewportSize({ width, height: 1193 });
    }
    await capture("episode-conflict", mobile);
    await page.reload();
    await button(resolveLabel).first().waitFor();
    assert.equal(await body.inputValue(), mine, "reload restores the local draft and the explicit conflict action");
    const resolved = await clickAndRead(resolveLabel, race.scripts, 201);
    assert.equal(resolved.revisionNo, 5);
    const history = (await request(race.scripts)).items;
    assert.equal(history.find(rev => rev.id === server.revisionId).content.text, theirs);
    assert.equal(history.find(rev => rev.id === resolved.revisionId).content.text, mine);
    assert.equal(history.find(rev => rev.id === resolved.revisionId).reviewStatus, "DRAFT");
    evidence.checks.push(`${width}px: real 409, reload, save v5 using refreshed baseline; historical v4 preserved.`);

    await button("高级 JSON").first().click();
    const jsonField = page.getByRole("textbox", { name: "高级 JSON", exact: true });
    await jsonField.fill(JSON.stringify({ beat: "车门", text: mine }, null, 2));
    await button("返回正文").first().click();
    assert.equal(await body.inputValue(), mine);
    const jsonSave = "保存为第 6 版";
    await button(jsonSave).first().waitFor();
    const jsonSaved = await clickAndRead(jsonSave, race.scripts, 201);
    assert.equal(jsonSaved.revisionNo, 6);
    const jsonCurrent = (await request(race.scripts)).items.find(rev => rev.id === jsonSaved.revisionId);
    assert.equal(jsonCurrent.content.beat, "车门");
    assert.equal(jsonCurrent.content.text, mine);
    await capture("episode-json-field");
    evidence.checks.push(`${width}px: extra JSON field remains after returning to the text editor and persists on save.`);

    await page.goto(web + race.base);
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), story);
    const revisedStory = story + "\n车在桥边停住。";
    await body.fill(revisedStory);
    await page.getByLabel("其他工作方式", { exact: true }).click();
    await page.getByRole("link", { name: "新手模式", exact: true }).click();
    await page.waitForURL(/\/create/);
    await page.getByRole("navigation", { name: "创作步骤" }).waitFor();
    await page.getByRole("button", { name: /第 1 步 定故事/ }).click();
    await page.getByRole("heading", { name: "第 1 步 · 定故事" }).waitFor();
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), revisedStory);
    assert.equal(await page.getByRole("textbox", { name: "正文", exact: true }).inputValue(), revisedStory);
    await page.getByRole("link", { name: "高级编辑" }).click();
    await page.waitForURL(/focus=story/);
    await page.waitForFunction(value => [...document.querySelectorAll("textarea")].some(el => el.value === value), revisedStory);
    assert.equal(await body.inputValue(), revisedStory);
    evidence.checks.push(`${width}px: beginner/advanced roundtrip keeps the unsaved story draft.`);
    const storyPath = `${race.base}/stories`;
    const storySaved = await clickAndRead("保存新版本", storyPath, 201);
    assert.equal(storySaved.revisionNo, 3);
    const storyHistory = (await request(storyPath)).items;
    assert.equal(storyHistory.find(item => item.id === storySaved.revisionId).content.text, revisedStory);
    assert.equal(storyHistory.find(item => item.id === storySaved.revisionId).reviewStatus, "DRAFT");
    assert.equal(storyHistory.find(item => item.revisionNo === 2).content.text, story);
    evidence.checks.push(`${width}px: a story edit creates v3 DRAFT and preserves v2 content.`);

    const storyDraft = storyHistory.find(item => item.id === storySaved.revisionId);
    const storyInReview = await request(`${storyPath}/${storySaved.revisionId}/review`, { to: "IN_REVIEW", expectedReviewVersion: storyDraft.reviewVersion }, storySaved.rowVersion);
    await request(`${storyPath}/${storySaved.revisionId}/review`, { to: "APPROVED", expectedReviewVersion: storyInReview.reviewVersion }, storyInReview.rowVersion);
    await page.goto(web + race.base + "?focus=script&episode=2");
    const staleSave = page.getByRole("button", { name: /^保存为第 \d+ 版$/ }).first();
    await staleSave.waitFor();
    assert.equal(await staleSave.isDisabled(), false);
    const jsonRelink = page.getByRole("textbox", { name: "高级 JSON", exact: true });
    if (await jsonRelink.isVisible()) {
      const raw = JSON.parse(await jsonRelink.inputValue());
      assert.equal(raw.beat, "车门");
      assert.equal(raw.text, mine);
    } else {
      assert.equal(await body.inputValue(), mine);
    }
    const staleLabel = (await staleSave.textContent()).trim();
    const staleSaved = await clickAndRead(staleLabel, race.scripts, 201);
    const afterStale = await request(race.scripts);
    const relinked = afterStale.items.find(rev => rev.id === staleSaved.revisionId);
    assert.equal(relinked.content.text, mine);
    assert.equal(relinked.content.beat, "车门");
    assert.equal(relinked.sourceStoryRevisionId, storySaved.revisionId);
    assert.equal(relinked.reviewStatus, "DRAFT");
    assert.equal(relinked.freshnessStatus, "CURRENT");
    assert.ok(afterStale.items.some(rev => rev.id === jsonSaved.revisionId));
    await capture("episode-stale-relink");
    evidence.checks.push(`${width}px: unchanged stale script saves a new version against the approved story and keeps history.`);
  }
}
