import assert from "node:assert/strict";
import { ffmpeg } from "./fixtures.mjs";

// Preserve the worker's real FAIL report. Only the known lead-in may be silent in this fixture.
export function checkRaw(quality, cue) {
  assert.equal(quality.status, "FAIL");
  assert.equal(quality.findings.length, 1);
  const [finding] = quality.findings;
  assert(
    finding.code === "SILENCE" &&
      finding.startMs === 0 &&
      Math.abs(finding.endMs - cue.startMs) <= 150,
    "UNEXPECTED_QUALITY_FINDING",
  );
}

function mono(file) {
  const pcm = ffmpeg(["-i", file, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
  return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
}

// The voice itself must match, not just a non-silent interval or an AAC stream.
export function correlate(reference, track, cueMs) {
  let energy = 0,
    score = 0,
    offsetSamples = 0;
  for (const x of reference) energy += x * x;
  assert(energy > 0, "EMPTY_DIALOGUE");
  for (let delta = -320; delta <= 320; delta++) {
    const start = Math.round(cueMs * 8) + delta;
    if (start < 0 || start + reference.length > track.length) continue;
    let cross = 0,
      power = 0;
    for (let i = 0; i < reference.length; i++) {
      const y = track[start + i];
      cross += reference[i] * y;
      power += y * y;
    }
    if (power < energy / 10) continue;
    const similarity = cross / Math.sqrt(energy * power);
    if (similarity > score) {
      score = similarity;
      offsetSamples = delta;
    }
  }
  assert(score >= 0.9, "MISSING_OR_MISALIGNED_DIALOGUE");
  return { offsetMs: offsetSamples / 8, score: Number(score.toFixed(4)) };
}

export function checkSpeech(source, file, cueMs) {
  return correlate(mono(source), mono(file), cueMs);
}

// A separate review copy with local rain and low passing-engine ambience. Never replace the raw result.
export function mixForReview(source, output) {
  const rain =
    "anoisesrc=color=pink:seed=195:r=48000:d=6.04,highpass=f=300,lowpass=f=8500,volume=0.16";
  const engine =
    "anoisesrc=color=brown:seed=91:r=48000:d=6.04,highpass=f=42,lowpass=f=120,volume=0.12";
  const mix =
    "[1:a][2:a]amix=inputs=2:normalize=0,afade=t=in:d=0.15,afade=t=out:st=5.25:d=0.75," +
    "volume='if(lt(t,2.6),1,0.48)':eval=frame[street];[0:a][street]amix=inputs=2:duration=first:normalize=0[a]";
  ffmpeg([
    "-i",
    source,
    "-f",
    "lavfi",
    "-i",
    rain,
    "-f",
    "lavfi",
    "-i",
    engine,
    "-filter_complex",
    mix,
    "-map",
    "0:v:0",
    "-map",
    "[a]",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    output,
  ]);
}
