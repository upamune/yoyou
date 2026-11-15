/**
 * 配信 Worker 本体。
 *
 * サブドメイン → サイト、パス → リビジョンとファイルを解決し、公開範囲（SPEC 3.4）を
 * 判定してから R2 のオブジェクトを返す。サイトが無い・ファイルが無い・閲覧者を同定できない・
 * 権限が無いは、すべて同じ 404 にして存在自体を漏らさない。
 * /_yoyou/client.js（同梱クライアント）はどのサイトでも同じ中身なので、D1 を引かずに返す。
 *
 * 1 リクエストあたりの外部呼び出し（docs/COST.md）: D1 は 1 往復（サイト・パス規則と、必要なら
 * プレビューの状態・招待を同じ batch で）。R2 は 1 回で、public の中身はエッジキャッシュに当たれば 0 回。
 */
import {
  clearSessionCookie,
  identifyLogin,
  identifyViewer,
  makeKeyStore,
  peekViewerEmail,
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
import {
  CACHE_STATUS_HEADER,
  cacheKey,
  etagMatches,
  MAX_CACHEABLE_BYTES,
  toStored,
  usableIfNoneMatch,
} from "./edge-cache";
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
  /** public の中身のエッジキャッシュ（edge-cache.ts）。使えない環境では null。 */
  readonly cache: Cache | null;
  /** 応答のあとに続ける処理（キャッシュへの書き込み）。失敗はログにだけ出す。 */
  readonly defer: (task: Effect.Effect<void>) => void;
}

type ContentRoute = Extract<Route, { kind: "current" | "preview" }>;

/** 検索に出さない（SPEC 3.6: 認証の内側＋ noindex）。 */
const COMMON_HEADERS = { "x-robots-tag": "noindex" };

/**
 * public の中身のブラウザ向けの指示。保存してよいが、使う前に毎回確かめる（ETag で 304）。
 * max-age を付けないのは、デプロイ・ロールバック・公開範囲の変更をすぐ反映させるため。
 */
const PUBLIC_CACHE_CONTROL = "no-cache";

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

    // loadSite で先に引いた招待は、検証したメールアドレスと一致したときだけ使う。
    const role =
      record.invitation?.email === email
        ? record.invitation.role
        : yield* findInvitationRole(ctx.env.DB, ctx.site, email);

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

interface ObjectTarget {
  readonly revision: number;
  readonly filePath: string;
  readonly visibility: Visibility;
  /** サイトの代（キャッシュのキーに入れる）。 */
  readonly incarnation: string;
}

const contentHeaders = (ctx: RequestContext, target: ObjectTarget): Headers => {
  const headers = new Headers(COMMON_HEADERS);

  headers.set("x-yoyou-site", ctx.site);
  headers.set("x-yoyou-revision", String(target.revision));

  return headers;
};

/** 閲覧者に返すキャッシュの指示。public 以外は閲覧者ごとに可否が違うので、どこにも残さない。 */
const applyCacheControl = (headers: Headers, visibility: Visibility): void => {
  headers.set(
    "cache-control",
    visibility === "public" ? PUBLIC_CACHE_CONTROL : "private, no-store"
  );
};

const notModified = (headers: Headers): Response =>
  new Response(null, { headers, status: 304 });

/** キャッシュに当たった応答を閲覧者向けに作り直す。If-None-Match が当たれば 304。 */
const fromCache = (ctx: RequestContext, hit: Response): Response => {
  const headers = new Headers(hit.headers);

  applyCacheControl(headers, "public");
  headers.set(CACHE_STATUS_HEADER, "hit");

  if (
    etagMatches(ctx.request.headers.get("If-None-Match"), headers.get("etag"))
  ) {
    void hit.body?.cancel();

    return notModified(headers);
  }

  return new Response(hit.body, { headers });
};

/** 引く・置くキャッシュとそのキー。 */
interface CacheEntry {
  readonly cache: Cache;
  readonly key: Request;
}

/** public の現行の中身だけをキャッシュする（プレビューは public にならない。acl.ts）。 */
const cacheFor = (
  ctx: RequestContext,
  target: ObjectTarget
): CacheEntry | null =>
  ctx.cache === null || target.visibility !== "public"
    ? null
    : {
        cache: ctx.cache,
        key: cacheKey({
          filePath: target.filePath,
          incarnation: target.incarnation,
          origin: ctx.url.origin,
          revision: target.revision,
          site: ctx.site,
        }),
      };

