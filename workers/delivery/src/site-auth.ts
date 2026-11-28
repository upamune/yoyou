/**
 * サイトログインの単回使用認可コード消費と、ホスト限定不透明セッション（ys_…）の照会・失効。
 *
 * 管理ホスト（yoyou-api の POST /v1/auth/codes）が D1 の site_auth_codes に書いたコードを、
 * 配信 Worker の /_yoyou/auth が 1 つの batch（トランザクション）で原子的に消費して
 * site_sessions へホスト限定セッションを作成する。
 */
import {
  hashTokenHex,
  isSiteSessionToken,
  newSiteSessionToken,
} from "@yoyou/access";
import { Effect, Schema } from "effect";

import { decodeRows, storage } from "./repo.ts";

const ConsumedCodeRows = Schema.Array(
  Schema.Struct({
    email: Schema.String,
    sessionExpiresAt: Schema.String,
  })
);

const SessionRows = Schema.Array(Schema.Struct({ email: Schema.String }));

export interface ConsumeSiteAuthCodeInput {
  readonly db: D1Database;
  readonly code: string;
  readonly host: string;
  readonly state: string;
  /** ISO 8601。 */
  readonly now: string;
}

/**
 * 認可コードを原子的に検証・消費し、同じトランザクションで対象ホスト限定のセッションを作成する。
 * 対象ホスト不一致・state 不一致・使用済み・期限切れなら消費せず null を返す。
 */
export const consumeSiteAuthCode = (input: ConsumeSiteAuthCodeInput) =>
  Effect.gen(function* consume() {
    const sessionToken = newSiteSessionToken();

    const [codeHash, stateHash, sessionTokenHash] = yield* Effect.all([
      hashTokenHex(input.code),
      hashTokenHex(input.state),
      hashTokenHex(sessionToken),
    ]);

    const { db, host, now } = input;

    const [consumed] = yield* storage(
      "siteAuthCode.consume",
      async () =>
        await db.batch([
          db
            .prepare(
              `UPDATE site_auth_codes
                  SET consumed_at = ?4, session_token_hash = ?5
                WHERE code_hash = ?1
                  AND host = ?2
                  AND state_hash = ?3
                  AND consumed_at IS NULL
                  AND expires_at > ?4
                  AND session_expires_at > ?4
                RETURNING email, session_expires_at AS sessionExpiresAt`
            )
            .bind(codeHash, host, stateHash, now, sessionTokenHash),
          db
            .prepare(
              `INSERT INTO site_sessions (token_hash, host, email, expires_at, created_at)
               SELECT ?5, host, email, session_expires_at, ?4
                 FROM site_auth_codes
                WHERE code_hash = ?1
                  AND host = ?2
                  AND state_hash = ?3
                  AND session_token_hash = ?5`
            )
            .bind(codeHash, host, stateHash, now, sessionTokenHash),
          db
            .prepare("DELETE FROM site_sessions WHERE expires_at <= ?1")
            .bind(now),
        ])
    );

    const rows = yield* decodeRows(
      ConsumedCodeRows,
      "siteAuthCode.consume"
    )(consumed?.results ?? []);

    const [row] = rows;

    return row === undefined ? null : { ...row, sessionToken };
  });

/** ホスト限定の不透明セッショントークン（ys_…）から有効なメールアドレスを引く。 */
export const findSiteSession = (
  db: D1Database,
  host: string,
  now: string,
  token: string
) =>
  hashTokenHex(token).pipe(
    Effect.flatMap((tokenHash) =>
      storage(
        "siteSessions.find",
        async () =>
          await db
            .prepare(
              `SELECT email FROM site_sessions
                WHERE token_hash = ?1 AND host = ?2 AND expires_at > ?3`
            )
            .bind(tokenHash, host, now)
            .all()
      )
    ),
    Effect.flatMap((result) =>
      decodeRows(SessionRows, "siteSessions.find")(result.results)
    ),
    Effect.map((rows) => rows[0]?.email ?? null)
  );

/** ログアウト時、リクエストに載っていたホスト限定の不透明セッションを D1 から失効させる。 */
export const revokeSiteSessions = (
  db: D1Database,
  host: string,
  tokens: readonly string[]
) => {
  const siteTokens = tokens.filter(isSiteSessionToken);

  if (siteTokens.length === 0) {
    return Effect.void;
  }

  return Effect.forEach(siteTokens, hashTokenHex).pipe(
    Effect.flatMap((hashes) =>
      storage(
        "siteSessions.revoke",
        async () =>
          await db.batch(
            hashes.map((tokenHash) =>
              db
                .prepare(
                  "DELETE FROM site_sessions WHERE host = ?1 AND token_hash = ?2"
                )
                .bind(host, tokenHash)
            )
          )
      )
    ),
    Effect.asVoid
  );
};
