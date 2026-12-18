"""Local score and ambience for automatic films. No external samples, URLs or model calls."""
from __future__ import annotations

import math
import sys
import wave
from array import array
from fractions import Fraction
from pathlib import Path

from media_worker.compose_cli import ComposeFailure, _run_tool

RATE = 16_000
BAR = 3 * RATE
PERIOD = 8 * BAR
# Original eight-bar cues. Each row contains a bass, a sustained fifth and the two answering notes.
NIGHT = ((45, 52, 72, 71), (41, 48, 69, 64), (48, 55, 67, 64), (43, 50, 62, 67),
         (45, 52, 69, 76), (41, 48, 72, 69), (38, 45, 65, 64), (40, 47, 59, 64))
DAY = ((48, 55, 64, 67), (43, 50, 71, 67), (45, 52, 72, 69), (41, 48, 67, 65),
       (48, 55, 64, 72), (43, 50, 71, 74), (41, 48, 69, 65), (43, 50, 62, 67))


def verify_spoken_line(wav: Path, line_ms: Fraction) -> None:
    """Inspect each dry line before mixing. An audible soundtrack cannot prove speech is present."""
    # Limit decoded output even if stream headers lie. Caller already enforces the 90 s shot cap.
    result = _run_tool(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file",
                        "-i", str(wav), "-map", "0:a:0", "-t", "90.1", "-ar", "8000", "-ac", "1", "-f", "s16le", "-"], 30)
    if result.returncode or len(result.stdout) % 2 or abs(len(result.stdout) / 16 - line_ms) > 2:
        raise ComposeFailure("FILM_SPEECH_PROFILE_INVALID", False)
    samples = array("h", result.stdout)
    if sys.byteorder == "big":
        samples.byteswap()
    # Two consecutive 20 ms blocks with AC RMS above -50 dBFS reject silence, DC and single clicks.
    block = 160
    previous = False
    for i in range(0, len(samples) - block + 1, block):
        window = samples[i:i + block]
        variance = sum(x * x for x in window) / block - (sum(window) / block) ** 2
        active = variance > 32768 ** 2 * 1e-5
        if previous and active:
            return
        previous = active
    raise ComposeFailure("FILM_SPEECH_SILENT", False)


def write_score(path: Path, shots: list[dict]) -> None:
    """Synthesize a short looping felt-piano/pad cue once. Segment cuts never restart the tune."""
    hints = [shot.get("soundHint", "") for shot in shots]
    if not all(isinstance(hint, str) for hint in hints):
        raise ComposeFailure("FILM_SOUNDTRACK_INVALID", False)
    night = any(word in hint.lower() for hint in hints for word in ("雨", "夜", "暗", "悬疑", "悲", "night", "rain"))
    pcm = array("f", [0.0]) * PERIOD

    def note(start: int, midi: int, gain: float, pad: bool) -> None:
        pitch = 440 * 2 ** ((midi - 69) / 12)
        step = math.tau * pitch / RATE
        length = BAR + RATE // 2 if pad else RATE * 2
        attack = RATE // 3 if pad else RATE // 100
        for i in range(length):
            phase = i * step
            if pad:
                envelope = min(1, i / attack, (length - i) / (RATE / 2))
                sample = math.sin(phase) + 0.33 * math.sin(phase * 1.004)
            else:
                envelope = min(1, i / attack) * math.exp(-3 * i / RATE)
                sample = math.sin(phase) + 0.2 * math.sin(phase * 2.003)
            pcm[(start + i) % PERIOD] += gain * envelope * sample

    for bar, (bass, fifth, lead, answer) in enumerate(NIGHT if night else DAY):
        first = bar * BAR
        note(first, bass, 570, True)
        note(first, fifth, 330, True)
        note(first + BAR // 8, lead, 950, False)
        note(first + (5 if bar % 2 else 4) * BAR // 8, answer, 680, False)
    loop = array("h", (round(value) for value in pcm))
    # 120 seconds cover any loop offset (<24 s) plus the longest accepted shot (90 s).
    with path.open("xb") as stream, wave.open(stream, "wb") as dest:
        dest.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        for _ in range(5):
            dest.writeframesraw(loop)


def ambience(hint: str) -> str:
    # Only these fixed profiles enter the filter graph. Scene text is never interpreted by FFmpeg.
    profiles = (
        (("雨", "rain"), "pink:amplitude=0.17,highpass=f=460,lowpass=f=8100"),
        (("车", "街", "路口", "traffic"), "brown:amplitude=0.12,highpass=f=50,lowpass=f=220"),
        (("海", "河", "水", "浪", "water"), "pink:amplitude=0.13,highpass=f=160,lowpass=f=2300,tremolo=f=0.3:d=0.5"),
        (("风", "林", "山", "wind"), "pink:amplitude=0.11,highpass=f=80,lowpass=f=640,tremolo=f=0.5:d=0.45"),
    )
    for words, profile in profiles:
        if any(word in hint.lower() for word in words):
            return profile
    return "pink:amplitude=0.045,highpass=f=120,lowpass=f=1200"


def add_soundtrack(inputs: list[str], score: Path, index: int, shots: list[dict], start_ms: int, clip_ms: int,
                   spoken_ms: Fraction) -> list[str]:
    """Mix under [dry]. Lines are contiguous from shot start and their actual lengths drive the release."""
    duration = clip_ms / 1000
    music_index = 1 + len(shots[index].get("speech", []))
    inputs.extend(["-ss", f"{start_ms / 1000 % (PERIOD / RATE):.6f}", "-t", f"{duration:.6f}",
                   "-protocol_whitelist", "file", "-i", str(score)])
    profile = ambience(shots[index].get("soundHint", ""))
    fade_in = min(0.25 if index == 0 else 0.012, duration / 3)
    fade_out = min(0.55 if index + 1 == len(shots) else 0.012, duration / 3)
    # Avoid pumping between words. Bring the cue back up over 400 ms after the last line.
    gain = f"0.18+0.82*clip((t-{float(spoken_ms / 1000):.6f})/0.4,0,1)" if spoken_ms else "1"
    if index + 1 < len(shots) and shots[index + 1].get("speech"):
        gain = f"min({gain},0.18+0.82*clip(({duration:.6f}-t)/0.12,0,1))"
    return [
        f"[{music_index}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[score]",
        f"anoisesrc=r=48000:d={duration:.6f}:seed={731 + index}:color={profile},aformat=channel_layouts=stereo[room]",
        f"[score][room]amix=inputs=2:normalize=0,volume='{gain}':eval=frame,"
        f"afade=t=in:d={fade_in:.6f},afade=t=out:st={duration - fade_out:.6f}:d={fade_out:.6f}[bed]",
        "[dry][bed]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.94:level=0:latency=1[a]",
    ]
