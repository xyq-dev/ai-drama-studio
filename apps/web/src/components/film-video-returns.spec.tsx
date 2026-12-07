// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FilmVideoUpload } from "@ai-drama/contracts";
import { ApiError } from "../lib/studio-client";
import { FilmProductionClient } from "../lib/film-production-client";
import { FilmVideoReturns } from "./film-video-returns";
import { filmFixtureArtifact, filmFixtureId, filmFixtureMedia, filmFixtureRun, FILM_TEST_DATE } from "./film-production.test-fixtures";

afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); });
function fixture() {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), client = new FilmProductionClient();
  const upload: FilmVideoUpload = { id: filmFixtureId(700), runId: run.id, packageArtifactId: media.packages[0]!.artifactId, unitId: media.packages[0]!.manifest.units[0]!.unitId,
    fileName: "old.mp4", byteSize: 32, receivedBytes: 0, contentType: "video/mp4", state: "CREATED", error: null, probe: null, videoArtifactId: null, createdAt: FILM_TEST_DATE, expiresAt: "2020-01-01T00:00:00.000Z" };
  const key = `ads-workbench-draft:film:upload:${run.projectId}:${run.id}`;
  const journal = { projectId: run.projectId, runId: run.id, key: "original-create", completeKey: "original-complete", uploadId: upload.id, transferred: true,
    body: { expectedVersion: run.rowVersion, packageArtifactId: upload.packageArtifactId, manifestHash: media.packages[0]!.manifest.manifestHash, unitId: upload.unitId, fileName: upload.fileName, byteSize: upload.byteSize, contentType: upload.contentType } };
  const create = vi.spyOn(client, "createVideoUpload").mockImplementation(async (_project, _run, body) => ({ ...upload, ...body, id: filmFixtureId(700 + create.mock.calls.length) }));
  const put = vi.spyOn(client, "putVideoObject").mockResolvedValue();
  const complete = vi.spyOn(client, "completeVideoUpload").mockImplementation(async (_project, _run, id) => ({ ...upload, id, state: "READY" }));
  const refresh = vi.fn(async () => {});
  return { run, media, client, upload, journal, key, create, put, complete, refresh };
}
function selectFile(name = "old.mp4") { fireEvent.change(screen.getByLabelText("选择回传视频"), { target: { files: [new File([new Uint8Array(32)], name, { type: "video/mp4" })] } }); }

