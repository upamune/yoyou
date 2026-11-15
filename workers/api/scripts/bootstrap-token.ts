/**
 * 最初の管理トークンを作る。
 *
 * 平文トークンは手元で生成して標準出力に一度だけ表示し、D1 にはハッシュだけを入れる。
 * 出力された wrangler コマンドをそのまま実行すれば登録できる（平文は SQL に含まれない）。
 *
 *   bun run --filter @yoyou/api-worker token:bootstrap -- --email you@example.com
 *
 * 出力する wrangler コマンドは --config の設定ファイル（既定は bun run configure が作る
 * wrangler.local.jsonc）で D1 を探す。workers/api で実行する。
 *
 * 2 本目以降のトークンは、このトークンで POST /v1/tokens から発行する。
 */
import { parseArgs } from "node:util";

import { Effect, Schema } from "effect";

import { CreateTokenBody } from "../src/domain";
import { generateToken, generateTokenId, hashToken } from "../src/token";

const { values } = parseArgs({
  options: {
    config: { default: "wrangler.local.jsonc", type: "string" },
    database: { default: "yoyou", type: "string" },
    email: { type: "string" },
    name: { default: "owner", type: "string" },
    namespaces: { default: "*", type: "string" },
    scopes: { default: "admin", type: "string" },
  },
});

const list = (raw: string): string[] =>
  raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

/** SQL の文字列リテラル（単引用符をエスケープ）。 */
const literal = (value: string | null): string =>
  value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;

// API の POST /v1/tokens と同じ規則で検証する（不正なら例外で終了）。
const raw = {
  name: values.name,
  namespaces: list(values.namespaces),
  scopes: list(values.scopes),
};

const input = Schema.decodeUnknownSync(CreateTokenBody)(
  values.email === undefined ? raw : { ...raw, ownerEmail: values.email }
);

const token = generateToken();
const id = generateTokenId();
const tokenHash = await Effect.runPromise(hashToken(token));
const ownerEmail = input.ownerEmail?.toLowerCase() ?? null;

const sql = [
  "INSERT INTO tokens (id, name, token_hash, owner_email, namespaces, scopes, created_at) VALUES (",
  [
    literal(id),
    literal(input.name),
    literal(tokenHash),
    literal(ownerEmail),
    literal(JSON.stringify(input.namespaces)),
    literal(JSON.stringify(input.scopes ?? ["admin"])),
    literal(new Date().toISOString()),
  ].join(", "),
  ");",
].join("");

/** POSIX シェルの単引用符で囲む（$() やバッククォートを展開させない）。 */
const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", String.raw`'\''`)}'`;

const command = `bunx wrangler d1 execute ${shellQuote(values.database)} --remote --config ${shellQuote(values.config)} --command ${shellQuote(sql)}`;

process.stdout.write(
  [
    "Token（この場でしか表示しません。パスワードマネージャ等に保存してください）:",
    `  ${token}`,
    "",
    "D1 への登録（ハッシュのみを書き込みます。ローカルなら --remote を --local に）:",
    `  ${command}`,
    "",
  ].join("\n")
);

if (ownerEmail === null) {
  process.stderr.write(
    "注意: --email を省略しました。private サイトの所有者が空になるため、指定を推奨します。\n"
  );
}
