#!/usr/bin/env bun
/**
 * yoyou の CLI。`yoyou deploy <フォルダ>` でフォルダを公開して URL を受け取る。
 *
 * 接続先とトークンは環境変数（YOYOU_API_URL / YOYOU_TOKEN）か、`yoyou login` が書く
 * ユーザーの設定ファイルから読む（config.ts）。サイトのフォルダには何も要求しない。
 * 結果（URL）は標準出力、進み具合と警告は標準エラーに出す（`url=$(yoyou deploy site)` で使える）。
 */
import path from "node:path";
import { parseArgs } from "node:util";

import { Cause, Data, Effect, Exit, Option } from "effect";

import { makeClient } from "./api";
import { collectDirectory } from "./bundle";
import type { BundleError } from "./bundle";
import { loadConfig, normalizeApiUrl, saveConfig } from "./config";
import type { ConfigError, Env } from "./config";
import { deployBundle, resolveSiteName } from "./deploy";
import type { ClientError } from "./errors";
import { initProject } from "./init";
import type { InitError } from "./init";
import { clientFromEnv, runMcpServer } from "./mcp";
import { promptSecret } from "./prompt";
import type { PromptError } from "./prompt";
import type { SiteNameError } from "./site-name";
import { VERSION } from "./version";

export const usage = `yoyou - フォルダを投げると URL が返る、Cloudflare 上の小さなホスティング基盤

Usage:
  yoyou deploy [dir] [site]   フォルダをデプロイしてサイトの URL を表示する
      --site <name>           サイト名（省略時はフォルダ名。dist などは親フォルダ名）
      --no-activate           公開中のサイトを切り替えずにアップロードだけする（/rev/<n>/ で確認）
      --json                  結果を JSON で出力する
      -y, --yes               プロジェクトのルート（.git / package.json があり index.html が無い）でも送る
  yoyou init [dir]            プロジェクトに yoyou のスキルと MCP の定義（.mcp.json）を置く
      --force                 既にあるファイルも上書きする
  yoyou login                 API の URL とトークンを設定ファイルに保存する
  yoyou whoami                使っているトークンの情報を表示する
  yoyou mcp                   エージェント向けの MCP サーバーを起動する（stdio）

Options:
  --api <url>                 管理 API の URL（YOYOU_API_URL より優先）
  -h, --help                  このヘルプを表示する
  -v, --version               バージョンを表示する

Environment:
  YOYOU_API_URL               管理 API の URL（例: https://api.example.com）
  YOYOU_TOKEN                 管理 API のトークン
  YOYOU_CONFIG                設定ファイルの場所（既定: ~/.config/yoyou/config.json）
`;

export class UsageError extends Data.TaggedError("UsageError")<{
  readonly message: string;
}> {}

export type Command =
  | {
      readonly kind: "deploy";
      readonly directory: string;
      readonly site: string | undefined;
      readonly activate: boolean;
      readonly json: boolean;
      readonly yes: boolean;
      readonly api: string | undefined;
    }
  | { readonly kind: "help" }
  | {
      readonly kind: "init";
      readonly directory: string;
      readonly force: boolean;
    }
  | { readonly kind: "login"; readonly api: string | undefined }
  | { readonly kind: "mcp" }
  | { readonly kind: "version" }
  | { readonly kind: "whoami"; readonly api: string | undefined };

const OPTIONS = {
  activate: { default: true, type: "boolean" },
  api: { type: "string" },
  force: { default: false, type: "boolean" },
  help: { default: false, short: "h", type: "boolean" },
  json: { default: false, type: "boolean" },
  site: { type: "string" },
  version: { default: false, short: "v", type: "boolean" },
  yes: { default: false, short: "y", type: "boolean" },
} as const;

const parse = (argv: readonly string[]) =>
  Effect.try({
    catch: (error) =>
      new UsageError({
        message: error instanceof Error ? error.message : "引数が不正です",
      }),
    try: () =>
      parseArgs({
        allowNegative: true,
        allowPositionals: true,
        args: [...argv],
        options: OPTIONS,
        strict: true,
      }),
  });

type Values = Effect.Success<ReturnType<typeof parse>>["values"];

/** 位置引数の数を確かめてからコマンドを組み立てる。 */
const withArgs =
  (max: number, build: (rest: readonly string[], values: Values) => Command) =>
  (name: string, rest: readonly string[], values: Values) =>
    rest.length > max
      ? Effect.fail(new UsageError({ message: `${name} の引数が多すぎます` }))
      : Effect.succeed(build(rest, values));

