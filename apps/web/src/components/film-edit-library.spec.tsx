// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { artifactUrl, episodeCuts, episodeDelivery, workbenchSources } from "../lib/film-auto-workbench";
import { autoMusic, readEditAudio } from "../lib/film-edit-audio";
import { defaults } from "../lib/film-edit-plan";
import { filmFixtureArtifact, filmFixtureMedia, filmFixtureRun } from "./film-production.test-fixtures";
import { FilmEditLibrary } from "./film-edit-library";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function fixture() {
  const run = filmFixtureRun();
  const media = filmFixtureMedia(run);
  const object = { objectKey: "test/edit.mp4", checksumSha256: "f".repeat(64), mimeType: "video/mp4" as const,
    durationMs: 18000, width: 540, height: 960, byteSize: 2400 };
  const artifact = { ...filmFixtureArtifact("postprocess", 711, ""), key: "delivery:1", kind: "delivery",
    content: { episodeNo: 1, object, quality: { status: "PASS" }, subtitleCues: [{ startMs: 6500, endMs: 8300, lineId: "L01" }] } };
  const shot = media.shots[1]!.shot;
  const speech = { ...filmFixtureArtifact("postprocess", 712, ""), key: "speech:L01", kind: "speech",
    content: { ...shot.dialogue[0], shotId: shot.shotId, object: { ...object, mimeType: "audio/wav", durationMs: 1800 } } };
  run.artifacts.push(artifact, speech);
  media.deliveries.push({ episodeNo: 1, artifactId: artifact.id, contentUrl: artifactUrl(run, artifact.id), object, quality: artifact.content.quality });
  const sources = workbenchSources(run);
  const delivery = episodeDelivery(run, sources, media, 1)!;
  const cuts = episodeCuts(media.shots, 1);
  const edits = cuts.map(c => defaults(c.item.shot.shotId));
  return {
    run, sources, cuts, delivery, edits, currentId: shot.shotId, audio: {},
    locks: { video: false, subtitle: false, voice: false, music: false, sfx: false },
    disabled: false, onSeek: vi.fn(), onVoice: vi.fn(), onEdit: vi.fn(), onListen: vi.fn(), onImport: vi.fn(),
  };
}

it("keeps the scene, search, grid and per-shot voice navigation on the episode clock", () => {
  const props = fixture();
  render(<FilmEditLibrary {...props} />);
  expect(autoMusic(props.cuts)).toBe("night");
  fireEvent.change(screen.getByLabelText("选择场次"), { target: { value: "S02" } });
  expect(props.onSeek).toHaveBeenLastCalledWith(12000);
  fireEvent.click(screen.getByLabelText("切换为网格"));
  fireEvent.click(screen.getByLabelText("搜索本集镜头"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "先别打开" } });
  fireEvent.click(screen.getByLabelText("分镜 01 按住信封"));
  expect(props.onSeek).toHaveBeenLastCalledWith(12000);
  fireEvent.click(screen.getByText("配音"));
  fireEvent.click(screen.getByText("这么晚了，会是谁？"));
  expect(props.onSeek).toHaveBeenLastCalledWith(6500);
  expect(screen.getByLabelText("试听配音 这么晚了，会是谁？").getAttribute("src")).toBe(props.sources.speech[0]!.url);
  fireEvent.click(screen.getByText("前往配音工作台"));
  expect(props.onVoice).toHaveBeenCalledOnce();
  expect(props.onEdit).not.toHaveBeenCalled();
});

it("changes only the active shot, disables locked controls and never applies an audition", () => {
  const props = fixture();
  props.locks.sfx = true;
  render(<FilmEditLibrary {...props} />);
  fireEvent.click(screen.getByLabelText("更多操作 来自明天的信"));
  fireEvent.click(within(screen.getByRole("dialog")).getByText("音乐"));
  fireEvent.click(screen.getByLabelText("试听晨光序曲"));
  expect(props.onListen).toHaveBeenCalledWith("day");
  expect(props.onEdit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("晨光序曲"));
  expect(props.onEdit).toHaveBeenLastCalledWith([props.currentId], { music: "day" }, "晨光序曲");
  fireEvent.click(screen.getByText("音效"));
  expect(screen.getByText("雨声").closest("button")?.disabled).toBe(true);
  fireEvent.click(screen.getByText("特效"));
  fireEvent.click(screen.getByText("柔和叠化"));
  expect(props.onEdit).toHaveBeenLastCalledWith([props.currentId], { transition: "dissolve" }, "柔和叠化");
  fireEvent.click(screen.getByLabelText("镜头缓推"));
  expect(props.onEdit).toHaveBeenLastCalledWith([props.currentId], { pushIn: true }, "缓推");
  fireEvent.click(screen.getByText("黄字描边"));
  expect(props.onEdit).toHaveBeenLastCalledWith([props.currentId], { subtitle: "yellow" }, "字幕 · 黄字描边");
});

function mockAudio(samples: Float32Array) {
  const decode = vi.fn(async () => ({ length: samples.length }));
  vi.stubGlobal("OfflineAudioContext", class {
    decodeAudioData = decode;
    createBufferSource() { return { connect() {}, start() {} }; }
    async startRendering() { return { getChannelData: () => samples }; }
  });
  return decode;
}

it("requires rights for each file and imports only local mono PCM with clipping and little-endian bytes", async () => {
  const props = fixture();
  const samples = new Float32Array(1600);
  samples.set([-2, 2, 0, 0.5]);
  const decode = mockAudio(samples);
  render(<FilmEditLibrary {...props} />);
  fireEvent.click(screen.getByText("导入素材"));
  const file = new File(["sample"], "theme.wav");
  const confirm = screen.getByText("确认导入") as HTMLButtonElement;
  fireEvent.change(screen.getByLabelText("选择音频文件"), { target: { files: [file] } });
  expect(confirm.disabled).toBe(true);
  expect(decode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(confirm);
  await waitFor(() => expect(props.onImport).toHaveBeenCalledOnce());
  const [kind, imported] = props.onImport.mock.calls[0]!;
  expect(kind).toBe("music");
  expect(imported.name).toBe("theme.wav");
  const pcm = atob(imported.pcm);
  expect(pcm.length).toBe(3200);
  expect([...pcm.slice(0, 8)].map(c => c.charCodeAt(0))).toEqual([0, 128, 255, 127, 0, 0, 0, 64]);
  expect(props.onEdit).not.toHaveBeenCalled();
});

it("rejects oversized, empty, unlicensed, unsupported and overlength imports", async () => {
  const decode = mockAudio(new Float32Array(16000 * 30 + 1));
  const file = new File(["sample"], "sample.mp3");
  await expect(readEditAudio(file, "sfx", false)).rejects.toThrow("使用权");
  await expect(readEditAudio(new File([], "empty.wav"), "sfx", true)).rejects.toThrow("非空");
  await expect(readEditAudio(new File(["x"], "x.txt"), "sfx", true)).rejects.toThrow("WAV");
  await expect(readEditAudio({ size: 20 * 1024 * 1024 + 1 } as File, "sfx", true)).rejects.toThrow("20 MB");
  expect(decode).not.toHaveBeenCalled();
  await expect(readEditAudio(file, "sfx", true)).rejects.toThrow("30 秒");
});
