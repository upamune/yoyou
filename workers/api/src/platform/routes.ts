/**
 * プラットフォーム API のルーティング。サイトと同一オリジンの /_yoyou/api/ 以下に置く
 * （ワーカーのルート <*.BASE_DOMAIN>/_yoyou/api/* をこの API Worker に向ける）。
 *
 * 認証は Cookie（配信 Worker がログイン導線で発行する __Host- の Cookie）に乗るので、同じ親ドメインの別サイトからの
 * 書き込み（same-site だが cross-origin）を Origin / Sec-Fetch-Site で弾く。
 * 応答は Cross-Origin-Resource-Policy: same-origin で、別サイトのページへの埋め込みも拒む。
 */
import type { KeyStore } from "@yoyou/access";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";

import { BadRequest, Forbidden } from "../errors.ts";
import {
  decode,
  errorResponse,
  readBoundedBody,
  readBoundedForm,
  readBoundedOptionalBody,
  respond,
  respondRaw,
} from "../http.ts";
import type { Bindings } from "../sites.ts";
import {
  chat,
  ChatBody,
  generateImage,
  ImageBody,
  MAX_CHAT_BYTES,
  MAX_IMAGE_BODY_BYTES,
} from "./ai.ts";
import {
  CollectionName,
  createDocument,
  deleteDocument,
  DocumentData,
  DocumentId,
  getDocument,
  listCollections,
  MAX_DOCUMENT_BYTES,
  patchDocument,
  queryDocuments,
  setDocument,
} from "./documents.ts";
import {
  checkUploadLength,
  deleteFile,
  FileId,
  listFiles,
  MAX_UPLOAD_BODY_BYTES,
  MAX_UPLOAD_BYTES,
  pickUpload,
  serveFile,
  uploadFile,
} from "./files.ts";
import {
  getIdentity,
  MAX_PROFILE_BODY_BYTES,
  ProfileBody,
  putProfile,
} from "./identity.ts";
import type { Fetcher } from "./ollama.ts";
import { ListParams, QueryBody } from "./query.ts";
import {
  checkPlatformRate,
  checkRouteRate,
  limitedApiOf,
  makeRateLeases,
} from "./rate-limit.ts";
import type { RateLeases } from "./rate-limit.ts";
import {
  connectRoom,
  isWebSocketUpgrade,
  publishDbEvent,
  RoomName,
} from "./realtime.ts";
import type { DbNotice } from "./realtime.ts";
import { SubscriptionFilter } from "./room-protocol.ts";
import { requireWrite, resolveAccess } from "./viewer.ts";
import type { PlatformContext } from "./viewer.ts";
import {
  deleteEntry,
  getEntry,
  IncrementBody,
  incrementEntry,
  listEntries,
  MAX_INCREMENT_BODY_BYTES,
  MAX_VALUE_BYTES,
  putEntry,
  WarehouseKey,
  WarehouseListParams,
} from "./warehouse.ts";

export const PLATFORM_BASE = "/_yoyou/api";

interface PlatformEnv {
  Bindings: Bindings;
  Variables: { platform: PlatformContext };
}

type PlatformAppContext = Context<PlatformEnv>;

export interface PlatformOptions {
  /** Access の公開鍵のキャッシュ（isolate 内で使い回す）。 */
  readonly keyStore: KeyStore;
  /** 回数の上限の前借りと断りの記憶（isolate 内で使い回す。省略で新しく作る）。 */
  readonly rateLeases?: RateLeases;
  /** 外部の AI（Ollama Cloud）を呼ぶ fetch（テストでは差し替える。省略でグローバルの fetch）。 */
  readonly upstreamFetch?: Fetcher;
}

const globalFetch: Fetcher = async (url, init) => await fetch(url, init);

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * 別オリジンからの書き込み・WebSocket の接続か。ブラウザは書き込みのメソッドと WebSocket の
 * ハンドシェイクに Origin を必ず付けるので、自分のオリジン以外（同じ親ドメインの別サイトを含む）
 * なら拒む（WebSocket は GET だが、Cookie 付きで繋がれると別サイトから送受信できてしまう）。
 * ヘッダが無いのはブラウザ以外のクライアント（Cookie を盗まれない限り CSRF にならない）なので通す。
 */
