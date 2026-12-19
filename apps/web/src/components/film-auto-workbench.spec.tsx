// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilmArtifact, FilmMediaObject } from "@ai-drama/contracts";
import { FilmProductionClient, type FilmPendingRequest } from "../lib/film-production-client";
import { artifactUrl, episodeCuts, episodeDelivery, lineTakes, workbenchSources } from "../lib/film-auto-workbench";
import { FilmAutoWorkbench } from "./film-auto-workbench";
import { filmFixtureArtifact, filmFixtureMedia, filmFixtureRun } from "./film-production.test-fixtures";

beforeEach(() => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("confirm", vi.fn(() => true));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fixture() {
  const run = filmFixtureRun();
  run.state = "PREVIEW_READY"; run.input.policy.autoVideo = true;
  run.input.settings.episodeSeconds = 18;
  const media = filmFixtureMedia(run);
  media.shots[2]!.shot.shotNo = 3;
  const shots = media.shots.map(i => i.shot);
  const object: FilmMediaObject = { objectKey: "test/episode.mp4", checksumSha256: "f".repeat(64), mimeType: "video/mp4",
    durationMs: 18000, width: 540, height: 960, byteSize: 2400 };
  const delivery = { ...filmFixtureArtifact("postprocess", 501, ""), key: "delivery:1", kind: "delivery",
    content: { episodeNo: 1, object, quality: { status: "PASS" }, subtitleCues: [{ startMs: 6000, endMs: 8000, lineId: "L01" }] } };
  const speech = { ...filmFixtureArtifact("postprocess", 502, ""), key: "speech:L01", kind: "speech",
    content: { ...shots[1]!.dialogue[0], shotId: shots[1]!.shotId, voiceId: "calm", speed: 1,
      object: { ...object, mimeType: "audio/wav", objectKey: "test/voice.wav", durationMs: 2000 } } };
  const config = { ...filmFixtureArtifact("cinedance", 503, ""), key: "configuration", kind: "configuration",
    content: { media: { tts: { voices: [{ voiceId: "calm", name: "沉静" }, { voiceId: "fast", name: "轻快" }] } } } };
  const plan = { ...filmFixtureArtifact("cinedance", 504, ""), key: "shot_plan:1", kind: "shot_plan", content: { shots } };
  run.artifacts.push(delivery, speech, config, plan);
  media.deliveries.push({ episodeNo: 1, artifactId: delivery.id, contentUrl: artifactUrl(run, delivery.id), object, quality: delivery.content.quality });
  const props = { run, title: "雨夜来信", media, client: new FilmProductionClient(), submit: vi.fn(async (_request: FilmPendingRequest) => true),
    busy: false, canGenerate: true, onRefresh: vi.fn() };
  return { props, run, media, delivery, speech, plan };
}

it("links line, scene, thumbnail, source-checked prompt and cut offsets without creating requests", () => {
  const { props, media } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  expect(screen.getByLabelText("编辑视频提示词").textContent).toContain("手指翻转信封");
  fireEvent.click(screen.getByLabelText("分镜 01 雨夜便利店"));
  expect(screen.getByText(/本镜没有台词/)).toBeTruthy();
  fireEvent.click(screen.getByText("画面提示词"));
  expect(screen.getByLabelText("编辑画面提示词").textContent).toContain("夜雨中的便利店");
  fireEvent.click(screen.getByText("这么晚了，会是谁？"));
  expect(screen.getByLabelText("分镜 02 来自明天的信").getAttribute("aria-current")).toBe("true");
  fireEvent.click(screen.getByLabelText("下一镜"));
  expect(screen.getByLabelText("编辑台词 先别打开。")).toBeTruthy();
  expect(episodeCuts(media.shots, 1).map(c => c.startMs)).toEqual([0, 6000, 12000]);
  expect(props.submit).not.toHaveBeenCalled();
});

it("uses a single validated delivery for full preview and same-origin MP4 export", () => {
  const { props, media } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByLabelText("预览本集"));
  expect(screen.getByLabelText("整集成片").getAttribute("src")).toBe(media.deliveries[0]!.contentUrl);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByLabelText("导出"));
  expect(screen.getByText("下载视频").getAttribute("download")).toBe("雨夜来信_第01集.mp4");
  expect(screen.getByText("下载视频").getAttribute("href")).toBe(media.deliveries[0]!.contentUrl);
});

