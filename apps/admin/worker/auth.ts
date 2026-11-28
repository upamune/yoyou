/**
 * サイトログイン用の管理ホスト認証エンドポイント（GET /auth/site）。
 *
 * ユーザーサイトが存在しない管理ホスト（admin.<BASE_DOMAIN>）は全体が管理用 Access アプリ
 * （ADMIN_ACCESS_AUD）で守られている。サイト側（/_yoyou/login）から送られてきたブラウザに対し、
 * Access が付けた Cf-Access-Jwt-Assertion ヘッダだけをサービスバインディング経由で API Worker
 * （POST /v1/auth/codes）へ渡して短命・単回使用の認可コードを発行させ、対象サイトの /_yoyou/auth へ
 * 302 リダイレクトする。
 */
import { Data, Effect, Option, Schema } from "effect";

import type { ApiBinding } from "./proxy.ts";

const SITE_AUTH_PATH = "/auth/site";

const UPSTREAM_AUTH_CODES_URL = "https://yoyou-api.internal/v1/auth/codes";

const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
};

class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly cause: unknown;
}> {}

const AuthCodeResponse = Schema.fromJsonString(
  Schema.Struct({ redirectUrl: Schema.String })
);

const decodeAuthCodeResponse = Schema.decodeUnknownOption(AuthCodeResponse);

const plain = (
  status: number,
  body: string,
  extra: Readonly<Record<string, string>> = {}
): Response =>
  new Response(body, {
    headers: { ...extra, ...NO_STORE_HEADERS },
    status,
  });

/** 画面の遷移として開いたか（別サイトの <img>・fetch・<iframe> からのコード発行を防ぐ）。 */
const isTopLevelNavigation = (request: Request): boolean => {
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");

  return (
    (mode === null || mode === "navigate") &&
    (dest === null || dest === "document")
  );
};

const validRedirectUrl = (raw: string, expectedHost: string): string | null => {
  try {
    const target = new URL(raw);

    return target.protocol === "https:" &&
      target.hostname.toLowerCase() === expectedHost.toLowerCase() &&
      target.pathname === "/_yoyou/auth"
      ? target.href
      : null;
  } catch {
    return null;
  }
};

const upstreamRequest = (
  request: Request,
  host: string,
  state: string,
  next: string
): Request => {
  const headers = new Headers({ "content-type": "application/json" });
  const jwt = request.headers.get(ACCESS_JWT_HEADER);

  if (jwt !== null) {
    headers.set(ACCESS_JWT_HEADER, jwt);
  }

  return new Request(UPSTREAM_AUTH_CODES_URL, {
    body: JSON.stringify({ host, next, state }),
    headers,
    method: "POST",
    redirect: "manual",
  });
};

const toRedirectOrError = (
  response: Response,
  bodyText: string,
  expectedHost: string
): Response => {
  if (response.status !== 201) {
    return plain(response.status, "Authentication failed");
  }

  const decoded = Option.getOrNull(decodeAuthCodeResponse(bodyText));

  const redirectUrl =
    decoded === null
      ? null
      : validRedirectUrl(decoded.redirectUrl, expectedHost);

  return redirectUrl === null
    ? plain(502, "Bad Gateway")
    : new Response(null, {
        headers: { ...NO_STORE_HEADERS, location: redirectUrl },
        status: 302,
      });
};

/** /auth/* のリクエストを処理する。 */
export const handleSiteAuth = (request: Request, api: ApiBinding) =>
  Effect.gen(function* run() {
    const url = new URL(request.url);

    if (url.pathname !== SITE_AUTH_PATH) {
      return plain(404, "Not Found");
    }

    if (request.method !== "GET") {
      return plain(405, "Method Not Allowed", { allow: "GET" });
    }

    if (!isTopLevelNavigation(request)) {
      return plain(403, "Forbidden");
    }

    const host = url.searchParams.get("host")?.trim() ?? "";
    const state = url.searchParams.get("state") ?? "";
    const next = url.searchParams.get("next") ?? "/";

    if (host === "" || state === "") {
      return plain(400, "Bad Request");
    }

    const upstream = upstreamRequest(request, host, state, next);

    const response = yield* Effect.tryPromise({
      catch: (cause) => new UpstreamError({ cause }),
      try: async () => await api.fetch(upstream),
    });

    const bodyText = yield* Effect.tryPromise({
      catch: (cause) => new UpstreamError({ cause }),
      try: async () => await response.text(),
    });

    return toRedirectOrError(response, bodyText, host);
  }).pipe(
    Effect.catchTag("UpstreamError", () =>
      Effect.succeed(plain(502, "Bad Gateway"))
    )
  );
