import { Deferred, Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import { AccessExpired } from "./access-expired.ts";
import { ApiError } from "./api-error.ts";
import { makeApi } from "./api.ts";
import { runApi, toUrl } from "./client.ts";
import type { Fetch } from "./client.ts";
import { makeSessionStore } from "./session.ts";

interface Call {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body: string | undefined;
}

const NOW = Date.parse("2026-11-16T00:00:00.000Z");

const sessionBody = (token: string, minutes = 15) => ({
  admin: true,
  email: "owner@example.test",
  expiresAt: new Date(NOW + minutes * 60 * 1000).toISOString(),
  id: `ses_${token}`,
  namespaces: ["*"],
  scopes: ["admin"],
  token,
});

/** 応答を順に返す偽の fetch。呼ばれ方を記録する。 */
const fakeFetch = (
  responses: readonly (() => Promise<Response> | Response)[]
) => {
  const calls: Call[] = [];
  let index = 0;

  const fetcher: Fetch = async (url, init) => {
    calls.push({
      authorization: new Headers(init.headers).get("authorization"),
      body: Schema.is(Schema.String)(init.body) ? init.body : undefined,
      method: init.method ?? "GET",
      url,
    });
    const next = responses[index];

    index += 1;

    if (next === undefined) {
      throw new Error(`想定外の呼び出し: ${url}`);
    }

    return await Promise.resolve(next());
  };

  return { calls, fetcher };
};

const json =
  (body: Schema.Json, status = 200) =>
  () =>
    Response.json(body, { status });

describe(toUrl, () => {
  it("/api を前に付け、undefined のクエリは落とす", () => {
    expect(toUrl("/v1/audit", { limit: "100", site: undefined })).toBe(
      "/api/v1/audit?limit=100"
    );
  });
});

describe("管理セッション", () => {
  it("最初の呼び出しの前に交換し、トークンを Bearer で付ける", async () => {
    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json([]),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => NOW)
    );

    await expect(runApi(api.sites())).resolves.toStrictEqual([]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toStrictEqual([
      "POST /api/v1/session",
      "GET /api/v1/sites",
    ]);
    expect(calls[1]?.authorization).toBe("Bearer t1");
  });

  it("同時の呼び出しでも交換は 1 回", async () => {
    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json([]),
      json([]),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => NOW)
    );

    await Promise.all([runApi(api.sites()), runApi(api.sites())]);

    expect(calls.filter((call) => call.url === "/api/v1/session")).toHaveLength(
      1
    );
  });

  it("期限の 1 分前を過ぎたら交換し直す", async () => {
    let now = NOW;

    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json([]),
      json(sessionBody("t2"), 201),
      json([]),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => now)
    );

    await runApi(api.sites());
    now += 14.5 * 60 * 1000;
    await runApi(api.sites());

    expect(calls[3]?.authorization).toBe("Bearer t2");
  });

  it("401 を受けたら 1 度だけ交換し直して呼び直す", async () => {
    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json({ error: "Unauthorized", message: "revoked" }, 401),
      json(sessionBody("t2"), 201),
      json([]),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => NOW)
    );

    await expect(runApi(api.sites())).resolves.toStrictEqual([]);
    expect(calls.at(-1)?.authorization).toBe("Bearer t2");
  });

  it("Access のログイン切れ（リダイレクト）は AccessExpired", async () => {
    const { fetcher } = fakeFetch([
      () =>
        new Response(null, {
          headers: { location: "https://team.cloudflareaccess.com/" },
          status: 302,
        }),
    ]);

    const store = makeSessionStore(fetcher, () => NOW);

    await expect(runApi(store.ensure)).rejects.toBeInstanceOf(AccessExpired);
  });

  it("API のエラーは status と code を持つ ApiError", async () => {
    const { fetcher } = fakeFetch([
      json({ error: "NotConfigured", message: "未設定" }, 503),
    ]);

    const error = await runApi(
      Effect.flip(makeSessionStore(fetcher, () => NOW).ensure)
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: "NotConfigured",
      message: "未設定",
      status: 503,
    });
  });

  it("ログアウトはセッションを失効させ、手元からも消す", async () => {
    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json({ ok: true }),
    ]);

    const store = makeSessionStore(fetcher, () => NOW);

    await runApi(store.ensure);
    await Effect.runPromise(store.logout);

    expect(store.current()).toBeNull();
    expect(calls[1]).toMatchObject({
      authorization: "Bearer t1",
      method: "DELETE",
      url: "/api/v1/session",
    });
  });
});

const makeGate = async () => {
  const gate = await Effect.runPromise(Deferred.make<Response>());
  let entered = false;

  return {
    entered: () => entered,
    release: async (response: Response) => {
      await Effect.runPromise(Deferred.succeed(gate, response));
    },
    wait: async () => {
      entered = true;

      return await Effect.runPromise(Deferred.await(gate));
    },
  };
};

