"""Independent film-run composition. Uses only verified local inputs, never a video generator.

Dialogue placement is measured from actual WAVs. An overlong utterance is refused;
original audio and generated dialogue are mutually exclusive.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from fractions import Fraction
from pathlib import Path

from media_worker.compose_cli import ComposeFailure, _die_with_parent, _directory, _file, _run_tool
from media_worker.episode_quality import check_episode
from media_worker.film_edit import validate_edits, video_filters
from media_worker.film_soundtrack import add_soundtrack, choose_music, verify_spoken_line

MAX_SHOTS = 500  # Same ceiling as filmSettingsSchema and filmShotPlanSchema.


def probe(path: Path) -> dict:
    result = _run_tool(["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-show_streams", "-show_format", "-of", "json", str(path)], 30)
    if result.returncode:
        raise ComposeFailure("FILM_MEDIA_PROBE_FAILED", False)
    return json.loads(result.stdout)


def duration(info: dict, maximum_seconds: float = 600) -> Fraction:
    # ffprobe reports decimal seconds. Keep that precision until the final timestamp is emitted.
    try:
        value = Fraction(str(info.get("format", {}).get("duration", 0)))
    except (ValueError, ZeroDivisionError) as error:
        raise ComposeFailure("FILM_MEDIA_DURATION_INVALID", False) from error
    if not 0 < value <= Fraction(str(maximum_seconds)):
        raise ComposeFailure("FILM_MEDIA_DURATION_INVALID", False)
    return value


def video_timeline_ms(path: Path) -> list[tuple[Fraction, Fraction]]:
    """Decoded video-frame coverage, independent of longer audio/container metadata."""
    result = _run_tool(["ffprobe", "-v", "error", "-threads", "2", "-protocol_whitelist", "file", "-select_streams", "v:0",
                        "-show_frames", "-show_streams", "-show_entries",
                        "stream=time_base:frame=best_effort_timestamp,duration,pkt_duration", "-of", "json", str(path)], 300)
    if result.returncode or len(result.stdout) > 16 * 1024 * 1024:
        raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False)
    try:
        data = json.loads(result.stdout)
        streams, frames = data["streams"], data["frames"]
        # Same 120fps input ceiling, with only the already allowed output encoding margin.
        if len(streams) != 1 or not isinstance(frames, list) or not 1 <= len(frames) <= (600000 + MAX_SHOTS * 80) * 120 // 1000 + 1:
            raise ValueError("invalid frame bounds")
        tick_ms = Fraction(streams[0]["time_base"]) * 1000
        if tick_ms <= 0:
            raise ValueError("invalid video time base")
        intervals = []
        for frame in frames:
            pts, span = frame["best_effort_timestamp"], frame.get("duration", frame.get("pkt_duration"))
            if type(pts) is not int or type(span) is not int or span <= 0:
                raise ValueError("missing frame interval")
            intervals.append((pts * tick_ms, (pts + span) * tick_ms))
        intervals.sort()  # B-frame decoding does not imply presentation order.
        if any(right[0] <= left[0] for left, right in zip(intervals, intervals[1:])):
            raise ValueError("ambiguous frame timestamps")
        return intervals
    except (ValueError, KeyError, TypeError, IndexError, ZeroDivisionError) as error:
        raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False) from error


def require_video_coverage(intervals: list[tuple[Fraction, Fraction]], start_ms: int | Fraction, end_ms: int | Fraction,
                           tolerance_ms: int, exact: bool = False) -> None:
    """Require the requested picture interval; never synthesize a held frame to fill a gap."""
    if not intervals:
        raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False)
    if exact and (abs(intervals[0][0] - start_ms) > tolerance_ms or abs(max(end for _, end in intervals) - end_ms) > tolerance_ms):
        raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False)
    covered = Fraction(start_ms)
    found = False
    for start, end in intervals:
        if end <= start_ms:
            continue
        if start >= end_ms:
            break
        # Endpoint tolerances remain those of the caller. Internal holes never exceed one 25fps frame.
        if start - covered > (40 if found else tolerance_ms):
            raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False)
        covered = max(covered, end)
        found = True
    if not found or end_ms - covered > tolerance_ms:
        raise ComposeFailure("FILM_VIDEO_COVERAGE_INVALID", False)


def run(command: list[str], timeout: int = 300) -> None:
    result = _run_tool(command, timeout)
    if result.returncode:
        raise ComposeFailure("FILM_COMPOSE_FAILED", False, result.stderr.decode("utf-8", "replace")[-400:])


def vtt_time(ms: int) -> str:
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"


def ass_time(ms: int) -> str:
    return f"{ms // 3600000}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000 // 10:02d}"


def concat_video_offsets_ms(root: Path, joined: Path, count: int) -> list[Fraction]:
    # Inspect the same concat demuxer as the copy step. File duration alone may include audio padding;
    # the first presented video packet of each identified segment is the authoritative boundary.
    result = _run_tool(["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", "concat", "-safe", "1",
                        "-segment_time_metadata", "1", "-i", str(root / "concat.txt"), "-select_streams", "v:0",
                        "-show_packets", "-show_streams", "-show_entries",
                        "stream=time_base:packet=pts:packet_tags=lavf.concatdec.start_time,lavf.concat.start_time", "-of", "json"], 30)
    if result.returncode or len(result.stdout) > 8 * 1024 * 1024:
        raise ComposeFailure("FILM_COMPOSE_TIMELINE_INVALID", False)
    try:
        data = json.loads(result.stdout)
        time_base = Fraction(data["streams"][0]["time_base"])
        packets = data["packets"]
        # 600 planned seconds + the existing per-shot 80ms allowance, at the fixed render rate of 25fps.
        if time_base <= 0 or not isinstance(packets, list) or len(packets) > (600000 + MAX_SHOTS * 80) // 40 + MAX_SHOTS:
            raise ValueError("invalid video packet bounds")
        starts: dict[int, Fraction] = {}
        for packet in packets:
            tags = packet["tags"]
            segment = int(tags.get("lavf.concatdec.start_time", tags.get("lavf.concat.start_time")))
            if not isinstance(packet["pts"], int) or segment < 0:
                raise ValueError("invalid segment timestamp")
            presented = packet["pts"] * time_base
            starts[segment] = min(starts.get(segment, presented), presented)
        origins = [starts[key] for key in sorted(starts)]
        if len(origins) != count or any(right <= left for left, right in zip(origins, origins[1:])):
            raise ValueError("missing or reordered segment")
        videos = [stream for stream in probe(joined)["streams"] if stream["codec_type"] == "video"]
        if len(videos) != 1 or not isinstance(videos[0]["start_pts"], int):
            raise ValueError("invalid joined video origin")
        # MP4 muxing can shift the complete video once to accommodate AAC priming. Do not add that
        # shift once per shot; preserve the actual joined timeline used by the subtitle burn-in.
        joined_start = videos[0]["start_pts"] * Fraction(videos[0]["time_base"])
        offsets = [(origin - origins[0] + joined_start) * 1000 for origin in origins]
        if any(offset < 0 for offset in offsets):
            raise ValueError("negative joined timestamp")
        return offsets
    except (ValueError, KeyError, TypeError, IndexError, ZeroDivisionError) as error:
        raise ComposeFailure("FILM_COMPOSE_TIMELINE_INVALID", False) from error


def render(input_dir: Path, output: Path) -> dict:
    root = _directory(input_dir)
    plan = json.loads(_file(root, "plan.json").read_text("utf-8"))
    shots = plan.get("shots")
    policy = plan.get("audioPolicy")
    ratio = plan.get("aspectRatio")
    if policy not in ("replace-dialogue", "preserve-original") or ratio not in ("9:16", "16:9", "1:1") or not isinstance(shots, list) or not 1 <= len(shots) <= MAX_SHOTS:
        raise ComposeFailure("FILM_COMPOSE_PLAN_INVALID", False)
    width, height = {"9:16": (720, 1280), "16:9": (1280, 720), "1:1": (960, 960)}[ratio]
    auto_soundtrack = plan.get("autoSoundtrack", False)
    if type(auto_soundtrack) is not bool or (auto_soundtrack and policy != "replace-dialogue"):
        raise ComposeFailure("FILM_SOUNDTRACK_INVALID", False)
    validate_edits(shots, auto_soundtrack)
    scores: dict[str, Path] = {}
    if auto_soundtrack:
        default_music = choose_music(shots)
        for shot in shots:
            lines = shot.get("speech", [])
            if not isinstance(lines, list) or not all(isinstance(line, dict) for line in lines):
                raise ComposeFailure("FILM_SPEECH_PLAN_INVALID", False)
            ids = [line.get("lineId") for line in lines]
            if not all(isinstance(line_id, str) and line_id for line_id in ids) or shot.get("expectedLineIds", ids) != ids:
                raise ComposeFailure("FILM_SPEECH_MISSING", False)
    total_ms = 0
    cues: list[dict] = []
    cue_colors: list[str] = []
    shot_cues: list[list[dict]] = []
    segments: list[Path] = []
    segment_video_spans: list[Fraction] = []
    source_timelines: dict[Path, list[tuple[Fraction, Fraction]]] = {}
    for index, shot in enumerate(shots):
        video = _file(root, shot["videoFile"])
        info = probe(video)
        video_streams = [s for s in info["streams"] if s["codec_type"] == "video"]
        audio_streams = [s for s in info["streams"] if s["codec_type"] == "audio"]
        if len(video_streams) != 1 or len(audio_streams) > 1:
            raise ComposeFailure("FILM_MEDIA_STREAM_INVALID", False)
        start_ms, end_ms = shot["startMs"], shot["endMs"]
        if not isinstance(start_ms, int) or not isinstance(end_ms, int) or start_ms < 0 or end_ms <= start_ms or end_ms > duration(info) * 1000 + 40:
            raise ComposeFailure("FILM_MEDIA_SEGMENT_INVALID", False)
        if video not in source_timelines:
            source_timelines[video] = video_timeline_ms(video)
        require_video_coverage(source_timelines[video], start_ms, end_ms, 40)
        clip_ms = end_ms - start_ms
        if clip_ms > 90000 or total_ms + clip_ms > 600000:
            raise ComposeFailure("FILM_COMPOSE_DURATION_LIMIT", False)
        speech = shot.get("speech", [])
        if policy == "preserve-original" and speech:
            raise ComposeFailure("FILM_DOUBLE_DIALOGUE_REFUSED", False)
        if not isinstance(speech, list) or len(speech) > 50:
            raise ComposeFailure("FILM_SPEECH_PLAN_INVALID", False)
        inputs = ["-threads", "2", "-i", str(video)]
        filters: list[str] = []
        edit = shot.get("edit", {})
        audio_label = "[dry]" if auto_soundtrack else "[a]"
        spoken_ms = Fraction(edit.get("voiceDelayMs", 0) if speech else 0)
        local_cues: list[dict] = []
        if policy == "replace-dialogue" and speech:
            parts = []
            for number, line in enumerate(speech):
                wav = _file(root, line["file"])
                measured = probe(wav)
                if len(measured["streams"]) != 1 or measured["streams"][0]["codec_type"] != "audio" or measured["streams"][0]["codec_name"] != "pcm_s16le":
                    raise ComposeFailure("FILM_SPEECH_PROFILE_INVALID", False)
                line_ms = duration(measured) * 1000
                if abs(line_ms - line["durationMs"]) > 20 or spoken_ms + line_ms > clip_ms:
                    raise ComposeFailure("FILM_DIALOGUE_TOO_LONG", False, "actual speech exceeds shot duration; no truncation performed")
                if auto_soundtrack:
                    verify_spoken_line(wav, line_ms)
                text = line["text"]
                if not isinstance(text, str) or not text.strip() or len(text) > 2000 or "\x00" in text:
                    raise ComposeFailure("FILM_SUBTITLE_INVALID", False)
                if edit.get("subtitle") != "none":
                    caption_ms = spoken_ms + edit.get("subtitleOffsetMs", 0)
                    if caption_ms < 0 or caption_ms + line_ms > clip_ms:
                        raise ComposeFailure("FILM_EDIT_TIMING_INVALID", False)
                    local_cues.append({"startMs": caption_ms, "endMs": caption_ms + line_ms, "text": text, "lineId": line["lineId"]})
                    cue_colors.append(edit.get("subtitle", "white"))
                inputs.extend(["-threads", "2", "-i", str(wav)])
                delay_samples = round(spoken_ms * 48)
                filters.append(f"[{number + 1}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay={delay_samples}S|{delay_samples}S[speech{number}]")
                parts.append(f"[speech{number}]")
                spoken_ms += line_ms
            volume = f",volume={edit['voiceGain'] / 100:.2f}" if edit.get("voiceGain", 100) != 100 else ""
            filters.append(f"{''.join(parts)}amix=inputs={len(parts)}:normalize=0:dropout_transition=0{volume},apad=whole_dur={clip_ms / 1000:.6f},atrim=0:{clip_ms / 1000:.6f}{audio_label}")
        elif policy == "preserve-original" and audio_streams:
            filters.append(f"[0:a]atrim=start={start_ms / 1000:.6f}:end={end_ms / 1000:.6f},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur={clip_ms / 1000:.6f},atrim=0:{clip_ms / 1000:.6f}{audio_label}")
        else:
            filters.append(f"anullsrc=r=48000:cl=stereo,atrim=0:{clip_ms / 1000:.6f}{audio_label}")
        if auto_soundtrack:
            filters.extend(add_soundtrack(inputs, root, scores, default_music, index, shots, total_ms, clip_ms, spoken_ms))
        filters.extend(video_filters(inputs, segments[-1] if segments else None, edit, start_ms, end_ms, width, height))
        # A separately encoded AAC segment contributes encoder priming at every cut. Keep PCM
        # in the automatic intermediate and encode the episode's AAC stream exactly once.
        segment = root / (f"render-{index:03d}.mov" if auto_soundtrack else f"render-{index:03d}.mp4")
        audio_codec = "pcm_s16le" if auto_soundtrack else "aac"
        run(["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-xerror", "-n", "-protocol_whitelist", "file", "-filter_complex_threads", "2", *inputs,
             "-filter_complex", ";".join(filters), "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "23", "-c:a", audio_codec, "-ar", "48000", "-ac", "2", "-movflags", "+faststart", str(segment)])
        actual = duration(probe(segment)) * 1000
        if abs(actual - clip_ms) > 80:
            raise ComposeFailure("FILM_COMPOSE_TIMING_INVALID", False)
        segment_timeline = video_timeline_ms(segment)
        require_video_coverage(segment_timeline, 0, clip_ms, 80, exact=True)
        segment_video_spans.append(max(end for _, end in segment_timeline) - segment_timeline[0][0])
        segments.append(segment)
        shot_cues.append(local_cues)
        total_ms += clip_ms
    (root / "concat.txt").write_text("\n".join(f"file '{p.name}'" for p in segments), "utf-8")
    joined = root / "joined.mp4"
    # Respect any sub-frame rounding gap between shots without stretching speech.
    codecs = (["-c:v", "copy", "-af", "aresample=async=1:first_pts=0:min_hard_comp=0.001",
               "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"] if auto_soundtrack else ["-c", "copy"])
    run(["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-n", "-protocol_whitelist", "file", "-f", "concat",
         "-safe", "1", "-i", str(root / "concat.txt"), *codecs, str(joined)])
    # This timeline also protects the no-subtitle path. Accumulated encoding drift is not
    # permission to lose picture: the output must cover the actual assembled video intervals.
    offsets = concat_video_offsets_ms(root, joined, len(shots))
    expected_video_end = max(offset + span for offset, span in zip(offsets, segment_video_spans))
    if any(shot_cues):
        for offset, local_cues in zip(offsets, shot_cues):
            for cue in local_cues:
                # Only the public millisecond timestamps are rounded; no per-shot rounding is accumulated.
                cues.append({**cue, "startMs": round(offset + cue["startMs"]), "endMs": round(offset + cue["endMs"])})
    vtt = "WEBVTT\n\n" + "\n\n".join(f"{vtt_time(c['startMs'])} --> {vtt_time(c['endMs'])}\n{c['text'].replace('-->', '→')}" for c in cues) + "\n"
    subtitle_path = root / "subtitles.vtt"
    subtitle_path.write_text(vtt, "utf-8")
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists():
        raise ComposeFailure("FILM_OUTPUT_CONFLICT", False)
    if cues:
        header = f"[Script Info]\nScriptType: v4.00+\nPlayResX: {width}\nPlayResY: {height}\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Noto Sans CJK SC,34,&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,32,32,48,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
        events = []
        for cue, color in zip(cues, cue_colors, strict=True):
            text = cue["text"].replace("\\", "").replace("{", "（").replace("}", "）").replace("\r", "").replace("\n", "\\N")
            if color == "yellow":
                text = r"{\1c&H00D9FF&}" + text
            events.append(f"Dialogue: 0,{ass_time(cue['startMs'])},{ass_time(cue['endMs'])},Default,,0,0,0,,{text}")
        ass = root / "subtitles.ass"
        ass.write_text(header + "\n".join(events), "utf-8")
        escaped = str(ass).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
        run(["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-xerror", "-n", "-protocol_whitelist", "file", "-i", str(joined), "-vf", f"subtitles='{escaped}'", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "23", "-c:a", "copy", "-movflags", "+faststart", str(output)])
    else:
        joined.rename(output)
    final = probe(output)
    timing_tolerance_ms = max(100, len(shots) * 40)
    # AAC/container rounding can extend an exact ten-minute plan by a few milliseconds.
    # Preserve the existing per-shot output tolerance; the planned sum remains capped at 600000 above.
    actual_ms = round(duration(final, 600 + timing_tolerance_ms / 1000) * 1000)
    if abs(actual_ms - total_ms) > timing_tolerance_ms or output.stat().st_size > 512 * 1024 * 1024 or any(cue["endMs"] > actual_ms for cue in cues):
        raise ComposeFailure("FILM_OUTPUT_INVALID", False)
    require_video_coverage(video_timeline_ms(output), offsets[0], expected_video_end, 40, exact=True)
    run(["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-xerror", "-threads", "2", "-protocol_whitelist", "file", "-i", str(output), "-map", "0:v", "-map", "0:a", "-f", "null", "-"], 300)
    sha = hashlib.sha256()
    with output.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(chunk)
    quality = check_episode(output, actual_ms, video_present=True, audio_present=True)
    return {"ok": True, "checksumSha256": sha.hexdigest(), "byteSize": output.stat().st_size, "width": width, "height": height,
            "durationMs": actual_ms, "decoded": True, "audioPolicy": policy, "subtitles": cues, "subtitleFile": "subtitles.vtt", "quality": quality}


def main() -> int:
    _die_with_parent()
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-dir", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        result = render(Path(args.input_dir), Path(args.output))
    except (ComposeFailure, ValueError, KeyError, TypeError) as error:
        print(json.dumps({"ok": False, "code": getattr(error, "code", "FILM_COMPOSE_INVALID")}), flush=True)
        return 2
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
