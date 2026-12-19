// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { autoStageKind, filmProductionStartSchema, type AutoCreationRunView, type AutoCreationStageView } from "@ai-drama/contracts";
import { formatAutoEpisode } from "@ai-drama/domain";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import { filmWritingPlans } from "../lib/film-writing-plan";
import { FILM_TEST_DATE, FILM_TEST_PROJECT, FILM_TEST_RUN } from "./film-production.test-fixtures";
import { FilmWritingPlan } from "./film-writing-plan";

function stage(stageKey: string, output: AutoCreationStageView["output"]): AutoCreationStageView {
  return { stageKey, output, kind: autoStageKind(stageKey), state: "completed", attemptNo: 1, errorCode: null,
    supersededBy: null, upstreamChanged: false, scriptSave: null, scriptRevisionId: null };
}

function run(): AutoCreationRunView {
  return {
    runId: FILM_TEST_RUN, projectId: FILM_TEST_PROJECT, inputVersion: "ads.auto-creation.input.v1", promptVersion: "ads.auto-creation.prompt.v1",
    packageStatus: "ready", state: "completed", episodeCount: 2, episodeSeconds: 60, idea: "骑手讨薪 画面比例9:16。 风格：写实电影。",
    constraints: { genre: "", audience: "", maxCharacters: null, maxLocations: null, forbiddenThemes: [], endingRequirement: "" },
    providerKey: "deepseek", model: "deepseek-v4-pro", authorization: { mode: "auto", proof: "site_session", initiatedBy: "server-owner", executor: "auto-creation-engine" },
    researchFetch: false, researchMode: "limited", errorCode: null, cancelRequested: false,
    budget: { normalCalls: 7, worstCalls: 13, hardCap: 15, callBudget: 15, revisionRounds: 2, revisionsPerRound: 2, maxOutputTokensPerCall: 4096, maxPromptChars: 40000, billing: "unknown" },
    callsUsed: 9, callCap: 15, revisionRoundsUsed: 1, quality: "passed", openIssues: [],
    storySave: "saved", storyRevisionId: null, videoStatus: "not_started", calls: [], legacyProviderRun: false, resumeBlock: null,
    createdAt: FILM_TEST_DATE, updatedAt: FILM_TEST_DATE,
    currentEpisodes: { "episode:2": "episode:2", "episode:1": "revise:1:episode:1" },
    stages: [stage("bible", fixtureAutoBible()), stage("episode:1", fixtureAutoEpisode(1, { tag: "旧稿" })),
      stage("revise:1:episode:1", { ...fixtureAutoEpisode(1, { tag: "修改稿" }), changes: [{ issueId: "R1", change: "补全动作" }] }),
      stage("episode:2", fixtureAutoEpisode(2))],
  };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("uses current revisions, preserves the script editor projection and derives continuous timecodes from shot durations", () => {
  const plans = filmWritingPlans(run());
  expect(plans.map(plan => plan.episodeNo)).toEqual([1, 2]);
  const plan = plans[0]!;
  expect(plan.script).toBe(formatAutoEpisode(fixtureAutoEpisode(1, { tag: "修改稿" }), fixtureAutoBible()));
  expect(plan.text).not.toContain("旧稿");
  expect(plan.text).toContain("陈默 · 话少，句子短");
  expect(plan.shots[0]?.image).toContain("9:16 竖屏，写实电影。内景 · 小区楼道 · 夜");
  expect(plan.shots[0]?.image).toContain("陈默（外卖骑手）");
  expect(plan.shots[0]?.image).not.toContain("骑手讨薪");
  expect(plan.shots[1]?.video).toContain("承接上镜「手写单特写」");
  expect(plan.shots[2]?.video).not.toContain("承接上镜");
  expect(plan.shots[2]?.timing).toBe("00:20–00:30");
  expect(plan.shots.at(-1)?.timing).toBe("00:50–01:00");
});

it("never falls back to an obsolete draft or presents a partial task as complete", () => {
  const data = run();
  expect(filmWritingPlans({ ...data, packageStatus: "in_progress" })).toEqual([]);
  data.stages[2]!.upstreamChanged = true;
  expect(filmWritingPlans(data).map(plan => plan.episodeNo)).toEqual([2]);
  data.currentEpisodes["episode:2"] = "episode:1";
  expect(filmWritingPlans(data)).toEqual([]);
  data.stages[0]!.output = null;
  expect(filmWritingPlans(data)).toEqual([]);
});

it("hands off only the selected complete screenplay, without mixing prompts or enqueuing production", () => {
  const next = vi.fn();
  render(<FilmWritingPlan run={run()} onContinue={next} />);
  fireEvent.click(screen.getByRole("button", { name: /镜头 02/ }));
  fireEvent.change(screen.getByLabelText("制作包选集"), { target: { value: "2" } });
  expect(screen.getByRole("button", { name: /镜头 01/ }).getAttribute("aria-pressed")).toBe("true");
  expect(next).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "带入本集剧本继续制作" }));
  expect(next).toHaveBeenCalledWith(formatAutoEpisode(fixtureAutoEpisode(2), fixtureAutoBible()), 2);
  expect(filmProductionStartSchema.safeParse({ entry: "script", authorScript: next.mock.calls[0]![0] }).success).toBe(true);
});

it("copies the selected prompt and downloads an offline text package while media is unavailable", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:writing");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<FilmWritingPlan run={run()} />);
  expect(screen.getByText(/本次编剧稿已保留/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /继续制作/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /镜头 02/ }));
  fireEvent.click(screen.getByRole("button", { name: "复制视频提示词" }));
  expect(await screen.findByText("已复制")).toBeTruthy();
  expect(write).toHaveBeenCalledWith(expect.stringContaining("承接上镜「手写单特写」"));
  write.mockRejectedValueOnce(Error("denied"));
  fireEvent.click(screen.getByRole("button", { name: "复制画面提示词" }));
  expect(await screen.findByText(/未能复制/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /导出本集/ }));
  expect(click).toHaveBeenCalledTimes(1);
  const text = await (create.mock.calls[0]![0] as Blob).text();
  expect(text).toContain("林姐（平静）：签哪儿？");
  expect(text).toContain("尚未生成画面或校验实际首帧");
  expect(text.match(/【视频提示词】/g)).toHaveLength(6);
  expect(text.match(/【画面提示词】/g)).toHaveLength(6);
});

it("keeps the selected episode and shot when opening casting, without submitting a generation", () => {
  const data = run(), next = vi.fn();
  render(<FilmWritingPlan run={data} onContinue={next} />);
  const board = `/projects/${data.projectId}/storyboard?writing=${data.runId}`;
  fireEvent.click(screen.getByRole("button", { name: /镜头 02/ }));
  expect(screen.getByRole("link", { name: "制作分镜图" }).getAttribute("href")).toBe(board + "&episode=1&shot=02");
  expect(screen.getByRole("link", { name: "为陈默指定演员" }).getAttribute("href")).toBe(board + "&episode=1&shot=02&character=C1");
  fireEvent.change(screen.getByLabelText("制作包选集"), { target: { value: "2" } });
  expect(screen.getByRole("link", { name: "制作分镜图" }).getAttribute("href")).toBe(board + "&episode=2&shot=01");
  expect(next).not.toHaveBeenCalled();
});
