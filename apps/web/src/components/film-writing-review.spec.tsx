// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AUTO_CREATION_CHECKS_VERSION, type AutoCreationRunView, type AutoReviewOutput } from "@ai-drama/contracts";
import { fixtureAutoEpisode, fixtureAutoReview } from "@ai-drama/providers/title-writing-fixtures";
import { AutoCreationClient, readPendingUserRevise, savePendingUserRevise } from "../lib/auto-creation-client";
import * as creation from "../lib/auto-creation-client";
import { FilmWritingHistory } from "./film-creation";
import { writingRun, writingStage } from "./film-writing.test-fixtures";

function reviewed() {
  const run = writingRun();
  const first = fixtureAutoReview(1, { highIssueRounds: [1] });
  const review: AutoReviewOutput = {
    ...first, checksVersion: AUTO_CREATION_CHECKS_VERSION, reviewed: {}, passed: false, deterministic: [],
    issues: [
      { id: "R1", dimension: "motivation", severity: "high", target: "bible", evidence: "交上房租",
        problem: "为什么不核对签名？", suggestion: "在第 2 场交代原因。", evidenceVerified: true },
      { id: "R2", dimension: "dialogue", severity: "medium", target: "episode:1", evidence: "第 1 集第 2 场：这是我每一单的记录。",
        problem: "对白重复", suggestion: "换成更简短的反问。", evidenceVerified: true },
      { id: "R3", dimension: "characters", severity: "low", target: "episode:1", evidence: "无此原文",
        problem: "无依据的意见", suggestion: "不应当推荐", evidenceVerified: false },
    ],
  };
  run.stages.push(writingStage("review:1", { ...review, issues: [{ ...first.issues[0]!, evidenceVerified: true }] }));
  run.stages.push(writingStage("review:2", review));
  run.selectableFindings = review.issues.filter(i => i.evidenceVerified).map(i => ({ ...i, detail: i.problem }));
  run.quality = "needs_work";
  run.providerKey = "ff-api";
  return run;
}

const button = (name: string) => screen.getByRole("button", { name });
const quote = { callsNeeded: 2, roundsRemainingAfter: 0, callsRemainingAfter: 4, episodeTargets: [1] };
async function open(run: AutoCreationRunView) {
  const view = render(<FilmWritingHistory projectId={run.projectId} writingId={run.runId} initialView="script" title="夜班车" options={null} />);
  await screen.findByRole("heading", { name: "AI 剧情检查" });
  return view;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.sessionStorage.clear(); });

it("opens the five viewing notes for the retained review without authorizing edits", async () => {
  const run = reviewed();
  const current = run.stages.at(-1)!.output as AutoReviewOutput;
  current.viewerChecks = { hook: "第一秒就有争执。", emotion: "伸手前有犹豫。", dialogue: "追问符合身份。",
    retention: "停顿处有新动作。", payoff: "签名呼应开头。" };
  run.stages.push(writingStage("review:3", { ...current, retainedReviewKey: "review:2",
    viewerChecks: { ...current.viewerChecks, hook: "退回候选的开场" } }));
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise");
  await open(run);
  expect(screen.getByText("为什么不核对签名？")).toBeTruthy();
  const toggle = screen.getByText("查看 5 项观赏性检查");
  const details = toggle.closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(toggle);
  expect(details.open).toBe(true);
  const items = within(details).getAllByRole("listitem");
  expect(items).toHaveLength(5);
  Object.values(current.viewerChecks).forEach((note, i) => expect(items[i]!.textContent).toContain(note));
  expect(details.textContent).not.toContain("退回候选的开场");
  fireEvent.click(toggle);
  expect(details.open).toBe(false);
  expect(client).not.toHaveBeenCalled();
});

