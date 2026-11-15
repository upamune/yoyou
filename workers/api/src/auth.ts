import { Effect, Schema } from "effect";

import { NamespaceList, ScopeList } from "./domain.ts";
import type { CreateTokenBody, TokenKind } from "./domain.ts";
import {
  BadRequest,
  Forbidden,
  NotFound,
  StorageError,
  Unauthorized,
} from "./errors.ts";
import {
  auditStatement,
  batch,
  findTokenByHash,
  findTokenById,
  insertTokenStatement,
  listTokens,
  revokeTokenStatement,
  touchToken,
} from "./repo.ts";
import type { TokenRow } from "./repo.ts";
import {
  generateToken,
  generateTokenId,
  hashToken,
  hasScope,
  parseBearer,
} from "./token.ts";
import type { Principal } from "./token.ts";

const decodeNamespaces = Schema.decodeUnknownEffect(NamespaceList);
const decodeScopes = Schema.decodeUnknownEffect(ScopeList);

/** 最終利用時刻を書き直す間隔。これより新しければ D1 への書き込みを省く。 */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;

/** 最終利用時刻を更新すべきか（未記録・不正な値・間隔を過ぎた場合）。 */
export const shouldTouchToken = (
  lastUsedAt: string | null,
  now: string
): boolean => {
  if (lastUsedAt === null) {
    return true;
  }

  const elapsed = Date.parse(now) - Date.parse(lastUsedAt);

  return Number.isNaN(elapsed) || elapsed >= TOKEN_TOUCH_INTERVAL_MS;
};

const invalidToken = () => new Unauthorized({ message: "invalid token" });

const isExpired = (row: TokenRow, now: string): boolean =>
  row.expiresAt !== null && row.expiresAt <= now;

/** D1 に JSON で入っている namespaces / scopes を検証して取り出す。 */
const decodeGrants = (row: TokenRow) =>
  Effect.all({
    namespaces: decodeNamespaces(row.namespaces),
    scopes: decodeScopes(row.scopes),
  });

const toPrincipal = (row: TokenRow) =>
  decodeGrants(row).pipe(
    Effect.map(({ namespaces, scopes }): Principal => ({
      kind: row.kind,
      name: row.name,
      namespaces,
      ownerEmail: row.ownerEmail,
      scopes,
      tokenId: row.id,
    })),
    // 壊れた行は「無効なトークン」として扱い、詳細は漏らさない。
    Effect.mapError(invalidToken)
  );

/**
 * Authorization ヘッダの Bearer トークンを D1 のトークン表と照合する。
 * 失効・期限切れ・未登録はすべて 401。
 */
export const authenticate = (
  db: D1Database,
  authorization: string | undefined,
  now: string
) =>
  Effect.gen(function* auth() {
    const token = parseBearer(authorization);

    if (token === null) {
      return yield* new Unauthorized({ message: "missing bearer token" });
    }

    const row = yield* findTokenByHash(db, yield* hashToken(token));

    if (row === null || row.revokedAt !== null || isExpired(row, now)) {
      return yield* invalidToken();
    }

    const principal = yield* toPrincipal(row);

    // 最終利用時刻は参考情報なので、失敗しても認証は通す。書き込みは間隔を空けて D1 の負荷を抑える。
    if (shouldTouchToken(row.lastUsedAt, now)) {
      yield* touchToken(db, row.id, now).pipe(Effect.ignore);
    }

    return principal;
  });

export const requireScope = (
  principal: Principal,
  scope: Principal["scopes"][number]
) =>
  hasScope(principal, scope)
    ? Effect.void
    : Effect.fail(
        new Forbidden({ message: `この操作には ${scope} スコープが必要です` })
      );

/** API で返すトークン情報（ハッシュは返さない）。 */
const toTokenView = (row: TokenRow) =>
  decodeGrants(row).pipe(
    Effect.map(({ namespaces, scopes }) => ({
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      id: row.id,
      kind: row.kind,
      lastUsedAt: row.lastUsedAt,
      name: row.name,
      namespaces,
      ownerEmail: row.ownerEmail,
      revokedAt: row.revokedAt,
      scopes,
    })),
    // 一覧を見る admin にとって壊れた行はデータの不整合（500）であり、認証失敗ではない。
    Effect.mapError(
      (cause) => new StorageError({ cause, operation: "tokens.decode" })
    )
  );

const parseExpiresAt = (value: string | undefined, now: string) => {
  if (value === undefined) {
    return Effect.succeed(null);
  }

  const time = Date.parse(value);

  if (Number.isNaN(time) || new Date(time).toISOString() <= now) {
    return Effect.fail(
      new BadRequest({ message: "expiresAt は未来の ISO 8601 日時で指定" })
    );
  }

  return Effect.succeed(new Date(time).toISOString());
};

/** トークンを発行する（admin のみ）。平文はこのレスポンスでしか返さない。 */
export const issueToken = (
  db: D1Database,
  actor: Principal,
  body: typeof CreateTokenBody.Type,
  now: string
) =>
  Effect.gen(function* issue() {
    yield* requireScope(actor, "admin");

    const expiresAt = yield* parseExpiresAt(body.expiresAt, now);
    const token = generateToken();
    const id = generateTokenId();
    const scopes = [...new Set(body.scopes ?? ["deploy"])];
    const namespaces = [...new Set(body.namespaces)];
    const ownerEmail = body.ownerEmail?.toLowerCase() ?? null;

    yield* batch(db, "tokens.issue", [
      insertTokenStatement(db, {
        createdAt: now,
        expiresAt,
        id,
        name: body.name,
        namespaces,
        ownerEmail,
        scopes,
        tokenHash: yield* hashToken(token),
      }),
      auditStatement(db, {
        action: "token.issue",
        actorEmail: actor.ownerEmail,
        at: now,
        detail: { id, name: body.name, namespaces, ownerEmail, scopes },
        site: null,
        tokenId: actor.tokenId,
      }),
    ]);

    return {
      expiresAt,
      id,
      name: body.name,
      namespaces,
      ownerEmail,
      scopes,
      token,
    };
  });

/** トークンの一覧（admin）。既定は API トークン、kind: "session" で管理セッション。 */
export const listTokenViews = (
  db: D1Database,
  actor: Principal,
  kind: TokenKind = "api"
) =>
  Effect.gen(function* list() {
    yield* requireScope(actor, "admin");
    const rows = yield* listTokens(db, kind);

    return yield* Effect.forEach(rows, toTokenView);
  });

export const revokeToken = (
  db: D1Database,
  actor: Principal,
  id: string,
  now: string
) =>
  Effect.gen(function* revoke() {
    yield* requireScope(actor, "admin");

    yield* findTokenById(db, id).pipe(
      Effect.filterOrFail(
        (row) => row !== null,
        () => new NotFound({ message: `token ${id} not found` })
      )
    );

    yield* batch(db, "tokens.revoke", [
      revokeTokenStatement(db, id, now),
      auditStatement(db, {
        action: "token.revoke",
        actorEmail: actor.ownerEmail,
        at: now,
        detail: { id },
        site: null,
        tokenId: actor.tokenId,
      }),
    ]);
  });
