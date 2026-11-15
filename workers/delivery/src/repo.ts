/**
 * 配信に必要な D1 の読み取り（スキーマは workers/api/migrations）。
 * 配信 Worker は D1 を読むだけで、書き込みは管理 API に限る。
 */
import { Data, Effect, Schema } from "effect";
import { flow } from "effect/Function";

import type { PathRule, Role, Visibility } from "./acl";

/** D1 / R2 の呼び出し失敗。詳細はログにだけ出す。 */
class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export const storage = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise(run).pipe(
    Effect.mapError((cause) => new StorageError({ cause, operation }))
  );

/** 先に引いておいた招待（loadSite に渡した候補のメールアドレスと、そのロール）。 */
interface PrefetchedInvitation {
  readonly email: string;
  readonly role: Role | null;
}

export interface SiteRecord {
  readonly visibility: Visibility;
  readonly ownerEmail: string | null;
  /** 現行ポインタ（D1 が正）。 */
  readonly currentRevision: number | null;
  /**
   * サイトの代（sites.created_at）。消して同じ名前で作り直したサイトはリビジョン番号が 1 から
   * やり直しになるので、エッジキャッシュのキーに入れて前のサイトの中身と混ぜない。
   */
  readonly incarnation: string;
  readonly pathRules: readonly PathRule[];
  /** プレビュー要求時のみ: そのリビジョンが ready か。 */
  readonly previewReady: boolean;
  /** 候補のメールアドレスを渡したときだけ。検証したメールアドレスと一致したときだけ使う。 */
  readonly invitation: PrefetchedInvitation | null;
}

const VisibilitySchema = Schema.Literals(["public", "invited", "private"]);

/** D1 の行も形を確かめてから使う（CHECK 制約と食い違ったら StorageError）。 */
const SiteRows = Schema.Array(
  Schema.Struct({
    currentRevision: Schema.NullOr(Schema.Int),
    incarnation: Schema.String,
    ownerEmail: Schema.NullOr(Schema.String),
    visibility: VisibilitySchema,
  })
);

const PathRuleRows = Schema.Array(
  Schema.Struct({ pathPrefix: Schema.String, visibility: VisibilitySchema })
);

const RoleRows = Schema.Array(
  Schema.Struct({ role: Schema.Literals(["viewer", "editor"]) })
);

const decodeRows = <S extends Schema.Decoder<unknown>>(
  schema: S,
  operation: string
) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError((cause) => new StorageError({ cause, operation }))
  );

const INVITATION_SQL =
  "SELECT role FROM site_invitations WHERE site = ? AND email = ?";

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

/** loadSite の batch に入れる文（サイト・パス規則は必ず、プレビュー・招待は必要なときだけ）。 */
const siteStatements = (
  db: D1Database,
  site: string,
  options: LoadSiteOptions
) => ({
  invitation: optionalStatement(options.candidateEmail, (email) =>
    db.prepare(INVITATION_SQL).bind(site, email)
  ),
  preview: optionalStatement(options.previewRevision, (revision) =>
    db
      .prepare(
        `SELECT 1 AS ready FROM revisions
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
      `SELECT visibility, owner_email AS ownerEmail,
              current_revision AS currentRevision, created_at AS incarnation
         FROM sites WHERE name = ? AND deleting_at IS NULL`
    )
    .bind(site),
});

/** batch の結果を文の並び（サイト, パス規則, プレビュー?, 招待?）に沿って取り出す。 */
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
  const [previewResult] = rest.slice(0, statements.preview.length);
  const [invitationResult] = rest.slice(statements.preview.length);

  return {
    invitations:
      statements.invitation.length === 0
        ? null
        : (invitationResult?.results ?? []),
    previewReady: (previewResult?.results.length ?? 0) > 0,
    rules: rulesResult?.results ?? [],
    sites: siteResult?.results ?? [],
  };
};

const decodeInvitations = (rows: unknown[] | null) =>
  rows === null
    ? Effect.succeed(null)
    : decodeRows(RoleRows, "site.load")(rows);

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
        invitations: decodeInvitations(result.invitations),
        rules: decodeRows(PathRuleRows, "site.load")(result.rules),
        sites: decodeRows(SiteRows, "site.load")(result.sites),
      }).pipe(
        Effect.map(({ invitations, rules, sites }): SiteRecord | null => {
          const [row] = sites;
          const email = options.candidateEmail;

          return row === undefined
            ? null
            : {
                ...row,
                invitation:
                  email === null || invitations === null
                    ? null
                    : { email, role: invitations[0]?.role ?? null },
                pathRules: rules,
                previewReady: result.previewReady,
              };
        })
      )
    )
  );

/** email（正規化済み）のこのサイトでの招待ロール。無ければ null。 */
export const findInvitationRole = (
  db: D1Database,
  site: string,
  email: string
) =>
  storage(
    "invitation.find",
    async () => await db.prepare(INVITATION_SQL).bind(site, email).all()
  ).pipe(
    Effect.flatMap((result) =>
      decodeRows(RoleRows, "invitation.find")(result.results)
    ),
    Effect.map(([row]) => row?.role ?? null)
  );
