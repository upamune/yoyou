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
  rules: {
    // Effect.forEach(items, f) を Array#forEach の thisArg 渡しと誤認する。
    // Effect の診断（allOfMapToForEach）は逆に Effect.forEach を求めるので無効化する。
    "unicorn/no-array-method-this-argument": "off",
  },
  overrides: [
    {
      files: ["workers/api/src/app.ts", "workers/api/src/platform/routes.ts"],
      rules: {
        // Hono の middleware の next は Node 式コールバックではなく、
        // 戻り値が void の dispatch 関数なので callback-return は誤検知。
        "node/callback-return": "off",
      },
    },
    {
      files: ["workers/api/src/errors.ts", "packages/cli/src/errors.ts"],
      rules: {
        // AppError の各タグ（Data.TaggedError のクラス）を 1 か所にまとめる。
        "max-classes-per-file": "off",
      },
    },
  ],
});
