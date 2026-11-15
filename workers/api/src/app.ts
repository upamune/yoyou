import { Effect } from "effect";
import { Hono } from "hono";

interface Bindings {
  BASE_DOMAIN: string;
  DB: D1Database;
  SITES: R2Bucket;
}

const health = Effect.succeed({ ok: true, service: "yoyou-api" } as const);

/**
 * Bearer トークンの存在チェック（骨組み）。
 * 実トークンの検証（D1 のトークン表との照合・名前空間制限）は SPEC 3.3 に従って実装する。
 */
const hasToken = (authorization: string | undefined): boolean =>
  authorization?.startsWith("Bearer ") === true &&
  authorization.length > "Bearer ".length;

export const createApp = () => {
  const app = new Hono<{ Bindings: Bindings }>();

  app.get("/health", async (c) => c.json(await Effect.runPromise(health)));

  app.use("/v1/*", async (c, next) => {
    if (!hasToken(c.req.header("Authorization"))) {
      return c.json({ error: "unauthorized" }, 401);
    }

    await next();

    return c.res;
  });

  // サイト管理 API の置き場。SPEC 2 / 3 のとおりに実装する。
  app.get("/v1/sites", (c) => c.json({ error: "not implemented yet" }, 501));
  app.post("/v1/sites", (c) => c.json({ error: "not implemented yet" }, 501));

  return app;
};
