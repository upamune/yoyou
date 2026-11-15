/**
 * 招待リンク（docs/API.md の「招待リンク」）。
 *
 * サイトまたはパス規則への招待を、推測できないトークンを含む URL で配る。平文のトークンは
 * 発行の応答でだけ返し、D1 には SHA-256 だけを持つ。参加（使用回数を進めて招待を加える）は
 * 配信 Worker の /_yoyou/join/<token> が受ける（workers/delivery/src/join.ts）。
 */
import { Effect } from "effect";

import type { CreateInviteLinkBody, Role } from "./domain.ts";
import { BadRequest, Conflict, NotFound } from "./errors.ts";
import { auditStatement, batch, d1 } from "./repo.ts";
import {
  auditEntry,
  loadActiveSite,
  loadSite,
  requirePathRule,
  requireShare,
  siteUrl,
} from "./sites.ts";
import type { RequestContext } from "./sites.ts";
import { generatePublicId, generateSecret, hashToken } from "./token.ts";

/** 期限を省いたときの有効期間。 */
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 期限の上限（発行から）。 */
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** 配信 Worker の参加の経路（workers/delivery/src/path.ts の joinPath と揃える）。 */
const JOIN_PATH = "_yoyou/join";

type InviteLinkStatus =
  | "active"
  | "exhausted"
  | "expired"
  | "revoked"
  | "target-gone";

interface InviteLinkRow {
  readonly id: string;
  readonly site: string;
  readonly path: string | null;
  readonly role: Role;
  readonly maxUses: number;
  readonly useCount: number;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly createdBy: string | null;
  /** 発行したトークン（または管理セッション）の ID。 */
  readonly createdByToken: string | null;
  readonly revokedAt: string | null;
  /** 対象（サイトの代と、パスならパス規則の代）がまだあるか（1 / 0）。 */
  readonly targetAlive: number;
}

/** 状態。失効 → 対象の消失 → 期限切れ → 回数超過の順に見る（配信 Worker の参加と同じ順）。 */
const statusOf = (row: InviteLinkRow, now: string): InviteLinkStatus => {
  if (row.revokedAt !== null) {
    return "revoked";
  }

  if (row.targetAlive === 0) {
    return "target-gone";
  }

  if (row.expiresAt <= now) {
    return "expired";
  }

  return row.useCount >= row.maxUses ? "exhausted" : "active";
};

const LINK_COLUMNS = `l.id, l.site, l.path_prefix AS path, l.role, l.max_uses AS maxUses,
  l.use_count AS useCount, l.expires_at AS expiresAt, l.created_at AS createdAt,
  l.created_by_email AS createdBy, l.created_by_token AS createdByToken,
  l.revoked_at AS revokedAt,
  (s.created_at IS NOT NULL AND s.deleting_at IS NULL
    AND (l.path_prefix IS NULL OR EXISTS (
      SELECT 1 FROM site_path_rules r
       WHERE r.site = l.site AND r.path_prefix = l.path_prefix
         AND r.created_at = l.rule_incarnation))) AS targetAlive`;

/** いまのサイト（同じ代）のリンクだけを対象にする（消して作り直したサイトに前のリンクを見せない）。 */
const LINK_FROM = `FROM site_invite_links l
  LEFT JOIN sites s ON s.name = l.site AND s.created_at = l.site_incarnation`;

const listLinkRows = (db: D1Database, site: string, incarnation: string) =>
  d1(
    "inviteLinks.list",
    async () =>
      await db
        .prepare(
          `SELECT ${LINK_COLUMNS} ${LINK_FROM}
            WHERE l.site = ? AND l.site_incarnation = ?
            ORDER BY l.created_at DESC, l.id`
        )
        .bind(site, incarnation)
        .all<InviteLinkRow>()
  ).pipe(Effect.map((result) => result.results));

const findLinkRow = (
  db: D1Database,
  site: string,
  incarnation: string,
  id: string
) =>
  d1(
    "inviteLinks.find",
    async () =>
      await db
        .prepare(
          `SELECT ${LINK_COLUMNS} ${LINK_FROM}
            WHERE l.id = ? AND l.site = ? AND l.site_incarnation = ?`
        )
        .bind(id, site, incarnation)
        .first<InviteLinkRow>()
  );

const toLinkView = (row: InviteLinkRow, now: string) => ({
  createdAt: row.createdAt,
  createdBy: row.createdBy,
  createdByToken: row.createdByToken,
  expiresAt: row.expiresAt,
  id: row.id,
  maxUses: row.maxUses,
  path: row.path,
  revokedAt: row.revokedAt,
  role: row.role,
  site: row.site,
  status: statusOf(row, now),
  useCount: row.useCount,
});

