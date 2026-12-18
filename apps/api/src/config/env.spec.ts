import { describe, expect, it } from "vitest";
import { loadApiEnv } from "./env";

const valid = {
  DATABASE_URL: "postgresql://ai_drama:super-secret-password@127.0.0.1:55432/ai_drama",
  REDIS_URL: "redis://127.0.0.1:56379",
  S3_ENDPOINT: "http://127.0.0.1:59000",
  S3_REGION: "us-east-1",
  S3_BUCKET: "ai-drama-dev",
  S3_ACCESS_KEY_ID: "ai-drama-dev",
  S3_SECRET_ACCESS_KEY: "another-secret-value",
  APP_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
};

describe("loadApiEnv", () => {
  it("isolates Beijing TTS from release files, writing keys, legacy paid media and other switches", () => {
    const flags = { BAILIAN_TTS_ENABLED: "true", BAILIAN_TTS_ALLOW_PRODUCTION: "true",
      BAILIAN_TTS_API_KEY: "synthetic-only", BAILIAN_TTS_WORKSPACE_ID: "ws-test", BAILIAN_TTS_MAX_CALLS_PER_DAY: "25" };
    const fileOnly = loadApiEnv({ ...valid, NODE_ENV: "production", DASHSCOPE_TTS_API_KEY: "old-tts", DASHSCOPE_API_KEY: "old" }, flags);
    expect(fileOnly).toMatchObject({ BAILIAN_TTS_ENABLED: false, BAILIAN_TTS_ALLOW_PRODUCTION: false, BAILIAN_TTS_MAX_CALLS_PER_DAY: 100 });
    expect(fileOnly.BAILIAN_TTS_API_KEY).toBeUndefined();
    expect(fileOnly.BAILIAN_TTS_WORKSPACE_ID).toBeUndefined();
    const active = loadApiEnv({ ...valid, ...flags });
    expect(active).toMatchObject({ ...flags, BAILIAN_TTS_ENABLED: true, BAILIAN_TTS_ALLOW_PRODUCTION: true, BAILIAN_TTS_MAX_CALLS_PER_DAY: 25 });
    expect(active.REAL_MEDIA_ENV).toBeUndefined();
    expect(loadApiEnv(valid, { LOCAL_SPEECH_ENABLED: "true", LOCAL_SPEECH_PYTHON: "/tmp/python", LOCAL_SPEECH_MODEL_DIR: "/tmp/model" }).LOCAL_SPEECH_ENABLED).toBe(false);
    expect(loadApiEnv(valid, { LOCAL_SPEECH_ENABLED: "true" }).LOCAL_SPEECH_PYTHON).toBeUndefined();
    const local = loadApiEnv({ ...valid, LOCAL_SPEECH_ENABLED: "true", LOCAL_SPEECH_PYTHON: "/opt/hongguo/local-speech-v1_1/venv/bin/python", LOCAL_SPEECH_MODEL_DIR: "/opt/hongguo/local-speech-v1_1/kokoro-multi-lang-v1_1" });
    expect(local.LOCAL_SPEECH_ENABLED).toBe(true);
    expect(local.LOCAL_SPEECH_PYTHON).toContain("python");
    expect(() => loadApiEnv({ ...valid, LOCAL_SPEECH_ENABLED: "yes" })).toThrow(/LOCAL_SPEECH_ENABLED/);
    expect(() => loadApiEnv({ ...valid, BAILIAN_TTS_ENABLED: "on" })).toThrow(/BAILIAN_TTS_ENABLED/);
    for (const limit of ["0", "-1", "10001", "1.5", "NaN"]) {
      expect(() => loadApiEnv({ ...valid, BAILIAN_TTS_MAX_CALLS_PER_DAY: limit })).toThrow(/BAILIAN_TTS_MAX_CALLS_PER_DAY/);
    }
  });
  it("keeps film paid-production authorization and image capabilities process-only", () => {
    const file = { FILM_PRODUCTION_ENABLED: "true", FILM_PRODUCTION_ALLOW_PRODUCTION: "true",
      FILM_VISION_MODELS: "openai:fixture-vision", FILM_MEDIA_WORKER_ROOT: "/untrusted-release-worker" };
    const fromFile = loadApiEnv({ ...valid, NODE_ENV: "production" }, file);
    expect(fromFile.FILM_PRODUCTION_ENABLED).toBe(true);
    expect(fromFile.FILM_PRODUCTION_ALLOW_PRODUCTION).toBe(false);
    expect(fromFile.FILM_VISION_MODELS).toBeUndefined();
    expect(fromFile.FILM_MEDIA_WORKER_ROOT).toBeUndefined();
    const fromProcess = loadApiEnv({ ...valid, ...file });
    expect(fromProcess.FILM_PRODUCTION_ALLOW_PRODUCTION).toBe(true);
    expect(fromProcess.FILM_VISION_MODELS).toBe("openai:fixture-vision");
    expect(loadApiEnv(valid).FILM_PRODUCTION_ENABLED).toBe(false);
  });

  it("isolates one-click generation behind process-only keys and whitelists only the film channels", () => {
    const flags = { FILM_AUTO_VIDEO_ENABLED: "true", FILM_PRODUCTION_ENABLED: "true", REAL_MEDIA_ENABLED: "true",
      FILM_AUTO_BUDGET_CNY: "50", DASHSCOPE_MEDIA_API_KEY: "synthetic-film", MINIMAX_API_KEY: "ignored-test", REAL_MEDIA_PRICE_VERSION: "version-1" };
    const inactive = loadApiEnv(valid, flags);
    expect(inactive.FILM_AUTO_VIDEO_ENABLED).toBe(false);
    expect(inactive.FILM_AUTO_MEDIA_ENV).toBeUndefined();
    expect(inactive.FILM_AUTO_BUDGET_CNY).toBeUndefined();
    const active = loadApiEnv({ ...valid, ...flags });
    expect(active.FILM_AUTO_MEDIA_ENV).toEqual({ REAL_MEDIA_ENABLED: "true", DASHSCOPE_MEDIA_API_KEY: "synthetic-film", REAL_MEDIA_PRICE_VERSION: "version-1" });
    expect(active.REAL_MEDIA_ENV?.DASHSCOPE_MEDIA_API_KEY).toBeUndefined();
    const query = loadApiEnv({ ...valid, ...flags, FILM_AUTO_VIDEO_ENABLED: "false", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 7).toString("base64"),
      DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION: "v0", DASHSCOPE_MEDIA_PREVIOUS_API_KEY: "synthetic-previous" });
    expect(query.FILM_AUTO_MEDIA_ENV).toEqual({ DASHSCOPE_MEDIA_API_KEY: "synthetic-film", DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION: "v0",
      DASHSCOPE_MEDIA_PREVIOUS_API_KEY: "synthetic-previous", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 7).toString("base64") });
    for (const FILM_AUTO_MAX_CALLS of ["0","1001","1.5"]) expect(() => loadApiEnv({ ...valid, FILM_AUTO_MAX_CALLS })).toThrow();
  });

  it("rejects invalid film process authorization and unbounded global limits", () => {
    expect(() => loadApiEnv({ ...valid, FILM_PRODUCTION_ALLOW_PRODUCTION: "yes" })).toThrow(/FILM_PRODUCTION_ALLOW_PRODUCTION/);
    expect(() => loadApiEnv({ ...valid, FILM_PRODUCTION_MAX_CALLS_PER_DAY: "5001" })).toThrow(/FILM_PRODUCTION_MAX_CALLS_PER_DAY/);
    expect(() => loadApiEnv({ ...valid, FILM_PRODUCTION_MAX_ACTIVE_RUNS: "11" })).toThrow(/FILM_PRODUCTION_MAX_ACTIVE_RUNS/);
  });

  it("accepts production title authorization only from the process environment", () => {
    expect(loadApiEnv(valid, { TITLE_WRITING_ALLOW_PRODUCTION: "true" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(false);
    expect(loadApiEnv({ ...valid, TITLE_WRITING_ALLOW_PRODUCTION: "false" },
      { TITLE_WRITING_ALLOW_PRODUCTION: "true" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(false);
    expect(loadApiEnv({ ...valid, TITLE_WRITING_ALLOW_PRODUCTION: "true" },
      { TITLE_WRITING_ALLOW_PRODUCTION: "false" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(true);
    expect(loadApiEnv(valid, { TITLE_WRITING_ALLOW_PRODUCTION: "yes" }).TITLE_WRITING_ALLOW_PRODUCTION).toBe(false);
  });

  it.each(["", "yes", "TRUE", "1"])("rejects invalid process production authorization: %j", (value) => {
    expect(() => loadApiEnv({ ...valid, TITLE_WRITING_ALLOW_PRODUCTION: value }))
      .toThrow(/TITLE_WRITING_ALLOW_PRODUCTION/);
  });

  it("uses a read-only production-state root with process values taking precedence", () => {
    expect(loadApiEnv(valid).PRODUCTION_STATE_ROOT).toBe("/workspace/drama-studio/projects");
    expect(loadApiEnv(valid, { PRODUCTION_STATE_ROOT: "/tmp/file-states" }).PRODUCTION_STATE_ROOT).toBe("/tmp/file-states");
    expect(loadApiEnv({ ...valid, PRODUCTION_STATE_ROOT: "/tmp/process-states" },
      { PRODUCTION_STATE_ROOT: "/tmp/file-states" }).PRODUCTION_STATE_ROOT).toBe("/tmp/process-states");
  });

  it("reads the script breakdown switch as a strict boolean that defaults off", () => {
    expect(loadApiEnv(valid).SCRIPT_BREAKDOWN_ENABLED).toBe(false);
    expect(loadApiEnv({ ...valid, SCRIPT_BREAKDOWN_ENABLED: "true" }).SCRIPT_BREAKDOWN_ENABLED).toBe(true);
    expect(loadApiEnv({ ...valid, SCRIPT_BREAKDOWN_ENABLED: "false" }).SCRIPT_BREAKDOWN_ENABLED).toBe(false);
    expect(loadApiEnv(valid, { SCRIPT_BREAKDOWN_ENABLED: "true" }).SCRIPT_BREAKDOWN_ENABLED).toBe(true);
  });

  it.each(["", "yes", "TRUE", "1"])("rejects an invalid script breakdown switch: %j", (value) => {
    expect(() => loadApiEnv({ ...valid, SCRIPT_BREAKDOWN_ENABLED: value })).toThrow(/SCRIPT_BREAKDOWN_ENABLED/);
  });

  it("rejects missing required fields by name", () => {
    expect(() => loadApiEnv({})).toThrow(/DATABASE_URL/);
  });

  it("does not include secret values in validation errors", () => {
    try {
      loadApiEnv({ ...valid, API_PORT: "nope" });
      throw new Error("expected validation to fail");
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      expect(text).toContain("API_PORT");
      expect(text).not.toContain("super-secret-password");
      expect(text).not.toContain("another-secret-value");
    }
  });

  it("prefers process values and ignores unrelated file secrets", () => {
    const env = loadApiEnv(
      { ...valid, API_PORT: "3101" },
      { DATABASE_URL: "postgresql://file-user:file-secret@127.0.0.1:55432/ai_drama", UNUSED_TOKEN: "token" },
    );
    expect(env.API_PORT).toBe(3101);
    expect(env.M3_MOCK_SUBTITLE_MUSIC_ENABLED).toBe(false);
    expect(env.M3_MOCK_AV_ENABLED).toBe(false);
    expect(env.M4_MOCK_SAMPLE_VIDEO_ENABLED).toBe(false);
    expect(env.M3_MOCK_IMAGE_ENABLED).toBe(false);
    expect(env).not.toHaveProperty("QWEN_WEB_WRITING_ENABLED");
    expect(env.DATABASE_URL).toContain("super-secret-password");
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it("reads the Claude key and model allowlist only from the process environment", () => {
    const fromFile = loadApiEnv(valid, { ANTHROPIC_API_KEY: "sk-ant-file-only-secret", TITLE_WRITING_ANTHROPIC_MODELS: "claude-opus-5-5" });
    expect(fromFile.ANTHROPIC_API_KEY).toBeUndefined();
    expect(fromFile.TITLE_WRITING_ANTHROPIC_MODELS).toBeUndefined();
    const fromProcess = loadApiEnv({ ...valid, ANTHROPIC_API_KEY: "sk-ant-process-secret", TITLE_WRITING_ANTHROPIC_MODELS: "claude-opus-5-5" });
    expect(fromProcess.ANTHROPIC_API_KEY).toBe("sk-ant-process-secret");
    expect(fromProcess.TITLE_WRITING_ANTHROPIC_MODELS).toBe("claude-opus-5-5");
    // The optional workspace id follows the same rule.
    expect(loadApiEnv(valid, { ANTHROPIC_WORKSPACE_ID: "wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ" }).ANTHROPIC_WORKSPACE_ID).toBeUndefined();
    expect(loadApiEnv({ ...valid, ANTHROPIC_WORKSPACE_ID: "wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ" }).ANTHROPIC_WORKSPACE_ID).toBe("wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ");
  });

  it("does not read the retired Qwen and DeepSeek variables at all, from the process or a file", () => {
    const retired = {
      DASHSCOPE_API_KEY: "sk-process-secret", BAILIAN_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      QWEN_WEB_MODEL: "qwen-model", QWEN_WEB_WRITING_ENABLED: "true", QWEN_WEB_OPERATOR_TOKEN: "operator-token-0123456789",
      TITLE_WRITING_QWEN_MODELS: "q-1", DEEPSEEK_API_KEY: "sk-deepseek-secret", TITLE_WRITING_DEEPSEEK_MODELS: "d-1",
    };
    for (const env of [loadApiEnv({ ...valid, ...retired }), loadApiEnv(valid, retired)]) {
      for (const name of Object.keys(retired)) expect(env).not.toHaveProperty(name);
    }
  });

  it("keeps an API with a retired default provider starting, without any default, and names the retired one", () => {
    const env = loadApiEnv({ ...valid, TITLE_WRITING_DEFAULT_PROVIDER: "qwen" });
    expect(env.TITLE_WRITING_DEFAULT_PROVIDER).toBeUndefined();
    expect(env.TITLE_WRITING_RETIRED_DEFAULT_PROVIDER).toBe("qwen");
    // DeepSeek is active again: it may be named as the default, but its key still comes only from the console.
    const deepseek = loadApiEnv({ ...valid, TITLE_WRITING_DEFAULT_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "fake-deepseek-env-key-0123456789" });
    expect(deepseek.TITLE_WRITING_DEFAULT_PROVIDER).toBe("deepseek");
    expect(deepseek.TITLE_WRITING_RETIRED_DEFAULT_PROVIDER).toBeUndefined();
    expect(deepseek).not.toHaveProperty("DEEPSEEK_API_KEY");
    expect(loadApiEnv({ ...valid, TITLE_WRITING_DEFAULT_PROVIDER: "anthropic" }).TITLE_WRITING_DEFAULT_PROVIDER).toBe("anthropic");
    expect(() => loadApiEnv({ ...valid, TITLE_WRITING_DEFAULT_PROVIDER: "gemini" })).toThrow("TITLE_WRITING_DEFAULT_PROVIDER");
  });
});

describe("paid production permissions are process-only",()=>{
  it("does not enable title, planning or real media production with a release env file",()=>{
    const env=loadApiEnv({...valid,NODE_ENV:"production"},{TITLE_WRITING_ALLOW_PRODUCTION:"true",VIMAX_ALLOW_PRODUCTION:"true",REAL_MEDIA_ALLOW_PRODUCTION:"true",DASHSCOPE_MEDIA_API_KEY:"file-only-secret",REAL_MEDIA_RECEIPT_KEY:Buffer.alloc(32,7).toString("base64")});
    expect(env.TITLE_WRITING_ALLOW_PRODUCTION).toBe(false);expect(env.VIMAX_ALLOW_PRODUCTION).toBe(false);expect(env.REAL_MEDIA_ENV?.REAL_MEDIA_ALLOW_PRODUCTION).toBeUndefined();expect(env.REAL_MEDIA_ENV?.DASHSCOPE_MEDIA_API_KEY).toBeUndefined();expect(env.REAL_MEDIA_ENV?.REAL_MEDIA_RECEIPT_KEY).toBeUndefined();
  });
  it("ignores retired providers and still validates archive encryption without exposing credentials", () => {
    const old = { DASHSCOPE_MEDIA_API_KEY: "synthetic-keep-private", REAL_MEDIA_MAX_SINGLE_CNY: "1e9",
      DASHSCOPE_MEDIA_CREDENTIAL_VERSION: "", REAL_MEDIA_ENABLED: "true" };
    expect(loadApiEnv({ ...valid, ...old }, old).REAL_MEDIA_ENV).toBeUndefined();
    expect(() => loadApiEnv({ ...valid, ...old, REAL_MEDIA_RECEIPT_KEY: "invalid" }))
      .toThrow("Invalid environment: REAL_MEDIA_RECEIPT_KEY");
  });
});
