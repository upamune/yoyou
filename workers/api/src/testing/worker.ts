/**
 * 結合テスト専用の Worker の入口（本番の入口は src/index.ts）。
 * Durable Objects（WebSocket / Data warehouse）は getPlatformProxy では動かないので、
 * テストは unstable_startWorker でこの入口を workerd に載せ、HTTP と WebSocket で叩く。
 *
 * 本番との違いはテストのための 3 点だけ。
 * - Access の公開鍵を TEST_JWKS（テストが作った鍵）から返す（ネットワークに出ない）
 * - x-test-host ヘッダで Host を差し替える（ローカルのサーバーは 127.0.0.1 で受けるため）。
 *   ブラウザの WebSocket はヘッダを付けられないので、クエリの __headers（JSON）もヘッダとして扱う
 * - POST /__test/sql で D1 に SQL を流す（マイグレーションとテストデータの投入）
 */
import { makeKeyStore } from "@yoyou/access";
import { Schema } from "effect";

import { createApp } from "../app.ts";
import { ATTACHMENT_HEADER } from "../objects/shared.ts";
import type { Bindings } from "../sites.ts";

export { Limiter } from "../objects/limiter.ts";

export { Room } from "../objects/room.ts";

export { Warehouse } from "../objects/warehouse.ts";

type TestBindings = Bindings & { readonly TEST_JWKS: string };

const SqlBatch = Schema.Struct({
  statements: Schema.Array(
    Schema.Struct({
      params: Schema.Array(
        Schema.Union([Schema.String, Schema.Finite, Schema.Null])
      ),
      sql: Schema.String,
    })
  ),
});

const decodeSqlBatch = Schema.decodeUnknownSync(SqlBatch);

const decodeHeaders = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
);

const HEADERS_PARAM = "__headers";
const ATTACHMENT_PARAM = "__attachment";

let app: ReturnType<typeof createApp> | undefined;

/**
 * テスト専用: 指定した Attachment で Room Durable Object へ直接接続する
 * （incarnation を持たない移行前のレガシー接続を workerd 上で再現するため）。
 */
const connectRawRoom = async (
  request: Request,
  url: URL,
  env: TestBindings
): Promise<Response> => {
  const parts = url.pathname.slice("/__test/room/".length).split("/");
  const [kind, site, name] = parts;
  const rawAttachment = url.searchParams.get(ATTACHMENT_PARAM);

  if (
    env.ROOMS === undefined ||
    kind === undefined ||
    site === undefined ||
    name === undefined ||
    rawAttachment === null
  ) {
    return new Response("bad test room request", { status: 400 });
  }

  const stub = env.ROOMS.get(env.ROOMS.idFromName(`${kind}:${site}:${name}`));

  return await stub.fetch(request.url, {
    headers: {
      [ATTACHMENT_HEADER]: rawAttachment,
      Upgrade: "websocket",
    },
  });
};

const runSql = async (request: Request, env: TestBindings) => {
  const body = decodeSqlBatch(await request.json());

  await env.DB.batch(
    body.statements.map((statement) =>
      env.DB.prepare(statement.sql).bind(...statement.params)
    )
  );

  return Response.json({ ok: true });
};

/**
 * クエリの __headers をヘッダに足し、x-test-host があればその Host（https）の
 * リクエストに作り直す（本番では Host がそのままサイトを指す）。
 */
const asSite = (request: Request, url: URL): Request => {
  const headers = new Headers(request.headers);
  const extra = url.searchParams.get(HEADERS_PARAM);

  url.searchParams.delete(HEADERS_PARAM);

  for (const [name, value] of Object.entries(decodeHeaders(extra ?? "{}"))) {
    headers.set(name, value);
  }

  const host = headers.get("x-test-host");

  if (host !== null) {
    url.protocol = "https:";
    // host の代入はポートを変えないので、先にポートを落とす。
    url.port = "";
    url.host = host;
  }

  return new Request(new Request(url, request), { headers });
};

export default {
  fetch: async (
    request: Request,
    env: TestBindings,
    ctx: ExecutionContext
  ): Promise<Response> => {
    const url = new URL(request.url);

    if (url.pathname === "/__test/sql" && request.method === "POST") {
      return await runSql(request, env);
    }

    if (url.pathname.startsWith("/__test/room/")) {
      return await connectRawRoom(request, url, env);
    }

    app ??= createApp({
      keyStore: makeKeyStore(
        async () => await Promise.resolve(new Response(env.TEST_JWKS))
      ),
    });

    const rewritten = asSite(request, url);

    return await app.fetch(rewritten, env, ctx);
  },
};
