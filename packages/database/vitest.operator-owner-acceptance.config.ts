import { defineConfig } from "vitest/config";

/** One isolated-database file. Not part of `test` or `integration`. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/operator-personal-owner.acceptance.spec.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
