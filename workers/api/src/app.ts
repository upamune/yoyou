import { makeKeyStore } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";

import {
  authenticate,
  issueToken,
  listTokenViews,
  revokeToken,
} from "./auth.ts";
import { deleteSite } from "./deletion.ts";
import {
  AuditQuery,
  CreateInviteLinkBody,
  CreateSiteBody,
  CreateTokenBody,
  EmailParam,
  InvitationBody,
  InvitationQuery,
  InviteLinkIdParam,
  PathQuery,
  PathRuleBody,
  RollbackBody,
  SiteName,
  TokenIdParam,
  TokensQuery,
  PublicationBody,
  VisibilityBody,
} from "./domain.ts";
import { Forbidden, toErrorResponse } from "./errors.ts";
import {
  decode,
  readBody,
  readForm,
  readOptionalBody,
  respond,
  respondRaw,
} from "./http.ts";
import {
  createInviteLink,
  listInviteLinks,
  revokeInviteLink,
} from "./invite-links.ts";
import type { Fetcher } from "./platform/ollama.ts";
import type { RateCounter } from "./platform/rate-limit.ts";
import { createPlatformApp, PLATFORM_BASE } from "./platform/routes.ts";
import { listAudit } from "./repo.ts";
import { exchangeSession, revokeSession } from "./session.ts";
import { issueSiteAuthCode, IssueSiteAuthCodeBody } from "./site-auth.ts";
import {
  createSite,
  deleteInvitation,
  deletePathRule,
  deploy,
  getSiteDetail,
  listSiteInvitations,
  listVisibleSites,
  putInvitation,
  putPathRule,
  rollback,
  setPublication,
  setVisibility,
} from "./sites.ts";
import type { Bindings, RequestContext } from "./sites.ts";
import { collectFiles } from "./snapshot.ts";
import { hasScope } from "./token.ts";
import type { Principal } from "./token.ts";

interface Env {
  Bindings: Bindings;
  Variables: { principal: Principal; now: string };
}

type AppContext = Context<Env>;

const health = Effect.succeed({ ok: true, service: "yoyou-api" } as const);

const siteParam = (c: AppContext) => decode(SiteName)(c.req.param("site"));

const requestContext = (c: AppContext): RequestContext => ({
  env: c.env,
  now: c.get("now"),
  principal: c.get("principal"),
});

const registerSiteRoutes = (app: Hono<Env>) => {
  app.get(
    "/v1/sites",
    async (c) => await respond(c, listVisibleSites(requestContext(c)))
  );

  app.post(
    "/v1/sites",
    async (c) =>
      await respond(
        c,
        readBody(c, CreateSiteBody).pipe(
          Effect.flatMap((body) => createSite(requestContext(c), body))
        ),
        201
      )
  );

  app.get(
    "/v1/sites/:site",
    async (c) =>
      await respond(
        c,
        siteParam(c).pipe(
          Effect.flatMap((site) => getSiteDetail(requestContext(c), site))
        )
      )
  );

  // サイトの削除（admin）。R2 に残りがあれば 202（もう一度呼ぶと続きを消す）、消し終えたら 200。
  app.delete(
    "/v1/sites/:site",
    async (c) =>
      await respondRaw(
        c,
        siteParam(c).pipe(
          Effect.flatMap((site) => deleteSite(requestContext(c), site)),
          Effect.map((result) =>
            Response.json(result, { status: result.deleted ? 200 : 202 })
          )
        )
      )
  );

  // デプロイ: multipart/form-data。フィールド名 = サイト内の相対パス。
  // ?activate=false で現行を切り替えずにアップロードだけする（/rev/<n>/ でプレビュー）。
  app.post(
    "/v1/sites/:site/revisions",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const files = yield* readForm(c).pipe(Effect.flatMap(collectFiles));

          return yield* deploy(requestContext(c), site, files, {
            activate: c.req.query("activate") !== "false",
          });
        }),
        201
      )
  );

  app.post(
    "/v1/sites/:site/rollback",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readOptionalBody(c, RollbackBody);

          return yield* rollback(requestContext(c), site, body.revision);
        })
      )
  );
};

