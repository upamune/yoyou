/**
 * HTTP の API（Identity / Database / File / Warehouse）とエラーの扱い。
 * 偽の fetch で、送ったリクエスト（メソッド・パス・本文・ヘッダ）と応答の解釈を確かめる。
 */
import { describe, expect, it } from "vitest";

import { createClient } from "./client.ts";
import { YoyouError } from "./errors.ts";
import type { RecordedRequest } from "./testing/fakes.ts";
import {
  bodyJson,
  createFakeFetch,
  createTestClient,
  errorResponse,
  jsonResponse,
  uploadedFile,
} from "./testing/fakes.ts";

const DOC = {
  createdAt: "2026-11-15T05:00:00.000Z",
  data: { title: "Hello" },
  id: "abc",
  updatedAt: "2026-11-15T05:00:00.000Z",
};

/** 比べやすい形にしたリクエスト（メソッド・URL・JSON の本文）。 */
const summary = (request: RecordedRequest) => ({
  body: bodyJson(request),
  method: request.method,
  url: request.url,
});

const rejection = async (promise: Promise<unknown>): Promise<YoyouError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof YoyouError) {
      return error;
    }

    throw error;
  }

  throw new Error("reject されなかった");
};

describe("Identity", () => {
  it("get は GET /_yoyou/api/identity の応答を返す", async () => {
    const { client, fetch } = createTestClient();

    const identity = {
      canWrite: true,
      displayName: null,
      email: "friend@example.test",
      loginUrl: "/_yoyou/login",
      role: "viewer",
      site: "lunch",
    };

    fetch.respond(jsonResponse(identity));

    await expect(client.identity.get()).resolves.toStrictEqual(identity);
    expect(summary(fetch.last())).toStrictEqual({
      body: null,
      method: "GET",
      url: "/_yoyou/api/identity",
    });
  });

  it("setDisplayName は PUT /identity/profile に JSON で送る", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse({ displayName: "ともだち", email: "a@b" }));

    await client.identity.setDisplayName("ともだち");

    expect(summary(fetch.last())).toStrictEqual({
      body: { displayName: "ともだち" },
      method: "PUT",
      url: "/_yoyou/api/identity/profile",
    });
    expect(fetch.last().headers.get("content-type")).toBe("application/json");
  });

  it("login は今のパスとクエリを next にして /_yoyou/login へ遷移する", () => {
    const { assigned, client } = createTestClient(
      "https://lunch.example.test/menu/?day=1#top"
    );

    client.login();
    client.login("/after");
    client.logout();

    expect(assigned).toStrictEqual([
      "/_yoyou/login?next=%2Fmenu%2F%3Fday%3D1",
      "/_yoyou/login?next=%2Fafter",
      "/_yoyou/logout",
    ]);
  });
});

