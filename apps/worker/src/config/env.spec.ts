import { describe, expect, it } from "vitest";
import { loadWorkerEnv } from "./env";

describe("loadWorkerEnv", () => {
  it("keeps receipt-backed objects available without loading any retired model configuration", () => {
    const receipt = Buffer.alloc(32, 11).toString("base64");
    const env = loadWorkerEnv({
      DATABASE_URL: "postgresql://127.0.0.1:1/offline", REDIS_URL: "redis://127.0.0.1:1",
      APP_WORKSPACE_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", S3_ENDPOINT: "http://127.0.0.1:1",
      S3_REGION: "us-east-1", S3_BUCKET: "archive", S3_ACCESS_KEY_ID: "unused", S3_SECRET_ACCESS_KEY: "unused",
      REAL_MEDIA_ENABLED: "true", REAL_MEDIA_ALLOW_PRODUCTION: "true", REAL_MEDIA_RECEIPT_KEY: receipt, REAL_MEDIA_RECEIPT_KEY_VERSION: "v2",
      MINIMAX_API_KEY: "synthetic-unused", OPENAI_MEDIA_API_KEY: "synthetic-ignore", COMFYUI_IMAGE_ENABLED: "true",
    }, { REAL_MEDIA_RECEIPT_KEY_VERSION: "v3", REAL_MEDIA_PREVIOUS_RECEIPT_KEY_VERSION: "v0", REAL_MEDIA_IMAGE_PROVIDER: "dashscope-media" });
    expect(env.REAL_MEDIA_ENV).toEqual({
      REAL_MEDIA_RECEIPT_KEY: receipt, REAL_MEDIA_RECEIPT_KEY_VERSION: "v2", REAL_MEDIA_ALLOW_PRODUCTION: "true",
    });
    expect(env.REAL_MEDIA_S3?.bucket).toBe("archive");
  });

  it("does not echo database secrets and ignores storage credentials", () => {
    try {
      loadWorkerEnv({
        DATABASE_URL: "postgresql://ai_drama:super-secret-password@127.0.0.1:55432/ai_drama",
        REDIS_URL: "not-a-url",
        S3_SECRET_ACCESS_KEY: "object-secret",
      });
      throw new Error("expected validation to fail");
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      expect(text).toContain("REDIS_URL");
      expect(text).not.toContain("super-secret-password");
      expect(text).not.toContain("object-secret");
    }
  });
});
