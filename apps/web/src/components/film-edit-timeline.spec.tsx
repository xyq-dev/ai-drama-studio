// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { FilmMediaObject } from "@ai-drama/contracts";
import { artifactUrl, episodeCuts, episodeDelivery, workbenchSources } from "../lib/film-auto-workbench";
import { defaults, updatePlan } from "../lib/film-edit-plan";
import { FilmEditTimeline } from "./film-edit-timeline";
import { filmFixtureArtifact, filmFixtureMedia, filmFixtureRun } from "./film-production.test-fixtures";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function fixture() {
  const run = filmFixtureRun();
  const media = filmFixtureMedia(run);
  const object: FilmMediaObject = { objectKey: "test/delivery.mp4", mimeType: "video/mp4", durationMs: 18000, byteSize: 2400,
    width: 540, height: 960, checksumSha256: "e".repeat(64) };
  const file = { ...filmFixtureArtifact("postprocess", 501, ""), key: "delivery:1", kind: "delivery", content: {
    episodeNo: 1, object, quality: { status: "PASS" }, subtitleCues: [{ lineId: "L01", startMs: 6000, endMs: 8000 }],
  } };
  run.artifacts.push(file);
  media.deliveries.push({ artifactId: file.id, episodeNo: 1, contentUrl: artifactUrl(run, file.id), object, quality: file.content.quality });
  const sources = workbenchSources(run);
  const cuts = episodeCuts(media.shots, 1).slice(0, 2);
  const props = {
    cuts, sources, run, delivery: episodeDelivery(run, sources, media, 1)!, currentMs: 7200, onSeek: vi.fn(),
    locks: { video: false, subtitle: false, voice: false, music: false, sfx: false }, disabled: false,
    edits: media.shots.map(({ shot }, i) => ({ ...defaults(shot.shotId), musicGain: 25 + i * 10 })),
    onEdit: vi.fn<ComponentProps<typeof FilmEditTimeline>["onEdit"]>(), onLock: vi.fn(),
    canUndo: true, canRedo: false, onUndo: vi.fn(), onRedo: vi.fn(),
  };
  const view = render(<FilmEditTimeline {...props} />);
  function commit() {
    const [ids, patch] = props.onEdit.mock.calls.at(-1)!;
    props.edits = updatePlan({ shots: props.edits, aspectRatio: "9:16" }, ids, patch, props.locks).shots;
    view.rerender(<FilmEditTimeline {...props} />);
  }
  return { props, commit, show: () => view.rerender(<FilmEditTimeline {...props} />) };
}

const click = (label: string | RegExp) => fireEvent.click(screen.getByLabelText(label));

it("seeks across measured cuts, handles flags, zoom, frame visibility and delegates history", () => {
  const { props, show } = fixture();
  expect(screen.getByText("00:07.20")).toBeTruthy();
  click(/^画面 01/);
  expect(props.onSeek).toHaveBeenLastCalledWith(0);
  click(/^配音 02/);
  expect(props.onSeek).toHaveBeenLastCalledWith(6000);
  click("在播放头添加标记");
  click("定位标记 00:07.20");
  expect(props.onSeek).toHaveBeenLastCalledWith(7200);
  click("移除当前标记");
  expect(screen.queryByLabelText(/定位标记/)).toBeNull();
  fireEvent.change(screen.getByLabelText("定位播放头"), { target: { value: "6001" } });
  expect(props.onSeek).toHaveBeenLastCalledWith(6000);
  click("吸附到镜头和标记");
  fireEvent.change(screen.getByLabelText("定位播放头"), { target: { value: "6012" } });
  expect(props.onSeek).toHaveBeenLastCalledWith(6012);
  click("放大时间轴");
  expect((screen.getByLabelText("时间轴缩放") as HTMLInputElement).value).toBe("1");
  click("适应本场时长");
  expect((screen.getByLabelText("时间轴缩放") as HTMLInputElement).value).toBe("0");
  click("隐藏本场画面缩略图");
  expect(document.querySelector("img")).toBeNull();
  click("显示本场画面缩略图");
  expect(document.querySelectorAll("img")).toHaveLength(2);
  click("撤销"); click("重做");
  expect(props.onUndo).toHaveBeenCalledOnce();
  expect(props.onRedo).not.toHaveBeenCalled();
  props.canRedo = true;
  show();
  click("重做");
  expect(props.onRedo).toHaveBeenCalledOnce();
  expect(props.onEdit).not.toHaveBeenCalled();
});

