import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { FILM_IMAGE_MAX_BYTES, FILM_VIDEO_MAX_BYTES, filmMediaObjectSchema, type FilmMediaObject, type FilmSettings, type FilmVideoProbe } from "@ai-drama/contracts";
import { blockedAddress, pinnedLookup } from "./research-fetch";
import { safeDashScopeMediaOutputUrl } from "./real-media-adapters";
import type { MediaFilePut } from "./media-object-stream";
import type { MediaProviderAdapter, MediaProviderOutput } from "./media-adapter";

export interface FilmObjectStore {
  put(input: { key: string; bytes: Uint8Array; contentType: string; checksumSha256: string; ifNoneMatch: "*" }): Promise<"created" | "exists">;
  putFile(input: MediaFilePut): Promise<"created" | "exists">;
  get(key: string): Promise<AsyncIterable<Uint8Array>>;
}
export interface FilmMediaTools { workDir: string; ffmpegBin?: string; ffprobeBin?: string }
export interface FilmMediaScope { workspaceId: string; projectId: string; runId: string }
/** Match measured image pixels without cropping or stretching. Historical ratios remain readable. */
export function filmFrameMatchesAspectRatio(dimensions: { width?: number; height?: number } | null | undefined,
  aspectRatio: FilmSettings["aspectRatio"]): boolean {
  const ratio = { "9:16": [9, 16], "16:9": [16, 9], "1:1": [1, 1] }[aspectRatio];
  const width = dimensions?.width, height = dimensions?.height;
  return Boolean(ratio && Number.isSafeInteger(width) && Number.isSafeInteger(height)
    && width! > 0 && height! > 0 && width! <= 8192 && height! <= 8192 && width! * ratio[1]! === height! * ratio[0]!);
}
const execute = promisify(execFile);
const invalid = (code = "FILM_MEDIA_INVALID") => new Error(code);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const filmSha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
export function filmObjectKey(scope: FilmMediaScope, identity: string, checksum: string, ext: string): string {
  if (![scope.workspaceId, scope.projectId, scope.runId, identity].every(id => uuid.test(id)) || !/^[a-f0-9]{64}$/.test(checksum)
    || !["png", "jpeg", "webp", "mp4", "webm", "wav", "vtt", "bin"].includes(ext)) throw invalid();
  return `film-media/${scope.workspaceId}/${scope.projectId}/${scope.runId}/${identity}/${checksum}.${ext}`;
}
/** Namespace and checksum are part of the immutable source reference; user URLs never enter this reader. */
export function assertFilmObject(scope: FilmMediaScope, input: FilmMediaObject): void {
  const parsed = filmMediaObjectSchema.safeParse(input); if (!parsed.success) throw invalid();
  const p = input.objectKey.split("/"), ext = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "video/mp4": "mp4",
    "video/webm": "webm", "audio/wav": "wav", "text/vtt": "vtt" }[input.mimeType];
  const name = `${input.checksumSha256}.${ext}`;
  const film = p.length === 6 && p[0] === "film-media" && p[1] === scope.workspaceId && p[2] === scope.projectId
    && uuid.test(p[3]!) && uuid.test(p[4]!) && p[5] === name;
  // Inherited immutable film objects may belong to an earlier run in this same project.
  const upload = p.length === 5 && p[0] === "uploads" && p[1] === scope.workspaceId && p[2] === scope.projectId
    && uuid.test(p[3]!) && p[4] === name && input.mimeType.startsWith("image/");
  if (!film && !upload) throw invalid("FILM_MEDIA_SOURCE_INVALID");
}
export async function filmHashFile(path: string, maximum = FILM_VIDEO_MAX_BYTES): Promise<{ checksumSha256: string; byteSize: number }> {
  const info = await stat(path); if (!info.isFile() || info.size < 1 || info.size > maximum) throw invalid("FILM_MEDIA_SIZE_INVALID");
  const hash = createHash("sha256"); let byteSize = 0;
  for await (const chunk of createReadStream(path)) { byteSize += chunk.length; if (byteSize > maximum) throw invalid(); hash.update(chunk); }
  if (byteSize !== info.size) throw invalid();
  return { checksumSha256: hash.digest("hex"), byteSize };
}
export async function filmWriteStream(source: AsyncIterable<Uint8Array>, path: string, byteSize: number,
  checksumSha256?: string): Promise<{ checksumSha256: string; byteSize: number }> {
  if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > FILM_VIDEO_MAX_BYTES) throw invalid("FILM_MEDIA_SIZE_INVALID");
  let size = 0; const hash = createHash("sha256");
  try {
    await pipeline(Readable.from(source), new Transform({ transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (size > byteSize || size > FILM_VIDEO_MAX_BYTES) return done(invalid("FILM_MEDIA_SIZE_INVALID"));
      hash.update(chunk); done(null, chunk);
    } }), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal: AbortSignal.timeout(10 * 60_000) });
    const actual = hash.digest("hex");
    if (size !== byteSize || (checksumSha256 && actual !== checksumSha256)) throw invalid("FILM_MEDIA_CHECKSUM_INVALID");
    return { checksumSha256: actual, byteSize: size };
  } catch (error) { await rm(path, { force: true }); throw error; }
}
export async function filmReadObjectFile(objects: FilmObjectStore, scope: FilmMediaScope, object: FilmMediaObject, path: string): Promise<void> {
  assertFilmObject(scope, object);
  await filmWriteStream(await objects.get(object.objectKey), path, object.byteSize, object.checksumSha256);
}
export async function filmReadImage(objects: FilmObjectStore, scope: FilmMediaScope, object: FilmMediaObject): Promise<{ mimeType: "image/png" | "image/jpeg" | "image/webp"; base64: string }> {
  assertFilmObject(scope, object);
  if (!["image/png", "image/jpeg", "image/webp"].includes(object.mimeType) || object.byteSize > FILM_IMAGE_MAX_BYTES) throw invalid();
  const chunks: Buffer[] = [], hash = createHash("sha256"); let size = 0;
  for await (const chunk of await objects.get(object.objectKey)) {
    size += chunk.length; if (size > object.byteSize || size > FILM_IMAGE_MAX_BYTES) throw invalid();
    chunks.push(Buffer.from(chunk)); hash.update(chunk);
  }
  if (size !== object.byteSize || hash.digest("hex") !== object.checksumSha256) throw invalid();
  return { mimeType: object.mimeType as "image/png" | "image/jpeg" | "image/webp", base64: Buffer.concat(chunks).toString("base64") };
}
interface ProbeStream { codec_type: string; codec_name: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string; tags?: Record<string, string>; side_data_list?: Array<{rotation?: number}> }
export interface FilmRawProbe { streams: ProbeStream[]; format: { duration?: string; format_name?: string } }
export async function filmProbe(path: string, tools: FilmMediaTools): Promise<FilmRawProbe> {
  const result = await execute(tools.ffprobeBin ?? "ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_streams", "-show_format", "-of", "json", path], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  return JSON.parse(result.stdout) as FilmRawProbe;
}
export async function filmDecode(path: string, tools: FilmMediaTools): Promise<void> {
  await execute(tools.ffmpegBin ?? "ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-xerror", "-threads", "2", "-protocol_whitelist", "file", "-i", path,
    "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], { timeout: 300_000, maxBuffer: 1024 * 1024 });
}
/** Container/audio duration cannot establish picture coverage. Inspect decoded frame presentation intervals. */
async function assertFilmVideoCoverage(path: string, tools: FilmMediaTools, expectedMs: number): Promise<void> {
  const result = await execute(tools.ffprobeBin ?? "ffprobe", ["-v", "error", "-threads", "2", "-protocol_whitelist", "file", "-select_streams", "v:0",
    "-show_frames", "-show_streams", "-show_entries", "stream=time_base:frame=best_effort_timestamp,duration,pkt_duration", "-of", "json", path],
  { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  try {
    const data = JSON.parse(result.stdout) as { streams?: Array<{ time_base?: string }>; frames?: Array<{ best_effort_timestamp?: number; duration?: number; pkt_duration?: number }> };
    const [n, d] = (data.streams?.[0]?.time_base ?? "").split("/").map(Number), tickMs = n! / d! * 1000;
    if (data.streams?.length !== 1 || !Number.isSafeInteger(n) || !Number.isSafeInteger(d) || n! <= 0 || d! <= 0
      || !Number.isFinite(tickMs) || !Array.isArray(data.frames) || !data.frames.length || data.frames.length > 600 * 120 + 1) throw invalid();
    const frames = data.frames.map(frame => {
      const pts = frame.best_effort_timestamp, duration = frame.duration ?? frame.pkt_duration;
      if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(duration) || duration! <= 0 || !Number.isSafeInteger(pts! + duration!)) throw invalid();
      return { start: pts! * tickMs, end: (pts! + duration!) * tickMs };
    }).sort((a, b) => a.start - b.start); // B-frame decode order is not presentation order.
    const first = frames[0]!; let end = first.end;
    if (first.start > 40 + 1e-6) throw invalid();
    for (let i = 1; i < frames.length; i++) {
      const frame = frames[i]!;
      // Keep at most one 25fps output-frame discontinuity; do not let distant endpoints conceal a missing interval.
      if (frame.start <= frames[i - 1]!.start || frame.start - end > 40 + 1e-6) throw invalid();
      end = Math.max(end, frame.end);
    }
    // The worker requires the complete requested source interval within 40ms. Retain the
    // old 250ms container/extra-tail limit, but never publish a picture-short source it must reject.
    if (expectedMs - end > 40 + 1e-6 || end - expectedMs > 250 + 1e-6) throw invalid();
  } catch { throw invalid("FILM_VIDEO_COVERAGE_INVALID"); }
}
export async function filmValidateVideo(path: string, tools: FilmMediaTools,
  expected: { contentType: "video/mp4" | "video/webm"; durationMs: number; aspectRatio: "9:16" | "16:9" | "1:1" }): Promise<FilmVideoProbe> {
  const hash = await filmHashFile(path), probe = await filmProbe(path, tools);
  const video = probe.streams.filter(s => s.codec_type === "video"), audio = probe.streams.filter(s => s.codec_type === "audio");
  const v = video[0], ratio = expected.aspectRatio === "9:16" ? 9 / 16 : expected.aspectRatio === "16:9" ? 16 / 9 : 1;
  const durationMs = Math.round(Number(probe.format.duration) * 1000);
  const [n, d] = (v?.avg_frame_rate ?? "0/1").split("/").map(Number), frameRate = n! / d!;
  if (video.length !== 1 || audio.length > 1 || probe.streams.length !== video.length + audio.length
    || !v || !Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height) || v.width! < 16 || v.height! < 16
    || v.width! > 8192 || v.height! > 8192 || Math.abs(v.width! / v.height! / ratio - 1) > 0.025
    || v.tags?.rotate && Number(v.tags.rotate) !== 0 || v.side_data_list?.some(x => x.rotation && x.rotation !== 0)
    || !Number.isFinite(frameRate) || frameRate < 1 || frameRate > 120 || !Number.isSafeInteger(durationMs)
    || durationMs < 1 || durationMs > 600000 || Math.abs(durationMs - expected.durationMs) > 250
    || !(expected.contentType === "video/mp4" ? probe.format.format_name?.split(",").includes("mp4") : probe.format.format_name?.split(",").includes("webm"))) throw invalid("FILM_VIDEO_PROFILE_INVALID");
  await assertFilmVideoCoverage(path, tools, expected.durationMs);
  await filmDecode(path, tools);
  return { width: v.width!, height: v.height!, durationMs, frameRate, videoCodec: v.codec_name,
    audioCodec: audio[0]?.codec_name ?? null, hasAudio: audio.length > 0, decoded: true, ...hash };
}

/** Stream one provider MP4 into a caller-owned temporary folder. Never pass a signed URL to FFmpeg. */
export async function filmDownloadVideo(output: MediaProviderOutput, adapter: MediaProviderAdapter,
  path: string, signal?: AbortSignal): Promise<void> {
  const deadline = AbortSignal.timeout(180_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let created = false;
  try {
    stop.throwIfAborted();
    if (output.kind !== "VIDEO" || output.retrieval.kind !== "URI" || adapter.providerKey !== "dashscope-media") throw invalid();
    const resolved = await adapter.resolveOutput(output);
    if (resolved.headers || !resolved.uri.startsWith("https://") || !output.retrieval.uri.startsWith("https://")
      || safeDashScopeMediaOutputUrl(resolved.uri) !== safeDashScopeMediaOutputUrl(output.retrieval.uri)) throw invalid();
    const url = new URL(resolved.uri);
    stop.throwIfAborted();
    const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
      const abort = () => reject(invalid());
      stop.addEventListener("abort", abort, { once: true });
      lookup(url.hostname, { all: true }).then(resolve, reject).finally(() => stop.removeEventListener("abort", abort));
    });
    if (!addresses.length || addresses.some(a => blockedAddress(a.address))) throw invalid();
    const first = addresses[0]!;
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      // No redirects, auth headers, implicit retries, connection reuse or secondary DNS lookup.
      const req = httpsRequest(url, { method: "GET", signal: stop, agent: false, servername: url.hostname,
        lookup: pinnedLookup(first.address, first.family) }, resolve);
      req.once("error", reject);
      req.end();
    });
    const type = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    const declared = response.headers["content-length"];
    if (response.statusCode !== 200 || response.headers["content-range"]
      || (type && type !== "video/mp4" && type !== "application/octet-stream")
      || (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")
      || (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) <= 0 || Number(declared) > FILM_VIDEO_MAX_BYTES))) {
      response.destroy(); throw invalid();
    }
    let size = 0;
    const file = createWriteStream(path, { flags: "wx", mode: 0o600 });
    file.once("open", () => { created = true; });
    await pipeline(response, new Transform({ transform(chunk: Buffer, _encoding, done) {
      size += chunk.byteLength;
      if (size > FILM_VIDEO_MAX_BYTES || (declared !== undefined && size > Number(declared))) return done(invalid());
      done(null, chunk);
    } }), file, { signal: stop });
    if (!response.complete || !size || (declared !== undefined && size !== Number(declared))) throw invalid();
  } catch {
    if (created) await rm(path, { force: true });
    // Never raise a network error containing the signed result URL.
    throw invalid("FILM_VIDEO_DOWNLOAD_FAILED");
  }
}

