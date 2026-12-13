import { Effect } from "effect";

import type { Role, TokenKind, Visibility } from "./domain.ts";
import { StorageError } from "./errors.ts";

/** D1 の呼び出しを Effect に包む。失敗は StorageError に寄せる。 */
export const d1 = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new StorageError({ cause, operation }),
    try: run,
  });

export interface SiteRow {
  readonly name: string;
  readonly publishFrom: string | null;
  readonly publishUntil: string | null;
  readonly visibility: Visibility;
  readonly ownerEmail: string | null;
  readonly currentRevision: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 削除を始めた時刻（削除の途中なら値がある。sites.ts の deleteSite）。 */
  readonly deletingAt: string | null;
}

type RevisionStatus = "failed" | "ready" | "uploading";

export interface RevisionRow {
  readonly number: number;
  readonly status: RevisionStatus;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly tokenId: string | null;
  readonly createdAt: string;
  /** 採番時のサイトの代（sites.created_at）。移行前の行は null。 */
  readonly incarnation: string | null;
}

interface RetiredRevision {
  readonly number: number;
  /** 採番時のサイトの代。null なら移行前の R2 接頭辞を消す。 */
  readonly incarnation: string | null;
}

export interface TokenRow {
  readonly id: string;
  readonly name: string;
  readonly ownerEmail: string | null;
  /** JSON 文字列（domain.NamespaceList で検証して使う）。 */
  readonly namespaces: string;
  /** JSON 文字列（domain.ScopeList で検証して使う）。 */
  readonly scopes: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly kind: TokenKind;
}

export interface InvitationRow {
  readonly email: string;
  readonly role: Role;
  /** パス単位の招待ならパス規則のパス、サイト単位なら null。 */
  readonly path: string | null;
  readonly createdAt: string;
}

export interface PathRuleRow {
  readonly pathPrefix: string;
  readonly visibility: Visibility;
  readonly createdAt: string;
}

/** 監査ログの detail に入れてよい値（JSON にそのまま落とせるもの）。 */
type AuditValue = boolean | number | string | null | readonly string[];

export type AuditDetail = Readonly<Record<string, AuditValue>>;

export interface AuditEntry {
  readonly at: string;
  readonly tokenId: string | null;
  readonly actorEmail: string | null;
  readonly action: string;
  readonly site: string | null;
  readonly detail: AuditDetail;
}

interface AuditRow extends Omit<AuditEntry, "detail"> {
  readonly id: number;
  readonly detail: string;
}

const SITE_COLUMNS = `name, visibility, publish_from AS publishFrom, publish_until AS publishUntil, owner_email AS ownerEmail,
  current_revision AS currentRevision, created_at AS createdAt, updated_at AS updatedAt,
  deleting_at AS deletingAt`;

const REVISION_COLUMNS = `number, status, file_count AS fileCount,
  total_bytes AS totalBytes, token_id AS tokenId, created_at AS createdAt,
  incarnation`;

const TOKEN_COLUMNS = `id, name, owner_email AS ownerEmail, namespaces, scopes,
  created_at AS createdAt, expires_at AS expiresAt,
  last_used_at AS lastUsedAt, revoked_at AS revokedAt, kind`;

/** サイト単位の一覧クエリ（? にサイト名を 1 つだけ束縛する）。 */
const allBySite = <Row>(
  db: D1Database,
  operation: string,
  sql: string,
  site: string
) =>
  d1(operation, async () => await db.prepare(sql).bind(site).all<Row>()).pipe(
    Effect.map((result) => result.results)
  );

// --- audit ---------------------------------------------------------------

const AUDIT_INSERT = `INSERT INTO audit_log (at, token_id, actor_email, action, site, detail)
  SELECT ?, ?, ?, ?, ?, ?`;

/**
 * 監査ログの INSERT 文。業務の更新と同じ batch に入れて原子的に記録する。
 * onlyIfChanged なら直前の文が 1 行変更したときだけ書く
 * （「作られたときだけ記録する」を 1 つの batch で表すため）。
 */
