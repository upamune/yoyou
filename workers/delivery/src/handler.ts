/**
 * 配信 Worker 本体。
 *
 * サブドメイン → サイト、パス → リビジョンとファイルを解決し、公開範囲（SPEC 3.4）を
 * 判定してから R2 のオブジェクトを返す。サイトが無い・ファイルが無い・閲覧者を同定できない・
 * 権限が無い場合は、同じ応答（未ログインの画面遷移ならログイン、それ以外は 404）で存在を漏らさない。
 * /_yoyou/client.js（同梱クライアント）はどのサイトでも同じ中身なので、D1 を引かずに返す。
 *
 * 1 リクエストあたりの外部呼び出し（docs/COST.md）: D1 は 1 往復（サイト・パス規則と、必要なら
 * プレビューの状態・招待を同じ batch で）。R2 は 1 回で、public の中身はエッジキャッシュに当たれば 0 回。
 */
import {
  clearSessionCookie,
  identifyViewer,
  inPublicationWindow,
  makeKeyStore,
  peekViewerEmail,
  readAccessAssertion,
  readAccessConfig,
  readCookieValues,
  readSessionTokens,
  SESSION_COOKIE,
  sessionCookie,
} from "@yoyou/access";
import type { AccessConfig, KeyStore } from "@yoyou/access";
import { Effect } from "effect";

import { accessPage } from "./access-page.ts";
import {
  effectiveVisibility,
  invitedRole,
  isOwner,
  previewVisibility,
  roleCanView,
} from "./acl.ts";
import type { PathInvitation, PathRule, Visibility } from "./acl.ts";
import { serveClientScript } from "./client-script.ts";
import {
  CACHE_STATUS_HEADER,
  cacheKey,
  etagMatches,
  MAX_CACHEABLE_BYTES,
  toStored,
  usableIfNoneMatch,
} from "./edge-cache.ts";
import { join } from "./join.ts";
import type { JoinError } from "./join.ts";
import { parseSiteSubdomain } from "./lib.ts";
import {
  ADMIN_AUTH_PATH,
  clearLoginStateCookie,
  isAuthCode,
  loginStateCookie,
  matchesLoginState,
  newLoginState,
  parseAuthOrigin,
} from "./login.ts";
import {
  decodePathPrefix,
  joinPath,
  legacyObjectKey,
  LOGIN_PATH,
  objectKey,
  parseRoute,
  resolveFilePath,
  safeNextUrl,
} from "./path.ts";
import type { Route } from "./path.ts";
import { findInvitations, loadSite, storage } from "./repo.ts";
import type { SiteRecord } from "./repo.ts";
import {
  consumeSiteAuthCode,
  findSiteSession,
  revokeSiteSessions,
} from "./site-auth.ts";

export interface Env {
  readonly BASE_DOMAIN: string;
  readonly DB: D1Database;
  readonly SITES: R2Bucket;
  /** Access のチームドメイン（例: myteam.cloudflareaccess.com）。 */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Access アプリケーションの AUD タグ（カンマ区切りで複数可）。 */
  readonly ACCESS_AUD?: string;
  /**
   * サイトログインを受け取る管理ホストのオリジン（任意。省略時は Access 設定時に https://admin.<BASE_DOMAIN>）。
   * ユーザーサイトと別の登録可能ドメインへ管理ホストを置いたときに指定する。
   */
  readonly AUTH_ORIGIN?: string;
}

interface RequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly env: Env;
  readonly site: string;
  readonly access: AccessConfig | null;
  /** サイトログインに使う管理ホストのオリジン。未設定（ログイン無効）なら null。 */
  readonly authOrigin: string | null;
  readonly keyStore: KeyStore;
  readonly nowSeconds: number;
  /** public の中身のエッジキャッシュ（edge-cache.ts）。使えない環境では null。 */
  readonly cache: Cache | null;
  /** 応答のあとに続ける処理（キャッシュへの書き込み）。失敗はログにだけ出す。 */
  readonly defer: (task: Effect.Effect<void>) => void;
}

type ContentRoute = Extract<Route, { kind: "current" | "preview" }>;

