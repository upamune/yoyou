import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { isSameOrigin, proxyApi, upstreamPath } from "./proxy.ts";
import type { ApiBinding } from "./proxy.ts";

const ORIGIN = "https://admin.example.test";

/** 受け取ったリクエストを覚えて決まった応答を返す、偽の API Worker。 */
const fakeApi = (
  response: () => Response = () => Response.json({ ok: true })
) => {
  const received: Request[] = [];

  const binding: ApiBinding = {
    fetch: async (request) => {
      received.push(request);

      return await Promise.resolve(response());
    },
  };

  return { binding, received };
};

const run = async (request: Request, binding: ApiBinding) =>
  await Effect.runPromise(proxyApi(request, binding));

describe(upstreamPath, () => {
  it("/api/v1/* だけを /v1/* にする", () => {
    expect(upstreamPath("/api/v1/sites")).toBe("/v1/sites");
    expect(upstreamPath("/api/v1/session")).toBe("/v1/session");
    expect(upstreamPath("/api/_yoyou/api/db")).toBeNull();
    expect(upstreamPath("/api/health")).toBeNull();
  });
});

describe(isSameOrigin, () => {
  it("Origin が違えば拒む", () => {
    expect(
      isSameOrigin(
        new Request(`${ORIGIN}/api/v1/sites`, {
          headers: { origin: "https://evil.example.test" },
        })
      )
    ).toBeFalsy();
  });

  it("Sec-Fetch-Site が same-origin 以外なら拒む（同じ親ドメインの別サイトを含む）", () => {
    expect(
      isSameOrigin(
        new Request(`${ORIGIN}/api/v1/sites`, {
          headers: { "sec-fetch-site": "same-site" },
        })
      )
    ).toBeFalsy();
    expect(
      isSameOrigin(
        new Request(`${ORIGIN}/api/v1/sites`, {
          headers: { "sec-fetch-site": "same-origin" },
        })
      )
    ).toBeTruthy();
  });

  it("どちらも無い（ブラウザ以外）は通す", () => {
    expect(isSameOrigin(new Request(`${ORIGIN}/api/v1/sites`))).toBeTruthy();
  });
});

const forwardVisibility = async () => {
  const api = fakeApi();

  const response = await run(
    new Request(`${ORIGIN}/api/v1/sites/lunch/visibility?x=1`, {
      body: JSON.stringify({ visibility: "public" }),
      headers: {
        authorization: "Bearer t1",
        "content-type": "application/json",
        cookie: "CF_Authorization=secret",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      method: "PUT",
    }),
    api.binding
  );

  const [forwarded] = api.received;

  return { forwarded, response };
};

describe(proxyApi, () => {
  it("同じオリジンの呼び出しを API Worker の /v1 に渡す（パス・クエリ）", async () => {
    const { forwarded, response } = await forwardVisibility();
    const url = new URL(forwarded?.url ?? "");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(url.pathname).toBe("/v1/sites/lunch/visibility");
    expect(url.search).toBe("?x=1");
  });

  it("同じオリジンの呼び出しの本文を渡し、Cookie は渡さず Bearer だけ渡す", async () => {
    const { forwarded } = await forwardVisibility();

    expect(forwarded?.headers.get("authorization")).toBe("Bearer t1");
    expect(forwarded?.headers.get("cookie")).toBeNull();
    await expect(forwarded?.text()).resolves.toBe('{"visibility":"public"}');
  });

  it("Access の JWT はセッションの交換にだけ渡す", async () => {
    const api = fakeApi();

    const headers = {
      "cf-access-jwt-assertion": "jwt",
      "sec-fetch-site": "same-origin",
    };

    await run(
      new Request(`${ORIGIN}/api/v1/session`, { headers, method: "POST" }),
      api.binding
    );
    await run(new Request(`${ORIGIN}/api/v1/sites`, { headers }), api.binding);

    expect(api.received[0]?.headers.get("cf-access-jwt-assertion")).toBe("jwt");
    expect(api.received[1]?.headers.get("cf-access-jwt-assertion")).toBeNull();
  });

  it("別のオリジンからは中継せず 403", async () => {
    const api = fakeApi();

    const response = await run(
      new Request(`${ORIGIN}/api/v1/session`, {
        headers: { origin: "https://lunch.example.test" },
        method: "POST",
      }),
      api.binding
    );

    expect(response.status).toBe(403);
    expect(api.received).toHaveLength(0);
  });

  it("管理 API 以外のパスは 404", async () => {
    const api = fakeApi();

    const response = await run(
      new Request(`${ORIGIN}/api/_yoyou/api/db`),
      api.binding
    );

    expect(response.status).toBe(404);
    expect(api.received).toHaveLength(0);
  });

  it("API Worker の応答の Set-Cookie は落とす", async () => {
    const api = fakeApi(
      () => new Response("{}", { headers: { "set-cookie": "a=b" } })
    );

    const response = await run(new Request(`${ORIGIN}/api/v1/me`), api.binding);

    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("API Worker に届かなければ 502", async () => {
    const binding: ApiBinding = {
      fetch: async () => await Promise.reject(new Error("down")),
    };

    const response = await run(new Request(`${ORIGIN}/api/v1/me`), binding);

    expect(response.status).toBe(502);
  });
});