/** Same fixed result hosts / pinned public DNS policy as the established worker materializer. */
export async function filmDownloadOutput(output: MediaProviderOutput, adapter: MediaProviderAdapter): Promise<Buffer> {
  if (output.kind !== "IMAGE" && output.kind !== "AUDIO") throw invalid();
  const { uri } = await adapter.resolveOutput(output), maximum = FILM_IMAGE_MAX_BYTES;
  if (uri.startsWith("data:")) {
    const match = /^data:(image\/png|audio\/wav(?:;rate=44100)?|audio\/L16;rate=44100);base64,([A-Za-z0-9+/]+={0,2})$/.exec(uri);
    if (!match || match[2]!.length > Math.ceil(maximum / 3) * 4) throw invalid();
    const bytes = Buffer.from(match[2]!, "base64");
    if (!bytes.length || bytes.length > maximum || bytes.toString("base64") !== match[2]) throw invalid();
    if (!match[1]!.startsWith("audio/L16")) return bytes;
    if (bytes.length % 2 || bytes.length + 44 > maximum) throw invalid();
    const h = Buffer.alloc(44); h.write("RIFF"); h.writeUInt32LE(36 + bytes.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(88200, 28); h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(bytes.length, 40); return Buffer.concat([h, bytes]);
  }
  const url = new URL(uri);
  if (!["http:", "https:"].includes(url.protocol) || !/^dashscope-result-[a-z0-9-]+\.oss-cn-[a-z0-9-]+\.aliyuncs\.com$/.test(url.hostname)
    || url.username || url.password || url.hash || url.port && url.port !== "443") throw invalid();
  url.protocol = "https:";
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(a => blockedAddress(a.address))) throw invalid();
  const pinned: LookupFunction = (_host, options, callback) => {
    const a = addresses[0]!;
    if (options.all) (callback as unknown as (error: null, value: typeof addresses) => void)(null, [a]); else callback(null, a.address, a.family);
  };
  return new Promise<Buffer>((resolve, reject) => {
    const req = httpsRequest(url, { method: "GET", lookup: pinned, signal: AbortSignal.timeout(120_000) }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(invalid("FILM_MEDIA_DOWNLOAD_FAILED")); return; }
      let size = 0; const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maximum) { res.destroy(); reject(invalid()); } else chunks.push(chunk); });
      res.on("end", () => size ? resolve(Buffer.concat(chunks)) : reject(invalid())); res.on("error", () => reject(invalid("FILM_MEDIA_DOWNLOAD_FAILED")));
      res.on("aborted", () => reject(invalid("FILM_MEDIA_DOWNLOAD_FAILED")));
    });
    req.on("error", () => reject(invalid("FILM_MEDIA_DOWNLOAD_FAILED"))); req.end();
  });
}

