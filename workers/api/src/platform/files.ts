/**
 * File uploads: サイトのページから R2 へファイルを置き、同じオリジンから取り出す。
 *
 * 本体は R2 の uploads/<site>/<id>（配信 Worker が読む sites/ とは別の接頭辞）、
 * 一覧と配信に使うメタデータは D1 の site_files に置く。アップロードしたのは閲覧者なので、
 * 中身は信用しない: 画像・音声・動画・PDF・プレーンテキスト以外はダウンロードとして返し、
 * サイトのオリジンで HTML や SVG のスクリプトが動かないようにする。
 */
import { Effect, Schema } from "effect";

import { BadRequest, NotFound, PayloadTooLarge, StorageError } from "../errors";
import { randomId } from "./random";
import { requireWrite } from "./viewer";
import type { PlatformContext } from "./viewer";

/** 1 ファイルの上限（デプロイと同じ。Workers のリクエスト本体の上限より十分小さく）。 */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** multipart の境界やヘッダの分の余裕。 */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** 1 サイトのファイルの合計の上限。R2 を 1 サイトで使い切らせない。 */
const MAX_SITE_UPLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_NAME_LENGTH = 255;
const DEFAULT_LIST_LIMIT = 100;

const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

const MIME_PATTERN =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;

const CONTROL_CHARACTERS = /\p{Cc}/gu;

export const FileId = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(FILE_ID_PATTERN, { message: "ファイル ID の形式が不正" })
  )
);

/** ブラウザでそのまま表示してよい種類。これ以外は Content-Disposition: attachment で返す。 */
const INLINE_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
  "video/mp4",
  "video/ogg",
  "video/webm",
]);

interface FileRow {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly size: number;
  readonly createdAt: string;
}

const FILE_COLUMNS =
  "id, name, content_type AS contentType, size, created_at AS createdAt";

const storage = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new StorageError({ cause, operation }),
    try: run,
  });

const objectKey = (site: string, id: string): string => `uploads/${site}/${id}`;

/** ページから参照する URL（同一オリジンの相対パス）。 */
const fileUrl = (id: string): string => `/_yoyou/api/files/${id}`;

const toView = (row: FileRow) => ({ ...row, url: fileUrl(row.id) });

/** ファイル名からディレクトリと制御文字を落とす（表示とダウンロード名にだけ使う）。 */
export const sanitizeFileName = (raw: string): string => {
  const base = raw.split(/[/\\]/u).at(-1) ?? "";
  const cleaned = base.replaceAll(CONTROL_CHARACTERS, "").trim();

  // 上限で切ったときに末尾に残ったサロゲートの片割れは落とす。
  return cleaned === ""
    ? "file"
    : cleaned.slice(0, MAX_NAME_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
};

/** 申告された Content-Type を type/subtype だけにする。読めなければ application/octet-stream。 */
export const sanitizeContentType = (raw: string): string => {
  const essence = raw.split(";")[0]?.trim().toLowerCase() ?? "";

  return MIME_PATTERN.test(essence) ? essence : "application/octet-stream";
};

/** multipart/form-data の file フィールドを 1 つ取り出す。 */
export const pickUpload = (
  form: FormData
): Effect.Effect<File, BadRequest | PayloadTooLarge> => {
  const value = form.get("file");

  if (!(value instanceof File)) {
    return Effect.fail(
      new BadRequest({
        message: "file フィールドにファイルを入れて送ってください",
      })
    );
  }

  if (value.size > MAX_UPLOAD_BYTES) {
    return Effect.fail(
      new PayloadTooLarge({
        message: `ファイルは ${MAX_UPLOAD_BYTES} バイトまで`,
      })
    );
  }

  return Effect.succeed(value);
};

/**
 * 本体を読む前に Content-Length で大きすぎるアップロードを断る
 * （formData() は本体を全部メモリに読むため）。無ければ読んだあとで確かめる。
 */
export const checkUploadLength = (header: string | undefined) =>
  Number(header ?? 0) > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES
    ? Effect.fail(
        new PayloadTooLarge({
          message: `ファイルは ${MAX_UPLOAD_BYTES} バイトまで`,
        })
      )
    : Effect.void;

const quotaExceeded = () =>
  new PayloadTooLarge({
    message: `サイトのファイルの合計の上限（${MAX_SITE_UPLOAD_BYTES} バイト）を超えます`,
  });

const USAGE_SQL =
  "SELECT COALESCE(SUM(size), 0) FROM site_files WHERE site = ?1";

/** 置く前に今の使用量で断る（上限を超えるなら R2 に送らない）。 */
const checkQuota = (ctx: PlatformContext, size: number) =>
  storage(
    "files.usage",
    async () =>
      await ctx.env.DB.prepare(`SELECT (${USAGE_SQL}) AS used`)
        .bind(ctx.access.site)
        .first<{ used: number }>()
  ).pipe(
    Effect.filterOrFail(
      (row) => (row?.used ?? 0) + size <= MAX_SITE_UPLOAD_BYTES,
      quotaExceeded
    ),
    Effect.asVoid
  );

/**
 * D1 に記録する。同時にアップロードされても上限を超えないよう、
 * 使用量の確認と INSERT を 1 文にする。上限で断ったら false。
 */
const recordFile = (ctx: PlatformContext, row: FileRow) =>
  storage(
    "files.insert",
    async () =>
      await ctx.env.DB.prepare(
        `INSERT INTO site_files (site, id, name, content_type, size, created_at, created_by)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
         WHERE (${USAGE_SQL}) + ?5 <= ?8`
      )
        .bind(
          ctx.access.site,
          row.id,
          row.name,
          row.contentType,
          row.size,
          row.createdAt,
          ctx.access.email,
          MAX_SITE_UPLOAD_BYTES
        )
        .run()
  ).pipe(Effect.map((result) => result.meta.changes > 0));

/** R2 に置いてから D1 に記録する。D1 に書けなければ R2 の本体を消す（ベストエフォート）。 */
export const uploadFile = (ctx: PlatformContext, file: File) =>
  Effect.gen(function* upload() {
    yield* requireWrite(ctx.access);
    yield* checkQuota(ctx, file.size);

    const id = randomId();
    const key = objectKey(ctx.access.site, id);

    const row: FileRow = {
      contentType: sanitizeContentType(file.type),
      createdAt: ctx.now,
      id,
      name: sanitizeFileName(file.name),
      size: file.size,
    };

    yield* storage(
      "files.put",
      async () =>
        await ctx.env.SITES.put(key, file, {
          httpMetadata: { contentType: row.contentType },
        })
    );

    const removeObject = storage("files.cleanup", async () => {
      await ctx.env.SITES.delete(key);
    }).pipe(Effect.ignore);

    const recorded = yield* recordFile(ctx, row).pipe(
      Effect.onError(() => removeObject)
    );

    if (!recorded) {
      yield* removeObject;

      return yield* quotaExceeded();
    }

    return toView(row);
  });

/** サイトのファイル一覧（新しい順）。 */
export const listFiles = (
  ctx: PlatformContext,
  params: { readonly limit?: number; readonly offset?: number }
) => {
  const limit = params.limit ?? DEFAULT_LIST_LIMIT;

  return storage(
    "files.list",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT ${FILE_COLUMNS} FROM site_files WHERE site = ?
          ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
      )
        .bind(ctx.access.site, limit + 1, params.offset ?? 0)
        .all<FileRow>()
  ).pipe(
    Effect.map((result) => ({
      files: result.results.slice(0, limit).map(toView),
      hasMore: result.results.length > limit,
    }))
  );
};

