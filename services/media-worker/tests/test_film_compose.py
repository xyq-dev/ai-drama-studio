"""Controlled long-timeline bounds plus a small real-codec subtitle alignment regression."""
import json
import shutil
import subprocess
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

from media_worker import film_compose, film_soundtrack
from media_worker.compose_cli import ComposeFailure


class FilmShotLimitTests(unittest.TestCase):
    def render_count(self, count: int, shot_ms: int = 1000, final_padding_ms: int = 0, short_picture_stage: str | None = None) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "input.mp4").write_bytes(b"offline probe fixture")
            shots = [{"shotId": f"s{i}", "videoFile": "input.mp4", "startMs": 0, "endMs": shot_ms, "speech": []}
                     for i in range(count)]
            (root / "plan.json").write_text(json.dumps({"audioPolicy": "preserve-original", "aspectRatio": "9:16", "shots": shots}), "utf-8")
            output = root / "delivery.mp4"
            commands: list[list[str]] = []

            def probe(path: Path) -> dict:
                measured_ms = count * shot_ms + final_padding_ms if path == output else shot_ms
                return {"format": {"duration": measured_ms / 1000},
                        "streams": [{"codec_type": "video"}, {"codec_type": "audio"}]}

            def run(command: list[str], timeout: int = 300) -> None:
                commands.append(command)
                if command[-1] != "-":
                    Path(command[-1]).write_bytes(b"offline rendered fixture")

            def video_timeline(path: Path) -> list[tuple[Fraction, Fraction]]:
                measured_ms = count * shot_ms + final_padding_ms if path == output else shot_ms
                if short_picture_stage == "segment" and path.name.startswith("render-") or short_picture_stage == "final" and path == output:
                    measured_ms = 1000
                return [(Fraction(0), Fraction(measured_ms))]

            with patch.object(film_compose, "probe", side_effect=probe), patch.object(film_compose, "run", side_effect=run), \
                    patch.object(film_compose, "video_timeline_ms", side_effect=video_timeline), \
                    patch.object(film_compose, "concat_video_offsets_ms", return_value=[Fraction(i * shot_ms + final_padding_ms) for i in range(count)]), \
                    patch.object(film_compose, "check_episode", return_value={"status": "PASS", "findings": []}):
                result = film_compose.render(root, output)
            self.assertTrue(result["ok"])
            self.assertEqual(result["durationMs"], count * shot_ms + final_padding_ms)
            self.assertEqual((root / "concat.txt").read_text("utf-8").splitlines(),
                             [f"file 'render-{i:03d}.mp4'" for i in range(count)])
            # Every accepted shot reaches rendering once, followed by concat and complete decode.
            self.assertEqual(len(commands), count + 2)
            self.assertEqual([Path(command[-1]).name for command in commands[:count]],
                             [f"render-{i:03d}.mp4" for i in range(count)])
            self.assertEqual(commands[-1][-3:], ["-f", "null", "-"])

    def test_more_than_old_hundred_shot_limit_reaches_complete_render(self) -> None:
        self.render_count(101)

    def test_contract_maximum_reaches_complete_render(self) -> None:
        self.render_count(500)

    def test_exact_ten_minute_plan_reaches_complete_render(self) -> None:
        self.render_count(10, 60_000)

    def test_ten_minute_plan_preserves_existing_output_rounding_tolerance(self) -> None:
        # Real 10 x 60s H.264/AAC concat-copy measured 600.021333s in the offline reproduction.
        self.render_count(10, 60_000, final_padding_ms=21)

    def test_container_padding_above_existing_tolerance_is_refused(self) -> None:
        with self.assertRaises(ComposeFailure):
            self.render_count(10, 60_000, final_padding_ms=401)

    def test_segment_and_final_picture_coverage_cannot_be_masked_by_container_duration(self) -> None:
        for stage in ["segment", "final"]:
            with self.subTest(stage=stage), self.assertRaises(ComposeFailure) as failure:
                self.render_count(1, 15_000, short_picture_stage=stage)
            self.assertEqual(failure.exception.code, "FILM_VIDEO_COVERAGE_INVALID")

    def test_eleven_minute_plan_cannot_produce_a_delivery(self) -> None:
        with self.assertRaises(ComposeFailure) as failure:
            self.render_count(11, 60_000)
        self.assertEqual(failure.exception.code, "FILM_COMPOSE_DURATION_LIMIT")

    def reject_count(self, count: int) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "plan.json").write_text(json.dumps({"audioPolicy": "preserve-original", "aspectRatio": "9:16", "shots": [{}] * count}), "utf-8")
            with patch.object(film_compose, "probe") as probe, patch.object(film_compose, "run") as run:
                with self.assertRaises(ComposeFailure) as failure:
                    film_compose.render(root, root / "delivery.mp4")
                self.assertEqual(failure.exception.code, "FILM_COMPOSE_PLAN_INVALID")
                probe.assert_not_called()
                run.assert_not_called()

    def test_above_contract_maximum_is_refused_before_media_work(self) -> None:
        self.reject_count(501)

    def test_empty_plan_is_refused_before_media_work(self) -> None:
        self.reject_count(0)


