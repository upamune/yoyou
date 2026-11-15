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
import { identifyLogin, readAccessConfig } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect } from "effect";

import { BadRequest, NotConfigured, Unauthorized } from "./errors.ts";
import {
  auditStatement,
  batch,
  deleteStaleSessionsStatement,
  insertTokenStatement,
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

const audiences = (raw: string | undefined): readonly string[] =>
  (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

/** 管理用の AUD とサイトのログイン用の AUD（どちらもカンマ区切り）に共通のものがあるか。 */
const sharesAudience = (
  admin: string | undefined,
  site: string | undefined
): boolean => {
  const siteAudiences = new Set(audiences(site));

  return audiences(admin).some((aud) => siteAudiences.has(aud));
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
}

/** Access の JWT（ヘッダ）を 15 分の管理トークンに換える。 */
export const exchangeSession = (input: ExchangeInput) =>
  Effect.gen(function* exchange() {
    const config = readAccessConfig(
      input.env.ACCESS_TEAM_DOMAIN,
      input.env.ADMIN_ACCESS_AUD
    );

    if (config === null) {
      return yield* new NotConfigured({
        message:
          "管理セッションは未設定です（ACCESS_TEAM_DOMAIN と ADMIN_ACCESS_AUD を設定する）",
      });
    }

    // サイトのログイン用のアプリと AUD を共有すると、サイトを見るためにログインした JWT で交換できてしまう。
    if (sharesAudience(input.env.ADMIN_ACCESS_AUD, input.env.ACCESS_AUD)) {
      return yield* new NotConfigured({
        message:
          "ADMIN_ACCESS_AUD が ACCESS_AUD と重なっています（管理用には別の Access アプリを使う）",
      });
    }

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

    yield* batch(db, "session.issue", [
      deleteStaleSessionsStatement(
        db,
        new Date(nowMs - SESSION_RETENTION_MS).toISOString()
      ),
      insertTokenStatement(db, {
        createdAt: input.now,
        expiresAt,
        id,
        kind: "session",
        name: `session:${login.email}`,
        namespaces: grants.namespaces,
        ownerEmail: login.email,
        scopes: grants.scopes,
        tokenHash: yield* hashToken(token),
      }),
      auditStatement(db, {
        action: "session.issue",
        actorEmail: login.email,
        at: input.now,
        detail: { admin: grants.admin, expiresAt, id },
        site: null,
        tokenId: id,
      }),
    ]);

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
