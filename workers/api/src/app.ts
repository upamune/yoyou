import { makeKeyStore } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";

import { authenticate, issueToken, listTokenViews, revokeToken } from "./auth";
import { deleteSite } from "./deletion";
import {
  AuditQuery,
  CreateSiteBody,
  CreateTokenBody,
  EmailParam,
  InvitationBody,
  PathQuery,
  PathRuleBody,
  RollbackBody,
  SiteName,
  TokenIdParam,
  VisibilityBody,
} from "./domain";
import { Forbidden, toErrorResponse } from "./errors";
import {
  decode,
  readBody,
  readForm,
  readOptionalBody,
  respond,
  respondRaw,
} from "./http";
import type { Fetcher } from "./platform/ollama";
import { createPlatformApp, PLATFORM_BASE } from "./platform/routes";
import { listAudit } from "./repo";
import {
  createSite,
  deleteInvitation,
  deletePathRule,
  deploy,
  getSiteDetail,
  listVisibleSites,
  putInvitation,
  putPathRule,
  rollback,
  setVisibility,
} from "./sites";
import type { Bindings, RequestContext } from "./sites";
import { collectFiles } from "./snapshot";
import { hasScope } from "./token";
import type { Principal } from "./token";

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

          yield* deleteInvitation(requestContext(c), site, email);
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
      name: principal.name,
      namespaces: principal.namespaces,
      ownerEmail: principal.ownerEmail,
      scopes: principal.scopes,
    });
  });

  app.get(
    "/v1/tokens",
    async (c) => await respond(c, listTokenViews(c.env.DB, c.get("principal")))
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

export const createApp = (options: AppOptions = {}) => {
  const app = new Hono<Env>();

  // サイトのページから使うプラットフォーム API（DB / File / AI / Warehouse / WebSocket / Identity）。
  // Host（<site>.<BASE_DOMAIN>）で呼び出し元サイトを、Access の JWT で閲覧者を決める。
  app.route(
    PLATFORM_BASE,
    createPlatformApp({
      keyStore: options.keyStore ?? makeKeyStore(),
      upstreamFetch: options.upstreamFetch,
    })
  );

  app.get("/health", async (c) => c.json(await Effect.runPromise(health)));

  // 管理 API は Cookie に依存しない Bearer トークンだけで認証する（SPEC 3.6）。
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