class FilmSubtitleTimelineTests(unittest.TestCase):
    def render_timeline(self, segment_seconds: str, final_seconds: str, joined_start_pts: int = 0,
                        voice_seconds: str = "0.200375", final_video_seconds: str | None = None,
                        audio_policy: str = "replace-dialogue") -> tuple[dict, list[list[str]], str]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "input.mp4").write_bytes(b"controlled video")
            (root / "voice.wav").write_bytes(b"controlled PCM")
            shots = [{"shotId": f"shot{i}", "videoFile": "input.mp4", "startMs": 0, "endMs": 1050,
                      "speech": [{"file": "voice.wav", "durationMs": round(Fraction(voice_seconds) * 1000),
                                  "lineId": f"line{i}-{line}", "text": "Keep the complete dialogue."} for line in range(2)] if audio_policy == "replace-dialogue" else []}
                     for i in range(100)]
            (root / "plan.json").write_text(json.dumps({"audioPolicy": audio_policy, "aspectRatio": "9:16", "shots": shots}), "utf-8")
            output = root / "delivery.mp4"
            commands: list[list[str]] = []

            def probe(path: Path) -> dict:
                if path.name == "voice.wav":
                    return {"format": {"duration": voice_seconds}, "streams": [{"codec_type": "audio", "codec_name": "pcm_s16le"}]}
                seconds = final_seconds if path == output else "2" if path.name == "input.mp4" else segment_seconds
                return {"format": {"duration": seconds}, "streams": [
                    {"codec_type": "video", "start_pts": joined_start_pts if path.name == "joined.mp4" else 0, "time_base": "1/12800"},
                    {"codec_type": "audio"}]}

            def run(command: list[str], timeout: int = 300) -> None:
                commands.append(command)
                if command[-1] != "-":
                    Path(command[-1]).write_bytes(b"controlled encoded output")

            # Concat packet origins are independent evidence; do not derive subtitle offsets from rounded ms.
            step = Fraction(segment_seconds) * 1000000
            self.assertEqual(step.denominator, 1)
            packets = [{"pts": int(index * step) + relative,
                        "tags": {"lavf.concatdec.start_time": str(int(index * step))}}
                       for index in range(100) for relative in [40000, 0]]  # Decode order need not be presentation order.
            measured = subprocess.CompletedProcess([], 0, json.dumps({"streams": [{"time_base": "1/1000000"}], "packets": packets}).encode(), b"")
            def video_timeline(path: Path) -> list[tuple[Fraction, Fraction]]:
                seconds = (final_video_seconds or final_seconds) if path == output else "2" if path.name == "input.mp4" else segment_seconds
                return [(Fraction(0), Fraction(seconds) * 1000)]

            with patch.object(film_compose, "probe", side_effect=probe), patch.object(film_compose, "run", side_effect=run), \
                    patch.object(film_compose, "video_timeline_ms", side_effect=video_timeline), \
                    patch.object(film_compose, "_run_tool", return_value=measured) as timeline_probe, \
                    patch.object(film_compose, "check_episode", return_value={"status": "PASS", "findings": []}):
                result = film_compose.render(root, output)
            timeline_probe.assert_called_once()
            self.assertEqual(timeline_probe.call_args.args[1], 30)
            self.assertIn("-segment_time_metadata", timeline_probe.call_args.args[0])
            return result, commands, (root / "subtitles.vtt").read_text("utf-8")

    def test_hundred_1050ms_shots_use_actual_1080ms_packet_timeline(self) -> None:
        result, commands, captions = self.render_timeline("1.080000", "108")
        self.assertEqual(result["durationMs"], 108000)
        self.assertEqual(len(result["subtitles"]), 200)
        self.assertEqual(result["subtitles"][-2]["startMs"], 106920)
        self.assertEqual(result["subtitles"][-1]["endMs"], 107321)
        self.assertIn("00:01:46.920 -->", captions)
        self.assertEqual(len(commands), 103)  # 100 simulated segments, concat, burn-in, full decode.
        audio_filter = commands[0][commands[0].index("-filter_complex") + 1]
        self.assertIn("adelay=9618S|9618S", audio_filter)  # 200.375ms at 48kHz; no per-line millisecond rounding.

    def test_fractional_segment_times_and_one_mux_shift_do_not_accumulate_rounding_error(self) -> None:
        result, _, captions = self.render_timeline("1.080375", "108.08", joined_start_pts=269)
        self.assertEqual(result["durationMs"], 108080)
        self.assertEqual(result["subtitles"][0]["startMs"], 21)
        self.assertEqual(result["subtitles"][-2]["startMs"], 106978)
        self.assertEqual(result["subtitles"][-1]["endMs"], 107379)
        self.assertIn("00:01:46.978 -->", captions)

    def test_original_audio_uses_the_measured_picture_endpoint_even_without_subtitles(self) -> None:
        result, _, captions = self.render_timeline("1.08", "108", audio_policy="preserve-original")
        self.assertEqual(result["durationMs"], 108000)
        self.assertEqual(result["subtitles"], [])
        self.assertNotIn("-->", captions)

    def test_cumulative_encoding_tolerance_cannot_cover_a_short_final_video_track(self) -> None:
        for policy in ["replace-dialogue", "preserve-original"]:
            with self.subTest(policy=policy), self.assertRaises(ComposeFailure) as failure:
                # Container +3s and picture -1s both fit the old 4s plan tolerance; actual video must reach 108s.
                self.render_timeline("1.08", "108", final_video_seconds="104", audio_policy=policy)
            self.assertEqual(failure.exception.code, "FILM_VIDEO_COVERAGE_INVALID")

    def test_real_speech_fraction_beyond_the_shot_is_rejected_without_truncation(self) -> None:
        with self.assertRaises(ComposeFailure) as failure:
            self.render_timeline("1.08", "108", voice_seconds="1.050375")
        self.assertEqual(failure.exception.code, "FILM_DIALOGUE_TOO_LONG")

    def test_existing_per_segment_tolerance_is_not_widened(self) -> None:
        with self.assertRaises(ComposeFailure) as failure:
            self.render_timeline("1.131", "113.1")
        self.assertEqual(failure.exception.code, "FILM_COMPOSE_TIMING_INVALID")

    def test_decimal_duration_limit_accepts_exact_boundary_and_rejects_one_microsecond_more(self) -> None:
        self.assertEqual(film_compose.duration({"format": {"duration": "600.4"}}, 600.4), Fraction("600.4"))
        with self.assertRaises(ComposeFailure) as failure:
            film_compose.duration({"format": {"duration": "600.400001"}}, 600.4)
        self.assertEqual(failure.exception.code, "FILM_MEDIA_DURATION_INVALID")