it("opens the actual writing route on the latest verified finding, keeps episode, scene and shot in sync, and retains the original for free", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise");
  await open(run);
  expect(screen.getByText("为什么不核对签名？")).toBeTruthy();
  expect(screen.queryByText("无依据的意见")).toBeNull();
  expect(screen.queryByText(/观赏性检查/)).toBeNull();
  expect(screen.queryByText("开场动作没有体现陈默的主动选择。")).toBeNull();
  expect(button("第 2 场").getAttribute("aria-pressed")).toBe("true");
  expect(within(screen.getByRole("navigation", { name: "创作导航" })).getByRole("link", { name: "分镜图" }).getAttribute("href")).toContain("episode=1&shot=03");
  expect(within(screen.getByRole("region", { name: "分场剧本" })).getByText(/修改稿：第 2 场/)).toBeTruthy();
  fireEvent.click(button("第 1 场"));
  expect(within(screen.getByRole("navigation", { name: "创作导航" })).getByRole("link", { name: "分镜图" }).getAttribute("href")).toContain("shot=01");
  fireEvent.click(button("台词"));
  expect(button("第 2 场").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("保留原稿"));
  expect(screen.getByText(/已保留当前稿/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("审稿选集"), { target: { value: "2" } });
  expect((screen.getByLabelText("制作包选集") as HTMLSelectElement).value).toBe("2");
  expect(screen.queryByRole("button", { name: "台词" })).toBeNull();
  expect(client).not.toHaveBeenCalled();
});

it("allows an unlimited run past call 12 to quote two manual calls and rejects an inconsistent balance", async () => {
  const run = reviewed();
  run.callCap = null;
  run.budget = { ...run.budget, hardCap: null, callBudget: null };
  run.callsUsed = 13;
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValueOnce({ run, quote })
    .mockResolvedValueOnce({ run, quote: { ...quote, callsRemainingAfter: null } });
  await open(run);
  expect(screen.getByText(/编剧已调用 13 次 · 本任务不限次数/)).toBeTruthy();
  fireEvent.click(button("采用修改并复审"));
  await screen.findByText(/未能确认调用次数/);
  fireEvent.click(button("采用修改并复审"));
  const estimate = await screen.findByText(/共 2 次调用/);
  expect(estimate.textContent).toContain("完成后剩余 0 轮修改");
  expect(client.mock.calls.every(([, , request]) => request.confirm === false)).toBe(true);
});

it("quotes only linked, selected findings and revokes consent on edit before starting a single confirmed revision", async () => {
  const run = reviewed();
  const running = { ...run, state: "running" as const, packageStatus: "in_progress" as const };
  const read = vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValueOnce(run).mockResolvedValue(running);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValueOnce({ run, quote })
    .mockResolvedValueOnce({ run, quote }).mockResolvedValue({ run: running });
  await open(run);
  fireEvent.click(screen.getByRole("checkbox", { name: /同步修改台词/ }));
  fireEvent.click(button("采用修改并复审"));
  const check = await screen.findByRole("checkbox", { name: /我确认消耗/ });
  expect(client.mock.calls[0]?.[2]).toEqual({ episodeNumber: 1, findingIds: ["R1", "R2"], instruction: "", confirm: false, token: "" });
  expect((button("确认改稿并复审") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(check);
  fireEvent.click(button("写意见"));
  fireEvent.change(screen.getByLabelText("修改说明"), { target: { value: "  保留开场动作  " } });
  expect(screen.queryByText("确认改稿并复审")).toBeNull();
  fireEvent.click(button("采用修改并复审"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /我确认消耗/ }));
  fireEvent.click(button("确认改稿并复审"));
  await screen.findByText("停止编剧");
  expect(read).toHaveBeenCalledTimes(2);
  expect(client).toHaveBeenCalledTimes(3);
  expect(client.mock.calls[2]?.[2]).toMatchObject({ episodeNumber: 1, findingIds: ["R1", "R2"], instruction: "保留开场动作",
    confirm: true, idempotencyKey: expect.any(String), confirmUncertainCallIds: [] });
  expect(readPendingUserRevise(run.projectId, run.runId)).toBeNull();
});

it("recovers an uncertain revision after reload only on explicit retry, preserving the confirmed payload and idempotency key", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValueOnce({ run, quote })
    .mockRejectedValueOnce(Error("offline")).mockResolvedValue({ run });
  const view = await open(run);
  fireEvent.click(button("采用修改并复审"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /我确认消耗/ }));
  fireEvent.click(button("确认改稿并复审"));
  await screen.findByText(/尚未收到改稿回执/);
  expect(readPendingUserRevise(run.projectId, run.runId)?.findingIds).toEqual(["R1"]);
  view.unmount();
  await open(run);
  expect(client).toHaveBeenCalledTimes(2);
  fireEvent.click(button("重试上次改稿请求"));
  await waitFor(() => expect(readPendingUserRevise(run.projectId, run.runId)).toBeNull());
  expect(client.mock.calls[2]).toEqual(client.mock.calls[1]);
});

