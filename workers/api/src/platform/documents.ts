/**
 * Database API: D1 上のスキーマレスなドキュメント／コレクション（SPEC 1.3 / 2）。
 *
 * どの文もサイト名を条件に入れ、呼び出し元サイトの名前空間の外には触れない。
 * 読みはサイトを読める人なら誰でも、書きは同定できた閲覧者だけ（viewer.ts）。
 */
import { Effect, Schema } from "effect";

import {
  BadRequest,
  NotFound,
  PayloadTooLarge,
  StorageError,
} from "../errors.ts";
import { d1 } from "../repo.ts";
import { buildQuery, limitOf } from "./query.ts";
import type { Query } from "./query.ts";
import { randomId } from "./random.ts";
import {
  liveSiteSql,
  requireWrite,
  siteIsLive,
  siteNotFound,
} from "./viewer.ts";
import type { PlatformContext } from "./viewer.ts";

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export const CollectionName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(NAME_PATTERN, {
      message: "コレクション名は英数字・_・- で 64 文字まで",
    })
  )
);

export const DocumentId = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(ID_PATTERN, {
      message: "ドキュメント ID は英数字・_・- で 128 文字まで",
    })
  )
);

/** 文書の本体は JSON オブジェクト（配列やスカラーは不可）。 */
export const DocumentData = Schema.Record(Schema.String, Schema.Json);

type Data = typeof DocumentData.Type;

/**
 * 1 文書の上限（生リクエスト本文および JSON にしたときのバイト数）。一覧の上限件数と掛けても
 * Worker のメモリ（128MB）に収まるよう小さめにする。
 */
export const MAX_DOCUMENT_BYTES = 64 * 1024;

/** 1 サイトの文書数の上限。共有の D1 を 1 サイトで使い切らせない。 */
const MAX_DOCUMENTS_PER_SITE = 20_000;

