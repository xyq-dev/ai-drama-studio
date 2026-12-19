"""Per-shot controls for film editing. No user expressions or file paths enter the graph."""
from pathlib import Path

from media_worker.compose_cli import ComposeFailure

CHOICES = {
    "music": ("auto", "night", "day", "import"),
    "sfx": ("auto", "rain", "traffic", "wind", "water", "room", "steps", "brake", "knock", "import"),
    "subtitle": ("none", "white", "yellow"),
    "transition": ("cut", "fade", "dissolve"),
}
GAINS = ("voiceGain", "musicGain", "sfxGain")
DELAYS = ("voiceDelayMs", "musicDelayMs", "sfxDelayMs")
TIMES = (*DELAYS, "subtitleOffsetMs", "sfxEndMs")
FLAGS = ("ducking", "pushIn")
FIELDS = frozenset((*CHOICES, *GAINS, *TIMES, *FLAGS))


def validate_edits(shots: list[dict], auto_soundtrack: bool) -> None:
    """Check all controls before opening media. Actual WAV durations are checked at placement."""
    for shot in shots:
        if not isinstance(shot, dict):
            raise ComposeFailure("FILM_COMPOSE_PLAN_INVALID", False)
        if "edit" not in shot:
            continue
        edit = shot["edit"]
        if (not auto_soundtrack or not isinstance(edit, dict) or edit.keys() - FIELDS
                or any(key in edit and edit[key] not in choices for key, choices in CHOICES.items())
                or any(key in edit and type(edit[key]) is not bool for key in FLAGS)
                or any(key in edit and type(edit[key]) is not int for key in (*GAINS, *TIMES))
                or any(not 0 <= edit.get(key, 100) <= 200 for key in GAINS)):
            raise ComposeFailure("FILM_EDIT_INVALID", False)
        if type(shot.get("startMs")) is not int or type(shot.get("endMs")) is not int:
            raise ComposeFailure("FILM_MEDIA_SEGMENT_INVALID", False)
        length = shot["endMs"] - shot["startMs"]
        end = edit.get("sfxEndMs") or length
        if (any(not 0 <= edit.get(key, 0) < length for key in DELAYS)
                or not edit.get("sfxDelayMs", 0) < end <= length
                or abs(edit.get("subtitleOffsetMs", 0)) >= length):
            raise ComposeFailure("FILM_EDIT_TIMING_INVALID", False)


def video_filters(inputs: list[str], previous: Path | None, edit: dict, start_ms: int, end_ms: int,
                  width: int, height: int) -> list[str]:
    """Keep every frame interval. Transitions occupy the incoming shot and never shorten its audio."""
    duration = (end_ms - start_ms) / 1000
    base = (f"[0:v]trim=start={start_ms / 1000:.6f}:end={end_ms / 1000:.6f},setpts=PTS-STARTPTS,"
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25")
    if edit.get("pushIn"):
        # d=1 preserves one output frame per input frame. Oversample to soften crop rounding.
        frames = max(1, round(duration * 25) - 1)
        base += (f",scale=iw*2:ih*2,zoompan=z='1+0.06*min(on/{frames},1)':x='(iw-iw/zoom)/2':"
                 f"y='(ih-ih/zoom)/2':d=1:s={width}x{height}:fps=25")
    transition = edit.get("transition", "cut")
    if transition == "dissolve" and previous is not None:
        # Decode only the tail of the already verified segment. The incoming stream is primary,
        # so the outgoing still cannot lengthen a short source or mask a coverage failure.
        outgoing = inputs.count("-i")
        inputs.extend(["-sseof", "-0.25", "-threads", "2", "-protocol_whitelist", "file", "-i", str(previous)])
        blend = min(0.32, duration / 2)
        return [
            base + "[incoming]",
            # Match the 25 fps primary time base so blend's T is in seconds, not MOV ticks.
            f"[{outgoing}:v]reverse,trim=end_frame=1,settb=1/25,setpts=PTS-STARTPTS[tail]",
            f"[incoming][tail]blend=all_expr='A*T/{blend:.6f}+B*(1-T/{blend:.6f})':enable='lt(t,{blend:.6f})'[v]",
        ]
    if transition != "cut":
        base += f",fade=t=in:d={min(0.24, duration / 2):.6f}"
    return [base + "[v]"]
