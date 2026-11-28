/**
 * サイトログイン用の単回使用認可コード発行（POST /v1/auth/codes）と、
 * プラットフォーム API におけるホスト限定セッション（site_sessions）の結合テスト。
 */
import {
  hashTokenHex,
  newSiteSessionToken,
  SESSION_COOKIE,
} from "@yoyou/access";
import {
  accessClaims,
  createSigner,
  fakeJwks,
  TEST_AUD,
} from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./app.ts";
import { AUTH_CODE_TTL_SECONDS } from "./site-auth.ts";
import type { Bindings } from "./sites.ts";
import { seedToken, startTestEnv } from "./testing/env.ts";
import type { TestEnv } from "./testing/env.ts";

const ADMIN_AUD = "admin-test-aud";
const STATE = "s".repeat(43);

const AuthCodePayload = Schema.Struct({
  code: Schema.String,
  expiresAt: Schema.String,
  redirectUrl: Schema.String,
});

const decodeAuthCode = Schema.decodeUnknownSync(AuthCodePayload);

describe("サイトログイン認可コード（POST /v1/auth/codes）とホスト限定セッション", () => {
  let t: TestEnv;
  let signer: TestSigner;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    t = await startTestEnv();
    signer = await createSigner("site-auth-kid");
    app = createApp({ keyStore: fakeJwks([signer.jwk]).keyStore });
  });

  beforeEach(async () => {
    await t.reset();
  });

  afterAll(async () => {
    await t.dispose();
  });

  const adminEnv = (overrides: Partial<Bindings> = {}): Bindings => ({
    ...t.env,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
    ...overrides,
  });

  const adminJwt = async (
    email: string,
    overrides: Partial<ReturnType<typeof accessClaims>> = {}
  ) =>
    await signer.sign(
      accessClaims(email, Math.floor(Date.now() / 1000), {
        aud: [ADMIN_AUD],
        ...overrides,
      })
    );

  const issue = async (
    body: {
      readonly host: string;
      readonly next?: string;
      readonly state: string;
    },
    options: {
      readonly env?: Bindings;
      readonly headers?: Record<string, string>;
    } = {}
  ) => {
    const response = await app.fetch(
      new Request("https://yoyou-api.internal/v1/auth/codes", {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          ...options.headers,
        },
        method: "POST",
      }),
      options.env ?? adminEnv()
    );

    const parsed: unknown = await response.json();

    return { body: parsed, headers: response.headers, status: response.status };
  };

  it("管理用 Access アサーションから短命（60 秒）・単回使用の認可コードを発行し、ハッシュだけを D1 に保存する", async () => {
    const before = Date.now();
    const jwt = await adminJwt("Alice@Example.TEST");

    const res = await issue(
      {
        host: "Lunch.Example.Test",
        next: "/_yoyou/join/abc?x=1",
        state: STATE,
      },
      { headers: { "cf-access-jwt-assertion": jwt } }
    );

    const payload = decodeAuthCode(res.body);
    const redirect = new URL(payload.redirectUrl);

    expect({
      cacheControl: res.headers.get("cache-control"),
      code: redirect.searchParams.get("code"),
      next: redirect.searchParams.get("next"),
      state: redirect.searchParams.get("state"),
      status: res.status,
      target: `${redirect.origin}${redirect.pathname}`,
    }).toStrictEqual({
      cacheControl: "no-store",
      code: payload.code,
      next: "/_yoyou/join/abc?x=1",
      state: STATE,
      status: 201,
      target: "https://lunch.example.test/_yoyou/auth",
    });
    expect(payload.code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Date.parse(payload.expiresAt)).toBeGreaterThan(before);
    expect(Date.parse(payload.expiresAt)).toBeLessThanOrEqual(
      before + AUTH_CODE_TTL_SECONDS * 1000 + 5000
    );

    const codeHash = await Effect.runPromise(hashTokenHex(payload.code));
    const stateHash = await Effect.runPromise(hashTokenHex(STATE));

    const row = await t.env.DB.prepare(
      `SELECT code_hash AS codeHash, host, state_hash AS stateHash, email, consumed_at AS consumedAt
         FROM site_auth_codes WHERE code_hash = ?`
    )
      .bind(codeHash)
      .first();

    expect(row).toStrictEqual({
      codeHash,
      consumedAt: null,
      email: "alice@example.test",
      host: "lunch.example.test",
      stateHash,
    });
  });

  it("JWT の期限が 60 秒未満なら認可コードの期限もそこで切る", async () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await adminJwt("alice@example.test", { exp: now + 20 });

    const res = await issue(
      { host: "lunch.example.test", state: STATE },
      { headers: { "cf-access-jwt-assertion": jwt } }
    );

    const payload = decodeAuthCode(res.body);

    expect(res.status).toBe(201);
    expect(Date.parse(payload.expiresAt) / 1000).toBe(now + 20);
  });

  it("外部への next は / に倒す", async () => {
    const jwt = await adminJwt("alice@example.test");

    const res = await issue(
      { host: "lunch.example.test", next: "//evil.test/steal", state: STATE },
      { headers: { "cf-access-jwt-assertion": jwt } }
    );

    const payload = decodeAuthCode(res.body);

    expect(new URL(payload.redirectUrl).searchParams.get("next")).toBe("/");
  });

  it("ADMIN_ACCESS_AUD が未設定、または ACCESS_AUD と重複していれば 503", async () => {
    const jwt = await adminJwt("alice@example.test");

    const unset = await issue(
      { host: "lunch.example.test", state: STATE },
      {
        env: adminEnv({ ADMIN_ACCESS_AUD: "" }),
        headers: { "cf-access-jwt-assertion": jwt },
      }
    );

    const shared = await issue(
      { host: "lunch.example.test", state: STATE },
      {
        env: adminEnv({ ADMIN_ACCESS_AUD: TEST_AUD }),
        headers: { "cf-access-jwt-assertion": jwt },
      }
    );

    expect([unset.status, shared.status]).toStrictEqual([503, 503]);
  });

  it("サイト用 AUD（ACCESS_AUD）の JWT・Cookie のみ・期限切れ JWT は 401", async () => {
    const now = Math.floor(Date.now() / 1000);
    const siteJwt = await signer.sign(accessClaims("alice@example.test", now));
    const expiredJwt = await adminJwt("alice@example.test", { exp: now - 10 });
    const validAdminJwt = await adminJwt("alice@example.test");

    const bySiteJwt = await issue(
      { host: "lunch.example.test", state: STATE },
      { headers: { "cf-access-jwt-assertion": siteJwt } }
    );

    const byCookieOnly = await issue(
      { host: "lunch.example.test", state: STATE },
      { headers: { cookie: `CF_Authorization=${validAdminJwt}` } }
    );

    const byExpired = await issue(
      { host: "lunch.example.test", state: STATE },
      { headers: { "cf-access-jwt-assertion": expiredJwt } }
    );

    expect([
      bySiteJwt.status,
      byCookieOnly.status,
      byExpired.status,
    ]).toStrictEqual([401, 401, 401]);
  });

  it.each([
    ["予約名 admin", "admin.example.test", STATE],
    ["予約名 api", "api.example.test", STATE],
    ["ベースドメイン自体", "example.test", STATE],
    ["別ドメイン", "lunch.evil.test", STATE],
    ["深いサブドメイン", "a.b.example.test", STATE],
    ["不正な state", "lunch.example.test", "short"],
  ])("%s は 400 で拒否する", async (_label, host, state) => {
    const jwt = await adminJwt("alice@example.test");

    const res = await issue(
      { host, state },
      { headers: { "cf-access-jwt-assertion": jwt } }
    );

    expect(res.status).toBe(400);
  });

  it("プラットフォーム API は発行先ホストの site_sessions だけを受け付け、別ホストへの流用を拒む", async () => {
    const admin = await seedToken(t.env, { scopes: ["admin"] });

    // lunch（invited）と other（invited）を作り、両方 alice@example.test を招待する。
    await Promise.all(
      ["lunch", "other"].map(async (name) => {
        await app.fetch(
          new Request("https://api.example.test/v1/sites", {
            body: JSON.stringify({ name, visibility: "invited" }),
            headers: {
              authorization: `Bearer ${admin.token}`,
              "content-type": "application/json",
            },
            method: "POST",
          }),
          t.env
        );
        await app.fetch(
          new Request(`https://api.example.test/v1/sites/${name}/invitations`, {
            body: JSON.stringify({
              email: "alice@example.test",
              role: "viewer",
            }),
            headers: {
              authorization: `Bearer ${admin.token}`,
              "content-type": "application/json",
            },
            method: "PUT",
          }),
          t.env
        );
      })
    );

    const sessionToken = newSiteSessionToken();
    const tokenHash = await Effect.runPromise(hashTokenHex(sessionToken));
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();

    await t.env.DB.prepare(
      `INSERT INTO site_sessions (token_hash, host, email, expires_at, created_at)
       VALUES (?1, 'lunch.example.test', 'alice@example.test', ?2, ?3)`
    )
      .bind(tokenHash, futureIso, nowIso)
      .run();

    const onLunch = await app.fetch(
      new Request("https://lunch.example.test/_yoyou/api/identity", {
        headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
      }),
      t.env
    );

    const onOther = await app.fetch(
      new Request("https://other.example.test/_yoyou/api/identity", {
        headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
      }),
      t.env
    );

    expect(onLunch.status).toBe(200);
    await expect(onLunch.json()).resolves.toMatchObject({
      email: "alice@example.test",
    });
    // 別サイト（other.example.test）ではホスト束縛により 404（匿名扱い）。
    expect(onOther.status).toBe(404);
  });
});
