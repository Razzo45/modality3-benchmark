import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "src") },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // The end-to-end test opens a real browser several times.
    hookTimeout: 120_000,
    fileParallelism: false,
    // Tests never read .env.local, so no test can spend money with the real judge key.
    env: { BENCH_NO_ENV_FILE: "1" },
  },
});