/** 期限（省略で 7 日後）。過去・90 日より先は 400。 */
const resolveExpiresAt = (raw: string | undefined, now: string) => {
  const start = Date.parse(now);

  if (raw === undefined) {
    return Effect.succeed(new Date(start + DEFAULT_TTL_MS).toISOString());
  }

  const time = Date.parse(raw);

  if (Number.isNaN(time) || time <= start || time > start + MAX_TTL_MS) {
    return Effect.fail(
      new BadRequest({
        message: "expiresAt は 90 日以内の未来の ISO 8601 日時で指定",
      })
    );
  }

  return Effect.succeed(new Date(time).toISOString());
};

/** 招待リンクを発行する（share ＋ 名前空間）。平文のトークンと URL はこの応答でだけ返す。 */
export const createInviteLink = (
  ctx: RequestContext,
  name: string,
  body: typeof CreateInviteLinkBody.Type
) =>
  Effect.gen(function* create() {
    yield* requireShare(ctx, name);

    const site = yield* loadActiveSite(ctx, name);
    const path = body.path ?? null;
    const rule = path === null ? null : yield* requirePathRule(ctx, name, path);
    const expiresAt = yield* resolveExpiresAt(body.expiresAt, ctx.now);
    const maxUses = body.maxUses ?? 1;
    // URL に載せる平文のトークン（32 バイトの乱数を base64url で 43 文字）。
    const token = generateSecret();
    const id = generatePublicId("lnk");

    // 確かめた対象（同じ代のサイトとパス規則）がまだあるときだけ入れる（確かめてから入れるまでの間に
    // 規則が外された・削除が始まったなら、使えないリンクを返さずに 409）。
    const [inserted] = yield* batch(ctx.env.DB, "inviteLinks.create", [
      ctx.env.DB.prepare(
        `INSERT INTO site_invite_links
           (id, token_hash, site, site_incarnation, path_prefix, rule_incarnation, role,
            max_uses, expires_at, created_at, created_by_token, created_by_email)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
          WHERE EXISTS (SELECT 1 FROM sites
                         WHERE name = ?3 AND created_at = ?4 AND deleting_at IS NULL)
            AND (?5 IS NULL OR EXISTS (SELECT 1 FROM site_path_rules
                                        WHERE site = ?3 AND path_prefix = ?5 AND created_at = ?6))`
      ).bind(
        id,
        yield* hashToken(token),
        name,
        site.createdAt,
        path,
        rule?.createdAt ?? null,
        body.role,
        maxUses,
        expiresAt,
        ctx.now,
        ctx.principal.tokenId,
        ctx.principal.ownerEmail
      ),
      auditStatement(
        ctx.env.DB,
        auditEntry(ctx, "site.inviteLink.create", name, {
          expiresAt,
          id,
          maxUses,
          path,
          role: body.role,
        }),
        { onlyIfChanged: true }
      ),
    ]);

    if ((inserted?.meta.changes ?? 0) === 0) {
      return yield* new Conflict({
        message:
          "招待先のサイトかパス規則が変わりました。もう一度発行してください",
      });
    }

    return {
      createdAt: ctx.now,
      expiresAt,
      id,
      maxUses,
      path,
      role: body.role,
      site: name,
      token,
      url: `${siteUrl(ctx.env, name)}${JOIN_PATH}/${token}`,
      useCount: 0,
    };
  });

/** 招待リンクの一覧（新しい順。トークンは返さない）。 */
export const listInviteLinks = (ctx: RequestContext, name: string) =>
  Effect.gen(function* list() {
    yield* requireShare(ctx, name);

    const site = yield* loadSite(ctx, name);
    const rows = yield* listLinkRows(ctx.env.DB, name, site.createdAt);

    return rows.map((row) => toLinkView(row, ctx.now));
  });

/** 招待リンクを失効させる。失効済みでも成功（監査ログは最初の 1 回だけ）。無ければ 404。 */
export const revokeInviteLink = (
  ctx: RequestContext,
  name: string,
  id: string
) =>
  Effect.gen(function* revoke() {
    yield* requireShare(ctx, name);

    const site = yield* loadActiveSite(ctx, name);

    yield* findLinkRow(ctx.env.DB, name, site.createdAt, id).pipe(
      Effect.filterOrFail(
        (row) => row !== null,
        () => new NotFound({ message: `invite link ${id} not found` })
      )
    );

    yield* batch(ctx.env.DB, "inviteLinks.revoke", [
      ctx.env.DB.prepare(
        `UPDATE site_invite_links SET revoked_at = ?
          WHERE id = ? AND site = ? AND revoked_at IS NULL`
      ).bind(ctx.now, id, name),
      auditStatement(
        ctx.env.DB,
        auditEntry(ctx, "site.inviteLink.revoke", name, { id }),
        { onlyIfChanged: true }
      ),
    ]);
  });
