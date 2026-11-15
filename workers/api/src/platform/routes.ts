/**
 * プラットフォーム API のルーティング。サイトと同一オリジンの /_yoyou/api/ 以下に置く
 * （ワーカーのルート <*.BASE_DOMAIN>/_yoyou/api/* をこの API Worker に向ける）。
 *
 * 認証は Cookie（Access の CF_Authorization）に乗るので、同じ親ドメインの別サイトからの
 * 書き込み（same-site だが cross-origin）を Origin / Sec-Fetch-Site で弾く。
 * 応答は Cross-Origin-Resource-Policy: same-origin で、別サイトのページへの埋め込みも拒む。
 */
import type { KeyStore } from "@yoyou/access";
import { Effect } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";

import { Forbidden } from "../errors";
import {
  decode,
  errorResponse,
  readBody,
  readForm,
  respond,
  respondRaw,
} from "../http";
import type { Bindings } from "../sites";
import {
  CollectionName,
  createDocument,
  deleteDocument,
  DocumentData,
  DocumentId,
  getDocument,
  listCollections,
  patchDocument,
  queryDocuments,
  setDocument,
} from "./documents";
import {
  checkUploadLength,
  deleteFile,
  FileId,
  listFiles,
  pickUpload,
  serveFile,
  uploadFile,
} from "./files";
import { getIdentity, ProfileBody, putProfile } from "./identity";
import { ListParams, QueryBody } from "./query";
import { resolveAccess } from "./viewer";
import type { PlatformContext } from "./viewer";

export const PLATFORM_BASE = "/_yoyou/api";

interface PlatformEnv {
  Bindings: Bindings;
  Variables: { platform: PlatformContext };
}

type PlatformAppContext = Context<PlatformEnv>;

export interface PlatformOptions {
  /** Access の公開鍵のキャッシュ（isolate 内で使い回す）。 */
  readonly keyStore: KeyStore;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * 別オリジンからの書き込みか。ブラウザは書き込みのメソッドに Origin を必ず付けるので、
 * 自分のオリジン以外（同じ親ドメインの別サイトを含む）なら拒む。ヘッダが無いのは
 * ブラウザ以外のクライアント（Cookie を盗まれない限り CSRF にならない）なので通す。
 */
export const isCrossOriginWrite = (request: Request): boolean => {
  if (SAFE_METHODS.has(request.method)) {
    return false;
  }

  const origin = request.headers.get("Origin");

  if (origin !== null && origin !== new URL(request.url).origin) {
    return true;
  }

  const fetchSite = request.headers.get("Sec-Fetch-Site");

  return fetchSite !== null && fetchSite !== "same-origin";
};

/** すべての応答に付けるヘッダ。JSON はキャッシュさせない（閲覧者ごとに中身が違う）。 */
const applyCommonHeaders = (headers: Headers): void => {
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");

  if (!headers.has("cache-control")) {
    headers.set("cache-control", "private, no-store");
  }
};

const ctxOf = (c: PlatformAppContext) => c.get("platform");

const collectionParam = (c: PlatformAppContext) =>
  decode(CollectionName)(c.req.param("collection"));

const documentParams = (c: PlatformAppContext) =>
  Effect.all({
    collection: collectionParam(c),
    id: decode(DocumentId)(c.req.param("id")),
  });

const registerIdentityRoutes = (app: Hono<PlatformEnv>) => {
  app.get("/identity", async (c) => await respond(c, getIdentity(ctxOf(c))));

  app.put(
    "/identity/profile",
    async (c) =>
      await respond(
        c,
        readBody(c, ProfileBody).pipe(
          Effect.flatMap((body) => putProfile(ctxOf(c), body))
        )
      )
  );
};

const registerDatabaseRoutes = (app: Hono<PlatformEnv>) => {
  app.get("/db", async (c) => await respond(c, listCollections(ctxOf(c))));

  // 一覧（作成順。?order=desc で新しい順、?limit= / ?offset= でページ送り）。
  app.get(
    "/db/:collection",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const collection = yield* collectionParam(c);
          const params = yield* decode(ListParams)(c.req.query());

          return yield* queryDocuments(ctxOf(c), collection, {
            ...params,
            orderBy: { direction: params.order ?? "asc", field: "$createdAt" },
          });
        })
      )
  );

  app.post(
    "/db/:collection",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const collection = yield* collectionParam(c);
          const data = yield* readBody(c, DocumentData);

          return yield* createDocument(ctxOf(c), collection, data);
        }),
        201
      )
  );

  // POST は文書 ID の経路に無いので、"query" という ID の文書とはぶつからない。
  app.post(
    "/db/:collection/query",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const collection = yield* collectionParam(c);
          const query = yield* readBody(c, QueryBody);

          return yield* queryDocuments(ctxOf(c), collection, query);
        })
      )
  );

  app.get(
    "/db/:collection/:id",
    async (c) =>
      await respond(
        c,
        documentParams(c).pipe(
          Effect.flatMap(({ collection, id }) =>
            getDocument(ctxOf(c), collection, id)
          )
        )
      )
  );

  app.put(
    "/db/:collection/:id",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const { collection, id } = yield* documentParams(c);
          const data = yield* readBody(c, DocumentData);

          return yield* setDocument(ctxOf(c), collection, id, data);
        })
      )
  );

  app.patch(
    "/db/:collection/:id",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const { collection, id } = yield* documentParams(c);
          const patch = yield* readBody(c, DocumentData);

          return yield* patchDocument(ctxOf(c), collection, id, patch);
        })
      )
  );

  app.delete(
    "/db/:collection/:id",
    async (c) =>
      await respond(
        c,
        documentParams(c).pipe(
          Effect.flatMap(({ collection, id }) =>
            deleteDocument(ctxOf(c), collection, id)
          )
        )
      )
  );
};

