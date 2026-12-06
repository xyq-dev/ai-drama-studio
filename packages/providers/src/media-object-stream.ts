import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface MediaFilePut {
  key: string; path: string; byteSize: number; contentType: string; checksumSha256: string; ifNoneMatch: "*";
}
export interface MediaStreamPut extends Omit<MediaFilePut, "path"> { stream: AsyncIterable<Uint8Array> }
export const MEDIA_STREAM_MAX_BYTES = 512 * 1024 * 1024;
const invalid = () => new Error("MEDIA_OBJECT_INPUT_INVALID");
export async function verifiedMediaFile(input: MediaFilePut): Promise<{ md5: string }> {
  if (input.ifNoneMatch !== "*" || !Number.isSafeInteger(input.byteSize) || input.byteSize < 1
    || input.byteSize > MEDIA_STREAM_MAX_BYTES || !/^[a-f0-9]{64}$/.test(input.checksumSha256)
    || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(input.contentType)) throw invalid();
  const info = await stat(input.path);
  if (!info.isFile() || info.size !== input.byteSize) throw invalid();
  const sha = createHash("sha256"), md5 = createHash("md5"); let size = 0;
  for await (const chunk of createReadStream(input.path)) {
    size += chunk.length; if (size > input.byteSize) throw invalid();
    sha.update(chunk); md5.update(chunk);
  }
  if (size !== input.byteSize || sha.digest("hex") !== input.checksumSha256) throw invalid();
  return { md5: md5.digest("base64") };
}

/** Spooling permits native COS/OSS Content-MD5 validation without buffering a video in memory. */
export async function withMediaStreamFile<T>(input: MediaStreamPut, work: (file: MediaFilePut) => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 1 || input.byteSize > MEDIA_STREAM_MAX_BYTES) throw invalid();
  const directory = await mkdtemp(join(tmpdir(), "ads-object-")), path = join(directory, "body");
  let size = 0;
  try {
    await pipeline(Readable.from(input.stream), new Transform({ transform(chunk: Buffer, _encoding, done) {
      size += chunk.length; done(size > input.byteSize || size > MEDIA_STREAM_MAX_BYTES ? invalid() : null, chunk);
    } }), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal: AbortSignal.timeout(10 * 60_000) });
    if (size !== input.byteSize) throw invalid();
    return await work({ ...input, path });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
