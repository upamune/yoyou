import { Effect } from "effect";

import { BadRequest, PayloadTooLarge, StorageError } from "./errors.ts";

/**
 * 1 回のデプロイで受け付けるファイル数の上限。
 * Workers の 1 リクエストあたりのサブリクエスト上限（無料プラン 1000）に
 * D1 の呼び出し分の余裕を残した値。
 */
export const MAX_FILES = 900;

/** 1 ファイルの上限（Workers のリクエスト本体上限 100MB より十分小さく）。 */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PATH_LENGTH = 512;

/** R2 オブジェクトキーの UTF-8 バイト長の上限。 */
export const MAX_R2_KEY_BYTES = 1024;

/** 採番前のキー長検証で想定するリビジョン番号の上限（10 桁まで確保）。 */
const MAX_REVISION_FOR_KEY_CHECK = 9_999_999_999;

const UPLOAD_CONCURRENCY = 8;

const utf8ByteLength = (text: string): number =>
  new TextEncoder().encode(text).byteLength;

export interface UploadFile {
  /** 先頭スラッシュなしの正規化済みパス（例: "index.html"、"assets/app.js"）。 */
  readonly path: string;
  readonly body: Blob;
}

const CONTENT_TYPES = new Map([
  ["avif", "image/avif"],
  ["css", "text/css; charset=utf-8"],
  ["csv", "text/csv; charset=utf-8"],
  ["gif", "image/gif"],
  ["htm", "text/html; charset=utf-8"],
  ["html", "text/html; charset=utf-8"],
  ["ico", "image/x-icon"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["js", "text/javascript; charset=utf-8"],
  ["json", "application/json"],
  ["map", "application/json"],
  ["md", "text/markdown; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["mp3", "audio/mpeg"],
  ["mp4", "video/mp4"],
  ["otf", "font/otf"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["svg", "image/svg+xml"],
  ["ttf", "font/ttf"],
  ["txt", "text/plain; charset=utf-8"],
  ["wasm", "application/wasm"],
  ["webm", "video/webm"],
  ["webmanifest", "application/manifest+json"],
  ["webp", "image/webp"],
  ["woff", "font/woff"],
  ["woff2", "font/woff2"],
  ["xml", "application/xml"],
]);

/** 拡張子から Content-Type を決める（アップロード側の申告は信用しない）。 */
export const contentTypeFor = (path: string): string => {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";

  return CONTENT_TYPES.get(extension) ?? "application/octet-stream";
};

/** 制御文字（Unicode の Cc: C0・DEL・C1）。 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * 配信 Worker が使うため、サイト直下の次のディレクトリは予約する。
 * rev/: 旧リビジョンのプレビュー（/rev/<n>/）、_yoyou/: ログイン導線（/_yoyou/login）。
 * 同名のファイル（子を持たない "rev" など）は置ける。
 */
const RESERVED_TOP_DIRECTORIES: ReadonlySet<string> = new Set([
  "rev",
  "_yoyou",
]);

const isUnsafeSegment = (segment: string): boolean =>
  segment === "" || segment === "." || segment === "..";

/**
 * アップロードされたファイルの相対パスを正規化する。
 * "./" や先頭の "/" は落とし、".." ・空セグメント・バックスラッシュ・
 * 制御文字を含むものは null（拒否）を返す。
 */
export const normalizePath = (raw: string): string | null => {
  const trimmed = raw.replace(/^(?:\.\/|\/)+/u, "");

  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PATH_LENGTH ||
    trimmed.includes("\\") ||
    CONTROL_CHARACTER.test(trimmed)
  ) {
    return null;
  }

  const segments = trimmed.split("/");

  if (segments.length > 1 && RESERVED_TOP_DIRECTORIES.has(segments[0] ?? "")) {
    return null;
  }

  return segments.some(isUnsafeSegment) ? null : trimmed;
};

const toUploadFile = (
  name: string,
  value: File | string
): Effect.Effect<UploadFile, BadRequest | PayloadTooLarge> => {
  const path = normalizePath(name);

  if (path === null) {
    return Effect.fail(new BadRequest({ message: `不正なパス: ${name}` }));
  }

  if (!(value instanceof Blob)) {
    return Effect.fail(
      new BadRequest({ message: `${path} はファイルとして送ってください` })
    );
  }

  if (value.size > MAX_FILE_BYTES) {
    return Effect.fail(
      new PayloadTooLarge({ message: `${path} が上限サイズを超えています` })
    );
  }

  return Effect.succeed({ body: value, path });
};

/**
 * multipart/form-data からファイル群を取り出す。
 * フィールド名をサイト内の相対パスとして扱う（例: "assets/app.js"）。
 */
export const collectFiles = (
  form: FormData
): Effect.Effect<readonly UploadFile[], BadRequest | PayloadTooLarge> =>
  Effect.gen(function* collect() {
    const entries = [...form.entries()];

    if (entries.length === 0) {
      return yield* new BadRequest({ message: "ファイルがありません" });
    }

    if (entries.length > MAX_FILES) {
      return yield* new PayloadTooLarge({
        message: `ファイル数の上限は ${MAX_FILES} です`,
      });
    }

    const files = yield* Effect.forEach(entries, ([name, value]) =>
      toUploadFile(name, value)
    );

    const paths = new Set(files.map((file) => file.path));

    if (paths.size !== files.length) {
      return yield* new BadRequest({
        message: "同じパスのファイルが重複しています",
      });
    }

    return files;
  });

const r2 = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new StorageError({ cause, operation }),
    try: run,
  });