export async function filmMaterialize(bytes: Uint8Array, kind: "IMAGE" | "AUDIO", tools: FilmMediaTools,
  frameCrop?: "1024x1536-to-9:16"): Promise<{ bytes: Buffer; mimeType: "image/png" | "audio/wav"; width?: number; height?: number; durationMs?: number }> {
  if (bytes.byteLength < 1 || bytes.byteLength > FILM_IMAGE_MAX_BYTES) throw invalid();
  await mkdir(tools.workDir, { recursive: true }); const dir = await mkdtemp(join(tools.workDir, "film-generated-"));
  try {
    const input = join(dir, "source"), output = join(dir, kind === "IMAGE" ? "output.png" : "output.wav");
    await writeFile(input, bytes, { flag: "wx", mode: 0o600 });
    const before = await filmProbe(input, tools), v = before.streams.filter(s => s.codec_type === "video"), a = before.streams.filter(s => s.codec_type === "audio");
    if (kind === "IMAGE" ? v.length !== 1 || a.length !== 0 || !["png", "mjpeg", "webp"].includes(v[0]!.codec_name) : a.length !== 1 || v.length !== 0) throw invalid();
    if (kind === "IMAGE" && (!v[0]!.width || !v[0]!.height || v[0]!.width > 8192 || v[0]!.height > 8192)) throw invalid();
    // Fixed portrait crop for a generated 2:3 frame. Never accept an arbitrary filter expression.
    if (frameCrop && (kind !== "IMAGE" || v[0]?.codec_name !== "png" || v[0].width !== 1024 || v[0].height !== 1536)) throw invalid();
    await execute(tools.ffmpegBin ?? "ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-xerror", "-threads", "2", "-protocol_whitelist", "file", "-i", input,
      ...(frameCrop ? ["-vf", "crop=864:1536:80:0"] : []),
      ...(kind === "IMAGE" ? ["-frames:v", "1", "-c:v", "png"] : ["-vn", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le"]), output], { timeout: 120_000, maxBuffer: 1024 * 1024 });
    const hash = await filmHashFile(output, FILM_IMAGE_MAX_BYTES), after = await filmProbe(output, tools); await filmDecode(output, tools);
    const durationMs = Math.round(Number(after.format.duration) * 1000);
    if (kind === "AUDIO" && (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 180000)) throw invalid();
    const body = await readFile(output); if (body.length !== hash.byteSize) throw invalid();
    return kind === "IMAGE" ? { bytes: body, mimeType: "image/png", width: after.streams[0]!.width!, height: after.streams[0]!.height! }
      : { bytes: body, mimeType: "audio/wav", durationMs };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
