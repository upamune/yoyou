/**
 * 招待リンクの参加（/_yoyou/join/<token>。docs/DELIVERY.md の「招待リンクの参加」）。
 *
 * 1. トークンの SHA-256 でリンクを引き、状態を確かめる（不明・失効・対象の消失・期限切れは、それぞれのエラーページ）
 * 2. 閲覧者を同定できなければ、ログインの入口へ送り、ログインのあとこの URL に戻す
 * 3. 対象（サイト、またはパス規則）にすでに同じ以上のロールで招待されていれば（所有者を含む）、回数を使わずに対象へ
 * 4. 回数が残っていれば、使用回数を進める・招待を加える・監査ログを書くを 1 つの batch で行い、対象へ 302
 *
 * 配信 Worker が D1 に書くのはここだけ。回数・期限・失効・対象の有無は書き込みの文の条件にも入れてあり、
 * 同時に参加しても上限を超えない（負けた側は状態を読み直して、そのエラーを返す）。
 */
import { Effect, Schema } from "effect";

import { invitedRole, isOwner, strongerRole } from "./acl.ts";
import type { Role } from "./acl.ts";
import {
  decodeInvitations,
  decodeRows,
  invitationStatements,
  RoleLiteral,
  storage,
} from "./repo.ts";
import type { Invitations } from "./repo.ts";

/** 参加できない理由。ページの文言と X-Yoyou-Join-Error ヘッダに使う。 */
export type JoinError =
  | "exhausted"
  | "expired"
  | "not-found"
  | "revoked"
  | "target-gone"
  | "unavailable";

/** 管理 API が発行するトークン（32 バイトの乱数を base64url にした 43 文字）。 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const isLinkToken = (token: string): boolean => TOKEN_PATTERN.test(token);

const LinkRows = Schema.Array(
  Schema.Struct({
    expiresAt: Schema.String,
    id: Schema.String,
    maxUses: Schema.Int,
    ownerEmail: Schema.NullOr(Schema.String),
    path: Schema.NullOr(Schema.String),
    revokedAt: Schema.NullOr(Schema.String),
    role: RoleLiteral,
    site: Schema.String,
    targetAlive: Schema.Int,
    useCount: Schema.Int,
  })
);

type InviteLink = (typeof LinkRows.Type)[number];

/** 対象がまだあるか（サイトが同じ代で削除中でなく、パスなら同じ代のパス規則がある）。 */
const TARGET_ALIVE = `EXISTS (
  SELECT 1 FROM sites s
   WHERE s.name = l.site AND s.created_at = l.site_incarnation AND s.deleting_at IS NULL
     AND (l.path_prefix IS NULL OR EXISTS (
       SELECT 1 FROM site_path_rules r
        WHERE r.site = l.site AND r.path_prefix = l.path_prefix
          AND r.created_at = l.rule_incarnation)))`;

/**
 * ?4 の人がすでに対象にリンクのロール以上で招待されているか（同じ人の参加が同時に走ったとき、
 * 先に入った招待で 2 回目の回数を使わない。親のパスの招待や所有者は読んだ時点の判定 alreadyGranted で見る）。
 */
const ALREADY_INVITED = `EXISTS (
  SELECT 1 FROM site_invitations i
   WHERE i.site = l.site AND i.email = ?4 AND (i.role = 'editor' OR i.role = l.role)
  UNION ALL
  SELECT 1 FROM site_path_invitations p
   WHERE l.path_prefix IS NOT NULL AND p.site = l.site AND p.path_prefix = l.path_prefix
     AND p.email = ?4 AND (p.role = 'editor' OR p.role = l.role))`;

const LINK_SQL = `SELECT l.id, l.site, l.path_prefix AS path, l.role,
    l.max_uses AS maxUses, l.use_count AS useCount, l.expires_at AS expiresAt,
    l.revoked_at AS revokedAt, ${TARGET_ALIVE} AS targetAlive,
    (SELECT owner_email FROM sites WHERE name = l.site) AS ownerEmail
  FROM site_invite_links l WHERE l.token_hash = ?`;

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** 管理 API がリンクを発行するときと同じハッシュ（workers/api/src/token.ts の hashToken。SHA-256 の hex）。 */
const hashToken = (token: string) =>
  Effect.promise(
    async () =>
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  ).pipe(Effect.map((digest) => toHex(new Uint8Array(digest))));