export const auditStatement = (
  db: D1Database,
  entry: AuditEntry,
  options: { readonly onlyIfChanged?: boolean } = {}
): D1PreparedStatement =>
  db
    .prepare(
      options.onlyIfChanged === true
        ? `${AUDIT_INSERT} WHERE changes() = 1`
        : AUDIT_INSERT
    )
    .bind(
      entry.at,
      entry.tokenId,
      entry.actorEmail,
      entry.action,
      entry.site,
      JSON.stringify(entry.detail)
    );

/** 複数の文を 1 トランザクションで実行する。結果は文の順に返る。 */
export const batch = (
  db: D1Database,
  operation: string,
  statements: readonly D1PreparedStatement[]
) => d1(operation, async () => await db.batch([...statements]));

export const listAudit = (
  db: D1Database,
  filter: { readonly site: string | null; readonly limit: number }
) =>
  d1(
    "audit.list",
    async () =>
      await db
        .prepare(
          `SELECT id, at, token_id AS tokenId, actor_email AS actorEmail,
                action, site, detail
           FROM audit_log
          WHERE ?1 IS NULL OR site = ?1
          ORDER BY id DESC
          LIMIT ?2`
        )
        .bind(filter.site, filter.limit)
        .all<AuditRow>()
  ).pipe(Effect.map((result) => result.results));

// --- tokens --------------------------------------------------------------

export const findTokenByHash = (db: D1Database, tokenHash: string) =>
  d1(
    "tokens.findByHash",
    async () =>
      await db
        .prepare(`SELECT ${TOKEN_COLUMNS} FROM tokens WHERE token_hash = ?`)
        .bind(tokenHash)
        .first<TokenRow>()
  );

export const touchToken = (db: D1Database, id: string, at: string) =>
  d1(
    "tokens.touch",
    async () =>
      await db
        .prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?")
        .bind(at, id)
        .run()
  ).pipe(Effect.asVoid);

export interface NewToken {
  readonly id: string;
  readonly name: string;
  readonly tokenHash: string;
  readonly ownerEmail: string | null;
  readonly namespaces: readonly string[];
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string | null;
  /** 省略時は api（管理者が発行する従来のトークン）。 */
  readonly kind?: TokenKind;
}