class FilmVideoCoverageTests(unittest.TestCase):
    def test_decoded_presentation_intervals_sort_b_frames_and_keep_fractional_precision(self) -> None:
        data = {"streams": [{"time_base": "1/48000"}], "frames": [
            {"best_effort_timestamp": 3840, "duration": 1920},
            {"best_effort_timestamp": 0, "pkt_duration": 1920},
            {"best_effort_timestamp": 1920, "duration": 1920},
        ]}
        measured = subprocess.CompletedProcess([], 0, json.dumps(data).encode(), b"")
        with patch.object(film_compose, "_run_tool", return_value=measured) as called:
            timeline = film_compose.video_timeline_ms(Path("controlled.mp4"))
        self.assertEqual(timeline, [(Fraction(0), Fraction(40)), (Fraction(40), Fraction(80)), (Fraction(80), Fraction(120))])
        film_compose.require_video_coverage(timeline, 0, 120, 40, exact=True)
        self.assertIn("-show_frames", called.call_args.args[0])

    def test_internal_gaps_do_not_borrow_the_larger_output_endpoint_tolerance(self) -> None:
        with self.assertRaises(ComposeFailure) as failure:
            film_compose.require_video_coverage([(Fraction(0), Fraction(1000)), (Fraction(14000), Fraction(15000))], 0, 15000, 1000, exact=True)
        self.assertEqual(failure.exception.code, "FILM_VIDEO_COVERAGE_INVALID")
        film_compose.require_video_coverage([(Fraction(0), Fraction(1000)), (Fraction(1040), Fraction(15000))], 0, 15000, 40)

    def test_required_source_window_has_the_original_forty_millisecond_margin(self) -> None:
        film_compose.require_video_coverage([(Fraction(0), Fraction(14960))], 0, 15000, 40)
        with self.assertRaises(ComposeFailure) as failure:
            film_compose.require_video_coverage([(Fraction(0), Fraction("14959.999"))], 0, 15000, 40)
        self.assertEqual(failure.exception.code, "FILM_VIDEO_COVERAGE_INVALID")


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
class FilmRealSubtitleTimelineTests(unittest.TestCase):
    def test_real_picture_shortfall_and_internal_gap_are_rejected_before_rendering(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for label, seconds, gap in [("short", "1", False), ("near-short", "14.8", False), ("gap", "15", True), ("normal", "15", False)]:
                work = root / label
                work.mkdir()
                command = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=c=blue:s=90x160:r=25:d={seconds}",
                           "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=15"]
                if gap:
                    command.extend(["-vf", "select=lt(t\\,0.5)+gte(t\\,14.5)", "-fps_mode", "vfr"])
                command.extend(["-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", str(work / "input.mp4")])
                subprocess.run(command, check=True, capture_output=True, timeout=60)
                self.assertEqual(film_compose.duration(film_compose.probe(work / "input.mp4")), Fraction(15))
                for policy in ["replace-dialogue", "preserve-original"]:
                    with self.subTest(label=label, policy=policy):
                        (work / "plan.json").write_text(json.dumps({"audioPolicy": policy, "aspectRatio": "9:16", "shots": [
                            {"shotId": "s1", "videoFile": "input.mp4", "startMs": 0, "endMs": 15000, "speech": []}]}), "utf-8")
                        if label == "normal":
                            film_compose.require_video_coverage(film_compose.video_timeline_ms(work / "input.mp4"), 0, 15000, 40)
                            continue
                        with self.assertRaises(ComposeFailure) as failure:
                            film_compose.render(work, work / "delivery.mp4")
                        self.assertEqual(failure.exception.code, "FILM_VIDEO_COVERAGE_INVALID")
                        self.assertFalse((work / "render-000.mp4").exists())
                        self.assertFalse((work / "delivery.mp4").exists())

    def test_two_real_fractional_frame_shots_align_with_final_video_and_preserve_original_has_no_captions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def command(args: list[str]) -> bytes:
                return subprocess.run(args, check=True, capture_output=True, timeout=60).stdout

            command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=90x160:r=24:d=2",
                     "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-threads", "1",
                     "-pix_fmt", "yuv420p", "-c:a", "aac", str(root / "input.mp4")])
            command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.200375",
                     "-c:a", "pcm_s16le", str(root / "voice.wav")])
            speech_ms = film_compose.duration(film_compose.probe(root / "voice.wav")) * 1000
            self.assertEqual(speech_ms, Fraction("200.375"))
            for policy in ["replace-dialogue", "preserve-original"]:
                with self.subTest(policy=policy):
                    work = root / policy
                    work.mkdir()
                    shutil.copyfile(root / "input.mp4", work / "input.mp4")
                    shutil.copyfile(root / "voice.wav", work / "voice.wav")
                    shots = [{"shotId": f"s{index}", "videoFile": "input.mp4", "startMs": 0, "endMs": 1050,
                              "speech": [{"file": "voice.wav", "durationMs": 200, "lineId": f"l{index}", "text": "Complete dialogue."}]
                              if policy == "replace-dialogue" else []} for index in range(2)]
                    (work / "plan.json").write_text(json.dumps({"audioPolicy": policy, "aspectRatio": "9:16", "shots": shots}), "utf-8")
                    result = film_compose.render(work, work / "delivery.mp4")
                    final = film_compose.probe(work / "delivery.mp4")
                    self.assertTrue(result["decoded"])
                    self.assertEqual(result["durationMs"], round(film_compose.duration(final) * 1000))
                    self.assertLessEqual(abs(result["durationMs"] - 2100), 100)
                    self.assertEqual(film_compose.duration(film_compose.probe(work / "render-000.mp4")), Fraction("1.08"))
                    captions = (work / "subtitles.vtt").read_text("utf-8")
                    if policy == "preserve-original":
                        self.assertEqual(result["subtitles"], [])
                        self.assertNotIn("-->", captions)
                        self.assertTrue(any(s["codec_type"] == "audio" for s in final["streams"]))
                        continue
                    pts = json.loads(command(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time",
                                              "-of", "json", str(work / "delivery.mp4")]))["packets"]
                    presented = sorted(Fraction(packet["pts_time"]) * 1000 for packet in pts)
                    first_frames = int(next(s for s in film_compose.probe(work / "render-000.mp4")["streams"] if s["codec_type"] == "video")["nb_frames"])
                    cues = result["subtitles"]
                    self.assertEqual(len(cues), 2)
                    self.assertEqual(cues[1]["startMs"] - cues[0]["startMs"], 1080)
                    for cue, frame_pts in zip(cues, [presented[0], presented[first_frames]]):
                        # Burn-in re-encoding may quantize the single AAC origin to the next 25fps frame.
                        self.assertLessEqual(abs(cue["startMs"] - frame_pts), 40)
                        self.assertLessEqual(abs(cue["endMs"] - cue["startMs"] - speech_ms), 1)
                        self.assertLessEqual(cue["endMs"], result["durationMs"])
                        self.assertIn(film_compose.vtt_time(cue["startMs"]), captions)


