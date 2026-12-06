import { readFile } from "node:fs/promises";

import { Effect, Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  ADMIN_WORKER_PATHS,
  AdminWranglerConfigSchema,
  buildAdminConfig,
  buildLocalConfigs,
  WranglerConfigSchema,
  parseJsonc,
  parseSetupEnv,
  renderLocalConfig,
  SetupError,
} from "./local-config.ts";
import type { LocalConfigs, SetupSettings } from "./local-config.ts";

const DATABASE_ID = "0123abcd-4567-89ef-0123-456789abcdef";

const ENV = {
  ACCESS_AUD: "aud-tag",
  ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
  BASE_DOMAIN: "example.test",
  D1_DATABASE_ID: DATABASE_ID,
};

/** リポジトリの wrangler.jsonc と同じ形（関係するところだけ）。 */
const BASE: LocalConfigs = {
  api: {
    ai: { binding: "AI" },
    d1_databases: [
      {
        binding: "DB",
        database_id: "00000000-0000-0000-0000-000000000000",
        database_name: "yoyou",
      },
    ],
    name: "yoyou-api",
    vars: {
      ACCESS_AUD: "",
      ACCESS_TEAM_DOMAIN: "",
      AI_GATEWAY_ID: "",
      AI_MAX_TOKENS: "1024",
      AI_MODEL: "@cf/default-model",
      BASE_DOMAIN: "example.com",
    },
    workers_dev: true,
  },
  delivery: {
    d1_databases: [
      {
        binding: "DB",
        database_id: "00000000-0000-0000-0000-000000000000",
        database_name: "yoyou",
      },
    ],
    name: "yoyou-delivery",
    vars: {
      ACCESS_AUD: "",
      ACCESS_TEAM_DOMAIN: "",
      BASE_DOMAIN: "example.com",
    },
    workers_dev: true,
  },
};

const parse = async (env: Record<string, string | undefined>) =>
  await Effect.runPromiseExit(parseSetupEnv(env));

const settingsOf = async (
  env: Record<string, string | undefined>
): Promise<SetupSettings> => await Effect.runPromise(parseSetupEnv(env));