export const insertTokenStatement = (
  db: D1Database,
  token: NewToken
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO tokens
         (id, name, token_hash, owner_email, namespaces, scopes, created_at, expires_at, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      token.id,
      token.name,
      token.tokenHash,
      token.ownerEmail,
      JSON.stringify(token.namespaces),
      JSON.stringify(token.scopes),
      token.createdAt,
      token.expiresAt,
      token.kind ?? "api"
    );

export const listTokens = (db: D1Database, kind: TokenKind) =>
  d1(
    "tokens.list",
    async () =>
      await db
        .prepare(
          `SELECT ${TOKEN_COLUMNS} FROM tokens WHERE kind = ? ORDER BY created_at`
        )
        .bind(kind)
        .all<TokenRow>()
  ).pipe(Effect.map((result) => result.results));

/**
 * 同一メールの直近ウィンドウ内発行数が上限未満のときだけ管理セッションを INSERT する。
 * 上限に達していれば 0 行（meta.changes === 0）になり、直後の onlyIfChanged 監査ログも書かれない。
 */
export const insertSessionIfUnderLimitStatement = (
  db: D1Database,
  token: NewToken,
  windowStart: string,
  maxPerWindow: number
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO tokens
         (id, name, token_hash, owner_email, namespaces, scopes, created_at, expires_at, kind)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'session'
        WHERE (SELECT COUNT(*) FROM tokens
                WHERE kind = 'session' AND owner_email = ?4 AND created_at > ?9) < ?10`
    )
    .bind(
      token.id,
      token.name,
      token.tokenHash,
      token.ownerEmail,
      JSON.stringify(token.namespaces),
      JSON.stringify(token.scopes),
      token.createdAt,
      token.expiresAt,
      windowStart,
      maxPerWindow
    );

/** 同一メールの有効な管理セッション数が maxActive を超えたら古い方から失効させる。 */
export const evictExcessActiveSessionsStatement = (
  db: D1Database,
  ownerEmail: string,
  now: string,
  maxActive: number
): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE tokens SET revoked_at = ?1
        WHERE kind = 'session'
          AND owner_email = ?2
          AND revoked_at IS NULL
          AND expires_at > ?1
          AND id NOT IN (
            SELECT id FROM tokens
             WHERE kind = 'session'
               AND owner_email = ?2
               AND revoked_at IS NULL
               AND expires_at > ?1
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?3
          )`
    )
    .bind(now, ownerEmail, maxActive);

/** 期限を before より前に過ぎた管理セッションの行を消す（直近レート制限窓の行は残す）。 */
export const deleteStaleSessionsStatement = (
  db: D1Database,
  before: string,
  windowStart: string
): D1PreparedStatement =>
  db
    .prepare(
      "DELETE FROM tokens WHERE kind = 'session' AND expires_at < ?1 AND created_at <= ?2"
    )
    .bind(before, windowStart);

/** 失効・期限切れの管理セッション行を同一メールあたり上限件数までに抑える（直近レート制限窓の行は残す）。 */
export const pruneExcessInactiveSessionsStatement = (
  db: D1Database,
  ownerEmail: string,
  now: string,
  windowStart: string,
  maxRetained: number
): D1PreparedStatement =>
  db
    .prepare(
      `DELETE FROM tokens
        WHERE kind = 'session'
          AND owner_email = ?1
          AND (revoked_at IS NOT NULL OR expires_at <= ?2)
          AND created_at <= ?3
          AND id NOT IN (
            SELECT id FROM tokens
             WHERE kind = 'session' AND owner_email = ?1
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?4
          )`
    )
    .bind(ownerEmail, now, windowStart, maxRetained);

/** 管理セッションの監査ログ（session.issue / session.revoke）を保持期間と最大件数で上限管理する。 */
export const pruneSessionAuditStatement = (
  db: D1Database,
  retainAfter: string,
  maxRows: number
): D1PreparedStatement =>
  db
    .prepare(
      `DELETE FROM audit_log
        WHERE action IN ('session.issue', 'session.revoke')
          AND (
            at < ?1
            OR id <= COALESCE(
              (SELECT id FROM audit_log
                WHERE action IN ('session.issue', 'session.revoke')
                ORDER BY id DESC
                LIMIT 1 OFFSET ?2),
              0
            )
          )`
    )
    .bind(retainAfter, maxRows);

export const findTokenById = (db: D1Database, id: string) =>
  d1(
    "tokens.findById",
    async () =>
      await db
        .prepare(`SELECT ${TOKEN_COLUMNS} FROM tokens WHERE id = ?`)
        .bind(id)
        .first<TokenRow>()
  );

export const revokeTokenStatement = (
  db: D1Database,
  id: string,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      "UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    )
    .bind(at, id);

// --- sites ---------------------------------------------------------------

export const findSite = (db: D1Database, name: string) =>
  d1(
    "sites.find",
    async () =>
      await db
        .prepare(`SELECT ${SITE_COLUMNS} FROM sites WHERE name = ?`)
        .bind(name)
        .first<SiteRow>()
  );

export const listSites = (db: D1Database) =>
  d1(
    "sites.list",
    async () =>
      await db
        .prepare(`SELECT ${SITE_COLUMNS} FROM sites ORDER BY name`)
        .all<SiteRow>()
  ).pipe(Effect.map((result) => result.results));

/** 既にあれば何もしない（作られたかは meta.changes で分かる）。 */
export const insertSiteStatement = (
  db: D1Database,
  site: Pick<SiteRow, "name" | "ownerEmail" | "visibility">,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (name) DO NOTHING`
    )
    .bind(site.name, site.visibility, site.ownerEmail, at, at);

export const setPublicationStatement = (
  db: D1Database,
  site: string,
  from: string | null,
  until: string | null,
  at: string
) =>
  db
    .prepare(
      "UPDATE sites SET publish_from = ?, publish_until = ?, updated_at = ? WHERE name = ?"
    )
    .bind(from, until, at, site);

export const setVisibilityStatement = (
  db: D1Database,
  site: string,
  visibility: Visibility,
  at: string
): D1PreparedStatement =>
  db
    .prepare("UPDATE sites SET visibility = ?, updated_at = ? WHERE name = ?")
    .bind(visibility, at, site);

/**
 * 現行ポインタを付け替える。認可したサイトの代（incarnation）と一致し、削除中でなく、
 * 付け替え先がその代の ready リビジョンのときだけ効く（保持数を超えて消している最中の
 * リビジョンや、消して作り直した別の代へ切り替えない）。
 */
export const setCurrentRevisionStatement = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE sites SET current_revision = ?1, updated_at = ?2
        WHERE name = ?3 AND created_at = ?4 AND deleting_at IS NULL
          AND EXISTS (SELECT 1 FROM revisions
                       WHERE site = ?3 AND number = ?1 AND status = 'ready'
                         AND (incarnation = ?4 OR incarnation IS NULL))`
    )
    .bind(revision, at, site, incarnation);

/**
 * 保持数（keep）を超えた古い ready リビジョンと、掃除待ちの failed リビジョンを片付け対象として
 * 番号と代を返す（スナップショットはこのあと消す）。keep が null（無制限）のときは failed のみ対象。
 * failed にした時点で、プレビューもロールバックもできなくなる（配信 Worker は ready だけを返す）。
 */
export const retireRevisions = (
  db: D1Database,
  site: string,
  incarnation: string,
  keep: number | null
) =>
  d1(
    "revisions.retire",
    async () =>
      await (
        keep === null
          ? db
              .prepare(
                `UPDATE revisions SET status = 'failed'
                WHERE site = ?1 AND status = 'failed'
                  AND (incarnation = ?2 OR incarnation IS NULL)
                  AND number IS NOT (SELECT current_revision FROM sites WHERE name = ?1 AND created_at = ?2)
                  AND EXISTS (SELECT 1 FROM sites
                               WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NULL)
               RETURNING number, incarnation`
              )
              .bind(site, incarnation)
          : db
              .prepare(
                `UPDATE revisions SET status = 'failed'
                WHERE site = ?1
                  AND (incarnation = ?3 OR incarnation IS NULL)
                  AND (
                    status = 'failed'
                    OR (
                      status = 'ready'
                      AND number < (SELECT number FROM revisions
                                     WHERE site = ?1 AND status = 'ready'
                                       AND (incarnation = ?3 OR incarnation IS NULL)
                                     ORDER BY number DESC LIMIT 1 OFFSET ?2)
                    )
                  )
                  AND number IS NOT (SELECT current_revision FROM sites WHERE name = ?1 AND created_at = ?3)
                  AND EXISTS (SELECT 1 FROM sites
                               WHERE name = ?1 AND created_at = ?3 AND deleting_at IS NULL)
               RETURNING number, incarnation`
              )
              .bind(site, keep - 1, incarnation)
      ).all<RetiredRevision>()
  ).pipe(Effect.map((result) => result.results));

/**
 * 片付けの途中で、そのリビジョンがまだ片付けの対象か（failed のまま、サイトが削除中でも
 * 作り直されてもいない）。消して同じ名前で作り直したサイトの同じ番号のスナップショットを消さないため。
 */
export const isRetiredRevision = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number
) =>
  d1(
    "revisions.isRetired",
    async () =>
      await db
        .prepare(
          `SELECT 1 AS retired FROM revisions
            WHERE site = ?1 AND number = ?2 AND status = 'failed'
              AND (incarnation = ?3 OR incarnation IS NULL)
              AND EXISTS (SELECT 1 FROM sites
                           WHERE name = ?1 AND created_at = ?3 AND deleting_at IS NULL)`
        )
        .bind(site, revision, incarnation)
        .first<{ retired: number }>()
  ).pipe(Effect.map((row) => row !== null));

/** スナップショットを消し終えたリビジョンの行を消す（同じ代の failed のものだけ）。 */
export const deleteRetiredRevisionStatement = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number
): D1PreparedStatement =>
  db
    .prepare(
      `DELETE FROM revisions
        WHERE site = ?1 AND number = ?2 AND status = 'failed'
          AND (incarnation = ?3 OR incarnation IS NULL)
          AND EXISTS (SELECT 1 FROM sites
                       WHERE name = ?1 AND created_at = ?3 AND deleting_at IS NULL)`
    )
    .bind(site, revision, incarnation);

