/**
 * 管理セッションの交換（docs/API.md の「管理セッション」）。
 *
 * 管理 Web UI のように Bearer トークンを持たないブラウザから管理 API を使うための入口。
 * 管理用の Access アプリ（AUD は ADMIN_ACCESS_AUD）を通ったリクエストに Access が付ける
 * Cf-Access-Jwt-Assertion ヘッダの JWT を検証し、そのメールアドレスに紐づく 15 分の
 * Bearer トークン（id は ses_…）を返す。以後は既存の /v1/* に Authorization: Bearer で使う。
 *
 * - yoyou の Cookie は見ない（別サイトから押し込める Cookie を直接は信じない）。ただしヘッダは Access が自分の
 *   CF_Authorization Cookie から作るので、押し込みの影響は Access 次第で残る（docs/API.md の「管理セッション」）
 * - 権限: ADMIN_EMAILS のメールアドレスなら admin（名前空間 "*"）、それ以外は deploy ＋ "@invited"
 *   （editor として招待されたサイトだけを扱える。招待した友人に渡す API トークンと同じ）
 * - トークンは tokens 表に kind = 'session' で置く（認証・失効・最終利用時刻は API トークンと同じ仕組み）。
 *   交換（session.issue）と失効（session.revoke）を監査ログに残し、セッションでの変更は
 *   監査ログの token_id が ses_… になる
 */
import { identifyLogin, readAccessConfig, sharesAudience } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect } from "effect";

import {
  BadRequest,
  Forbidden,
  NotConfigured,
  TooManyRequests,
  Unauthorized,
} from "./errors.ts";
import { consume, prune } from "./platform/rate-limit.ts";
import type {
  RateCounter,
  RateDecision,
  RateRule,
} from "./platform/rate-limit.ts";
import {
  auditStatement,
  batch,
  deleteStaleSessionsStatement,
  evictExcessActiveSessionsStatement,
  insertSessionIfUnderLimitStatement,
  pruneExcessInactiveSessionsStatement,
  pruneSessionAuditStatement,
  revokeTokenStatement,
} from "./repo.ts";
import type { Bindings } from "./sites.ts";
import {
  generatePublicId,
  generateToken,
  hashToken,
  INVITED_NAMESPACE,
} from "./token.ts";
import type { Principal } from "./token.ts";

/** 管理セッションの寿命。 */
const SESSION_TTL_SECONDS = 15 * 60;

/** 期限を過ぎてからこれだけ経った行を、次の交換のときに消す。 */
const SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

/** 管理セッション交換のレート制限窓（60 秒）。 */
export const SESSION_RATE_WINDOW_MS = 60 * 1000;

/** 同一メールアドレスあたりの管理セッション交換上限（60 秒あたり）。 */
export const SESSION_RATE_LIMIT_EMAIL = 10;

/** 同一接続元 IP あたりの管理セッション交換上限（60 秒あたり）。 */
export const SESSION_RATE_LIMIT_SOURCE = 30;

/** 同一メールアドレスが同時に保持できる有効な管理セッション数の上限。 */
export const MAX_ACTIVE_SESSIONS_PER_EMAIL = 10;

/** 同一メールアドレスあたり tokens 表に残す管理セッション行の上限。 */
const MAX_RETAINED_SESSIONS_PER_EMAIL = 20;

/** 管理セッション監査ログ（session.issue / session.revoke）の保持期間（30 日）。 */
export const SESSION_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 管理セッション監査ログ（session.issue / session.revoke）の最大件数。 */
export const MAX_SESSION_AUDIT_ROWS = 5000;

const LOCAL_COUNTER_PRUNE_THRESHOLD = 10_000;

/**
 * ブラウザからの別オリジン呼び出しを拒む（Origin 不一致、または Sec-Fetch-Site が same-origin 以外）。
 * ヘッダが無い呼び出し（サービスバインディングや CLI）は許可する。
 */
export const isSameOriginRequest = (request: Request): boolean => {
  const origin = request.headers.get("Origin");

  if (origin !== null && origin !== new URL(request.url).origin) {
    return false;
  }

  const fetchSite = request.headers.get("Sec-Fetch-Site");

  return fetchSite === null || fetchSite === "same-origin";
};