class FilmSoundtrackTests(unittest.TestCase):
    def test_automatic_mode_rejects_wrong_policy_and_unmatched_lines_before_render(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = {"autoSoundtrack": True, "audioPolicy": "replace-dialogue", "aspectRatio": "9:16",
                    "shots": [{"expectedLineIds": ["line-A"], "speech": []}]}
            for options, code in [
                ({"autoSoundtrack": "true"}, "FILM_SOUNDTRACK_INVALID"),
                ({"audioPolicy": "preserve-original"}, "FILM_SOUNDTRACK_INVALID"),
                ({}, "FILM_SPEECH_MISSING"),
                ({"shots": [{"expectedLineIds": ["line-A"], "speech": [{"lineId": "line-B"}]}]}, "FILM_SPEECH_MISSING"),
            ]:
                (root / "plan.json").write_text(json.dumps({**plan, **options}), "utf-8")
                with self.subTest(options=options), self.assertRaises(ComposeFailure) as failure:
                    film_compose.render(root, root / "delivery.mp4")
                self.assertEqual(failure.exception.code, code)
                self.assertFalse((root / "film-score.wav").exists())

    @staticmethod
    def ffmpeg(*args: str) -> bytes:
        return subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], capture_output=True, check=True, timeout=60).stdout

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
    def test_score_does_not_hide_a_silent_line_after_an_audible_line(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.ffmpeg("-f", "lavfi", "-i", "color=c=blue:s=90x160:r=25:d=2", "-c:v", "libx264", "-threads", "1", str(root / "v.mp4"))
            self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=1200:duration=0.5", "-c:a", "pcm_s16le", str(root / "a.wav"))
            self.ffmpeg("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.5", "-c:a", "pcm_s16le", str(root / "b.wav"))
            speech = [{"file": key + ".wav", "lineId": key, "durationMs": 500, "text": key} for key in ("a", "b")]
            plan = {"autoSoundtrack": True, "audioPolicy": "replace-dialogue", "aspectRatio": "9:16", "shots": [
                {"videoFile": "v.mp4", "startMs": 0, "endMs": 2000, "expectedLineIds": ["a", "b"], "speech": speech}]}
            (root / "plan.json").write_text(json.dumps(plan), "utf-8")
            with self.assertRaises(ComposeFailure) as failure:
                film_compose.render(root, root / "delivery.mp4")
            self.assertEqual(failure.exception.code, "FILM_SPEECH_SILENT")
            self.assertFalse((root / "render-000.mp4").exists())
            self.assertFalse((root / "delivery.mp4").exists())

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
    def test_score_ducks_during_measured_dialogue_and_survives_an_episode_without_lines(self) -> None:
        from array import array
        with tempfile.TemporaryDirectory() as directory:
            for voiced in (True, False):
                with self.subTest(voiced=voiced):
                    root = Path(directory) / str(voiced)
                    root.mkdir()
                    self.ffmpeg("-f", "lavfi", "-i", "color=c=blue:s=90x160:r=25:d=2", "-c:v", "libx264", "-threads", "1", str(root / "v.mp4"))
                    speech = []
                    if voiced:
                        self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=3000:duration=1:sample_rate=48000", "-c:a", "pcm_s16le", str(root / "a.wav"))
                        speech.append({"file": "a.wav", "lineId": "a", "durationMs": 1000, "text": "末班车到了。"})
                    plan = {"autoSoundtrack": True, "audioPolicy": "replace-dialogue", "aspectRatio": "9:16", "shots": [
                        {"videoFile": "v.mp4", "startMs": 0, "endMs": 1600, "expectedLineIds": [], "speech": [], "soundHint": "风吹林梢"},
                        {"videoFile": "v.mp4", "startMs": 0, "endMs": 2000, "expectedLineIds": ["a"] if voiced else [],
                         "speech": speech, "soundHint": "雨夜候车室"}]}
                    (root / "plan.json").write_text(json.dumps(plan), "utf-8")
                    output = root / "delivery.mp4"
                    result = film_compose.render(root, output)
                    self.assertTrue(result["decoded"])
                    self.assertLess(abs(result["durationMs"] - 3600), 100)
                    self.assertEqual(result["quality"]["status"], "PASS")
                    self.assertEqual(len(result["subtitles"]), int(voiced))
                    if voiced:
                        cue = result["subtitles"][0]
                        self.assertLessEqual(abs(cue["startMs"] - 1600), 40)
                        self.assertEqual(cue["endMs"] - cue["startMs"], 1000)
                        # A second AAC priming interval at a cut can drift against the captions even
                        # when ffprobe reports a correct total duration. Check actual decoded samples.
                        tone = array("h", self.ffmpeg("-i", str(output), "-vn", "-ac", "1", "-ar", "48000",
                                                      "-af", "bandpass=f=3000:width_type=h:w=250", "-f", "s16le", "-"))
                        onset_ms = next(i for i in range(len(tone) // 48)
                                        if sum(x * x for x in tone[i * 48:(i + 1) * 48]) > 48 * 1_000_000)
                        self.assertLessEqual(abs(onset_ms - cue["startMs"]), 6)
                    # Measure the very same passage with and without speech. Keep the 3 kHz test line
                    # out of the music band, and isolate it separately to check it made it to the MP4.
                    def power(band: str) -> float:
                        pcm = array("h", self.ffmpeg("-ss", "1.75", "-i", str(output), "-t", "0.7", "-vn", "-ac", "1",
                                                      "-af", band, "-f", "s16le", "-"))
                        self.assertGreater(len(pcm), 32000)
                        return sum(x*x for x in pcm) / len(pcm)
                    low = power("lowpass=f=350,lowpass=f=350")
                    high = power("bandpass=f=3000:width_type=h:w=100")
                    if voiced:
                        ducked, voice = low, high
                    else:
                        self.assertGreater(low, ducked * 10)
                        self.assertGreater(voice, high * 20)
                        self.assertGreater(voice, 1_000_000)


class FilmEditTests(unittest.TestCase):
    ffmpeg = staticmethod(FilmSoundtrackTests.ffmpeg)

    def test_invalid_controls_fail_before_media_access(self) -> None:
        bad_inputs = [None, [], {"voiceGain": True}, {"sfxGain": -1}, {"musicGain": 201}, {"ducking": 0},
                      {"pushIn": 1}, {"sfx": "pink,volume=20"}, {"music": "elsewhere.wav"}, {"subtitle": "red"},
                      {"transition": "zoom"}, {"voiceDelayMs": 2.5}, {"path": "input.mp4"}]
        bad_timing = [{"voiceDelayMs": 1000}, {"sfxDelayMs": -1}, {"musicDelayMs": 1000}, {"sfxEndMs": 1001},
                      {"sfxDelayMs": 200, "sfxEndMs": 200}, {"subtitleOffsetMs": -1000}]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for controls in bad_inputs + bad_timing + [{}]:
                shot = {"startMs": 0, "endMs": 1000, "edit": controls}
                plan = {"audioPolicy": "replace-dialogue", "autoSoundtrack": controls != {}, "aspectRatio": "1:1", "shots": [shot]}
                (root / "plan.json").write_text(json.dumps(plan), "utf-8")
                with self.subTest(edit=controls), self.assertRaises(ComposeFailure) as caught:
                    film_compose.render(root, root / "out.mp4")
                self.assertEqual(caught.exception.code, "FILM_EDIT_TIMING_INVALID" if controls in bad_timing else "FILM_EDIT_INVALID")

    def test_imported_pcm_must_be_local_bounded_and_sample_aligned(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for music, limit in [(True, 120), (False, 30)]:
                path = root / ("import-music.pcm" if music else "import-sfx.pcm")
                for size in (None, 3198, 3201, 32000 * limit + 2):
                    if size:
                        with path.open("wb") as pcm:
                            pcm.truncate(size)
                    with self.subTest(music=music, size=size), self.assertRaises(ComposeFailure) as failure:
                        film_soundtrack.imported_pcm([], root, music=music)
                    self.assertEqual(failure.exception.code, "FILM_EDIT_AUDIO_INVALID")
                path.unlink()
                path.symlink_to(root / "other.pcm")
                (root / "other.pcm").write_bytes(bytes(3200))
                with self.assertRaises(ComposeFailure):
                    film_soundtrack.imported_pcm([], root, music=music)

    def test_automatic_selection_preserves_original_unedited_ambience(self) -> None:
        self.assertEqual(film_soundtrack.choose_sfx({"soundHint": "雨中急刹车"}), "rain")
        for hint, choice in [("脚步声", "steps"), ("雨中急刹车", "brake"), ("敲门", "knock"),
                             ("风声", "wind"), ("车流", "traffic"), ("波浪", "water"), ("", "room")]:
            self.assertEqual(film_soundtrack.choose_sfx({"soundHint": hint, "edit": {}}), choice)
        self.assertEqual(film_soundtrack.choose_music([{"soundHint": "白天"}]), "day")
        self.assertEqual(film_soundtrack.choose_music([{"soundHint": "白天"}, {"soundHint": "夜"}]), "night")

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
    def test_action_effects_decode_to_audible_samples(self) -> None:
        for effect in ("knock", "brake", "steps"):
            with self.subTest(effect=effect):
                source = film_soundtrack.effect_source(effect, 0.5, 17)
                pcm = self.ffmpeg("-f", "lavfi", "-i", source, "-f", "s16le", "-")
                self.assertEqual(len(pcm), 48000)
                self.assertNotEqual(pcm, bytes(len(pcm)))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
    def test_ducking_follows_delayed_speech_and_respects_muting(self) -> None:
        from array import array
        for enabled, voice_gain in ((True, 100), (False, 100), (True, 0)):
            shot = {"edit": {"voiceDelayMs": 600, "ducking": enabled, "voiceGain": voice_gain}}
            gain = film_soundtrack.ducking_gain([shot], 0, 2, Fraction(1200))
            pcm = array("h", self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=48000",
                                          "-af", f"volume='{gain}':eval=frame", "-f", "s16le", "-"))
            before, during, after = [max(pcm[i * 48:(i + 100) * 48]) for i in (200, 800, 1700)]
            self.assertAlmostEqual(before / after, 1, delta=0.01)
            self.assertAlmostEqual(during / before, 0.18 if enabled and voice_gain else 1, delta=0.01)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
    def test_edits_reject_overrunning_actual_speech_and_captions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.ffmpeg("-f", "lavfi", "-i", "color=c=blue:s=90x160:r=25:d=1", "-c:v", "libx264", "-threads", "1", str(root / "v.mp4"))
            self.ffmpeg("-f", "lavfi", "-i", "sine=sample_rate=48000:duration=0.500375", "-c:a", "pcm_s16le", str(root / "a.wav"))
            for edit, code in [({"voiceDelayMs": 500, "voiceGain": 0, "subtitle": "none"}, "FILM_DIALOGUE_TOO_LONG"),
                               ({"voiceDelayMs": 300, "subtitleOffsetMs": 200}, "FILM_EDIT_TIMING_INVALID"),
                               ({"voiceDelayMs": 200, "subtitleOffsetMs": -201}, "FILM_EDIT_TIMING_INVALID")]:
                shot = {"videoFile": "v.mp4", "startMs": 0, "endMs": 1000, "edit": edit,
                        "speech": [{"lineId": "a", "file": "a.wav", "text": "A", "durationMs": 500}]}
                plan = {"autoSoundtrack": True, "audioPolicy": "replace-dialogue", "aspectRatio": "9:16", "shots": [shot]}
                (root / "plan.json").write_text(json.dumps(plan), "utf-8")
                with self.subTest(edit=edit), self.assertRaises(ComposeFailure) as caught:
                    film_compose.render(root, root / "out.mp4")
                self.assertEqual(caught.exception.code, code)
                self.assertFalse((root / "render-000.mov").exists())

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
    def test_real_edit_preserves_picture_and_dialogue_with_delayed_raw_tracks(self) -> None:
        from array import array
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for color in ("red", "blue"):
                self.ffmpeg("-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=25:d=1.6,drawbox=w=6:h=ih:c=white:t=fill",
                            "-c:v", "libx264", "-threads", "1", str(root / f"{color}.mp4"))
            self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=2500:sample_rate=48000:duration=0.5", "-c:a", "pcm_s16le", str(root / "a.wav"))
            # Alternating 200 ms sound / 200 ms quiet provides an observable loop phase at the cut.
            self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=0.2,apad=whole_dur=0.4",
                        "-f", "s16le", str(root / "import-music.pcm"))
            self.ffmpeg("-f", "lavfi", "-i", "sine=frequency=3000:sample_rate=16000:duration=0.4",
                        "-f", "s16le", str(root / "import-sfx.pcm"))
            controls = [
                {"transition": "fade", "pushIn": True, "voiceDelayMs": 300, "subtitle": "yellow", "subtitleOffsetMs": -100,
                 "musicGain": 0, "sfxGain": 0},
                {"transition": "dissolve", "voiceGain": 50, "subtitle": "none", "musicGain": 0, "sfxGain": 0},
                {"musicDelayMs": 250, "sfxDelayMs": 650, "sfxEndMs": 740, "ducking": False},
                {"sfxDelayMs": 600, "sfxGain": 50},
            ]
            shots = [{"videoFile": "red.mp4" if i == 0 else "blue.mp4", "startMs": 0, "endMs": 1400 if i == 2 else 1600,
                      "edit": {"music": "import", "sfx": "import", **edit},
                      "speech": [{"lineId": f"line-{i}", "text": "Test", "file": "a.wav", "durationMs": 500}] if i < 2 else []}
                     for i, edit in enumerate(controls)]
            shots[1]["speech"].extend({**shots[1]["speech"][0], "lineId": key} for key in ("b", "c"))
            plan = {"autoSoundtrack": True, "audioPolicy": "replace-dialogue", "aspectRatio": "16:9", "shots": shots}
            (root / "plan.json").write_text(json.dumps(plan), "utf-8")
            output = root / "out.mp4"
            result = film_compose.render(root, output)
            self.assertEqual((result["width"], result["height"]), (1280, 720))
            self.assertLess(abs(result["durationMs"] - 6200), 40)
            self.assertEqual(result["quality"]["status"], "PASS", result["quality"])
            self.assertEqual(result["subtitles"], [{"startMs": 200, "endMs": 700, "text": "Test", "lineId": "line-0"}])
            self.assertIn(r"{\1c&H00D9FF&}Test", (root / "subtitles.ass").read_text("utf-8"))
            self.assertEqual((root / "subtitles.vtt").read_text("utf-8").count("-->"), 1)
            self.assertFalse((root / "film-score.wav").exists())

            pcm = array("h", self.ffmpeg("-i", str(output), "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"))

            def power(at_ms: int) -> float:
                block = pcm[at_ms * 48:(at_ms + 40) * 48]
                return sum(v * v for v in block) / len(block)

            self.assertGreater(power(350), 1_000_000)
            self.assertAlmostEqual(power(350) / power(1700), 4, delta=0.5)
            for quiet in (180, 850, 3130, 3250, 3500, 3800, 3950, 4650, 5850):
                self.assertLess(power(quiet), 10000, f"unexpected audio at {quiet}ms")
            for signal in (3650, 3900, 4050, 4850, 5250):
                self.assertGreater(power(signal), 100000, f"missing audio at {signal}ms")

            def pixel(time: str, x: int = 620) -> tuple[int, int, int]:
                values = self.ffmpeg("-ss", time, "-i", str(output), "-frames:v", "1", "-vf", f"crop=8:8:{x}:320,scale=1:1",
                                     "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
                return tuple(values)

            self.assertLess(max(pixel("0")), 20)  # Fade starts black.
            self.assertGreater(min(pixel("0.28", 0)), 190)  # White edge leaves the picture as it pushes in.
            self.assertLess(pixel("1.52", 0)[1], 45)
            red, _, blue = pixel("1.76")
            self.assertGreater(min(red, blue), 75)  # A real blend spans the boundary.
            self.assertGreater(pixel("2.08")[2], 200)


if __name__ == "__main__":
    unittest.main()
