"""Offline Mandarin synthesis. One JSON request on stdin, one PCM WAV or probe JSON on stdout."""

from hashlib import file_digest
from io import BytesIO
import json
from pathlib import Path
import sys
import wave

import numpy as np
import sherpa_onnx as speech


# IDs, Chinese lexicon and model must match the exact pack used by the director.
MODEL_FILES = {
    "model.onnx": "99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f",
    "voices.bin": "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c",
    "tokens.txt": "931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14",
    "lexicon-zh.txt": "fea060803db3e59193987f1a3436f56917bda09f3b3595b6588e46ae60cebf93",
}


def load_engine(root: Path) -> speech.OfflineTts:
    for name, digest in MODEL_FILES.items():
        with (root / name).open("rb") as source:
            if file_digest(source, "sha256").hexdigest() != digest:
                raise ValueError("Model mismatch")
    kokoro = speech.OfflineTtsKokoroModelConfig(
        model=str(root / "model.onnx"),
        voices=str(root / "voices.bin"),
        tokens=str(root / "tokens.txt"),
        lexicon=str(root / "lexicon-zh.txt"),
        data_dir=str(root / "espeak-ng-data"),
        lang="zh",
    )
    config = speech.OfflineTtsConfig(
        model=speech.OfflineTtsModelConfig(kokoro=kokoro, num_threads=2, provider="cpu"),
        max_num_sentences=1,
        silence_scale=0.35,
    )
    return speech.OfflineTts(config)


def render(engine: speech.OfflineTts, request: dict) -> bytes:
    text, sid, speed = request["text"], request["sid"], request["speed"]
    if not (0 < len(text) <= 160 and isinstance(sid, int) and 0 <= sid < engine.num_speakers and 0.7 <= speed <= 1.4):
        raise ValueError("Invalid input")
    audio = engine.generate(text, sid=sid, speed=speed)
    samples = np.asarray(audio.samples, dtype=np.float32)
    if (audio.sample_rate != 24000 or not 0 < samples.size <= 24000 * 96
            or not np.isfinite(samples).all() or np.abs(samples).max() < 0.0001):
        raise ValueError("Invalid audio")
    buf = BytesIO()
    with wave.open(buf, "wb") as out:
        out.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        out.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


def main():
    request = json.loads(sys.stdin.buffer.read(8192))
    engine = load_engine(Path(sys.argv[1]))
    if request == {"probe": True}:
        if engine.num_speakers <= 80 or engine.sample_rate != 24000:
            raise ValueError("Unsupported voices")
        sys.stdout.buffer.write(json.dumps({
            "ok": True, "speakers": engine.num_speakers, "sampleRate": engine.sample_rate,
        }).encode())
    else:
        sys.stdout.buffer.write(render(engine, request))


if __name__ == "__main__":
    main()
