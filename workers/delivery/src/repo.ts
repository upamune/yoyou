/**
 * 配信に必要な D1 の読み取り（スキーマは workers/api/migrations）。
 * 配信 Worker は D1 を読むだけで、書き込みは管理 API に限る。
 */
import { Data, Effect, Schema } from "effect";
import { flow } from "effect/Function";

import type { PathRule, Visibility } from "./acl";

/** D1 / R2 の呼び出し失敗。詳細はログにだけ出す。 */
class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export const storage = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise(run).pipe(
    Effect.mapError((cause) => new StorageError({ cause, operation }))
  );

export interface SiteRecord {
  readonly visibility: Visibility;
  readonly ownerEmail: string | null;
  /** 現行ポインタ（D1 が正）。 */
  readonly currentRevision: number | null;
  readonly pathRules: readonly PathRule[];
  /** プレビュー要求時のみ: そのリビジョンが ready か。 */
  readonly previewReady: boolean;
}

const VisibilitySchema = Schema.Literals(["public", "invited", "private"]);

/** D1 の行も形を確かめてから使う（CHECK 制約と食い違ったら StorageError）。 */
const SiteRows = Schema.Array(
  Schema.Struct({
    currentRevision: Schema.NullOr(Schema.Int),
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

/**
 * サイト・パス規則・（プレビューなら）リビジョンの状態を 1 往復で読む。
 * サイトが無ければ null。削除中（管理 API の DELETE が掃除している最中）のサイトも無いものとして扱う。
 */
export const loadSite = (
  db: D1Database,
  site: string,
  previewRevision: number | null
) =>
  storage("site.load", async () => {
    const [siteResult, rulesResult, revisionResult] = await db.batch([
      db
        .prepare(
          `SELECT visibility, owner_email AS ownerEmail,
                  current_revision AS currentRevision
             FROM sites WHERE name = ? AND deleting_at IS NULL`
        )
        .bind(site),
      db
        .prepare(
          `SELECT path_prefix AS pathPrefix, visibility
             FROM site_path_rules WHERE site = ?`
        )
        .bind(site),
      db
        .prepare(
          `SELECT 1 AS ready FROM revisions
            WHERE site = ? AND number = ? AND status = 'ready'`
        )
        .bind(site, previewRevision ?? 0),
    ]);

    return {
      previewReady: (revisionResult?.results.length ?? 0) > 0,
      rules: rulesResult?.results ?? [],
      sites: siteResult?.results ?? [],
    };
  }).pipe(
    Effect.flatMap((result) =>
      Effect.all({
        rules: decodeRows(PathRuleRows, "site.load")(result.rules),
        sites: decodeRows(SiteRows, "site.load")(result.sites),
      }).pipe(
        Effect.map(({ rules, sites }): SiteRecord | null => {
          const [row] = sites;

          return row === undefined
            ? null
            : { ...row, pathRules: rules, previewReady: result.previewReady };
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
    async () =>
      await db
        .prepare(
          "SELECT role FROM site_invitations WHERE site = ? AND email = ?"
        )
        .bind(site, email)
        .all()
  ).pipe(
    Effect.flatMap((result) =>
      decodeRows(RoleRows, "invitation.find")(result.results)
    ),
    Effect.map(([row]) => row?.role ?? null)
  );