// --- revisions -----------------------------------------------------------

/**
 * 次のリビジョン番号を採番して uploading で確保する。
 * 単一文で MAX+1 を取るので、同時デプロイでも番号は重複しない
 * （競合した側は主キー違反で失敗する）。認可したサイトの代（incarnation）と一致し、
 * 削除中でないときだけ確保し、そうでなければ null を返す。
 */
export const allocateRevision = (
  db: D1Database,
  site: string,
  incarnation: string,
  tokenId: string,
  at: string
) =>
  d1(
    "revisions.allocate",
    async () =>
      await db
        .prepare(
          `INSERT INTO revisions (site, number, status, token_id, created_at, incarnation)
         SELECT ?1, next, 'uploading', ?2, ?3, ?4
           FROM (SELECT COALESCE(MAX(number), 0) + 1 AS next
                   FROM revisions WHERE site = ?1)
          WHERE EXISTS (SELECT 1 FROM sites
                         WHERE name = ?1 AND created_at = ?4 AND deleting_at IS NULL)
         RETURNING number`
        )
        .bind(site, tokenId, at, incarnation)
        .first<{ number: number }>()
  ).pipe(Effect.map((row) => row?.number ?? null));

export const finishRevisionStatement = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number,
  result: Pick<RevisionRow, "fileCount" | "status" | "totalBytes">
): D1PreparedStatement =>
  db
    .prepare(
      // 認可した代が削除中でなく、同じ代で確保した uploading の行だけを仕上げる。
      `UPDATE revisions SET status = ?1, file_count = ?2, total_bytes = ?3
        WHERE site = ?4 AND number = ?5 AND status = 'uploading'
          AND incarnation = ?6
          AND EXISTS (SELECT 1 FROM sites
                       WHERE name = ?4 AND created_at = ?6 AND deleting_at IS NULL)`
    )
    .bind(
      result.status,
      result.fileCount,
      result.totalBytes,
      site,
      revision,
      incarnation
    );