describe(parseSetupEnv, () => {
  it("前後の空白を落とし、ホスト名と ID は小文字にする", async () => {
    const settings = await settingsOf({
      ...ENV,
      BASE_DOMAIN: " Example.TEST ",
      D1_DATABASE_ID: DATABASE_ID.toUpperCase(),
    });

    expect(settings.env.BASE_DOMAIN).toBe("example.test");
    expect(settings.env.D1_DATABASE_ID).toBe(DATABASE_ID);
    expect(settings.zoneName).toBe("example.test");
    expect(settings.warnings).toStrictEqual([]);
  });

  it.each([
    ["BASE_DOMAIN が無い", { BASE_DOMAIN: undefined }],
    [
      "BASE_DOMAIN がドメイン名でない",
      { BASE_DOMAIN: "https://example.test/" },
    ],
    ["D1_DATABASE_ID が無い", { D1_DATABASE_ID: undefined }],
    [
      "D1_DATABASE_ID がダミーのまま",
      { D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000" },
    ],
    ["ZONE_NAME の外の BASE_DOMAIN", { ZONE_NAME: "other.test" }],
    [
      "チームドメインでない ACCESS_TEAM_DOMAIN",
      { ACCESS_TEAM_DOMAIN: "not a host" },
    ],
    ["AI_MAX_TOKENS が数でない", { AI_MAX_TOKENS: "many" }],
    ["RATE_LIMIT_DB_SITE が負", { RATE_LIMIT_DB_SITE: "-1" }],
    ["RATE_LIMIT_FILES_VIEWER が数でない", { RATE_LIMIT_FILES_VIEWER: "10/m" }],
    ["REVISION_RETENTION が負", { REVISION_RETENTION: "-1" }],
  ])("%s なら失敗する", async (_label, override) => {
    const exit = await parse({ ...ENV, ...override });

    expect(Exit.isFailure(exit)).toBeTruthy();
  });

  it("Access が空なら通すが、public しか見られない旨を警告する", async () => {
    const settings = await settingsOf({
      ...ENV,
      ACCESS_AUD: "",
      ACCESS_TEAM_DOMAIN: undefined,
    });

    expect(settings.warnings).toHaveLength(1);
    expect(settings.warnings[0]).toContain("public");
  });

  it("ゾーンの直下でない BASE_DOMAIN は証明書の注意を出す", async () => {
    const settings = await settingsOf({
      ...ENV,
      BASE_DOMAIN: "sites.example.test",
      ZONE_NAME: "example.test",
    });

    expect(settings.zoneName).toBe("example.test");
    expect(settings.warnings.join("\n")).toContain("Universal SSL");
  });

  it("ADMIN_ACCESS_AUD が ACCESS_AUD と重なっていたら設定エラー", async () => {
    const exit = await parse({
      ...ENV,
      ADMIN_ACCESS_AUD: "other, aud-tag",
      ADMIN_EMAILS: "a@example.test",
    });

    expect(exit).toStrictEqual(
      Exit.fail(
        new SetupError({
          message:
            "ADMIN_ACCESS_AUD が ACCESS_AUD と重なっている（ACCESS_AUD には管理ホストの Access アプリの AUD を入れない。docs/SETUP.md の手順 4・8）",
        })
      )
    );
  });

  it("管理セッションを有効にして ADMIN_EMAILS が空なら、admin がいない旨を警告する", async () => {
    const withoutAdmins = await settingsOf({
      ...ENV,
      ADMIN_ACCESS_AUD: "admin-aud",
    });

    const withAdmins = await settingsOf({
      ...ENV,
      ADMIN_ACCESS_AUD: "admin-aud",
      ADMIN_EMAILS: "a@example.test",
    });

    expect(withoutAdmins.warnings.join("\n")).toContain("ADMIN_EMAILS が空");
    expect(withAdmins.warnings).toStrictEqual([]);
  });

  it("Ollama のモデルを設定したら、キーを Secret で入れる旨を警告する（キーは読まない）", async () => {
    const withOllama = await settingsOf({
      ...ENV,
      OLLAMA_API_KEY: "should-not-be-read",
      OLLAMA_MODEL: "gpt-oss:120b",
    });

    const without = await settingsOf({ ...ENV, OLLAMA_MODELS: " " });

    expect(withOllama.warnings).toHaveLength(1);
    expect(withOllama.warnings[0]).toContain(
      "wrangler secret put OLLAMA_API_KEY"
    );
    expect(JSON.stringify(withOllama.env)).not.toContain("should-not-be-read");
    expect(without.warnings).toStrictEqual([]);
  });

  it("空の ZONE_NAME は未指定と同じ", async () => {
    await expect(settingsOf({ ...ENV, ZONE_NAME: " " })).resolves.toMatchObject(
      {
        zoneName: "example.test",
      }
    );
  });
});

const build = async (
  base: LocalConfigs,
  env: Record<string, string | undefined>
): Promise<LocalConfigs> =>
  await Effect.runPromise(
    Effect.flatMap(parseSetupEnv(env), (settings) =>
      buildLocalConfigs(base, settings)
    )
  );

describe(buildLocalConfigs, () => {
  it("両 Worker に D1 の ID・ドメイン・Access の値を差し込み、workers.dev を止める", async () => {
    const { api, delivery } = await build(BASE, ENV);

    for (const config of [api, delivery]) {
      expect(config.d1_databases).toStrictEqual([
        { binding: "DB", database_id: DATABASE_ID, database_name: "yoyou" },
      ]);
      expect(config.vars).toMatchObject({
        ACCESS_AUD: "aud-tag",
        ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
        BASE_DOMAIN: "example.test",
      });
      expect(config.workers_dev).toBeFalsy();
    }
  });

  it("配信はワイルドカード、API は api. とサイト配下の /_yoyou/api/ にルートを張る", async () => {
    const { api, delivery } = await build(BASE, ENV);

    expect(delivery.routes).toStrictEqual([
      { pattern: "*.example.test/*", zone_name: "example.test" },
    ]);
    expect(api.routes).toStrictEqual([
      { pattern: "api.example.test/*", zone_name: "example.test" },
      { pattern: "*.example.test/_yoyou/api/*", zone_name: "example.test" },
    ]);
  });

  it("管理 Web UI の Worker は admin. にルートを張り、ほかの設定（アセット・サービスバインディング）は残す", async () => {
    const settings = await Effect.runPromise(
      parseSetupEnv({ ...ENV, ZONE_NAME: "example.test" })
    );

    const admin = buildAdminConfig(
      {
        assets: {
          directory: "./dist",
          run_worker_first: ["/api/*", "/auth/*"],
        },
        name: "yoyou-admin",
        services: [{ binding: "API", service: "yoyou-api" }],
        workers_dev: true,
      },
      settings
    );

    expect(admin).toStrictEqual({
      assets: {
        directory: "./dist",
        run_worker_first: ["/api/*", "/auth/*"],
      },
      name: "yoyou-admin",
      routes: [{ pattern: "admin.example.test/*", zone_name: "example.test" }],
      services: [{ binding: "API", service: "yoyou-api" }],
      workers_dev: false,
    });
  });

  it("管理 Web UI の Worker は、/auth/* が欠けた古いテンプレートからでも /api/* と /auth/* を Worker に先に渡す", async () => {
    const settings = await Effect.runPromise(parseSetupEnv(ENV));

    const admin = buildAdminConfig(
      { assets: { directory: "./dist", run_worker_first: ["/api/*"] } },
      settings
    );

    expect(admin.assets).toStrictEqual({
      directory: "./dist",
      run_worker_first: ["/api/*", "/auth/*"],
    });
  });

  it("管理 Web UI の Worker は、run_worker_first の無いテンプレートにも必須のパスを入れ、ほかのパスは残す", async () => {
    const settings = await Effect.runPromise(parseSetupEnv(ENV));

    const withoutPaths = buildAdminConfig(
      { assets: { directory: "./dist" } },
      settings
    );

    const withExtra = buildAdminConfig(
      {
        assets: {
          directory: "./dist",
          run_worker_first: ["/auth/*", "/health"],
        },
      },
      settings
    );

    expect(withoutPaths.assets.run_worker_first).toStrictEqual(
      ADMIN_WORKER_PATHS
    );
    expect(withExtra.assets.run_worker_first).toStrictEqual([
      "/api/*",
      "/auth/*",
      "/health",
    ]);
  });

  it("管理 Web UI の wrangler.jsonc に assets が無ければ、形が違うとして読まない", () => {
    const exit = Schema.decodeUnknownExit(AdminWranglerConfigSchema)({
      name: "yoyou-admin",
    });

    expect(Exit.isFailure(exit)).toBeTruthy();
  });

  it("AI の変数は指定したものだけ上書きし、空の AI_MODEL は AI を止める", async () => {
    const { api } = await build(BASE, { ...ENV, AI_MODEL: "" });

    expect(api.vars).toMatchObject({
      AI_GATEWAY_ID: "",
      AI_MAX_TOKENS: "1024",
      AI_MODEL: "",
    });
  });

  it("モデルの許可リストと Ollama のモデルは API Worker にだけ渡す", async () => {
    const { api, delivery } = await build(BASE, {
      ...ENV,
      AI_MODELS: "@cf/a,@cf/b",
      OLLAMA_MODEL: "gpt-oss:120b",
      OLLAMA_MODELS: "gpt-oss:20b",
    });

    expect(api.vars).toMatchObject({
      AI_MODELS: "@cf/a,@cf/b",
      OLLAMA_MODEL: "gpt-oss:120b",
      OLLAMA_MODELS: "gpt-oss:20b",
    });
    expect(delivery.vars).not.toHaveProperty("OLLAMA_MODEL");
  });

  it("管理セッションの設定（ADMIN_ACCESS_AUD / ADMIN_EMAILS）は API Worker にだけ渡す", async () => {
    const { api, delivery } = await build(BASE, {
      ...ENV,
      ADMIN_ACCESS_AUD: "admin-aud",
      ADMIN_EMAILS: "a@example.test,b@example.test",
    });

    expect(api.vars).toMatchObject({
      ADMIN_ACCESS_AUD: "admin-aud",
      ADMIN_EMAILS: "a@example.test,b@example.test",
    });
    expect(delivery.vars).not.toHaveProperty("ADMIN_ACCESS_AUD");
    expect(delivery.vars).not.toHaveProperty("ADMIN_EMAILS");
  });

  it("回数の上限は指定したものだけ API Worker に上書きし、空は既定値のまま、0 は数えない", async () => {
    const { api, delivery } = await build(BASE, {
      ...ENV,
      RATE_LIMIT_DB_SITE: "0",
      RATE_LIMIT_DB_VIEWER: " ",
      RATE_LIMIT_WAREHOUSE_VIEWER: "50",
    });

    expect(api.vars).toMatchObject({
      RATE_LIMIT_DB_SITE: "0",
      RATE_LIMIT_WAREHOUSE_VIEWER: "50",
    });
    expect(api.vars).not.toHaveProperty("RATE_LIMIT_DB_VIEWER");
    expect(delivery.vars).not.toHaveProperty("RATE_LIMIT_DB_SITE");
  });

  it("リビジョンの保持数と AI Gateway のキャッシュ TTL は API Worker にだけ渡す", async () => {
    const { api, delivery } = await build(BASE, {
      ...ENV,
      AI_GATEWAY_CACHE_TTL: "300",
      REVISION_RETENTION: "20",
    });

    expect(api.vars).toMatchObject({
      AI_GATEWAY_CACHE_TTL: "300",
      REVISION_RETENTION: "20",
    });
    expect(delivery.vars).not.toHaveProperty("REVISION_RETENTION");
  });

  it("元の設定（ダミー値）は書き換えない", async () => {
    await build(BASE, ENV);

    expect(BASE.api.vars.BASE_DOMAIN).toBe("example.com");
    expect(BASE.delivery.d1_databases[0]?.database_id).toBe(
      "00000000-0000-0000-0000-000000000000"
    );
  });

  it("DB のバインディングが無い設定は SetupError で失敗する", async () => {
    const settings = await settingsOf(ENV);

    const exit = await Effect.runPromiseExit(
      buildLocalConfigs(
        { ...BASE, delivery: { d1_databases: [], name: "x", vars: {} } },
        settings
      )
    );

    expect(exit).toStrictEqual(
      Exit.fail(
        new SetupError({
          message: "wrangler.jsonc に D1 のバインディング DB がない",
        })
      )
    );
  });
});

describe("wrangler.jsonc のスキーマ", () => {
  const decode = Schema.decodeUnknownEffect(WranglerConfigSchema);

  it("触らないキーはそのまま残す", async () => {
    const value = {
      ...BASE.api,
      durable_objects: { bindings: [{ name: "ROOMS" }] },
    };

    await expect(Effect.runPromise(decode(value))).resolves.toStrictEqual(
      value
    );
  });

  it("d1_databases や vars が無い・形が違う設定は受け付けない", async () => {
    const exit = await Effect.runPromiseExit(
      decode({ name: "x", vars: { A: 1 } })
    );

    expect(Exit.isFailure(exit)).toBeTruthy();
  });
});

describe(renderLocalConfig, () => {
  it("生成物でありコミットしない旨のコメントを付けた JSONC", () => {
    const text = renderLocalConfig({ d1_databases: [], name: "x", vars: {} });

    expect(text.startsWith("// npm run configure")).toBeTruthy();
    expect(text).toContain("コミットしない");
    expect(text.trimEnd().endsWith("}")).toBeTruthy();
  });
});

describe(parseJsonc, () => {
  it("コメントと末尾のカンマを許す", async () => {
    const text = [
      "// 先頭のコメント",
      "{",
      '  "name": "x", /* 途中のコメント */',
      '  "vars": { "A": "1", },',
      "}",
    ].join("\n");

    await expect(
      Effect.runPromise(parseJsonc(text, "x.jsonc"))
    ).resolves.toStrictEqual({
      name: "x",
      vars: { A: "1" },
    });
  });

  it("構文の誤りはファイル名と位置を添えて失敗にする", async () => {
    const exit = await Effect.runPromiseExit(
      parseJsonc('{\n  "name": \n}', "workers/api/wrangler.jsonc")
    );

    expect(exit).toStrictEqual(
      Exit.fail(
        new SetupError({
          message:
            "workers/api/wrangler.jsonc を JSONC として読めない: ValueExpected（3:1）",
        })
      )
    );
  });

  it.each(["api", "delivery"])(
    "リポジトリの workers/%s/wrangler.jsonc を読んで検証できる（configure と同じ手順）",
    async (worker) => {
      const text = await readFile(
        new URL(`../../${worker}/wrangler.jsonc`, import.meta.url),
        "utf-8"
      );

      const config = await Effect.runPromise(
        parseJsonc(text, `workers/${worker}/wrangler.jsonc`).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(WranglerConfigSchema))
        )
      );

      expect(config.name).toBe(`yoyou-${worker}`);
    }
  );

  it("リポジトリの apps/admin/wrangler.jsonc から作った設定は、サイトのログイン（/auth/*）を Worker に渡す", async () => {
    const text = await readFile(
      new URL("../../../apps/admin/wrangler.jsonc", import.meta.url),
      "utf-8"
    );

    const base = await Effect.runPromise(
      parseJsonc(text, "apps/admin/wrangler.jsonc").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(AdminWranglerConfigSchema))
      )
    );

    const admin = buildAdminConfig(
      base,
      await Effect.runPromise(parseSetupEnv(ENV))
    );

    expect(admin.assets.run_worker_first).toStrictEqual(ADMIN_WORKER_PATHS);
    expect(admin.assets).toMatchObject({
      not_found_handling: "single-page-application",
    });
  });
});