/** 検索に出さない（SPEC 3.6: 認証の内側＋ noindex）。配信 Worker の全応答に一元的に付与する。 */
const COMMON_HEADERS = { "x-robots-tag": "noindex, nofollow" };

/** すべての応答に共通ヘッダを付与する（個別経路やキャッシュヒットでの付け漏れを防ぐ）。 */
const withCommonHeaders = (response: Response): Response => {
  for (const [name, value] of Object.entries(COMMON_HEADERS)) {
    response.headers.set(name, value);
  }

  return response;
};

/**
 * public の中身のブラウザ向けの指示。保存してよいが、使う前に毎回確かめる（ETag で 304）。
 * max-age を付けないのは、デプロイ・ロールバック・公開範囲の変更をすぐ反映させるため。
 */
const PUBLIC_CACHE_CONTROL = "no-cache";

/** 404・リダイレクト・エラーなど、コンテンツ以外の応答はキャッシュさせない。 */
const NO_STORE_HEADERS = { "cache-control": "no-store" };

/**
 * サイトの有無や閲覧者にかかわらず同じ 404 とログイン導線を返す（存在を漏らさない）。
 */
const notFound = (loginEnabled: boolean, url: URL | null): Response =>
  new Response(
    accessPage({
      detail: "ページが見つからないか、閲覧する権限がありません。",
      loginNext: loginEnabled ? url : null,
      status: 404,
      title: "このページ、おさんぽ中みたい",
    }),
    {
      headers: {
        ...NO_STORE_HEADERS,
        "content-type": "text/html; charset=utf-8",
      },
      status: 404,
    }
  );

const redirect = (location: string, status: 301 | 302): Response =>
  new Response(null, {
    headers: { ...NO_STORE_HEADERS, location },
    status,
  });

const noReferrerRedirect = (location: string): Response => {
  const response = redirect(location, 302);

  response.headers.set("referrer-policy", "no-referrer");

  return response;
};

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
 * 閲覧者のメールアドレス（小文字）。ログイン未設定・セッション無し・検証失敗なら null。
 */
const viewerEmail = (ctx: RequestContext) =>
  ctx.authOrigin === null
    ? Effect.succeed(null)
    : identifyViewer(
        ctx.request,
        ctx.access,
        ctx.keyStore,
        ctx.nowSeconds,
        (token) =>
          findSiteSession(
            ctx.env.DB,
            ctx.url.hostname.toLowerCase(),
            new Date(ctx.nowSeconds * 1000).toISOString(),
            token
          )
      );

/**
 * パス規則（とパス単位の招待）を、書かれたままの形とデコードした形の両方で当てる。アドレスバーから
 * コピーした percent-encoded の規則も当たり、ファイル名に文字どおり "%20" などを含む
 * サイトでも規則が外れない（どちらで書かれたか曖昧なので、両方に効かせる）。
 */
const ruleForms = <R extends PathInvitation | PathRule>(
  rules: readonly R[]
): readonly R[] =>
  rules.flatMap((rule) => {
    const decoded = decodePathPrefix(rule.pathPrefix);

    return decoded === rule.pathPrefix
      ? [rule]
      : [rule, { ...rule, pathPrefix: decoded }];
  });

/**
 * 公開範囲に照らして、この閲覧者に見せてよいか。public なら閲覧者を調べない。
 * 招待はサイト単位のものと、filePath に当たるパス単位のもののうち強いロールで判定する。
 */
const canView = (
  ctx: RequestContext,
  record: SiteRecord,
  visibility: Visibility,
  filePath: string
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
    const invitations =
      record.invitation?.email === email
        ? record.invitation
        : yield* findInvitations(ctx.env.DB, ctx.site, email);

    const role = invitedRole(
      invitations.role,
      ruleForms(invitations.paths),
      filePath
    );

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
  /** R2 キーに使うリビジョンの代（移行前のリビジョンは null で旧キーを読む）。 */
  readonly storageIncarnation: string | null;
}