describe("Database", () => {
  it("collections は GET /db", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse({ collections: [{ count: 1, name: "posts" }] }));

    await expect(client.db.collections()).resolves.toStrictEqual({
      collections: [{ count: 1, name: "posts" }],
    });
    expect(fetch.last().url).toBe("/_yoyou/api/db");
  });

  it("list は order / limit / offset をクエリにする（無ければ付けない）", async () => {
    const { client, fetch } = createTestClient();
    const posts = client.db.collection("posts");

    fetch.respond(jsonResponse({ documents: [DOC], hasMore: false }));

    await expect(
      posts.list({ limit: 10, offset: 20, order: "desc" })
    ).resolves.toStrictEqual({ documents: [DOC], hasMore: false });

    await posts.list();

    expect(fetch.requests.map((request) => request.url)).toStrictEqual([
      "/_yoyou/api/db/posts?limit=10&offset=20&order=desc",
      "/_yoyou/api/db/posts",
    ]);
  });

  it("create / set / update / delete はそれぞれ POST / PUT / PATCH / DELETE", async () => {
    const { client, fetch } = createTestClient();

    const posts = client.db.collection<{ title: string; votes?: number }>(
      "posts"
    );

    fetch
      .respond(jsonResponse(DOC, 201))
      .respond(jsonResponse(DOC))
      .respond(jsonResponse(DOC))
      .respond(jsonResponse({ deleted: true, id: "abc" }));

    await expect(posts.create({ title: "Hello" })).resolves.toStrictEqual(DOC);
    await posts.set("abc", { title: "Replaced" });
    await posts.update("abc", { votes: null });
    await expect(posts.delete("abc")).resolves.toStrictEqual({
      deleted: true,
      id: "abc",
    });

    expect(fetch.requests.map(summary)).toStrictEqual([
      { body: { title: "Hello" }, method: "POST", url: "/_yoyou/api/db/posts" },
      {
        body: { title: "Replaced" },
        method: "PUT",
        url: "/_yoyou/api/db/posts/abc",
      },
      {
        body: { votes: null },
        method: "PATCH",
        url: "/_yoyou/api/db/posts/abc",
      },
      { body: null, method: "DELETE", url: "/_yoyou/api/db/posts/abc" },
    ]);
  });

  it("get は文書を返し、404 なら null、それ以外の失敗は投げる", async () => {
    const { client, fetch } = createTestClient();
    const posts = client.db.collection("posts");

    fetch
      .respond(jsonResponse(DOC))
      .respond(errorResponse(404, "NotFound"))
      .respond(errorResponse(500, "StorageError"));

    await expect(posts.get("abc")).resolves.toStrictEqual(DOC);
    await expect(posts.get("nope")).resolves.toBeNull();
    await expect(rejection(posts.get("abc"))).resolves.toMatchObject({
      code: "StorageError",
      status: 500,
    });
  });

  it("query は POST /db/:collection/query に条件を送る", async () => {
    const { client, fetch } = createTestClient();

    const query = {
      limit: 20,
      orderBy: { direction: "desc", field: "votes" },
      where: [
        { field: "status", op: "eq", value: "open" },
        { field: "tags", op: "in", value: ["a", "b"] },
      ],
    } as const;

    fetch.respond(jsonResponse({ documents: [], hasMore: false }));

    await client.db.collection("posts").query(query);

    expect(summary(fetch.last())).toStrictEqual({
      body: query,
      method: "POST",
      url: "/_yoyou/api/db/posts/query",
    });
  });

  it("ID はパスの 1 区間としてエンコードする", async () => {
    const { client, fetch } = createTestClient();

    await client.db.collection("posts").get("a/../b");

    expect(fetch.last().url).toBe("/_yoyou/api/db/posts/a%2F..%2Fb");
  });

  it("規則に合わないコレクション名はその場で YoyouError（400）", () => {
    const { client, fetch } = createTestClient();

    expect(() => client.db.collection("bad name")).toThrow(YoyouError);
    expect(fetch.requests).toStrictEqual([]);
  });
});

describe("File uploads", () => {
  it("upload は multipart の file フィールドに 1 つ送る（Content-Type はブラウザ任せ）", async () => {
    const { client, fetch } = createTestClient();

    const info = {
      contentType: "text/plain",
      createdAt: DOC.createdAt,
      id: "f1",
      name: "memo.txt",
      size: 2,
      url: "/_yoyou/api/files/f1",
    };

    fetch.respond(jsonResponse(info, 201));

    await expect(
      client.files.upload(new Blob(["hi"], { type: "text/plain" }), {
        name: "memo.txt",
      })
    ).resolves.toStrictEqual(info);
    expect(fetch.last()).toMatchObject({
      method: "POST",
      url: "/_yoyou/api/files",
    });
    expect(fetch.last().headers.get("content-type")).toBeNull();
    expect(uploadedFile(fetch.last()).name).toBe("memo.txt");
    await expect(uploadedFile(fetch.last()).text()).resolves.toBe("hi");
  });

  it("name を省くと File の名前のまま送る", async () => {
    const { client, fetch } = createTestClient();

    await client.files.upload(new File(["x"], "photo.png"));

    expect(uploadedFile(fetch.last()).name).toBe("photo.png");
  });

  it("list / url / delete", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse({ files: [], hasMore: false }));

    await expect(client.files.list({ limit: 5 })).resolves.toStrictEqual({
      files: [],
      hasMore: false,
    });
    await client.files.delete("f1");

    expect(client.files.url("f1")).toBe("/_yoyou/api/files/f1");
    expect(fetch.requests.map(summary)).toStrictEqual([
      { body: null, method: "GET", url: "/_yoyou/api/files?limit=5" },
      { body: null, method: "DELETE", url: "/_yoyou/api/files/f1" },
    ]);
  });
});

