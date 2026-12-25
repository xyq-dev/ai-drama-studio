import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { AdminHttpError } from "./admin-auth";

const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const envelopeSchema = z.object({
  format: z.string(), nonce: z.string(), tag: z.string(), ciphertext: z.string(),
}).strict();

export class PrivateSettingsConflict extends Error {
  readonly code = "ADMIN_CONFIG_CONFLICT";
  constructor() { super("ADMIN_CONFIG_CONFLICT"); this.name = "PrivateSettingsConflict"; }
}

const storageError = () => new AdminHttpError(503, "ADMIN_CONFIG_STORAGE_UNAVAILABLE");

function decode(value: string, length?: number): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value || (length !== undefined && bytes.length !== length)) throw storageError();
  return bytes;
}

async function readPrivate(file: string, maxBytes: number): Promise<Buffer | null> {
  let handle: fs.FileHandle;
  try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid!() ||
      (stat.mode & 0o777) !== 0o600 || !stat.size || stat.size > maxBytes) throw storageError();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw storageError();
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function replacePrivate(file: string, bytes: Buffer): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, CREATE, 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
  const directory = await fs.open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Secrets live outside releases, alongside models.enc, with a separate GCM authentication domain. */
export class PrivateSettingsVault<T extends { revision: number }> {
  private readonly aad: Buffer;
  private readonly markerBytes: Buffer;
  readonly #masterKey: Buffer;
  private readonly file: string;
  private readonly marker: string;
  private readonly lock: string;
  private observed = false;

  constructor(config: { path: string; masterKey: Buffer }, private readonly spec: {
    format: string; filename: string; schema: z.ZodType<T>; maxBytes: number;
  }) {
    this.aad = Buffer.from(spec.format);
    this.markerBytes = Buffer.from(spec.format + ".initialized\n");
    if (!process.geteuid || !isAbsolute(config.path) || !Buffer.isBuffer(config.masterKey) || config.masterKey.length !== 32) throw storageError();
    const models = resolve(config.path);
    this.file = join(dirname(models), spec.filename);
    if (dirname(this.file) !== dirname(models)) throw storageError();
    this.marker = this.file + ".initialized";
    this.lock = this.file + ".lock";
    if ([this.file, this.marker, this.lock].includes(models)) throw storageError();
    this.#masterKey = Buffer.from(config.masterKey);
  }

  private async checkDirectory() {
    const directory = dirname(this.file);
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o700 ||
      await fs.realpath(directory) !== directory) throw storageError();
  }

  private encrypt(record: T) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#masterKey, nonce);
    cipher.setAAD(this.aad);
    const plaintext = Buffer.from(JSON.stringify(record));
    try {
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return Buffer.from(JSON.stringify({
        format: this.spec.format, nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }));
    } finally { plaintext.fill(0); }
  }

  /** No file means unmanaged only until the first save. A missing managed file must never restore an environment key. */
  async read(): Promise<T | null> {
    try {
      await this.checkDirectory();
      const marker = await readPrivate(this.marker, this.spec.maxBytes);
      if (marker && !marker.equals(this.markerBytes)) throw storageError();
      const bytes = await readPrivate(this.file, this.spec.maxBytes);
      if (!bytes) {
        if (marker || this.observed) throw storageError();
        return null;
      }
      const envelope = envelopeSchema.parse(JSON.parse(bytes.toString()));
      if (envelope.format !== this.spec.format) throw storageError();
      const decipher = createDecipheriv("aes-256-gcm", this.#masterKey, decode(envelope.nonce, 12));
      decipher.setAAD(this.aad);
      decipher.setAuthTag(decode(envelope.tag, 16));
      const plaintext = decipher.update(decode(envelope.ciphertext));
      try {
        decipher.final();
        const record = this.spec.schema.parse(JSON.parse(plaintext.toString()));
        this.observed = true;
        return record;
      } finally { plaintext.fill(0); }
    } catch { throw storageError(); }
  }

  /** The caller supplies the next revision. O_EXCL protects the read/compare/rename across API processes. */
  async write(record: T): Promise<void> {
    const checked = this.spec.schema.safeParse(record);
    if (!checked.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
    try {
      await this.checkDirectory();
      const lock = await fs.open(this.lock, CREATE, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new PrivateSettingsConflict();
        throw error;
      });
      try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        const current = await this.read();
        if (checked.data.revision !== (current?.revision ?? 0) + 1) throw new PrivateSettingsConflict();
        const bytes = this.encrypt(checked.data);
        if (bytes.length > this.spec.maxBytes) throw storageError();
        await replacePrivate(this.file, bytes);
        this.observed = true;
        if (!await readPrivate(this.marker, this.spec.maxBytes)) await replacePrivate(this.marker, this.markerBytes);
      } finally {
        try { await lock.close(); } finally { await fs.unlink(this.lock); }
      }
    } catch (error) {
      if (error instanceof PrivateSettingsConflict) throw error;
      throw storageError();
    }
  }
}
