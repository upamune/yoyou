/**
 * 配信 Worker 本体。
 *
 * サブドメイン → サイト、パス → リビジョンとファイルを解決し、公開範囲（SPEC 3.4）を
 * 判定してから R2 のオブジェクトを返す。サイトが無い・ファイルが無い・閲覧者を同定できない・
 * 権限が無いは、すべて同じ 404 にして存在自体を漏らさない。
 * /_yoyou/client.js（同梱クライアント）はどのサイトでも同じ中身なので、D1 を引かずに返す。
 */
import {
  clearSessionCookie,
  identifyLogin,
  identifyViewer,
  makeKeyStore,
  readAccessConfig,
  sessionCookie,
} from "@yoyou/access";
import type { AccessConfig, KeyStore } from "@yoyou/access";
import { Effect } from "effect";

import {
  effectiveVisibility,
  isOwner,
  previewVisibility,
  roleCanView,
} from "./acl";
import type { PathRule, Visibility } from "./acl";
import { serveClientScript } from "./client-script";
import { parseSiteSubdomain } from "./lib";
import {
  clearLoginStateCookie,
  clearTossedAccessCookies,
  loginStateCookie,
  matchesLoginState,
  newLoginState,
} from "./login";
import {
  AUTH_PATH,
  decodePathPrefix,
  LOGIN_PATH,
  objectKey,
  parseRoute,
  resolveFilePath,
  safeNextUrl,
} from "./path";
import type { Route } from "./path";
import { findInvitationRole, loadSite, storage } from "./repo";
import type { SiteRecord } from "./repo";

export interface Env {
  readonly BASE_DOMAIN: string;
  readonly DB: D1Database;
  readonly SITES: R2Bucket;
  /** Access のチームドメイン（例: myteam.cloudflareaccess.com）。 */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Access アプリケーションの AUD タグ（カンマ区切りで複数可）。 */
  readonly ACCESS_AUD?: string;
}

interface RequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly env: Env;
  readonly site: string;
  readonly access: AccessConfig | null;
  readonly keyStore: KeyStore;
  readonly nowSeconds: number;
}

type ContentRoute = Extract<Route, { kind: "current" | "preview" }>;

/** 検索に出さない（SPEC 3.6: 認証の内側＋ noindex）。 */
const COMMON_HEADERS = { "x-robots-tag": "noindex" };

/** 404・リダイレクト・エラーなど、コンテンツ以外の応答はキャッシュさせない。 */
const NO_STORE_HEADERS = { ...COMMON_HEADERS, "cache-control": "no-store" };

const NOT_FOUND_TITLE = "404 Not Found";

/**
 * 404 の本文。Access が設定されていれば、サイトの有無や閲覧者にかかわらず
 * 常にログインへの導線を付ける（出し分けると存在が漏れるため）。
 */
