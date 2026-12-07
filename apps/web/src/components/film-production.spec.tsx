// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilmVideoUpload } from "@ai-drama/contracts";
import { FilmProductionClient } from "../lib/film-production-client";
import { StudioClient } from "../lib/studio-client";
import { FilmProductionWorkspace } from "./film-production-workspace";
import { FilmShotWorkspace } from "./film-shot-workspace";
import { FilmVideoReturns } from "./film-video-returns";
import { FilmDelivery } from "./film-delivery";
import { readFilmScreenplay } from "../lib/film-screenplay-edit";
import { filmFixtureArtifact, filmFixtureId, filmFixtureMedia, filmFixtureOptions, filmFixtureRun, FILM_TEST_DATE, FILM_TEST_PROJECT } from "./film-production.test-fixtures";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("fetch", vi.fn(async () => json({ enabled: true, authenticated: true, role: "creator", username: "隔离验收" })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

function fixtureClient(config: { empty?: boolean; blocked?: boolean; loseStart?: boolean } = {}) {
  let run = config.empty ? null : filmFixtureRun();
  let starts = 0;
  const writes: Array<{ path: string; body: Record<string, unknown>; key: string | null }> = [];
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path.endsWith("/options")) return json({ ...filmFixtureOptions(), ...(config.blocked ? { enabled: false, executorReady: false, blockers: [{ code: "FILM_EXECUTOR_UNAVAILABLE", message: "图像服务尚未配置。" }] } : {}) });
      if (path === `/api/v1/projects/${FILM_TEST_PROJECT}`) return json({ id: FILM_TEST_PROJECT, title: "雨夜便利店 · 隔离验收示例", version: 1 });
      if (path.endsWith("/media")) return json(filmFixtureMedia(run!));
      return json({ run });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push({ path, body, key: new Headers(init?.headers).get("Idempotency-Key") });
    if (path.endsWith("/film-runs")) {
      starts++;
      if (config.loseStart && starts === 1) throw new TypeError("连接中断，回执未收到");
      run = filmFixtureRun();
      return json({ run });
    }
    if (path.endsWith("/revisions")) {
      const previous = run!.artifacts.find((artifact) => path.includes(artifact.id))!;
      run = { ...run!, rowVersion: run!.rowVersion + 1, artifacts: [...run!.artifacts, { ...previous, id: filmFixtureId(500), revisionNo: 2, current: false, acceptance: "generated", validation: { status: "not_checked", checks: [] }, content: body.content as Record<string, unknown> }] };
      return json({ run });
    }
    return json({ run });
  });
  return { client: new FilmProductionClient(new StudioClient(fetcher)), writes, fetcher };
}

it("shows the real unavailable reason and never starts a task while capability is blocked", async () => {
  const fixture = fixtureClient({ empty: true, blocked: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  await screen.findByText("图像服务尚未配置。");
  expect(screen.getByRole("button", { name: "开始自动制作" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "开始自动制作" }));
  expect(fixture.writes).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "生成视频" })).toBeNull();
  expect(screen.queryByRole("button", { name: "收起侧栏" })).toBeNull();
});

