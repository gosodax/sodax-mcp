import { defineConfig } from "vitest/config";

// `pnpm eval`: a real model through the swap tools (scripts/eval). Not part of `pnpm test`: every run costs tokens.
export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/eval/**/*.eval.ts"],
    env: { LOG_LEVEL: "silent", SODAX_ENV: "production" },
    mockReset: true,
    fileParallelism: false,
    // The results table is a passing test's log: Vitest hides those under the reporter it picks inside an agent.
    reporters: ["default"],
  },
});