const contentHeaders = (ctx: RequestContext, target: ObjectTarget): Headers => {
  const headers = new Headers();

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

const storageKey = (site: string, target: ObjectTarget): string =>
  target.storageIncarnation === null
    ? legacyObjectKey(site, target.revision, target.filePath)
    : objectKey(
        site,
        target.storageIncarnation,
        target.revision,
        target.filePath
      );

/**
 * 非公開と存在しないページで転送の有無を変えない。ブラウザの画面遷移だけを対象にし、
 * すでに認証情報が届いていれば、閲覧できなくてもログインを繰り返さない。
 */
const unavailableContent = (ctx: RequestContext) => {
  const { request, authOrigin } = ctx;
  const { headers } = request;

  if (
    authOrigin !== null &&
    request.method === "GET" &&
    headers.get("Sec-Fetch-Mode") === "navigate" &&
    headers.get("Sec-Fetch-Dest") === "document" &&
    !headers.has("Sec-Purpose") &&
    !headers.has("Purpose") &&
    readAccessAssertion(request) === null &&
    readCookieValues(headers.get("Cookie"), SESSION_COOKIE).length === 0
  ) {
    return login(ctx, ctx.url);
  }

  return Effect.succeed(notFound(authOrigin !== null, ctx.url));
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

    const key = storageKey(ctx.site, target);

    // If-None-Match が当たれば R2 は本体の無い R2Object を返す（本体を読まずに 304）。
    const object = yield* storage(
      "object.get",
      async () =>
        await ctx.env.SITES.get(
          key,
          ifNoneMatch === null
            ? undefined
            : { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) }
        )
    );

    if (object === null) {
      return yield* unavailableContent(ctx);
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

/** 返すリビジョンの番号と R2 キー用の代（移行前は null）。一致しない代なら null。 */
const targetRevisionInfo = (
  record: SiteRecord,
  preview: number | null
): {
  readonly revision: number;
  readonly storageIncarnation: string | null;
} | null => {
  const revision = targetRevision(record, preview);

  if (revision === null) {
    return null;
  }

  const storageIncarnation =
    preview === null
      ? record.currentRevisionIncarnation
      : record.previewRevisionIncarnation;

  return storageIncarnation !== null &&
    storageIncarnation !== record.incarnation
    ? null
    : { revision, storageIncarnation };
};

const serveContent = (ctx: RequestContext, route: ContentRoute) =>
  Effect.gen(function* content() {
    const preview = route.kind === "preview" ? route.revision : null;

    const record = yield* loadSite(ctx.env.DB, ctx.site, {
      // Access が無ければ閲覧者を同定しないので、招待も引かない。
      candidateEmail: ctx.access === null ? null : peekViewerEmail(ctx.request),
      previewRevision: preview,
    });

    const target = record === null ? null : targetRevisionInfo(record, preview);

    if (record === null || target === null) {
      return yield* unavailableContent(ctx);
    }

    const filePath = resolveFilePath(route.path);

    const visibility = inPublicationWindow(record, ctx.nowSeconds)
      ? effectiveVisibility(
          record.visibility,
          ruleForms(record.pathRules),
          filePath
        )
      : "private";

    const effective =
      preview === null ? visibility : previewVisibility(visibility);

    if (!(yield* canView(ctx, record, effective, filePath))) {
      return yield* unavailableContent(ctx);
    }

    return yield* serveObject(ctx, {
      filePath,
      incarnation: record.incarnation,
      revision: target.revision,
      storageIncarnation: target.storageIncarnation,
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
  notFound(ctx.authOrigin !== null, new URL(nextUrl(ctx)));

/**
 * 直接開いたページと /_yoyou/login で共通のログイン処理。next は元のページ、または検証済みの戻り先。
 * 使い捨ての state を `__Host-` の Cookie に置き、ユーザーサイトが存在しない管理ホストの
 * 認証エンドポイント（/auth/site）へ対象サイトホスト・state・next を渡して送る（login.ts）。
 */
const login = (ctx: RequestContext, next: URL) => {
  const { authOrigin } = ctx;

  if (authOrigin === null) {
    return Effect.succeed(notFound(false, null));
  }

  return Effect.sync(() => {
    const state = newLoginState();
    const target = new URL(ADMIN_AUTH_PATH, authOrigin);

    target.searchParams.set("host", ctx.url.hostname.toLowerCase());
    target.searchParams.set("next", `${next.pathname}${next.search}`);
    target.searchParams.set("state", state);

    return withCookies(noReferrerRedirect(target.href), [
      loginStateCookie(state),
    ]);
  });
};

/**
 * /_yoyou/auth: 管理ホストから返された短命・単回使用の認可コードを受け取るコールバック。
 * サイトホスト上で Access アサーションを直接セッション化はしない。
 * state が入口で置いた `__Host-` Cookie と一致し、D1 上で認可コードを（対象ホスト・state・未消費・
 * 有効期限の条件付きで）原子的に消費できたときだけ、このホスト専用の不透明セッション（__Host-yoyou-access）を
 * 発行して next へ戻す。
 */
const auth = (ctx: RequestContext) => {
  if (ctx.authOrigin === null) {
    return Effect.succeed(notFound(false, null));
  }

  if (ctx.request.method !== "GET") {
    return Effect.succeed(plain(405, "Method Not Allowed", { allow: "GET" }));
  }

  const code = ctx.url.searchParams.get("code");
  const state = ctx.url.searchParams.get("state");

  if (!isAuthCode(code) || !matchesLoginState(ctx.request, state)) {
    return Effect.succeed(restartLogin(ctx));
  }

  return consumeSiteAuthCode({
    code,
    db: ctx.env.DB,
    host: ctx.url.hostname.toLowerCase(),
    now: new Date(ctx.nowSeconds * 1000).toISOString(),
    state,
  }).pipe(
    Effect.map((consumed) => {
      if (consumed === null) {
        return restartLogin(ctx);
      }

      const lifetime =
        Math.floor(Date.parse(consumed.sessionExpiresAt) / 1000) -
        ctx.nowSeconds;

      if (!Number.isFinite(lifetime) || lifetime <= 0) {
        return restartLogin(ctx);
      }

      return withCookies(noReferrerRedirect(nextUrl(ctx)), [
        sessionCookie(consumed.sessionToken, lifetime),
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
 * /_yoyou/logout: このホストのセッションを D1 から失効して Cookie を消し、管理ホストの
 * Access ログアウト（/cdn-cgi/access/logout）へ送る。ログイン未設定ならサイトのトップへ。
 * 別サイトの `<img>` などから閲覧者をログアウトさせられないよう、Sec-Fetch-Site が
 * same-origin / none 以外なら 403。
 */
const logout = (ctx: RequestContext) => {
  if (!isFirstParty(ctx.request)) {
    return Effect.succeed(plain(403, "Forbidden"));
  }

  const location =
    ctx.authOrigin === null
      ? `${ctx.url.origin}/`
      : `${ctx.authOrigin}/cdn-cgi/access/logout`;

  return revokeSiteSessions(
    ctx.env.DB,
    ctx.url.hostname.toLowerCase(),
    readSessionTokens(ctx.request)
  ).pipe(
    Effect.map(() =>
      withCookies(redirect(location, 302), [clearSessionCookie()])
    )
  );
};

const JOIN_ERRORS: Readonly<
  Record<
    JoinError,
    { readonly status: number; readonly title: string; readonly detail: string }
  >
> = {
  exhausted: {
    detail: "発行した人に、新しいリンクか招待を頼んでください。",
    status: 410,
    title: "この招待リンクは使用回数の上限に達しています",
  },
  expired: {
    detail: "発行した人に、新しいリンクを頼んでください。",
    status: 410,
    title: "この招待リンクは有効期限が切れています",
  },
  "not-found": {
    detail: "URL が正しいか、発行した人に確かめてください。",
    status: 404,
    title: "招待リンクが見つかりません",
  },
  revoked: {
    detail: "発行した人がこのリンクを取り消しました。",
    status: 410,
    title: "この招待リンクは取り消されています",
  },
  "target-gone": {
    detail: "招待先のサイトかパスが削除されました。",
    status: 410,
    title: "招待先のページはもうありません",
  },
  unavailable: {
    detail:
      "このサイトではログインが設定されていないため、招待リンクを使えません。",
    status: 503,
    title: "招待リンクを使えません",
  },
};

/** 招待リンクの応答の共通ヘッダ。URL のトークンを Referer で外に出さない。 */
const JOIN_HEADERS = { "referrer-policy": "no-referrer" };

const joinError = (error: JoinError): Response => {
  const { detail, status, title } = JOIN_ERRORS[error];

  return new Response(accessPage({ detail, status, title }), {
    headers: {
      ...NO_STORE_HEADERS,
      ...JOIN_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "x-yoyou-join-error": error,
    },
    status,
  });
};

/**
 * ブラウザが画面の遷移として開いたか（Sec-Fetch-Mode: navigate かつ Sec-Fetch-Dest: document）。
 * 全サイトは同じ親ドメインの下（same-site）にあり SameSite=Lax の Cookie が付くので、別サイトの
 * `<img>`・`fetch`・`<iframe>` から閲覧者を黙って参加させられないよう、それ以外は断る。
 * メールやチャットのリンクから開くのは遷移なので通る。ヘッダの無いブラウザ以外のクライアントは通す。
 */
const isTopLevelNavigation = (request: Request): boolean => {
  const mode = request.headers.get("Sec-Fetch-Mode");
  const dest = request.headers.get("Sec-Fetch-Dest");

  return (
    (mode === null || mode === "navigate") &&
    (dest === null || dest === "document")
  );
};

/**
 * /_yoyou/join/<token>: 招待リンクの参加（join.ts）。未ログインならログインの入口へ送り、
 * ログインのあとこの URL に戻す。参加できたら（すでに招待されていても）対象のページへ 302。
 * GET だけで書き込み、HEAD（リンクのプレビューなど）では何もしない。
 */
const joinLink = (ctx: RequestContext, token: string) =>
  Effect.gen(function* run() {
    if (ctx.authOrigin === null) {
      return joinError("unavailable");
    }

    if (ctx.request.method !== "GET") {
      return plain(405, "Method Not Allowed", { allow: "GET" });
    }

    if (!isTopLevelNavigation(ctx.request)) {
      return plain(403, "Forbidden");
    }

    const email = yield* viewerEmail(ctx);

    const outcome = yield* join({
      db: ctx.env.DB,
      email,
      now: new Date(ctx.nowSeconds * 1000).toISOString(),
      site: ctx.site,
      token,
    });

    if (outcome.kind === "error") {
      return joinError(outcome.error);
    }

    const response =
      outcome.kind === "login"
        ? redirect(
            `${ctx.url.origin}${LOGIN_PATH}?next=${encodeURIComponent(joinPath(token))}`,
            302
          )
        : redirect(safeNextUrl(outcome.link.path ?? "/", ctx.url.origin), 302);

    response.headers.set("referrer-policy", JOIN_HEADERS["referrer-policy"]);

    return response;
  });

const dispatch = (ctx: RequestContext, route: Route) => {
  if (route.kind === "redirect") {
    return Effect.succeed(redirect(`${route.location}${ctx.url.search}`, 301));
  }

  if (route.kind === "login") {
    return login(ctx, new URL(nextUrl(ctx)));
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

  if (route.kind === "join") {
    return joinLink(ctx, route.token);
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

const resolveAuthOrigin = (
  env: Env,
  access: AccessConfig | null
): string | null =>
  parseAuthOrigin(env.AUTH_ORIGIN, env.BASE_DOMAIN) ??
  (access === null ? null : `https://admin.${env.BASE_DOMAIN.toLowerCase()}`);

const routeRequest = ({
  cache,
  defer,
  env,
  keyStore,
  now,
  request,
}: HandleInput): Effect.Effect<Response> => {
  const access = readAccessConfig(env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  const authOrigin = resolveAuthOrigin(env, access);

  if (request.method !== "GET" && request.method !== "HEAD") {
    return Effect.succeed(
      plain(405, "Method Not Allowed", { allow: "GET, HEAD" })
    );
  }

  const url = new URL(request.url);
  const site = parseSiteSubdomain(url.hostname, env.BASE_DOMAIN);
  const route = parseRoute(url.pathname);

  if (site === null || route === null) {
    return Effect.succeed(
      notFound(authOrigin !== null, site === null ? null : url)
    );
  }

  const ctx: RequestContext = {
    access,
    authOrigin,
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

const handle = (input: HandleInput): Effect.Effect<Response> =>
  routeRequest(input).pipe(Effect.map(withCommonHeaders));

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
