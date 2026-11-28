import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { handleSiteAuth } from "./auth.ts";
import type { ApiBinding } from "./proxy.ts";

const ORIGIN = "https://admin.example.test";
const SITE_HOST = "lunch.example.test";
const STATE = "s".repeat(43);
const CODE = "c".repeat(43);

const fakeApi = (
  response: () => Response = () =>
    Response.json(
      {
        code: CODE,
        expiresAt: "2030-01-01T00:01:00.000Z",
        redirectUrl: `https://${SITE_HOST}/_yoyou/auth?code=${CODE}&state=${STATE}&next=%2Fdocs%2F`,
      },
      { status: 201 }
    )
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
  await Effect.runPromise(handleSiteAuth(request, binding));

describe(handleSiteAuth, () => {
  it("Access アサーションだけを POST /v1/auth/codes に渡し、対象サイトの /_yoyou/auth へ 302 する", async () => {
    const api = fakeApi();

    const response = await run(
      new Request(
        `${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}&next=${encodeURIComponent("/docs/")}`,
        {
          headers: {
            authorization: "Bearer secret",
            "cf-access-jwt-assertion": "admin-jwt",
            cookie: "CF_Authorization=tossed",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
            "sec-fetch-site": "same-site",
          },
        }
      ),
      api.binding
    );

    const [forwarded] = api.received;

    expect({
      cacheControl: response.headers.get("cache-control"),
      location: response.headers.get("location"),
      referrerPolicy: response.headers.get("referrer-policy"),
      robots: response.headers.get("x-robots-tag"),
      setCookie: response.headers.get("set-cookie"),
      status: response.status,
    }).toStrictEqual({
      cacheControl: "no-store",
      location: `https://${SITE_HOST}/_yoyou/auth?code=${CODE}&state=${STATE}&next=%2Fdocs%2F`,
      referrerPolicy: "no-referrer",
      robots: "noindex",
      setCookie: null,
      status: 302,
    });

    expect({
      authorization: forwarded?.headers.get("authorization"),
      cookie: forwarded?.headers.get("cookie"),
      jwt: forwarded?.headers.get("cf-access-jwt-assertion"),
      method: forwarded?.method,
      pathname: new URL(forwarded?.url ?? "").pathname,
    }).toStrictEqual({
      authorization: null,
      cookie: null,
      jwt: "admin-jwt",
      method: "POST",
      pathname: "/v1/auth/codes",
    });
    await expect(forwarded?.json()).resolves.toStrictEqual({
      host: SITE_HOST,
      next: "/docs/",
      state: STATE,
    });
  });

  it("未定義の /auth/* パスは 404", async () => {
    const api = fakeApi();

    const response = await run(
      new Request(`${ORIGIN}/auth/other`),
      api.binding
    );

    expect(response.status).toBe(404);
    expect(api.received).toHaveLength(0);
  });

  it.each(["HEAD", "POST"])("GET 以外（%s）は 405", async (method) => {
    const api = fakeApi();

    const response = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}`, {
        method,
      }),
      api.binding
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(api.received).toHaveLength(0);
  });

  it.each([
    ["画像", { "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors" }],
    ["fetch", { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }],
    ["iframe", { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }],
  ])("トップレベル遷移でない（%s）は 403", async (_label, headers) => {
    const api = fakeApi();

    const response = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}`, {
        headers,
      }),
      api.binding
    );

    expect(response.status).toBe(403);
    expect(api.received).toHaveLength(0);
  });

  it("host や state が欠けていれば 400", async () => {
    const api = fakeApi();

    const missingHost = await run(
      new Request(`${ORIGIN}/auth/site?state=${STATE}`),
      api.binding
    );

    const missingState = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}`),
      api.binding
    );

    expect([missingHost.status, missingState.status]).toStrictEqual([400, 400]);
    expect(api.received).toHaveLength(0);
  });

  it("API Worker がエラーを返せばリダイレクトせず、Set-Cookie も落とす", async () => {
    const api = fakeApi(
      () =>
        new Response("unauthorized", {
          headers: { "set-cookie": "a=b" },
          status: 401,
        })
    );

    const response = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}`),
      api.binding
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("API Worker の redirectUrl が対象ホストや /_yoyou/auth でなければ 502", async () => {
    const api = fakeApi(() =>
      Response.json(
        { redirectUrl: "https://evil.test/_yoyou/auth?code=x" },
        { status: 201 }
      )
    );

    const response = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}`),
      api.binding
    );

    expect(response.status).toBe(502);
  });

  it("API Worker に届かなければ 502", async () => {
    const binding: ApiBinding = {
      fetch: async () => await Promise.reject(new Error("down")),
    };

    const response = await run(
      new Request(`${ORIGIN}/auth/site?host=${SITE_HOST}&state=${STATE}`),
      binding
    );

    expect(response.status).toBe(502);
  });
});