it("recovers an uncertain start with the same body/key and retains the typed setup", async () => {
  const fixture = fixtureClient({ empty: true, loseStart: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  const idea = await screen.findByRole("textbox", { name: "故事想法" });
  fireEvent.change(idea, { target: { value: "一封来自明天的信。" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "10.00" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  const startButton = screen.getByRole("button", { name: "开始自动制作" });
  expect(Array.from((startButton.closest("form") as HTMLFormElement).elements).filter((e) => "checkValidity" in e && !(e as HTMLInputElement).checkValidity()).map((e) => ({ field: e.closest("label")?.textContent, value: (e as HTMLInputElement).value, validation: (e as HTMLInputElement).validationMessage, stepMismatch: (e as HTMLInputElement).validity.stepMismatch }))).toEqual([]);
  fireEvent.submit(startButton.closest("form")!);
  await screen.findByText(/连接中断，回执未收到/);
  expect(screen.getByRole("textbox", { name: "故事想法" }).getAttribute("value") ?? (idea as HTMLTextAreaElement).value).toBe("一封来自明天的信。");
  fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(2));
  await screen.findByText("自动制作任务已受理。");
  expect(fixture.writes[0]?.key).toBe(fixture.writes[1]?.key);
  expect(fixture.writes[0]?.body).toEqual(fixture.writes[1]?.body);
  expect(screen.queryByRole("region", { name: "请求待核实" })).toBeNull();
});

it("saves authoritative scene changes and derived prose in one candidate without implicitly adopting it", async () => {
  const fixture = fixtureClient();
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} initialView="script" />);
  await screen.findByText(/第1集 · 雨夜来信/);
  fireEvent.click(screen.getByRole("button", { name: "编辑正文" }));
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场可拍动作" }), { target: { value: "林晚把信放入口袋，转身面对陈默。" } });
  fireEvent.change(screen.getByRole("textbox", { name: "第 1 场对白 1" }), { target: { value: "我知道你会来。" } });
  fireEvent.click(screen.getByRole("button", { name: "保存新候选" }));
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  await screen.findByRole("button", { name: "采用此版本" });
  const original = readFilmScreenplay(filmFixtureRun().artifacts.find(artifact => artifact.kind === "screenplay")!.content)!;
  const saved = readFilmScreenplay(fixture.writes[0]!.body.content as Record<string, unknown>)!;
  expect(fixture.writes[0]?.body).toMatchObject({ expectedVersion: 8 });
  expect(saved.scenes[0]).toMatchObject({ sceneId: original.scenes[0]!.sceneId, heading: original.scenes[0]!.heading, ending: original.scenes[0]!.ending,
    action: "林晚把信放入口袋，转身面对陈默。", dialogue: [{ lineId: "L01", characterId: "LINWAN", text: "我知道你会来。" }] });
  expect(saved.scenes[1]).toEqual(original.scenes[1]);
  expect(saved.body).toContain("林晚把信放入口袋，转身面对陈默。");
  expect(saved.body).toContain("林晚：我知道你会来。");
  expect(saved.body).not.toContain("这么晚了，会是谁？");
  expect(fixture.writes[0]?.path).toMatch(/\/revisions$/);
  expect(screen.getByRole("button", { name: "采用此版本" }).hasAttribute("disabled")).toBe(true);
});

it("retains a prompt draft after its image changes and blocks copying/saving stale text", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), save = vi.fn(async () => true), regenerate = vi.fn(async () => true), download = vi.fn(async () => {});
  const view = render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={save} onRegenerate={regenerate} onDownload={download} />);
  const input = screen.getByRole("textbox", { name: "视频提示词正文" });
  fireEvent.change(input, { target: { value: "手动编辑，保持人物背影。" } });
  const changed = structuredClone(media);
  changed.shots[0]!.frame!.artifactId = filmFixtureId(600);
  changed.shots[0]!.prompt!.stale = true;
  changed.shots[0]!.state = "stale";
  view.rerender(<FilmShotWorkspace run={{ ...run, rowVersion: 9 }} media={changed} busy={false} onSave={save} onRegenerate={regenerate} onDownload={download} />);
  expect((screen.getByRole("textbox", { name: "视频提示词正文" }) as HTMLTextAreaElement).value).toBe("手动编辑，保持人物背影。");
  expect(screen.getByRole("button", { name: "保存提示词版本" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every((button) => button.hasAttribute("disabled"))).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("separates transfer from validation and queries the same upload on completion retry", async () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), client = new FilmProductionClient();
  const upload: FilmVideoUpload = { id: filmFixtureId(700), runId: run.id, packageArtifactId: media.packages[0]!.artifactId, unitId: media.packages[0]!.manifest.units[0]!.unitId, fileName: "scene-1.mp4", byteSize: 32, receivedBytes: 32, contentType: "video/mp4", state: "UPLOADED", error: null, probe: null, videoArtifactId: null, createdAt: FILM_TEST_DATE, expiresAt: FILM_TEST_DATE };
  const create = vi.spyOn(client, "createVideoUpload").mockResolvedValue({ ...upload, state: "CREATED", receivedBytes: 0 });
  const transfer = vi.spyOn(client, "putVideoObject").mockResolvedValue();
  const complete = vi.spyOn(client, "completeVideoUpload").mockResolvedValueOnce(upload).mockResolvedValueOnce({ ...upload, state: "READY", videoArtifactId: filmFixtureId(701) });
  render(<FilmVideoReturns run={run} media={media} client={client} blocked={false} onRefresh={async () => {}} onDownload={async () => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "上传视频" }));
  expect(within(screen.getByRole("combobox", { name: "覆盖镜头" })).getAllByRole("option")[0]?.textContent).toContain("2 镜");
  const file = new File([new Uint8Array(32)], "scene-1.mp4", { type: "video/mp4" });
  fireEvent.change(screen.getByLabelText("选择回传视频"), { target: { files: [file] } });
  fireEvent.click(screen.getByRole("button", { name: "开始上传" }));
  await screen.findByText("传输完成，待校验");
  expect(screen.getByText("0 / 3 镜已就绪")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "核实视频校验" }));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
  expect(create).toHaveBeenCalledTimes(1);
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(complete.mock.calls[0]).toEqual(complete.mock.calls[1]);
  expect(screen.queryByRole("dialog", { name: "回传镜头视频" })).toBeNull();
});

