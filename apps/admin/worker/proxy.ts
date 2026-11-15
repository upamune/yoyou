/**
 * 管理 Web UI の Worker が受ける /api/* の中継（docs/API.md の「管理 Web UI からの呼び出し」）。
 *
 * SPA と同じオリジン（admin.<BASE_DOMAIN>）の /api/v1/* を、サービスバインディングで API Worker の /v1/* に渡す。
 * ブラウザから見れば同一オリジンなので CORS を付けない。API Worker 側にも CORS を足さない。
 *
 * - 別オリジン・別サイトから来たもの（Origin が違う、Sec-Fetch-Site が same-origin でない）は 403。
 *   ホスト全体を守る Access の Cookie は別サイトの fetch にも付くので、ここで弾かないと
 *   別サイトのページが POST /api/v1/session で管理セッションを作らせられる（応答は読めなくても行と監査ログが増える）
 * - 中継するのは /api/v1/* だけ（プラットフォーム API などには届かせない）
 * - 渡すヘッダは決めたものだけ。Cookie は渡さない（管理 API は Bearer だけで認証する）。
 *   Access の JWT（Cf-Access-Jwt-Assertion）は交換の POST /v1/session にだけ渡す
 */
import { Data, Effect } from "effect";

/** API Worker へのサービスバインディング（Fetcher の fetch だけを使う）。 */
export interface ApiBinding {
  readonly fetch: (request: Request) => Promise<Response>;
}

const API_PREFIX = "/api";

const SESSION_PATH = "/v1/session";

/** 中継先の URL のオリジン。サービスバインディングではホスト名で振り分けないので、名前は何でもよい。 */
const UPSTREAM_ORIGIN = "https://yoyou-api.internal";

const FORWARDED_HEADERS = ["accept", "authorization", "content-type"] as const;

const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly cause: unknown;
}> {}

const json = (status: number, error: string, message: string): Response =>
  Response.json(
    { error, message },
    { headers: { "cache-control": "no-store" }, status }
  );

/**
 * 同じオリジンからの呼び出しか。ブラウザは fetch に Sec-Fetch-Site を付け、POST などには Origin も付ける。
 * どちらも無い（curl など、ブラウザ以外）ものは通す（Access のサービストークンでの確認に使える。Cookie の押し込みは起きない）。
 */
export const isSameOrigin = (request: Request): boolean => {
  const origin = request.headers.get("origin");

  if (origin !== null && origin !== new URL(request.url).origin) {
    return false;
  }

  const site = request.headers.get("sec-fetch-site");

  return site === null || site === "same-origin";
};

/** /api/v1/... を API Worker の /v1/... にする。中継しないパスなら null。 */
export const upstreamPath = (pathname: string): string | null =>
  pathname.startsWith(`${API_PREFIX}/v1/`)
    ? pathname.slice(API_PREFIX.length)
    : null;

const forwardedHeaders = (request: Request, path: string): Headers => {
  const headers = new Headers();

  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);

    if (value !== null) {
      headers.set(name, value);
    }
  }

  const jwt = request.headers.get(ACCESS_JWT_HEADER);

  if (path === SESSION_PATH && jwt !== null) {
    headers.set(ACCESS_JWT_HEADER, jwt);
  }

  return headers;
};

/** 応答は API Worker のものをそのまま返し、キャッシュさせない。 */
const withNoStore = (response: Response): Response => {
  const headers = new Headers(response.headers);

  headers.set("cache-control", "no-store");
  headers.delete("set-cookie");

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
};

/** /api/* の 1 リクエストを中継する。 */
export const proxyApi = (request: Request, api: ApiBinding) =>
  Effect.gen(function* proxy() {
    const url = new URL(request.url);
    const path = upstreamPath(url.pathname);

    if (path === null) {
      return json(404, "NotFound", "管理 API のパスではありません");
    }

    if (!isSameOrigin(request)) {
      return json(403, "Forbidden", "別のオリジンからの呼び出しは中継しません");
    }

    // 管理 API の本文は小さい JSON だけなので、ストリームのまま渡さず読み切ってから渡す。
    const body = BODYLESS_METHODS.has(request.method)
      ? null
      : yield* Effect.tryPromise({
          catch: (cause) => new UpstreamError({ cause }),
          try: async () => await request.arrayBuffer(),
        });

    const upstream = new Request(`${UPSTREAM_ORIGIN}${path}${url.search}`, {
      body,
      headers: forwardedHeaders(request, path),
      method: request.method,
      redirect: "manual",
    });

    const response = yield* Effect.tryPromise({
      catch: (cause) => new UpstreamError({ cause }),
      try: async () => await api.fetch(upstream),
    });

    return withNoStore(response);
  }).pipe(
    Effect.catchTag("UpstreamError", () =>
      Effect.succeed(json(502, "BadGateway", "管理 API に接続できません"))
    )
  );
