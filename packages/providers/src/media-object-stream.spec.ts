import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createManagedStorageClient, type ManagedStorageRequest } from "./managed-storage-client";
import { ManagedStorageRouter } from "./managed-storage-router";
import { withMediaStreamFile } from "./media-object-stream";

const bytes = Buffer.alloc(131073, 8), checksumSha256 = createHash("sha256").update(bytes).digest("hex");
const input = { key: "film-media/workspace/project/run/upload/object.mp4", byteSize: bytes.length, checksumSha256, contentType: "video/mp4", ifNoneMatch: "*" as const };
describe("large immutable object streaming", () => {
  it.each(["cos", "oss"] as const)("streams %s using its native signer, durable prefix, private ACL and checksum", async provider => {
    const dir = await mkdtemp(join(tmpdir(), "storage-stream-")), path = join(dir, "video"); await writeFile(path, bytes);
    const region = provider === "cos" ? "ap-guangzhou" : "cn-hangzhou", requests: ManagedStorageRequest[] = [];
    const transport = vi.fn(async (r: ManagedStorageRequest) => {
      requests.push(r);
      if (r.method === "GET") return { status: 200, headers: {}, body: (async function* () { yield Buffer.from("<VersioningConfiguration/>"); })() };
      expect(r.body).not.toBeInstanceOf(Uint8Array);
      const chunks: Buffer[] = []; for await (const chunk of r.body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(bytes);
      return { status: 200, headers: {}, body: (async function* () { yield Buffer.alloc(0); })() };
    });
    const client = createManagedStorageClient({ provider, region, bucket: provider === "cos" ? "sample-1250000000" : "sample", prefix: "studio",
      endpoint: provider === "cos" ? `https://cos.${region}.myqcloud.com` : `https://oss-${region}.aliyuncs.com`, accessKeyId: "fixture-access", secretAccessKey: "fixture-secret", forcePathStyle: false }, { transport });
    try {
      expect(await client.putFile({ ...input, path })).toBe("created");
      const r = requests[1]!; expect(r.url.pathname).toBe(`/studio/${input.key}`); expect(r.headers["content-length"]).toBe(String(bytes.length));
      expect(r.headers["content-md5"]).toBe(createHash("md5").update(bytes).digest("base64")); expect(r.headers[`x-${provider}-forbid-overwrite`]).toBe("true");
      expect(r.headers[`x-${provider}-${provider === "oss" ? "object-" : ""}acl`]).toBe("private"); expect(r.timeoutMs).toBe(600000);
      await expect(client.putFile({ ...input, path, checksumSha256: "0".repeat(64) })).rejects.toThrow("MEDIA_OBJECT_INPUT_INVALID"); expect(transport).toHaveBeenCalledTimes(2);
    } finally { client.destroy(); await rm(dir, { recursive: true, force: true }); }
  });
  it("reserves the same durable authority for streamed uploads and never falls back to a buffer client", async () => {
    const order: string[] = [], authority = { reserve: vi.fn(async () => { order.push("reserve"); return { source: "managed" as const, configuration: {} as never }; }), resolve: vi.fn() };
    const client = { put: vi.fn(), get: vi.fn(), putFile: vi.fn(async (i: { path: string }) => { order.push("stream"); expect(await readFile(i.path)).toEqual(bytes); return "created" as const; }), destroy: vi.fn() };
    const router = new ManagedStorageRouter(authority, {}, () => client);
    expect(await router.putStream({ ...input, stream: (async function* () { yield bytes.subarray(0, 6); yield bytes.subarray(6); })() })).toBe("created");
    expect(order).toEqual(["reserve", "stream"]); expect(client.put).not.toHaveBeenCalled(); expect(client.destroy).toHaveBeenCalledOnce();
  });
  it("rejects oversized declarations before consuming input and removes a truncated spool", async () => {
    let consumed = false; const stream = (async function* () { consumed = true; yield bytes; })();
    await expect(withMediaStreamFile({ ...input, byteSize: 512 * 1024 * 1024 + 1, stream }, async () => undefined)).rejects.toThrow(); expect(consumed).toBe(false);
    const work = vi.fn(); await expect(withMediaStreamFile({ ...input, stream: (async function* () { yield bytes.subarray(0, 5); })() }, work)).rejects.toThrow(); expect(work).not.toHaveBeenCalled();
  });
});
