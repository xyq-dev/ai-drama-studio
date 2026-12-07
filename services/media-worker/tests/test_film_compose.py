"""Plan/control-flow bounds; real codec/quality behavior is covered by API media tests."""
import json
import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