describe("ページを離れる間際とログアウト", () => {
  it("keepalive の操作は、期限内なら切れかけでも交換せずにいまのトークンで送る", async () => {
    let now = NOW;

    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json([]),
      json({ ok: true }),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => now)
    );

    await runApi(api.sites());
    now += 14.5 * 60 * 1000;
    await runApi(api.revokeToken("tok_0123456789abcdef"));

    expect(calls.map((call) => `${call.method} ${call.url}`)).toStrictEqual([
      "POST /api/v1/session",
      "GET /api/v1/sites",
      "DELETE /api/v1/tokens/tok_0123456789abcdef",
    ]);
    expect(calls[2]?.authorization).toBe("Bearer t1");
  });

  it("ログアウトの前に始まった交換の結果は拒否して失効させ、待っていた API 呼び出しも通さない", async () => {
    const exchange = await makeGate();

    const { calls, fetcher } = fakeFetch([
      async () => await exchange.wait(),
      json({ ok: true }),
    ]);

    const store = makeSessionStore(fetcher, () => NOW);
    const api = makeApi(fetcher, store);
    const pendingCall = runApi(api.sites());

    await Effect.runPromise(store.logout);
    await exchange.release(Response.json(sessionBody("t1"), { status: 201 }));

    await expect(pendingCall).rejects.toBeInstanceOf(AccessExpired);
    expect(store.current()).toBeNull();
    expect(calls).toStrictEqual([
      {
        authorization: null,
        body: undefined,
        method: "POST",
        url: "/api/v1/session",
      },
      {
        authorization: "Bearer t1",
        body: undefined,
        method: "DELETE",
        url: "/api/v1/session",
      },
    ]);
  });

  it("401 の再交換中にログアウトしても、新しいトークンで API を再試行しない", async () => {
    const refresh = await makeGate();

    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json({ error: "Unauthorized", message: "revoked" }, 401),
      async () => await refresh.wait(),
      json({ ok: true }),
      json({ ok: true }),
    ]);

    const store = makeSessionStore(fetcher, () => NOW);
    const api = makeApi(fetcher, store);
    const pendingCall = runApi(api.sites());

    await vi.waitFor(() => {
      expect(refresh.entered()).toBeTruthy();
    });

    await Effect.runPromise(store.logout);
    await refresh.release(Response.json(sessionBody("t2"), { status: 201 }));

    await expect(pendingCall).rejects.toBeInstanceOf(AccessExpired);
    expect(store.current()).toBeNull();
    expect(calls.filter((call) => call.url === "/api/v1/sites")).toHaveLength(
      1
    );
    expect(
      calls.flatMap((call) =>
        call.method === "DELETE" && call.url === "/api/v1/session"
          ? [call.authorization]
          : []
      )
    ).toStrictEqual(["Bearer t1", "Bearer t2"]);
  });

  it("ログアウト後に返ってきた 401 でも新しいセッションを取り直さない", async () => {
    const sites = await makeGate();

    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      async () => await sites.wait(),
      json({ ok: true }),
    ]);

    const store = makeSessionStore(fetcher, () => NOW);
    const api = makeApi(fetcher, store);
    const pendingCall = runApi(api.sites());

    await vi.waitFor(() => {
      expect(sites.entered()).toBeTruthy();
    });

    await Effect.runPromise(store.logout);
    await sites.release(
      Response.json(
        { error: "Unauthorized", message: "revoked" },
        { status: 401 }
      )
    );

    await expect(pendingCall).rejects.toBeInstanceOf(AccessExpired);
    await expect(runApi(store.ensure)).rejects.toBeInstanceOf(AccessExpired);
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.url === "/api/v1/session"
      )
    ).toHaveLength(1);
    expect(store.current()).toBeNull();
  });
});

describe("応答の検証", () => {
  it("形の違う応答は失敗にする", async () => {
    const { fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json([{ name: 1 }]),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => NOW)
    );

    await expect(runApi(api.sites())).rejects.toMatchObject({
      _tag: "NetworkError",
    });
  });

  it("サイト名・メールアドレスは URL にエンコードして入れる", async () => {
    const { calls, fetcher } = fakeFetch([
      json(sessionBody("t1"), 201),
      json({ ok: true }),
    ]);

    const api = makeApi(
      fetcher,
      makeSessionStore(fetcher, () => NOW)
    );

    await runApi(api.deleteInvitation("lunch", "a+b@example.test", "/docs/"));

    expect(calls[1]?.url).toBe(
      "/api/v1/sites/lunch/invitations/a%2Bb%40example.test?path=%2Fdocs%2F"
    );
  });
});
