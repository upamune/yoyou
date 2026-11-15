import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/*/src/**/*.test.{ts,tsx}",
      "apps/*/worker/**/*.test.ts",
      "workers/*/src/**/*.test.ts",
      "workers/*/scripts/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "packages/*/scripts/**/*.test.ts",
    ],
  },
});
