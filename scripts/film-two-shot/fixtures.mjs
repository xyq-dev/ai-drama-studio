// Offline design review only. No user projects, remote URLs or model credentials.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { filmMaterialize, filmSha256 } from "../../packages/providers/dist/film-media-io.js";

export const root = resolve(import.meta.dirname, "../..");
export const python =
  process.env.MEDIA_WORKER_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
export const pythonEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  LANG: "C.UTF-8",
  PYTHONPATH: join(root, "services/media-worker/src"),
  PYTHONNOUSERSITE: "1",
  PYTHONUTF8: "1",
};
export const line = "师傅，还到槐树巷吗？";
export const shots = [
  {
    id: "station",
    prompt: "雨夜，路灯照亮车站，末班车的灯在积水里晃动。",
    seconds: 3,
    x: 296,
    y: 8,
  },
  { id: "passenger", prompt: "近景，林夏望向车外，雨水沿玻璃滑落。", seconds: 3, x: 938, y: 776 },
];

export function ffmpeg(args, input) {
  return execFileSync(
    "ffmpeg",
    ["-nostdin", "-hide_banner", "-v", "error", "-xerror", "-n", ...args],
    { input, timeout: 90_000, maxBuffer: 12 * 1024 * 1024 },
  );
}

export function preflight() {
  const read = (bin, flag) =>
    execFileSync(bin, ["-hide_banner", flag], { timeout: 10000, encoding: "utf8" });
  const encoders = read("ffmpeg", "-encoders");
  const filters = read("ffmpeg", "-filters");
  for (const name of ["libx264", "aac", "png", "pcm_s16le"])
    assert(encoders.includes(" " + name + " "), name + " missing");
  for (const name of ["subtitles", "blackdetect", "silencedetect", "anoisesrc", "amix"])
    assert(filters.includes(" " + name + " "), name + " missing");
  execFileSync(python, ["-c", "import media_worker.film_compose"], {
    env: pythonEnv,
    timeout: 10000,
  });
  return {
    node: process.version,
    ffmpeg: read("ffmpeg", "-version").split("\n")[0],
    ffprobe: read("ffprobe", "-version").split("\n")[0],
    localCompose: true,
    liveImageToVideo: "NOT_TESTED",
    liveSpeech: "NOT_TESTED",
    liveBilling: "NOT_TESTED",
  };
}

export async function prepare(dir) {
  const design = join(root, "docs/design/creator-voice-v2");
  const sheet = readFileSync(join(design, "preview.html"), "utf8").match(
    /data:image\/png;base64,([A-Za-z0-9+/=]+)/,
  );
  assert(sheet, "Design storyboard missing");
  const bytes = Buffer.from(sheet[1], "base64");
  const mp3 = readFileSync(join(design, "dialogue-demo.mp3"));
  // An updated demo requires re-checking shot crops, line identity and edit points.
  assert.equal(
    filmSha256(bytes),
    "52417f0006a42b24924ec60a39e8d0e126fb36724c7d128dbeb2634839a70c3c",
  );
  assert.equal(filmSha256(mp3), "2d8b69e017f1ae11b5c5de837b17189cd35ecd3888e314ddbad0e7e59feff6fa");
  const cut = join(dir, "excerpt.wav");
  ffmpeg(["-i", join(design, "dialogue-demo.mp3"), "-t", "2.36", "-acodec", "pcm_s16le", cut]);
  const audio = await filmMaterialize(readFileSync(cut), "AUDIO", { workDir: dir });
  assert(
    audio.durationMs > 2000 && audio.durationMs <= shots[1].seconds * 1000,
    "Dialogue does not fit",
  );
  writeFileSync(join(dir, "line.wav"), audio.bytes, { flag: "wx" });
  for (const shot of shots) {
    const crop =
      "crop=207:368:" + shot.x + ":" + shot.y + ":exact=1,scale=720:1280:flags=lanczos,setsar=1";
    const png = ffmpeg(
      ["-i", "pipe:0", "-vf", crop, "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"],
      bytes,
    );
    const image = await filmMaterialize(png, "IMAGE", { workDir: dir });
    assert.equal(image.width, 720);
    assert.equal(image.height, 1280);
    writeFileSync(join(dir, shot.id + ".png"), image.bytes, { flag: "wx" });
  }
  return { durationMs: audio.durationMs, checksumSha256: filmSha256(audio.bytes) };
}

// Local stand-in for the video service. Project moving raindrops at different depths
// over a fixed storyboard, without pretending to animate the actor or to use a model.
function* rainFrames(image, shot) {
  const w = 720,
    h = 1280,
    frames = shot.seconds * 25;
  const exterior = shot.id === "station";
  let seed = 195;
  const random = () => (seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296;
  const drops = Array.from({ length: exterior ? 650 : 115 }, () => {
    const depth = 2 + 10 * random();
    return {
      x: random() * (exterior ? w + 100 : 142),
      y: random() * (h + 160),
      speed: (exterior ? 240 : 22) / depth,
      opacity: 0.08 + random() * 0.34,
    };
  });
  const rgb = ffmpeg(
    ["-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
    image,
  );
  assert.equal(rgb.length, w * h * 3);
  for (let t = 0; t < frames; t++) {
    const frame = Buffer.from(rgb);
    for (const drop of drops) {
      const y = Math.floor((drop.y + t * drop.speed) % (h + 160)) - 80;
      const len = Math.ceil(drop.speed * 0.48);
      for (let j = 0; j <= len; j++) {
        const x = Math.floor(drop.x - (exterior ? (y + j) * 0.065 : 0));
        if (x < 0 || x >= w || y + j < 0 || y + j >= h) continue;
        const offset = ((y + j) * w + x) * 3;
        const alpha = drop.opacity * Math.sin((Math.PI * (j + 1)) / (len + 2));
        for (let c = 0; c < 3; c++) frame[offset + c] += (225 + 12 * c - frame[offset + c]) * alpha;
      }
    }
    yield frame;
  }
}

export async function renderFixture(image, shot, output) {
  const encoder = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-n",
      "-f",
      "rawvideo",
      "-pixel_format",
      "rgb24",
      "-video_size",
      "720x1280",
      "-framerate",
      "25",
      "-i",
      "pipe:0",
      "-an",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-threads",
      "2",
      "-pix_fmt",
      "yuv420p",
      output,
    ],
    { stdio: ["pipe", "ignore", "inherit"], timeout: 90_000 },
  );
  const [[code]] = await Promise.all([
    once(encoder, "close"),
    pipeline(rainFrames(image, shot), encoder.stdin),
  ]);
  assert.equal(code, 0, "FIXTURE_ENCODING_FAILED");
}
