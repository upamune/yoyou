/**
 * サイトログイン用の単回使用認可コード発行（POST /v1/auth/codes）。
 *
 * 管理ホスト（admin.<BASE_DOMAIN>）の認証エンドポイント（/auth/site）がサービスバインディング経由で呼ぶ。
 * 管理用 Access アプリ（ADMIN_ACCESS_AUD）が付けた Cf-Access-Jwt-Assertion ヘッダだけを検証して
 * メールアドレスを確定し、対象サイトホスト・state・メールに結び付けた短命（60 秒）・単回使用の
 * 認可コードを D1（site_auth_codes）へ保存して、サイト側コールバック（/_yoyou/auth）の URL を返す。
 */
import { identifyLogin, readAccessConfig, sharesAudience } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect, Schema } from "effect";

import {
  BadRequest,
  Forbidden,
  NotConfigured,
  Unauthorized,
} from "./errors.ts";
import { siteFromHost } from "./platform/viewer.ts";
import { batch } from "./repo.ts";
import { isSameOriginRequest } from "./session.ts";
import type { Bindings } from "./sites.ts";
import { generateSecret, hashToken } from "./token.ts";

/** 認可コードの有効期限（秒。120 秒以内の短命）。 */
export const AUTH_CODE_TTL_SECONDS = 60;

/** 配信 Worker のログイン入口が発行する state（32 バイト乱数の base64url = 43 文字）。 */
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const SITE_CALLBACK_PATH = "/_yoyou/auth";

export const IssueSiteAuthCodeBody = Schema.Struct({
  host: Schema.String,
  next: Schema.optionalKey(Schema.String),
  state: Schema.String.pipe(
    Schema.check(
      Schema.isPattern(STATE_PATTERN, {
        message: "state の形式が正しくありません",
      })
    )
  ),
});

type IssueSiteAuthCodeBodyValue = typeof IssueSiteAuthCodeBody.Type;

export interface IssueSiteAuthCodeInput {
  readonly env: Bindings;
  readonly request: Request;
  readonly keyStore: KeyStore;
  readonly now: string;
  readonly body: IssueSiteAuthCodeBodyValue;
}

/** 戻り先を対象サイトと同一オリジンの相対パスに絞る（オープンリダイレクト防止）。 */
const sanitizeNextPath = (next: string | undefined, origin: string): string => {
  if (next === undefined || !next.startsWith("/")) {
    return "/";
  }

  try {
    const target = new URL(next, origin);

    if (target.origin !== origin || target.pathname.startsWith("//")) {
      return "/";
    }

    return `${target.pathname}${target.search}`;
  } catch {
    return "/";
  }
};

const readAdminAccessConfig = (env: Bindings) => {
  const config = readAccessConfig(env.ACCESS_TEAM_DOMAIN, env.ADMIN_ACCESS_AUD);

  if (config === null) {
    return Effect.fail(
      new NotConfigured({
        message:
          "サイトログイン用の管理認証は未設定です（ACCESS_TEAM_DOMAIN と ADMIN_ACCESS_AUD を設定する）",
      })
    );
  }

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

const validateTargetHost = (host: string, baseDomain: string) => {
  const normalized = host.trim().toLowerCase();

  return siteFromHost(normalized, baseDomain) === null
    ? Effect.fail(
        new BadRequest({
          message: "有効なサイトホストではありません",
        })
      )
    : Effect.succeed(normalized);
};

const buildCallbackUrl = (
  host: string,
  code: string,
  state: string,
  next: string
): string => {
  const origin = `https://${host}`;
  const target = new URL(SITE_CALLBACK_PATH, origin);

  target.searchParams.set("code", code);
  target.searchParams.set("state", state);
  target.searchParams.set("next", sanitizeNextPath(next, origin));

  return target.href;
};

/**
 * 管理用 Access アサーションから単回使用のサイトログイン認可コードを発行する。
 */
export const issueSiteAuthCode = (input: IssueSiteAuthCodeInput) =>
  Effect.gen(function* issue() {
    if (!isSameOriginRequest(input.request)) {
      return yield* new Forbidden({
        message: "別オリジンからの認可コード発行は受け付けません",
      });
    }

    const config = yield* readAdminAccessConfig(input.env);
    const nowSeconds = Math.floor(Date.parse(input.now) / 1000);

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

    const host = yield* validateTargetHost(
      input.body.host,
      input.env.BASE_DOMAIN
    );

    const code = generateSecret();
    const codeHash = yield* hashToken(code);
    const stateHash = yield* hashToken(input.body.state);

    const sessionExpiresAt = new Date(login.expiresAt * 1000).toISOString();

    const expiresAt = new Date(
      Math.min(nowSeconds + AUTH_CODE_TTL_SECONDS, login.expiresAt) * 1000
    ).toISOString();

    const db = input.env.DB;

    yield* batch(db, "siteAuthCode.issue", [
      db
        .prepare("DELETE FROM site_auth_codes WHERE expires_at <= ?1")
        .bind(input.now),
      db
        .prepare(
          `INSERT INTO site_auth_codes
             (code_hash, host, state_hash, email, session_expires_at, expires_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
        )
        .bind(
          codeHash,
          host,
          stateHash,
          login.email,
          sessionExpiresAt,
          expiresAt,
          input.now
        ),
    ]);

    return {
      code,
      expiresAt,
      redirectUrl: buildCallbackUrl(
        host,
        code,
        input.body.state,
        input.body.next ?? "/"
      ),
    };
  });
