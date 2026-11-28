/**
 * File uploads: サイトのページから R2 へファイルを置き、同じオリジンから取り出す。
 *
 * 本体は R2 の uploads/<site>/<id>（配信 Worker が読む sites/ とは別の接頭辞）、
 * 一覧と配信に使うメタデータは D1 の site_files に置く。アップロードしたのは閲覧者なので、
 * 中身は信用しない: 画像・音声・動画・PDF・プレーンテキスト以外はダウンロードとして返し、
 * サイトのオリジンで HTML や SVG のスクリプトが動かないようにする。
 */
import { Effect, Schema } from "effect";

import {
  BadRequest,
  NotFound,
  PayloadTooLarge,
  StorageError,
} from "../errors.ts";
import { randomId } from "./random.ts";
import {
  liveSiteSql,
  requireWrite,
  siteIsLive,
  siteNotFound,
} from "./viewer.ts";
import type { PlatformContext } from "./viewer.ts";

/** 1 ファイルの上限（デプロイと同じ。Workers のリクエスト本体の上限より十分小さく）。 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** multipart の境界やヘッダの分の余裕。 */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** アップロード要求の multipart 本文全体の上限（ファイル以外のフィールドも含む）。 */
export const MAX_UPLOAD_BODY_BYTES =
  MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;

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

