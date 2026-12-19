import { describe, expect, it } from "vitest";
import { filmEditPreviewSchema, filmEditShotSchema, type FilmEditShot } from "./film-media";

const shot: FilmEditShot = { shotId: "shot_1", music: "day", sfx: "knock", voiceGain: 100, musicGain: 32, sfxGain: 200,
  ducking: true, pushIn: false, transition: "fade", subtitle: "yellow", voiceDelayMs: 100, musicDelayMs: 100,
  sfxDelayMs: 120, sfxEndMs: 0, subtitleOffsetMs: -100 };
const preview = { runVersion: 1, episodeNo: 1, deliveryId: "00000000-0000-4000-8000-000000000001", aspectRatio: "1:1", shots: [shot] };
const pcm = (bytes: number) => Buffer.alloc(bytes).toString("base64");

describe("film edit input", () => {
  it("allows only bounded, typed, distinct shot edits", () => {
    expect(filmEditPreviewSchema.parse(preview)).toEqual(preview);
    for (const patch of [{ shots: [] }, { shots: [shot, shot] }, { aspectRatio: "3:2" }, { url: "https://example.test" },
      { audio: { rightsConfirmed: true } }, { audio: { rightsConfirmed: true, music: pcm(3200) } }])
      expect(filmEditPreviewSchema.safeParse({ ...preview, ...patch }).success).toBe(false);
    for (const patch of [{ music: "imported" }, { gain: 1 }, { shotId: "../a" }, { audioFile: "/path" }, { transition: "concat" },
      { subtitleOffsetMs: 0.5 }, { musicDelayMs: -1 }, { sfxEndMs: 120 }, { pushIn: 0 }, { voiceGain: 201 }, { sfxGain: -1 }])
      expect(filmEditShotSchema.safeParse({ ...shot, ...patch }).success).toBe(false);
  });
  it("requires exactly the imported tracks, rights and canonical base64 of whole samples", () => {
    const request = { ...preview, shots: [{ ...shot, sfx: "import" }] };
    const parse = (audio: unknown) => filmEditPreviewSchema.safeParse({ ...request, audio }).success;
    expect(parse({ rightsConfirmed: true, sfx: pcm(3200) })).toBe(true);
    expect(parse({ rightsConfirmed: true, sfx: pcm(960000) })).toBe(true);
    for (const sfx of [pcm(3198), pcm(3201), pcm(960002), pcm(3200).slice(1), pcm(3200).replace("A", "-"), pcm(3200).slice(0, -2) + "B="])
      expect(parse({ rightsConfirmed: true, sfx })).toBe(false);
    for (const audio of [undefined, { rightsConfirmed: false, sfx: pcm(3200) }, { rightsConfirmed: true, music: pcm(3200) },
      { rightsConfirmed: true, sfx: pcm(3200), file: "input.mp3" }]) expect(parse(audio)).toBe(false);
  });
});