export const isCrossOriginWrite = (request: Request): boolean => {
  if (SAFE_METHODS.has(request.method) && !isWebSocketUpgrade(request)) {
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

const PROFILE_RATE_LIMITS = { site: 600, viewer: 60 } as const;
const MAX_QUERY_BODY_BYTES = 16 * 1024;

const registerIdentityRoutes = (app: Hono<PlatformEnv>, leases: RateLeases) => {
  app.get("/identity", async (c) => await respond(c, getIdentity(ctxOf(c))));

  app.put(
    "/identity/profile",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);
          yield* checkRouteRate(
            ctx,
            "profile",
            PROFILE_RATE_LIMITS,
            c.req.raw,
            leases
          );

          const body = yield* readBoundedBody(
            c,
            ProfileBody,
            MAX_PROFILE_BODY_BYTES
          );

          return yield* putProfile(ctx, body);
        })
      )
  );
};

/**
 * 応答のあとに走らせる（Database の変更通知）。ExecutionContext が無い環境（テストの
 * app.request）ではそのまま走らせっぱなしにする。
 */
const defer = (c: PlatformAppContext, effect: Effect.Effect<void>): void => {
  const task = Effect.runPromise(effect);

  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // ExecutionContext が無い。
  }
};

/** 書き込みが成功したら、そのコレクションの購読者に知らせる。 */
const notifying =
  <A>(
    c: PlatformAppContext,
    collection: string,
    toNotice: (result: A) => DbNotice
  ) =>
  <E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          defer(
            c,
            publishDbEvent(
              c.env,
              ctxOf(c).access,
              collection,
              toNotice(result),
              ctxOf(c).now
            )
          );
        })
      )
    );