interface Loaded {
  readonly link: InviteLink | null;
  /** 閲覧者を同定できたときだけ。 */
  readonly invitations: Invitations | null;
}

/** リンクと（同定できていれば）閲覧者の招待を 1 往復（1 つの batch）で読む。 */
const loadLink = (
  db: D1Database,
  site: string,
  tokenHash: string,
  email: string | null
) =>
  storage(
    "inviteLink.load",
    async () =>
      await db.batch([
        db.prepare(LINK_SQL).bind(tokenHash),
        ...(email === null ? [] : invitationStatements(db, site, email)),
      ])
  ).pipe(
    Effect.flatMap(([links, siteInvitations, pathInvitations]) =>
      Effect.all({
        invitations:
          email === null
            ? Effect.succeed(null)
            : decodeInvitations(
                {
                  paths: pathInvitations?.results ?? [],
                  site: siteInvitations?.results ?? [],
                },
                "inviteLink.load"
              ),
        links: decodeRows(LinkRows, "inviteLink.load")(links?.results ?? []),
      })
    ),
    Effect.map(({ invitations, links }): Loaded => ({
      invitations,
      link: links[0] ?? null,
    }))
  );

/**
 * 回数より前に見る状態。リンクが無い・別のサイトのもの → not-found、失効 → revoked、
 * 対象の消失 → target-gone、期限切れ → expired。どれでもなければ null。
 */
const linkProblem = (
  link: InviteLink | null,
  site: string,
  now: string
): JoinError | null => {
  if (link === null || link.site !== site) {
    return "not-found";
  }

  if (link.revokedAt !== null) {
    return "revoked";
  }

  if (link.targetAlive === 0) {
    return "target-gone";
  }

  return link.expiresAt <= now ? "expired" : null;
};

const ROLE_RANK: Readonly<Record<Role, number>> = { editor: 2, viewer: 1 };

/** すでに対象でリンクのロール以上の招待を持っているか（所有者を含む）。 */
const alreadyGranted = (
  link: InviteLink,
  email: string,
  invitations: Invitations
): boolean => {
  if (isOwner(link.ownerEmail, email)) {
    return true;
  }

  const role =
    link.path === null
      ? invitations.role
      : strongerRole(
          invitations.role,
          invitedRole(null, invitations.paths, link.path)
        );

  return role !== null && ROLE_RANK[role] >= ROLE_RANK[link.role];
};

/** 参加の書き込み（回数を進める・招待を加える・監査ログ）。1 つの batch（トランザクション）で流す。 */
const joinStatements = (
  db: D1Database,
  link: InviteLink,
  claim: {
    readonly email: string;
    readonly now: string;
    readonly nonce: string;
  }
): D1PreparedStatement[] => {
  const { email, nonce, now } = claim;

  const claimed =
    "EXISTS (SELECT 1 FROM site_invite_links WHERE id = ?1 AND join_nonce = ?2)";

  const invitation =
    link.path === null
      ? db
          .prepare(
            `INSERT INTO site_invitations (site, email, role, created_at)
             SELECT ?3, ?4, ?5, ?6 WHERE ${claimed}
             ON CONFLICT (site, email) DO UPDATE
               SET role = CASE WHEN excluded.role = 'editor' THEN 'editor' ELSE role END`
          )
          .bind(link.id, nonce, link.site, email, link.role, now)
      : db
          .prepare(
            `INSERT INTO site_path_invitations (site, path_prefix, email, role, created_at)
             SELECT ?3, ?7, ?4, ?5, ?6 WHERE ${claimed}
             ON CONFLICT (site, path_prefix, email) DO UPDATE
               SET role = CASE WHEN excluded.role = 'editor' THEN 'editor' ELSE role END`
          )
          .bind(link.id, nonce, link.site, email, link.role, now, link.path);

  return [
    // 回数・期限・失効・対象の有無をこの文の条件でも確かめる（読んでから書くまでの間の変化に負けない）。
    db
      .prepare(
        `UPDATE site_invite_links AS l
            SET use_count = use_count + 1, join_nonce = ?2
          WHERE l.id = ?1 AND l.revoked_at IS NULL AND l.expires_at > ?3
            AND l.use_count < l.max_uses AND ${TARGET_ALIVE}
            AND NOT ${ALREADY_INVITED}`
      )
      .bind(link.id, nonce, now, email),
    invitation,
    db
      .prepare(
        `INSERT INTO audit_log (at, token_id, actor_email, action, site, detail)
         SELECT ?3, NULL, ?4, 'site.inviteLink.join', ?5, ?6 WHERE ${claimed}`
      )
      .bind(
        link.id,
        nonce,
        now,
        email,
        link.site,
        JSON.stringify({ email, id: link.id, path: link.path, role: link.role })
      ),
  ];
};