const registerFileRoutes = (app: Hono<PlatformEnv>) => {
  app.get(
    "/files",
    async (c) =>
      await respond(
        c,
        decode(ListParams)(c.req.query()).pipe(
          Effect.flatMap((params) => listFiles(ctxOf(c), params))
        )
      )
  );

  // multipart/form-data の file フィールドに 1 つ。
  app.post(
    "/files",
    async (c) =>
      await respond(
        c,
        checkUploadLength(c.req.header("Content-Length")).pipe(
          Effect.andThen(readForm(c)),
          Effect.flatMap(pickUpload),
          Effect.flatMap((file) => uploadFile(ctxOf(c), file))
        ),
        201
      )
  );

  app.get(
    "/files/:id",
    async (c) =>
      await respondRaw(
        c,
        decode(FileId)(c.req.param("id")).pipe(
          Effect.flatMap((id) =>
            serveFile(ctxOf(c), id, c.req.header("If-None-Match"))
          )
        )
      )
  );

  app.delete(
    "/files/:id",
    async (c) =>
      await respond(
        c,
        decode(FileId)(c.req.param("id")).pipe(
          Effect.flatMap((id) => deleteFile(ctxOf(c), id))
        )
      )
  );
};

/**
 * 別オリジンからの書き込みを断り、呼び出し元サイトと閲覧者を解決する。
 * 失敗（403 / 404 など）はそのまま応答にする。
 */
const preparePlatform = (c: PlatformAppContext, options: PlatformOptions) =>
  Effect.gen(function* prepare() {
    if (isCrossOriginWrite(c.req.raw)) {
      return yield* new Forbidden({
        message: "別オリジンからの書き込みは受け付けません",
      });
    }

    const now = Date.now();

    const access = yield* resolveAccess({
      env: c.env,
      keyStore: options.keyStore,
      nowSeconds: Math.floor(now / 1000),
      request: c.req.raw,
    });

    return {
      access,
      env: c.env,
      now: new Date(now).toISOString(),
    } satisfies PlatformContext;
  });

export const createPlatformApp = (options: PlatformOptions) => {
  const app = new Hono<PlatformEnv>();

  app.use("*", async (c, next) => {
    const result = await Effect.runPromise(
      preparePlatform(c, options).pipe(Effect.result)
    );

    if (result._tag === "Failure") {
      const { body, status } = errorResponse(result.failure);

      c.res = c.json(body, status);
    } else {
      c.set("platform", result.success);
      await next();
    }

    applyCommonHeaders(c.res.headers);

    return c.res;
  });

  registerIdentityRoutes(app);
  registerDatabaseRoutes(app);
  registerFileRoutes(app);

  return app;
};