interface DocumentRow {
  readonly id: string;
  readonly data: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface DocumentView {
  readonly id: string;
  readonly data: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const toView = (row: DocumentRow) =>
  Effect.try({
    catch: (cause) => new StorageError({ cause, operation: "documents.parse" }),
    try: (): DocumentView => ({
      createdAt: row.createdAt,
      data: JSON.parse(row.data),
      id: row.id,
      updatedAt: row.updatedAt,
    }),
  });

/** D1 に入っている文書の本体（JSON の文字列）を読む。 */
const decodeStoredData = (json: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(DocumentData))(json).pipe(
    Effect.mapError(
      (cause) => new StorageError({ cause, operation: "documents.parse" })
    )
  );

const serialize = (data: Data) => {
  const json = JSON.stringify(data);

  return new TextEncoder().encode(json).byteLength > MAX_DOCUMENT_BYTES
    ? Effect.fail(tooLarge())
    : Effect.succeed(json);
};

const documentNotFound = (collection: string, id: string) =>
  new NotFound({ message: `document ${collection}/${id} not found` });

const RETURNING =
  "RETURNING id, data, created_at AS createdAt, updated_at AS updatedAt";

const documentExists = (ctx: PlatformContext, collection: string, id: string) =>
  d1(
    "documents.exists",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT 1 AS found FROM db_documents
          WHERE site = ?1 AND collection = ?2 AND id = ?3
            AND ${liveSiteSql("?1", "?4")}`
      )
        .bind(ctx.access.site, collection, id, ctx.access.incarnation)
        .first<{ found: number }>()
  ).pipe(Effect.map((row) => row !== null));

const quotaExceeded = () =>
  new PayloadTooLarge({
    message: `サイトの文書数の上限（${MAX_DOCUMENTS_PER_SITE}）に達しました`,
  });

const rejectStaleOrQuota = (ctx: PlatformContext) =>
  siteIsLive(ctx.env.DB, ctx.access).pipe(
    Effect.flatMap((live) =>
      Effect.fail(live ? quotaExceeded() : siteNotFound())
    )
  );

const tooLarge = () =>
  new PayloadTooLarge({
    message: `ドキュメントは ${MAX_DOCUMENT_BYTES} バイトまで`,
  });

interface DocumentWrite {
  readonly operation: string;
  /**
   * ?1 site, ?2 collection, ?3 id, ?4 data（JSON）, ?5 now, ?6 書いた人, ?7 上限, ?8 incarnation
   * を参照する文。条件に合わなければ何も書かず、RETURNING が 0 行になる。
   */
  readonly sql: string;
  readonly limit: number;
  readonly collection: string;
  readonly id: string;
  readonly data: Data;
  /** 1 行も書かれなかったときの失敗。 */
  readonly rejected: Effect.Effect<
    never,
    NotFound | PayloadTooLarge | StorageError
  >;
}

/** 文書を書く文を実行して、書いた結果を返す。 */
const writeDocument = (ctx: PlatformContext, write: DocumentWrite) =>
  Effect.gen(function* run() {
    yield* requireWrite(ctx.access);

    const json = yield* serialize(write.data);

    const row = yield* d1(
      write.operation,
      async () =>
        await ctx.env.DB.prepare(`${write.sql} ${RETURNING}`)
          .bind(
            ctx.access.site,
            write.collection,
            write.id,
            json,
            ctx.now,
            ctx.access.email,
            write.limit,
            ctx.access.incarnation
          )
          .first<DocumentRow>()
    );

    return row === null ? yield* write.rejected : yield* toView(row);
  });

const LIVE_SITE_WRITE = liveSiteSql("?1", "?8");

/** 文書を足す INSERT。サイトの代が一致しなければ、または上限に達していれば何もしない。 */
const INSERT_DOCUMENT = `INSERT INTO db_documents
  (site, collection, id, data, created_at, updated_at, created_by, updated_by)
  SELECT ?1, ?2, ?3, ?4, ?5, ?5, ?6, ?6
  WHERE ${LIVE_SITE_WRITE}
    AND (SELECT COUNT(*) FROM db_documents WHERE site = ?1) < ?7`;

/** 新しい ID で文書を作る。 */
export const createDocument = (
  ctx: PlatformContext,
  collection: string,
  data: Data
) =>
  writeDocument(ctx, {
    collection,
    data,
    id: randomId(),
    limit: MAX_DOCUMENTS_PER_SITE,
    operation: "documents.create",
    rejected: rejectStaleOrQuota(ctx),
    sql: INSERT_DOCUMENT,
  });

export const getDocument = (
  ctx: PlatformContext,
  collection: string,
  id: string
) =>
  d1(
    "documents.get",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT id, data, created_at AS createdAt, updated_at AS updatedAt
           FROM db_documents
          WHERE site = ?1 AND collection = ?2 AND id = ?3
            AND ${liveSiteSql("?1", "?4")}`
      )
        .bind(ctx.access.site, collection, id, ctx.access.incarnation)
        .first<DocumentRow>()
  ).pipe(
    Effect.flatMap(
      (row): Effect.Effect<DocumentView, NotFound | StorageError> =>
        row === null
          ? Effect.fail(documentNotFound(collection, id))
          : toView(row)
    )
  );

/** 文書を丸ごと置き換える。無ければその ID で作る（作るときだけ文書数の上限を見る）。 */
export const setDocument = (
  ctx: PlatformContext,
  collection: string,
  id: string,
  data: Data
) =>
  writeDocument(ctx, {
    collection,
    data,
    id,
    limit: MAX_DOCUMENTS_PER_SITE,
    operation: "documents.set",
    rejected: rejectStaleOrQuota(ctx),
    sql: `INSERT INTO db_documents
      (site, collection, id, data, created_at, updated_at, created_by, updated_by)
      SELECT ?1, ?2, ?3, ?4, ?5, ?5, ?6, ?6
      WHERE ${LIVE_SITE_WRITE}
        AND (
          (SELECT COUNT(*) FROM db_documents WHERE site = ?1) < ?7
          OR EXISTS (SELECT 1 FROM db_documents WHERE site = ?1 AND collection = ?2 AND id = ?3)
        )
      ON CONFLICT (site, collection, id) DO UPDATE SET
        data = excluded.data, updated_at = excluded.updated_at,
        updated_by = excluded.updated_by`,
  });

/**
 * 文書の一部を更新する（JSON Merge Patch, RFC 7396）。null を入れたキーは消える。
 * D1 の json_patch で 1 文で適用するので、同時更新でも別のキーは失われない。
 * 適用後の大きさも上限で確かめる（小さなパッチを重ねて上限を超えさせない）。
 */
export const patchDocument = (
  ctx: PlatformContext,
  collection: string,
  id: string,
  patch: Data
) =>
  writeDocument(ctx, {
    collection,
    data: patch,
    id,
    limit: MAX_DOCUMENT_BYTES,
    operation: "documents.patch",
    rejected: documentExists(ctx, collection, id).pipe(
      Effect.flatMap((exists) =>
        Effect.fail(exists ? tooLarge() : documentNotFound(collection, id))
      )
    ),
    sql: `UPDATE db_documents
      SET data = json_patch(data, ?4), updated_at = ?5, updated_by = ?6
      WHERE site = ?1 AND collection = ?2 AND id = ?3
        AND ${LIVE_SITE_WRITE}
        AND length(CAST(json_patch(data, ?4) AS BLOB)) <= ?7`,
  });

/** 文書を消す。消える前の本体（購読の絞り込みの判定に使う）も返す。 */
export const deleteDocument = (
  ctx: PlatformContext,
  collection: string,
  id: string
) =>
  Effect.gen(function* remove() {
    yield* requireWrite(ctx.access);

    const row = yield* d1(
      "documents.delete",
      async () =>
        await ctx.env.DB.prepare(
          `DELETE FROM db_documents
            WHERE site = ?1 AND collection = ?2 AND id = ?3
              AND ${liveSiteSql("?1", "?4")}
           RETURNING data`
        )
          .bind(ctx.access.site, collection, id, ctx.access.incarnation)
          .first<{ data: string }>()
    );

    if (row === null) {
      return yield* documentNotFound(collection, id);
    }

    const data = yield* decodeStoredData(row.data);

    return { data, id };
  });

type QueryDocumentRow =
  | {
      readonly live: 0;
      readonly id: null;
      readonly data: null;
      readonly createdAt: null;
      readonly updatedAt: null;
    }
  | ({ readonly live: 1 } & DocumentRow);

/** コレクションの文書を条件・並び順・件数で探す。 */
export const queryDocuments = (
  ctx: PlatformContext,
  collection: string,
  query: Query
) =>
  Effect.gen(function* run() {
    const built = buildQuery(
      ctx.access.site,
      ctx.access.incarnation,
      collection,
      query
    );

    if (built === null) {
      return yield* new BadRequest({
        message: "条件が多すぎます（in の値を減らしてください）",
      });
    }

    const rows = yield* d1(
      "documents.query",
      async () =>
        await ctx.env.DB.prepare(built.sql)
          .bind(...built.params)
          .all<QueryDocumentRow>()
    );

    if (!rows.results.some((row) => row.live === 0)) {
      return yield* siteNotFound();
    }

    const matched = rows.results.filter(
      (row): row is { readonly live: 1 } & DocumentRow => row.live === 1
    );

    const limit = limitOf(query);

    const documents = yield* Effect.forEach(matched.slice(0, limit), toView);

    return { documents, hasMore: matched.length > limit };
  });

interface CollectionRow {
  readonly live: 0 | 1;
  readonly name: string;
  readonly count: number;
}

/** サイトのコレクション名と文書数。 */
export const listCollections = (ctx: PlatformContext) =>
  d1(
    "documents.collections",
    async () =>
      await ctx.env.DB.prepare(
        `WITH live AS (SELECT 1 FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NULL)
         SELECT 0 AS live, '' AS name, 0 AS count FROM live
         UNION ALL
         SELECT 1 AS live, collection AS name, COUNT(*) AS count
           FROM db_documents
          WHERE site = ?1 AND EXISTS (SELECT 1 FROM live)
          GROUP BY collection
          ORDER BY live, name`
      )
        .bind(ctx.access.site, ctx.access.incarnation)
        .all<CollectionRow>()
  ).pipe(
    Effect.flatMap((result) =>
      result.results.some((row) => row.live === 0)
        ? Effect.succeed({
            collections: result.results
              .filter((row) => row.live === 1)
              .map(({ count, name }) => ({ count, name })),
          })
        : Effect.fail(siteNotFound())
    )
  );