const fileNotFound = (id: string) =>
  new NotFound({ message: `file ${id} not found` });

const findFile = (ctx: PlatformContext, id: string) =>
  storage(
    "files.find",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT ${FILE_COLUMNS} FROM site_files WHERE site = ? AND id = ?`
      )
        .bind(ctx.access.site, id)
        .first<FileRow>()
  ).pipe(
    Effect.filterOrFail(
      (row): row is FileRow => row !== null,
      () => fileNotFound(id)
    )
  );

/** RFC 6266 / 5987 の filename*（UTF-8）と、ASCII だけの filename を併記する。 */
const contentDisposition = (row: FileRow): string => {
  const kind = INLINE_TYPES.has(row.contentType) ? "inline" : "attachment";
  const ascii = row.name.replaceAll(/[^\u0020-\u007E]|["\\]/gu, "_");

  // RFC 5987 の attr-char に無い ' ( ) * も percent-encode する。
  const encoded = encodeURIComponent(row.name).replaceAll(
    /['()*]/gu,
    (char) => `%${char.codePointAt(0)?.toString(16).toUpperCase() ?? ""}`
  );

  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};

const fileHeaders = (row: FileRow, etag: string): Headers => {
  const headers = new Headers({
    "cache-control": "private, no-cache",
    "content-disposition": contentDisposition(row),
    "content-type": INLINE_TYPES.has(row.contentType)
      ? row.contentType
      : "application/octet-stream",
    etag,
  });

  // HTML や SVG が紛れても、サイトのオリジンでスクリプトを動かさない。
  // PDF はブラウザの表示機能が sandbox 下で動かないため外す。
  if (row.contentType !== "application/pdf") {
    headers.set("content-security-policy", "default-src 'none'; sandbox");
  }

  return headers;
};

/** ファイル本体を返す。If-None-Match が一致すれば本体を読まずに 304。 */
export const serveFile = (
  ctx: PlatformContext,
  id: string,
  ifNoneMatch: string | undefined
) =>
  Effect.gen(function* serve() {
    const row = yield* findFile(ctx, id);

    const object = yield* storage(
      "files.get",
      async () =>
        await ctx.env.SITES.get(
          objectKey(ctx.access.site, id),
          ifNoneMatch === undefined
            ? {}
            : { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) }
        )
    );

    if (object === null) {
      return yield* fileNotFound(id);
    }

    const headers = fileHeaders(row, object.httpEtag);

    // 条件に当たらなかった（ETag が一致した）ときは本体の無い R2Object が返る。
    if (!("body" in object)) {
      return new Response(null, { headers, status: 304 });
    }

    headers.set("content-length", String(object.size));

    return new Response(object.body, { headers });
  });

/** D1 の記録を消してから R2 の本体を消す（本体が残っても参照できなくなる）。 */
export const deleteFile = (ctx: PlatformContext, id: string) =>
  Effect.gen(function* remove() {
    yield* requireWrite(ctx.access);

    const result = yield* storage(
      "files.delete",
      async () =>
        await ctx.env.DB.prepare(
          "DELETE FROM site_files WHERE site = ? AND id = ?"
        )
          .bind(ctx.access.site, id)
          .run()
    );

    if (result.meta.changes === 0) {
      return yield* fileNotFound(id);
    }

    yield* storage("files.deleteObject", async () => {
      await ctx.env.SITES.delete(objectKey(ctx.access.site, id));
    }).pipe(Effect.ignore);

    return { deleted: true, id };
  });
