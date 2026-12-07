"""Controlled long-timeline bounds plus a small real-codec subtitle alignment regression."""
import json
import shutil
import subprocess
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

from media_worker import film_compose
from media_worker.compose_cli import ComposeFailure


class FilmShotLimitTests(unittest.TestCase):
    def render_count(self, count: int, shot_ms: int = 1000, final_padding_ms: int = 0) -> None:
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

            with patch.object(film_compose, "probe", side_effect=probe), patch.object(film_compose, "run", side_effect=run), \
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
                        voice_seconds: str = "0.200375") -> tuple[dict, list[list[str]], str]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "input.mp4").write_bytes(b"controlled video")
            (root / "voice.wav").write_bytes(b"controlled PCM")
            shots = [{"shotId": f"shot{i}", "videoFile": "input.mp4", "startMs": 0, "endMs": 1050,
                      "speech": [{"file": "voice.wav", "durationMs": round(Fraction(voice_seconds) * 1000),
                                  "lineId": f"line{i}-{line}", "text": "Keep the complete dialogue."} for line in range(2)]}
                     for i in range(100)]
            (root / "plan.json").write_text(json.dumps({"audioPolicy": "replace-dialogue", "aspectRatio": "9:16", "shots": shots}), "utf-8")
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
            with patch.object(film_compose, "probe", side_effect=probe), patch.object(film_compose, "run", side_effect=run), \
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


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
class FilmRealSubtitleTimelineTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