it.each(["transfer", "completion"])("retires a confirmed expired %s and permits a fresh file/session", async (phase) => {
  const f = fixture();
  (phase === "transfer" ? f.put : f.complete).mockRejectedValueOnce(new ApiError(410, "FILM_UPLOAD_EXPIRED", "上传会话已过期。"));
  render(<FilmVideoReturns run={f.run} media={f.media} client={f.client} blocked={false} onRefresh={f.refresh} onDownload={async () => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "上传视频" })); selectFile();
  fireEvent.click(screen.getByRole("button", { name: "开始上传" }));
  await screen.findByText("上次上传会话已过期，已结束该会话。请重新选择文件开始新上传。");
  expect(sessionStorage.getItem(f.key)).toBeNull();
  expect(screen.getByRole("combobox", { name: "对应制作包" }).hasAttribute("disabled")).toBe(false);
  expect(screen.getByRole("button", { name: "开始上传" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByRole("combobox", { name: "对应制作包" }), { target: { value: f.media.packages[1]!.artifactId } });
  selectFile("new.mp4"); fireEvent.click(screen.getByRole("button", { name: "开始上传" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(f.create).toHaveBeenCalledTimes(2);
  expect(f.create.mock.calls[1]?.[3]).not.toBe(f.create.mock.calls[0]?.[3]);
  expect(f.create.mock.calls[1]?.[2]).toMatchObject({ fileName: "new.mp4", packageArtifactId: f.media.packages[1]!.artifactId });
  expect(f.put.mock.calls.at(-1)?.[2]).not.toBe(f.put.mock.calls[0]?.[2]);
});

it.each([new TypeError("回执丢失"), new ApiError(503, "UNAVAILABLE", "回执待核实")])("keeps an unknown completion identity despite a past expiry timestamp", async (failure) => {
  const f = fixture(); f.complete.mockRejectedValueOnce(failure);
  sessionStorage.setItem(f.key, JSON.stringify(f.journal));
  f.media.uploads = [{ ...f.upload, state: "UPLOADED", receivedBytes: 32 }];
  render(<FilmVideoReturns run={f.run} media={f.media} client={f.client} blocked={false} onRefresh={f.refresh} onDownload={async () => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: "继续上次上传" }));
  fireEvent.click(screen.getByRole("button", { name: "核实视频校验" }));
  await screen.findByRole("alert");
  expect(JSON.parse(sessionStorage.getItem(f.key)!)).toEqual(f.journal);
  expect(screen.getByRole("combobox", { name: "对应制作包" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "核实视频校验" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(f.complete.mock.calls[0]).toEqual(f.complete.mock.calls[1]);
  expect(f.complete.mock.calls[0]?.[3]).toBe("original-complete");
  expect(f.create).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled();
});

it("retires a restored journal from a server expiry error even if its old state is CREATED", async () => {
  const f = fixture(); sessionStorage.setItem(f.key, JSON.stringify(f.journal));
  f.media.uploads = [{ ...f.upload, error: { code: "FILM_UPLOAD_EXPIRED", message: "会话已过期。" } }];
  render(<FilmVideoReturns run={f.run} media={f.media} client={f.client} blocked={false} onRefresh={f.refresh} onDownload={async () => {}} />);
  await screen.findByText("上次上传会话已过期，已结束该会话。请重新选择文件开始新上传。");
  expect(sessionStorage.getItem(f.key)).toBeNull();
  expect(screen.getByRole("button", { name: "上传视频" }).hasAttribute("disabled")).toBe(false);
  expect(f.create).not.toHaveBeenCalled(); expect(f.complete).not.toHaveBeenCalled();
});

it.each(["FAILED", "READY"] as const)("offers the newest validated video after an older %s upload, with exact-package preview and adoption", async (oldState) => {
  const f = fixture(), onAccept = vi.fn(async () => true);
  f.run.input.policy.autoAccept = false;
  const pack = { ...filmFixtureArtifact("cinedance", 200, "package"), kind: "video_package", key: "video_package:S01", content: { ...f.media.packages[0]!.manifest } };
  const candidate = { ...filmFixtureArtifact("cinedance", 701, "video"), kind: "external_video", key: `external_video:${f.upload.unitId}`,
    current: false, acceptance: "validated" as const, source: "external" as const, dependencies: [{ artifactId: pack.id, contentHash: pack.contentHash }],
    content: { unitId: f.upload.unitId, object: { objectKey: "fixture/video.mp4", mimeType: "video/mp4", byteSize: 32, checksumSha256: "a".repeat(64) } } };
  const older = { ...candidate, id: filmFixtureId(702) };
  f.run.artifacts.push(pack, older, candidate);
  // Production SQL returns newest first; an earlier failed session or unadopted replacement must not hide this candidate.
  f.media.uploads = [{ ...f.upload, id: filmFixtureId(703), state: "READY", videoArtifactId: candidate.id },
    { ...f.upload, state: oldState, videoArtifactId: oldState === "READY" ? older.id : null,
      createdAt: new Date(Date.parse(f.upload.createdAt) - 1000).toISOString(), error: oldState === "FAILED" ? { code: "FILM_VIDEO_VALIDATION_FAILED", message: "旧文件校验失败。" } : null }];
  const props = { run: f.run, media: f.media, client: f.client, blocked: false, onRefresh: f.refresh, onDownload: async () => {}, onAccept };
  const view = render(<FilmVideoReturns {...props} />);
  expect(screen.getByText("新视频待采用")).toBeTruthy();
  expect(screen.getByRole("link", { name: "预览待采用视频" }).getAttribute("href")).toBe(`/api/v1/projects/${f.run.projectId}/film-runs/${f.run.id}/media/${candidate.id}/content`);
  expect(onAccept).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "采用视频" }));
  expect(onAccept).toHaveBeenCalledExactlyOnceWith(candidate);
  expect(screen.getByText("0 / 3 镜已就绪")).toBeTruthy();
  view.rerender(<FilmVideoReturns {...props} blocked />);
  expect(screen.getByRole("button", { name: "采用视频" }).hasAttribute("disabled")).toBe(true);
  candidate.dependencies[0]!.contentHash = "b".repeat(64);
  view.rerender(<FilmVideoReturns {...props} />);
  expect(screen.queryByRole("button", { name: "采用视频" })).toBeNull();
  candidate.dependencies[0]!.contentHash = pack.contentHash; candidate.stale = true;
  view.rerender(<FilmVideoReturns {...props} />);
  expect(screen.queryByRole("link", { name: "预览待采用视频" })).toBeNull();
});
