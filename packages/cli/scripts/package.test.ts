/**
 * npm に載せるパッケージの設定と中身の確認（ネットワークを使わない）。
 * インストールして動かす通しの確認は release-check.ts（mise run release:check）。
 */
import { access, constants, readFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { MCP_SERVER_ENTRY } from "../src/init";
import { VERSION } from "../src/version";
import {
  expectedFiles,
  npmPack,
  PACKAGE_DIR,
  packProblems,
  readManifest,
  unscopedName,
} from "./package-check";
import type { Manifest, Pack } from "./package-check";

const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const IMPORT = /(?:from|import)\s*\(?\s*"(?<specifier>[^".][^"]*)"/gu;

const read = async (file: string): Promise<string> =>
  await readFile(file, "utf-8");

/** パッケージの指定（`effect/ai` など）からパッケージ名を取り出す。node: / bun の組み込みは除く。 */
const packageName = (specifier: string): string[] => {
  if (/^(?:node|bun)(?::|$)/u.test(specifier)) {
    return [];
  }

  const depth = specifier.startsWith("@") ? 2 : 1;

  return [specifier.split("/").slice(0, depth).join("/")];
};

/** src の import / export から、パッケージ（相対パス・組み込み以外）の名前を集める。 */
const importedPackages = (source: string): string[] =>
  [...source.matchAll(IMPORT)].flatMap((match) =>
    packageName(match.groups?.specifier ?? "")
  );

describe("@upamune/yoyou の package.json", () => {
  let manifest: Manifest;

  beforeAll(async () => {
    manifest = await readManifest();
  });

  it("版は semver で、src/version.ts の VERSION と一致する", () => {
    expect(manifest.version).toMatch(SEMVER);
    expect(VERSION).toBe(manifest.version);
  });

  it("init が .mcp.json に書く起動コマンドは、このパッケージのこの版を指す", () => {
    expect(MCP_SERVER_ENTRY).toStrictEqual({
      args: [`${manifest.name}@${manifest.version}`, "mcp"],
      command: "bunx",
    });
  });

  it("bin は 1 つで、bunx が選ぶ名前（scope を除いたパッケージ名）になっている", () => {
    expect(Object.keys(manifest.bin)).toStrictEqual([
      unscopedName(manifest.name),
    ]);
  });

  it("bin の実体は Bun の shebang で始まり、実行できる", async () => {
    const [target = ""] = Object.values(manifest.bin);
    const file = path.join(PACKAGE_DIR, target);
    const source = await read(file);

    expect(source.split("\n")[0]).toBe("#!/usr/bin/env bun");
    await expect(access(file, constants.X_OK)).resolves.toBeUndefined();
  });

  it("公開用の設定がある（public、リポジトリの場所、Bun の版、ライセンス）", () => {
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.repository?.directory).toBe("packages/cli");
    expect(manifest.engines?.bun).toBeDefined();
    expect(manifest.license).toBe("MIT");
  });

  it("依存はレジストリから取れる指定だけ（workspace: / file: / link: を使わない）", () => {
    expect(
      Object.values(manifest.dependencies ?? {}).filter((spec) =>
        /^(?:workspace|file|link|portal):/u.test(spec)
      )
    ).toStrictEqual([]);
  });

  it("src が import するパッケージはすべて dependencies にある", async () => {
    const files = await expectedFiles();

    const sources = await Promise.all(
      files
        .filter((file) => file.endsWith(".ts"))
        .map(async (file) => await read(path.join(PACKAGE_DIR, file)))
    );

    const missing = new Set(
      sources
        .flatMap(importedPackages)
        .filter((name) => !Object.hasOwn(manifest.dependencies ?? {}, name))
    );

    expect([...missing]).toStrictEqual([]);
  });

  it("LICENSE はリポジトリ直下のものと同じ", async () => {
    const root = await read(path.join(REPO_ROOT, "LICENSE"));

    await expect(read(path.join(PACKAGE_DIR, "LICENSE"))).resolves.toBe(root);
  });

  it("README はパッケージ名・Bun が要ること・ドキュメントへのリンクを載せる", async () => {
    const readme = await read(path.join(PACKAGE_DIR, "README.md"));

    expect(readme).toContain(manifest.name);
    expect(readme).toContain("https://bun.sh");
    expect(readme).toContain("docs/CLI.md");
  });
});

describe("npm pack の中身", () => {
  let pack: Pack;

  beforeAll(() => {
    pack = npmPack(["--dry-run"]);
  }, 30_000);

  it("過不足がなく、テスト・テスト用の補助・秘密になりうるものを含まない", async () => {
    const expected = await expectedFiles();

    expect(packProblems(pack.files, expected)).toStrictEqual([]);
  });

  it("bin の実体・テンプレート・README・LICENSE を含む", async () => {
    const manifest = await readManifest();

    expect(pack.files).toStrictEqual(
      expect.arrayContaining([
        ...Object.values(manifest.bin),
        "templates/skill/SKILL.md",
        "templates/skill/platform-api.md",
        "README.md",
        "LICENSE",
        "package.json",
      ])
    );
  });

  it("packProblems は欠け・余計なもの・入れてはいけないものを見つける", () => {
    expect(
      packProblems(
        ["package.json", "src/a.test.ts", "src/.env", "src/testing/x.ts"],
        ["package.json", "src/cli.ts", "src/.env"]
      )
    ).toStrictEqual([
      "入っていない: src/cli.ts",
      "余計に入っている: src/a.test.ts",
      "余計に入っている: src/testing/x.ts",
      "入れてはいけない（テスト）: src/a.test.ts",
      "入れてはいけない（秘密を含みうる設定）: src/.env",
      "入れてはいけない（テスト用の補助）: src/testing/x.ts",
    ]);
  });
});
