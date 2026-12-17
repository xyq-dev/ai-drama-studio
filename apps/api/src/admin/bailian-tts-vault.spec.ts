import { createCipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BailianTtsConflict, BailianTtsVault, type BailianTtsRecord } from "./bailian-tts-vault";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rename: vi.fn(original.rename) };
});

const key = "sk-tts-synthetic-fixture";
const record: BailianTtsRecord = {
  revision: 1, apiKey: key, workspaceId: "ws-test", enabled: false, generationEnabled: true,
  recommendationEnabled: true, maxCallsPerDay: 100, verification: "untested", verifiedAt: null,
};
const unavailable = { status: 503, code: "ADMIN_CONFIG_STORAGE_UNAVAILABLE" };
const directories: string[] = [];

async function fixture() {
  const dir = await fs.mkdtemp(join(tmpdir(), "ads-tts-"));
  directories.push(dir);
  await fs.chmod(dir, 0o700);
  const path = join(dir, "models.enc");
  const file = join(dir, "bailian-tts.enc");
  const masterKey = randomBytes(32);
  const open = () => new BailianTtsVault({ path, masterKey });
  return { dir, path, file, masterKey, open, vault: open() };
}

afterEach(async () => {
  vi.mocked(fs.rename).mockReset();
  await Promise.all(directories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("Bailian TTS private settings", () => {
  it("does not initialize on read, encrypts only the new sibling and returns fresh records", async () => {
    const { vault, open, dir, path, file, masterKey } = await fixture();
    expect(await vault.read()).toBeNull();
    expect(await fs.readdir(dir)).toEqual([]);
    await fs.writeFile(path, "existing models", { mode: 0o600 });
    await vault.write(record);
    expect(await fs.readFile(path, "utf8")).toBe("existing models");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(file + ".initialized")).mode & 0o777).toBe(0o600);
    const stored = await fs.readFile(file, "utf8");
    for (const value of [key, "apiKey", "ws-test", "verifiedAt"]) expect(stored).not.toContain(value);
    expect(JSON.stringify(vault)).not.toContain(JSON.stringify(masterKey));
    const current = await vault.read();
    if (current) current.apiKey = null;
    expect(await open().read()).toEqual(record);
  });

  it("persists an interrupted trial and accepts a later result with a fresh nonce", async () => {
    const { vault, file, open } = await fixture();
    await vault.write({ ...record, verification: "unknown" });
    const first = JSON.parse(await fs.readFile(file, "utf8"));
    expect((await open().read())?.verification).toBe("unknown");
    const next: BailianTtsRecord = { ...record, revision: 2, verification: "passed", verifiedAt: new Date().toISOString() };
    await open().write(next);
    expect(await vault.read()).toEqual(next);
    expect(JSON.parse(await fs.readFile(file, "utf8")).nonce).not.toBe(first.nonce);
    await vault.write({ ...record, revision: 3, workspaceId: "", apiKey: null });
    expect(await open().read()).toMatchObject({ revision: 3, apiKey: null, enabled: false });
  });

  it("rejects stale drafts and lost updates by independent writers", async () => {
    const { vault, open } = await fixture();
    await expect(vault.write({ ...record, revision: 2 })).rejects.toBeInstanceOf(BailianTtsConflict);
    const candidates = [record, { ...record, maxCallsPerDay: 500 }];
    const results = await Promise.allSettled(candidates.map(candidate => open().write(candidate)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.find(result => result.status === "rejected");
    expect(loser?.reason).toBeInstanceOf(BailianTtsConflict);
    expect(await vault.read()).toEqual(candidates[results.findIndex(result => result.status === "fulfilled")]);
    await expect(open().write(record)).rejects.toBeInstanceOf(BailianTtsConflict);
  });

  it("does not take over another process's lock, and reads the last complete revision", async () => {
    const { vault, file } = await fixture();
    await vault.write(record);
    await fs.writeFile(file + ".lock", "busy", { mode: 0o600 });
    await expect(vault.write({ ...record, revision: 2 })).rejects.toBeInstanceOf(BailianTtsConflict);
    expect(await fs.readFile(file + ".lock", "utf8")).toBe("busy");
    expect(await vault.read()).toEqual(record);
  });

  it("keeps the previous ciphertext when rename fails and suppresses raw errors", async () => {
    const { vault, dir, file } = await fixture();
    await vault.write(record);
    const saved = await fs.readFile(file);
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error(key));
    const write = vault.write({ ...record, revision: 2 });
    await expect(write).rejects.toMatchObject(unavailable);
    await expect(write).rejects.not.toThrow(key);
    expect(await fs.readFile(file)).toEqual(saved);
    expect((await fs.readdir(dir)).sort()).toEqual(["bailian-tts.enc", "bailian-tts.enc.initialized"]);
    await vault.write({ ...record, revision: 2 });
  });

  it("will not reset a missing managed file after restart", async () => {
    const { open, vault, file } = await fixture();
    await vault.write(record);
    await fs.unlink(file);
    await expect(open().read()).rejects.toMatchObject(unavailable);
    await expect(open().write(record)).rejects.toMatchObject(unavailable);
  });

  it("requires the correct key and the TTS authentication domain", async () => {
    const { vault, path, file, masterKey } = await fixture();
    await vault.write(record);
    await expect(new BailianTtsVault({ path, masterKey: randomBytes(32) }).read()).rejects.toMatchObject(unavailable);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
    cipher.setAAD(Buffer.from("ai-drama-studio.feature-config.v1"));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
    const { format } = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ format, nonce: nonce.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }));
    await expect(vault.read()).rejects.toMatchObject(unavailable);
  });

  it.each(["mode", "directory", "symlink", "hardlink", "corrupt", "oversized", "marker"])("rejects unsafe storage (%s) on read and write", async issue => {
    const { dir, vault, file, open } = await fixture();
    await vault.write(record);
    if (issue === "mode") await fs.chmod(file, 0o640);
    if (issue === "directory") await fs.chmod(dir, 0o755);
    if (issue === "symlink") {
      await fs.rename(file, file + ".bak");
      await fs.symlink(file + ".bak", file);
    }
    if (issue === "hardlink") await fs.link(file, file + ".copy");
    if (issue === "corrupt") await fs.writeFile(file, key);
    if (issue === "oversized") await fs.writeFile(file, Buffer.alloc(32_768));
    if (issue === "marker") await fs.writeFile(file + ".initialized", "changed");
    const read = open().read();
    await expect(read).rejects.toMatchObject(unavailable);
    await expect(read).rejects.not.toThrow(key);
    await expect(vault.write({ ...record, revision: 2 })).rejects.toMatchObject(unavailable);
  });

  it("rejects unsafe configuration and invalid records before creating files", async () => {
    const { vault, file, dir, masterKey, path } = await fixture();
    expect(() => new BailianTtsVault({ path: "relative", masterKey })).toThrow();
    expect(() => new BailianTtsVault({ path: file, masterKey })).toThrow();
    expect(() => new BailianTtsVault({ path, masterKey: randomBytes(16) })).toThrow();
    for (const change of [{ apiKey: "sk-sp-plan-key" }, { workspaceId: "external.example" },
      { maxCallsPerDay: 0 }, { maxCallsPerDay: 10001 }, { privateValue: key }]) {
      await expect(vault.write({ ...record, ...change })).rejects.toMatchObject({ code: "ADMIN_CONFIG_INVALID" });
    }
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