const registerSharingRoutes = (app: Hono<Env>) => {
  app.put(
    "/v1/sites/:site/publication",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readBody(c, PublicationBody);

          return yield* setPublication(requestContext(c), site, body);
        })
      )
  );
  app.put(
    "/v1/sites/:site/visibility",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readBody(c, VisibilityBody);

          return yield* setVisibility(requestContext(c), site, body.visibility);
        })
      )
  );

  app.put(
    "/v1/sites/:site/path-rules",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readBody(c, PathRuleBody);

          return yield* putPathRule(requestContext(c), site, body);
        })
      )
  );

  app.delete(
    "/v1/sites/:site/path-rules",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const query = yield* decode(PathQuery)({ path: c.req.query("path") });

          yield* deletePathRule(requestContext(c), site, query.path);
        })
      )
  );

  app.get(
    "/v1/sites/:site/invitations",
    async (c) =>
      await respond(
        c,
        siteParam(c).pipe(
          Effect.flatMap((site) => listSiteInvitations(requestContext(c), site))
        )
      )
  );

  app.put(
    "/v1/sites/:site/invitations",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readBody(c, InvitationBody);

          return yield* putInvitation(requestContext(c), site, body);
        })
      )
  );

  app.delete(
    "/v1/sites/:site/invitations/:email",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const email = yield* decode(EmailParam)(c.req.param("email"));
          const query = yield* decode(InvitationQuery)(c.req.query());

          yield* deleteInvitation(
            requestContext(c),
            site,
            email,
            query.path ?? null
          );
        })
      )
  );

  registerInviteLinkRoutes(app);
};

const registerInviteLinkRoutes = (app: Hono<Env>) => {
  app.post(
    "/v1/sites/:site/invite-links",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const body = yield* readBody(c, CreateInviteLinkBody);

          return yield* createInviteLink(requestContext(c), site, body);
        }),
        201
      )
  );

  app.get(
    "/v1/sites/:site/invite-links",
    async (c) =>
      await respond(
        c,
        siteParam(c).pipe(
          Effect.flatMap((site) => listInviteLinks(requestContext(c), site))
        )
      )
  );

  app.delete(
    "/v1/sites/:site/invite-links/:id",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const site = yield* siteParam(c);
          const id = yield* decode(InviteLinkIdParam)(c.req.param("id"));

          yield* revokeInviteLink(requestContext(c), site, id);
        })
      )
  );
};

const AUDIT_LIMIT_DEFAULT = 100;
const AUDIT_LIMIT_MAX = 500;

const auditLimit = (raw: string | undefined): number => {
  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 1
    ? Math.min(parsed, AUDIT_LIMIT_MAX)
    : AUDIT_LIMIT_DEFAULT;
};

const registerAdminRoutes = (app: Hono<Env>) => {
  app.get("/v1/me", (c) => {
    const principal = c.get("principal");

    return c.json({
      id: principal.tokenId,
      kind: principal.kind,
      name: principal.name,
      namespaces: principal.namespaces,
      ownerEmail: principal.ownerEmail,
      scopes: principal.scopes,
    });
  });

  app.get(
    "/v1/tokens",
    async (c) =>
      await respond(
        c,
        decode(TokensQuery)(c.req.query()).pipe(
          Effect.flatMap((query) =>
            listTokenViews(c.env.DB, c.get("principal"), query.kind)
          )
        )
      )
  );

  // 管理セッションのログアウト（使っているセッションのトークンを失効させる）。
  app.delete(
    "/v1/session",
    async (c) =>
      await respond(
        c,
        revokeSession(c.env.DB, c.get("principal"), c.get("now"))
      )
  );

  app.post(
    "/v1/tokens",
    async (c) =>
      await respond(
        c,
        readBody(c, CreateTokenBody).pipe(
          Effect.flatMap((body) =>
            issueToken(c.env.DB, c.get("principal"), body, c.get("now"))
          )
        ),
        201
      )
  );

  app.delete(
    "/v1/tokens/:id",
    async (c) =>
      await respond(
        c,
        decode(TokenIdParam)(c.req.param("id")).pipe(
          Effect.flatMap((id) =>
            revokeToken(c.env.DB, c.get("principal"), id, c.get("now"))
          )
        )
      )
  );

  app.get(
    "/v1/audit",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          if (!hasScope(c.get("principal"), "admin")) {
            return yield* new Forbidden({
              message: "監査ログの閲覧には admin が必要です",
            });
          }

          const query = yield* decode(AuditQuery)(c.req.query());

          return yield* listAudit(c.env.DB, {
            limit: auditLimit(c.req.query("limit")),
            site: query.site ?? null,
          });
        })
      )
  );
};