it("refuses stale quotes and does not open a confirmation if the server reports a changed run", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValue({ run: { ...run, callsUsed: 11 }, quote });
  await open(run);
  fireEvent.click(button("采用修改并复审"));
  await screen.findByText(/剧本记录已有变化/);
  expect(screen.queryByText("确认改稿并复审")).toBeNull();
});

it("keeps the package readable with no billable controls after the round cap, and warns when a human edit was preserved", async () => {
  const run = reviewed();
  run.revisionRoundsUsed = run.budget.revisionRounds;
  run.storyUpdateConflict = true;
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  await open(run);
  expect(screen.getByText(/本次修改轮次已用完/)).toBeTruthy();
  expect(screen.getByText(/未覆盖作品里已保存的内容/)).toBeTruthy();
  expect(screen.queryByText("采用修改并复审")).toBeNull();
  expect(screen.getByRole("button", { name: "导出本集文本制作包" })).toBeTruthy();
});

it("shows a passed re-review with the current episode changes and lets an author request a custom edit without reusing an old finding", async () => {
  const run = reviewed();
  run.quality = "passed";
  run.selectableFindings = [];
  run.stages.push(writingStage("review:3", {
    ...fixtureAutoReview(3), checksVersion: AUTO_CREATION_CHECKS_VERSION, deterministic: [], issues: [], passed: true, reviewed: {},
  }));
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValue({ run, quote });
  await open(run);
  expect(screen.getByText("复审通过")).toBeTruthy();
  const review = within(screen.getByRole("region", { name: "AI 剧情检查" }));
  expect(review.getByText("补全动作")).toBeTruthy();
  expect(screen.queryByText("为什么不核对签名？")).toBeNull();
  expect((button("按意见修改并复审") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("修改说明"), { target: { value: "请把第 1 场压缩到 10 秒" } });
  fireEvent.click(button("按意见修改并复审"));
  await screen.findByRole("checkbox", { name: /我确认消耗/ });
  expect(client.mock.calls[0]?.[2]).toMatchObject({ findingIds: [], instruction: "请把第 1 场压缩到 10 秒", confirm: false });
});

it("retains the earlier scene, review and selectable evidence while keeping a regressed draft in history", async () => {
  const run = reviewed();
  run.stages.push(writingStage("revise:2:episode:1", { ...fixtureAutoEpisode(1, { tag: "退步候选" }), changes: [{ issueId: "R1", change: "候选改动" }] }));
  const rejected = writingStage("review:3", {
    ...fixtureAutoReview(3), checksVersion: AUTO_CREATION_CHECKS_VERSION, deterministic: [], passed: false,
    reviewed: {}, retainedReviewKey: "review:2", issues: [
      { id: "R1", dimension: "motivation", severity: "high", target: "bible", evidence: "同名编号",
        problem: "仅候选稿有问题", suggestion: "无效建议", evidenceVerified: true },
    ],
  });
  run.stages.push({ ...rejected, upstreamChanged: true });
  run.errorCode = "revision_regressed";
  run.revisionRoundsUsed = 2;
  run.budget.revisionRounds = 3;
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValue({ run, quote });
  await open(run);
  expect(screen.getByText(/已保留较优稿/)).toBeTruthy();
  expect(screen.getByText("为什么不核对签名？")).toBeTruthy();
  expect(screen.queryByText("仅候选稿有问题")).toBeNull();
  expect(within(screen.getByRole("region", { name: "分场剧本" })).getByText(/修改稿：第 2 场/)).toBeTruthy();
  expect(screen.getByText("候选改动").closest("dialog")).toBeTruthy();
  fireEvent.click(button("采用修改并复审"));
  await screen.findByRole("checkbox", { name: /我确认消耗/ });
  expect(client.mock.calls[0]?.[2]).toMatchObject({ findingIds: ["R1"], confirm: false });
});

it("blocks a confirmed request if its identity cannot be retained locally", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValue({ run, quote });
  await open(run);
  fireEvent.click(button("采用修改并复审"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /我确认消耗/ }));
  vi.spyOn(creation, "savePendingUserRevise").mockReturnValue(false);
  fireEvent.click(button("确认改稿并复审"));
  await screen.findByText(/无法保存请求标识/);
  expect(client).toHaveBeenCalledTimes(1);
});