/**
 * 仕上げられなかったリビジョンを failed にする（同じ代の削除中でも効くが、
 * 作り直された別の代のリビジョンは絶対に触らない）。
 */
export const abandonRevisionStatement = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number
): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE revisions SET status = 'failed', file_count = 0, total_bytes = 0
        WHERE site = ?1 AND number = ?2 AND status = 'uploading'
          AND incarnation = ?3
          AND EXISTS (SELECT 1 FROM sites WHERE name = ?1 AND created_at = ?3)`
    )
    .bind(site, revision, incarnation);

export const findRevision = (
  db: D1Database,
  site: string,
  incarnation: string,
  revision: number
) =>
  d1(
    "revisions.find",
    async () =>
      await db
        .prepare(
          `SELECT ${REVISION_COLUMNS} FROM revisions
            WHERE site = ?1 AND number = ?2
              AND (incarnation = ?3 OR incarnation IS NULL)
              AND EXISTS (SELECT 1 FROM sites
                           WHERE name = ?1 AND created_at = ?3 AND deleting_at IS NULL)`
        )
        .bind(site, revision, incarnation)
        .first<RevisionRow>()
  );

/** before より前で最新の ready リビジョン（ロールバック先の既定）。 */
export const findPreviousReadyRevision = (
  db: D1Database,
  site: string,
  incarnation: string,
  before: number
) =>
  d1(
    "revisions.findPreviousReady",
    async () =>
      await db
        .prepare(
          `SELECT ${REVISION_COLUMNS} FROM revisions
          WHERE site = ?1 AND number < ?2 AND status = 'ready'
            AND (incarnation = ?3 OR incarnation IS NULL)
            AND EXISTS (SELECT 1 FROM sites
                         WHERE name = ?1 AND created_at = ?3 AND deleting_at IS NULL)
          ORDER BY number DESC LIMIT 1`
        )
        .bind(site, before, incarnation)
        .first<RevisionRow>()
  );

export const listRevisions = (db: D1Database, site: string) =>
  allBySite<RevisionRow>(
    db,
    "revisions.list",
    `SELECT ${REVISION_COLUMNS} FROM revisions WHERE site = ? ORDER BY number DESC`,
    site
  );

// --- invitations ---------------------------------------------------------

interface SiteWithInvitationRow extends SiteRow {
  readonly invitedRole: Role | null;
}

/** サイトと指定メールのサイト単位招待ロールを 1 文で原子的に読む。サイトが無ければ null。 */
export const findSiteWithInvitationRole = (
  db: D1Database,
  site: string,
  email: string | null
) =>
  d1(
    "sites.findWithInvitation",
    async () =>
      await db
        .prepare(
          `SELECT s.name, s.visibility, s.publish_from AS publishFrom, s.publish_until AS publishUntil, s.owner_email AS ownerEmail,
                  s.current_revision AS currentRevision, s.created_at AS createdAt,
                  s.updated_at AS updatedAt, s.deleting_at AS deletingAt,
                  i.role AS invitedRole
             FROM sites AS s
             LEFT JOIN site_invitations AS i
               ON i.site = s.name AND i.email = ?2
            WHERE s.name = ?1`
        )
        .bind(site, email)
        .first<SiteWithInvitationRow>()
  );

/** email に editor 招待があるサイト名の一覧。 */
export const listEditableSiteNames = (db: D1Database, email: string) =>
  d1(
    "invitations.listEditable",
    async () =>
      await db
        .prepare(
          "SELECT site FROM site_invitations WHERE email = ? AND role = 'editor'"
        )
        .bind(email)
        .all<{ site: string }>()
  ).pipe(Effect.map((result) => result.results.map((row) => row.site)));

/** サイト単位とパス単位の招待をまとめて（サイト単位が先、パス・メールアドレス順）。 */
export const listInvitations = (db: D1Database, site: string) =>
  allBySite<InvitationRow>(
    db,
    "invitations.list",
    `SELECT * FROM (
       SELECT email, role, NULL AS path, created_at AS createdAt
         FROM site_invitations WHERE site = ?1
       UNION ALL
       SELECT email, role, path_prefix AS path, created_at AS createdAt
         FROM site_path_invitations WHERE site = ?1
     ) ORDER BY path IS NOT NULL, path, email`,
    site
  );

export const upsertInvitationStatement = (
  db: D1Database,
  site: string,
  invitation: Pick<InvitationRow, "email" | "role">,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO site_invitations (site, email, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (site, email) DO UPDATE SET role = excluded.role`
    )
    .bind(site, invitation.email, invitation.role, at);

