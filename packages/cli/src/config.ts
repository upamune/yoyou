/**
 * 管理 API の接続先とトークンを決める。
 *
 * 優先順位: コマンドラインの --api（URL だけ）＞ 環境変数 ＞ ユーザーの設定ファイル。
 * 設定ファイルはプロジェクトの外（$XDG_CONFIG_HOME/yoyou/config.json、既定は
 * ~/.config/yoyou/config.json）に置くので、サイトのフォルダやリポジトリにはコミットされない。
 * トークンはコマンドラインの引数では受け取らない（シェルの履歴や ps に残るため）。
 */
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { Data, Effect, Schema } from "effect";

import { readTextIfExists } from "./files.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export interface Config {
  /** 末尾スラッシュなしの API のベース URL（例: https://api.example.com）。 */
  readonly apiUrl: string;
  readonly token: string;
}

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string;
}> {}

const ConfigFileSchema = Schema.Struct({
  apiUrl: Schema.optionalKey(Schema.String),
  token: Schema.optionalKey(Schema.String),
});

type ConfigFile = typeof ConfigFileSchema.Type;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

const isLoopback = (hostname: string): boolean =>
  LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");

/** 設定ファイルの場所。YOYOU_CONFIG で差し替えられる（テストや複数環境の切り替え用）。 */
export const configPath = (env: Env): string => {
  if (env.YOYOU_CONFIG !== undefined && env.YOYOU_CONFIG !== "") {
    return path.resolve(env.YOYOU_CONFIG);
  }

  const base =
    env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? env.XDG_CONFIG_HOME
      : path.join(homedir(), ".config");

  return path.join(base, "yoyou", "config.json");
};

/**
 * API の URL を検証して正規化する。トークンを平文の HTTP で送らないよう、
 * http:// はループバック（wrangler dev など手元の API）だけに許す。
 */
export const normalizeApiUrl = (
  raw: string
): Effect.Effect<string, ConfigError> => {
  let url: URL;

  try {
    url = new URL(raw.trim());
  } catch {
    return Effect.fail(
      new ConfigError({ message: `API の URL が不正です: ${raw}` })
    );
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return Effect.fail(
      new ConfigError({ message: "API の URL は https:// で指定してください" })
    );
  }

  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    return Effect.fail(
      new ConfigError({
        message:
          "トークンを平文で送らないよう、http:// は localhost の API にだけ使えます。https:// で指定してください",
      })
    );
  }

  if (url.username !== "" || url.password !== "") {
    return Effect.fail(
      new ConfigError({ message: "API の URL に認証情報を含めないでください" })
    );
  }

  return Effect.succeed(`${url.origin}${url.pathname.replace(/\/+$/u, "")}`);
};

const readConfigFile = (file: string): Effect.Effect<ConfigFile, ConfigError> =>
  readTextIfExists(file).pipe(
    Effect.mapError(
      () => new ConfigError({ message: `設定ファイルを読めません: ${file}` })
    ),
    Effect.flatMap((text) =>
      Schema.decodeEffect(Schema.fromJsonString(ConfigFileSchema))(
        text ?? "{}"
      ).pipe(
        Effect.mapError(
          () =>
            new ConfigError({
              message: `設定ファイルの形式が不正です: ${file}`,
            })
        )
      )
    )
  );

const present = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

export interface LoadOptions {
  readonly env: Env;
  /** コマンドラインの --api。 */
  readonly apiUrl?: string | undefined;
}

const missingMessage = (apiUrl: boolean, token: boolean): string => {
  const missing = [
    apiUrl ? null : "API の URL（YOYOU_API_URL）",
    token ? null : "トークン（YOYOU_TOKEN）",
  ]
    .filter((item) => item !== null)
    .join("と");

  return `${missing}が設定されていません。環境変数で与えるか、\`yoyou login\` で設定ファイルに保存してください。`;
};

/**
 * 設定ファイルのトークンは、同じファイルに保存した URL にだけ送る。
 * --api や YOYOU_API_URL で別の URL を指した（リポジトリの .mcp.json の env で
 * 差し替えられた場合も含む）ときに、保存したトークンを別のホストへ渡さないため。
 */
const fileTokenFor = (
  file: ConfigFile,
  apiUrl: string
): Effect.Effect<string, ConfigError> =>
  Effect.gen(function* resolve() {
    const token = present(file.token);
    const savedUrl = present(file.apiUrl);

    if (token === undefined || savedUrl === undefined) {
      return yield* new ConfigError({ message: missingMessage(true, false) });
    }

    const normalizedSaved = yield* normalizeApiUrl(savedUrl);

    if (normalizedSaved !== apiUrl) {
      return yield* new ConfigError({
        message: `設定ファイルのトークンは ${normalizedSaved} 用なので、${apiUrl} には送りません。YOYOU_TOKEN で与えるか、\`yoyou login --api ${apiUrl}\` を実行してください。`,
      });
    }

    return token;
  });

/** 接続先とトークンを決める。足りなければ、どう設定すればよいかを伝えるエラーにする。 */
export const loadConfig = (
  options: LoadOptions
): Effect.Effect<Config, ConfigError> =>
  Effect.gen(function* load() {
    const envUrl =
      present(options.apiUrl) ?? present(options.env.YOYOU_API_URL);

    const envToken = present(options.env.YOYOU_TOKEN);

    // 環境変数だけで足りるなら設定ファイルは読まない（壊れたファイルで CI を止めない）。
    if (envUrl !== undefined && envToken !== undefined) {
      return { apiUrl: yield* normalizeApiUrl(envUrl), token: envToken };
    }

    const file = yield* readConfigFile(configPath(options.env));
    const rawUrl = envUrl ?? present(file.apiUrl);

    if (rawUrl === undefined) {
      return yield* new ConfigError({
        message: missingMessage(false, envToken !== undefined),
      });
    }

    const apiUrl = yield* normalizeApiUrl(rawUrl);

    return {
      apiUrl,
      token: envToken ?? (yield* fileTokenFor(file, apiUrl)),
    };
  });

/**
 * 設定ファイルに保存する。本人だけが読めるように 0600（ディレクトリは 0700）で書く。
 * 一時ファイルを 0600 で作ってから置き換えるので、権限の広い状態のファイルにトークンが載る瞬間がない。
 */
export const saveConfig = (
  env: Env,
  config: Config
): Effect.Effect<string, ConfigError> => {
  const file = configPath(env);
  const temporary = `${file}.${process.pid}.tmp`;

  return Effect.tryPromise({
    catch: () =>
      new ConfigError({ message: `設定ファイルに書き込めません: ${file}` }),
    try: async () => {
      await mkdir(path.dirname(file), { mode: 0o700, recursive: true });

      try {
        await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }

      return file;
    },
  });
};
