/**
 * 公開前の通しの確認（`mise run release:check`）。手順は docs/RELEASE.md。
 *
 * 1. `npm pack` で tarball を packages/cli/dist/ に作り、同梱物の過不足を確かめる
 * 2. その tarball を「公開済み」に見せる手元のレジストリを立てる（registry.ts）
 * 3. 一時ディレクトリに `bun add @upamune/yoyou@<版>` で入れ、`yoyou --version` / `--help` /
 *    `init` / `mcp`（initialize と tools/list）を動かす
 * 4. init が書いた .mcp.json の command / args（`bunx @upamune/yoyou@<版> mcp`）を、空のキャッシュで
 *    そのまま起動して MCP の応答を確かめる（公開直後に MCP クライアントが初めて起動するのと同じ）
 *
 * 依存（effect）の取得に npm のレジストリへのネットワークが要る。手元の yoyou の設定やトークンは読ませない。
 * 作った tarball は消さない。公開はこの tarball をそのまま `npm publish` する。
 */
import { access, constants, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

import { SKILL_FILES } from "../src/init";
import { probeMcp } from "./mcp-probe";
import type { McpProbe } from "./mcp-probe";
import {
  decodeManifest,
  expectedFiles,
  npmPack,
  PACKAGE_DIR,
  packProblems,
  unscopedName,
} from "./package-check";
import type { Manifest } from "./package-check";
import { startRegistry } from "./registry";

const OUT_DIR = path.join(PACKAGE_DIR, "dist");

const UPSTREAM =
  process.env.YOYOU_RELEASE_UPSTREAM ?? "https://registry.npmjs.org";

const INSTALL_TIMEOUT = 180_000;
const COMMAND_TIMEOUT = 30_000;

type Env = Readonly<Record<string, string | undefined>>;

interface RunOptions {
  readonly cwd: string;
  readonly env: Env;
}

const McpJson = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      yoyou: Schema.Struct({
        args: Schema.Array(Schema.String),
        command: Schema.String,
      }),
    }),
  })
);

const RawManifest = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown)
);

const ok = (message: string) => {
  process.stderr.write(`ok: ${message}\n`);
};

const ensure = (condition: boolean, message: string) => {
  if (!condition) {
    throw new Error(message);
  }
};

/** コマンドを実行して標準出力を返す。失敗したら標準エラーを添えて投げる。 */
const run = async (
  command: readonly string[],
  options: RunOptions & { readonly timeoutMs?: number }
): Promise<string> => {
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env,
    stderr: "pipe",
    stdout: "pipe",
    timeout: options.timeoutMs ?? COMMAND_TIMEOUT,
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  ensure(
    code === 0,
    `${command.join(" ")} が終了コード ${code} で失敗しました\n${stderr}`
  );

  return stdout;
};

/** 子プロセスの環境。手元の yoyou の設定・トークンとレジストリの設定を引き継がない。 */
const isolatedEnv = (work: string, extra: Env) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("YOYOU_") && !key.startsWith("BUN_CONFIG_")
    )
  ),
  YOYOU_CONFIG: path.join(work, "config.json"),
  ...extra,
});

const packTarball = async (): Promise<string> => {
  await rm(OUT_DIR, { force: true, recursive: true });
  await mkdir(OUT_DIR, { recursive: true });

  const pack = npmPack(["--pack-destination", OUT_DIR]);
  const problems = packProblems(pack.files, await expectedFiles());

  ensure(
    problems.length === 0,
    `パックの中身が違います:\n${problems.join("\n")}`
  );

  const tarball = path.join(OUT_DIR, pack.filename);

  ok(`npm pack → ${tarball}（${pack.files.length} ファイル）`);

  return tarball;
};

const readPackedManifest = async (tarball: string) => {
  const text = await run(["tar", "-xOzf", tarball, "package/package.json"], {
    cwd: OUT_DIR,
    env: process.env,
  });

  return {
    manifest: decodeManifest(text),
    // レジストリのメタデータには package.json をそのまま載せる。
    raw: Schema.decodeSync(RawManifest)(text),
  };
};

const install = async (
  work: string,
  env: Env,
  manifest: Manifest
): Promise<string> => {
  const dir = path.join(work, "install");
  const spec = `${manifest.name}@${manifest.version}`;

  await mkdir(dir);
  await Bun.write(path.join(dir, "package.json"), '{ "private": true }\n');
  await run([process.execPath, "add", spec], {
    cwd: dir,
    env,
    timeoutMs: INSTALL_TIMEOUT,
  });

  const bin = path.join(
    dir,
    "node_modules",
    ".bin",
    unscopedName(manifest.name)
  );

  await access(bin, constants.X_OK);
  ok(`bun add ${spec}（手元のレジストリから）`);

  return bin;
};

const checkProbe = (probe: McpProbe, manifest: Manifest, label: string) => {
  ensure(
    probe.serverName === "yoyou" && probe.serverVersion === manifest.version,
    `${label}: serverInfo が違います（${probe.serverName} ${probe.serverVersion}）`
  );
  ensure(
    probe.tools.includes("deploy"),
    `${label}: tools/list に deploy がありません（${probe.tools.join(", ")}）`
  );
  ok(
    `${label}: initialize（${probe.protocolVersion}）と tools/list（${probe.tools.length} 個）に応答`
  );
};