const COMMANDS = {
  deploy: withArgs(2, (rest, values) => ({
    activate: values.activate,
    api: values.api,
    directory: rest[0] ?? ".",
    json: values.json,
    kind: "deploy",
    site: values.site ?? rest[1],
    yes: values.yes,
  })),
  init: withArgs(1, (rest, values) => ({
    directory: rest[0] ?? ".",
    force: values.force,
    kind: "init",
  })),
  login: withArgs(0, (_, values) => ({ api: values.api, kind: "login" })),
  mcp: withArgs(0, () => ({ kind: "mcp" })),
  whoami: withArgs(0, (_, values) => ({ api: values.api, kind: "whoami" })),
} as const;

const isCommandName = (name: string): name is keyof typeof COMMANDS =>
  Object.hasOwn(COMMANDS, name);

export const parseCommand = (
  argv: readonly string[]
): Effect.Effect<Command, UsageError> =>
  Effect.gen(function* run() {
    const { positionals, values } = yield* parse(argv);
    const [name, ...rest] = positionals;

    if (values.help || (name === undefined && !values.version)) {
      return { kind: "help" } as const;
    }

    if (values.version || name === undefined) {
      return { kind: "version" } as const;
    }

    if (!isCommandName(name)) {
      return yield* new UsageError({ message: `不明なコマンドです: ${name}` });
    }

    return yield* COMMANDS[name](name, rest, values);
  });

/** 出力先（テストで差し替える）。 */
export interface Io {
  readonly env: Env;
  readonly cwd: string;
  /** 結果（URL・JSON）。 */
  readonly out: (text: string) => void;
  /** 進み具合・警告・エラー。 */
  readonly err: (text: string) => void;
  /** トークンの入力（省略時は端末から伏せ字で読む）。 */
  readonly readSecret?: (label: string) => Effect.Effect<string, PromptError>;
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
};

const SKIPPED_PREVIEW = 8;

const formatSkipped = (skipped: readonly string[]): string => {
  const shown = skipped.slice(0, SKIPPED_PREVIEW).join(", ");
  const more = skipped.length - SKIPPED_PREVIEW;

  return more > 0 ? `${shown} ほか ${more} 件` : shown;
};