it("rejects stale, off-run, mismatched or failed delivery data and stale prompt references", () => {
  const { props, run, delivery, media } = fixture();
  const file = media.deliveries[0]!;
  const sources = workbenchSources(run);
  expect(episodeDelivery(run, sources, { ...media, deliveries: [{ ...file, contentUrl: file.contentUrl.replace(run.id, "other") }] }, 1)).toBeNull();
  expect(episodeDelivery(run, sources, { ...media, deliveries: [{ ...file, object: { ...file.object, checksumSha256: "a".repeat(64) } }] }, 1)).toBeNull();
  expect(episodeDelivery(run, workbenchSources({ ...run, artifacts: [{ ...delivery, stale: true }] }), media, 1)).toBeNull();
  media.shots[1]!.prompt!.value.frameSha256 = "0".repeat(64);
  file.quality.status = "FAIL";
  const view = render(<FilmAutoWorkbench {...props} />);
  expect(screen.getByLabelText("编辑视频提示词").hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByLabelText("导出"));
  expect(screen.queryByText("下载视频")).toBeNull();
  fireEvent.click(screen.getByLabelText("关闭"));
  view.rerender(<FilmAutoWorkbench {...props} media={{ ...media, runVersion: 2 }} />);
  expect(screen.getByLabelText("预览本集").hasAttribute("disabled")).toBe(true);
  expect(screen.queryByLabelText("重新配音")).toBeNull();
});

it("only revoices the chosen line after confirmation, passing the locked voice and speed", () => {
  const { props, run } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.change(screen.getByLabelText("音色"), { target: { value: "fast" } });
  fireEvent.change(screen.getByLabelText("语速"), { target: { value: "1.2" } });
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  fireEvent.click(screen.getByText("重新配音"));
  expect(props.submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("重新配音"));
  expect(props.submit).toHaveBeenCalledWith(expect.objectContaining({ kind: "rework", body: expect.objectContaining({
    expectedVersion: run.rowVersion, stage: "cinedance", targetKind: "speech", scope: { shotIds: ["S01-SH02"], sceneIds: [], episodeNos: [] },
    lineId: "L01", voiceId: "fast", speed: 1.2,
  }) }));
});

it("restores a prior compatible take with the exact hash and current version, excluding stale or changed sources", () => {
  const { props, run, media, speech } = fixture();
  const previous: FilmArtifact = { ...speech, ...filmFixtureArtifact("postprocess", 601, ""), kind: "speech", key: speech.key,
    current: false, content: speech.content, generation: 0, adoption: { mode: "policy", actorId: run.actorId, at: run.createdAt,
      policyHash: run.inputHash, contentHash: speech.contentHash, dependenciesHash: run.inputHash, generation: 0 } };
  previous.adoption!.contentHash = previous.contentHash;
  run.artifacts.push(previous, { ...previous, stale: true }, { ...previous, dependencies: [{ artifactId: speech.id, contentHash: run.inputHash }] });
  const shot = media.shots[1]!.shot;
  expect(lineTakes(workbenchSources(run), shot, shot.dialogue[0]!)).toHaveLength(2);
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByText("B 版"));
  fireEvent.click(screen.getByText("采用 B 版"));
  expect(props.submit).toHaveBeenCalledWith(expect.objectContaining({ kind: "accept", body: {
    expectedVersion: run.rowVersion, expectedCurrentArtifactId: speech.id, contentHash: previous.contentHash,
  } }));
});

it("saves an independently edited dialogue draft without changing the adopted script and retains rejected input", async () => {
  const { props, run } = fixture();
  props.submit.mockResolvedValue(false);
  const view = render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByLabelText("编辑剧本"));
  const field = screen.getByLabelText("第 1 句台词") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "别开门！" } });
  fireEvent.click(screen.getByText("保存为候选版本"));
  await screen.findByText(/暂未确认保存结果/);
  expect(field.value).toBe("别开门！");
  expect(props.submit.mock.calls[0]![0].body).toMatchObject({ content: { body: expect.stringContaining("林晚：别开门！") } });
  expect(run.artifacts.find(a => a.kind === "screenplay")!.content.body).not.toContain("别开门");
  view.rerender(<FilmAutoWorkbench {...props} run={{ ...run, rowVersion: 99 }} />);
  expect(screen.getByText(/任务版本已更新/)).toBeTruthy();
  expect(screen.getByText("保存为候选版本").hasAttribute("disabled")).toBe(true);
});

