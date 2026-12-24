import { autoStageKind, type AutoCreationRunView, type AutoCreationStageView } from "@ai-drama/contracts";
import { fixtureAutoBible, fixtureAutoEpisode } from "@ai-drama/providers/title-writing-fixtures";
import { FILM_TEST_DATE, FILM_TEST_PROJECT, FILM_TEST_RUN } from "./film-production.test-fixtures";

export function writingStage(stageKey: string, output: AutoCreationStageView["output"]): AutoCreationStageView {
  return { stageKey, output, kind: autoStageKind(stageKey), state: "completed", attemptNo: 1, errorCode: null,
    supersededBy: null, upstreamChanged: false, scriptSave: null, scriptRevisionId: null };
}

export function writingRun(): AutoCreationRunView {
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
    stages: [writingStage("bible", fixtureAutoBible()), writingStage("episode:1", fixtureAutoEpisode(1, { tag: "旧稿" })),
      writingStage("revise:1:episode:1", { ...fixtureAutoEpisode(1, { tag: "修改稿" }), changes: [{ issueId: "R1", change: "补全动作" }] }),
      writingStage("episode:2", fixtureAutoEpisode(2))],
  };
}
