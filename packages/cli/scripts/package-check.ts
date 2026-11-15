/**
 * npm に載せる @upamune/yoyou の中身の決まり。
 * 単体テスト（package.test.ts）と公開前の通しの確認（release-check.ts）が共有する。
 *
 * 同梱するのは束ねた CLI（dist/yoyou.js。scripts/build.ts が作る）、`templates`、README.md、LICENSE、
 * package.json だけ。TypeScript のソースは入れない（Node は node_modules の中の TypeScript を実行しない）。
 * 期待する一覧はディスクから求めるので、テンプレートが増えても書き足す必要はない。
 */
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

export const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");

const StringRecord = Schema.Record(Schema.String, Schema.String);

const ManifestSchema = Schema.Struct({
  bin: StringRecord,
  dependencies: Schema.optionalKey(StringRecord),
  engines: Schema.optionalKey(StringRecord),
  license: Schema.String,
  name: Schema.String,
  publishConfig: Schema.optionalKey(
    Schema.Struct({ access: Schema.optionalKey(Schema.String) })
  ),
  repository: Schema.optionalKey(
    Schema.Struct({
      directory: Schema.optionalKey(Schema.String),
      url: Schema.String,
    })
  ),
  version: Schema.String,
});

export type Manifest = typeof ManifestSchema.Type;

export const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(ManifestSchema)
);

export const readManifest = async (): Promise<Manifest> => {
  const text = await readFile(path.join(PACKAGE_DIR, "package.json"), "utf-8");

  return decodeManifest(text);
};

/** bin の名前は scope を除いたパッケージ名にする（npx はパッケージの bin が 1 つならそれを、複数ならこの名前を起動する）。 */
export const unscopedName = (name: string): string =>
  name.slice(name.indexOf("/") + 1);

const PackOutput = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      filename: Schema.String,
      files: Schema.Array(Schema.Struct({ path: Schema.String })),
    })
  )
);

export interface Pack {
  /** 作った（--dry-run なら作るはずの）tarball のファイル名。 */
  readonly filename: string;
  readonly files: readonly string[];
}

/** `npm pack --json` を実行する（公開に使う npm と同じ規則で同梱物を決める）。 */
export const npmPack = (args: readonly string[]): Pack => {
  const stdout = execFileSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", ...args],
    { cwd: PACKAGE_DIR, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
  );

  const [result] = Schema.decodeSync(PackOutput)(stdout);

  if (result === undefined) {
    throw new Error("npm pack の出力が空です");
  }

  return {
    filename: result.filename,
    files: result.files.map((file) => file.path),
  };
};

const listFiles = async (dir: string): Promise<string[]> => {
  const entries = await readdir(path.join(PACKAGE_DIR, dir), {
    recursive: true,
    withFileTypes: true,
  });

  return entries.flatMap((entry) =>
    entry.isFile() && !entry.name.startsWith(".")
      ? [
          path
            .relative(PACKAGE_DIR, path.join(entry.parentPath, entry.name))
            .split(path.sep)
            .join("/"),
        ]
      : []
  );
};

const isTestOnly = (file: string): boolean =>
  file.endsWith(".test.ts") || file.startsWith("src/testing/");

/** CLI のソース（テストと testing/ を除く）。束ねる元で、パッケージには入れない。 */
export const sourceFiles = async (): Promise<string[]> => {
  const files = await listFiles("src");

  return files.filter((file) => !isTestOnly(file)).toSorted();
};

/** package.json の bin が指す、束ねた CLI（scripts/build.ts の出力）。 */
export const BUNDLE_PATH = "dist/yoyou.js";

/** 同梱されるべきファイルの一覧（テンプレートはディスクから求める）。 */
export const expectedFiles = async (): Promise<string[]> =>
  [
    "LICENSE",
    "README.md",
    "package.json",
    BUNDLE_PATH,
    ...(await listFiles("templates")),
  ].toSorted();

const FORBIDDEN = [
  {
    pattern: /\.ts$/u,
    reason: "TypeScript のソース（node_modules では Node が実行しない）",
  },
  { pattern: /(?:^|\/)testing\//u, reason: "テスト用の補助" },
  {
    pattern: /(?:^|\/)\.(?:env|dev\.vars|npmrc)/u,
    reason: "秘密を含みうる設定",
  },
  { pattern: /(?:^|\/)(?:\.wrangler|node_modules)\//u, reason: "生成物" },
  { pattern: /\.tgz$/u, reason: "パックの成果物" },
] as const;

/** 同梱物の過不足と、入ってはいけないものを返す（空なら問題なし）。 */
export const packProblems = (
  packed: readonly string[],
  expected: readonly string[]
): string[] => {
  const packedSet = new Set(packed);
  const expectedSet = new Set(expected);

  return [
    ...expected.flatMap((file) =>
      packedSet.has(file) ? [] : [`入っていない: ${file}`]
    ),
    ...packed.flatMap((file) =>
      expectedSet.has(file) ? [] : [`余計に入っている: ${file}`]
    ),
    ...packed.flatMap((file) =>
      FORBIDDEN.flatMap((rule) =>
        rule.pattern.test(file)
          ? [`入れてはいけない（${rule.reason}）: ${file}`]
          : []
      )
    ),
  ];
};