const checkCommands = async (
  bin: string,
  manifest: Manifest,
  options: RunOptions
) => {
  const versionOutput = await run([bin, "--version"], options);
  const version = versionOutput.trim();

  ensure(
    version === manifest.version,
    `yoyou --version が ${version} を返しました（期待: ${manifest.version}）`
  );
  ok(`yoyou --version → ${version}`);

  const help = await run([bin, "--help"], options);

  ensure(help.includes("yoyou init"), "yoyou --help に使い方が出ません");
  ok("yoyou --help");
};

const sameText = async (a: string, b: string): Promise<boolean> => {
  const [left, right] = await Promise.all([
    Bun.file(a).text(),
    Bun.file(b).text(),
  ]);

  return left === right;
};

/** yoyou init を実行し、書かれた .mcp.json の yoyou のエントリを返す。 */
const checkInit = async (
  bin: string,
  manifest: Manifest,
  options: RunOptions
) => {
  await run([bin, "init"], options);

  const same = await Promise.all(
    SKILL_FILES.map(
      async (name) =>
        await sameText(
          path.join(options.cwd, ".claude", "skills", "yoyou", name),
          path.join(PACKAGE_DIR, "templates", "skill", name)
        )
    )
  );

  ensure(
    same.every(Boolean),
    "init が置いたスキルが同梱のテンプレートと違います"
  );

  const mcpJson = await Bun.file(path.join(options.cwd, ".mcp.json")).text();
  const entry = Schema.decodeSync(McpJson)(mcpJson).mcpServers.yoyou;
  const expected = [`${manifest.name}@${manifest.version}`, "mcp"];

  ensure(
    entry.command === "bunx" &&
      JSON.stringify(entry.args) === JSON.stringify(expected),
    `.mcp.json の yoyou が違います: ${JSON.stringify(entry)}`
  );
  ok(`yoyou init → .mcp.json: ${entry.command} ${entry.args.join(" ")}`);

  return entry;
};

/** .mcp.json の起動コマンドを、MCP クライアントと同じく空のキャッシュの bunx で動かす。 */
const checkBunx = async (
  entry: { readonly command: string; readonly args: readonly string[] },
  manifest: Manifest,
  options: RunOptions & { readonly hits: () => number }
) => {
  const before = options.hits();

  const probe = await probeMcp({
    ...entry,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: INSTALL_TIMEOUT,
  });

  checkProbe(probe, manifest, `${entry.command} ${entry.args.join(" ")}`);
  ensure(
    options.hits() > before,
    "bunx が手元のレジストリから取得していません（別のキャッシュを使った可能性）"
  );

  const spec = `${manifest.name}@${manifest.version}`;
  const output = await run(["bunx", spec, "--version"], options);

  ensure(
    output.trim() === manifest.version,
    `bunx ${spec} --version が ${output.trim()} を返しました`
  );
  ok(`bunx ${spec} --version → ${output.trim()}`);
};

const verify = async (work: string, tarball: string): Promise<Manifest> => {
  const { manifest, raw } = await readPackedManifest(tarball);

  const registry = startRegistry({
    manifest: raw,
    name: manifest.name,
    tarball: await Bun.file(tarball).bytes(),
    upstream: UPSTREAM,
    version: manifest.version,
  });

  const env = (cache: string) =>
    isolatedEnv(work, {
      BUN_CONFIG_REGISTRY: registry.url,
      BUN_INSTALL_CACHE_DIR: path.join(work, cache),
    });

  try {
    const project = path.join(work, "project");
    const options = { cwd: project, env: env("cache-add") };

    await mkdir(project);

    const bin = await install(work, options.env, manifest);

    await checkCommands(bin, manifest, options);

    const entry = await checkInit(bin, manifest, options);

    const probe = await probeMcp({
      ...options,
      args: ["mcp"],
      command: bin,
      timeoutMs: COMMAND_TIMEOUT,
    });

    checkProbe(probe, manifest, "yoyou mcp");

    await checkBunx(entry, manifest, {
      cwd: project,
      env: env("cache-bunx"),
      hits: registry.hits,
    });

    return manifest;
  } finally {
    await registry.stop();
  }
};

/** npm pack はディスクの中身を詰めるので、コミットしていない変更があれば知らせる（CI では空になる）。 */
const warnIfDirty = async () => {
  const status = await run(["git", "status", "--porcelain", "--", "."], {
    cwd: PACKAGE_DIR,
    env: process.env,
  });

  if (status.trim() !== "") {
    process.stderr.write(
      `注意: packages/cli にコミットしていない変更があります。公開する tarball はコミット済みの状態から作ること\n${status}`
    );
  }
};

const main = async () => {
  await warnIfDirty();

  const tarball = await packTarball();
  const work = await mkdtemp(path.join(tmpdir(), "yoyou-release-"));

  try {
    const manifest = await verify(work, tarball);

    process.stdout.write(
      [
        `${manifest.name}@${manifest.version} の公開前の確認が通りました。`,
        `公開する tarball: ${tarball}`,
        "公開の手順は docs/RELEASE.md",
        "",
      ].join("\n")
    );
  } finally {
    await rm(work, { force: true, recursive: true });
  }
};

try {
  await main();
} catch (error) {
  process.stderr.write(
    `error: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
