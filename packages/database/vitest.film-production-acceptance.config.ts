import { defineConfig } from "vitest/config";
export default defineConfig({ test: { environment: "node", include: ["src/film-production-store.acceptance.spec.ts"],
  fileParallelism: false, testTimeout: 30000, hookTimeout: 60000 } });