it("splits a shot while retaining all original identities, script lines, order and total duration", async () => {
  const { props, plan } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByText(/添加镜头/));
  fireEvent.change(screen.getByLabelText("镜头名称"), { target: { value: "雨声渐远" } });
  fireEvent.click(screen.getByText("保存为候选版本"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const { content } = props.submit.mock.calls[0]![0].body as { content: typeof plan.content };
  expect(content.shots.map(s => s.shotNo)).toEqual([1, 2, 3, 4]);
  expect(content.shots[2]?.dialogue).toEqual([]);
  expect(content.shots[3]?.shotId).toBe(plan.content.shots[2]!.shotId);
  expect(content.shots.reduce((n, s) => n + s.durationMs, 0)).toBe(18000);
  expect(content.shots.flatMap(s => s.dialogue)).toEqual(plan.content.shots.flatMap(s => s.dialogue));
});

it("sends video prompt edits with the exact frame digest and reworks only the selected image", async () => {
  const { props, media } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByLabelText("编辑视频提示词"));
  fireEvent.change(within(screen.getByRole("dialog")).getByLabelText("视频提示词"), { target: { value: "向后拉远。" } });
  fireEvent.click(screen.getByText("保存视频提示词"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const { artifactId, object } = media.shots[1]!.frame!;
  expect(props.submit.mock.calls[0]![0]).toMatchObject({ kind: "prompt", body: {
    text: "向后拉远。", frameArtifactId: artifactId, frameSha256: object.checksumSha256, expectedVersion: props.run.rowVersion,
  } });
  fireEvent.click(screen.getByText("画面提示词"));
  fireEvent.click(screen.getByText("重做画面"));
  expect(props.submit.mock.calls[1]![0]).toMatchObject({ kind: "regenerate", path: expect.stringContaining("/shots/S01-SH02/"), body: { kind: "image" } });
});


it("keeps the target episode duration and requires explicit consent for the balancing cut", async () => {
  const { props } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByLabelText("编辑景别和运镜"));
  fireEvent.change(screen.getByLabelText("时长（秒）"), { target: { value: "8" } });
  fireEvent.click(screen.getByText("保存为候选版本"));
  expect(props.submit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("同步调整镜头"), { target: { value: "S01-SH01" } });
  fireEvent.click(screen.getByText("保存为候选版本"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(props.submit.mock.calls[0]![0].body).toMatchObject({ content: { shots: [
    { durationMs: 4000 }, { durationMs: 8000 }, { durationMs: 6000 },
  ] } });
});

it("shows validated candidates and submits acceptance against the currently adopted plan", async () => {
  const { props, run, plan } = fixture();
  const candidate: FilmArtifact = { ...filmFixtureArtifact("cinedance", 605, ""), current: false, acceptance: "validated",
    content: plan.content, kind: plan.kind, key: plan.key, revisionNo: 2 };
  run.artifacts.push(candidate);
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByText("检查版本"));
  expect(screen.getByRole("dialog").textContent).toContain("雨夜便利店");
  fireEvent.click(screen.getByText("采用此版本"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(props.submit.mock.calls[0]![0]).toMatchObject({ kind: "accept", path: expect.stringContaining(candidate.id),
    body: { contentHash: candidate.contentHash, expectedVersion: run.rowVersion, expectedCurrentArtifactId: plan.id } });
});

it("blocks script edits beyond the automatic pipeline's dialogue limit and retains the original text", () => {
  const { props } = fixture();
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(screen.getByText(/添加台词/));
  const input = screen.getByLabelText("第 2 句台词") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "雨".repeat(161) } });
  fireEvent.click(screen.getByText("保存为候选版本"));
  expect(screen.getByRole("alert").textContent).toContain("160 字");
  expect(props.submit).not.toHaveBeenCalled();
  expect(input.value.length).toBe(161);
});

it("opens editing only for a current quality-checked delivery and never exports an unadopted cut", async () => {
  const { props, media } = fixture();
  const view = render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(within(screen.getByLabelText("工作台导航")).getByRole("button", { name: "剪辑" }));
  expect(screen.getByLabelText("原片视频").getAttribute("src")).toBe(media.deliveries[0]!.contentUrl);
  fireEvent.click(screen.getByLabelText("导出成片"));
  expect(screen.getByText(/确认并采用后再导出/)).toBeTruthy();
  expect(screen.queryByText("下载剪辑版")).toBeNull();
  fireEvent.click(screen.getByLabelText("关闭"));
  fireEvent.change(screen.getByLabelText("剪辑输出画幅"), { target: { value: "1:1" } });
  fireEvent.click(screen.getByRole("button", { name: "工作台" }));
  fireEvent.click(within(screen.getByLabelText("工作台导航")).getByRole("button", { name: "剪辑" }));
  expect((screen.getByLabelText("剪辑输出画幅") as HTMLSelectElement).value).toBe("1:1");
  view.rerender(<FilmAutoWorkbench {...props} media={{ ...media, runVersion: -1 }} />);
  expect(screen.queryByLabelText("原片视频")).toBeNull();
  expect(within(screen.getByLabelText("工作台导航")).getByRole("button", { name: "剪辑" }).hasAttribute("disabled")).toBe(true);
  expect(props.submit).not.toHaveBeenCalled();
  sessionStorage.clear();
});

it("adopts the verified edit, rechecks rights before download and invalidates the preview after edits", async () => {
  const { props } = fixture();
  const bytes = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109]);
  const { sha256Hex } = await import("../lib/real-media-client");
  const hash = await sha256Hex(bytes);
  const makeUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:edit");
  const dispose = vi.spyOn(URL, "revokeObjectURL");
  const fetch = vi.fn(async (path: string) => path.endsWith("?validate=1") ? new Response(null, { status: 204 })
    : new Response(bytes, { headers: { "Content-Type": "video/mp4", "X-Edit-Sha256": hash } }));
  vi.stubGlobal("fetch", fetch);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<FilmAutoWorkbench {...props} />);
  fireEvent.click(within(screen.getByLabelText("工作台导航")).getByRole("button", { name: "剪辑" }));
  fireEvent.click(screen.getByText("生成剪辑预览"));
  await waitFor(() => expect(makeUrl).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByText("原片"));
  expect(screen.getByLabelText("原片视频")).toBeTruthy();
  fireEvent.click(screen.getByText("剪辑版"));
  fireEvent.click(screen.getByText("采用预览"));
  await screen.findByText("已采用");
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("导出成片"));
  fireEvent.click(screen.getByText("下载剪辑版"));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(fetch.mock.calls.map(([path]) => path.split("/").at(-1))).toEqual(["edit-preview", "edit-preview?validate=1", "edit-preview?validate=1"]);
  fireEvent.change(screen.getByLabelText("剪辑输出画幅"), { target: { value: "1:1" } });
  expect(dispose).toHaveBeenCalledWith("blob:edit");
  expect(screen.queryByText("已采用")).toBeNull();
  sessionStorage.clear();
});

