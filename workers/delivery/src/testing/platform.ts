import { getPlatformProxy } from "wrangler";

import type { Env } from "../handler.ts";

/** 管理 API と同じマイグレーション SQL を流して、本番と同じスキーマにする。 */
const migrations = import.meta.glob<string>("../../../api/migrations/*.sql", {
  eager: true,
  import: "default",
  query: "?raw",
});

/** SQL ファイルを文ごとに分ける（行コメントを落として ; で区切る）。 */
const splitStatements = (sql: string): string[] =>
  sql
    .replaceAll(/^\s*--.*$/gmu, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);

export interface LocalPlatform {
  readonly env: Env;
  readonly wipe: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

const wipeBucket = async (bucket: R2Bucket): Promise<void> => {
  const { objects, truncated } = await bucket.list();

  if (objects.length > 0) {
    await bucket.delete(objects.map(({ key }) => key));
  }

  if (truncated) {
    await wipeBucket(bucket);
  }
};

/** miniflare のローカル D1 / R2（永続化なし）を立ち上げる。 */
export const startLocalPlatform = async (
  vars: Pick<Env, "ACCESS_AUD" | "ACCESS_TEAM_DOMAIN" | "BASE_DOMAIN">
): Promise<LocalPlatform> => {
  const proxy = await getPlatformProxy<Pick<Env, "DB" | "SITES">>({
    configPath: "workers/delivery/wrangler.jsonc",
    persist: false,
  });

  const { DB, SITES } = proxy.env;

  const ordered = Object.entries(migrations).toSorted(([a], [b]) =>
    a.localeCompare(b)
  );

  await DB.batch(
    ordered
      .flatMap(([, sql]) => splitStatements(sql))
      .map((statement) => DB.prepare(statement))
  );

  const tables = await DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
  ).all<{ name: string }>();

  return {
    dispose: async () => {
      await proxy.dispose();
    },
    env: { ...vars, DB, SITES },
    wipe: async () => {
      await DB.batch(
        tables.results.map(({ name }) => DB.prepare(`DELETE FROM "${name}"`))
      );
      await wipeBucket(SITES);
    },
  };
};