interface WrittenDocument {
  readonly data: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const writtenNotice =
  (type: "create" | "update") =>
  (document: WrittenDocument): DbNotice => ({
    data: document.data,
    event: { document, type },
  });

/** PUT は作ったのか置き換えたのかを返さないので、作成日時と更新日時が同じなら作成とみなす。 */
const putNotice = (document: WrittenDocument): DbNotice =>
  writtenNotice(
    document.createdAt === document.updatedAt ? "create" : "update"
  )(document);

/** 購読の絞り込み（?where=）の JSON の長さの上限。 */
const MAX_WHERE_LENGTH = 4096;

/**
 * 購読の絞り込み（?where= に JSON の配列）。無ければ undefined（すべての変更を届ける）。
 * 例: ?where=[{"field":"status","op":"eq","value":"published"}]
 */
const subscriptionFilter = (raw: string | undefined) => {
  if (raw === undefined) {
    return Effect.succeed(undefined);
  }

  // 接続に付けて保存する情報には大きさの上限（16KiB）があるので、条件は小さく抑える。
  return raw.length > MAX_WHERE_LENGTH
    ? Effect.fail(
        new BadRequest({ message: `where は ${MAX_WHERE_LENGTH} 文字まで` })
      )
    : decode(Schema.fromJsonString(SubscriptionFilter))(raw);
};

const readDocumentBody = (c: PlatformAppContext) =>
  readBoundedBody(
    c,
    DocumentData,
    MAX_DOCUMENT_BYTES,
    `ドキュメントは ${MAX_DOCUMENT_BYTES} バイトまで`
  );

const registerDatabaseRoutes = (app: Hono<PlatformEnv>) => {
  app.get("/db", async (c) => await respond(c, listCollections(ctxOf(c))));

  // 一覧（作成順。?order=desc で新しい順、?limit= / ?offset= でページ送り）。
  // WebSocket にアップグレードすると、そのコレクションの変更通知を購読する。
  app.get("/db/:collection", async (c) =>
    isWebSocketUpgrade(c.req.raw)
      ? await respondRaw(
          c,
          Effect.gen(function* subscribe() {
            const collection = yield* collectionParam(c);
            const filter = yield* subscriptionFilter(c.req.query("where"));

            return yield* connectRoom(
              ctxOf(c),
              c.req.raw,
              "db",
              collection,
              filter
            );
          })
        )
      : await respond(
          c,
          Effect.gen(function* run() {
            const collection = yield* collectionParam(c);
            const params = yield* decode(ListParams)(c.req.query());

            return yield* queryDocuments(ctxOf(c), collection, {
              ...params,
              orderBy: {
                direction: params.order ?? "asc",
                field: "$createdAt",
              },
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
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);

          const data = yield* readDocumentBody(c);

          return yield* createDocument(ctx, collection, data).pipe(
            notifying(c, collection, writtenNotice("create"))
          );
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

          const query = yield* readBoundedBody(
            c,
            QueryBody,
            MAX_QUERY_BODY_BYTES
          );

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
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);

          const data = yield* readDocumentBody(c);

          return yield* setDocument(ctx, collection, id, data).pipe(
            notifying(c, collection, putNotice)
          );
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
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);

          const patch = yield* readDocumentBody(c);

          return yield* patchDocument(ctx, collection, id, patch).pipe(
            notifying(c, collection, writtenNotice("update"))
          );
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
            deleteDocument(ctxOf(c), collection, id).pipe(
              notifying(c, collection, (removed) => ({
                data: removed.data,
                event: { deletedAt: ctxOf(c).now, id, type: "delete" },
              })),
              Effect.as({ deleted: true, id })
            )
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
  // 匿名なら本文を読む前に 401 にし、multipart 全体のバイト数をストリームで上限監視する。
  app.post(
    "/files",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);
          yield* checkUploadLength(c.req.header("Content-Length"));

          const form = yield* readBoundedForm(
            c,
            MAX_UPLOAD_BODY_BYTES,
            `ファイルは ${MAX_UPLOAD_BYTES} バイトまで`
          );

          const file = yield* pickUpload(form);

          return yield* uploadFile(ctx, file);
        }),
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
            serveFile(ctxOf(c), id, {
              ifNoneMatch: c.req.header("If-None-Match"),
              ifRange: c.req.header("If-Range"),
              range: c.req.header("Range"),
            })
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

/** AI エンドポイントの本文読み込み前レート制限（不正・過大な本文の連打で帯域とメモリを消費させない）。 */
const AI_INGRESS_RATE_LIMITS = { site: 600, viewer: 60 } as const;

const registerAiRoutes = (
  app: Hono<PlatformEnv>,
  fetcher: Fetcher,
  leases: RateLeases
) => {
  // 本文は { messages, maxTokens?, temperature?, stream?, provider?, model? }。
  // 匿名なら本文を読む前に 401 にし、ストリームで上限バイト数を逐次監視する。
  app.post(
    "/ai/chat",
    async (c) =>
      await respondRaw(
        c,
        Effect.gen(function* run() {
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);
          yield* checkRouteRate(
            ctx,
            "ai-ingress",
            AI_INGRESS_RATE_LIMITS,
            c.req.raw,
            leases
          );

          const body = yield* readBoundedBody(c, ChatBody, MAX_CHAT_BYTES);

          return yield* chat(ctx, body, fetcher);
        })
      )
  );

  // 画像生成。本文は { prompt, seed? }。応答は画像のバイナリ。
  app.post(
    "/ai/image",
    async (c) =>
      await respondRaw(
        c,
        Effect.gen(function* run() {
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);
          yield* checkRouteRate(
            ctx,
            "ai-ingress",
            AI_INGRESS_RATE_LIMITS,
            c.req.raw,
            leases
          );

          const body = yield* readBoundedBody(
            c,
            ImageBody,
            MAX_IMAGE_BODY_BYTES
          );

          return yield* generateImage(ctx, body);
        })
      )
  );
};

const keyParam = (c: PlatformAppContext) =>
  decode(WarehouseKey)(c.req.param("key"));

const registerWarehouseRoutes = (app: Hono<PlatformEnv>) => {
  app.get(
    "/warehouse",
    async (c) =>
      await respond(
        c,
        decode(WarehouseListParams)(c.req.query()).pipe(
          Effect.flatMap((params) => listEntries(ctxOf(c), params))
        )
      )
  );

  app.get(
    "/warehouse/:key",
    async (c) =>
      await respond(
        c,
        keyParam(c).pipe(Effect.flatMap((key) => getEntry(ctxOf(c), key)))
      )
  );

  // 本文の JSON がそのまま値になる（オブジェクトでも数値でも文字列でもよい）。
  app.put(
    "/warehouse/:key",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const key = yield* keyParam(c);
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);

          const value = yield* readBoundedBody(
            c,
            Schema.Json,
            MAX_VALUE_BYTES,
            `値は ${MAX_VALUE_BYTES} バイトまで`
          );

          return yield* putEntry(ctx, key, value);
        })
      )
  );

  // 加算: 本文は { by?: number }（省略で 1）。空の本文でもよい。
  app.post(
    "/warehouse/:key/increment",
    async (c) =>
      await respond(
        c,
        Effect.gen(function* run() {
          const key = yield* keyParam(c);
          const ctx = ctxOf(c);

          yield* requireWrite(ctx.access);

          const body = yield* readBoundedOptionalBody(
            c,
            IncrementBody,
            MAX_INCREMENT_BODY_BYTES
          );

          return yield* incrementEntry(ctx, key, body.by ?? 1);
        })
      )
  );

  app.delete(
    "/warehouse/:key",
    async (c) =>
      await respond(
        c,
        keyParam(c).pipe(Effect.flatMap((key) => deleteEntry(ctxOf(c), key)))
      )
  );
};

