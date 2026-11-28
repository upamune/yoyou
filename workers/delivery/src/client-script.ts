/**
 * /_yoyou/client.js: 同梱クライアント（packages/client）を返す。
 *
 * 中身はどのサイトでも同じなので D1 は引かない（サイトの有無や公開範囲を漏らさない）。
 * 共有キャッシュに置いてよく、短い max-age と ETag で配信 Worker の更新に追いつかせる。
 */
import {
  CLIENT_SCRIPT,
  CLIENT_SCRIPT_ETAG,
} from "./client-script.generated.ts";

/** 共通ヘッダ（X-Robots-Tag 等）は handler.ts で全応答へ一元的に付与する。 */
const HEADERS = {
  "cache-control": "public, max-age=300",
  "content-type": "text/javascript; charset=utf-8",
  etag: CLIENT_SCRIPT_ETAG,
  "x-content-type-options": "nosniff",
};

/** If-None-Match（カンマ区切り・弱い比較・`*`）が今の ETag に当たるか。 */
const matchesEtag = (header: string | null, etag: string): boolean =>
  header !== null &&
  header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//u, ""))
    .some((tag) => tag === "*" || tag === etag);

export const serveClientScript = (request: Request): Response => {
  if (matchesEtag(request.headers.get("If-None-Match"), CLIENT_SCRIPT_ETAG)) {
    return new Response(null, { headers: HEADERS, status: 304 });
  }

  return new Response(request.method === "HEAD" ? null : CLIENT_SCRIPT, {
    headers: HEADERS,
  });
};
