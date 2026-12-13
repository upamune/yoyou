/**
 * 配信に必要な D1 の読み取り（スキーマは workers/api/migrations）。
 * 配信 Worker は通常の配信では D1 を読むだけで、書き込みは招待リンクの参加（join.ts）と
 * サイトログインの認可コード消費・セッション失効（site-auth.ts）に限る。
 */
import { Data, Effect, Schema } from "effect";
import { flow } from "effect/Function";

import type { PathInvitation, PathRule, Role, Visibility } from "./acl.ts";

/** D1 / R2 の呼び出し失敗。詳細はログにだけ出す。 */
class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export const storage = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise(run).pipe(
    Effect.mapError((cause) => new StorageError({ cause, operation }))
  );

/** あるメールアドレスの招待（サイト単位のロールと、パス単位の招待）。 */
export interface Invitations {
  readonly role: Role | null;
  readonly paths: readonly PathInvitation[];
}

/** 先に引いておいた招待（loadSite に渡した候補のメールアドレスと、その招待）。 */
interface PrefetchedInvitation extends Invitations {
  readonly email: string;
}

export interface SiteRecord {
  readonly publishFrom: string | null;
  readonly publishUntil: string | null;
  readonly visibility: Visibility;
  readonly ownerEmail: string | null;
  /** 現行ポインタ（D1 が正）。 */
  readonly currentRevision: number | null;
  /**
   * サイトの代（sites.created_at）。消して同じ名前で作り直したサイトはリビジョン番号が 1 から
   * やり直しになるので、エッジキャッシュのキーに入れて前のサイトの中身と混ぜない。
   */
  readonly incarnation: string;
  /** 現行リビジョンに記録されたサイトの代（移行前の行は null）。 */
  readonly currentRevisionIncarnation: string | null;
  readonly pathRules: readonly PathRule[];
  /** プレビュー要求時のみ: そのリビジョンが ready か。 */
  readonly previewReady: boolean;
  /** プレビュー要求時のみ: そのリビジョンに記録されたサイトの代（移行前の行は null）。 */
  readonly previewRevisionIncarnation: string | null;
  /** 候補のメールアドレスを渡したときだけ。検証したメールアドレスと一致したときだけ使う。 */
  readonly invitation: PrefetchedInvitation | null;
}

const VisibilitySchema = Schema.Literals(["public", "invited", "private"]);

/** D1 の行も形を確かめてから使う（CHECK 制約と食い違ったら StorageError）。 */
const SiteRows = Schema.Array(
  Schema.Struct({
    currentRevision: Schema.NullOr(Schema.Int),
    currentRevisionIncarnation: Schema.NullOr(Schema.String),
    incarnation: Schema.String,
    ownerEmail: Schema.NullOr(Schema.String),
    publishFrom: Schema.NullOr(Schema.String),
    publishUntil: Schema.NullOr(Schema.String),
    visibility: VisibilitySchema,
  })
);

const PreviewRows = Schema.Array(
  Schema.Struct({
    revisionIncarnation: Schema.NullOr(Schema.String),
  })
);

const PathRuleRows = Schema.Array(
  Schema.Struct({ pathPrefix: Schema.String, visibility: VisibilitySchema })
);

export const RoleLiteral = Schema.Literals(["viewer", "editor"]);

const RoleRows = Schema.Array(Schema.Struct({ role: RoleLiteral }));

const PathInvitationRows = Schema.Array(
  Schema.Struct({ pathPrefix: Schema.String, role: RoleLiteral })
);

export const decodeRows = <S extends Schema.Decoder<unknown>>(
  schema: S,
  operation: string
) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError((cause) => new StorageError({ cause, operation }))
  );

const INVITATION_SQL =
  "SELECT role FROM site_invitations WHERE site = ? AND email = ?";

const PATH_INVITATION_SQL = `SELECT path_prefix AS pathPrefix, role
  FROM site_path_invitations WHERE site = ? AND email = ?`;

export interface LoadSiteOptions {
  /** プレビュー（/rev/<n>/）のリビジョン。現行の表示なら null（その文は流さない）。 */
  readonly previewRevision: number | null;
  /**
   * 招待を一緒に引いておくメールアドレス（検証前の JWT から読んだ候補。peekViewerEmail）。
   * 招待の照会を別の往復にしないため。null なら引かない。
   */
  readonly candidateEmail: string | null;
}

/** 値があるときだけ文を足す。 */
const optionalStatement = <A>(
  value: A | null,
  build: (value: A) => D1PreparedStatement
): D1PreparedStatement[] => (value === null ? [] : [build(value)]);

/** サイト単位とパス単位の招待を引く 2 文（結果は decodeInvitations で読む）。 */
export const invitationStatements = (
  db: D1Database,
  site: string,
  email: string
): D1PreparedStatement[] => [
  db.prepare(INVITATION_SQL).bind(site, email),
  db.prepare(PATH_INVITATION_SQL).bind(site, email),
];

