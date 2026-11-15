/**
 * public の中身のエッジキャッシュ（Cache API）と、条件付きリクエスト（If-None-Match → 304）。
 *
 * キャッシュするのは R2 のオブジェクト（リビジョンのファイル）だけで、公開範囲の判定と現行ポインタは
 * 毎回 D1 から読む。キーは（サイト, サイトの代, リビジョン, ファイルパス）で、リビジョンは作成後に
 * 上書きしない不変のスナップショットなので、キーが同じなら中身も同じ。だから:
 *
 * - デプロイ・ロールバックで現行ポインタが変われば、別のキーを引く（古い中身は返らない）
 * - 公開範囲を public 以外に変えれば、D1 の判定で弾かれてキャッシュまで届かない
 * - サイトを消して同じ名前で作り直せば、代（sites.created_at）が変わって別のキーになる
 *
 * 失効のための purge は要らない（Cache API の purge はデータセンター単位でしか効かない）。
 * キャッシュはこの Worker が cache.match で引いたときだけ使われ、閲覧者へ直接は返らない。
 */

/** キャッシュに置く応答の寿命。中身は不変なので長くてよい（溢れたものは Cache が捨てる）。 */
const STORED_CACHE_CONTROL = "public, max-age=604800";

/** これより大きいファイルは置かない（tee で閲覧者への送信と並べるので、メモリを使いすぎない）。 */
export const MAX_CACHEABLE_BYTES = 16 * 1024 * 1024;

/** キャッシュの当たり外れ（観測用。応答ヘッダ x-yoyou-cache）。 */
export const CACHE_STATUS_HEADER = "x-yoyou-cache";

export interface CacheKeyParts {
  readonly origin: string;
  readonly site: string;
  readonly incarnation: string;
  readonly revision: number;
  readonly filePath: string;
}

/**
 * キャッシュのキー。閲覧者のリクエストの URL とは別の、予約したパス（/_yoyou/ 以下）にする
 * （Cache API のキーはゾーン内の URL なので、同じホストに置く）。
 */
export const cacheKey = (parts: CacheKeyParts): Request =>
  new Request(
    `${parts.origin}/_yoyou/cache/${encodeURIComponent(parts.site)}/${encodeURIComponent(
      parts.incarnation
    )}/${parts.revision}${parts.filePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/")}`
  );

const stripWeak = (tag: string): string =>
  tag.startsWith("W/") ? tag.slice(2) : tag;

/** If-None-Match が etag に当たるか（弱い比較。"*" はどれにも当たる）。 */
export const etagMatches = (
  ifNoneMatch: string | null,
  etag: string | null
): boolean => {
  if (ifNoneMatch === null || etag === null) {
    return false;
  }

  const target = stripWeak(etag);

  return ifNoneMatch
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === "*" || stripWeak(tag) === target);
};

const ENTITY_TAG = /^(?:W\/)?"[^"]*"$/u;

/**
 * R2 の onlyIf に渡せる If-None-Match か（"*" か、どれも引用符で囲んだ ETag のリスト）。
 * R2 は形の崩れた値で例外を投げるので、崩れていれば条件を付けずに読む（ヘッダを無視するのは RFC 9110 が許す）。
 */
export const usableIfNoneMatch = (header: string | null): string | null => {
  if (header === null) {
    return null;
  }

  const tags = header.split(",").map((tag) => tag.trim());

  return header.trim() === "*" || tags.every((tag) => ENTITY_TAG.test(tag))
    ? header
    : null;
};

/** キャッシュに置く形（閲覧者に返すヘッダとは別に、キャッシュの寿命だけを付ける）。 */
export const toStored = (body: ReadableStream, headers: Headers): Response => {
  const stored = new Headers(headers);

  stored.set("cache-control", STORED_CACHE_CONTROL);
  stored.delete(CACHE_STATUS_HEADER);

  return new Response(body, { headers: stored });
};