/** 置く前にサイトの代と今の使用量で断る（失効または上限超過なら R2 に送らない）。 */
const checkQuota = (ctx: PlatformContext, size: number) =>
  storage(
    "files.usage",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT (${USAGE_SQL}) AS used
           FROM sites
          WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NULL`
      )
        .bind(ctx.access.site, ctx.access.incarnation)
        .first<{ used: number }>()
  ).pipe(
    Effect.flatMap((row): Effect.Effect<void, NotFound | PayloadTooLarge> => {
      if (row === null) {
        return Effect.fail(siteNotFound());
      }

      return row.used + size <= MAX_SITE_UPLOAD_BYTES
        ? Effect.void
        : Effect.fail(quotaExceeded());
    })
  );

/**
 * D1 に記録する。同時にアップロードされても上限を超えず、削除・作り直し済みのサイトにも書けないよう、
 * サイトの代（incarnation）・使用量の確認・INSERT を 1 文にする。条件で断ったら false。
 */
const recordFile = (ctx: PlatformContext, row: FileRow) =>
  storage(
    "files.insert",
    async () =>
      await ctx.env.DB.prepare(
        `INSERT INTO site_files (site, id, name, content_type, size, created_at, created_by)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
         WHERE ${liveSiteSql("?1", "?9")}
           AND (${USAGE_SQL}) + ?5 <= ?8`
      )
        .bind(
          ctx.access.site,
          row.id,
          row.name,
          row.contentType,
          row.size,
          row.createdAt,
          ctx.access.email,
          MAX_SITE_UPLOAD_BYTES,
          ctx.access.incarnation
        )
        .run()
  ).pipe(Effect.map((result) => result.meta.changes > 0));

/** R2 に置いてから D1 に記録する。D1 に書けなければ（上限超過・サイトの削除や作り直しを含む）R2 の本体を消す。 */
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

      const live = yield* siteIsLive(ctx.env.DB, ctx.access);

      return yield* live ? quotaExceeded() : siteNotFound();
    }

    return toView(row);
  });

type ListFileRow =
  | {
      readonly live: 0;
      readonly id: null;
      readonly name: null;
      readonly contentType: null;
      readonly size: null;
      readonly createdAt: null;
    }
  | ({ readonly live: 1 } & FileRow);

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
        `WITH live AS (SELECT 1 FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NULL)
         SELECT 0 AS live, NULL AS id, NULL AS name, NULL AS contentType, NULL AS size, NULL AS createdAt FROM live
         UNION ALL
         SELECT * FROM (
           SELECT 1 AS live, ${FILE_COLUMNS}
             FROM site_files
            WHERE site = ?1 AND EXISTS (SELECT 1 FROM live)
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?3 OFFSET ?4
         )`
      )
        .bind(
          ctx.access.site,
          ctx.access.incarnation,
          limit + 1,
          params.offset ?? 0
        )
        .all<ListFileRow>()
  ).pipe(
    Effect.flatMap((result) => {
      if (!result.results.some((row) => row.live === 0)) {
        return Effect.fail(siteNotFound());
      }

      const files = result.results.filter(
        (row): row is { readonly live: 1 } & FileRow => row.live === 1
      );

      return Effect.succeed({
        files: files.slice(0, limit).map(toView),
        hasMore: files.length > limit,
      });
    })
  );
};

const fileNotFound = (id: string) =>
  new NotFound({ message: `file ${id} not found` });

const findFile = (ctx: PlatformContext, id: string) =>
  storage(
    "files.find",
    async () =>
      await ctx.env.DB.prepare(
        `SELECT ${FILE_COLUMNS}
           FROM site_files
          WHERE site = ?1 AND id = ?2
            AND ${liveSiteSql("?1", "?3")}`
      )
        .bind(ctx.access.site, id, ctx.access.incarnation)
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

/** 範囲指定の評価結果。none は Range を無視して全体を返す。 */
export type RangeResult =
  | { readonly kind: "none" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "range"; readonly start: number; readonly end: number };

const NO_RANGE: RangeResult = { kind: "none" };
const UNSATISFIABLE: RangeResult = { kind: "unsatisfiable" };

// 範囲は 1 つだけ（カンマ区切りの複数指定はマッチしない）。単位は大文字小文字を区別しない。
const RANGE_PATTERN = /^bytes\s*=\s*(?<first>\d*)\s*-\s*(?<last>\d*)$/iu;

const suffixRange = (length: number, size: number): RangeResult =>
  length === 0 || size === 0
    ? UNSATISFIABLE
    : { end: size - 1, kind: "range", start: Math.max(0, size - length) };

const boundedRange = (
  first: string,
  last: string,
  size: number
): RangeResult => {
  const start = Number(first);
  const end = last === "" ? Number.POSITIVE_INFINITY : Number(last);

  if (start > end) {
    return NO_RANGE;
  }

  return start >= size
    ? UNSATISFIABLE
    : { end: Math.min(end, size - 1), kind: "range", start };
};

/**
 * Range ヘッダ（単一のバイト範囲だけ）を size に対して評価する。
 * 読めない・単位が bytes でない・複数範囲・start > end は無視して none（RFC 9110 は無視を許す）。
 * 範囲が全体の外なら unsatisfiable（416）。end は size - 1 に丸める。
 */
export const parseRange = (
  header: string | undefined,
  size: number
): RangeResult => {
  const groups = RANGE_PATTERN.exec(header?.trim() ?? "")?.groups;

  if (groups === undefined) {
    return NO_RANGE;
  }

  const { first = "", last = "" } = groups;

  if (first === "") {
    return last === "" ? NO_RANGE : suffixRange(Number(last), size);
  }

  return boundedRange(first, last, size);
};

/** ファイル配信に関わるリクエストヘッダ。 */
export interface FileRequestHeaders {
  readonly ifNoneMatch: string | undefined;
  readonly ifRange: string | undefined;
  readonly range: string | undefined;
}

/**
 * If-Range が今の強い ETag と完全一致しなければ Range を無視する。
 * ETag は R2 から取るため、If-Range があるときだけ head を引く。
 */
const applyIfRange = (
  ctx: PlatformContext,
  key: string,
  ifRange: string | undefined,
  parsed: RangeResult
) =>
  ifRange === undefined || parsed.kind === "none"
    ? Effect.succeed(parsed)
    : storage("files.head", async () => await ctx.env.SITES.head(key)).pipe(
        Effect.map((head) => (head?.httpEtag === ifRange ? parsed : NO_RANGE))
      );

/** 範囲が満たせないとき。本体は読まず、ETag のために head だけ引く。 */
const rangeNotSatisfiable = (
  ctx: PlatformContext,
  row: FileRow,
  key: string,
  id: string
) =>
  storage("files.head", async () => await ctx.env.SITES.head(key)).pipe(
    Effect.filterOrFail(
      (head): head is R2Object => head !== null,
      () => fileNotFound(id)
    ),
    Effect.map((head) => {
      const headers = fileHeaders(row, head.httpEtag);

      headers.set("accept-ranges", "bytes");
      headers.set("content-range", `bytes */${row.size}`);

      return new Response(null, { headers, status: 416 });
    })
  );

const r2GetOptions = (
  ifNoneMatch: string | undefined,
  range: RangeResult
): R2GetOptions => {
  const options: R2GetOptions = {};

  if (ifNoneMatch !== undefined) {
    options.onlyIf = new Headers({ "if-none-match": ifNoneMatch });
  }

  if (range.kind === "range") {
    options.range = {
      length: range.end - range.start + 1,
      offset: range.start,
    };
  }

  return options;
};

const bodyResponse = (
  row: FileRow,
  object: R2ObjectBody,
  range: RangeResult
): Response => {
  const headers = fileHeaders(row, object.httpEtag);

  headers.set("accept-ranges", "bytes");

  if (range.kind !== "range") {
    headers.set("content-length", String(object.size));

    return new Response(object.body, { headers });
  }

  headers.set("content-range", `bytes ${range.start}-${range.end}/${row.size}`);
  headers.set("content-length", String(range.end - range.start + 1));

  return new Response(object.body, { headers, status: 206 });
};

const readObject = (
  ctx: PlatformContext,
  key: string,
  id: string,
  options: R2GetOptions
) =>
  storage("files.get", async () => await ctx.env.SITES.get(key, options)).pipe(
    Effect.flatMap((object) =>
      object === null
        ? Effect.fail(fileNotFound(id))
        : Effect.succeed<R2Object | R2ObjectBody>(object)
    )
  );

/**
 * 条件付きの要求で、範囲が満たせなければ Range を無視する（RFC 9110 は無視を許す）。
 * If-None-Match の判定（304）を Range より先にするため。
 */
const deferToCondition = (
  range: RangeResult,
  ifNoneMatch: string | undefined
): RangeResult =>
  range.kind === "unsatisfiable" && ifNoneMatch !== undefined
    ? NO_RANGE
    : range;

/**
 * ファイル本体を返す。If-None-Match が一致すれば本体を読まずに 304、
 * 単一のバイト範囲の Range なら 206（満たせなければ 416）。範囲は D1 の size で評価し、
 * If-Range が今の ETag と違えば Range を無視して 200 にする。
 */
export const serveFile = (
  ctx: PlatformContext,
  id: string,
  request: FileRequestHeaders
) =>
  Effect.gen(function* serve() {
    const row = yield* findFile(ctx, id);
    const key = objectKey(ctx.access.site, id);
    const parsed = parseRange(request.range, row.size);

    const range = deferToCondition(
      yield* applyIfRange(ctx, key, request.ifRange, parsed),
      request.ifNoneMatch
    );

    if (range.kind === "unsatisfiable") {
      return yield* rangeNotSatisfiable(ctx, row, key, id);
    }

    const object = yield* readObject(
      ctx,
      key,
      id,
      r2GetOptions(request.ifNoneMatch, range)
    );

    // 条件に当たらなかった（ETag が一致した）ときは本体の無い R2Object が返る。
    if (!("body" in object)) {
      return new Response(null, {
        headers: fileHeaders(row, object.httpEtag),
        status: 304,
      });
    }

    return bodyResponse(row, object, range);
  });

/** D1 の記録を消してから R2 の本体を消す（本体が残っても参照できなくなる）。 */
export const deleteFile = (ctx: PlatformContext, id: string) =>
  Effect.gen(function* remove() {
    yield* requireWrite(ctx.access);

    const result = yield* storage(
      "files.delete",
      async () =>
        await ctx.env.DB.prepare(
          `DELETE FROM site_files
            WHERE site = ?1 AND id = ?2
              AND ${liveSiteSql("?1", "?3")}`
        )
          .bind(ctx.access.site, id, ctx.access.incarnation)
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
