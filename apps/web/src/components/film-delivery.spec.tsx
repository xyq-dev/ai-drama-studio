// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilmArtifact, FilmMediaObject, FilmProductionRun } from "@ai-drama/contracts";
import { filmHash } from "@ai-drama/domain";
import { FilmProductionClient } from "../lib/film-production-client";
import { StudioClient } from "../lib/studio-client";
import { FilmDelivery } from "./film-delivery";
import { FilmProductionWorkspace } from "./film-production-workspace";
import { filmFixtureArtifact, filmFixtureId, filmFixtureMedia, filmFixtureOptions, filmFixtureRun, FILM_TEST_DATE, FILM_TEST_PROJECT } from "./film-production.test-fixtures";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const ref = (artifact: FilmArtifact) => ({ artifactId: artifact.id, contentHash: artifact.contentHash });
const url = (run: FilmProductionRun, artifact: FilmArtifact) => `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${artifact.id}/content`;
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("fetch", vi.fn(async () => json({ enabled: true, authenticated: true, role: "creator", username: "隔离验收" })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

function fixture(policy: "replace-dialogue" | "preserve-original" = "replace-dialogue") {
  const run = filmFixtureRun(); run.currentStage = "postprocess"; run.state = "NEEDS_ATTENTION";
  run.input.policy = { ...run.input.policy, autoAccept: false, autoPostprocess: false, audioPolicy: policy };
  const object: FilmMediaObject = { objectKey: "fixture/episode.mp4", checksumSha256: "a".repeat(64), byteSize: 1200, mimeType: "video/mp4", durationMs: 12000, width: 270, height: 480 };
  const video = { ...filmFixtureArtifact("cinedance", 850, ""), kind: "external_video", content: { object }, key: "external_video:unit1" };
  video.contentHash = filmHash(video.content); run.artifacts.push(video);
  const speech: FilmArtifact = { ...filmFixtureArtifact("postprocess", 851, ""), kind: "speech", key: "speech:L01", current: false, acceptance: "validated",
    content: { lineId: "L01", shotId: "S01-SH02", characterId: "LINWAN", text: "这么晚了，会是谁？", object: { ...object, objectKey: "fixture/line.wav", mimeType: "audio/wav", durationMs: 2000 } },
    dependencies: [ref(run.artifacts.find(artifact => artifact.kind === "screenplay")!)] };
  speech.contentHash = filmHash(speech.content);
  const delivery: FilmArtifact = { ...filmFixtureArtifact("postprocess", 852, ""), kind: "delivery", key: "delivery:1", current: false, acceptance: "validated",
    content: { episodeNo: 1, object, quality: { status: "PASS", decoded: true, hasAudio: true, findings: [] }, subtitlePolicy: policy === "replace-dialogue" ? "measured-speech" : "external-only" },
    dependencies: policy === "replace-dialogue" ? [ref(video), ref(speech)] : [ref(video)] };
  delivery.contentHash = filmHash(delivery.content);
  const previous: FilmArtifact = { ...delivery, id: filmFixtureId(853), current: true, acceptance: "human_approved", revisionNo: 1, dependencies: [ref(video)] };
  previous.adoption = { mode: "human", actorId: run.actorId, policyHash: filmHash(run.input.policy), generation: run.generation, contentHash: previous.contentHash, dependenciesHash: filmHash(previous.dependencies), at: FILM_TEST_DATE };
  if (policy === "replace-dialogue") run.artifacts.push(speech);
  else { run.artifacts.push(previous, delivery); delivery.revisionNo = 2; }
  const media = () => {
    const value = filmFixtureMedia(run);
    for (const shot of value.shots) shot.video = { artifactId: video.id, contentUrl: url(run, video), startMs: 0, endMs: 6000 };
    value.deliveries = run.artifacts.filter(artifact => artifact.kind === "delivery" && artifact.current && !artifact.stale).map(artifact => ({
      artifactId: artifact.id, episodeNo: 1, contentUrl: url(run, artifact), object: artifact.content.object as FilmMediaObject,
      quality: artifact.content.quality as Record<string, unknown>,
    }));
    return value;
  };
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = new FilmProductionClient(new StudioClient(async (path, init) => {
    if (!init?.method || init.method === "GET") {
      if (path.endsWith("/options")) return json(filmFixtureOptions());
      if (path === `/api/v1/projects/${run.projectId}`) return json({ id: run.projectId, title: "手动后期隔离验收", version: 1 });
      if (path.endsWith("/media")) return json(media());
      return json({ run });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>; writes.push({ path, body });
    expect(body.expectedVersion).toBe(run.rowVersion);
    if (path.endsWith("/accept")) {
      const artifact = run.artifacts.find(candidate => path.endsWith(`/artifacts/${candidate.id}/accept`))!;
      const current = run.artifacts.find(candidate => candidate.stage === artifact.stage && candidate.key === artifact.key && candidate.current);
      expect(body).toEqual({ expectedVersion: run.rowVersion, expectedCurrentArtifactId: current?.id ?? null, contentHash: artifact.contentHash });
      if (current) current.current = false;
      artifact.current = true; artifact.acceptance = "human_approved";
      artifact.adoption = { mode: "human", actorId: run.actorId, policyHash: filmHash(run.input.policy), generation: run.generation, contentHash: artifact.contentHash, dependenciesHash: filmHash(artifact.dependencies), at: FILM_TEST_DATE };
    } else if (path.endsWith("/resume")) {
      expect(run.artifacts.filter(artifact => artifact.stage === "postprocess" && !artifact.current && !artifact.adoption && !artifact.stale)).toHaveLength(0);
      if (delivery.current) { run.currentStage = null; run.state = "PREVIEW_READY"; }
      else { expect(speech.current).toBe(true); run.artifacts.push(delivery); run.state = "NEEDS_ATTENTION"; }
    } else throw new Error(`Unexpected write ${path}`);
    run.rowVersion++; return json({ run });
  }));
  return { run, speech, delivery, previous, video, media, client, writes };
}

it.each(["replace-dialogue", "preserve-original"] as const)("manually adopts %s postproduction through exact requests and only resumes on explicit clicks", async policy => {
  const f = fixture(policy);
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} initialView="delivery" client={f.client} />);
  if (policy === "replace-dialogue") {
    const accept = await screen.findByRole("button", { name: "采用配音" });
    expect(screen.getByLabelText("配音候选：这么晚了，会是谁？").getAttribute("src")).toBe(url(f.run, f.speech));
    expect(screen.getByRole("button", { name: "继续后期制作" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(accept);
    await waitFor(() => expect(screen.queryByRole("button", { name: "采用配音" })).toBeNull());
    expect(f.writes).toHaveLength(1); expect(f.writes[0]?.path).toContain(`/artifacts/${f.speech.id}/accept`);
    expect(f.run.state).toBe("NEEDS_ATTENTION"); expect(f.run.input.policy.autoPostprocess).toBe(false);
    await waitFor(() => expect(screen.getByRole("button", { name: "继续后期制作" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "继续后期制作" }));
  }
  const acceptDelivery = await screen.findByRole("button", { name: "采用成片" });
  expect(screen.getByText("候选成片未采用")).toBeTruthy();
  expect(screen.getByLabelText("第 1 集待采用成片").getAttribute("src")).toBe(url(f.run, f.delivery));
  if (policy === "preserve-original") {
    expect(screen.queryByRole("button", { name: "采用配音" })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "选择成片" }), { target: { value: f.previous.id } });
    expect(screen.getByText("已采用成片", { selector: "span" })).toBeTruthy();
    expect(screen.getByLabelText("第 1 集候选成片").getAttribute("src")).toBe(url(f.run, f.previous));
    fireEvent.change(screen.getByRole("combobox", { name: "选择成片" }), { target: { value: f.delivery.id } });
  }
  expect(screen.getByRole("button", { name: "继续后期制作" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(policy === "preserve-original" ? screen.getByRole("button", { name: "采用成片" }) : acceptDelivery);
  await waitFor(() => expect(screen.queryByRole("button", { name: "采用成片" })).toBeNull());
  expect(f.writes.at(-1)).toMatchObject({ path: `/api/v1/projects/${f.run.projectId}/film-runs/${f.run.id}/artifacts/${f.delivery.id}/accept`, body: { contentHash: f.delivery.contentHash, expectedCurrentArtifactId: policy === "preserve-original" ? f.previous.id : null } });
  expect(f.run.state).toBe("NEEDS_ATTENTION");
  expect(screen.getByLabelText("第 1 集候选成片").getAttribute("src")).toBe(url(f.run, f.delivery));
  await waitFor(() => expect(screen.getByRole("button", { name: "继续后期制作" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "继续后期制作" }));
  await waitFor(() => expect(f.run.state).toBe("PREVIEW_READY"));
  expect(f.writes.map(write => write.path.split("/").at(-1))).toEqual(policy === "replace-dialogue" ? ["accept", "resume", "accept", "resume"] : ["accept", "resume"]);
  expect(f.run.input.policy).toMatchObject({ autoAccept: false, autoPostprocess: false, audioPolicy: policy });
});

it("requires explicit adoption for a saved candidate even with autoAccept enabled and preserves a user pause", async () => {
  const f = fixture(); f.run.state = "PAUSED"; f.run.input.policy.autoAccept = true;
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} initialView="delivery" client={f.client} />);
  fireEvent.click(await screen.findByRole("button", { name: "采用配音" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "采用配音" })).toBeNull());
  expect(f.writes).toHaveLength(1); expect(f.run.state).toBe("PAUSED"); expect(f.run.input.policy.autoAccept).toBe(true);
  expect(screen.getByRole("button", { name: "继续后期制作" })).toBeTruthy();
});

it.each(["old-generation", "stale", "adopted-history", "unchecked", "failed-check", "changed-dependency", "inactive-dependency", "other-run", "wrong-media"])("does not preview or approve an ineligible %s candidate", reason => {
  const f = fixture(); const source = f.run.artifacts.find(artifact => artifact.id === f.speech.dependencies[0]!.artifactId)!;
  if (reason === "old-generation") f.speech.generation--;
  if (reason === "stale") f.speech.stale = true;
  if (reason === "adopted-history") f.speech.adoption = { mode: "human", actorId: f.run.actorId, policyHash: "0".repeat(64), generation: f.run.generation, contentHash: f.speech.contentHash, dependenciesHash: "0".repeat(64), at: FILM_TEST_DATE };
  if (reason === "unchecked") f.speech.validation.status = "not_checked";
  if (reason === "failed-check") f.speech.validation.checks[0]!.passed = false;
  if (reason === "changed-dependency") source.contentHash = "b".repeat(64);
  if (reason === "inactive-dependency") source.current = false;
  if (reason === "other-run") f.speech.runId = filmFixtureId(899);
  if (reason === "wrong-media") (f.speech.content.object as FilmMediaObject).mimeType = "image/png";
  const accept = vi.fn(async () => true);
  render(<FilmDelivery run={f.run} media={f.media()} canContinue onAccept={accept} onContinue={async () => true} />);
  expect(screen.queryByRole("button", { name: "采用配音" })).toBeNull();
  expect(screen.queryByLabelText("配音候选：这么晚了，会是谁？")).toBeNull();
  expect(accept).not.toHaveBeenCalled();
});
