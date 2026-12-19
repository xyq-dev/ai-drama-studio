"""Local score and ambience for automatic films. No external samples, URLs or model calls."""
from __future__ import annotations

import math
import sys
import wave
from array import array
from fractions import Fraction
from pathlib import Path

from media_worker.compose_cli import ComposeFailure, _file, _run_tool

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


def choose_music(shots: list[dict]) -> str:
    hints = [shot.get("soundHint", "") for shot in shots]
    if not all(isinstance(hint, str) for hint in hints):
        raise ComposeFailure("FILM_SOUNDTRACK_INVALID", False)
    night = any(word in hint.lower() for hint in hints for word in ("雨", "夜", "暗", "悬疑", "悲", "night", "rain"))
    return "night" if night else "day"


def write_score(path: Path, music: str) -> None:
    """Synthesize a short looping felt-piano/pad cue once. Segment cuts never restart the tune."""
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

    for bar, (bass, fifth, lead, answer) in enumerate(NIGHT if music == "night" else DAY):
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


AMBIENCE = {
    "rain": "pink:amplitude=0.17,highpass=f=460,lowpass=f=8100",
    "traffic": "brown:amplitude=0.12,highpass=f=50,lowpass=f=220",
    "water": "pink:amplitude=0.13,highpass=f=160,lowpass=f=2300,tremolo=f=0.3:d=0.5",
    "wind": "pink:amplitude=0.11,highpass=f=80,lowpass=f=640,tremolo=f=0.5:d=0.45",
    "room": "pink:amplitude=0.045,highpass=f=120,lowpass=f=1200",
}
ACTIONS = {"steps": ("脚步", "走路", "footstep", "steps"), "brake": ("刹车", "急停", "brake"), "knock": ("敲门", "叩门", "knock")}
SCENES = {"rain": ("雨", "rain"), "traffic": ("车", "街", "路口", "traffic"),
          "water": ("海", "河", "水", "浪", "water"), "wind": ("风", "林", "山", "wind")}


def choose_sfx(shot: dict) -> str:
    hint = shot.get("soundHint", "").lower()
    profiles = ACTIONS | SCENES if "edit" in shot else SCENES
    return next((key for key, words in profiles.items() if any(word in hint for word in words)), "room")


def effect_source(effect: str, seconds: float, seed: int) -> str:
    """All sound profiles are local. Scene text is never interpreted by FFmpeg."""
    noise = f"anoisesrc=r=48000:d={seconds:.6f}:seed={seed}:color="
    if effect == "steps":
        # A low thump and short, softer scuff twice a second.
        return (noise + "pink:amplitude=0.45,highpass=f=65,lowpass=f=1100,"
                "aeval='val(0)*(exp(-20*mod(t,0.5))+0.3*exp(-34*mod(t+0.41,0.5)))'")
    if effect == "knock":
        wave = "0.12*exp(-40*mod(t,0.21))*(sin(2*PI*210*t)+0.5*sin(2*PI*470*t))"
        return f"aevalsrc='{wave}':s=48000:d={min(seconds, 0.62):.6f}"
    if effect == "brake":
        wave = "0.065*exp(-3*t)*(sin(2*PI*(1700*t-740*t*t))+0.5*sin(2*PI*(2200*t-900*t*t)))"
        return f"aevalsrc='{wave}':s=48000:d={min(seconds, 0.85):.6f}"
    return noise + AMBIENCE[effect]


def imported_pcm(inputs: list[str], root: Path, *, music: bool) -> tuple[int, int]:
    """Only server-staged, bounded raw PCM. Explicit demuxing excludes playlists and URLs."""
    try:
        source = _file(root, "import-music.pcm" if music else "import-sfx.pcm")
        size = source.stat().st_size
    except (ComposeFailure, OSError) as error:
        raise ComposeFailure("FILM_EDIT_AUDIO_INVALID", False) from error
    if size % 2 or not RATE // 10 <= size // 2 <= RATE * (120 if music else 30):
        raise ComposeFailure("FILM_EDIT_AUDIO_INVALID", False)
    number = inputs.count("-i")
    inputs.extend(["-protocol_whitelist", "file", "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", str(source)])
    return number, size // 2


