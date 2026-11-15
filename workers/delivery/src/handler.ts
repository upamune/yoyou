/**
 * 配信 Worker 本体。
 *
 * サブドメイン → サイト、パス → リビジョンとファイルを解決し、公開範囲（SPEC 3.4）を
 * 判定してから R2 のオブジェクトを返す。サイトが無い・ファイルが無い・閲覧者を同定できない・
 * 権限が無いは、すべて同じ 404 にして存在自体を漏らさない。
 */
import { Effect } from "effect";

import { identifyViewer, makeKeyStore, readAccessConfig } from "./access";
import type { AccessConfig, KeyStore } from "./access";
import {
  effectiveVisibility,
  isOwner,
  previewVisibility,
  roleCanView,
} from "./acl";
import type { PathRule, Visibility } from "./acl";
import { parseSiteSubdomain } from "./lib";
import {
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

/**
 * /_yoyou/login: Access のアプリケーションをこのパスに掛けておくと、未ログインなら
 * Access がログインさせ、通過後に next（同じホストのパス）へ戻す。
 * ログイン後は CF_Authorization Cookie で他のパスでも閲覧者を同定できる。
 */
const login = (ctx: RequestContext) =>
  viewerEmail(ctx).pipe(
    Effect.map((email) =>
      email === null
        ? notFound(ctx.access, null)
        : redirect(
            safeNextUrl(ctx.url.searchParams.get("next"), ctx.url.origin),
            302
          )
    )
  );

const dispatch = (ctx: RequestContext, route: Route) => {
  if (route.kind === "redirect") {
    return Effect.succeed(redirect(`${route.location}${ctx.url.search}`, 301));
  }

  if (route.kind === "login") {
    return login(ctx);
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
