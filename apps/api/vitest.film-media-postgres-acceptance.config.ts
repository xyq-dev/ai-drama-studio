import { defineConfig } from "vitest/config";

/** Explicit disposable-database acceptance only; never collected by the default API suite. */
export default defineConfig({ test: { environment: "node", include: ["src/studio/film-media-postgres.acceptance.spec.ts"],
  fileParallelism: false, testTimeout: 30000, hookTimeout: 90000 } });