const notFound = (access: AccessConfig | null, url: URL | null): Response => {
  const login =
    access === null || url === null
      ? ""
      : `<p><a href="${LOGIN_PATH}?next=${encodeURIComponent(`${url.pathname}${url.search}`)}">ログインして開く</a></p>`;

  return new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><title>${NOT_FOUND_TITLE}</title><h1>${NOT_FOUND_TITLE}</h1><p>ページが見つからないか、閲覧する権限がありません。</p>${login}</html>`,
    {
      headers: {
        ...NO_STORE_HEADERS,
        "content-type": "text/html; charset=utf-8",
      },
      status: 404,
    }
  );
};

const redirect = (location: string, status: 301 | 302): Response =>
  new Response(null, {
    headers: { ...NO_STORE_HEADERS, location },
    status,
  });

const plain = (
  status: number,
  body: string,
  headers: Readonly<Record<string, string>> = {}
) =>
  new Response(body, {
    headers: { ...headers, ...NO_STORE_HEADERS },
    status,
  });

/**
 * 閲覧者のメールアドレス（小文字）。JWT が無い・検証に失敗した・Access 未設定なら null。
 */
const viewerEmail = (ctx: RequestContext): Effect.Effect<string | null> =>
  ctx.access === null
    ? Effect.succeed(null)
    : identifyViewer(ctx.request, ctx.access, ctx.keyStore, ctx.nowSeconds);

/**
 * パス規則を、書かれたままの形とデコードした形の両方で当てる。アドレスバーから
 * コピーした percent-encoded の規則も当たり、ファイル名に文字どおり "%20" などを含む
 * サイトでも規則が外れない（どちらで書かれたか曖昧なので、両方に効かせる）。
 */
const ruleForms = (rules: readonly PathRule[]): readonly PathRule[] =>
  rules.flatMap((rule) => {
    const decoded = decodePathPrefix(rule.pathPrefix);

    return decoded === rule.pathPrefix
      ? [rule]
      : [rule, { ...rule, pathPrefix: decoded }];
  });

/** 公開範囲に照らして、この閲覧者に見せてよいか。public なら閲覧者を調べない。 */
const canView = (
  ctx: RequestContext,
  record: SiteRecord,
  visibility: Visibility
) =>
  Effect.gen(function* check() {
    if (visibility === "public") {
      return true;
    }

    const email = yield* viewerEmail(ctx);

    if (email === null) {
      return false;
    }

    if (isOwner(record.ownerEmail, email)) {
      return true;
    }

    const role = yield* findInvitationRole(ctx.env.DB, ctx.site, email);

    return roleCanView(visibility, role);
  });

/** 返すリビジョン。現行はポインタ、プレビューは ready のものだけ。 */
const targetRevision = (
  record: SiteRecord,
  preview: number | null
): number | null => {
  if (preview === null) {
    return record.currentRevision;
  }

  return record.previewReady ? preview : null;
};

const serveObject = (
  ctx: RequestContext,
  revision: number,
  filePath: string,
  visibility: Visibility
) =>
  Effect.gen(function* serve() {
    const object = yield* storage(
      "object.get",
      async () =>
        await ctx.env.SITES.get(objectKey(ctx.site, revision, filePath))
    );

    if (object === null) {
      return notFound(ctx.access, ctx.url);
    }

    const headers = new Headers(COMMON_HEADERS);

    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("x-yoyou-site", ctx.site);
    headers.set("x-yoyou-revision", String(revision));

    if (visibility !== "public") {
      // 閲覧者ごとに可否が違うので、共有キャッシュにもブラウザにも残さない。
      headers.set("cache-control", "private, no-store");
    }

    return new Response(object.body, { headers });
  });

const serveContent = (ctx: RequestContext, route: ContentRoute) =>
  Effect.gen(function* content() {
    const preview = route.kind === "preview" ? route.revision : null;
    const record = yield* loadSite(ctx.env.DB, ctx.site, preview);
    const revision = record === null ? null : targetRevision(record, preview);

    if (record === null || revision === null) {
      return notFound(ctx.access, ctx.url);
    }

    const filePath = resolveFilePath(route.path);

    const visibility = effectiveVisibility(
      record.visibility,
      ruleForms(record.pathRules),
      filePath
    );

    const effective =
      preview === null ? visibility : previewVisibility(visibility);

    if (!(yield* canView(ctx, record, effective))) {
      return notFound(ctx.access, ctx.url);
    }

    return yield* serveObject(ctx, revision, filePath, effective);
  });

const withCookies = (
  response: Response,
  cookies: readonly string[]
): Response => {
  for (const cookie of cookies) {
    response.headers.append("set-cookie", cookie);
  }

  return response;
};

/** 戻り先（同じオリジンのパス）。外部や別ホストに解釈されうるものはサイトのトップ。 */
const nextUrl = (ctx: RequestContext): string =>
  safeNextUrl(ctx.url.searchParams.get("next"), ctx.url.origin);

/** ログインをやり直す導線を付けた 404（next は保つ）。 */
const restartLogin = (ctx: RequestContext): Response =>
  notFound(ctx.access, new URL(nextUrl(ctx)));

/**
 * /_yoyou/login: ログインの入口（Access は掛けない。404 のリンクや Identity の loginUrl はここを指す）。
 * 使い捨ての state を `__Host-` の Cookie に置き、別サイトが押し込んだ CF_Authorization を消して、
 * Access を掛けた /_yoyou/auth へ送る（login.ts）。
 */
const login = (ctx: RequestContext) =>
  ctx.access === null
    ? Effect.succeed(notFound(null, null))
    : Effect.sync(() => {
        const state = newLoginState();
        const target = new URL(AUTH_PATH, ctx.url.origin);

        target.searchParams.set(
          "next",
          ctx.url.searchParams.get("next") ?? "/"
        );
        target.searchParams.set("state", state);

        return withCookies(redirect(target.href, 302), [
          loginStateCookie(state),
          ...clearTossedAccessCookies(ctx.env.BASE_DOMAIN),
        ]);
      });

/**
 * /_yoyou/auth: Access のアプリケーションをこのパスに掛けておくと、未ログインなら Access が
 * ログインさせ、通過したリクエストに Cf-Access-Jwt-Assertion ヘッダを付ける。state が入口で
 * 置いた Cookie と一致するときだけ、その JWT をこのホスト専用の `__Host-` Cookie に載せ替えて
 * next へ戻す。以後はその Cookie で他のパス（と同じホストのプラットフォーム API）でも閲覧者を同定する。
 * 閲覧者の Cookie は見ない（別サイトから押し込める Cookie を、このホストの Cookie に昇格させない）。
 */
const auth = (ctx: RequestContext) => {
  if (
    ctx.access === null ||
    !matchesLoginState(ctx.request, ctx.url.searchParams.get("state"))
  ) {
    return Effect.succeed(restartLogin(ctx));
  }

  return identifyLogin(
    ctx.request,
    ctx.access,
    ctx.keyStore,
    ctx.nowSeconds
  ).pipe(
    Effect.map((verified) => {
      if (verified === null) {
        return restartLogin(ctx);
      }

      const lifetime = verified.expiresAt - ctx.nowSeconds;

      // 時計のずれの許容内で期限を過ぎた JWT は検証を通るが、Cookie にしてもすぐ消える。
      if (lifetime <= 0) {
        return restartLogin(ctx);
      }

      return withCookies(redirect(nextUrl(ctx), 302), [
        sessionCookie(verified.token, lifetime),
        clearLoginStateCookie(),
      ]);
    })
  );
};

/** ブラウザがこのサイト自身から、または直接（アドレスバー・ブックマーク）開いたか。 */
const isFirstParty = (request: Request): boolean => {
  const site = request.headers.get("Sec-Fetch-Site");

  return site === null || site === "same-origin" || site === "none";
};

/**
 * /_yoyou/logout: このホストの Cookie を消し、Access のログアウト（Access のセッションと
 * このホストの CF_Authorization を消す）へ送る。Access が未設定ならサイトのトップへ。
 * 別サイトの `<img>` などから閲覧者をログアウトさせられないよう、Sec-Fetch-Site が
 * same-origin / none 以外なら 403。
 */
const logout = (ctx: RequestContext) => {
  if (!isFirstParty(ctx.request)) {
    return Effect.succeed(plain(403, "Forbidden"));
  }

  const location =
    ctx.access === null
      ? `${ctx.url.origin}/`
      : `${ctx.url.origin}/cdn-cgi/access/logout`;

  return Effect.succeed(
    withCookies(redirect(location, 302), [clearSessionCookie()])
  );
};

const dispatch = (ctx: RequestContext, route: Route) => {
  if (route.kind === "redirect") {
    return Effect.succeed(redirect(`${route.location}${ctx.url.search}`, 301));
  }

  if (route.kind === "login") {
    return login(ctx);
  }

  if (route.kind === "auth") {
    return auth(ctx);
  }

  if (route.kind === "logout") {
    return logout(ctx);
  }

  if (route.kind === "client") {
    return Effect.sync(() => serveClientScript(ctx.request));
  }

  return serveContent(ctx, route);
};

export interface HandlerOptions {
  /** Access の公開鍵の取得元（テストで差し替える）。 */
  readonly keyStore?: KeyStore;
  readonly now?: () => number;
}

const handle = (
  request: Request,
  env: Env,
  keyStore: KeyStore,
  now: () => number
): Effect.Effect<Response> => {
  const access = readAccessConfig(env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);

  if (request.method !== "GET" && request.method !== "HEAD") {
    return Effect.succeed(
      plain(405, "Method Not Allowed", { allow: "GET, HEAD" })
    );
  }

  const url = new URL(request.url);
  const site = parseSiteSubdomain(url.hostname, env.BASE_DOMAIN);
  const route = parseRoute(url.pathname);

  if (site === null || route === null) {
    return Effect.succeed(notFound(access, site === null ? null : url));
  }

  const ctx: RequestContext = {
    access,
    env,
    keyStore,
    nowSeconds: Math.floor(now() / 1000),
    request,
    site,
    url,
  };

  return dispatch(ctx, route).pipe(
    Effect.catchTag("StorageError", (failure) =>
      Effect.sync(() => {
        console.error("storage error", failure.operation, failure.cause);

        return plain(500, "Internal Server Error");
      })
    )
  );
};

export interface DeliveryHandler {
  readonly fetch: (request: Request, env: Env) => Promise<Response>;
}

/** Effect の境界。ここ以外で Effect.runPromise を呼ばない。 */
export const createHandler = (
  options: HandlerOptions = {}
): DeliveryHandler => {
  const keyStore = options.keyStore ?? makeKeyStore();
  const now = options.now ?? Date.now;

  return {
    fetch: async (request, env) =>
      await Effect.runPromise(handle(request, env, keyStore, now)),
  };
};