export interface AppOptions {
  /** Access の公開鍵の取得とキャッシュ（テストではネットワークに出ない実装に差し替える）。 */
  readonly keyStore?: KeyStore;
  /** 外部の AI（Ollama Cloud）を呼ぶ fetch（テストではネットワークに出ない実装に差し替える）。 */
  readonly upstreamFetch?: Fetcher;
}

/** Bearer を求めない /v1 の経路（Access の JWT で認証する管理セッション交換とサイトログイン認可コード発行）。 */
const SESSION_PATH = "/v1/session";
const AUTH_CODES_PATH = "/v1/auth/codes";

export const createApp = (options: AppOptions = {}) => {
  const app = new Hono<Env>();
  const keyStore = options.keyStore ?? makeKeyStore();
  const sessionRateCounters = new Map<string, RateCounter>();

  // サイトのページから使うプラットフォーム API（DB / File / AI / Warehouse / WebSocket / Identity）。
  // Host（<site>.<BASE_DOMAIN>）で呼び出し元サイトを、Access の JWT で閲覧者を決める。
  app.route(
    PLATFORM_BASE,
    createPlatformApp({
      keyStore,
      upstreamFetch: options.upstreamFetch,
    })
  );

  app.get("/health", async (c) => c.json(await Effect.runPromise(health)));

  // 管理セッションの交換: 管理用の Access アプリが付けた Cf-Access-Jwt-Assertion を検証して、
  // 15 分の Bearer トークンを返す（session.ts）。ここだけ Bearer を求めない。
  app.post(
    SESSION_PATH,
    async (c) =>
      await respond(
        c,
        exchangeSession({
          env: c.env,
          keyStore,
          localCounters: sessionRateCounters,
          now: new Date().toISOString(),
          request: c.req.raw,
        }),
        201
      )
  );

  // サイトログインの認可コード発行: 管理ホスト（/auth/site）が管理用 Access アサーションを渡し、
  // 対象サイトホスト・state・メールに結び付いた短命・単回使用のコードを得る（site-auth.ts）。
  app.post(
    AUTH_CODES_PATH,
    async (c) =>
      await respondRaw(
        c,
        readBody(c, IssueSiteAuthCodeBody).pipe(
          Effect.flatMap((body) =>
            issueSiteAuthCode({
              body,
              env: c.env,
              keyStore,
              now: new Date().toISOString(),
              request: c.req.raw,
            })
          ),
          Effect.map((result) =>
            Response.json(result, {
              headers: { "cache-control": "no-store" },
              status: 201,
            })
          )
        )
      )
  );

  // 管理 API は Cookie に依存しない Bearer トークンだけで認証する（SPEC 3.6）。
  // 管理セッションで得たトークンも同じ Bearer として扱う。POST /v1/session は上で先に登録してあり、
  // そこで応答を返すのでこのミドルウェアは通らない（Hono は登録順に実行する）。
  app.use("/v1/*", async (c, next) => {
    const now = new Date().toISOString();

    const result = await Effect.runPromise(
      authenticate(c.env.DB, c.req.header("Authorization"), now).pipe(
        Effect.result
      )
    );

    if (result._tag === "Failure") {
      const { body, status } = toErrorResponse(result.failure);

      return c.json(body, status);
    }

    c.set("principal", result.success);
    c.set("now", now);
    await next();

    return c.res;
  });

  registerSiteRoutes(app);
  registerSharingRoutes(app);
  registerAdminRoutes(app);

  return app;
};
