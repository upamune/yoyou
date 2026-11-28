/**
 * Identity: 今ページを見ているのが誰か（SPEC 1.3 / 2）。
 *
 * 身元は Access の JWT のメールアドレスだけを信じる。Access の JWT（OTP ログイン）は
 * 氏名を持たないので、表示名は本人がサイトごとに profiles に登録したものを返す（SPEC 2:「自前プロフィール表で補完」）。
 */
import { Effect, Schema } from "effect";

import { Unauthorized } from "../errors.ts";
import { d1 } from "../repo.ts";
import { liveSiteSql, LOGIN_PATH, siteNotFound } from "./viewer.ts";
import type { PlatformContext, SiteAccess } from "./viewer.ts";

const MAX_DISPLAY_NAME = 64;

/** プロフィール更新リクエストの生本文の上限（UTF-8 バイト数）。 */
export const MAX_PROFILE_BODY_BYTES = 4 * 1024;
const CONTROL_CHARACTER = /\p{Cc}/u;

export const ProfileBody = Schema.Struct({
  // 前後の空白を落としてから長さと文字を確かめる。
  displayName: Schema.Trim.pipe(
    Schema.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_DISPLAY_NAME),
      Schema.makeFilter((value: string) =>
        CONTROL_CHARACTER.test(value) ? "表示名に制御文字は使えない" : true
      )
    )
  ),
});

export const findDisplayName = (
  db: D1Database,
  access: Pick<SiteAccess, "incarnation" | "site">,
  email: string
) =>
  d1(
    "profiles.find",
    async () =>
      await db
        .prepare(
          `SELECT p.display_name AS displayName
             FROM sites AS s
             LEFT JOIN profiles AS p
               ON p.site = s.name AND p.email = ?3
            WHERE s.name = ?1 AND s.created_at = ?2 AND s.deleting_at IS NULL`
        )
        .bind(access.site, access.incarnation, email)
        .first<{ displayName: string | null }>()
  ).pipe(
    Effect.flatMap((row) =>
      row === null
        ? Effect.fail(siteNotFound())
        : Effect.succeed(row.displayName)
    )
  );

/**
 * 閲覧者の身元と、このサイトでの立場。匿名なら email は null で、
 * ページは loginUrl へ誘導できる（?next= に戻り先のパスを付ける）。
 */
export const getIdentity = (ctx: PlatformContext) =>
  Effect.gen(function* identity() {
    const { email } = ctx.access;

    return {
      canWrite: ctx.access.canWrite,
      displayName:
        email === null
          ? null
          : yield* findDisplayName(ctx.env.DB, ctx.access, email),
      email,
      loginUrl: LOGIN_PATH,
      role: ctx.access.role,
      site: ctx.access.site,
    };
  });

/** このサイトでの自分の表示名を登録する。匿名は 401。 */
export const putProfile = (
  ctx: PlatformContext,
  body: typeof ProfileBody.Type
) =>
  Effect.gen(function* put() {
    const { email } = ctx.access;

    if (email === null) {
      return yield* new Unauthorized({
        message: `表示名の登録にはログインが必要です（${LOGIN_PATH}）`,
      });
    }

    const row = yield* d1(
      "profiles.put",
      async () =>
        await ctx.env.DB.prepare(
          `INSERT INTO profiles (site, email, display_name, updated_at)
           SELECT ?1, ?2, ?3, ?4
            WHERE ${liveSiteSql("?1", "?5")}
           ON CONFLICT (site, email) DO UPDATE SET
             display_name = excluded.display_name, updated_at = excluded.updated_at
           RETURNING email`
        )
          .bind(
            ctx.access.site,
            email,
            body.displayName,
            ctx.now,
            ctx.access.incarnation
          )
          .first<{ email: string }>()
    );

    if (row === null) {
      return yield* siteNotFound();
    }

    return { displayName: body.displayName, email };
  });