/** ADMIN_EMAILS（カンマ区切り）。大文字小文字は区別しない。 */
export const parseAdminEmails = (
  raw: string | undefined
): ReadonlySet<string> =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0)
  );

/** メールアドレスから管理セッションの権限を決める。 */
export const sessionGrants = (
  email: string,
  admins: ReadonlySet<string>
): Pick<Principal, "namespaces" | "scopes"> & { readonly admin: boolean } =>
  admins.has(email)
    ? { admin: true, namespaces: ["*"], scopes: ["admin"] }
    : { admin: false, namespaces: [INVITED_NAMESPACE], scopes: ["deploy"] };

export interface ExchangeInput {
  readonly env: Bindings;
  readonly request: Request;
  readonly keyStore: KeyStore;
  readonly now: string;
  /** RATE_LIMITER 未接続時のアイソレート内接続元 IP レート制限カウンタ。 */
  readonly localCounters?: Map<string, RateCounter>;
}

const sessionRateLimited = (retryAfter: number) =>
  new TooManyRequests({
    message:
      "管理セッションの発行回数の上限に達しました。少し待ってから試してください",
    retryAfter,
  });

const sessionRateRules = (
  email: string,
  sourceIp: string | null
): readonly RateRule[] =>
  sourceIp === null
    ? [{ key: `session:email:${email}`, limit: SESSION_RATE_LIMIT_EMAIL }]
    : [
        { key: `session:email:${email}`, limit: SESSION_RATE_LIMIT_EMAIL },
        { key: `session:source:${sourceIp}`, limit: SESSION_RATE_LIMIT_SOURCE },
      ];

const sourceIpOf = (request: Request): string | null => {
  const raw = request.headers.get("CF-Connecting-IP")?.trim() ?? "";

  return raw === "" ? null : raw;
};

/** 接続元 IP と検証済みメールアドレスのレート制限を確かめる（超えたら 429）。 */
const checkSessionRate = (
  input: ExchangeInput,
  email: string,
  nowMs: number
): Effect.Effect<void, TooManyRequests> => {
  const sourceIp = sourceIpOf(input.request);
  const namespace = input.env.RATE_LIMITER;

  if (namespace !== undefined) {
    const rules = sessionRateRules(email, sourceIp);

    return Effect.tryPromise(
      async () =>
        await namespace
          .get(namespace.idFromName("limit:_session"))
          .hit(rules, nowMs, 1)
    ).pipe(
      Effect.map((decision): RateDecision | null => decision),
      Effect.orElseSucceed((): RateDecision | null => null),
      Effect.flatMap((decision) =>
        decision === null || decision.ok
          ? Effect.void
          : Effect.fail(sessionRateLimited(decision.retryAfter))
      )
    );
  }

  if (sourceIp === null || input.localCounters === undefined) {
    return Effect.void;
  }

  if (input.localCounters.size > LOCAL_COUNTER_PRUNE_THRESHOLD) {
    prune(input.localCounters, nowMs);
  }

  const decision = consume(
    input.localCounters,
    [{ key: `session:source:${sourceIp}`, limit: SESSION_RATE_LIMIT_SOURCE }],
    nowMs,
    1
  );

  return decision.ok
    ? Effect.void
    : Effect.fail(sessionRateLimited(decision.retryAfter));
};

const readSessionAccessConfig = (env: Bindings) => {
  const config = readAccessConfig(env.ACCESS_TEAM_DOMAIN, env.ADMIN_ACCESS_AUD);

  if (config === null) {
    return Effect.fail(
      new NotConfigured({
        message:
          "管理セッションは未設定です（ACCESS_TEAM_DOMAIN と ADMIN_ACCESS_AUD を設定する）",
      })
    );
  }

  // サイトのログイン用のアプリと AUD を共有すると、サイトを見るためにログインした JWT で交換できてしまう。
  if (sharesAudience(env.ADMIN_ACCESS_AUD, env.ACCESS_AUD)) {
    return Effect.fail(
      new NotConfigured({
        message:
          "ADMIN_ACCESS_AUD が ACCESS_AUD と重なっています（管理用には別の Access アプリを使う）",
      })
    );
  }

  return Effect.succeed(config);
};

