import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  createPostgresPool, JobPersistenceService, MediaAssetStore, PostgresFilmProductionStore, PostgresSpeechStore,
  RealMediaStore, RuntimeStore, type PostgresPool,
} from "@ai-drama/database";
import { MediaS3Client } from "@ai-drama/providers";
import { hashPassword } from "../auth/password-hash";
import { loadApiEnv } from "../config/env";
import { StudioRuntime } from "./studio.runtime";

vi.mock("@ai-drama/database", async (original) => ({
  ...await original<typeof import("@ai-drama/database")>(), createPostgresPool: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(createPostgresPool).mockReset();
});

it.each([false, true])("keeps retired channels inaccessible even when the isolated film runtime is opted in (%s)", async (optIn) => {
  const workspace = randomUUID(), project = randomUUID(), shot = randomUUID(), asset = randomUUID();
  const network = vi.fn(async () => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", network);
  const query = vi.fn(async (sql: string) => {
    if (sql === "SELECT to_regclass('storage_settings_state') IS NOT NULL AS present") return { rows: [{ present: false }] };
    throw new Error("Unexpected SQL");
  });
  const connect = vi.fn(async () => { throw new Error("Unexpected transaction"); });
  vi.mocked(createPostgresPool).mockReturnValue({ query, connect, end: async () => undefined, totalCount: 0 } as unknown as PostgresPool);
  vi.spyOn(RuntimeStore.prototype, "requireActiveWorkspace").mockResolvedValue(workspace);
  vi.spyOn(RealMediaStore.prototype, "storageReady").mockResolvedValue(true);
  vi.spyOn(PostgresSpeechStore.prototype, "storageReady").mockResolvedValue(true);
  vi.spyOn(PostgresSpeechStore.prototype, "requireProject").mockResolvedValue(undefined);
  vi.spyOn(PostgresFilmProductionStore.prototype, "storageReady").mockResolvedValue(true);
  const runnable = vi.spyOn(PostgresFilmProductionStore.prototype, "runnable").mockResolvedValue([]);
  const consume = vi.spyOn(RealMediaStore.prototype, "consumeAuthorization");
  vi.spyOn(JobPersistenceService.prototype, "createAndQueueWorkflowJob").mockImplementation(async (_scope, prepare) => {
    if (typeof prepare === "function") await prepare({} as never);
    throw new Error("A retired provider job must never be queued");
  });
  const runtime = await StudioRuntime.open(loadApiEnv({
    NODE_ENV: "production", APP_WORKSPACE_ID: workspace, DATABASE_URL: "postgresql://127.0.0.1:1/offline", REDIS_URL: "redis://127.0.0.1:1",
    SITE_AUTH_ENABLED: "true", SITE_AUTH_PUBLIC_ORIGIN: "https://drama.example.test",
    SITE_AUTH_PASSWORD_HASH: await hashPassword("test-only-login", { log2N: 15, r: 8, p: 1, saltBytes: 16, keyBytes: 32 }),
    S3_ENDPOINT: "http://127.0.0.1:1", S3_REGION: "us-east-1", S3_BUCKET: "archive", S3_ACCESS_KEY_ID: "unused", S3_SECRET_ACCESS_KEY: "unused",
    FILM_PRODUCTION_ENABLED: "true", FILM_PRODUCTION_ALLOW_PRODUCTION: "true",
    ...(optIn ? { FILM_AUTO_VIDEO_ENABLED: "true", FILM_AUTO_BUDGET_CNY: "35.50", FILM_AUTO_MAX_CALLS: "60",
      FILM_TEXT_MAX_CNY: "1", FILM_VISION_MAX_CNY: "0.05", DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "0.01" } : {}),
    REAL_MEDIA_ENABLED: "true", REAL_MEDIA_ALLOW_PRODUCTION: "true", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 7).toString("base64"),
    DASHSCOPE_MEDIA_API_KEY: "retired-example", DASHSCOPE_MEDIA_PRICE_IMAGE: "0.01", REAL_MEDIA_PRICE_VERSION: "v1",
    MINIMAX_API_KEY: "retired-voice", MINIMAX_TTS_PRICE_CHARACTER: "0.01",
  }));
  try {
    const media = runtime.realMedia!;
    expect(await media.capabilities(project)).toMatchObject({ readAvailable: true, available: false, capabilities: [] });
    expect(await runtime.speech!.capabilities(project)).toMatchObject({ body: { available: false, voices: [] } });
    const options = await runtime.filmProduction!.options();
    expect(options).toMatchObject({ enabled: optIn, videoGenerationEnabled: optIn, executorReady: false, storageReady: true });
    if (optIn) {
      expect(options.autoVideo).toMatchObject({ maximumAmount: "35.50", maxCalls: 60, currency: "CNY" });
      expect(options.blockers.map(b => b.code)).toContain("FILM_TEXT_MODEL_UNAVAILABLE");
      expect(JSON.stringify(options)).not.toContain("retired-example");
      await expect(runtime.filmProduction!.preflight({ policy: { autoVideo: true, maximumAmount: "35.50", autoConfigVersion: options.autoVideo!.configVersion } }))
        .rejects.toMatchObject({ code: "FILM_EXECUTOR_UNAVAILABLE" });
    } else {
      await runtime.filmProduction!.maintain();
      expect(runnable).toHaveBeenCalledOnce();
      await expect(runtime.filmProduction!.preflight({ policy: { autoVideo: true, maximumAmount: "1", autoConfigVersion: "previous" } }))
        .rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    }
    for (const capability of ["image.generate", "video.generate", "audio.tts", "audio.music"]) {
      await expect(media.quote(project, shot, { capability })).rejects.toMatchObject({ code: "REAL_MEDIA_NOT_READY" });
    }
    await expect(media.authorize(project, { quoteId: shot, maximumAmount: "0.10", confirmSinglePaidOperation: true }))
      .rejects.toMatchObject({ code: "REAL_MEDIA_NOT_READY" });
    await expect(media.generate(project, shot, { quoteId: shot, budgetAuthorizationId: asset },
      { actorId: "creator", traceId: "archive", idempotencyKey: "prior-quote" })).rejects.toMatchObject({ code: "REAL_MEDIA_NOT_READY" });
    expect(consume).not.toHaveBeenCalled();

    const bytes = Buffer.from("verified-old-image");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const objectKey = `real-media/${workspace}/${project}/${shot}/${asset}/${hash}.png`;
    vi.spyOn(MediaAssetStore.prototype, "getWorkspaceAsset").mockResolvedValue({
      id: asset, projectId: project, storageProvider: "s3", objectKey, kind: "IMAGE", status: "ACTIVE", mimeType: "image/png",
      byteSize: bytes.byteLength, checksumSha256: hash, height: null, width: null, durationMs: null, reviewStatus: "APPROVED",
      sourceJobAttemptId: null, sourceGenerationJobId: null, sourceShotRevisionId: shot, providerRequestId: null,
      rowVersion: 1, createdAt: new Date().toISOString(),
    });
    const read = vi.spyOn(MediaS3Client.prototype, "get").mockResolvedValue((async function* () { yield bytes; })());
    expect(await media.readAssetContent(asset)).toEqual({ bytes, mimeType: "image/png" });
    expect(read).toHaveBeenCalledExactlyOnceWith(objectKey);
    expect(network).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await runtime.onModuleDestroy();
  }
});
