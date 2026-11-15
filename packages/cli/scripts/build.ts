/**
 * `npm run build -w @upamune/yoyou`: npm に載せる CLI を dist/yoyou.js（1 つの ES モジュール）に束ねる。
 *
 * Node は node_modules の中の TypeScript を実行しない（type stripping の対象外）ので、npm から入れて動かす
 * ものは JavaScript にしておく。リポジトリから動かすときは src/cli.ts を node でそのまま実行できる。
 * 依存（effect）は束ねずに dependencies から読む。src/init.ts は import.meta.dirname から ../templates を
 * 探すので、出力は src と同じ深さ（dist/）に置く。
 */
import { chmod } from "node:fs/promises";
import path from "node:path";

import { build } from "esbuild";

import { PACKAGE_DIR } from "./package-check.ts";

/** 束ねた CLI（package.json の bin が指す）。 */
export const BUNDLE_FILE = path.join(PACKAGE_DIR, "dist", "yoyou.js");

/** src/cli.ts を dist/yoyou.js に束ね、実行できるようにする。 */
export const buildCli = async (): Promise<string> => {
  await build({
    absWorkingDir: PACKAGE_DIR,
    bundle: true,
    // 日本語のメッセージを \uXXXX にせずそのまま出す（esbuild の値は "utf8" だけ）。
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case
    charset: "utf8",
    entryPoints: ["src/cli.ts"],
    format: "esm",
    legalComments: "none",
    logLevel: "silent",
    outfile: BUNDLE_FILE,
    packages: "external",
    platform: "node",
    target: "node24",
  });

  await chmod(BUNDLE_FILE, 0o755);

  return BUNDLE_FILE;
};

if (import.meta.main) {
  const file = await buildCli();

  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}