export const deleteInvitationStatement = (
  db: D1Database,
  site: string,
  email: string
): D1PreparedStatement =>
  db
    .prepare("DELETE FROM site_invitations WHERE site = ? AND email = ?")
    .bind(site, email);

/**
 * パス単位の招待を入れる（既にあればロールを変える）。パス規則が無ければ何もしない
 * （meta.changes が 0。確かめてから入れるまでの間に規則が外されても外部キーの違反にしない）。
 */
export const upsertPathInvitationStatement = (
  db: D1Database,
  site: string,
  invitation: {
    readonly path: string;
    readonly email: string;
    readonly role: Role;
  },
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO site_path_invitations (site, path_prefix, email, role, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE EXISTS (SELECT 1 FROM site_path_rules WHERE site = ?1 AND path_prefix = ?2)
       ON CONFLICT (site, path_prefix, email) DO UPDATE SET role = excluded.role`
    )
    .bind(site, invitation.path, invitation.email, invitation.role, at);

export const deletePathInvitationStatement = (
  db: D1Database,
  site: string,
  path: string,
  email: string
): D1PreparedStatement =>
  db
    .prepare(
      "DELETE FROM site_path_invitations WHERE site = ? AND path_prefix = ? AND email = ?"
    )
    .bind(site, path, email);

/** パス規則を外すときに、その規則の招待も消す（規則を消す文より先に流す）。 */
export const deletePathInvitationsOfRuleStatement = (
  db: D1Database,
  site: string,
  path: string
): D1PreparedStatement =>
  db
    .prepare(
      "DELETE FROM site_path_invitations WHERE site = ? AND path_prefix = ?"
    )
    .bind(site, path);

// --- path rules ----------------------------------------------------------

/** パス規則（完全一致）。無ければ null。created_at は規則の代（招待リンクが対象の消失を見分けるのに使う）。 */
export const findPathRule = (db: D1Database, site: string, path: string) =>
  d1(
    "pathRules.find",
    async () =>
      await db
        .prepare(
          `SELECT path_prefix AS pathPrefix, visibility, created_at AS createdAt
             FROM site_path_rules WHERE site = ? AND path_prefix = ?`
        )
        .bind(site, path)
        .first<PathRuleRow>()
  );

export const listPathRules = (db: D1Database, site: string) =>
  allBySite<PathRuleRow>(
    db,
    "pathRules.list",
    `SELECT path_prefix AS pathPrefix, visibility, created_at AS createdAt
           FROM site_path_rules WHERE site = ? ORDER BY path_prefix`,
    site
  );

export const upsertPathRuleStatement = (
  db: D1Database,
  site: string,
  rule: Pick<PathRuleRow, "pathPrefix" | "visibility">,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO site_path_rules (site, path_prefix, visibility, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (site, path_prefix) DO UPDATE SET visibility = excluded.visibility`
    )
    .bind(site, rule.pathPrefix, rule.visibility, at);

export const deletePathRuleStatement = (
  db: D1Database,
  site: string,
  pathPrefix: string
): D1PreparedStatement =>
  db
    .prepare("DELETE FROM site_path_rules WHERE site = ? AND path_prefix = ?")
    .bind(site, pathPrefix);

// --- site deletion -------------------------------------------------------

/** 削除を始める（同じ代に削除中の印を立てる）。すでに削除中や別代なら何もしない（meta.changes が 0）。 */
export const markDeletingStatement = (
  db: D1Database,
  site: string,
  incarnation: string,
  at: string
): D1PreparedStatement =>
  db
    .prepare(
      `UPDATE sites SET deleting_at = ?1, updated_at = ?2
        WHERE name = ?3 AND created_at = ?4 AND deleting_at IS NULL`
    )
    .bind(at, at, site, incarnation);

/** since より後に確保された同じ代の uploading のリビジョンの数（進行中のデプロイ）。 */
export const countLiveUploads = (
  db: D1Database,
  site: string,
  incarnation: string,
  since: string
) =>
  d1(
    "revisions.countUploading",
    async () =>
      await db
        .prepare(
          `SELECT COUNT(*) AS count FROM revisions
            WHERE site = ?1 AND status = 'uploading' AND created_at > ?2
              AND (incarnation = ?3 OR incarnation IS NULL)
              AND EXISTS (SELECT 1 FROM sites WHERE name = ?1 AND created_at = ?3)`
        )
        .bind(site, since, incarnation)
        .first<{ count: number }>()
  ).pipe(Effect.map((row) => row?.count ?? 0));

/** サイトにぶら下がる表（子から順に消す）。監査ログは残す。 */
const SITE_CHILD_TABLES = [
  "db_documents",
  "db_subscriptions",
  "site_files",
  "profiles",
  "site_invitations",
  "site_path_invitations",
  "site_path_rules",
  "revisions",
] as const;

const IS_DELETING =
  "EXISTS (SELECT 1 FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NOT NULL)";

/** 対象の代がまだ削除中の状態か（別代に作り直されていれば false）。 */
export const isDeletingIncarnation = (
  db: D1Database,
  site: string,
  incarnation: string
) =>
  d1(
    "sites.isDeleting",
    async () =>
      await db
        .prepare(
          "SELECT 1 AS deleting FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NOT NULL"
        )
        .bind(site, incarnation)
        .first<{ deleting: number }>()
  ).pipe(Effect.map((row) => row !== null));

/**
 * 削除中のサイトの D1 の行をすべて消す文（1 つの batch で流す）。対象の代が削除中でなければ何も消さない。
 * 外部キーの ON DELETE CASCADE に頼らず、子の表も明示的に消す。
 */
export const purgeSiteStatements = (
  db: D1Database,
  site: string,
  incarnation: string
): D1PreparedStatement[] => [
  ...SITE_CHILD_TABLES.map((table) =>
    db
      .prepare(`DELETE FROM ${table} WHERE site = ?1 AND ${IS_DELETING}`)
      .bind(site, incarnation)
  ),
  db
    .prepare(
      "DELETE FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NOT NULL"
    )
    .bind(site, incarnation),
];
