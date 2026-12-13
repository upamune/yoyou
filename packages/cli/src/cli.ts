#!/usr/bin/env node
/**
 * yoyou の CLI。`yoyou deploy <フォルダ>` でフォルダを公開して URL を受け取る。
 *
 * 接続先とトークンは環境変数（YOYOU_API_URL / YOYOU_TOKEN）か、`yoyou login` が書く
 * ユーザーの設定ファイルから読む（config.ts）。サイトのフォルダには何も要求しない。
 * 結果（URL）は標準出力、進み具合と警告は標準エラーに出す（`url=$(yoyou deploy site)` で使える）。
 */
import path from "node:path";

import { Cause, Effect, Exit, Option } from "effect";

import { isAdminName, parseAdmin } from "./admin-commands.ts";
import type { AdminCommand } from "./admin-commands.ts";
import { runAdmin } from "./admin.ts";
import { makeClient } from "./api.ts";
import { parse, runSpec } from "./args.ts";
import type { Spec } from "./args.ts";
import { collectDirectory } from "./bundle.ts";
import type { BundleError } from "./bundle.ts";
import { loadConfig, normalizeApiUrl, saveConfig } from "./config.ts";
import type { ConfigError, Env } from "./config.ts";
import { deployBundle, resolveSiteName } from "./deploy.ts";
import { UsageError } from "./errors.ts";
import type { ClientError, CommandError } from "./errors.ts";
import { initProject } from "./init.ts";
import type { InitError } from "./init.ts";
import { clientFromEnv, runMcpServer } from "./mcp.ts";
import { promptSecret } from "./prompt.ts";
import type { PromptError } from "./prompt.ts";
import type { SiteNameError } from "./site-name.ts";
import { VERSION } from "./version.ts";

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

  サイトの管理（--api <url> と --json が使える。--json は API の応答をそのまま出す）
  yoyou rollback <site> [revision]
                              現行リビジョンを切り替える（省略で 1 つ前。--no-activate の版の公開にも使う）
  yoyou sites [list]          書けるサイトの一覧
  yoyou sites show <site>     サイトの詳細（URL・公開範囲・リビジョン・パス規則・招待）
  yoyou sites create <site>   サイトを作る
      --visibility <v>        public / invited / private（既定 private）
  yoyou sites delete <site> --yes
                              サイトを削除する（admin。元に戻せない）
  yoyou sites schedule <site> [--start <日時>] [--end <日時>]
      公開期間を置き換え（UTC、例 2027-01-01T00:00:00Z）。省略した側は制限なし
  yoyou visibility set <site> <public|invited|private>
                              公開範囲を変える
      --path <prefix>         指定すると、そのパス以下だけの規則（例: /private/）
  yoyou visibility clear <site> --path <prefix>
                              パス規則を外す
  yoyou invites list <site>   招待の一覧（パスごとの招待も含む）
  yoyou invites add <site> <email>
                              招待する（既にあればロールを変える）
      --role <r>              viewer / editor（既定 viewer）
      --path <prefix>         指定すると、そのパス規則の配下だけの招待（規則が先に要る。例: /private/）
  yoyou invites remove <site> <email>
                              招待を外す
      --path <prefix>         パス単位の招待を外す
  yoyou links create <site>   招待リンクを作る（URL は標準出力に 1 行だけ。再表示できない）
      --role <r>              viewer / editor（既定 viewer）
      --path <prefix>         指定すると、そのパス規則の配下だけに入れるリンク
      --expires <期限>        ISO 8601 か 7d / 24h（既定 7 日、最長 90 日）
      --max-uses <n>          使える回数（1〜1000、既定 1）
  yoyou links list <site>     招待リンクの一覧
  yoyou links revoke <site> <id>
                              招待リンクを失効させる

  トークンと監査ログ（admin）
  yoyou tokens list           トークンの一覧
  yoyou tokens issue <name> --scope <s> --namespace <p>
                              トークンを発行する（平文は標準出力に 1 行だけ。再表示できない）
      --scope <s>             deploy / share / admin（必須、複数指定可）
      --namespace <p>         書いてよいサイト名（必須、複数指定可。例: agent-*）
      --owner-email <email>   持ち主のメールアドレス
      --expires-at <時刻>     期限（ISO 8601）
  yoyou tokens revoke <id>    トークンを失効させる
  yoyou audit                 監査ログ（新しい順）
      --site <site>           サイトで絞る
      --limit <n>             件数（1〜500、既定 100）

Options:
  --api <url>                 管理 API の URL（YOYOU_API_URL より優先）
  --json                      結果を JSON で出力する（deploy と管理コマンド）
  -h, --help                  このヘルプを表示する
  -v, --version               バージョンを表示する

Environment:
  YOYOU_API_URL               管理 API の URL（例: https://api.example.com）
  YOYOU_TOKEN                 管理 API のトークン
  YOYOU_CONFIG                設定ファイルの場所（既定: ~/.config/yoyou/config.json）
`;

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
  | { readonly kind: "whoami"; readonly api: string | undefined }
  | AdminCommand;

/** deploy / init / login / whoami / mcp の仕様（管理コマンドは admin-commands.ts）。 */
const COMMANDS = {
  deploy: {
    allowed: ["activate", "api", "json", "site", "yes"],
    build: (rest, values) => ({
      activate: values.activate,
      api: values.api,
      directory: rest[0] ?? ".",
      json: values.json,
      kind: "deploy",
      site: values.site ?? rest[1],
      yes: values.yes,
    }),
    max: 2,
  },
  init: {
    allowed: ["force"],
    build: (rest, values) => ({
      directory: rest[0] ?? ".",
      force: values.force,
      kind: "init",
    }),
    max: 1,
  },
  login: {
    allowed: ["api"],
    build: (_, values) => ({ api: values.api, kind: "login" }),
    max: 0,
  },
  mcp: { allowed: [], build: () => ({ kind: "mcp" }), max: 0 },
  whoami: {
    allowed: ["api"],
    build: (_, values) => ({ api: values.api, kind: "whoami" }),
    max: 0,
  },
} as const satisfies Readonly<Record<string, Spec<Command>>>;

const isCommandName = (name: string): name is keyof typeof COMMANDS =>
  Object.hasOwn(COMMANDS, name);

export const parseCommand = (
  argv: readonly string[]
): Effect.Effect<Command, UsageError> =>
  Effect.gen(function* run() {
    const parsed = yield* parse(argv);
    const { values } = parsed;
    const [name, ...rest] = parsed.positionals;

    if (values.help || (name === undefined && !values.version)) {
      return { kind: "help" } as const;
    }

    if (values.version || name === undefined) {
      return { kind: "version" } as const;
    }

    if (isAdminName(name)) {
      return yield* parseAdmin(name, rest, parsed);
    }

    if (!isCommandName(name)) {
      return yield* new UsageError({ message: `不明なコマンドです: ${name}` });
    }

    return yield* runSpec<Command>(name, COMMANDS[name], parsed, rest);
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
  | CommandError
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
  if (command.kind === "admin") {
    return runAdmin(io, command);
  }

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
