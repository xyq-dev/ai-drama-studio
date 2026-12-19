import type { INestApplication } from "@nestjs/common";
import { FILM_EDIT_IMPORT_MAX_BYTES } from "@ai-drama/contracts";
import type { IncomingMessage } from "node:http";

export const DEFAULT_JSON_BODY_BYTES = 300 * 1024;
export const FILM_START_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const FILM_REVISION_JSON_BODY_BYTES = 4 * 1024 * 1024;
export const IMAGE_UPLOAD_BODY_BYTES = 8 * 1024 * 1024;

// Match only the create and preflight routes, including its optional trailing slash/query.
// Decoding the project parameter mirrors Express; encoded path separators still fail the UUID check.
function isFilmStartJson(request: IncomingMessage): boolean {
  if (request.method !== "POST" || request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return false;
  if (/^\/api\/v1\/film-runs\/preflight\/?$/i.test((request.url ?? "").split("?", 1)[0]!)) return true;
  const match = /^\/api\/v1\/projects\/([^/]+)\/film-runs\/?$/i.exec((request.url ?? "").split("?", 1)[0]!);
  if (!match) return false;
  try { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decodeURIComponent(match[1]!)); }
  catch { return false; }
}

// Only artifact revisions need this envelope; all three route identities must match the controller's UUID rule.
function isFilmRevisionJson(request: IncomingMessage): boolean {
  if (request.method !== "POST" || request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return false;
  const match = /^\/api\/v1\/projects\/([^/]+)\/film-runs\/([^/]+)\/artifacts\/([^/]+)\/revisions\/?$/i.exec((request.url ?? "").split("?", 1)[0]!);
  if (!match) return false;
  try { return match.slice(1).every(value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decodeURIComponent(value))); }
  catch { return false; }
}

// The API does not depend on @types/express; retain the narrow Express-adapter surface used at bootstrap.
interface BodyParserApplication {
  useBodyParser(type: "json" | "raw", options: {
    limit: number; type?: string[] | ((request: IncomingMessage) => boolean);
  }): void;
}

export function registerApiBodyParsers(app: INestApplication): void {
  const expressApp = app as unknown as BodyParserApplication;
  // 120,000 UTF-16 units plus every bounded start field fit under 2 MiB, even with \uXXXX strings.
  // Keep this before the ordinary parser: Express skips bodies already parsed by the scoped parser.
  expressApp.useBodyParser("json", { limit: FILM_START_JSON_BODY_BYTES, type: isFilmStartJson });
  // The unchanged 512 KiB artifact-content cap can expand to about 3 MiB in an ASCII \uXXXX JSON envelope.
  expressApp.useBodyParser("json", { limit: FILM_REVISION_JSON_BODY_BYTES, type: isFilmRevisionJson });
  expressApp.useBodyParser("json", { limit: DEFAULT_JSON_BODY_BYTES });
  // Casting stores photos and evidence privately. Apply the smaller limit before
  // buffering, without changing the 8 MiB limit for storyboard images.
  expressApp.useBodyParser("raw", {
    limit: 4 * 1024 * 1024,
    type: request => request.method === "POST" && /^\/api\/v1\/casting\/files\/?(?:\?|$)/i.test(request.url ?? "") &&
      /^image\/(png|jpeg)(?:;|$)/i.test(request.headers["content-type"] ?? ""),
  });
  // Bound imported PCM before the wider raw image parser buffers it. Plain edits use the ordinary JSON limit.
  expressApp.useBodyParser("raw", {
    limit: FILM_EDIT_IMPORT_MAX_BYTES,
    type: request => request.method === "POST" && /^\/api\/v1\/projects\/[^/]+\/film-runs\/[^/]+\/edit-preview\/?(?:\?|$)/i.test(request.url ?? "") &&
      request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() === "application/octet-stream",
  });
  // Existing UploadSession image PUT bodies; video streams are deliberately not consumed here.
  expressApp.useBodyParser("raw", {
    limit: IMAGE_UPLOAD_BODY_BYTES,
    type: ["image/png", "image/jpeg", "image/webp", "application/octet-stream"],
  });
}