/** loadSite の batch に入れる文（サイト・パス規則は必ず、プレビュー・招待は必要なときだけ）。 */
const siteStatements = (
  db: D1Database,
  site: string,
  options: LoadSiteOptions
) => ({
  invitation:
    options.candidateEmail === null
      ? []
      : invitationStatements(db, site, options.candidateEmail),
  preview: optionalStatement(options.previewRevision, (revision) =>
    db
      .prepare(
        `SELECT incarnation AS revisionIncarnation FROM revisions
          WHERE site = ? AND number = ? AND status = 'ready'`
      )
      .bind(site, revision)
  ),
  rules: db
    .prepare(
      `SELECT path_prefix AS pathPrefix, visibility
         FROM site_path_rules WHERE site = ?`
    )
    .bind(site),
  site: db
    .prepare(
      `SELECT s.visibility, s.publish_from AS publishFrom, s.publish_until AS publishUntil, s.owner_email AS ownerEmail,
              s.current_revision AS currentRevision, s.created_at AS incarnation,
              r.incarnation AS currentRevisionIncarnation
         FROM sites AS s
         LEFT JOIN revisions AS r
           ON r.site = s.name AND r.number = s.current_revision
        WHERE s.name = ? AND s.deleting_at IS NULL`
    )
    .bind(site),
});

/** batch の 1 文の行（無ければ空）。 */
const rowsOf = (result: D1Result | undefined): unknown[] =>
  result?.results ?? [];

/** 招待の 2 文（サイト単位・パス単位）の結果。引かなかったなら null。 */
const invitationResults = (
  results: readonly D1Result[]
): InvitationResults | null => {
  const [site, paths] = results;

  return site === undefined
    ? null
    : { paths: rowsOf(paths), site: rowsOf(site) };
};

/** batch の結果を文の並び（サイト, パス規則, プレビュー?, 招待（サイト・パス）?）に沿って取り出す。 */
const runSiteBatch = async (
  db: D1Database,
  statements: ReturnType<typeof siteStatements>
) => {
  const results = await db.batch([
    statements.site,
    statements.rules,
    ...statements.preview,
    ...statements.invitation,
  ]);

  const [siteResult, rulesResult, ...rest] = results;
  const previews = rest.slice(0, statements.preview.length);

  return {
    invitations: invitationResults(rest.slice(statements.preview.length)),
    previews: previews.flatMap(rowsOf),
    rules: rowsOf(rulesResult),
    sites: rowsOf(siteResult),
  };
};

interface InvitationResults {
  readonly site: unknown[];
  readonly paths: unknown[];
}

export const decodeInvitations = (
  results: InvitationResults,
  operation: string
): Effect.Effect<Invitations, StorageError> =>
  Effect.all({
    paths: decodeRows(PathInvitationRows, operation)(results.paths),
    site: decodeRows(RoleRows, operation)(results.site),
  }).pipe(
    Effect.map(({ paths, site }) => ({ paths, role: site[0]?.role ?? null }))
  );

/**
 * サイト・パス規則と、必要なら（プレビューの）リビジョンの状態・候補の招待を 1 往復で読む。
 * サイトが無ければ null。削除中（管理 API の DELETE が掃除している最中）のサイトも無いものとして扱う。
 */
export const loadSite = (
  db: D1Database,
  site: string,
  options: LoadSiteOptions
) =>
  storage(
    "site.load",
    async () => await runSiteBatch(db, siteStatements(db, site, options))
  ).pipe(
    Effect.flatMap((result) =>
      Effect.all({
        invitations:
          result.invitations === null
            ? Effect.succeed(null)
            : decodeInvitations(result.invitations, "site.load"),
        previews: decodeRows(PreviewRows, "site.load")(result.previews),
        rules: decodeRows(PathRuleRows, "site.load")(result.rules),
        sites: decodeRows(SiteRows, "site.load")(result.sites),
      }).pipe(
        Effect.map(
          ({ invitations, previews, rules, sites }): SiteRecord | null => {
            const [row] = sites;
            const [preview] = previews;
            const email = options.candidateEmail;

            return row === undefined
              ? null
              : {
                  ...row,
                  invitation:
                    email === null || invitations === null
                      ? null
                      : { email, ...invitations },
                  pathRules: rules,
                  previewReady: preview !== undefined,
                  previewRevisionIncarnation:
                    preview?.revisionIncarnation ?? null,
                };
          }
        )
      )
    )
  );

/** email（正規化済み）のこのサイトでの招待（サイト単位のロールとパス単位の招待）。1 往復。 */
export const findInvitations = (db: D1Database, site: string, email: string) =>
  storage(
    "invitation.find",
    async () => await db.batch(invitationStatements(db, site, email))
  ).pipe(
    Effect.flatMap(([siteResult, pathResult]) =>
      decodeInvitations(
        { paths: pathResult?.results ?? [], site: siteResult?.results ?? [] },
        "invitation.find"
      )
    )
  );
