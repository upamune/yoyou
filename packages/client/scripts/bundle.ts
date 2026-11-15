/**
 * 同梱クライアント（src/index.ts）を 1 つの ES モジュールに束ね、配信 Worker に入れる TypeScript の
 * ソース（workers/delivery/src/client-script.generated.ts）にする。
 *
 * 生成物はコミットする。CLAUDE.md の「生成ファイル（dist/、.wrangler/）はコミットしない」とは別扱いで、
 * 配信 Worker が /_yoyou/client.js で返す文字列として Worker のバンドルに入れる都合（wrangler のビルドの前に
 * 別の手順を挟まないで済む）。ずれていないことは bundle.test.ts が同じ手順で束ね直して確かめる。
 */
import { createHash } from "node:crypto";
import path from "node:path";

import { build } from "esbuild";

const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");

export const GENERATED_FILE = path.resolve(
  PACKAGE_DIR,
  "../../workers/delivery/src/client-script.generated.ts"
);

/** src/index.ts を束ねた JavaScript（ブラウザ向けの ESM、minify なし）。 */
export const bundleClient = async (): Promise<string> => {
  const result = await build({
    // 出力のコメントに入るパスを、どこから実行しても同じにする。
    absWorkingDir: PACKAGE_DIR,
    bundle: true,
    // 日本語のメッセージを \uXXXX にせずそのまま出す（esbuild の値は "utf8" だけ）。
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case
    charset: "utf8",
    entryPoints: ["src/index.ts"],
    format: "esm",
    legalComments: "none",
    logLevel: "silent",
    platform: "browser",
    target: "es2022",
    write: false,
  });

  const output = result.outputFiles?.[0];

  if (output === undefined) {
    throw new Error("esbuild の出力がありません");
  }

  return output.text;
};

/** 中身の SHA-256 の先頭 16 桁（16 進）を ETag にする。 */
const etagOf = (script: string): string =>
  `"${createHash("sha256").update(script).digest("hex").slice(0, 16)}"`;

/** 生成するファイルの中身。 */
export const renderGenerated = (script: string): string =>
  [
    "// 生成物。手で編集しない。",
    "// 更新は `bun run --cwd packages/client build`（packages/client/scripts/build.ts）。",
    "// 元は packages/client/src。ずれていると packages/client/scripts/bundle.test.ts が落ちる。",
    "",
    "/** /_yoyou/client.js で返す同梱クライアント（ES モジュール）。 */",
    `export const CLIENT_SCRIPT = ${JSON.stringify(script)};`,
    "",
    "/** CLIENT_SCRIPT の ETag（中身の SHA-256 の先頭）。 */",
    `export const CLIENT_SCRIPT_ETAG = ${JSON.stringify(etagOf(script))};`,
    "",
  ].join("\n");
