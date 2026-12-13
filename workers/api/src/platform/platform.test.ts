import { once } from "node:events";

import { SESSION_COOKIE } from "@yoyou/access";
import { accessClaims, createSigner, fakeJwks } from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  collectingExecutionContext,
  countingD1,
} from "../../../delivery/src/testing/counting.ts";
import { createApp } from "../app.ts";
import type { Visibility } from "../domain.ts";
import { startTestEnv } from "../testing/env.ts";
import type { TestEnv } from "../testing/env.ts";
import {
  createDocument,
  deleteDocument,
  getDocument,
  listCollections,
  MAX_DOCUMENT_BYTES,
  patchDocument,
  queryDocuments,
  setDocument,
} from "./documents.ts";
import {
  deleteFile,
  listFiles,
  MAX_UPLOAD_BODY_BYTES,
  serveFile,
  uploadFile,
} from "./files.ts";
import { getIdentity, MAX_PROFILE_BODY_BYTES, putProfile } from "./identity.ts";
import {
  connectRoom,
  MAX_SUBSCRIPTIONS_PER_SITE,
  MAX_SUBSCRIPTIONS_PER_VIEWER,
  publishDbEvent,
} from "./realtime.ts";
import type { PlatformContext } from "./viewer.ts";

const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const EDITOR = "editor@example.test";
const STRANGER = "stranger@example.test";

interface PlatformCall {
  readonly method?: string;
  /** 閲覧者のメールアドレス（__Host- の Cookie に JWT を載せる）。省略で匿名。 */
  readonly as?: string;
  readonly json?: Schema.Json;
  readonly form?: FormData;
  readonly headers?: Readonly<Record<string, string>>;
  /** 書き込みに付ける Origin。既定はサイト自身のオリジン、null で付けない。 */
  readonly origin?: string | null;
}

interface Result {
  readonly status: number;
  /** JSON の応答は解析済みの値、それ以外は本文のテキスト。 */
  readonly body: unknown;
  readonly headers: Headers;
}

const WithId = Schema.Struct({ id: Schema.String });
const WithCreatedAt = Schema.Struct({ createdAt: Schema.String });
const DocumentList = Schema.Struct({ documents: Schema.Array(WithId) });

const idOf = (result: Result): string =>
  Schema.decodeUnknownSync(WithId)(result.body).id;

const documentIds = (result: Result): readonly string[] =>
  Schema.decodeUnknownSync(DocumentList)(result.body).documents.map(
    (doc) => doc.id
  );

const fileForm = (name: string, content: string, type: string): FormData => {
  const form = new FormData();
  form.append("file", new File([content], name, { type }));

  return form;
};

const methodOf = (options: PlatformCall): string =>
  options.method ?? (options.form === undefined ? "GET" : "POST");

const requestBody = (options: PlatformCall) => {
  if (options.form !== undefined) {
    return options.form;
  }

  return options.json === undefined ? undefined : JSON.stringify(options.json);
};

/** 10 分後（購読の登録の期限に使う）。 */
const future = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();

/** チャンクを逐次供給し、pull 回数と cancel されたかを記録するストリーム。 */
const trackedStream = (chunkBytes: number, totalChunks: number) => {
  let pulls = 0;
  let canceled = false;

  const stream = new ReadableStream<Uint8Array>(
    {
      cancel: () => {
        canceled = true;
      },
      pull: (controller) => {
        if (pulls >= totalChunks) {
          controller.close();

          return;
        }

        pulls += 1;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
    },
    { highWaterMark: 0 }
  );

  return {
    state: () => ({ canceled, pulls }),
    stream,
  };
};

type StreamingRequestInit = RequestInit & { readonly duplex: "half" };

const requestWithStream = (
  url: string,
  method: string,
  headers: HeadersInit,
  body: ReadableStream<Uint8Array>
) => {
  // Node / undici で ReadableStream を body に渡すときは duplex: "half" が要る。
  const init: StreamingRequestInit = {
    body,
    duplex: "half",
    headers,
    method,
  };

  return new Request(url, init);
};

const delayedBody = (payload: Uint8Array) => {
  const events = new EventTarget();
  const reading = once(events, "pull");
  const gate = once(events, "release");

  const stream = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        events.dispatchEvent(new Event("pull"));
        await gate;
        controller.enqueue(payload);
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );

  return {
    reading,
    release: () => {
      events.dispatchEvent(new Event("release"));
    },
    stream,
  };
};

const failureTag = async <A, E extends { readonly _tag: string }>(
  effect: Effect.Effect<A, E>
) => {
  const result = await Effect.runPromise(Effect.result(effect));

  return result._tag === "Failure" ? result.failure._tag : "Success";
};

/** R2 の put 完了直後に hook を差し込む薄い包み（アップロード途中の競合を再現する）。 */
const interceptingPut = (
  bucket: R2Bucket,
  afterPut: (key: string) => Promise<void>
): R2Bucket => ({
  createMultipartUpload: async (key, options) =>
    await bucket.createMultipartUpload(key, options),
  delete: async (keys) => {
    await bucket.delete(keys);
  },
  get: async (key, options) => await bucket.get(key, options),
  head: async (key) => await bucket.head(key),
  list: async (options) => await bucket.list(options),
  put: async (key, value, options) => {
    const result = await bucket.put(key, value, options);

    await afterPut(key);

    return result;
  },
  resumeMultipartUpload: (key, uploadId) =>
    bucket.resumeMultipartUpload(key, uploadId),
});

