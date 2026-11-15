/**
 * 公開前の通しの確認（`mise run release:check`）。手順は docs/RELEASE.md。
 *
 * 1. CLI を dist/yoyou.js に束ね（build.ts）、`npm pack` で tarball を packages/cli/dist/ に作って
 *    同梱物の過不足を確かめる
 * 2. その tarball を「公開済み」に見せる手元のレジストリを立てる（registry.ts）
 * 3. 一時ディレクトリに `npm install @upamune/yoyou@<版>` で入れ、`yoyou --version` / `--help` /
 *    `init` / `mcp`（initialize と tools/list）を動かす
 * 4. init が書いた .mcp.json の command / args（`npx -y @upamune/yoyou@<版> mcp`）を、空のキャッシュで
 *    そのまま起動して MCP の応答を確かめる（公開直後に MCP クライアントが初めて起動するのと同じ）
 *
 * 依存（effect）の取得に npm のレジストリへのネットワークが要る。手元の yoyou の設定やトークン、
 * npm の設定（~/.npmrc や npm_config_*）は読ませない。
 * 作った tarball は消さない。公開はこの tarball をそのまま `npm publish` する。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

import { SKILL_FILES } from "../src/init.ts";
import { buildCli } from "./build.ts";
import { probeMcp } from "./mcp-probe.ts";
import type { McpProbe } from "./mcp-probe.ts";
import {
  decodeManifest,
  expectedFiles,
  npmPack,
  PACKAGE_DIR,
  packProblems,
  unscopedName,
} from "./package-check.ts";
import type { Manifest } from "./package-check.ts";
import { startRegistry } from "./registry.ts";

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
  const [file = "", ...args] = command;

  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? COMMAND_TIMEOUT,
  });

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  child.stdout.on("data", (chunk: Buffer) => {
    stdout.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
  });

  await once(child, "close");

  ensure(
    child.exitCode === 0,
    `${command.join(" ")} が失敗しました（終了コード ${String(child.exitCode)}、シグナル ${String(child.signalCode)}）\n${Buffer.concat(stderr).toString("utf-8")}`
  );

  return Buffer.concat(stdout).toString("utf-8");
};

/**
 * 子プロセスの環境。手元の yoyou の設定・トークンと npm の設定（npm run が渡す npm_* や
 * ~/.npmrc のレジストリ・認証）を引き継がない。
 */
const isolatedEnv = (work: string, extra: Env) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("YOYOU_") && !/^npm_/iu.test(key)
    )
  ),
  YOYOU_CONFIG: path.join(work, "config.json"),
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
  // 存在しないファイルを指して、~/.npmrc を読ませない。
  npm_config_userconfig: path.join(work, "npmrc"),
  ...extra,
});

const packTarball = async (): Promise<string> => {
  await rm(OUT_DIR, { force: true, recursive: true });
  await mkdir(OUT_DIR, { recursive: true });

  ok(`束ねた CLI → ${path.relative(PACKAGE_DIR, await buildCli())}`);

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
  await writeFile(path.join(dir, "package.json"), '{ "private": true }\n');
  await run(["npm", "install", spec], {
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
  ok(`npm install ${spec}（手元のレジストリから）`);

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
    readFile(a, "utf-8"),
    readFile(b, "utf-8"),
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

  const mcpJson = await readFile(path.join(options.cwd, ".mcp.json"), "utf-8");
  const entry = Schema.decodeSync(McpJson)(mcpJson).mcpServers.yoyou;
  const expected = ["-y", `${manifest.name}@${manifest.version}`, "mcp"];

  ensure(
    entry.command === "npx" &&
      JSON.stringify(entry.args) === JSON.stringify(expected),
    `.mcp.json の yoyou が違います: ${JSON.stringify(entry)}`
  );
  ok(`yoyou init → .mcp.json: ${entry.command} ${entry.args.join(" ")}`);

  return entry;
};

/** .mcp.json の起動コマンドを、MCP クライアントと同じく空のキャッシュの npx で動かす。 */
const checkNpx = async (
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
    "npx が手元のレジストリから取得していません（別のキャッシュを使った可能性）"
  );

  const spec = `${manifest.name}@${manifest.version}`;

  const output = await run(["npx", "-y", spec, "--version"], {
    ...options,
    timeoutMs: INSTALL_TIMEOUT,
  });

  ensure(
    output.trim() === manifest.version,
    `npx -y ${spec} --version が ${output.trim()} を返しました`
  );
  ok(`npx -y ${spec} --version → ${output.trim()}`);
};

const verify = async (work: string, tarball: string): Promise<Manifest> => {
  const { manifest, raw } = await readPackedManifest(tarball);

  const registry = await startRegistry({
    manifest: raw,
    name: manifest.name,
    tarball: await readFile(tarball),
    upstream: UPSTREAM,
    version: manifest.version,
  });

  const env = (cache: string) =>
    isolatedEnv(work, {
      npm_config_cache: path.join(work, cache),
      npm_config_registry: registry.url,
    });

  try {
    const project = path.join(work, "project");
    const options = { cwd: project, env: env("cache-install") };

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

    await checkNpx(entry, manifest, {
      cwd: project,
      env: env("cache-npx"),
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
