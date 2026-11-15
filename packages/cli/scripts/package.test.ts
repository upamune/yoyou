/**
 * npm に載せるパッケージの設定と中身の確認（ネットワークを使わない）。
 * インストールして動かす通しの確認は release-check.ts（mise run release:check）。
 */
import { execFileSync } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { MCP_SERVER_ENTRY } from "../src/init.ts";
import { VERSION } from "../src/version.ts";
import { buildCli } from "./build.ts";
import {
  BUNDLE_PATH,
  expectedFiles,
  npmPack,
  PACKAGE_DIR,
  packProblems,
  readManifest,
  sourceFiles,
  unscopedName,
} from "./package-check.ts";
import type { Manifest, Pack } from "./package-check.ts";

const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const IMPORT = /(?:from|import)\s*\(?\s*"(?<specifier>[^".][^"]*)"/gu;

const read = async (file: string): Promise<string> =>
  await readFile(file, "utf-8");

/** パッケージの指定（`effect/ai` など）からパッケージ名を取り出す。node: の組み込みは除く。 */
const packageName = (specifier: string): string[] => {
  if (specifier.startsWith("node:")) {
    return [];
  }

  const depth = specifier.startsWith("@") ? 2 : 1;

  return [specifier.split("/").slice(0, depth).join("/")];
};

/** import / export から、パッケージ（相対パス・組み込み以外）の名前を集める。 */
const importedPackages = (source: string): string[] =>
  [...source.matchAll(IMPORT)].flatMap((match) =>
    packageName(match.groups?.specifier ?? "")
  );

const missingDependencies = (
  manifest: Manifest,
  sources: readonly string[]
): string[] => [
  ...new Set(
    sources
      .flatMap(importedPackages)
      .filter((name) => !Object.hasOwn(manifest.dependencies ?? {}, name))
  ),
];

// bin の実体（dist/yoyou.js）は生成物なので、各 describe で確かめる前に束ね直す。
// 束ねる・npm pack・node の起動は、ほかの検査と並んで動くと既定の 5 秒を超えうる。
const PROCESS_TIMEOUT = 30_000;

describe("@upamune/yoyou の package.json", () => {
  let manifest: Manifest;

  beforeAll(async () => {
    await buildCli();
    manifest = await readManifest();
  }, PROCESS_TIMEOUT);

  it("版は semver で、src/version.ts の VERSION と一致する", () => {
    expect(manifest.version).toMatch(SEMVER);
    expect(VERSION).toBe(manifest.version);
  });

  it("init が .mcp.json に書く起動コマンドは、このパッケージのこの版を npx で指す", () => {
    expect(MCP_SERVER_ENTRY).toStrictEqual({
      args: ["-y", `${manifest.name}@${manifest.version}`, "mcp"],
      command: "npx",
    });
  });

  it("bin は 1 つで、scope を除いたパッケージ名になっていて、束ねた CLI を指す", () => {
    expect(manifest.bin).toStrictEqual({
      [unscopedName(manifest.name)]: BUNDLE_PATH,
    });
  });

  it("bin の実体は Node の shebang で始まり、実行できる", async () => {
    const file = path.join(PACKAGE_DIR, BUNDLE_PATH);
    const source = await read(file);

    expect(source.split("\n")[0]).toBe("#!/usr/bin/env node");
    await expect(access(file, constants.X_OK)).resolves.toBeUndefined();
  });

  it(
    "束ねた CLI は node でそのまま動き、版を返し、同梱のテンプレートで init できる",
    async () => {
      const bundle = path.join(PACKAGE_DIR, BUNDLE_PATH);
      const cwd = await mkdtemp(path.join(tmpdir(), "yoyou-bundle-"));

      try {
        const run = (args: readonly string[]) =>
          execFileSync(process.execPath, [bundle, ...args], {
            cwd,
            encoding: "utf-8",
          });

        expect(run(["--version"]).trim()).toBe(manifest.version);

        run(["init"]);

        await expect(
          read(path.join(cwd, ".claude", "skills", "yoyou", "SKILL.md"))
        ).resolves.toBe(
          await read(path.join(PACKAGE_DIR, "templates", "skill", "SKILL.md"))
        );
      } finally {
        await rm(cwd, { force: true, recursive: true });
      }
    },
    PROCESS_TIMEOUT
  );

  it("公開用の設定がある（public、リポジトリの場所、Node の版、ライセンス）", () => {
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.repository?.directory).toBe("packages/cli");
    expect(manifest.engines?.node).toBeDefined();
    expect(manifest.engines?.bun).toBeUndefined();
    expect(manifest.license).toBe("MIT");
  });

  it("依存はレジストリから取れる指定だけ（workspace: / file: / link: を使わない）", () => {
    expect(
      Object.values(manifest.dependencies ?? {}).filter((spec) =>
        /^(?:workspace|file|link|portal):/u.test(spec)
      )
    ).toStrictEqual([]);
  });

  it("src と束ねた CLI が import するパッケージはすべて dependencies にある", async () => {
    const files = [...(await sourceFiles()), BUNDLE_PATH];

    const sources = await Promise.all(
      files.map(async (file) => await read(path.join(PACKAGE_DIR, file)))
    );

    expect(missingDependencies(manifest, sources)).toStrictEqual([]);
  });

  it("LICENSE はリポジトリ直下のものと同じ", async () => {
    const root = await read(path.join(REPO_ROOT, "LICENSE"));

    await expect(read(path.join(PACKAGE_DIR, "LICENSE"))).resolves.toBe(root);
  });

  it("README はパッケージ名・Node.js が要ること・ドキュメントへのリンクを載せる", async () => {
    const readme = await read(path.join(PACKAGE_DIR, "README.md"));

    expect(readme).toContain(manifest.name);
    expect(readme).toContain("https://nodejs.org");
    expect(readme).toContain("docs/CLI.md");
  });
});

describe("npm pack の中身", () => {
  let pack: Pack;

  beforeAll(async () => {
    await buildCli();
    pack = npmPack(["--dry-run"]);
  }, PROCESS_TIMEOUT);

  it("過不足がなく、TypeScript のソース・テスト用の補助・秘密になりうるものを含まない", async () => {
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
        ["package.json", "src/cli.ts", "dist/.env", "dist/testing/x.js"],
        ["package.json", "dist/yoyou.js", "dist/.env"]
      )
    ).toStrictEqual([
      "入っていない: dist/yoyou.js",
      "余計に入っている: src/cli.ts",
      "余計に入っている: dist/testing/x.js",
      "入れてはいけない（TypeScript のソース（node_modules では Node が実行しない））: src/cli.ts",
      "入れてはいけない（秘密を含みうる設定）: dist/.env",
      "入れてはいけない（テスト用の補助）: dist/testing/x.js",
    ]);
  });
});