/** キャッシュを引く。引けなければ（失敗も含めて）外れ（null）として R2 を読む。 */
const matchCache = (entry: CacheEntry) =>
  Effect.tryPromise(
    async () => (await entry.cache.match(entry.key)) ?? null
  ).pipe(Effect.orElseSucceed((): Response | null => null));

/** R2 の本体を閲覧者に返しつつ、同じ中身をキャッシュに置く（応答のあとに続ける）。 */
const respondAndStore = (
  ctx: RequestContext,
  entry: CacheEntry,
  object: R2ObjectBody,
  headers: Headers
): Response => {
  const [forViewer, forCache] = object.body.tee();

  ctx.defer(
    Effect.tryPromise(async () => {
      await entry.cache.put(entry.key, toStored(forCache, headers));
    }).pipe(
      Effect.tapError((failure) =>
        Effect.sync(() => {
          console.error("edge cache put failed", failure);
        })
      ),
      Effect.ignore
    )
  );
  headers.set(CACHE_STATUS_HEADER, "miss");

  return new Response(forViewer, { headers });
};

const serveObject = (ctx: RequestContext, target: ObjectTarget) =>
  Effect.gen(function* serve() {
    const entry = cacheFor(ctx, target);
    const hit = entry === null ? null : yield* matchCache(entry);

    if (hit !== null) {
      return fromCache(ctx, hit);
    }

    const ifNoneMatch = usableIfNoneMatch(
      ctx.request.headers.get("If-None-Match")
    );

    // If-None-Match が当たれば R2 は本体の無い R2Object を返す（本体を読まずに 304）。
    const object = yield* storage(
      "object.get",
      async () =>
        await ctx.env.SITES.get(
          objectKey(ctx.site, target.revision, target.filePath),
          ifNoneMatch === null
            ? undefined
            : { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) }
        )
    );

    if (object === null) {
      return notFound(ctx.access, ctx.url);
    }

    const headers = contentHeaders(ctx, target);

    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    applyCacheControl(headers, target.visibility);

    if (!("body" in object)) {
      return notModified(headers);
    }

    if (
      entry !== null &&
      ctx.request.method === "GET" &&
      object.size <= MAX_CACHEABLE_BYTES
    ) {
      return respondAndStore(ctx, entry, object, headers);
    }

    return new Response(object.body, { headers });
  });

const serveContent = (ctx: RequestContext, route: ContentRoute) =>
  Effect.gen(function* content() {
    const preview = route.kind === "preview" ? route.revision : null;

    const record = yield* loadSite(ctx.env.DB, ctx.site, {
      // Access が無ければ閲覧者を同定しないので、招待も引かない。
      candidateEmail: ctx.access === null ? null : peekViewerEmail(ctx.request),
      previewRevision: preview,
    });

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

    return yield* serveObject(ctx, {
      filePath,
      incarnation: record.incarnation,
      revision,
      visibility: effective,
    });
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
  /**
   * public の中身のエッジキャッシュ。省略時は Cache API の caches.default（無い環境では使わない）。
   * null で使わない。テストでは数えられる偽物に差し替える。
   */
  readonly cache?: Cache | null;
}

/** Cache API が無い環境（Node のテスト、workers.dev では Cache API は何もしない）では null。 */
const defaultCache = (): Cache | null =>
  "caches" in globalThis ? caches.default : null;

interface HandleInput {
  readonly request: Request;
  readonly env: Env;
  readonly keyStore: KeyStore;
  readonly now: () => number;
  readonly cache: Cache | null;
  readonly defer: (task: Effect.Effect<void>) => void;
}

const handle = ({
  cache,
  defer,
  env,
  keyStore,
  now,
  request,
}: HandleInput): Effect.Effect<Response> => {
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
    cache,
    defer,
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
  readonly fetch: (
    request: Request,
    env: Env,
    executionCtx?: Pick<ExecutionContext, "waitUntil">
  ) => Promise<Response>;
}

/** Effect の境界。ここ以外で Effect.runPromise を呼ばない。 */
export const createHandler = (
  options: HandlerOptions = {}
): DeliveryHandler => {
  const keyStore = options.keyStore ?? makeKeyStore();
  const now = options.now ?? Date.now;
  const cache = options.cache === undefined ? defaultCache() : options.cache;

  return {
    fetch: async (request, env, executionCtx) =>
      await Effect.runPromise(
        handle({
          cache,
          env,
          keyStore,
          now,
          defer: (task) => {
            const running = Effect.runPromise(task);

            // ExecutionContext が無い（テストなど）ときは走らせっぱなしにする。
            executionCtx?.waitUntil(running);
          },
          request,
        })
      ),
  };
};
