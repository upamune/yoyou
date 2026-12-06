/**
 * セットアップ用: 環境変数（.env）の個人値から、各 Worker（配信・API・管理 Web UI）のデプロイ用設定
 * `wrangler.local.jsonc`（.gitignore 済み）を組み立てる。
 *
 * リポジトリの `wrangler.jsonc` はダミー値のままにしておき、ドメイン・D1 の ID・Access の値は
 * ここで差し込む。ルート（`*.<BASE_DOMAIN>/*` など）も BASE_DOMAIN から作るので、
 * 2 つの Worker で値がずれない。
 */
import { readAccessConfig, sharesAudience } from "@yoyou/access";
import { Data, Effect, Schema } from "effect";
import { parse, printParseErrorCode } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

const HOSTNAME_PATTERN = new RegExp(
  `^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`,
  "u"
);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

const DIGITS_PATTERN = /^[1-9]\d{0,5}$/u;

const Hostname = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(HOSTNAME_PATTERN, {
      message: "ドメイン名の形式（例: example.com）で書く",
    })
  )
);

const DatabaseId = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(UUID_PATTERN, {
      message:
        "D1 の database_id（wrangler d1 create の出力にある UUID）を入れる",
    }),
    Schema.makeFilter((id: string) =>
      id === PLACEHOLDER_ID ? "ダミーの database_id のまま" : true
    )
  )
);

const MaxTokens = Schema.String.pipe(
  Schema.check(Schema.isPattern(DIGITS_PATTERN, { message: "正の整数で書く" }))
);

const COUNT_PATTERN = /^(?:0|[1-9]\d{0,6})$/u;

/** 回数の上限（0 は「数えない」）。 */
const RateLimit = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(COUNT_PATTERN, {
      message: "0 以上の整数で書く（0 で数えない）",
    })
  )
);

/** Database / File / Warehouse の回数の上限の変数（docs/PLATFORM.md の「回数の上限」）。 */
const RATE_LIMIT_KEYS = [
  "RATE_LIMIT_DB_SITE",
  "RATE_LIMIT_DB_VIEWER",
  "RATE_LIMIT_FILES_SITE",
  "RATE_LIMIT_FILES_VIEWER",
  "RATE_LIMIT_WAREHOUSE_SITE",
  "RATE_LIMIT_WAREHOUSE_VIEWER",
] as const;

/** 読む環境変数。値は前後の空白を落としてから検証する（ホスト名は小文字にする）。 */
const SetupEnv = Schema.Struct({
  ACCESS_AUD: Schema.optionalKey(Schema.String),
  ACCESS_TEAM_DOMAIN: Schema.optionalKey(Schema.String),
  ADMIN_ACCESS_AUD: Schema.optionalKey(Schema.String),
  ADMIN_EMAILS: Schema.optionalKey(Schema.String),
  AI_GATEWAY_CACHE_TTL: Schema.optionalKey(Schema.String),
  AI_GATEWAY_ID: Schema.optionalKey(Schema.String),
  AI_IMAGE_MODEL: Schema.optionalKey(Schema.String),
  AI_MAX_TOKENS: Schema.optionalKey(MaxTokens),
  AI_MODEL: Schema.optionalKey(Schema.String),
  AI_MODELS: Schema.optionalKey(Schema.String),
  BASE_DOMAIN: Hostname,
  D1_DATABASE_ID: DatabaseId,
  OLLAMA_MODEL: Schema.optionalKey(Schema.String),
  OLLAMA_MODELS: Schema.optionalKey(Schema.String),
  RATE_LIMIT_DB_SITE: Schema.optionalKey(RateLimit),
  RATE_LIMIT_DB_VIEWER: Schema.optionalKey(RateLimit),
  RATE_LIMIT_FILES_SITE: Schema.optionalKey(RateLimit),
  RATE_LIMIT_FILES_VIEWER: Schema.optionalKey(RateLimit),
  RATE_LIMIT_WAREHOUSE_SITE: Schema.optionalKey(RateLimit),
  RATE_LIMIT_WAREHOUSE_VIEWER: Schema.optionalKey(RateLimit),
  REVISION_RETENTION: Schema.optionalKey(RateLimit),
  ZONE_NAME: Schema.optionalKey(Hostname),
});

type SetupValues = typeof SetupEnv.Type;

const KEYS = [
  "ACCESS_AUD",
  "ACCESS_TEAM_DOMAIN",
  "ADMIN_ACCESS_AUD",
  "ADMIN_EMAILS",
  "AI_GATEWAY_CACHE_TTL",
  "AI_GATEWAY_ID",
  "AI_IMAGE_MODEL",
  "AI_MAX_TOKENS",
  "AI_MODEL",
  "AI_MODELS",
  "BASE_DOMAIN",
  "D1_DATABASE_ID",
  "OLLAMA_MODEL",
  "OLLAMA_MODELS",
  ...RATE_LIMIT_KEYS,
  "REVISION_RETENTION",
  "ZONE_NAME",
] as const;