describe("Data warehouse", () => {
  const ENTRY = { key: "votes:pizza", updatedAt: DOC.createdAt, value: 3 };

  it("get は値の入った entry を返し、404 なら null", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse(ENTRY)).respond(errorResponse(404, "NotFound"));

    await expect(client.warehouse.get("votes:pizza")).resolves.toStrictEqual(
      ENTRY
    );
    expect(fetch.last().url).toBe("/_yoyou/api/warehouse/votes%3Apizza");
    await expect(client.warehouse.get("none")).resolves.toBeNull();
  });

  it("キー . と .. は URL のドットの区間になるので、送らずに YoyouError（400）", async () => {
    const { client, fetch } = createTestClient();

    await expect(client.warehouse.get("..")).rejects.toMatchObject({
      code: "BadRequest",
      status: 400,
    });
    await expect(client.warehouse.increment(".")).rejects.toMatchObject({
      status: 400,
    });
    expect(fetch.requests).toStrictEqual([]);
  });

  it("set は値の JSON をそのまま本文にして PUT する", async () => {
    const { client, fetch } = createTestClient();

    await client.warehouse.set("config", { theme: "dark" });
    await client.warehouse.set("count", 0);

    expect(fetch.requests.map(summary)).toStrictEqual([
      {
        body: { theme: "dark" },
        method: "PUT",
        url: "/_yoyou/api/warehouse/config",
      },
      { body: 0, method: "PUT", url: "/_yoyou/api/warehouse/count" },
    ]);
  });

  it("increment は by を省けば空のオブジェクト、指定すれば { by } を送る", async () => {
    const { client, fetch } = createTestClient();
    const url = "/_yoyou/api/warehouse/votes%3Apizza/increment";

    fetch.respond(jsonResponse(ENTRY));

    await expect(
      client.warehouse.increment("votes:pizza")
    ).resolves.toStrictEqual(ENTRY);
    await client.warehouse.increment("votes:pizza", -2);

    expect(fetch.requests.map(summary)).toStrictEqual([
      { body: {}, method: "POST", url },
      { body: { by: -2 }, method: "POST", url },
    ]);
  });

  it("list と delete", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse({ cursor: null, entries: [ENTRY] }));

    await expect(
      client.warehouse.list({ cursor: "votes:a", limit: 50, prefix: "votes:" })
    ).resolves.toStrictEqual({ cursor: null, entries: [ENTRY] });
    await client.warehouse.delete("votes:pizza");

    expect(fetch.requests.map(summary)).toStrictEqual([
      {
        body: null,
        method: "GET",
        url: "/_yoyou/api/warehouse?cursor=votes%3Aa&limit=50&prefix=votes%3A",
      },
      {
        body: null,
        method: "DELETE",
        url: "/_yoyou/api/warehouse/votes%3Apizza",
      },
    ]);
  });
});

describe("エラー", () => {
  it("401 は status と code を持つ YoyouError で、勝手に遷移しない", async () => {
    const { assigned, client, fetch } = createTestClient();

    fetch.respond(errorResponse(401, "Unauthorized", "ログインが必要です"));

    const error = await rejection(
      client.db.collection("posts").create({ title: "x" })
    );

    expect(error).toMatchObject({
      code: "Unauthorized",
      message: "ログインが必要です",
      name: "YoyouError",
      retryAfter: null,
      status: 401,
    });
    expect(assigned).toStrictEqual([]);
  });

  it("429 は retryAfter（秒）を持ち、自動では再試行しない", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      errorResponse(429, "TooManyRequests", "多すぎます", {
        "retry-after": "30",
      })
    );

    await expect(rejection(client.warehouse.get("a"))).resolves.toMatchObject({
      code: "TooManyRequests",
      retryAfter: 30,
      status: 429,
    });
    expect(fetch.requests).toHaveLength(1);
  });

  it("本文が JSON でないエラーも YoyouError（HttpError）にする", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(new Response("<html>bad gateway</html>", { status: 502 }));

    await expect(rejection(client.identity.get())).resolves.toMatchObject({
      code: "HttpError",
      message: "HTTP 502",
      status: 502,
    });
  });

  it("成功の応答が壊れた JSON なら BadResponse", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(new Response("{broken", { status: 200 }));

    await expect(rejection(client.identity.get())).resolves.toMatchObject({
      code: "BadResponse",
      status: 200,
    });
  });

  it("fetch が失敗したら NetworkError（status 0）、中断はそのまま投げる", async () => {
    const { client, fetch } = createTestClient();
    const abort = new DOMException("aborted", "AbortError");

    fetch
      .respond(() => {
        throw new TypeError("Failed to fetch");
      })
      .respond(() => {
        throw abort;
      });

    await expect(rejection(client.identity.get())).resolves.toMatchObject({
      code: "NetworkError",
      status: 0,
    });
    await expect(client.identity.get()).rejects.toBe(abort);
  });
});

describe(createClient, () => {
  it("baseUrl で API の置き場所を変えられる", async () => {
    const fetch = createFakeFetch();

    const client = createClient({
      baseUrl: "https://lunch.example.test/_yoyou/api",
      fetch: fetch.fetch,
    });

    await client.db.collections();

    expect(fetch.last().url).toBe("https://lunch.example.test/_yoyou/api/db");
  });
});
