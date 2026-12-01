import { defineConfig } from "vitest/config";
import { config } from "dotenv";

config({ quiet: true }); // loads .env

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 180_000, // agent call + LLM judge
    maxConcurrency: 3,
    fileParallelism: false, // agent + team suites share reports/results.json, so run them one at a time
  },
});
