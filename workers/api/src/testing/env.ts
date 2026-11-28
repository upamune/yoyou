import { TEST_AUD, TEST_TEAM_DOMAIN } from "@yoyou/access/testing";
import { Effect } from "effect";
import { getPlatformProxy } from "wrangler";

import type { Scope } from "../domain.ts";
import { insertTokenStatement } from "../repo.ts";
import type { Bindings } from "../sites.ts";
import { generateToken, generateTokenId, hashToken } from "../token.ts";

/** 本番と同じマイグレーション SQL をそのまま流す。 */
const migrations = import.meta.glob<string>("../../migrations/*.sql", {
  eager: true,
  import: "default",
  query: "?raw",
});

const toStatements = (sql: string): string[] =>
  sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

/** 全マイグレーションの文（ファイル名順）。 */
export const migrationStatements = (): string[] =>
  Object.keys(migrations)
    .toSorted()
    .flatMap((path) => toStatements(migrations[path] ?? ""));

/** 外部キーの子から順に消す。 */
const TABLES = [
  "db_documents",
  "db_subscriptions",
  "site_files",
  "site_auth_codes",
  "site_sessions",
  "profiles",
  "audit_log",
  "site_invite_links",
  "site_invitations",
  "site_path_invitations",
  "site_path_rules",
  "revisions",
  "sites",
  "tokens",
];

export interface TestEnv {
  readonly env: Bindings;
  readonly reset: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

const clearBucket = async (bucket: R2Bucket): Promise<void> => {
  const listed = await bucket.list();
  const keys = listed.objects.map((object) => object.key);

  if (keys.length > 0) {
    await bucket.delete(keys);
  }

  if (listed.truncated) {
    await clearBucket(bucket);
  }
};

/** wrangler のローカル D1 / R2（永続化なし）を立ち上げ、マイグレーションを適用する。 */
export const startTestEnv = async (): Promise<TestEnv> => {
  const proxy = await getPlatformProxy<Pick<Bindings, "DB" | "SITES">>({
    configPath: "workers/api/wrangler.jsonc",
    persist: false,
    // AI はリモートの Workers AI に繋ぎに行く（ログインが要る）ので、テストでは繋がない。
    remoteBindings: false,
  });

  const env: Bindings = {
    ACCESS_AUD: TEST_AUD,
    ACCESS_TEAM_DOMAIN: TEST_TEAM_DOMAIN,
    BASE_DOMAIN: "example.test",
    DB: proxy.env.DB,
    SITES: proxy.env.SITES,
  };

  // マイグレーションはファイル名順に、1 つの batch で順番どおり適用する。
  await env.DB.batch(migrationStatements().map((sql) => env.DB.prepare(sql)));

  return {
    dispose: async () => {
      await proxy.dispose();
    },
    env,
    reset: async () => {
      await env.DB.batch(
        TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`))
      );
      await clearBucket(env.SITES);
    },
  };
};

export interface SeedToken {
  readonly name?: string;
  readonly namespaces?: readonly string[];
  readonly scopes?: readonly Scope[];
  readonly ownerEmail?: string | null;
  readonly expiresAt?: string | null;
}

/** テスト用のトークンを D1 に直接入れ、平文と ID を返す。 */
export const seedToken = async (
  env: Bindings,
  seed: SeedToken = {}
): Promise<{ id: string; token: string }> => {
  const token = generateToken();
  const id = generateTokenId();

  await insertTokenStatement(env.DB, {
    createdAt: new Date().toISOString(),
    expiresAt: seed.expiresAt ?? null,
    id,
    name: seed.name ?? "test",
    namespaces: seed.namespaces ?? ["*"],
    ownerEmail:
      seed.ownerEmail === undefined ? "owner@example.test" : seed.ownerEmail,
    scopes: seed.scopes ?? ["deploy"],
    tokenHash: await Effect.runPromise(hashToken(token)),
  }).run();

  return { id, token };
};