describe("プラットフォーム API", () => {
  let t: TestEnv;
  let signer: TestSigner;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    t = await startTestEnv();
    signer = await createSigner("test-key");
    app = createApp({ keyStore: fakeJwks([signer.jwk]).keyStore });
  });

  beforeEach(async () => {
    await t.reset();
  });

  afterAll(async () => {
    await t.dispose();
  });

  const seedSite = async (
    name: string,
    visibility: Visibility,
    invitations: Readonly<Record<string, "editor" | "viewer">> = {}
  ) => {
    const now = new Date().toISOString();

    await t.env.DB.batch([
      t.env.DB.prepare(
        `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(name, visibility, OWNER, now, now),
      ...Object.entries(invitations).map(([email, role]) =>
        t.env.DB.prepare(
          `INSERT INTO site_invitations (site, email, role, created_at)
           VALUES (?, ?, ?, ?)`
        ).bind(name, email, role, now)
      ),
    ]);
  };

  const jwtFor = async (email: string) =>
    await signer.sign(accessClaims(email, Math.floor(Date.now() / 1000)));

  const buildHeaders = async (site: string, options: PlatformCall) => {
    const headers = new Headers(options.headers);

    if (options.as !== undefined) {
      headers.set("Cookie", `${SESSION_COOKIE}=${await jwtFor(options.as)}`);
    }

    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
    }

    const origin =
      options.origin === undefined
        ? `https://${site}.example.test`
        : options.origin;

    if (methodOf(options) !== "GET" && origin !== null) {
      headers.set("Origin", headers.get("Origin") ?? origin);
    }

    return headers;
  };

  const call = async (
    site: string,
    path: string,
    options: PlatformCall = {}
  ): Promise<Result> => {
    const res = await app.request(
      `https://${site}.example.test/_yoyou/api${path}`,
      {
        body: requestBody(options),
        headers: await buildHeaders(site, options),
        method: methodOf(options),
      },
      t.env
    );

    const isJson =
      res.headers.get("content-type")?.startsWith("application/json") ?? false;

    const body: unknown = isJson ? await res.json() : await res.text();

    return { body, headers: res.headers, status: res.status };
  };

  const statusOf = async (
    site: string,
    path: string,
    options: PlatformCall = {}
  ) => {
    const result = await call(site, path, options);

    return result.status;
  };

  const createPost = async () => {
    await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

    const created = await call("lunch", "/db/posts", {
      as: VIEWER,
      json: { status: "draft", tags: ["a"], title: "Hello" },
      method: "POST",
    });

    return { created, id: idOf(created) };
  };

  const query = async (body: Schema.Json) =>
    await call("blog", "/db/items/query", { json: body, method: "POST" });

  const uploadMenu = async () => {
    await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

    const uploaded = await call("lunch", "/files", {
      as: VIEWER,
      form: fileForm("../menu.png", "PNGDATA", "image/png"),
    });

    return { id: idOf(uploaded), uploaded };
  };

  const ranged = async (range: string, extra: Record<string, string> = {}) => {
    const { id } = await uploadMenu();

    const served = await call("lunch", `/files/${id}`, {
      as: VIEWER,
      headers: { Range: range, ...extra },
    });

    return { id, served };
  };

  describe("呼び出し元サイトと閲覧者の同定", () => {
    it("公開期間外は public のサイト API も読めない", async () => {
      await seedSite("blog", "public");
      await t.env.DB.prepare(
        "UPDATE sites SET publish_until = '2000-01-01T00:00:00Z' WHERE name = 'blog'"
      ).run();
      await expect(statusOf("blog", "/identity")).resolves.toBe(404);
    });

    it("public は匿名でも読めるが書けない", async () => {
      await seedSite("blog", "public");

      await expect(call("blog", "/identity")).resolves.toMatchObject({
        body: {
          canWrite: false,
          displayName: null,
          email: null,
          loginUrl: "/_yoyou/login",
          role: null,
          site: "blog",
        },
        status: 200,
      });
      await expect(
        statusOf("blog", "/db/posts", { json: { a: 1 }, method: "POST" })
      ).resolves.toBe(401);
    });

    it("public でもログインしていれば誰でも書ける", async () => {
      await seedSite("blog", "public");

      await expect(
        call("blog", "/identity", { as: STRANGER })
      ).resolves.toMatchObject({
        body: { canWrite: true, email: STRANGER, role: null },
      });
      await expect(
        statusOf("blog", "/db/posts", {
          as: STRANGER,
          json: { a: 1 },
          method: "POST",
        })
      ).resolves.toBe(201);
    });

    it("invited は所有者と招待された人だけ。それ以外は 404", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

      await expect(
        call("lunch", "/identity", { as: VIEWER })
      ).resolves.toMatchObject({
        body: { canWrite: true, email: VIEWER, role: "viewer" },
        status: 200,
      });
      await expect(
        call("lunch", "/identity", { as: "Owner@Example.test" })
      ).resolves.toMatchObject({ body: { role: "owner" }, status: 200 });

      const denied = await Promise.all([
        statusOf("lunch", "/identity"),
        statusOf("lunch", "/identity", { as: STRANGER }),
        statusOf("lunch", "/db/posts", { as: STRANGER }),
      ]);

      expect(denied).toStrictEqual([404, 404, 404]);
    });

    it("private は所有者と editor だけ（viewer は 404）", async () => {
      await seedSite("diary", "private", {
        [EDITOR]: "editor",
        [VIEWER]: "viewer",
      });

      await expect(
        call("diary", "/identity", { as: EDITOR })
      ).resolves.toMatchObject({ body: { role: "editor" }, status: 200 });

      const statuses = await Promise.all([
        statusOf("diary", "/identity", { as: OWNER }),
        statusOf("diary", "/identity", { as: VIEWER }),
      ]);

      expect(statuses).toStrictEqual([200, 404]);
    });

    it("Access のヘッダを Cookie より優先し、ヘッダと Cookie が別人なら匿名として扱う", async () => {
      await seedSite("blog", "public");

      const viaHeader = await call("blog", "/identity", {
        headers: { "Cf-Access-Jwt-Assertion": await jwtFor(VIEWER) },
      });

      expect(viaHeader).toMatchObject({ body: { email: VIEWER }, status: 200 });

      // Cookie（STRANGER）とヘッダ（VIEWER）が食い違う: どちらの身元も採らない。
      const conflicting = await call("blog", "/identity", {
        as: STRANGER,
        headers: { "Cf-Access-Jwt-Assertion": await jwtFor(VIEWER) },
      });

      expect(conflicting).toMatchObject({
        body: { canWrite: false, email: null },
        status: 200,
      });
    });

    it("別オリジンのページが Access のヘッダを付けて送れるようにはしない（プリフライトを許可しない）", async () => {
      await seedSite("blog", "public");

      const preflight = await app.request(
        "https://blog.example.test/_yoyou/api/identity",
        {
          headers: {
            "Access-Control-Request-Headers": "cf-access-jwt-assertion",
            "Access-Control-Request-Method": "GET",
            Origin: "https://evil.example.test",
          },
          method: "OPTIONS",
        },
        t.env
      );

      expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
      expect(preflight.headers.get("access-control-allow-headers")).toBeNull();
    });

    it("無いサイト・サイトでないホストは 404", async () => {
      const res = await app.request(
        "https://api.example.test/_yoyou/api/identity",
        {},
        t.env
      );

      expect(res.status).toBe(404);
      await expect(statusOf("nothing", "/identity")).resolves.toBe(404);
    });

    it("検証できない JWT は匿名として扱う", async () => {
      await seedSite("blog", "public");
      const other = await createSigner("test-key");

      const forged = await other.sign(
        accessClaims(OWNER, Math.floor(Date.now() / 1000))
      );

      await expect(
        call("blog", "/identity", {
          headers: { Cookie: `${SESSION_COOKIE}=${forged}` },
        })
      ).resolves.toMatchObject({ body: { email: null }, status: 200 });
    });

    it("CF_Authorization Cookie（別サイトから押し込める）では同定しない", async () => {
      await seedSite("blog", "public");
      const jwt = await jwtFor(OWNER);

      await expect(
        call("blog", "/identity", {
          headers: { Cookie: `CF_Authorization=${jwt}` },
        })
      ).resolves.toMatchObject({ body: { email: null }, status: 200 });
    });

    it("表示名を登録すると Identity に出る", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

      await expect(
        call("lunch", "/identity/profile", {
          as: VIEWER,
          json: { displayName: "  ビューア  " },
          method: "PUT",
        })
      ).resolves.toMatchObject({
        body: { displayName: "ビューア", email: VIEWER },
        status: 200,
      });
      await expect(
        call("lunch", "/identity", { as: VIEWER })
      ).resolves.toMatchObject({ body: { displayName: "ビューア" } });
    });

    it("表示名はサイトごとで、別のサイトには出ない", async () => {
      await Promise.all([
        seedSite("alpha", "public"),
        seedSite("beta", "public"),
      ]);
      await call("alpha", "/identity/profile", {
        as: VIEWER,
        json: { displayName: "アルファでの名前" },
        method: "PUT",
      });

      await expect(
        call("beta", "/identity", { as: VIEWER })
      ).resolves.toMatchObject({ body: { displayName: null, email: VIEWER } });
    });

    it("セッション Cookie が多すぎるときは誰とも同定しない", async () => {
      await seedSite("blog", "public");
      const jwt = await jwtFor(OWNER);

      const cookie = [
        ...Array.from({ length: 4 }, (_, i) => `${SESSION_COOKIE}=junk${i}`),
        `${SESSION_COOKIE}=${jwt}`,
      ].join("; ");

      await expect(
        call("blog", "/identity", { headers: { Cookie: cookie } })
      ).resolves.toMatchObject({ body: { email: null }, status: 200 });
    });

    it("空の表示名は 400、匿名の登録は 401", async () => {
      await seedSite("blog", "public");

      const statuses = await Promise.all([
        statusOf("blog", "/identity/profile", {
          as: VIEWER,
          json: { displayName: "   " },
          method: "PUT",
        }),
        statusOf("blog", "/identity/profile", {
          json: { displayName: "x" },
          method: "PUT",
        }),
      ]);

      expect(statuses).toStrictEqual([400, 401]);
    });
  });

  describe("別オリジンからの書き込み", () => {
    it("同じ親ドメインの別サイトからの書き込みは 403", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

      const statuses = await Promise.all([
        statusOf("lunch", "/db/votes", {
          as: VIEWER,
          json: { a: 1 },
          method: "POST",
          origin: "https://evil.example.test",
        }),
        statusOf("lunch", "/db/votes", {
          as: VIEWER,
          headers: { "Sec-Fetch-Site": "same-site" },
          json: { a: 1 },
          method: "POST",
        }),
      ]);

      expect(statuses).toStrictEqual([403, 403]);
      await expect(call("lunch", "/db", { as: VIEWER })).resolves.toMatchObject(
        { body: { collections: [] } }
      );
    });

    it("同一オリジンと、Origin を付けないクライアントは通す", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

      const statuses = await Promise.all([
        statusOf("lunch", "/db/votes", {
          as: VIEWER,
          headers: { "Sec-Fetch-Site": "same-origin" },
          json: { a: 1 },
          method: "POST",
        }),
        statusOf("lunch", "/db/votes", {
          as: VIEWER,
          json: { a: 2 },
          method: "POST",
          origin: null,
        }),
      ]);

      expect(statuses).toStrictEqual([201, 201]);
    });

    it("応答は別オリジンに埋め込ませず、キャッシュさせない", async () => {
      await seedSite("blog", "public");
      const { headers } = await call("blog", "/identity");

      expect(headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(headers.get("cache-control")).toBe("private, no-store");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
    });
  });

  describe("Database", () => {
    it("作成して取得できる", async () => {
      const { created, id } = await createPost();

      expect(created).toMatchObject({
        body: { data: { status: "draft", title: "Hello" } },
        status: 201,
      });
      await expect(
        call("lunch", `/db/posts/${id}`, { as: VIEWER })
      ).resolves.toMatchObject({ body: { data: { title: "Hello" }, id } });
    });

    it("PATCH は Merge Patch（null のキーは消える）", async () => {
      const { id } = await createPost();

      await expect(
        call("lunch", `/db/posts/${id}`, {
          as: VIEWER,
          json: { status: "published", tags: null },
          method: "PATCH",
        })
      ).resolves.toMatchObject({
        body: { data: { status: "published", title: "Hello" } },
      });

      const patched = await call("lunch", `/db/posts/${id}`, { as: VIEWER });

      expect(patched.body).not.toHaveProperty("data.tags");
    });

    it("PUT は丸ごと置き換える", async () => {
      const { id } = await createPost();

      await call("lunch", `/db/posts/${id}`, {
        as: VIEWER,
        json: { title: "Replaced" },
        method: "PUT",
      });

      const replaced = await call("lunch", `/db/posts/${id}`, { as: VIEWER });

      expect(replaced.body).toMatchObject({ data: { title: "Replaced" } });
      expect(replaced.body).not.toHaveProperty("data.status");
    });

    it("削除すると 404 になる。無い文書の更新・削除も 404", async () => {
      const { id } = await createPost();

      await expect(
        call("lunch", `/db/posts/${id}`, { as: VIEWER, method: "DELETE" })
      ).resolves.toMatchObject({ body: { deleted: true, id }, status: 200 });

      const statuses = await Promise.all([
        statusOf("lunch", `/db/posts/${id}`, { as: VIEWER }),
        statusOf("lunch", `/db/posts/${id}`, { as: VIEWER, method: "DELETE" }),
        statusOf("lunch", "/db/posts/missing", {
          as: VIEWER,
          json: { a: 1 },
          method: "PATCH",
        }),
      ]);

      expect(statuses).toStrictEqual([404, 404, 404]);
    });

    it("PUT は指定した ID で作り、作成日時は置き換えても変わらない", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

      const first = await call("lunch", "/db/settings/main", {
        as: VIEWER,
        json: { theme: "dark" },
        method: "PUT",
      });

      const second = await call("lunch", "/db/settings/main", {
        as: OWNER,
        json: { theme: "light" },
        method: "PUT",
      });

      expect(idOf(first)).toBe("main");
      expect(second.body).toMatchObject({
        createdAt: Schema.decodeUnknownSync(WithCreatedAt)(first.body)
          .createdAt,
        data: { theme: "light" },
      });
    });

    it("サイトごとに名前空間が分かれ、他サイトの文書に触れない", async () => {
      await Promise.all([
        seedSite("alpha", "public"),
        seedSite("beta", "public"),
      ]);
      await call("alpha", "/db/notes/shared", {
        as: STRANGER,
        json: { from: "alpha" },
        method: "PUT",
      });

      const fromBeta = await Promise.all([
        statusOf("beta", "/db/notes/shared"),
        statusOf("beta", "/db/notes/shared", {
          as: STRANGER,
          json: { x: 1 },
          method: "PATCH",
        }),
        statusOf("beta", "/db/notes/shared", {
          as: STRANGER,
          method: "DELETE",
        }),
      ]);

      expect(fromBeta).toStrictEqual([404, 404, 404]);
      await expect(call("beta", "/db/notes")).resolves.toMatchObject({
        body: { documents: [], hasMore: false },
      });
    });

    it("同じコレクション・ID でもサイトが違えば別の文書", async () => {
      await Promise.all([
        seedSite("alpha", "public"),
        seedSite("beta", "public"),
      ]);
      await Promise.all(
        ["alpha", "beta"].map(
          async (site) =>
            await call(site, "/db/notes/shared", {
              as: STRANGER,
              json: { from: site },
              method: "PUT",
            })
        )
      );

      await expect(call("alpha", "/db/notes/shared")).resolves.toMatchObject({
        body: { data: { from: "alpha" } },
      });
      await expect(call("beta", "/db")).resolves.toMatchObject({
        body: { collections: [{ count: 1, name: "notes" }] },
      });
    });

    it("一覧は作成順。order=desc・limit・offset でページを送れる", async () => {
      await seedSite("blog", "public");
      // 作成日時が同じでも rowid で作成順に並ぶ。
      await t.env.DB.batch(
        ["i1", "i2", "i3"].map((id) =>
          t.env.DB.prepare(
            `INSERT INTO db_documents (site, collection, id, data, created_at, updated_at)
             VALUES ('blog', 'items', ?, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
          ).bind(id)
        )
      );

      const pages = await Promise.all([
        call("blog", "/db/items"),
        call("blog", "/db/items?order=desc"),
        call("blog", "/db/items?limit=2&offset=1"),
        call("blog", "/db/items?limit=2"),
      ]);

      expect(pages.map(documentIds)).toStrictEqual([
        ["i1", "i2", "i3"],
        ["i3", "i2", "i1"],
        ["i2", "i3"],
        ["i1", "i2"],
      ]);
      expect(pages.map((page) => page.body)).toMatchObject([
        { hasMore: false },
        { hasMore: false },
        { hasMore: false },
        { hasMore: true },
      ]);
    });

    it("一覧の不正なクエリ文字列は 400", async () => {
      await seedSite("blog", "public");

      const statuses = await Promise.all([
        statusOf("blog", "/db/items?limit=0"),
        statusOf("blog", "/db/items?limit=abc"),
        statusOf("blog", "/db/items?order=sideways"),
        statusOf("blog", "/db/items?offset=1e300"),
        statusOf("blog", "/db/items?limit=501"),
      ]);

      expect(statuses).toStrictEqual([400, 400, 400, 400, 400]);
    });

    describe("query", () => {
      const ITEMS = {
        a: { author: { name: "ann" }, done: true, n: 1, tags: ["x"] },
        b: { author: { name: "bob" }, done: false, n: 2, tags: ["x", "y"] },
        c: { done: true, n: "1", tags: [] },
        d: { n: 3, tags: "x" },
      } satisfies Record<string, Schema.Json>;

      const seedItems = async () => {
        await seedSite("blog", "public");
        await Promise.all(
          Object.entries(ITEMS).map(
            async ([id, data]) =>
              await call("blog", `/db/items/${id}`, {
                as: OWNER,
                json: data,
                method: "PUT",
              })
          )
        );
      };

      it.each<[string, Schema.Json, readonly string[]]>([
        [
          "eq は型を区別する（数値 1）",
          [{ field: "n", op: "eq", value: 1 }],
          ["a"],
        ],
        [
          "eq は型を区別する（文字列 '1'）",
          [{ field: "n", op: "eq", value: "1" }],
          ["c"],
        ],
        ["真偽値", [{ field: "done", op: "eq", value: true }], ["a", "c"]],
        [
          "ne はフィールドの無い文書も含む",
          [{ field: "done", op: "ne", value: true }],
          ["b", "d"],
        ],
        [
          "null はフィールドが無い文書に当たる",
          [{ field: "author", op: "eq", value: null }],
          ["c", "d"],
        ],
        [
          "範囲（数値だけを比べる）",
          [{ field: "n", op: "gte", value: 2 }],
          ["b", "d"],
        ],
        ["in", [{ field: "n", op: "in", value: [1, 3] }], ["a", "d"]],
        [
          "入れ子のフィールド",
          [{ field: "author.name", op: "eq", value: "bob" }],
          ["b"],
        ],
        [
          "contains は配列の要素に当たる",
          [{ field: "tags", op: "contains", value: "x" }],
          ["a", "b"],
        ],
        [
          "複数条件は AND",
          [
            { field: "tags", op: "contains", value: "x" },
            { field: "n", op: "lt", value: 2 },
          ],
          ["a"],
        ],
      ])("%s", async (_name, where, expected) => {
        await seedItems();
        const result = await query({ where });

        expect(documentIds(result).toSorted()).toStrictEqual(expected);
      });

      it("orderBy と limit", async () => {
        await seedItems();

        await expect(
          query({
            limit: 2,
            orderBy: { direction: "desc", field: "author.name" },
            where: [{ field: "author", op: "ne", value: null }],
          })
        ).resolves.toMatchObject({
          body: { documents: [{ id: "b" }, { id: "a" }], hasMore: false },
        });
      });

      it.each<[string, Schema.Json]>([
        ["未知の演算子", { where: [{ field: "n", op: "like", value: "%" }] }],
        [
          "不正なフィールド名",
          { where: [{ field: "n') OR 1=1 --", op: "eq", value: 1 }] },
        ],
        ["範囲に null", { where: [{ field: "n", op: "lt", value: null }] }],
        [
          "条件が多すぎる",
          {
            where: Array.from({ length: 11 }, () => ({
              field: "n",
              op: "eq",
              value: 1,
            })),
          },
        ],
        [
          "バインド変数の上限を超える",
          {
            where: Array.from({ length: 4 }, () => ({
              field: "n",
              op: "in",
              value: Array.from({ length: 30 }, (_, i) => i),
            })),
          },
        ],
      ])("%s は 400", async (_name, body) => {
        await seedItems();
        const result = await query(body);

        expect(result.status).toBe(400);
      });
    });

    it("入力の検証", async () => {
      await seedSite("blog", "public");

      const write = async (path: string, json: Schema.Json, method = "POST") =>
        await statusOf("blog", path, { as: OWNER, json, method });

      const statuses = await Promise.all([
        write("/db/items", [1, 2]),
        write("/db/items", "text"),
        write("/db/bad name", { a: 1 }),
        write("/db/items/bad.id", { a: 1 }, "PUT"),
        write("/db/items", { big: "x".repeat(300 * 1024) }),
        statusOf("blog", "/db/items", {
          as: OWNER,
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      ]);

      expect(statuses).toStrictEqual([400, 400, 400, 400, 413, 400]);
    });

    it("サイトの文書数が上限に達したら新規は 413、既存の置き換えはできる", async () => {
      await seedSite("blog", "public");
      // 上限（20000 件）まで 1 文で埋める。
      await t.env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
         INSERT INTO db_documents (site, collection, id, data, created_at, updated_at)
         SELECT 'blog', 'fill', 'd' || i, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM n`
      ).run();

      const statuses = await Promise.all(
        [
          ["/db/fill", "POST"],
          ["/db/fill/new-id", "PUT"],
          ["/db/fill/d1", "PUT"],
          ["/db/fill/d2", "PATCH"],
        ].map(
          async ([path, method]) =>
            await statusOf("blog", path ?? "", {
              as: OWNER,
              json: { a: 1 },
              method,
            })
        )
      );

      expect(statuses).toStrictEqual([413, 413, 200, 200]);
    });

    it("PATCH を重ねて文書の上限を超えさせない", async () => {
      await seedSite("blog", "public");
      await call("blog", "/db/items/big", {
        as: OWNER,
        json: { a: "x".repeat(40 * 1024) },
        method: "PUT",
      });

      const patch = async (id: string) =>
        await statusOf("blog", `/db/items/${id}`, {
          as: OWNER,
          json: { b: "y".repeat(40 * 1024) },
          method: "PATCH",
        });

      const statuses = await Promise.all([patch("big"), patch("missing")]);

      expect(statuses).toStrictEqual([413, 404]);
      await expect(call("blog", "/db/items/big")).resolves.not.toHaveProperty(
        "body.data.b"
      );
    });
  });

  describe("File uploads", () => {
    it("アップロードすると R2 の uploads/<site>/ に置かれ、一覧に出る", async () => {
      const { id, uploaded } = await uploadMenu();

      expect(uploaded).toMatchObject({
        body: {
          contentType: "image/png",
          name: "menu.png",
          size: 7,
          url: `/_yoyou/api/files/${id}`,
        },
        status: 201,
      });
      await expect(
        t.env.SITES.head(`uploads/lunch/${id}`)
      ).resolves.not.toBeNull();
      await expect(
        call("lunch", "/files", { as: VIEWER })
      ).resolves.toMatchObject({
        body: { files: [{ id, name: "menu.png" }], hasMore: false },
      });
    });

    it("画像はそのまま表示でき、ETag で 304 を返す", async () => {
      const { id } = await uploadMenu();
      const served = await call("lunch", `/files/${id}`, { as: VIEWER });

      expect(served).toMatchObject({ body: "PNGDATA", status: 200 });
      expect(served.headers.get("content-type")).toBe("image/png");
      expect(served.headers.get("content-disposition")).toMatch(/^inline;/u);
      await expect(
        statusOf("lunch", `/files/${id}`, {
          as: VIEWER,
          headers: { "If-None-Match": served.headers.get("etag") ?? "" },
        })
      ).resolves.toBe(304);
    });

    describe("Range（PNGDATA = 7 バイト）", () => {
      it("bytes=a-b は 206 で該当の範囲だけ返す", async () => {
        const { served } = await ranged("bytes=1-3");

        expect(served).toMatchObject({ body: "NGD", status: 206 });
        expect(served.headers.get("content-range")).toBe("bytes 1-3/7");
        expect(served.headers.get("content-length")).toBe("3");
        expect(served.headers.get("accept-ranges")).toBe("bytes");
      });

      it("206 でも Content-Type と CSP は 200 と同じ", async () => {
        const { served } = await ranged("bytes=1-3");

        expect(served.headers.get("content-type")).toBe("image/png");
        expect(served.headers.get("content-security-policy")).toContain(
          "sandbox"
        );
      });

      it.each([
        ["bytes=5-100", "TA"],
        ["bytes=4-", "ATA"],
      ])("%s は最後までに丸めて 206", async (range, body) => {
        const { served } = await ranged(range);

        expect(served).toMatchObject({ body, status: 206 });
      });

      it("suffix（bytes=-n）は末尾 n バイトを返す", async () => {
        const { served } = await ranged("bytes=-3");

        expect(served).toMatchObject({ body: "ATA", status: 206 });
        expect(served.headers.get("content-range")).toBe("bytes 4-6/7");
      });

      it("満たせない範囲は 416 で Content-Range: bytes */size", async () => {
        const { served } = await ranged("bytes=7-9");

        expect(served).toMatchObject({ body: "", status: 416 });
        expect(served.headers.get("content-range")).toBe("bytes */7");
      });

      it.each(["bytes=0-1,5-6", "bytes=5-2", "items=0-1"])(
        "%s は無視して 200 で全体を返す",
        async (range) => {
          const { served } = await ranged(range);

          expect(served).toMatchObject({ body: "PNGDATA", status: 200 });
          expect(served.headers.get("accept-ranges")).toBe("bytes");
        }
      );

      it("If-Range が ETag と違えば 200、一致すれば 206", async () => {
        const { id, served } = await ranged("bytes=0-1");
        const etag = served.headers.get("etag") ?? "";

        await expect(
          call("lunch", `/files/${id}`, {
            as: VIEWER,
            headers: { "If-Range": '"stale"', Range: "bytes=0-1" },
          })
        ).resolves.toMatchObject({ body: "PNGDATA", status: 200 });
        await expect(
          call("lunch", `/files/${id}`, {
            as: VIEWER,
            headers: { "If-Range": etag, Range: "bytes=0-1" },
          })
        ).resolves.toMatchObject({ body: "PN", status: 206 });
      });

      it("If-None-Match が一致すれば Range があっても 304", async () => {
        const { id, served } = await ranged("bytes=0-1");

        await expect(
          statusOf("lunch", `/files/${id}`, {
            as: VIEWER,
            headers: {
              "If-None-Match": served.headers.get("etag") ?? "",
              Range: "bytes=0-1",
            },
          })
        ).resolves.toBe(304);
      });

      it("条件付きの要求なら、満たせない範囲より条件を先に判定する", async () => {
        const { id, served } = await ranged("bytes=0-1");

        // If-None-Match が一致: 範囲が満たせなくても 304。
        await expect(
          statusOf("lunch", `/files/${id}`, {
            as: VIEWER,
            headers: {
              "If-None-Match": served.headers.get("etag") ?? "",
              Range: "bytes=7-9",
            },
          })
        ).resolves.toBe(304);
        // If-Range が古い: Range を無視して 200 で全体。
        await expect(
          call("lunch", `/files/${id}`, {
            as: VIEWER,
            headers: { "If-Range": '"stale"', Range: "bytes=7-9" },
          })
        ).resolves.toMatchObject({ body: "PNGDATA", status: 200 });
      });
    });

    it("削除すると取れなくなり、R2 の本体も消える", async () => {
      const { id } = await uploadMenu();

      await expect(
        call("lunch", `/files/${id}`, { as: VIEWER, method: "DELETE" })
      ).resolves.toMatchObject({ body: { deleted: true }, status: 200 });
      await expect(
        statusOf("lunch", `/files/${id}`, { as: VIEWER })
      ).resolves.toBe(404);
      await expect(t.env.SITES.head(`uploads/lunch/${id}`)).resolves.toBeNull();
    });

    it.each([
      ["x.html", "text/html"],
      ["x.svg", "image/svg+xml"],
    ])(
      "%s はダウンロードとして返し、スクリプトを動かさない",
      async (name, type) => {
        await seedSite("blog", "public");

        const id = idOf(
          await call("blog", "/files", {
            as: OWNER,
            form: fileForm(name, "<script>alert(1)</script>", type),
          })
        );

        const { headers } = await call("blog", `/files/${id}`);

        expect(headers.get("content-type")).toBe("application/octet-stream");
        expect(headers.get("content-disposition")).toMatch(/^attachment;/u);
        expect(headers.get("content-security-policy")).toContain("sandbox");
      }
    );

    it("他サイトのファイルは取れず、匿名やファイル無しのアップロードは拒む", async () => {
      await Promise.all([
        seedSite("alpha", "public"),
        seedSite("beta", "public"),
      ]);

      const id = idOf(
        await call("alpha", "/files", {
          as: OWNER,
          form: fileForm("a.txt", "secret", "text/plain"),
        })
      );

      const statuses = await Promise.all([
        statusOf("beta", `/files/${id}`),
        statusOf("beta", `/files/${id}`, { as: OWNER, method: "DELETE" }),
        statusOf("alpha", `/files/${id}`),
        statusOf("alpha", "/files", {
          form: fileForm("b.txt", "x", "text/plain"),
        }),
        statusOf("alpha", "/files", { as: OWNER, form: new FormData() }),
      ]);

      expect(statuses).toStrictEqual([404, 404, 200, 401, 400]);
    });

    it("日本語のファイル名は filename* で渡す", async () => {
      await seedSite("blog", "public");

      const id = idOf(
        await call("blog", "/files", {
          as: OWNER,
          form: fileForm("献立 (1).txt", "x", "text/plain"),
        })
      );

      const { headers } = await call("blog", `/files/${id}`);

      expect(headers.get("content-disposition")).toBe(
        `inline; filename="__ (1).txt"; filename*=UTF-8''%E7%8C%AE%E7%AB%8B%20%281%29.txt`
      );
    });

    it("サイトのファイルの合計が上限を超えるアップロードは 413 で、R2 にも残らない", async () => {
      await seedSite("blog", "public");
      await t.env.DB.prepare(
        `INSERT INTO site_files (site, id, name, content_type, size, created_at)
         VALUES ('blog', 'huge', 'huge.bin', 'application/octet-stream', ?, '2026-01-01T00:00:00.000Z')`
      )
        .bind(1024 * 1024 * 1024)
        .run();

      await expect(
        statusOf("blog", "/files", {
          as: OWNER,
          form: fileForm("a.txt", "x", "text/plain"),
        })
      ).resolves.toBe(413);

      const listed = await t.env.SITES.list({ prefix: "uploads/blog/" });

      expect(listed.objects).toStrictEqual([]);
    });
  });

  /** D1 を数え、Room の publish の呼び出しを記録する env で呼ぶ。 */
  const counted = () => {
    const d1 = countingD1(t.env.DB);
    const published: string[] = [];
    const context = collectingExecutionContext();

    const rooms = {
      get: (id: string) => ({
        publish: async (payload: string) => {
          published.push(`${id} ${payload}`);

          return await Promise.resolve(0);
        },
      }),
      idFromName: (name: string) => name,
    };

    // SAFETY: 書き込みの通知は idFromName と get(...).publish しか呼ばない（realtime.ts）。
    const env = {
      ...t.env,
      DB: d1.db,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
      ROOMS: rooms as unknown as typeof t.env.ROOMS,
    };

    const request = async (
      path: string,
      options: PlatformCall = {}
    ): Promise<Response> =>
      await app.request(
        `https://lunch.example.test/_yoyou/api${path}`,
        {
          body: requestBody(options),
          headers: await buildHeaders("lunch", options),
          method: methodOf(options),
        },
        env,
        {
          ...context.executionCtx,
          passThroughOnException: () => {
            // 例外をオリジンに流す先は無い。
          },
          props: {},
        }
      );

    return { ...context, d1, published, request };
  };

  const seedSubscription = async (expiresAt: string) => {
    await t.env.DB.prepare(
      "INSERT INTO db_subscriptions (site, collection, expires_at) VALUES ('lunch', 'posts', ?)"
    )
      .bind(expiresAt)
      .run();
  };

  describe("外部呼び出しの回数（docs/COST.md）", () => {
    it("招待された閲覧者の DB の読みは D1 2 往復（サイトと招待を 1 往復＋クエリ）", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });
      const { d1, request } = counted();

      const res = await request("/db/posts", { as: VIEWER });

      expect(res.status).toBe(200);
      expect(d1.counts.roundTrips).toBe(2);
    });

    it("public の匿名の読みも D1 2 往復（招待は引かない）", async () => {
      await seedSite("lunch", "public");
      const { d1, request } = counted();

      const res = await request("/db/posts");

      expect(res.status).toBe(200);
      expect(d1.counts).toMatchObject({ roundTrips: 2, statements: 2 });
    });

    it("購読者のいないコレクションへの書き込みでは Room の Durable Object を呼ばない", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });
      const { published, request, settle } = counted();

      const res = await request("/db/posts", {
        as: VIEWER,
        json: { title: "a" },
        method: "POST",
      });

      expect(res.status).toBe(201);
      await settle();
      expect(published).toStrictEqual([]);
    });

    it("購読の登録があれば知らせる", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });
      await seedSubscription(future());
      const { published, request, settle } = counted();

      await request("/db/posts", {
        as: VIEWER,
        json: { title: "a" },
        method: "POST",
      });
      await settle();

      expect(published).toHaveLength(1);
      expect(published[0]).toContain("db:lunch:posts");
    });

    it("期限の過ぎた登録には一度だけ知らせて（期限切れの接続を閉じさせて）から消す", async () => {
      await seedSite("lunch", "invited", { [VIEWER]: "viewer" });
      await seedSubscription(new Date(Date.now() - 1000).toISOString());
      const { published, request, settle } = counted();

      const write = async () => {
        await request("/db/posts", {
          as: VIEWER,
          json: { title: "a" },
          method: "POST",
        });
        await settle();
      };

      await write();
      expect(published).toHaveLength(1);

      const remaining = await t.env.DB.prepare(
        "SELECT COUNT(*) AS count FROM db_subscriptions"
      ).first<{ count: number }>();

      expect(remaining?.count).toBe(0);

      await write();
      expect(published).toHaveLength(1);
    });
  });

  const seedSiteAt = async (
    name: string,
    visibility: Visibility,
    createdAt: string
  ) => {
    await t.env.DB.prepare(
      `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(name, visibility, OWNER, createdAt, createdAt)
      .run();
  };

  const streamedRequest = async (
    site: string,
    path: string,
    method: string,
    payload: Uint8Array,
    contentType: string,
    as?: string
  ) => {
    const headers = await buildHeaders(site, { as, method });

    headers.set("Content-Type", contentType);

    const { reading, release, stream } = delayedBody(payload);

    const init: RequestInit & { duplex: "half" } = {
      body: stream,
      duplex: "half",
      headers,
      method,
    };

    const req = new Request(
      `https://${site}.example.test/_yoyou/api${path}`,
      init
    );

    const response = app.request(req, undefined, t.env);

    await reading;

    return { release, response };
  };

  describe("サイトの削除と作り直しを挟む認可の失効（incarnation の原子的検証）", () => {
    const OLD_INCARNATION = "2026-01-01T00:00:00.000Z";
    const NEW_INCARNATION = "2026-01-02T00:00:00.000Z";

    const recreatePrivate = async (name: string) => {
      await t.env.DB.batch([
        t.env.DB.prepare("DELETE FROM sites WHERE name = ?").bind(name),
        t.env.DB.prepare(
          `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
           VALUES (?, 'private', ?, ?, ?)`
        ).bind(name, OWNER, NEW_INCARNATION, NEW_INCARNATION),
      ]);
    };

    const staleContext = (
      site: string,
      email: string | null = STRANGER
    ): PlatformContext => ({
      access: {
        canWrite: email !== null,
        email,
        incarnation: OLD_INCARNATION,
        role: null,
        site,
        visibility: "public",
      },
      env: t.env,
      now: NEW_INCARNATION,
    });

    it("認可後に本文を遅らせた匿名 POST /db/:collection/query は、作り直された private サイトの文書を読めない", async () => {
      await seedSiteAt("race", "public", OLD_INCARNATION);

      const pending = await streamedRequest(
        "race",
        "/db/posts/query",
        "POST",
        new TextEncoder().encode("{}"),
        "application/json"
      );

      await recreatePrivate("race");
      await call("race", "/db/posts/secret", {
        as: OWNER,
        json: { secret: "new-tenant-only" },
        method: "PUT",
      });

      pending.release();

      const res = await pending.response;

      expect(res.status).toBe(404);
    });

    const MULTIPART_UPLOAD = [
      "------yoyouboundary",
      'Content-Disposition: form-data; name="file"; filename="evil.txt"',
      "Content-Type: text/plain",
      "",
      "EVIL",
      "------yoyouboundary--",
      "",
    ].join("\r\n");

    it.each([
      [
        "POST /db/posts",
        "POST",
        "/db/posts",
        JSON.stringify({ evil: true }),
        "application/json",
      ],
      [
        "PUT /db/posts/shared",
        "PUT",
        "/db/posts/shared",
        JSON.stringify({ evil: true }),
        "application/json",
      ],
      [
        "PATCH /db/posts/shared",
        "PATCH",
        "/db/posts/shared",
        JSON.stringify({ evil: true }),
        "application/json",
      ],
      [
        "PUT /identity/profile",
        "PUT",
        "/identity/profile",
        JSON.stringify({ displayName: "hijacked" }),
        "application/json",
      ],
      [
        "POST /files",
        "POST",
        "/files",
        MULTIPART_UPLOAD,
        "multipart/form-data; boundary=----yoyouboundary",
      ],
    ] as const)(
      "認可後に本文を遅らせた %s は作り直されたサイトに書けず R2 にも残らない",
      async (_label, method, path, rawBody, contentType) => {
        await seedSiteAt("race", "public", OLD_INCARNATION);

        const pending = await streamedRequest(
          "race",
          path,
          method,
          new TextEncoder().encode(rawBody),
          contentType,
          STRANGER
        );

        await recreatePrivate("race");
        await call("race", "/db/posts/shared", {
          as: OWNER,
          json: { owner: "new" },
          method: "PUT",
        });

        pending.release();

        const res = await pending.response;

        expect(res.status).toBe(404);
        await expect(
          call("race", "/db/posts", { as: OWNER })
        ).resolves.toMatchObject({
          body: { documents: [{ data: { owner: "new" }, id: "shared" }] },
        });
        await expect(
          t.env.DB.prepare(
            "SELECT display_name AS displayName FROM profiles WHERE site = 'race' AND email = ?"
          )
            .bind(STRANGER)
            .first<{ displayName: string }>()
        ).resolves.toBeNull();
        await expect(
          call("race", "/files", { as: OWNER })
        ).resolves.toMatchObject({ body: { files: [] } });
        await expect(
          t.env.SITES.list({ prefix: "uploads/race/" })
        ).resolves.toMatchObject({ objects: [] });
      }
    );

    it("旧 incarnation の認可スナップショットでは D1 の全読み書きと削除（documents / profiles / files / subscriptions）が 404 で拒まれる", async () => {
      await seedSiteAt("race", "public", OLD_INCARNATION);
      await recreatePrivate("race");

      await call("race", "/db/posts/doc1", {
        as: OWNER,
        json: { secret: "v2" },
        method: "PUT",
      });
      await t.env.DB.prepare(
        "INSERT INTO profiles (site, email, display_name, updated_at) VALUES ('race', ?, 'new-name', ?)"
      )
        .bind(STRANGER, NEW_INCARNATION)
        .run();

      const uploadedId = idOf(
        await call("race", "/files", {
          as: OWNER,
          form: fileForm("secret.txt", "TOPSECRET", "text/plain"),
        })
      );

      const ctx = staleContext("race", STRANGER);

      const tags = await Promise.all([
        failureTag(listCollections(ctx)),
        failureTag(queryDocuments(ctx, "posts", {})),
        failureTag(getDocument(ctx, "posts", "doc1")),
        failureTag(createDocument(ctx, "posts", { a: 1 })),
        failureTag(setDocument(ctx, "posts", "doc1", { a: 1 })),
        failureTag(patchDocument(ctx, "posts", "doc1", { a: 1 })),
        failureTag(deleteDocument(ctx, "posts", "doc1")),
        failureTag(getIdentity(ctx)),
        failureTag(putProfile(ctx, { displayName: "old-name" })),
        failureTag(listFiles(ctx, {})),
        failureTag(
          serveFile(ctx, uploadedId, {
            ifNoneMatch: undefined,
            ifRange: undefined,
            range: undefined,
          })
        ),
        failureTag(deleteFile(ctx, uploadedId)),
        failureTag(
          uploadFile(
            ctx,
            new File(["stale"], "stale.txt", { type: "text/plain" })
          )
        ),
      ]);

      expect(tags).toStrictEqual(
        Array.from({ length: tags.length }, () => "NotFound")
      );

      // 新サイトの文書・プロフィール・ファイル本体がすべて無傷で残っている。
      await expect(
        call("race", "/db/posts/doc1", { as: OWNER })
      ).resolves.toMatchObject({
        body: { data: { secret: "v2" } },
        status: 200,
      });
      await expect(
        call("race", `/files/${uploadedId}`, { as: OWNER })
      ).resolves.toMatchObject({ body: "TOPSECRET", status: 200 });
      await expect(
        t.env.DB.prepare(
          "SELECT display_name AS displayName FROM profiles WHERE site = 'race' AND email = ?"
        )
          .bind(STRANGER)
          .first<{ displayName: string }>()
      ).resolves.toStrictEqual({ displayName: "new-name" });
    });

    it("R2 へのアップロード途中にサイトが作り直された場合、記録は失敗（404）し R2 オブジェクトも削除される", async () => {
      await seedSiteAt("race", "public", OLD_INCARNATION);

      let uploadedKey: string | null = null;

      const racingSites = interceptingPut(t.env.SITES, async (key) => {
        uploadedKey = key;
        // checkQuota と SITES.put のあとに削除→再作成が完了した状態を再現する。
        await recreatePrivate("race");
      });

      const ctx: PlatformContext = {
        ...staleContext("race", STRANGER),
        env: { ...t.env, SITES: racingSites },
      };

      const tag = await failureTag(
        uploadFile(
          ctx,
          new File(["mid-race"], "mid.txt", { type: "text/plain" })
        )
      );

      expect(tag).toBe("NotFound");
      expect(uploadedKey).not.toBeNull();
      await expect(t.env.SITES.head(uploadedKey ?? "")).resolves.toBeNull();
      await expect(
        call("race", "/files", { as: OWNER })
      ).resolves.toMatchObject({ body: { files: [] } });
    });

    it("deleting_at が立ったサイトに対して旧 incarnation の操作は 404 で拒まれる", async () => {
      await seedSiteAt("race", "public", OLD_INCARNATION);
      await t.env.DB.prepare(
        "UPDATE sites SET deleting_at = ? WHERE name = 'race'"
      )
        .bind(NEW_INCARNATION)
        .run();

      const ctx = staleContext("race", STRANGER);

      const tags = await Promise.all([
        failureTag(queryDocuments(ctx, "posts", {})),
        failureTag(createDocument(ctx, "posts", { a: 1 })),
        failureTag(putProfile(ctx, { displayName: "x" })),
        failureTag(listFiles(ctx, {})),
      ]);

      expect(tags).toStrictEqual([
        "NotFound",
        "NotFound",
        "NotFound",
        "NotFound",
      ]);
    });

    it("旧 incarnation の db 購読登録・期限切れ掃除は、作り直されたサイトの db_subscriptions に触れない", async () => {
      await seedSiteAt("race", "public", OLD_INCARNATION);
      await recreatePrivate("race");

      const expired = new Date(Date.now() - 1000).toISOString();

      await t.env.DB.prepare(
        "INSERT INTO db_subscriptions (site, collection, expires_at) VALUES ('race', 'posts', ?)"
      )
        .bind(expired)
        .run();

      const published: string[] = [];

      const fakeRooms = {
        get: () => ({
          fetch: async () =>
            await Promise.resolve(new Response(null, { status: 200 })),
          publish: async (payload: string) => {
            published.push(payload);

            return await Promise.resolve(0);
          },
        }),
        idFromName: (name: string) => name,
      };

      // SAFETY: connectRoom / publishDbEvent は idFromName と get(...).fetch / publish しか呼ばない（realtime.ts）。
      const env = {
        ...t.env,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
        ROOMS: fakeRooms as unknown as typeof t.env.ROOMS,
      };

      const staleCtx: PlatformContext = {
        ...staleContext("race", STRANGER),
        env,
      };

      const connectTag = await failureTag(
        connectRoom(
          staleCtx,
          new Request("https://race.example.test/_yoyou/api/db/posts", {
            headers: { Upgrade: "websocket" },
          }),
          "db",
          "posts"
        )
      );

      expect(connectTag).toBe("NotFound");

      await Effect.runPromise(
        publishDbEvent(
          env,
          { incarnation: OLD_INCARNATION, site: "race" },
          "posts",
          {
            data: {},
            event: { deletedAt: NEW_INCARNATION, id: "1", type: "delete" },
          },
          NEW_INCARNATION
        )
      );

      expect(published).toStrictEqual([]);

      const sub = await t.env.DB.prepare(
        "SELECT expires_at AS expiresAt FROM db_subscriptions WHERE site = 'race' AND collection = 'posts'"
      ).first<{ expiresAt: string }>();

      expect(sub).toStrictEqual({ expiresAt: expired });
    });
  });

  describe("書き込み認可とストリーム上限の順序（匿名 DoS 対策）", () => {
    it("匿名リクエストは本文ストリームを 1 バイトも読まずに 401 を返す", async () => {
      await seedSite("blog", "public");

      const cases = [
        {
          contentType: "application/json",
          method: "PUT",
          path: "/identity/profile",
        },
        { contentType: "application/json", method: "POST", path: "/db/posts" },
        { contentType: "application/json", method: "PUT", path: "/db/posts/1" },
        {
          contentType: "application/json",
          method: "PATCH",
          path: "/db/posts/1",
        },
        {
          contentType: "multipart/form-data; boundary=----yoyou",
          method: "POST",
          path: "/files",
        },
      ] as const;

      const results = await Promise.all(
        cases.map(async ({ contentType, method, path }) => {
          const tracked = trackedStream(1024, 100);

          const res = await app.request(
            requestWithStream(
              `https://blog.example.test/_yoyou/api${path}`,
              method,
              {
                "Content-Type": contentType,
                Origin: "https://blog.example.test",
              },
              tracked.stream
            ),
            undefined,
            t.env
          );

          return { pulls: tracked.state().pulls, status: res.status };
        })
      );

      expect(results).toStrictEqual(
        cases.map(() => ({ pulls: 0, status: 401 }))
      );
    });

    it("Content-Length の無い巨大なプロフィール更新はストリーム途中で打ち切って 413 を返す", async () => {
      await seedSite("blog", "public");

      const tracked = trackedStream(1024, 200);
      const token = await jwtFor(STRANGER);

      const res = await app.request(
        requestWithStream(
          "https://blog.example.test/_yoyou/api/identity/profile",
          "PUT",
          {
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://blog.example.test",
          },
          tracked.stream
        ),
        undefined,
        t.env
      );

      const { canceled, pulls } = tracked.state();

      expect({
        canceled,
        pulledBeforeLimit:
          pulls <= Math.ceil(MAX_PROFILE_BODY_BYTES / 1024) + 1,
        status: res.status,
      }).toStrictEqual({
        canceled: true,
        pulledBeforeLimit: true,
        status: 413,
      });
    });

    it("Content-Length の無い巨大な multipart 本文（非ファイルフィールド含む）はストリーム途中で打ち切って 413 を返す", async () => {
      await seedSite("blog", "public");

      // 1 MiB × 40 チャンク（40 MiB）で上限（25 MiB + 64 KiB）を超過させる。
      const chunkSize = 1024 * 1024;
      const tracked = trackedStream(chunkSize, 40);
      const token = await jwtFor(STRANGER);

      const res = await app.request(
        requestWithStream(
          "https://blog.example.test/_yoyou/api/files",
          "POST",
          {
            "Content-Type": "multipart/form-data; boundary=----yoyou",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://blog.example.test",
          },
          tracked.stream
        ),
        undefined,
        t.env
      );

      const { canceled, pulls } = tracked.state();

      expect({
        canceled,
        pulledBeforeEnd:
          pulls <= Math.ceil(MAX_UPLOAD_BODY_BYTES / chunkSize) + 1,
        status: res.status,
      }).toStrictEqual({
        canceled: true,
        pulledBeforeEnd: true,
        status: 413,
      });
    });

    it("PUT /identity/profile はレート制限に達すると本文を読む前に 429 を返す", async () => {
      await seedSite("blog", "public");

      const fakeLimiter = {
        get: () => ({
          hit: async () =>
            await Promise.resolve({
              ok: false as const,
              resetAt: Date.now() + 30_000,
              retryAfter: 30,
            }),
        }),
        idFromName: (name: string) => name,
      };

      const tracked = trackedStream(1024, 10);
      const token = await jwtFor(STRANGER);

      // SAFETY: checkRouteRate は idFromName と get(...).hit のみ呼ぶ。
      const env = {
        ...t.env,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
        RATE_LIMITER: fakeLimiter as unknown as typeof t.env.RATE_LIMITER,
      };

      const res = await app.request(
        requestWithStream(
          "https://blog.example.test/_yoyou/api/identity/profile",
          "PUT",
          {
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://blog.example.test",
          },
          tracked.stream
        ),
        undefined,
        env
      );

      expect({
        pulls: tracked.state().pulls,
        retryAfter: res.headers.get("retry-after"),
        status: res.status,
      }).toStrictEqual({
        pulls: 0,
        retryAfter: "30",
        status: 429,
      });
    });

    it("空白で水増しした巨大な JSON 文書（Content-Length 無し）は JSON 解析前にストリーム途中で打ち切って 413 を返す", async () => {
      await seedSite("blog", "public");

      const token = await jwtFor(STRANGER);
      const chunkBytes = 8 * 1024;
      // 末尾に valid な {"a":1} が続く 512 KiB の空白パディング JSON。
      const tailChunk = new TextEncoder().encode('{"a":1}');

      const makePaddedStream = () => {
        let pulls = 0;
        let canceled = false;

        const stream = new ReadableStream<Uint8Array>(
          {
            cancel: () => {
              canceled = true;
            },
            pull: (controller) => {
              if (pulls < 64) {
                pulls += 1;
                controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));

                return;
              }

              if (pulls === 64) {
                pulls += 1;
                controller.enqueue(tailChunk);

                return;
              }

              controller.close();
            },
          },
          { highWaterMark: 0 }
        );

        return { state: () => ({ canceled, pulls }), stream };
      };

      const routes = [
        { method: "POST", path: "/db/posts" },
        { method: "PUT", path: "/db/posts/doc1" },
        { method: "PATCH", path: "/db/posts/doc1" },
      ] as const;

      const results = await Promise.all(
        routes.map(async ({ method, path }) => {
          const tracked = makePaddedStream();

          const res = await app.request(
            requestWithStream(
              `https://blog.example.test/_yoyou/api${path}`,
              method,
              {
                "Content-Type": "application/json",
                Cookie: `${SESSION_COOKIE}=${token}`,
                Origin: "https://blog.example.test",
              },
              tracked.stream
            ),
            undefined,
            t.env
          );

          const { canceled, pulls } = tracked.state();

          return {
            canceled,
            stoppedEarly: pulls <= MAX_DOCUMENT_BYTES / chunkBytes + 1,
            status: res.status,
          };
        })
      );

      expect(results).toStrictEqual(
        routes.map(() => ({
          canceled: true,
          stoppedEarly: true,
          status: 413,
        }))
      );
    });

    it("Content-Length が文書上限を超える要求はストリームを 1 バイトも読まずに 413 を返す", async () => {
      await seedSite("blog", "public");

      const tracked = trackedStream(1024, 100);
      const token = await jwtFor(STRANGER);

      const res = await app.request(
        requestWithStream(
          "https://blog.example.test/_yoyou/api/db/posts",
          "POST",
          {
            "Content-Length": String(MAX_DOCUMENT_BYTES + 1),
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://blog.example.test",
          },
          tracked.stream
        ),
        undefined,
        t.env
      );

      expect({
        pulls: tracked.state().pulls,
        status: res.status,
      }).toStrictEqual({
        pulls: 0,
        status: 413,
      });
    });
  });

  describe("Database 購読登録の期限切れ自動掃除と上限管理", () => {
    const fakeRooms = {
      get: () => ({
        fetch: async () =>
          await Promise.resolve(new Response(null, { status: 200 })),
        publish: async () => await Promise.resolve(0),
      }),
      idFromName: (name: string) => name,
    };

    const subscribeStatus = async (
      site: string,
      collection: string,
      ip: string
    ) => {
      const res = await app.request(
        `https://${site}.example.test/_yoyou/api/db/${collection}`,
        {
          headers: {
            "CF-Connecting-IP": ip,
            Origin: `https://${site}.example.test`,
            Upgrade: "websocket",
          },
        },
        {
          ...t.env,
          // SAFETY: connectRoom は ROOMS の idFromName と get(...).fetch のみ呼ぶ。
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
          ROOMS: fakeRooms as unknown as typeof t.env.ROOMS,
        }
      );

      return {
        retryAfter: res.headers.get("retry-after"),
        status: res.status,
      };
    };

    it("書き込みが起きない未使用コレクションの期限切れ登録は、別コレクションや別サイトの登録時に掃除される", async () => {
      await seedSite("blog", "public");
      await seedSite("other", "public");

      const expired = new Date(Date.now() - 60_000).toISOString();

      await t.env.DB.batch([
        ...Array.from({ length: 15 }, (_, index) =>
          t.env.DB.prepare(
            "INSERT INTO db_subscriptions (site, collection, expires_at, viewer) VALUES ('blog', ?, ?, 'ip:198.51.100.1')"
          ).bind(`unused-${index}`, expired)
        ),
        ...Array.from({ length: 5 }, (_, index) =>
          t.env.DB.prepare(
            "INSERT INTO db_subscriptions (site, collection, expires_at, viewer) VALUES ('other', ?, ?, 'ip:198.51.100.2')"
          ).bind(`stale-${index}`, expired)
        ),
      ]);

      const res = await subscribeStatus("blog", "active", "198.51.100.1");

      const counts = await t.env.DB.prepare(
        `SELECT
           COUNT(*) AS totalCount,
           SUM(CASE WHEN site = 'blog' THEN 1 ELSE 0 END) AS blogCount,
           SUM(CASE WHEN site = 'other' THEN 1 ELSE 0 END) AS otherCount
         FROM db_subscriptions`
      ).first<{
        blogCount: number;
        otherCount: number;
        totalCount: number;
      }>();

      expect({ ...counts, status: res.status }).toStrictEqual({
        blogCount: 1,
        otherCount: 0,
        status: 200,
        totalCount: 1,
      });
    });

    it("同一閲覧者の上限を超えた新規コレクション購読は 429 で拒否し、既存の有効な購読や別閲覧者は通す", async () => {
      await seedSite("blog", "public");

      const active = future();

      await t.env.DB.batch(
        Array.from({ length: MAX_SUBSCRIPTIONS_PER_VIEWER }, (_, index) =>
          t.env.DB.prepare(
            "INSERT INTO db_subscriptions (site, collection, expires_at, viewer) VALUES ('blog', ?, ?, 'ip:198.51.100.1')"
          ).bind(`c${index}`, active)
        )
      );

      const blocked = await subscribeStatus("blog", "extra", "198.51.100.1");
      const existing = await subscribeStatus("blog", "c0", "198.51.100.1");

      const otherViewer = await subscribeStatus(
        "blog",
        "extra",
        "198.51.100.2"
      );

      const total = await t.env.DB.prepare(
        "SELECT COUNT(*) AS count FROM db_subscriptions WHERE site = 'blog'"
      ).first<{ count: number }>();

      expect({
        blockedRetryAfter: blocked.retryAfter,
        blockedStatus: blocked.status,
        existingStatus: existing.status,
        otherViewerStatus: otherViewer.status,
        total: total?.count ?? 0,
      }).toStrictEqual({
        blockedRetryAfter: "60",
        blockedStatus: 429,
        existingStatus: 200,
        otherViewerStatus: 200,
        total: MAX_SUBSCRIPTIONS_PER_VIEWER + 1,
      });
    });

    it("サイト全体の上限を超えた新規コレクション購読は 429 で拒否し、期限切れが掃除されれば再び登録できる", async () => {
      await seedSite("blog", "public");

      const active = future();

      await t.env.DB.batch(
        Array.from({ length: MAX_SUBSCRIPTIONS_PER_SITE }, (_, index) =>
          t.env.DB.prepare(
            "INSERT INTO db_subscriptions (site, collection, expires_at, viewer) VALUES ('blog', ?, ?, ?)"
          ).bind(`s${index}`, active, `ip:198.51.100.${(index % 10) + 1}`)
        )
      );

      const blocked = await subscribeStatus(
        "blog",
        "overflow",
        "198.51.100.99"
      );

      const existing = await subscribeStatus("blog", "s0", "198.51.100.99");

      // 期限を過ぎさせると次の登録で掃除されて枠が空く。
      await t.env.DB.prepare(
        "UPDATE db_subscriptions SET expires_at = ? WHERE site = 'blog' AND collection = 's1'"
      )
        .bind(new Date(Date.now() - 1000).toISOString())
        .run();

      const afterExpiry = await subscribeStatus(
        "blog",
        "overflow",
        "198.51.100.99"
      );

      const total = await t.env.DB.prepare(
        "SELECT COUNT(*) AS count FROM db_subscriptions WHERE site = 'blog'"
      ).first<{ count: number }>();

      expect({
        afterExpiryStatus: afterExpiry.status,
        blockedStatus: blocked.status,
        existingStatus: existing.status,
        total: total?.count ?? 0,
      }).toStrictEqual({
        afterExpiryStatus: 200,
        blockedStatus: 429,
        existingStatus: 200,
        total: MAX_SUBSCRIPTIONS_PER_SITE,
      });
    });
  });
});