def music_source(inputs: list[str], root: Path, scores: dict[str, Path], music: str, at_ms: int, length_ms: int) -> str:
    # Seek against episode time, including the local delay. Consecutive shots share the same loop phase.
    if music == "import":
        number, samples = imported_pcm(inputs, root, music=True)
        offset = at_ms * RATE // 1000 % samples
        end = offset + length_ms * RATE // 1000
        return f"[{number}:a]aloop=loop=-1:size={samples},atrim=start_sample={offset}:end_sample={end},"
    if music not in scores:
        path = root / ("film-score.wav" if not scores else "film-score-alt.wav")
        write_score(path, music)
        scores[music] = path
    number = inputs.count("-i")
    inputs.extend(["-ss", f"{at_ms / 1000 % (PERIOD / RATE):.6f}", "-t", f"{length_ms / 1000:.6f}",
                   "-protocol_whitelist", "file", "-i", str(scores[music])])
    return f"[{number}:a]"


def ducking_gain(shots: list[dict], index: int, duration: float, spoken_ms: Fraction) -> str:
    edit = shots[index].get("edit", {})
    if not edit.get("ducking", True):
        return "1"
    gain = "1"
    if spoken_ms and edit.get("voiceGain", 100):
        # Lower the bed just before speech, then release over 400 ms after the final WAV.
        gain = f"0.18+0.82*clip((t-{float(spoken_ms / 1000):.6f})/0.4,0,1)"
        if edit.get("voiceDelayMs"):
            gain = f"max({gain},0.18+0.82*clip(({edit['voiceDelayMs'] / 1000:.6f}-t)/0.12,0,1))"
    if index + 1 < len(shots) and shots[index + 1].get("speech"):
        following = shots[index + 1].get("edit", {})
        start = duration + following.get("voiceDelayMs", 0) / 1000
        if following.get("voiceGain", 100) and following.get("ducking", True):
            gain = f"min({gain},0.18+0.82*clip(({start:.6f}-t)/0.12,0,1))"
    return gain


def add_soundtrack(inputs: list[str], root: Path, scores: dict[str, Path], default_music: str, index: int,
                   shots: list[dict], start_ms: int, clip_ms: int, spoken_ms: Fraction) -> list[str]:
    """Place two independently timed tracks under the complete [dry] dialogue."""
    shot = shots[index]
    edit = shot.get("edit", {})
    duration = clip_ms / 1000
    music = edit.get("music", "auto")
    if music == "auto":
        music = choose_music([shot]) if "edit" in shot else default_music
    delay = edit.get("musicDelayMs", 0)
    score = music_source(inputs, root, scores, music, start_ms + delay, clip_ms - delay)
    score += "aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS"
    if delay:
        score += f",adelay={delay}|{delay}"
    if edit.get("musicGain", 100) != 100:
        score += f",volume={edit['musicGain'] / 100:.2f}"

    effect = edit.get("sfx", "auto")
    if effect == "auto":
        effect = choose_sfx(shot)
    delay = edit.get("sfxDelayMs", 0)
    length = ((edit.get("sfxEndMs") or clip_ms) - delay) / 1000
    if effect == "import":
        number, samples = imported_pcm(inputs, root, music=False)
        length = min(length, samples / RATE)
        sound = f"[{number}:a]atrim=duration={length:.6f},asetpts=PTS-STARTPTS,aresample=48000"
    else:
        sound = effect_source(effect, length, 731 + index)
    sound += ",aformat=channel_layouts=stereo"
    if effect == "import" or edit.get("sfxEndMs"):
        fade = min(0.04, length / 3)
        sound += f",afade=t=out:st={length - fade:.6f}:d={fade:.6f}"
    if delay:
        sound += f",adelay={delay}|{delay}"
    if edit.get("sfxGain", 100) != 100:
        sound += f",volume={edit['sfxGain'] / 100:.2f}"

    fade_in = min(0.25 if index == 0 else 0.012, duration / 3)
    fade_out = min(0.55 if index + 1 == len(shots) else 0.012, duration / 3)
    gain = ducking_gain(shots, index, duration, spoken_ms)
    return [
        score + "[score]",
        sound + "[room]",
        f"[score][room]amix=inputs=2:normalize=0,volume='{gain}':eval=frame,"
        f"afade=t=in:d={fade_in:.6f},afade=t=out:st={duration - fade_out:.6f}:d={fade_out:.6f}[bed]",
        "[dry][bed]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.94:level=0:latency=1[a]",
    ]