/** Access の JWT（ヘッダ）を 15 分の管理トークンに換える。 */
export const exchangeSession = (input: ExchangeInput) =>
  Effect.gen(function* exchange() {
    if (!isSameOriginRequest(input.request)) {
      return yield* new Forbidden({
        message: "別オリジンからの管理セッション交換は受け付けません",
      });
    }

    const config = yield* readSessionAccessConfig(input.env);

    const nowMs = Date.parse(input.now);
    const nowSeconds = Math.floor(nowMs / 1000);

    const login = yield* identifyLogin(
      input.request,
      config,
      input.keyStore,
      nowSeconds
    );

    if (login === null || login.expiresAt <= nowSeconds) {
      return yield* new Unauthorized({
        message:
          "Cf-Access-Jwt-Assertion の Access JWT が無いか、検証できません",
      });
    }

    yield* checkSessionRate(input, login.email, nowMs);

    const grants = sessionGrants(
      login.email,
      parseAdminEmails(input.env.ADMIN_EMAILS)
    );

    // JWT の期限のほうが先なら、そこで切る（Access のセッションより長生きさせない）。
    const expiresAt = new Date(
      Math.min(nowSeconds + SESSION_TTL_SECONDS, login.expiresAt) * 1000
    ).toISOString();

    const token = generateToken();
    const id = generatePublicId("ses");
    const db = input.env.DB;
    const windowStart = new Date(nowMs - SESSION_RATE_WINDOW_MS).toISOString();
    const staleBefore = new Date(nowMs - SESSION_RETENTION_MS).toISOString();

    const auditRetainAfter = new Date(
      nowMs - SESSION_AUDIT_RETENTION_MS
    ).toISOString();

    const [inserted] = yield* batch(db, "session.issue", [
      insertSessionIfUnderLimitStatement(
        db,
        {
          createdAt: input.now,
          expiresAt,
          id,
          kind: "session",
          name: `session:${login.email}`,
          namespaces: grants.namespaces,
          ownerEmail: login.email,
          scopes: grants.scopes,
          tokenHash: yield* hashToken(token),
        },
        windowStart,
        SESSION_RATE_LIMIT_EMAIL
      ),
      auditStatement(
        db,
        {
          action: "session.issue",
          actorEmail: login.email,
          at: input.now,
          detail: { admin: grants.admin, expiresAt, id },
          site: null,
          tokenId: id,
        },
        { onlyIfChanged: true }
      ),
      evictExcessActiveSessionsStatement(
        db,
        login.email,
        input.now,
        MAX_ACTIVE_SESSIONS_PER_EMAIL
      ),
      deleteStaleSessionsStatement(db, staleBefore, windowStart),
      pruneExcessInactiveSessionsStatement(
        db,
        login.email,
        input.now,
        windowStart,
        MAX_RETAINED_SESSIONS_PER_EMAIL
      ),
      pruneSessionAuditStatement(db, auditRetainAfter, MAX_SESSION_AUDIT_ROWS),
    ]);

    if ((inserted?.meta.changes ?? 0) === 0) {
      return yield* sessionRateLimited(
        Math.ceil(SESSION_RATE_WINDOW_MS / 1000)
      );
    }

    return {
      admin: grants.admin,
      email: login.email,
      expiresAt,
      id,
      namespaces: grants.namespaces,
      scopes: grants.scopes,
      token,
    };
  });

/** 使っている管理セッションを失効させる（ログアウト）。API トークンでは 400。 */
export const revokeSession = (
  db: D1Database,
  principal: Principal,
  now: string
) =>
  Effect.gen(function* revoke() {
    if (principal.kind !== "session") {
      return yield* new BadRequest({
        message:
          "管理セッションのトークンではありません（API トークンは DELETE /v1/tokens/:id で失効させる）",
      });
    }

    return yield* batch(db, "session.revoke", [
      revokeTokenStatement(db, principal.tokenId, now),
      auditStatement(
        db,
        {
          action: "session.revoke",
          actorEmail: principal.ownerEmail,
          at: now,
          detail: { id: principal.tokenId },
          site: null,
          tokenId: principal.tokenId,
        },
        { onlyIfChanged: true }
      ),
    ]).pipe(Effect.asVoid);
  });