it("targets episode 4 on the wire, drops the old quote on switching, and replays only the same confirmed episode after reload", async () => {
  const run = reviewed();
  run.episodeCount = 4;
  for (const no of [3, 4]) {
    const key = `episode:${no}`;
    run.currentEpisodes[key] = key;
    run.stages.push(writingStage(key, fixtureAutoEpisode(no)));
  }
  run.stages.push(writingStage("review:3", {
    ...fixtureAutoReview(3), checksVersion: AUTO_CREATION_CHECKS_VERSION, deterministic: [], issues: [], passed: true, reviewed: {},
  }));
  run.quality = "passed";
  run.selectableFindings = [];
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const posts: Array<{ body: unknown; key: string | null }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const body = JSON.parse(String(init?.body)) as { episodeNumber: number; confirm: boolean };
    posts.push({ body, key: new Headers(init?.headers).get("Idempotency-Key") });
    if (!body.confirm) return Response.json({ run, quote: { ...quote, episodeTargets: [body.episodeNumber] } });
    if (posts.length === 3) throw Error("lost receipt");
    return Response.json({ run });
  });
  const page = await open(run);
  fireEvent.change(screen.getByLabelText("修改说明"), { target: { value: "只改开场" } });
  fireEvent.click(button("按意见修改并复审"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /我确认消耗/ }));
  fireEvent.change(screen.getByLabelText("制作包选集"), { target: { value: "4" } });
  expect((screen.getByLabelText("审稿选集") as HTMLSelectElement).value).toBe("4");
  expect((screen.getByLabelText("修改说明") as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByText("确认改稿并复审")).toBeNull();
  fireEvent.change(screen.getByLabelText("修改说明"), { target: { value: "丰富结尾" } });
  fireEvent.click(button("按意见修改并复审"));
  await screen.findByText(/修改第 4 集并复审/);
  expect(posts[1]?.body).toMatchObject({ episodeNumber: 4, findingIds: [], instruction: "丰富结尾", confirm: false });
  expect((button("确认改稿并复审") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认消耗/ }));
  fireEvent.click(button("确认改稿并复审"));
  await screen.findByText(/尚未收到改稿回执/);
  expect(posts[2]?.body).toMatchObject({ episodeNumber: 4, findingIds: [], instruction: "丰富结尾", confirm: true });
  expect(posts[2]?.key).toBeTruthy();
  expect(readPendingUserRevise(run.projectId, run.runId)?.episodeNumber).toBe(4);
  page.unmount();
  await open(run);
  expect((screen.getByLabelText("审稿选集") as HTMLSelectElement).value).toBe("4");
  expect(posts).toHaveLength(3);
  fireEvent.click(button("重试上次改稿请求"));
  await waitFor(() => expect(posts).toHaveLength(4));
  expect(posts[3]).toEqual(posts[2]);
});

it("pins a global suggestion to the selected episode and refuses a quote for another episode", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const client = vi.spyOn(AutoCreationClient.prototype, "userRevise").mockResolvedValue({ run, quote });
  await open(run);
  fireEvent.change(screen.getByLabelText("审稿选集"), { target: { value: "2" } });
  fireEvent.click(button("采用修改并复审"));
  await screen.findByText(/报价集数与当前选择不一致/);
  expect(client.mock.calls[0]?.[2]).toMatchObject({ episodeNumber: 2, findingIds: ["R1"], confirm: false });
  expect(screen.queryByText("确认改稿并复审")).toBeNull();
});

it("never injects a selected episode into the previous editor's unscoped pending request", async () => {
  const run = reviewed();
  vi.spyOn(AutoCreationClient.prototype, "get").mockResolvedValue(run);
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ run }));
  savePendingUserRevise({ version: 1, projectId: run.projectId, runId: run.runId, key: "old-key",
    instruction: "旧请求", findingIds: ["R1"], confirmUncertainCallIds: [] });
  await open(run);
  fireEvent.click(button("重试上次改稿请求"));
  await waitFor(() => expect(readPendingUserRevise(run.projectId, run.runId)).toBeNull());
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    instruction: "旧请求", findingIds: ["R1"], confirmUncertainCallIds: [], confirm: true,
  });
});
