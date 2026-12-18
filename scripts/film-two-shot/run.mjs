// Local test executable only. Run after building @ai-drama/providers and dependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { filmHashFile, filmValidateVideo } from "../../packages/providers/dist/film-media-io.js";
import { ffmpeg, line, preflight, prepare, python, pythonEnv, shots } from "./fixtures.mjs";
import { advance } from "./queue.mjs";
import { checkSpeech, checkRaw, mixForReview } from "./sound.mjs";

globalThis.fetch = () => {
  throw new Error("NO_NETWORK_IN_FIXTURE");
};
const write = (file, data) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

function child(dir, phase) {
  // Each invocation starts clean. The only shared state is the local checkpoint directory.
  execFileSync(process.execPath, [import.meta.filename, "--worker", phase], {
    cwd: dir,
    stdio: "inherit",
    timeout: 180_000,
  });
}

async function worker(dir, phase) {
  assert(["start", "resume", "replay"].includes(phase));
  const audio = await filmHashFile(join(dir, "line.wav"));
  const manifest = read(join(dir, "inputs.json"));
  assert.equal(audio.checksumSha256, manifest.voice.checksumSha256);
  for (const shot of shots) {
    const image = await filmHashFile(join(dir, shot.id + ".png"));
    assert.equal(image.checksumSha256, manifest.frames[shot.id]);
  }
  for (const shot of shots) {
    const result = await advance(dir, shot);
    if (phase === "start") {
      assert.equal(result, null);
      if (shot.id === "passenger") return; // End this process with the second task still active.
      assert(await advance(dir, shot));
    } else assert(result?.probe.decoded);
  }
}

async function run(parent) {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(realpathSync(parent), "film-test-"));
  console.log("Offline test directory:", dir);
  const capabilities = preflight();
  const voice = await prepare(dir);
  const frames = {};
  for (const shot of shots)
    frames[shot.id] = (await filmHashFile(join(dir, shot.id + ".png"))).checksumSha256;
  write(join(dir, "inputs.json"), { voice, frames });

  child(dir, "start");
  assert(existsSync(join(dir, "station.verified")));
  assert(
    existsSync(join(dir, "passenger.receipt")) && !existsSync(join(dir, "passenger.verified")),
  );
  child(dir, "resume");
  child(dir, "replay");
  const events = readFileSync(join(dir, "events.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const verified = [];
  for (const shot of shots) {
    const states = events.filter((e) => e.shot === shot.id).map((e) => e.state);
    const expected = ["POST", "ACTIVE", "SUCCEEDED", "VERIFIED", "REUSED"];
    if (shot.id === "station") expected.push("REUSED");
    assert.deepEqual(states, expected);
    verified.push({ shotId: shot.id, states, ...read(join(dir, shot.id + ".verified")) });
  }
  const plan = {
    audioPolicy: "replace-dialogue",
    aspectRatio: "9:16",
    shots: shots.map((shot) => ({
      shotId: shot.id,
      videoFile: shot.id + ".mp4",
      startMs: 0,
      endMs: shot.seconds * 1000,
      speech:
        shot.id === "station"
          ? []
          : [{ file: "line.wav", durationMs: voice.durationMs, lineId: "line-1", text: line }],
    })),
  };
  write(join(dir, "plan.json"), plan);
  const rawFile = join(dir, "delivery.mp4");
  const raw = JSON.parse(
    execFileSync(
      python,
      ["-m", "media_worker.film_compose", "--input-dir", dir, "--output", rawFile],
      { env: pythonEnv, timeout: 180_000, encoding: "utf8" },
    ),
  );
  assert(raw.ok && raw.decoded);
  const digest = await filmHashFile(rawFile);
  assert.equal(raw.checksumSha256, digest.checksumSha256);
  assert.equal(raw.byteSize, digest.byteSize);
  assert.equal(raw.subtitles.length, 1);
  const [cue] = raw.subtitles;
  assert.equal(cue.lineId, "line-1");
  assert.equal(cue.text, line);
  assert(readFileSync(join(dir, "subtitles.vtt"), "utf8").includes(line));
  assert(Math.abs(cue.startMs - 3000) <= 40 && cue.endMs - cue.startMs === voice.durationMs);
  assert(Math.abs(raw.durationMs - 6000) <= 100);
  const source = join(dir, "line.wav");
  checkRaw(raw.quality, cue);
  const rawAlignment = checkSpeech(source, rawFile, cue.startMs);
  const reviewFile = join(dir, "review.mp4");
  mixForReview(rawFile, reviewFile);
  const review = await filmValidateVideo(
    reviewFile,
    { workDir: dir },
    { contentType: "video/mp4", aspectRatio: "9:16", durationMs: raw.durationMs },
  );
  assert(review.width === 720 && review.height === 1280 && review.frameRate === 25);
  assert(review.hasAudio && review.audioCodec === "aac" && review.videoCodec === "h264");
  const reviewAlignment = checkSpeech(source, reviewFile, cue.startMs);
  const quality = JSON.parse(
    execFileSync(
      python,
      [
        "-c",
        "import json,sys; from pathlib import Path; from media_worker.episode_quality import check_episode; print(json.dumps(check_episode(Path(sys.argv[1]),int(sys.argv[2]),video_present=True,audio_present=True)))",
        reviewFile,
        String(review.durationMs),
      ],
      { env: pythonEnv, timeout: 120_000, encoding: "utf8" },
    ),
  );
  assert.equal(quality.status, "PASS");
  // Re-muxing must not change any decoded frame or lose the burned-in subtitle.
  const hashVideo = (file) =>
    ffmpeg(["-i", file, "-map", "0:v:0", "-f", "hash", "-hash", "sha256", "-"]).toString().trim();
  const frameHash = hashVideo(rawFile);
  assert.equal(frameHash, hashVideo(reviewFile));
  const evidence = {
    mode: "offline-design-review",
    capabilities,
    submittedToLiveProviders: false,
    fixtureRequests: events.filter((event) => event.state === "POST").length,
    limitations: [
      "Simulated HTTP and video generation",
      "Recorded demo dialogue",
      "Local checkpoints, no DB, no billing",
    ],
    verified,
    raw: { ...raw, alignment: rawAlignment },
    review: { ...review, quality, alignment: reviewAlignment, frameHash },
  };
  write(join(dir, "evidence.json"), evidence);
  console.log(JSON.stringify(evidence, null, 2));
}

if (process.argv[2] === "--worker") await worker(process.cwd(), process.argv[3]);
else await run(resolve(process.argv[2] ?? tmpdir()));