export const revisionPrefix = (
  site: string,
  incarnation: string,
  revision: number
): string =>
  `sites/${site}/${encodeURIComponent(incarnation)}/revisions/${revision}/`;

/**
 * すべてのファイルの完全な R2 キーが UTF-8 で MAX_R2_KEY_BYTES（1,024 バイト）以内に収まることを
 * リビジョン採番・R2 書き込みの前に検証する。
 */
export const validateSnapshotKeys = (
  site: string,
  incarnation: string,
  files: readonly UploadFile[]
): Effect.Effect<void, BadRequest> => {
  const prefixBytes = utf8ByteLength(
    revisionPrefix(site, incarnation, MAX_REVISION_FOR_KEY_CHECK)
  );

  for (const file of files) {
    if (prefixBytes + utf8ByteLength(file.path) > MAX_R2_KEY_BYTES) {
      return Effect.fail(
        new BadRequest({
          message: `パスが長すぎます（R2 キーの上限 ${MAX_R2_KEY_BYTES} バイトを超えています）: ${file.path}`,
        })
      );
    }
  }

  return Effect.void;
};

const legacyRevisionPrefix = (site: string, revision: number): string =>
  `sites/${site}/revisions/${revision}/`;

const snapshotPrefix = (
  site: string,
  incarnation: string | null,
  revision: number
): string =>
  incarnation === null
    ? legacyRevisionPrefix(site, revision)
    : revisionPrefix(site, incarnation, revision);

const putSnapshotFile = (
  bucket: R2Bucket,
  prefix: string,
  file: UploadFile
): Effect.Effect<void, StorageError> =>
  r2(
    "snapshot.put",
    async () =>
      await bucket.put(`${prefix}${file.path}`, file.body, {
        httpMetadata: { contentType: contentTypeFor(file.path) },
      })
  ).pipe(Effect.asVoid);

/**
 * リビジョンのファイル群を R2 に書く。サイト・代・番号で一意なので他世代や上書きは起きない。
 * 並列 put の途中で 1 件失敗しても、未着手のファイルは打ち切りつつ既に開始した全 put の完了を
 * 待ってから失敗を返す（cleanup の deleteSnapshot より後に遅れた put が孤立オブジェクトを残さない）。
 */
export const writeSnapshot = (
  bucket: R2Bucket,
  site: string,
  incarnation: string,
  revision: number,
  files: readonly UploadFile[]
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* write() {
    const prefix = revisionPrefix(site, incarnation, revision);
    let firstError: StorageError | null = null;

    yield* Effect.forEach(
      files,
      (file) => {
        if (firstError !== null) {
          return Effect.void;
        }

        return putSnapshotFile(bucket, prefix, file).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              firstError ??= error;
            })
          )
        );
      },
      { concurrency: UPLOAD_CONCURRENCY, discard: true }
    );

    return yield* firstError === null ? Effect.void : Effect.fail(firstError);
  });

/** 失敗したリビジョンの書きかけを消す（ベストエフォート）。 */
const deletePage = (
  bucket: R2Bucket,
  prefix: string,
  cursor: string | undefined
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* page() {
    const listed = yield* r2(
      "snapshot.list",
      async () => await bucket.list({ cursor, prefix })
    );

    const keys = listed.objects.map((object) => object.key);

    if (keys.length > 0) {
      yield* r2("snapshot.delete", async () => {
        await bucket.delete(keys);
      });
    }

    if (listed.truncated) {
      yield* deletePage(bucket, prefix, listed.cursor);
    }
  });

export const deleteSnapshot = (
  bucket: R2Bucket,
  site: string,
  incarnation: string | null,
  revision: number
): Effect.Effect<void, StorageError> =>
  deletePage(bucket, snapshotPrefix(site, incarnation, revision), undefined);

/** 現行ポインタを消す（書いている間にサイトが消された・作り直されたとき）。 */
export const deletePointer = (
  bucket: R2Bucket,
  site: string
): Effect.Effect<void, StorageError> =>
  r2("pointer.delete", async () => {
    await bucket.delete(`sites/${site}/current.json`);
  });

/** 配信 Worker が読む現行ポインタ（sites/<site>/current.json）を書く。 */
export const writePointer = (
  bucket: R2Bucket,
  site: string,
  revision: number
): Effect.Effect<void, StorageError> =>
  r2(
    "pointer.put",
    async () =>
      await bucket.put(
        `sites/${site}/current.json`,
        JSON.stringify({ revision }),
        {
          httpMetadata: {
            cacheControl: "no-store",
            contentType: "application/json",
          },
        }
      )
  ).pipe(Effect.asVoid);