type JoinOutcome =
  /** 参加した（または、すでに招待されていた）。対象へ送る。 */
  | { readonly kind: "joined"; readonly link: InviteLink }
  /** 閲覧者を同定できない。ログインへ送る。 */
  | { readonly kind: "login" }
  | { readonly kind: "error"; readonly error: JoinError };

export interface JoinInput {
  readonly db: D1Database;
  readonly site: string;
  readonly token: string;
  /** 検証済みの閲覧者のメールアドレス（小文字）。未ログインなら null。 */
  readonly email: string | null;
  /** ISO 8601。 */
  readonly now: string;
}

const failed = (error: JoinError): JoinOutcome => ({ error, kind: "error" });

/** 読んだ状態から決める次の一手。claim なら回数を進めて招待を加える。 */
type Decision =
  | { readonly kind: "done"; readonly outcome: JoinOutcome }
  | {
      readonly kind: "claim";
      readonly link: InviteLink;
      readonly email: string;
    };

const done = (outcome: JoinOutcome): Decision => ({ kind: "done", outcome });

const decide = (input: JoinInput, loaded: Loaded): Decision => {
  const { invitations, link } = loaded;
  const problem = linkProblem(link, input.site, input.now);

  if (problem !== null || link === null) {
    return done(failed(problem ?? "not-found"));
  }

  if (input.email === null || invitations === null) {
    return done({ kind: "login" });
  }

  if (alreadyGranted(link, input.email, invitations)) {
    return done({ kind: "joined", link });
  }

  return link.useCount >= link.maxUses
    ? done(failed("exhausted"))
    : { email: input.email, kind: "claim", link };
};

/**
 * 書き込みの条件に負けたあと、読み直して結果を決める。同じ人の参加が同時に走って（二重クリックなど）
 * 先に招待が入っていれば参加できたとして扱い、そうでなければ理由（失効・期限切れ・対象の消失・回数の消費）を返す。
 */
const settleLostClaim = (
  input: JoinInput,
  decision: Extract<Decision, { kind: "claim" }>,
  tokenHash: string
) =>
  loadLink(input.db, input.site, tokenHash, decision.email).pipe(
    Effect.map(({ invitations, link }): JoinOutcome => {
      const problem = linkProblem(link, input.site, input.now);

      if (problem !== null || link === null) {
        return failed(problem ?? "not-found");
      }

      return invitations !== null &&
        alreadyGranted(link, decision.email, invitations)
        ? { kind: "joined", link }
        : failed("exhausted");
    })
  );

/** 回数を進めて招待を加える。書き込みの条件に負けたら settleLostClaim。 */
const claim = (
  input: JoinInput,
  decision: Extract<Decision, { kind: "claim" }>,
  tokenHash: string
) =>
  Effect.sync(() => crypto.randomUUID()).pipe(
    Effect.flatMap((nonce) =>
      storage(
        "inviteLink.join",
        async () =>
          await input.db.batch(
            joinStatements(input.db, decision.link, {
              email: decision.email,
              nonce,
              now: input.now,
            })
          )
      )
    ),
    Effect.flatMap(([claimed]) =>
      claimed?.meta.changes === 1
        ? Effect.succeed<JoinOutcome>({ kind: "joined", link: decision.link })
        : settleLostClaim(input, decision, tokenHash)
    )
  );

/** 招待リンクで参加する。 */
export const join = (input: JoinInput) => {
  if (!isLinkToken(input.token)) {
    return Effect.succeed(failed("not-found"));
  }

  return Effect.gen(function* run() {
    const tokenHash = yield* hashToken(input.token);

    const loaded = yield* loadLink(
      input.db,
      input.site,
      tokenHash,
      input.email
    );

    const decision = decide(input, loaded);

    return decision.kind === "claim"
      ? yield* claim(input, decision, tokenHash)
      : decision.outcome;
  });
};