it("mutes the visible scene only and restores distinct per-shot settings", () => {
  const { props, commit, show } = fixture();
  click("静音本场配乐"); commit();
  expect(props.edits.map(e => e.musicGain)).toEqual([0, 0, 45]);
  click("恢复本场配乐"); commit();
  expect(props.edits.map(e => e.musicGain)).toEqual([25, 35, 45]);
  click("隐藏本场字幕"); commit();
  expect(props.edits.map(e => e.subtitle)).toEqual(["none", "none", "white"]);
  click("锁定配音轨");
  expect(props.onLock).toHaveBeenCalledWith("voice");
  props.locks.voice = true;
  show();
  expect(screen.getByLabelText("静音本场配音").hasAttribute("disabled")).toBe(true);
});

it("trims relative to this shot, adjusts timing, copies a single track and resets without dropping footage", () => {
  const { props, commit, show } = fixture();
  click("在播放头处裁短本镜音效"); commit();
  expect(props.edits[1]!.sfxEndMs).toBe(1200);
  fireEvent.keyDown(screen.getByLabelText(/^音效 02/), { key: "ArrowRight" }); commit();
  expect(props.edits[1]!.sfxDelayMs).toBe(100);
  click("复制音效设置");
  props.currentMs = 500;
  show();
  click("粘贴到当前镜头"); commit();
  expect(props.edits[0]).toMatchObject({ musicGain: 25, sfxDelayMs: 100, sfxEndMs: 1200 });
  click("重置音效设置"); commit();
  expect(props.edits[0]).toMatchObject({ musicGain: 25, sfxDelayMs: 0, sfxEndMs: 0 });
  expect(props.edits[1]!.sfxEndMs).toBe(1200);
  props.locks.sfx = true;
  show();
  expect(screen.getByLabelText("在播放头处裁短本镜音效").hasAttribute("disabled")).toBe(true);
});

it("constrains dialogue to the shot, exposes real time offsets and disables shared ducking when locked", () => {
  const { props, show, commit } = fixture();
  props.locks.music = true;
  show();
  fireEvent.click(screen.getByText("混音台"));
  expect(screen.getByLabelText("配音延迟").getAttribute("max")).toBe("4000");
  expect(screen.getByLabelText("对白期间降低配乐和音效").hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText("配音延迟"), { target: { value: "300" } });
  expect(screen.getByLabelText("字幕相对配音").getAttribute("min")).toBe("-300");
  fireEvent.change(screen.getByLabelText("字幕相对配音"), { target: { value: "-100" } });
  fireEvent.change(screen.getByLabelText("配音音量"), { target: { value: "125" } });
  fireEvent.click(screen.getByText("应用调整")); commit();
  expect(props.edits[1]).toMatchObject({ voiceDelayMs: 300, subtitleOffsetMs: -100, voiceGain: 125 });
  click(/^字幕 02/);
  expect(props.onSeek).toHaveBeenLastCalledWith(6200);
  click(/^配音 02/);
  expect(props.onSeek).toHaveBeenLastCalledWith(6300);
});

it("uses a scene-local shot number, the absolute episode clock and the measured length of a short import", () => {
  const { props } = fixture();
  cleanup();
  const edited = props.edits.map(shot => ({ ...shot, sfx: "import" as const, sfxDelayMs: 100 }));
  render(<FilmEditTimeline {...props} edits={edited} cuts={props.cuts.slice(1)}
    audio={{ sfx: { name: "雨落.wav", pcm: btoa("\0".repeat(16000)) } }} />);
  expect(screen.getByLabelText(/^音效 01 · 雨落.wav .*00:06.10 – 00:06.60$/)).toBeTruthy();
  expect(screen.getByLabelText("在播放头处裁短本镜音效").hasAttribute("disabled")).toBe(true);
  click(/^音效 01/);
  expect(props.onSeek).toHaveBeenLastCalledWith(6100);
});