const registerRoomRoutes = (app: Hono<PlatformEnv>) => {
  // WebSocket のルーム。new WebSocket("/_yoyou/api/rooms/<name>") で繋ぐ。
  app.get(
    "/rooms/:room",
    async (c) =>
      await respondRaw(
        c,
        Effect.gen(function* run() {
          const room = yield* decode(RoomName)(c.req.param("room"));

          if (!isWebSocketUpgrade(c.req.raw)) {
            return yield* new BadRequest({
              message: "WebSocket で接続してください（Upgrade: websocket）",
            });
          }

          return yield* connectRoom(ctxOf(c), c.req.raw, "room", room);
        })
      )
  );
};

/**
 * 別オリジンからの書き込みを断り、呼び出し元サイトと閲覧者を解決し、回数の上限を確かめる。
 * 失敗（403 / 404 / 429 など）はそのまま応答にする。
 */
const preparePlatform = (
  c: PlatformAppContext,
  options: PlatformOptions,
  leases: RateLeases
) =>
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

    const ctx: PlatformContext = {
      access,
      env: c.env,
      now: new Date(now).toISOString(),
    };

    // Database / File / Warehouse は回数を数える（サイトと閲覧者が決まってから）。
    const api = limitedApiOf(
      c.req.path.slice(PLATFORM_BASE.length).split("/")[1]
    );

    if (api !== null) {
      yield* checkPlatformRate(ctx, api, c.req.raw, leases);
    }

    return ctx;
  });

export const createPlatformApp = (options: PlatformOptions) => {
  const app = new Hono<PlatformEnv>();
  const leases = options.rateLeases ?? makeRateLeases();

  app.use("*", async (c, next) => {
    const result = await Effect.runPromise(
      preparePlatform(c, options, leases).pipe(Effect.result)
    );

    if (result._tag === "Failure") {
      const { body, headers, status } = errorResponse(result.failure);

      c.res = c.json(body, status, headers);
    } else {
      c.set("platform", result.success);
      await next();
    }

    applyCommonHeaders(c.res.headers);

    return c.res;
  });

  registerIdentityRoutes(app, leases);
  registerDatabaseRoutes(app);
  registerFileRoutes(app);
  registerAiRoutes(app, options.upstreamFetch ?? globalFetch, leases);
  registerWarehouseRoutes(app);
  registerRoomRoutes(app);

  return app;
};
