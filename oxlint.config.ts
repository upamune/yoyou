import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import vitest from "ultracite/oxlint/vitest";

export default defineConfig({
  env: core.env,
  extends: [core, vitest, antiSlop],
  ignorePatterns: [
    ...core.ignorePatterns,
    "dist/**",
    ".wrangler/**",
    ".backlog/**",
  ],
  options: { typeAware: true },
  overrides: [
    {
      files: ["workers/api/src/app.ts"],
      rules: {
        // Hono の middleware の next は Node 式コールバックではなく、
        // 戻り値が void の dispatch 関数なので callback-return は誤検知。
        "node/callback-return": "off",
      },
    },
  ],
});