const runDeploy = (io: Io, command: Extract<Command, { kind: "deploy" }>) =>
  Effect.gen(function* run() {
    const directory = path.resolve(io.cwd, command.directory);
    const config = yield* loadConfig({ apiUrl: command.api, env: io.env });
    const site = yield* resolveSiteName(command.site, directory);

    const bundle = yield* collectDirectory(directory, {
      allowProjectRoot: command.yes,
    });

    io.err(
      `${site} にデプロイします（${bundle.entries.length} ファイル、${formatBytes(bundle.totalBytes)}）\n`
    );

    if (bundle.skipped.length > 0) {
      io.err(`送らないもの: ${formatSkipped(bundle.skipped)}\n`);
    }

    const outcome = yield* deployBundle(makeClient(config), {
      activate: command.activate,
      bundle,
      site,
    });

    for (const warning of outcome.warnings) {
      io.err(`注意: ${warning}\n`);
    }

    const { result } = outcome;

    if (command.json) {
      io.out(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.active) {
      io.err(`公開しました（リビジョン ${result.revision}）\n`);
      io.out(`${result.url}\n`);
    } else {
      io.err(
        `アップロードしました（リビジョン ${result.revision}、未公開）。公開するには rollback でリビジョン ${result.revision} を指定します\n`
      );
      io.out(`${result.previewUrl}\n`);
    }
  });

const runInit = (io: Io, command: Extract<Command, { kind: "init" }>) =>
  Effect.gen(function* run() {
    const root = path.resolve(io.cwd, command.directory);
    const result = yield* initProject(root, { force: command.force });

    const lines = [
      ...result.created.map((file) => `作成: ${file}`),
      ...result.updated.map((file) => `更新: ${file}`),
      ...result.unchanged.map((file) => `変更なし: ${file}`),
      ...result.skipped.map((file) => `そのまま（手が入っています）: ${file}`),
    ];

    io.out(`${lines.join("\n")}\n`);

    if (result.skipped.length > 0) {
      io.err(
        "既にあるファイルは変えていません。置き換えるには --force を付けます\n"
      );
    }

    io.err(
      "MCP サーバーは YOYOU_API_URL / YOYOU_TOKEN か `yoyou login` の設定で API に接続します（トークンはリポジトリに書かないこと）\n"
    );
  });

const resolveLoginApiUrl = (io: Io, flag: string | undefined) =>
  Effect.gen(function* run() {
    const fromConfig = yield* loadConfig({ env: io.env }).pipe(
      Effect.map((config) => config.apiUrl),
      Effect.option
    );

    const candidate =
      flag ?? io.env.YOYOU_API_URL ?? Option.getOrUndefined(fromConfig);

    if (candidate === undefined) {
      return yield* new UsageError({
        message:
          "API の URL を --api で指定してください（例: yoyou login --api https://api.example.com）",
      });
    }

    return yield* normalizeApiUrl(candidate);
  });

const runLogin = (io: Io, command: Extract<Command, { kind: "login" }>) =>
  Effect.gen(function* run() {
    const apiUrl = yield* resolveLoginApiUrl(io, command.api);

    const token = yield* (io.readSecret ?? promptSecret)(
      `${apiUrl} のトークン: `
    ).pipe(
      Effect.filterOrFail(
        (value) => value !== "",
        () => new UsageError({ message: "トークンが空です" })
      )
    );

    // 保存する前に、そのトークンで API に入れることを確かめる。
    const me = yield* makeClient({ apiUrl, token }).me();
    const file = yield* saveConfig(io.env, { apiUrl, token });

    io.out(
      `${me.name}（${me.scopes.join(", ")}）として ${apiUrl} に接続しました\n`
    );
    io.err(`保存先: ${file}\n`);

    if (io.env.YOYOU_TOKEN !== undefined && io.env.YOYOU_TOKEN !== "") {
      io.err(
        "注意: 環境変数 YOYOU_TOKEN が設定されているので、そちらが優先されます\n"
      );
    }
  });

const runWhoami = (io: Io, command: Extract<Command, { kind: "whoami" }>) =>
  Effect.gen(function* run() {
    const config = yield* loadConfig({ apiUrl: command.api, env: io.env });
    const me = yield* makeClient(config).me();

    io.out(
      [
        `API: ${config.apiUrl}`,
        `トークン: ${me.name}（${me.id}）`,
        `持ち主: ${me.ownerEmail ?? "-"}`,
        `名前空間: ${me.namespaces.join(", ")}`,
        `スコープ: ${me.scopes.join(", ")}`,
        "",
      ].join("\n")
    );
  });

type CliError =
  | BundleError
  | ClientError
  | ConfigError
  | InitError
  | PromptError
  | SiteNameError
  | UsageError;

const describe = (error: CliError): string => {
  if (error._tag === "ApiError") {
    return error.status === 401
      ? `${error.message}（トークンを確かめてください。\`yoyou login\` で設定し直せます）`
      : `${error.message}（HTTP ${error.status}）`;
  }

  return error._tag === "UsageError"
    ? `${error.message}\n\n${usage}`
    : error.message;
};

export const run = (
  io: Io,
  command: Command
): Effect.Effect<void, CliError> => {
  switch (command.kind) {
    case "deploy": {
      return runDeploy(io, command);
    }

    case "help": {
      return Effect.sync(() => {
        io.out(usage);
      });
    }

    case "init": {
      return runInit(io, command);
    }

    case "login": {
      return runLogin(io, command);
    }

    case "mcp": {
      return runMcpServer({ client: clientFromEnv(io.env), workspace: io.cwd });
    }

    case "version": {
      return Effect.sync(() => {
        io.out(`${VERSION}\n`);
      });
    }

    case "whoami": {
      return runWhoami(io, command);
    }

    default: {
      return Effect.void;
    }
  }
};

/**
 * CLI の境界。終了コードを返す。
 * MCP サーバーはクライアントが stdin を閉じると中断で終わるので、中断だけなら正常終了にする。
 */
export const main = async (
  argv: readonly string[],
  io: Io
): Promise<number> => {
  const exit = await Effect.runPromiseExit(
    parseCommand(argv).pipe(Effect.flatMap((command) => run(io, command)))
  );

  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
    return 0;
  }

  const failure = Cause.findErrorOption(exit.cause);

  io.err(
    `error: ${Option.isSome(failure) ? describe(failure.value) : Cause.pretty(exit.cause)}\n`
  );

  return 1;
};

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    err: (text) => {
      process.stderr.write(text);
    },
    out: (text) => {
      process.stdout.write(text);
    },
  });

  process.exitCode = code;
}