it("requires separate informed consent for unpriced calls and never silently drops an amount cap", async () => {
  const fixture = fixtureClient({ empty: true });
  render(<FilmProductionWorkspace projectId={FILM_TEST_PROJECT} client={fixture.client} />);
  fireEvent.change(await screen.findByRole("textbox", { name: "故事想法" }), { target: { value: "一封来自明天的信。" } });
  expect((screen.getByRole("combobox", { name: "费用控制方式" }) as HTMLSelectElement).value).toBe("amount");
  fireEvent.change(screen.getByRole("spinbutton", { name: "费用上限" }), { target: { value: "12.00" } });
  fireEvent.change(screen.getByRole("combobox", { name: "费用控制方式" }), { target: { value: "calls" } });
  expect((screen.getByRole("checkbox", { name: /我同意按调用次数执行/ }) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  await screen.findByText("请明确确认按调用次数执行，费用未知且本次不设金额上限。");
  expect(fixture.writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("checkbox", { name: /我同意按调用次数执行/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /我确认上述范围/ }));
  fireEvent.submit(screen.getByRole("button", { name: "开始自动制作" }).closest("form")!);
  await waitFor(() => expect(fixture.writes).toHaveLength(1));
  expect(fixture.writes[0]?.body.policy).toMatchObject({ allowUnpricedCalls: true, maxCalls: 40 });
  expect(fixture.writes[0]?.body.policy).not.toHaveProperty("maximumAmount");
});

it("traps upload dialog focus and returns it to the opener on Escape", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run);
  render(<FilmVideoReturns run={run} media={media} client={new FilmProductionClient()} blocked={false} onRefresh={async () => {}} onDownload={async () => {}} />);
  const opener = screen.getByRole("button", { name: "上传视频" });
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog", { name: "回传镜头视频" });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "关闭上传窗口" }));
  fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(within(dialog).getByLabelText("选择回传视频"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(opener.closest("[inert]")).toBeNull();
});

it("previews an unadopted frame without offering the old frame's prompt or export", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), shot = media.shots[0]!;
  const original = { ...filmFixtureArtifact("cinedance", 100, ""), kind: "frame", key: `frame:${shot.shot.shotId}`, content: { object: shot.frame!.object } };
  const candidate = { ...original, id: filmFixtureId(800), revisionNo: 2, current: false, acceptance: "validated" as const };
  run.artifacts.push(original, candidate);
  const accept = vi.fn(async () => true);
  render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={async () => true} onRegenerate={async () => true} onDownload={async () => {}} onAccept={accept} />);
  fireEvent.change(screen.getByRole("combobox", { name: "分镜图版本" }), { target: { value: candidate.id } });
  expect(screen.getByRole("img", { name: "镜头 1 的分镜图候选" }).getAttribute("src")).toContain(candidate.id);
  expect(screen.queryByRole("button", { name: "复制视频提示词" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "下载本场制作包" }).every((button) => button.hasAttribute("disabled"))).toBe(true);
  expect(original.current).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "采用这张分镜图" }));
  expect(accept).toHaveBeenCalledWith(candidate);
});

it("offers explicit adoption for a prompt candidate bound to the current frame", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), shot = media.shots[0]!;
  const candidate = { ...filmFixtureArtifact("cinedance", 810, ""), kind: "video_prompt", key: `video_prompt:${shot.shot.shotId}`, current: false, acceptance: "validated" as const, content: { ...shot.prompt!.value, text: "新的人工候选提示词" } };
  run.artifacts.push(candidate); const accept = vi.fn(async () => true);
  render(<FilmShotWorkspace run={run} media={media} busy={false} onSave={async () => true} onRegenerate={async () => true} onDownload={async () => {}} onAccept={accept} />);
  fireEvent.click(screen.getByRole("button", { name: "采用提示词候选" }));
  expect(accept).toHaveBeenCalledWith(candidate);
});

it("keeps a failed quality candidate playable and identifies the measured interval", () => {
  const run = filmFixtureRun(), media = filmFixtureMedia(run), id = filmFixtureId(820);
  media.deliveries.push({ artifactId: id, episodeNo: 1, contentUrl: `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${id}/content`, object: { objectKey: "fixture/delivery.mp4", checksumSha256: "0".repeat(64), byteSize: 200, mimeType: "video/mp4", durationMs: 12000, width: 540, height: 960 }, quality: { status: "FAIL", findings: [{ code: "BLACK", startMs: 1000, endMs: 1800 }] } });
  render(<FilmDelivery run={run} media={media} />);
  expect(screen.getByLabelText("第 1 集候选成片").tagName).toBe("VIDEO");
  expect(screen.getByText("需要人工复核")).toBeTruthy();
  expect(screen.getByText("黑场")).toBeTruthy();
  expect(screen.getByText("1.0–1.8 秒")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /发布/ })).toBeNull();
});
