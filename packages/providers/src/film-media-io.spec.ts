import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILM_VIDEO_MAX_BYTES } from "@ai-drama/contracts";
import { filmDownloadVideo } from "./film-media-io";
import type { MediaProviderAdapter, MediaProviderOutput } from "./media-adapter";

const net = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: net.lookup }));
vi.mock("node:https", () => ({ request: net.request }));

const uri = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/clip.mp4?signature=private";
const output: MediaProviderOutput = { kind: "VIDEO", retrieval: { kind: "URI", uri } };
const adapter = (url = uri, headers?: Record<string, string>): MediaProviderAdapter => ({
  providerKey: "dashscope-media", resolveOutput: async () => ({ uri: url, headers }),
  capabilities: () => ["video.generate"], submit: vi.fn(), inspect: vi.fn(),
});
const address = { address: "8.8.8.8", family: 4 };
let dir: string, path: string;
function reply(headers: Record<string, string> = { "content-type": "video/mp4" }, statusCode = 200, complete = true) {
  net.request.mockImplementation((_url, _options, cb) => Object.assign(new EventEmitter(), {
    end() {
      const body = Readable.from([Buffer.from("abc"), Buffer.from("def")]);
      cb(Object.assign(body, { headers, statusCode, complete }));
    },
  }));
}

beforeEach(async () => {
  vi.resetAllMocks();
  net.lookup.mockResolvedValue([address]);
  dir = await mkdtemp(join(tmpdir(), "film-download-"));
  path = join(dir, "clip.mp4");
  reply();
});
afterEach(async () => { await rm(dir, { force: true, recursive: true }); });

describe("film video download with simulated DNS and HTTPS", () => {
  it("uses only the approved result URL, verified IP and a new TLS connection", async () => {
    await filmDownloadVideo(output, adapter(), path);
    expect(await readFile(path, "utf8")).toBe("abcdef");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(net.lookup).toHaveBeenCalledWith(new URL(uri).hostname, { all: true });
    expect(net.request).toHaveBeenCalledTimes(1);
    const [url, options] = net.request.mock.calls[0]!;
    expect(url.href).toBe(uri);
    expect(options).toMatchObject({ method: "GET", servername: new URL(uri).hostname, agent: false });
    expect(options.headers).toBeUndefined();
    const resolve = vi.fn();
    options.lookup("unused", { all: true }, resolve);
    expect(resolve).toHaveBeenCalledWith(null, [address]);
  });
  it("refuses unsafe references, authorization forwarding and object substitution before DNS", async () => {
    for (const url of ["https://localhost/clip", uri.replace("https:", "http:"), uri.replace(".com/", ".com:8443/"),
      uri.replace(".com/", ".com.bad.test/"), uri + "#secret", uri.replace("//", "//user@")]) {
      await expect(filmDownloadVideo({ ...output, retrieval: { kind: "URI", uri: url } }, adapter(url), path)).rejects.toThrow();
    }
    await expect(filmDownloadVideo(output, adapter(uri + "2"), path)).rejects.toThrow();
    await expect(filmDownloadVideo(output, adapter(uri, { Authorization: "private" }), path)).rejects.toThrow();
    expect(net.lookup).not.toHaveBeenCalled();
    expect(net.request).not.toHaveBeenCalled();
  });
  it("never connects on cancellation, missing DNS or mixed public and private answers", async () => {
    await expect(filmDownloadVideo(output, adapter(), path, AbortSignal.abort())).rejects.toThrow("FILM_VIDEO_DOWNLOAD_FAILED");
    expect(net.lookup).not.toHaveBeenCalled();
    for (const addresses of [[], [address, { address: "127.0.0.1", family: 4 }], [{ address: "::1", family: 6 }]]) {
      net.lookup.mockResolvedValueOnce(addresses);
      await expect(filmDownloadVideo(output, adapter(), path)).rejects.toThrow("FILM_VIDEO_DOWNLOAD_FAILED");
    }
    expect(net.request).not.toHaveBeenCalled();
  });
  it("rejects redirects, non-video responses, partial transfers and invalid sizes; removes partial output", async () => {
    const cases: Array<[Record<string, string>, number?, boolean?]> = [
      [{ location: uri }, 302], [{ "content-type": "text/html" }], [{ "content-encoding": "gzip" }],
      [{ "content-range": "bytes 0-5/6" }], [{}, 200, false], [{ "content-length": "4" }], [{ "content-length": "7" }],
      [{ "content-length": String(FILM_VIDEO_MAX_BYTES + 1) }], [{ "content-length": "0" }], [{ "content-length": "abc" }],
    ];
    for (const args of cases) {
      reply(...args);
      await expect(filmDownloadVideo(output, adapter(), path)).rejects.toThrow("FILM_VIDEO_DOWNLOAD_FAILED");
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(net.request).toHaveBeenCalledTimes(cases.length);
  });
  it("never replaces or removes an existing destination", async () => {
    await writeFile(path, "original");
    await expect(filmDownloadVideo(output, adapter(), path)).rejects.toThrow("FILM_VIDEO_DOWNLOAD_FAILED");
    expect(await readFile(path, "utf8")).toBe("original");
  });
});