it("blocks stale snapshots and imported tracks with missing audio, ignoring client-side ID changes and locked tracks", async () => {
  const { defaults, readEditPlan, updatePlan } = await import("../lib/film-edit-plan");
  const { previewRequest, requestEdit, validateEdit } = await import("../lib/film-edit-client");
  const { run, media } = fixture();
  const source = episodeDelivery(run, workbenchSources(run), media, 1)!;
  const plan = { shots: media.shots.map(item => defaults(item.shot.shotId)), aspectRatio: "9:16" as const };
  const first = plan.shots[0]!.shotId;
  const next = updatePlan(plan, [first], { shotId: "foreign", music: "import", sfxGain: 0, ducking: false },
    { music: false, sfx: true, video: false, voice: false, subtitle: false });
  expect(next.shots[0]).toMatchObject({ shotId: first, music: "import", sfxGain: 100, ducking: true });
  expect(next.shots[1]).toEqual(plan.shots[1]);
  expect(readEditPlan(JSON.stringify({ ...next, shots: [...next.shots].reverse() }), plan)).toBe(plan);
  expect(() => previewRequest(run, source, next, {})).toThrow("重新导入");
  const file = { name: "private.wav", pcm: btoa("a".repeat(3200)) };
  const data = previewRequest(run, source, next, { music: file, sfx: file });
  expect(data.audio).toEqual({ rightsConfirmed: true, music: file.pcm });
  const signal = new AbortController().signal;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(new Uint8Array([0, 1]), {
    headers: { "Content-Type": "video/mp4", "X-Edit-Sha256": "0".repeat(64) },
  })).mockResolvedValueOnce(new Response(null, { status: 403 })));
  await expect(requestEdit(run, data, signal)).rejects.toThrow("校验失败");
  await expect(validateEdit(run, data, signal)).rejects.toThrow("授权");
});
