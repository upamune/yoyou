import { Effect, Schema } from "effect";
import { flow } from "effect/Function";
import { Hono } from "hono";
import type { Context } from "hono";

import { authenticate, issueToken, listTokenViews, revokeToken } from "./auth";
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
import { BadRequest, Forbidden, toErrorResponse } from "./errors";
import type { AppError } from "./errors";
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

/** Schema の検証エラーを 400 に寄せる。 */
const decode = <S extends Schema.Decoder<unknown>>(schema: S) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError((issue) => new BadRequest({ message: issue.message }))
  );

const readJson = (c: AppContext) =>
  Effect.tryPromise({
    catch: () => new BadRequest({ message: "JSON の本文が必要です" }),
    try: async () => await c.req.json<unknown>(),
  });

const readBody = <S extends Schema.Decoder<unknown>>(
  c: AppContext,
  schema: S
) => readJson(c).pipe(Effect.flatMap(decode(schema)));

/** 本文が空なら {} として、空でなければ JSON として schema で検証する（壊れていれば 400）。 */
const readOptionalBody = <S extends Schema.Decoder<unknown>>(
  c: AppContext,
  schema: S
) =>
  Effect.gen(function* read() {
    const text = yield* Effect.tryPromise({
      catch: () => new BadRequest({ message: "本文を読めません" }),
      try: async () => await c.req.text(),
    });

    return text.trim() === ""
      ? yield* decode(schema)({})
      : yield* decode(Schema.fromJsonString(schema))(text);
  });

const readForm = (c: AppContext) =>
  Effect.tryPromise({
    catch: () =>
      new BadRequest({ message: "multipart/form-data の本文が必要です" }),
    try: async () => await c.req.formData(),
  });

const siteParam = (c: AppContext) => decode(SiteName)(c.req.param("site"));

const requestContext = (c: AppContext): RequestContext => ({
  env: c.env,
  now: c.get("now"),
  principal: c.get("principal"),
});

/**
 * Effect の境界。成功は JSON、AppError は対応するステータスで返す。
 * ここ以外で Effect.runPromise を呼ばない。
 */
const respond = async (
  c: AppContext,
  effect: Effect.Effect<unknown, AppError>,
  successStatus: 200 | 201 = 200
): Promise<Response> => {
  const result = await Effect.runPromise(
    effect.pipe(
      Effect.match({
        onFailure: (error) => {
          if (error._tag === "StorageError") {
            console.error("storage error", error.operation, error.cause);
          }

          return toErrorResponse(error);
        },
        onSuccess: (body) => ({
          body: body ?? { ok: true },
          status: successStatus,
        }),
      })
    )
  );

  return c.json(result.body, result.status);
};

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

export const createApp = () => {
  const app = new Hono<Env>();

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
