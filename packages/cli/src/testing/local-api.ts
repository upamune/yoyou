import { execFileSync } from "node:child_process";
/**
 * 結合テスト用に、管理 API Worker（workers/api）をローカルで HTTP サーバーとして立ち上げる。
 *
 * `wrangler dev` と同じ仕組み（wrangler の unstable_startWorker、workerd とローカルの D1 / R2）で
 * 動かすので、CLI と MCP サーバーは本番と同じ HTTP・multipart の経路で API を叩く。
 *
 * 1. 一時ディレクトリを永続化先にして `wrangler d1 migrations apply --local` を当てる
 * 2. getPlatformProxy で同じローカル D1 を開き、admin トークンを 1 本入れる（ハッシュだけを保存）
 * 3. それを閉じてから、同じ永続化先で Worker を起動する
 *
 * 平文トークンは戻り値でだけ渡し、ログには出さない。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { getPlatformProxy, unstable_startWorker } from "wrangler";

const API_DIR = path.resolve(import.meta.dirname, "../../../../workers/api");
const CONFIG_PATH = path.join(API_DIR, "wrangler.jsonc");

/** ローカルの API が URL に使うベースドメイン（wrangler.jsonc の vars を上書きする）。 */
export const LOCAL_BASE_DOMAIN = "example.test";

/** 使う分だけの D1 の型（@cloudflare/workers-types を CLI に持ち込まない）。 */
interface D1Statement {
  bind: (...values: unknown[]) => D1Statement;
  run: () => Promise<object>;
}

interface D1Like {
  prepare: (sql: string) => D1Statement;
}

export interface LocalApi {
  /** 例: http://127.0.0.1:54321 */
  readonly url: string;
  /** `*` の名前空間を持つ admin トークン（平文）。 */
  readonly adminToken: string;
  readonly dispose: () => Promise<void>;
}

/**
 * 本番・手元の開発と同じ手順でマイグレーションを当てる（wrangler d1 migrations apply --local）。
 * CI=1 で確認のプロンプトを出さない。テストの準備なので同期で待つ。
 */
const applyMigrations = (persistTo: string): void => {
  const wrangler = path.join(
    path.dirname(
      createRequire(import.meta.url).resolve("wrangler/package.json")
    ),
    "bin",
    "wrangler.js"
  );

  execFileSync(
    process.execPath,
    [
      wrangler,
      "d1",
      "migrations",
      "apply",
      "yoyou",
      "--local",
      "--persist-to",
      persistTo,
    ],
    { cwd: API_DIR, env: { ...process.env, CI: "1" }, stdio: "pipe" }
  );
};

/** workers/api/src/token.ts と同じ形式（yoyou_ + base64url、SHA-256 hex で保存）。 */
const newToken = () => {
  const token = `yoyou_${randomBytes(32).toString("base64url")}`;

  return {
    hash: createHash("sha256").update(token).digest("hex"),
    id: `tok_${randomBytes(8).toString("hex")}`,
    token,
  };
};

/** admin トークンを 1 本入れる（D1 にはハッシュだけを保存する）。 */
const seedAdminToken = async (persistTo: string): Promise<string> => {
  const proxy = await getPlatformProxy<{ DB: D1Like }>({
    configPath: CONFIG_PATH,
    // unstable_startWorker は永続化先の下の v3/ を使うので、そこに揃える。
    persist: { path: path.join(persistTo, "v3") },
    // AI はリモートの Workers AI に繋ぎに行く（ログインが要る）ので、テストでは繋がない。
    remoteBindings: false,
  });

  try {
    const admin = newToken();

    await proxy.env.DB.prepare(
      `INSERT INTO tokens
           (id, name, token_hash, owner_email, namespaces, scopes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        admin.id,
        "local-admin",
        admin.hash,
        "owner@example.test",
        JSON.stringify(["*"]),
        JSON.stringify(["admin"]),
        new Date().toISOString()
      )
      .run();

    return admin.token;
  } finally {
    await proxy.dispose();
  }
};

export const startLocalApi = async (): Promise<LocalApi> => {
  const persistTo = await mkdtemp(path.join(tmpdir(), "yoyou-local-api-"));
  applyMigrations(persistTo);
  const adminToken = await seedAdminToken(persistTo);

  const worker = await unstable_startWorker({
    bindings: {
      BASE_DOMAIN: { type: "plain_text", value: LOCAL_BASE_DOMAIN },
    },
    config: CONFIG_PATH,
    dev: {
      inspector: false,
      logLevel: "none",
      persist: persistTo,
      // AI のリモート接続を張らない（ログイン無しで動かすため）。
      remote: false,
      server: { hostname: "127.0.0.1", port: 0 },
      watch: false,
    },
  });

  await worker.ready;
  const { origin } = await worker.url;

  return {
    adminToken,
    dispose: async () => {
      await worker.dispose();
      await rm(persistTo, { force: true, recursive: true });
    },
    url: origin,
  };
};