/** 空にすると「既定値のまま」になる変数（AI_MODEL・AI_IMAGE_MODEL は空が「AI を使わない」なので含めない）。 */
const BLANK_MEANS_UNSET: ReadonlySet<string> = new Set([
  "AI_MAX_TOKENS",
  ...RATE_LIMIT_KEYS,
  "REVISION_RETENTION",
  "ZONE_NAME",
]);

const LOWERCASE: ReadonlySet<string> = new Set([
  "ACCESS_TEAM_DOMAIN",
  "BASE_DOMAIN",
  "D1_DATABASE_ID",
  "ZONE_NAME",
]);

export class SetupError extends Data.TaggedError("SetupError")<{
  readonly message: string;
}> {}

const normalize = (
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> =>
  Object.fromEntries(
    KEYS.flatMap((key) => {
      const raw = env[key]?.trim();

      if (raw === undefined || (raw === "" && BLANK_MEANS_UNSET.has(key))) {
        return [];
      }

      return [[key, LOWERCASE.has(key) ? raw.toLowerCase() : raw]];
    })
  );

/** 組み立てに使う設定。 */
export interface SetupSettings {
  readonly env: SetupValues;
  /** ルートを置くゾーン（既定は BASE_DOMAIN）。 */
  readonly zoneName: string;
  /** 動きはするが、確かめてほしいこと。 */
  readonly warnings: readonly string[];
}

const zoneOf = (env: SetupValues): string => env.ZONE_NAME ?? env.BASE_DOMAIN;

/** Access の 2 つが揃っているか（どちらかが空なら閲覧者を同定しない）。 */
const hasAccess = (env: SetupValues): boolean =>
  (env.ACCESS_TEAM_DOMAIN ?? "") !== "" && (env.ACCESS_AUD ?? "") !== "";

/** 設定として成り立たないもの（null なら問題なし）。 */
const problemOf = (env: SetupValues): string | null => {
  const zone = zoneOf(env);

  if (env.BASE_DOMAIN !== zone && !env.BASE_DOMAIN.endsWith(`.${zone}`)) {
    return `BASE_DOMAIN（${env.BASE_DOMAIN}）が ZONE_NAME（${zone}）の中にない`;
  }

  if (
    hasAccess(env) &&
    readAccessConfig(env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD) === null
  ) {
    return `ACCESS_TEAM_DOMAIN（${env.ACCESS_TEAM_DOMAIN ?? ""}）はチームドメイン（例: myteam.cloudflareaccess.com）で書く`;
  }

  if (sharesAudience(env.ADMIN_ACCESS_AUD, env.ACCESS_AUD)) {
    return "ADMIN_ACCESS_AUD が ACCESS_AUD と重なっている（ACCESS_AUD には管理ホストの Access アプリの AUD を入れない。docs/SETUP.md の手順 4・8）";
  }

  return null;
};

/** Ollama Cloud のモデルを設定したか（キーは Secret なので、入れ忘れを知らせる）。 */
const usesOllama = (env: SetupValues): boolean =>
  `${env.OLLAMA_MODEL ?? ""}${env.OLLAMA_MODELS ?? ""}`.trim() !== "";

/** 管理セッションを有効にしたのに admin になる人がいないか。 */
const adminSessionWithoutAdmins = (env: SetupValues): boolean =>
  (env.ADMIN_ACCESS_AUD ?? "") !== "" && (env.ADMIN_EMAILS ?? "") === "";

const warningsOf = (env: SetupValues): readonly string[] => [
  ...(adminSessionWithoutAdmins(env)
    ? [
        "ADMIN_ACCESS_AUD を設定しましたが ADMIN_EMAILS が空です。管理セッション（POST /v1/session）では誰も admin になりません（docs/SETUP.md の手順 8）",
      ]
    : []),
  ...(usesOllama(env)
    ? [
        'OLLAMA_MODEL / OLLAMA_MODELS を設定しました。キーは .env ではなく `npx wrangler secret put OLLAMA_API_KEY --config wrangler.local.jsonc`（workers/api で実行）で入れてください。入れるまで provider: "ollama" は 503 です',
      ]
    : []),
  ...(hasAccess(env)
    ? []
    : [
        "ACCESS_TEAM_DOMAIN / ACCESS_AUD が空です。閲覧者を同定できないので、public のサイトしか見られません（docs/SETUP.md の手順 4）",
      ]),
  ...(env.BASE_DOMAIN === zoneOf(env)
    ? []
    : [
        `BASE_DOMAIN がゾーンの直下ではありません。*.${env.BASE_DOMAIN} の証明書は Universal SSL の対象外なので、Advanced Certificate Manager などで用意してください`,
      ]),
];

const checkSettings = (
  env: SetupValues
): Effect.Effect<SetupSettings, SetupError> => {
  const problem = problemOf(env);

  return problem === null
    ? Effect.succeed({ env, warnings: warningsOf(env), zoneName: zoneOf(env) })
    : Effect.fail(new SetupError({ message: problem }));
};

/** 環境変数を検証して設定にする。 */
export const parseSetupEnv = (
  env: Readonly<Record<string, string | undefined>>
): Effect.Effect<SetupSettings, SetupError> =>
  Schema.decodeUnknownEffect(SetupEnv)(normalize(env)).pipe(
    Effect.mapError((issue) => new SetupError({ message: issue.message })),
    Effect.flatMap(checkSettings)
  );

// --- wrangler の設定を組み立てる ------------------------------------------

/** ここで触るところ以外はそのまま残す（JSON の値として持つ）。 */
const Rest = [Schema.Record(Schema.String, Schema.Json)] as const;

const D1Binding = Schema.StructWithRest(
  Schema.Struct({
    binding: Schema.String,
    database_id: Schema.optionalKey(Schema.String),
  }),
  Rest
);

/** wrangler.jsonc のうち、ここで触るところに型を付けたもの。読んだ値はこれで検証してから渡す。 */
export const WranglerConfigSchema = Schema.StructWithRest(
  Schema.Struct({
    d1_databases: Schema.Array(D1Binding),
    vars: Schema.Record(Schema.String, Schema.String),
  }),
  Rest
);

export type WranglerConfig = typeof WranglerConfigSchema.Type;

type D1BindingValue = typeof D1Binding.Type;

const withDatabase = (
  config: WranglerConfig,
  databaseId: string
): Effect.Effect<readonly D1BindingValue[], SetupError> =>
  config.d1_databases.some((binding) => binding.binding === "DB")
    ? Effect.succeed(
        config.d1_databases.map((binding) =>
          binding.binding === "DB"
            ? { ...binding, database_id: databaseId }
            : binding
        )
      )
    : Effect.fail(
        new SetupError({
          message: "wrangler.jsonc に D1 のバインディング DB がない",
        })
      );

const accessVars = (env: SetupValues) => ({
  ACCESS_AUD: env.ACCESS_AUD ?? "",
  ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN ?? "",
  BASE_DOMAIN: env.BASE_DOMAIN,
});

/** 環境変数で指定されたものだけ上書きする（指定が無ければ wrangler.jsonc の既定値）。 */
const apiVars = (env: SetupValues): Record<string, string> =>
  Object.fromEntries(
    (
      [
        "ADMIN_ACCESS_AUD",
        "ADMIN_EMAILS",
        "AI_GATEWAY_CACHE_TTL",
        "AI_GATEWAY_ID",
        "AI_IMAGE_MODEL",
        "AI_MAX_TOKENS",
        "AI_MODEL",
        "AI_MODELS",
        "OLLAMA_MODEL",
        "OLLAMA_MODELS",
        ...RATE_LIMIT_KEYS,
        "REVISION_RETENTION",
      ] as const
    ).flatMap((key) => {
      const value = env[key];

      return value === undefined ? [] : [[key, value]];
    })
  );

const build = (
  base: WranglerConfig,
  settings: SetupSettings,
  routes: readonly string[],
  vars: Readonly<Record<string, string>>
): Effect.Effect<WranglerConfig, SetupError> =>
  withDatabase(base, settings.env.D1_DATABASE_ID).pipe(
    Effect.map((databases) => ({
      ...base,
      d1_databases: databases,
      routes: routes.map((pattern) => ({
        pattern,
        zone_name: settings.zoneName,
      })),
      vars: { ...base.vars, ...vars },
      // 自分のドメインで配信するので、*.workers.dev の URL は出さない。
      workers_dev: false,
    }))
  );

export interface LocalConfigs {
  readonly api: WranglerConfig;
  readonly delivery: WranglerConfig;
}

/**
 * リポジトリの wrangler.jsonc（ダミー値）に個人値とルートを差し込む。
 * - 配信 Worker: `*.<BASE_DOMAIN>/*`
 * - API Worker: 管理 API の `api.<BASE_DOMAIN>/*` と、サイトと同一オリジンの
 *   プラットフォーム API `*.<BASE_DOMAIN>/_yoyou/api/*`（配信 Worker のルートより具体的なので優先される）
 */
export const buildLocalConfigs = (
  base: LocalConfigs,
  settings: SetupSettings
): Effect.Effect<LocalConfigs, SetupError> => {
  const domain = settings.env.BASE_DOMAIN;

  return Effect.all({
    api: build(
      base.api,
      settings,
      [`api.${domain}/*`, `*.${domain}/_yoyou/api/*`],
      { ...accessVars(settings.env), ...apiVars(settings.env) }
    ),
    delivery: build(
      base.delivery,
      settings,
      [`*.${domain}/*`],
      accessVars(settings.env)
    ),
  });
};

/**
 * 管理 Web UI の Worker（apps/admin/wrangler.jsonc）。D1 も vars も持たないので、ほかの形はそのまま残す。
 * 静的アセット（assets）は必須で、その run_worker_first（パスの配列）だけ型を付けて書き換える。
 */
export const AdminWranglerConfigSchema = Schema.StructWithRest(
  Schema.Struct({
    assets: Schema.StructWithRest(
      Schema.Struct({
        run_worker_first: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
      Rest
    ),
  }),
  Rest
);

export type AdminWranglerConfig = typeof AdminWranglerConfigSchema.Type;

/**
 * 管理 Web UI の Worker で、静的アセットより先に Worker に渡すパス。
 * - `/api/*`: 管理 API の中継
 * - `/auth/*`: サイトのログイン（`/auth/site` が認可コードを発行する。docs/DELIVERY.md の「Access の設定とログイン導線」）
 *
 * どちらが欠けても、そのパスは SPA の index.html（not_found_handling）に落ちて黙って壊れる
 * （`/auth/*` が無いと private / invited のサイトに誰もログインできない）。テンプレート任せにせず、生成時に必ず入れる。
 */
export const ADMIN_WORKER_PATHS: readonly string[] = ["/api/*", "/auth/*"];

/** テンプレートの run_worker_first に、必須のパスを足す（必須のものを先頭に、ほかはテンプレートの順で残す）。 */
const workerFirstPaths = (
  current: readonly string[] | undefined
): readonly string[] => [
  ...ADMIN_WORKER_PATHS,
  ...(current ?? []).filter((path) => !ADMIN_WORKER_PATHS.includes(path)),
];

/**
 * 管理 Web UI の Worker に `admin.<BASE_DOMAIN>/*` のルートを張り、workers.dev を止める。
 * 配信 Worker の `*.<BASE_DOMAIN>/*` より具体的なので、admin. はこちらに来る（配信 Worker も admin を予約名にしている）。
 * `assets.run_worker_first` には {@link ADMIN_WORKER_PATHS} を必ず入れる。
 */
export const buildAdminConfig = (
  base: AdminWranglerConfig,
  settings: SetupSettings
): AdminWranglerConfig => ({
  ...base,
  assets: {
    ...base.assets,
    run_worker_first: workerFirstPaths(base.assets.run_worker_first),
  },
  routes: [
    {
      pattern: `admin.${settings.env.BASE_DOMAIN}/*`,
      zone_name: settings.zoneName,
    },
  ],
  workers_dev: false,
});

/** offset（0 始まり）を「行:桁」（1 始まり）にする。 */
const position = (text: string, offset: number): string => {
  const lines = text.slice(0, offset).split("\n");

  return `${lines.length}:${(lines.at(-1)?.length ?? 0) + 1}`;
};

/**
 * wrangler.jsonc（コメントと末尾のカンマを許す JSON）を読む。
 * 構文の誤りが 1 つでもあれば、最初の誤りの位置を添えて失敗にする（途中まで読めた値は使わない）。
 */
export const parseJsonc = (
  text: string,
  file: string
): Effect.Effect<unknown, SetupError> =>
  Effect.suspend(() => {
    const errors: ParseError[] = [];
    const value: unknown = parse(text, errors, { allowTrailingComma: true });
    const [first] = errors;

    return first === undefined
      ? Effect.succeed(value)
      : Effect.fail(
          new SetupError({
            message: `${file} を JSONC として読めない: ${printParseErrorCode(first.error)}（${position(text, first.offset)}）`,
          })
        );
  });

/** 書き出す内容（先頭に生成物である旨のコメントを付けた JSONC）。 */
export const renderLocalConfig = (
  config: WranglerConfig | AdminWranglerConfig
): string =>
  [
    "// npm run configure が .env から生成したファイル。直接編集せず、.env を直して作り直す。",
    "// 個人値（ドメイン・D1 の ID・Access の値）を含むのでコミットしない（.gitignore 済み）。",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");
