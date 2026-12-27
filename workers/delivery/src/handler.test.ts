/**
 * 配信 Worker の結合テスト。miniflare のローカル D1 / R2 に管理 API と同じスキーマを流し、
 * 公開範囲・招待・プレビュー・パスのデコードを HTTP の入出力で確かめる。
 */
import {
  hashTokenHex,
  isSiteSessionToken,
  SESSION_COOKIE,
} from "@yoyou/access";
import {
  accessClaims,
  createSigner,
  fakeJwks,
  TEST_AUD,
  TEST_TEAM_DOMAIN,
} from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Effect } from "effect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  CLIENT_SCRIPT,
  CLIENT_SCRIPT_ETAG,
} from "./client-script.generated.ts";
import { createHandler } from "./handler.ts";
import type { DeliveryHandler, Env } from "./handler.ts";
import { LOGIN_STATE_COOKIE } from "./login.ts";
import { objectKey } from "./path.ts";
import {
  collectingExecutionContext,
  countingD1,
  fakeCache,
} from "./testing/counting.ts";
import { startLocalPlatform } from "./testing/platform.ts";
import type { LocalPlatform } from "./testing/platform.ts";

const BASE_DOMAIN = "example.test";

const setCookies = (res: Response) => res.headers.getSetCookie();

/** Set-Cookie のうち name の Cookie（属性を含む 1 行）。 */
const setCookieOf = (res: Response, name: string) =>
  setCookies(res).find((value) => value.startsWith(`${name}=`));

/** Set-Cookie の 1 行から、次のリクエストの Cookie ヘッダに載せる name=value を取り出す。 */
const pairOf = (setCookie: string | undefined) =>
  setCookie?.split(";")[0] ?? "";

/** 43 文字の base64url（管理ホストが発行する認可コードと同じ形）。 */
const authCodeOf = (prefix: string): string =>
  prefix.padEnd(43, "c").slice(0, 43);

const authCallbackPath = (code: string, state: string, next = "/docs/") =>
  `/_yoyou/auth?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}&next=${encodeURIComponent(next)}`;

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const AT = new Date(NOW_MS).toISOString();

const OWNER = "owner@example.test";
const EDITOR = "editor@example.test";
const VIEWER = "viewer@example.test";
const STRANGER = "stranger@example.test";

type Visibility = "invited" | "private" | "public";

interface SeedSite {
  readonly name: string;
  readonly visibility: Visibility;
  readonly current?: number | null;
  readonly revisions?: Readonly<
    Record<number, { status: string; files: Readonly<Record<string, string>> }>
  >;
  readonly rules?: Readonly<Record<string, Visibility>>;
  readonly invitations?: Readonly<Record<string, "editor" | "viewer">>;
}

describe("yoyou-delivery", () => {
  let platform: LocalPlatform;
  let signer: TestSigner;
  let handler: ReturnType<typeof createHandler>;

  beforeAll(async () => {
    platform = await startLocalPlatform({
      ACCESS_AUD: TEST_AUD,
      ACCESS_TEAM_DOMAIN: TEST_TEAM_DOMAIN,
      BASE_DOMAIN,
    });
    signer = await createSigner("kid-1");
    handler = createHandler({
      keyStore: fakeJwks([signer.jwk], () => NOW_MS).keyStore,
      now: () => NOW_MS,
    });
  });

  beforeEach(async () => {
    await platform.wipe();
  });

  afterAll(async () => {
    await platform.dispose();
  });

  const seed = async (site: SeedSite): Promise<void> => {
    const { DB, SITES } = platform.env;
    const revisions = Object.entries(site.revisions ?? {});

    await DB.batch([
      DB.prepare(
        `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(site.name, site.visibility, OWNER, site.current ?? null, AT, AT),
      ...revisions.map(([number, revision]) =>
        DB.prepare(
          "INSERT INTO revisions (site, number, status, created_at, incarnation) VALUES (?, ?, ?, ?, ?)"
        ).bind(site.name, Number(number), revision.status, AT, AT)
      ),
      ...Object.entries(site.rules ?? {}).map(([path, visibility]) =>
        DB.prepare(
          "INSERT INTO site_path_rules (site, path_prefix, visibility, created_at) VALUES (?, ?, ?, ?)"
        ).bind(site.name, path, visibility, AT)
      ),
      ...Object.entries(site.invitations ?? {}).map(([email, role]) =>
        DB.prepare(
          "INSERT INTO site_invitations (site, email, role, created_at) VALUES (?, ?, ?, ?)"
        ).bind(site.name, email, role, AT)
      ),
    ]);

    await Promise.all(
      revisions.flatMap(([number, revision]) =>
        Object.entries(revision.files).map(
          async ([path, body]) =>
            await SITES.put(
              objectKey(site.name, AT, Number(number), `/${path}`),
              body,
              { httpMetadata: { contentType: "text/html; charset=utf-8" } }
            )
        )
      )
    );
  };

  /** lunch のトップをそのヘッダで取る。 */
  const fetchWith = async (headers: Record<string, string>) =>
    await handler.fetch(
      new Request(`https://lunch.${BASE_DOMAIN}/`, { headers }),
      platform.env
    );

  /** 典型的なサイト: rev 1・2 が ready（現行 2）、3 は uploading、4 は failed。 */
  const seedLunch = async (
    visibility: Visibility,
    extra: Partial<SeedSite> = {}
  ): Promise<void> => {
    await seed({
      current: 2,
      invitations: { [EDITOR]: "editor", [VIEWER]: "viewer" },
      name: "lunch",
      revisions: {
        1: { files: { "index.html": "v1" }, status: "ready" },
        2: {
          files: {
            "docs/index.html": "docs",
            "drafts/plan.html": "plan",
            "index.html": "v2",
            "public/hello.html": "hello",
            "日本語 ファイル.html": "nihongo",
          },
          status: "ready",
        },
        3: { files: { "index.html": "v3" }, status: "uploading" },
        4: { files: { "index.html": "v4" }, status: "failed" },
      },
      visibility,
      ...extra,
    });
  };

  interface FetchOptions {
    readonly host?: string;
    readonly as?: string | null;
    readonly via?: "cookie" | "header";
    readonly token?: string;
    readonly method?: string;
    readonly env?: Env;
    /** 既定の handler の代わりに使う（キャッシュを差し替えたもの）。 */
    readonly handler?: DeliveryHandler;
    readonly executionCtx?: Pick<ExecutionContext, "waitUntil">;
    /** 追加のリクエストヘッダ（Cookie など）。 */
    readonly headers?: Readonly<Record<string, string>>;
  }

  /** options.as のメールアドレスで署名した JWT（または options.token）を載せる。 */
  const authHeaders = async (options: FetchOptions): Promise<Headers> => {
    const email = options.as ?? null;

    const token =
      options.token ??
      (email === null ? null : await signer.sign(accessClaims(email, NOW)));

    if (token === null) {
      return new Headers();
    }

    return new Headers(
      options.via === "cookie"
        ? { Cookie: `theme=dark; ${SESSION_COOKIE}=${token}` }
        : { "Cf-Access-Jwt-Assertion": token }
    );
  };

  const get = async (path: string, options: FetchOptions = {}) => {
    const headers = await authHeaders(options);

    for (const [name, value] of Object.entries(options.headers ?? {})) {
      headers.set(name, value);
    }

    const request = new Request(
      `https://${options.host ?? `lunch.${BASE_DOMAIN}`}${path}`,
      { headers, method: options.method ?? "GET", redirect: "manual" }
    );

    return await (options.handler ?? handler).fetch(
      request,
      options.env ?? platform.env,
      options.executionCtx
    );
  };

  const bodyOf = async (path: string, options: FetchOptions = {}) => {
    const res = await get(path, options);

    return { body: await res.text(), headers: res.headers, status: res.status };
  };

  const statusOf = async (path: string, options: FetchOptions = {}) => {
    const res = await get(path, options);

    return res.status;
  };

  const textOf = async (path: string, options: FetchOptions = {}) => {
    const res = await get(path, options);

    return await res.text();
  };

  describe("ホストとサイトの解決", () => {
    it.each([
      BASE_DOMAIN,
      `api.${BASE_DOMAIN}`,
      `a.b.${BASE_DOMAIN}`,
      "lunch.other.test",
    ])("サイトでないホスト %s は 404", async (host) => {
      await seedLunch("public");

      await expect(statusOf("/", { host })).resolves.toBe(404);
    });

    it("無いサイトは 404", async () => {
      await expect(
        statusOf("/", { host: `nope.${BASE_DOMAIN}` })
      ).resolves.toBe(404);
    });

    it("現行リビジョンの無いサイトは 404", async () => {
      await seedLunch("public", { current: null });

      await expect(statusOf("/")).resolves.toBe(404);
    });

    it("削除中（管理 API の DELETE が掃除している最中）のサイトは 404", async () => {
      await seedLunch("public");
      await platform.env.DB.prepare(
        "UPDATE sites SET deleting_at = ? WHERE name = 'lunch'"
      )
        .bind(AT)
        .run();

      await expect(statusOf("/")).resolves.toBe(404);
    });

    it("GET / HEAD 以外は 405", async () => {
      await seedLunch("public");

      const res = await get("/", { method: "POST" });

      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    });

    it("CORS のプリフライトも 405 で、別オリジンに独自ヘッダ（Access のヘッダなど）を許さない", async () => {
      await seedLunch("public");

      const res = await handler.fetch(
        new Request(`https://lunch.${BASE_DOMAIN}/`, {
          headers: {
            "Access-Control-Request-Headers": "cf-access-jwt-assertion",
            "Access-Control-Request-Method": "GET",
            Origin: `https://evil.${BASE_DOMAIN}`,
          },
          method: "OPTIONS",
        }),
        platform.env
      );

      expect(res.status).toBe(405);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-headers")).toBeNull();
    });
  });

  describe("public", () => {
    it("誰でも現行リビジョンを見られる", async () => {
      await seedLunch("public");

      const res = await bodyOf("/");

      expect(res).toMatchObject({ body: "v2", status: 200 });
      expect(res.headers.get("x-yoyou-revision")).toBe("2");
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(res.headers.get("cache-control")).toBe("no-cache");
    });

    it("ディレクトリは index.html、無いファイルは 404", async () => {
      await seedLunch("public");

      await expect(textOf("/docs/")).resolves.toBe("docs");
      await expect(statusOf("/missing.html")).resolves.toBe(404);
    });

    it("Access が未設定でも public は見られる", async () => {
      await seedLunch("public");

      const env = { ...platform.env, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" };

      await expect(statusOf("/", { env })).resolves.toBe(200);
    });
  });

  const updatePeriod = async (from: string | null, until: string | null) =>
    await platform.env.DB.prepare(
      "UPDATE sites SET publish_from = ?, publish_until = ? WHERE name = 'lunch'"
    )
      .bind(from, until)
      .run();

  it("開始を含み終了を含まず、期間外は公開パスにも制限がかかる", async () => {
    await seedLunch("public", { rules: { "/public/": "public" } });
    await updatePeriod(new Date(NOW_MS + 1000).toISOString(), null);
    await expect(statusOf("/")).resolves.toBe(404);
    await updatePeriod(AT, null);
    await expect(statusOf("/")).resolves.toBe(200);
    await updatePeriod(null, AT);
    await expect(statusOf("/")).resolves.toBe(404);
    await expect(statusOf("/public/hello.html", { as: VIEWER })).resolves.toBe(
      404
    );
    await expect(statusOf("/", { as: EDITOR })).resolves.toBe(200);
  });
  describe("private", () => {
    it.each([
      ["所有者", OWNER],
      ["editor", EDITOR],
      ["大文字の所有者アドレス", "Owner@Example.TEST"],
    ])("%s は見られる", async (_label, email) => {
      await seedLunch("private");

      const res = await bodyOf("/", { as: email });

      expect(res).toMatchObject({ body: "v2", status: 200 });
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    });

    it.each([
      ["未ログイン", null],
      ["viewer", VIEWER],
      ["招待されていない人", STRANGER],
    ])("%s は 404", async (_label, email) => {
      await seedLunch("private");

      await expect(statusOf("/", { as: email })).resolves.toBe(404);
    });

    it("404 は無いサイトと同じ応答（存在を漏らさない）", async () => {
      await seedLunch("private");

      const denied = await bodyOf("/", { as: STRANGER });

      const missing = await bodyOf("/", {
        as: STRANGER,
        host: `nope.${BASE_DOMAIN}`,
      });

      expect(denied.status).toBe(404);
      expect(denied.body).toContain("閲覧する権限がありません");
      expect(denied.body).toContain('<img src="data:image/webp;base64,');
      expect(denied.body).toBe(missing.body);
      expect([...denied.headers]).toStrictEqual([...missing.headers]);
    });
  });

  describe("invited", () => {
    it.each([
      ["viewer", VIEWER],
      ["editor", EDITOR],
      ["所有者", OWNER],
      ["大文字の viewer アドレス", "VIEWER@example.test"],
    ])("%s は見られる", async (_label, email) => {
      await seedLunch("invited");

      await expect(bodyOf("/", { as: email })).resolves.toMatchObject({
        body: "v2",
        status: 200,
      });
    });

    it.each([
      ["未ログイン", null],
      ["招待されていない人", STRANGER],
    ])("%s は 404", async (_label, email) => {
      await seedLunch("invited");

      await expect(statusOf("/", { as: email })).resolves.toBe(404);
    });

    it("__Host- の Cookie で同定できる", async () => {
      await seedLunch("invited");

      await expect(statusOf("/", { as: VIEWER, via: "cookie" })).resolves.toBe(
        200
      );
    });

    it("壊れた Cookie が先にあっても本物で同定する", async () => {
      await seedLunch("invited");

      const real = await signer.sign(accessClaims(VIEWER, NOW));

      const headers = new Headers({
        "Cf-Access-Jwt-Assertion": "",
        Cookie: `${SESSION_COOKIE}=planted.bogus.token; ${SESSION_COOKIE}=${real}`,
      });

      const res = await handler.fetch(
        new Request(`https://lunch.${BASE_DOMAIN}/`, { headers }),
        platform.env
      );

      expect(res.status).toBe(200);
    });

    it("別人の JWT が Cookie に混ざっていたら同定しない", async () => {
      await seedLunch("invited");

      const [planted, real] = await Promise.all([
        signer.sign(accessClaims(STRANGER, NOW)),
        signer.sign(accessClaims(VIEWER, NOW)),
      ]);

      const headers = new Headers({
        Cookie: `${SESSION_COOKIE}=${planted}; ${SESSION_COOKIE}=${real}`,
      });

      const res = await handler.fetch(
        new Request(`https://lunch.${BASE_DOMAIN}/`, { headers }),
        platform.env
      );

      expect(res.status).toBe(404);
    });

    it("Access のヘッダを Cookie より優先し、__Host- の Cookie と別人なら同定しない", async () => {
      await seedLunch("invited");

      const [viewer, stranger] = await Promise.all([
        signer.sign(accessClaims(VIEWER, NOW)),
        signer.sign(accessClaims(STRANGER, NOW)),
      ]);

      // 壊れた Cookie よりヘッダ、押し込まれた CF_Authorization は見ない。
      await expect(
        fetchWith({
          "Cf-Access-Jwt-Assertion": viewer,
          Cookie: `${SESSION_COOKIE}=garbage; CF_Authorization=${stranger}`,
        })
      ).resolves.toMatchObject({ status: 200 });
      // ヘッダ（STRANGER）と __Host- の Cookie（VIEWER）が食い違えば未ログイン扱い。
      await expect(
        fetchWith({
          "Cf-Access-Jwt-Assertion": stranger,
          Cookie: `${SESSION_COOKIE}=${viewer}`,
        })
      ).resolves.toMatchObject({ status: 404 });
    });

    it("CF_Authorization Cookie（別サイトから押し込める）では同定しない", async () => {
      await seedLunch("invited");

      const tossed = await signer.sign(accessClaims(VIEWER, NOW));

      const res = await handler.fetch(
        new Request(`https://lunch.${BASE_DOMAIN}/`, {
          headers: { Cookie: `CF_Authorization=${tossed}` },
        }),
        platform.env
      );

      expect(res.status).toBe(404);
    });

    it("別の AUD・期限切れ・署名違いの JWT は未ログインと同じ", async () => {
      await seedLunch("invited");

      const other = await createSigner("kid-1");

      const tokens = [
        await signer.sign(accessClaims(VIEWER, NOW, { aud: ["other"] })),
        await signer.sign(accessClaims(VIEWER, NOW, { exp: NOW - 3600 })),
        await other.sign(accessClaims(VIEWER, NOW)),
      ];

      const statuses = await Promise.all(
        tokens.map(async (token) => await statusOf("/", { token }))
      );

      expect(statuses).toStrictEqual([404, 404, 404]);
    });

    it("Access が未設定なら JWT があっても同定しない", async () => {
      await seedLunch("invited");

      const env = { ...platform.env, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" };

      const denied = await bodyOf("/", { as: VIEWER, env });

      expect(denied.status).toBe(404);
      expect(denied.body).not.toContain("/_yoyou/login");
    });

    it("404 にはログインへの導線を付ける", async () => {
      await seedLunch("invited");

      await expect(textOf("/docs/?a=1")).resolves.toContain(
        `href="/_yoyou/login?next=${encodeURIComponent("/docs/?a=1")}"`
      );
    });
  });

  describe("パス単位の公開範囲", () => {
    const rules = { "/drafts/": "private", "/public/": "public" } as const;

    it("public の規則は未ログインでも見られる", async () => {
      await seedLunch("invited", { rules });

      await expect(bodyOf("/public/hello.html")).resolves.toMatchObject({
        body: "hello",
        status: 200,
      });
    });

    it("private の規則は viewer に見せない", async () => {
      await seedLunch("invited", { rules });

      await expect(statusOf("/drafts/plan.html", { as: VIEWER })).resolves.toBe(
        404
      );
      await expect(statusOf("/drafts/plan.html", { as: EDITOR })).resolves.toBe(
        200
      );
    });

    it.each(["/%64rafts/plan.html", "/drafts/%70lan.html"])(
      "percent-encoding（%s）で規則をすり抜けられない",
      async (path) => {
        await seedLunch("public", { rules });

        await expect(statusOf(path, { as: VIEWER })).resolves.toBe(404);
        await expect(statusOf(path, { as: EDITOR })).resolves.toBe(200);
      }
    );

    it("percent-encoded で書かれた規則もデコードして当てる", async () => {
      await seedLunch("public", {
        rules: {
          [`/${encodeURIComponent("日本語 ファイル.html")}`]: "private",
        },
      });

      const path = `/${encodeURIComponent("日本語 ファイル.html")}`;

      await expect(statusOf(path)).resolves.toBe(404);
      await expect(statusOf(path, { as: OWNER })).resolves.toBe(200);
    });

    it("ファイル名に文字どおり %20 を含むときも、書いたままの規則で守られる", async () => {
      await seed({
        current: 1,
        name: "lunch",
        revisions: {
          1: { files: { "report%20final/x.html": "secret" }, status: "ready" },
        },
        rules: { "/report%20final/": "private" },
        visibility: "public",
      });

      await expect(statusOf("/report%2520final/x.html")).resolves.toBe(404);
      await expect(
        statusOf("/report%2520final/x.html", { as: OWNER })
      ).resolves.toBe(200);
    });

    it("ディレクトリの規則は index.html を補ったパスで判定する", async () => {
      await seedLunch("public", { rules: { "/docs/index.html": "private" } });

      await expect(statusOf("/docs/")).resolves.toBe(404);
      await expect(statusOf("/docs/", { as: OWNER })).resolves.toBe(200);
    });
  });

  describe("パスのデコード", () => {
    it("percent-encoded のパスをデコードして R2 のキーにする", async () => {
      await seedLunch("public");

      const path = `/${encodeURIComponent("日本語 ファイル.html")}`;

      await expect(textOf(path)).resolves.toBe("nihongo");
    });

    it.each(["/%2E%2E/x", "/a%2Fb", "/a%00b", "/%E6%97", "/a//b"])(
      "不正なパス %s は 404",
      async (path) => {
        await seedLunch("public");

        await expect(statusOf(path)).resolves.toBe(404);
      }
    );
  });

  describe("/rev/<n>/ プレビュー", () => {
    it("ready のリビジョンを返す", async () => {
      await seedLunch("invited");

      const res = await bodyOf("/rev/1/", { as: VIEWER });

      expect(res).toMatchObject({ body: "v1", status: 200 });
      expect(res.headers.get("x-yoyou-revision")).toBe("1");
    });

    it("public のサイトでもプレビューは招待された人だけ", async () => {
      await seedLunch("public");

      await expect(statusOf("/rev/1/")).resolves.toBe(404);
      await expect(statusOf("/rev/1/", { as: STRANGER })).resolves.toBe(404);
      await expect(statusOf("/rev/1/", { as: VIEWER })).resolves.toBe(200);
    });

    it("private のサイトのプレビューは所有者と editor だけ", async () => {
      await seedLunch("private");

      await expect(statusOf("/rev/1/", { as: VIEWER })).resolves.toBe(404);
      await expect(statusOf("/rev/1/", { as: EDITOR })).resolves.toBe(200);
    });

    it.each(["/rev/3/", "/rev/4/", "/rev/99/", "/rev/0/", "/rev/x/"])(
      "ready でない・無いリビジョン %s は所有者にも 404",
      async (path) => {
        await seedLunch("private");

        await expect(statusOf(path, { as: OWNER })).resolves.toBe(404);
      }
    );

    it("/rev/<n> は末尾スラッシュへ 301（クエリは保つ）", async () => {
      await seedLunch("public");

      const res = await get("/rev/1?x=1");

      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe("/rev/1/?x=1");
    });

    it("現行と同じリビジョンもプレビューできる", async () => {
      await seedLunch("invited");

      await expect(textOf("/rev/2/docs/", { as: VIEWER })).resolves.toBe(
        "docs"
      );
    });
  });

  interface SeedAuthCodeOptions {
    readonly code?: string;
    readonly host?: string;
    readonly state: string;
    readonly email?: string;
    readonly expiresAt?: string;
    readonly sessionExpiresAt?: string;
  }

  /** 管理ホスト（POST /v1/auth/codes）が発行した認可コードを D1 に置く。 */
  const seedAuthCode = async (
    options: SeedAuthCodeOptions
  ): Promise<string> => {
    const code = options.code ?? authCodeOf(`code_${crypto.randomUUID()}`);

    const [codeHash, stateHash] = await Effect.runPromise(
      Effect.all([hashTokenHex(code), hashTokenHex(options.state)])
    );

    const expiresAt =
      options.expiresAt ?? new Date(NOW_MS + 60 * 1000).toISOString();

    const sessionExpiresAt =
      options.sessionExpiresAt ?? new Date(NOW_MS + 3600 * 1000).toISOString();

    await platform.env.DB.prepare(
      `INSERT INTO site_auth_codes
         (code_hash, host, state_hash, email, session_expires_at, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
    )
      .bind(
        codeHash,
        options.host ?? `lunch.${BASE_DOMAIN}`,
        stateHash,
        options.email ?? VIEWER,
        sessionExpiresAt,
        expiresAt,
        AT
      )
      .run();

    return code;
  };

  /** /_yoyou/login を通り、管理ホストへのリダイレクト先と state の Cookie を得る。 */
  const startLogin = async (next = "/docs/", env?: Env) => {
    const res = await get(`/_yoyou/login?next=${encodeURIComponent(next)}`, {
      env,
    });

    const location = new URL(res.headers.get("location") ?? "");
    const state = location.searchParams.get("state") ?? "";

    return {
      location,
      res,
      state,
      stateCookie: pairOf(setCookieOf(res, LOGIN_STATE_COOKIE)),
    };
  };

  describe("ページを直接開いたときの自動ログイン", () => {
    const navigation = {
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
    };

    it.each([
      [OWNER, 200, "docs"],
      [STRANGER, 404, "ログインして開く"],
    ] as const)(
      "非公開のページに %s で戻ると %i で止まる",
      async (email, status, text) => {
        await seedLunch("private");
        const path = "/docs/?q=%E6%97%A5%20a&next=%2Fother";
        const start = await get(path, { headers: navigation });
        const target = new URL(start.headers.get("location") ?? "");
        expect({
          status: start.status,
          cache: start.headers.get("cache-control"),
          referrer: start.headers.get("referrer-policy"),
          target: target.origin + target.pathname,
          host: target.searchParams.get("host"),
          next: target.searchParams.get("next"),
        }).toStrictEqual({
          status: 302,
          cache: "no-store",
          referrer: "no-referrer",
          target: `https://admin.${BASE_DOMAIN}/auth/site`,
          host: `lunch.${BASE_DOMAIN}`,
          next: path,
        });
        const state = target.searchParams.get("state") ?? "";
        const code = await seedAuthCode({ email, state });

        const callback = await get(authCallbackPath(code, state, path), {
          headers: {
            ...navigation,
            Cookie: pairOf(setCookieOf(start, LOGIN_STATE_COOKIE)),
          },
        });

        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toBe(
          `https://lunch.${BASE_DOMAIN}${path}`
        );

        const page = await get(path, {
          headers: {
            ...navigation,
            Cookie: pairOf(setCookieOf(callback, SESSION_COOKIE)),
          },
        });

        expect(page.status).toBe(status);
        await expect(page.text()).resolves.toContain(text);
      }
    );

    it("招待制・非公開パス・プレビューと存在しないサイトやファイルを区別させない", async () => {
      await seedLunch("public", {
        rules: { "/docs/": "private", "/drafts/": "invited" },
      });

      const targets = [
        [`lunch.${BASE_DOMAIN}`, "/docs/"],
        [`lunch.${BASE_DOMAIN}`, "/drafts/plan.html"],
        [`lunch.${BASE_DOMAIN}`, "/rev/1/"],
        [`lunch.${BASE_DOMAIN}`, "/rev/999/"],
        [`lunch.${BASE_DOMAIN}`, "/missing"],
        [`missing.${BASE_DOMAIN}`, "/docs/"],
      ] as const;

      const results = await Promise.all(
        targets.map(async ([host, path]) => {
          const res = await get(path, { headers: navigation, host });
          const url = new URL(res.headers.get("location") ?? "");

          return [
            res.status,
            url.pathname,
            url.searchParams.get("host"),
            url.searchParams.get("next"),
          ];
        })
      );

      expect(results).toStrictEqual(
        targets.map(([host, path]) => [302, "/auth/site", host, path])
      );
      await expect(textOf("/", { headers: navigation })).resolves.toBe("v2");
    });

    it("権限不足・ログイン失敗・認証未設定のときは自動でやり直さない", async () => {
      await seedLunch("private");

      const disabled = {
        ...platform.env,
        ACCESS_TEAM_DOMAIN: "",
        ACCESS_AUD: "",
      };

      const attempts = await Promise.all([
        get("/", { as: STRANGER, headers: navigation }),
        get("/", { env: disabled, headers: navigation }),
        get("/_yoyou/auth?state=invalid", { headers: navigation }),
        get("/", {
          headers: { ...navigation, Cookie: `${SESSION_COOKIE}=invalid` },
        }),
      ]);

      for (const res of attempts) {
        expect(res.status).toBe(404);
        expect(res.headers.has("location")).toBeFalsy();
        expect(setCookies(res)).toStrictEqual([]);
      }
    });

    it("画像・iframe・fetch・先読み・HEAD からはログインを始めない", async () => {
      await seedLunch("private");

      const requests = [
        { "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors" },
        { ...navigation, "Sec-Fetch-Dest": "iframe" },
        { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" },
        { ...navigation, "Sec-Purpose": "prefetch;prerender" },
        { ...navigation, Purpose: "prefetch" },
      ] as const;

      const statuses = await Promise.all(
        requests.map(async (headers) => await statusOf("/", { headers }))
      );

      expect(statuses).toStrictEqual(requests.map(() => 404));
      await expect(
        statusOf("/", { headers: navigation, method: "HEAD" })
      ).resolves.toBe(404);
    });
  });

  describe("/_yoyou/login（入口）", () => {
    it("state を __Host- の Cookie に置き、管理ホストの /auth/site へ送る（host・next・state を渡す）", async () => {
      const { location, res, state, stateCookie } =
        await startLogin("/docs/?a=1");

      expect({
        host: location.searchParams.get("host"),
        next: location.searchParams.get("next"),
        referrerPolicy: res.headers.get("referrer-policy"),
        stateCookie,
        status: res.status,
        target: `${location.origin}${location.pathname}`,
      }).toStrictEqual({
        host: `lunch.${BASE_DOMAIN}`,
        next: "/docs/?a=1",
        referrerPolicy: "no-referrer",
        stateCookie: `${LOGIN_STATE_COOKIE}=${state}`,
        status: 302,
        target: `https://admin.${BASE_DOMAIN}/auth/site`,
      });
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    });

    it("AUTH_ORIGIN を別ドメインに設定すればその管理ホストへ送り、ユーザーサイトのサブドメインは無視する", async () => {
      const custom = await startLogin("/docs/", {
        ...platform.env,
        AUTH_ORIGIN: "https://auth.separate-admin.test",
      });

      expect(`${custom.location.origin}${custom.location.pathname}`).toBe(
        "https://auth.separate-admin.test/auth/site"
      );

      const rejected = await startLogin("/docs/", {
        ...platform.env,
        AUTH_ORIGIN: `https://evil.${BASE_DOMAIN}`,
      });

      expect(`${rejected.location.origin}${rejected.location.pathname}`).toBe(
        `https://admin.${BASE_DOMAIN}/auth/site`
      );
    });

    it("state の Cookie は __Host- の条件を満たし、10 分で切れる", async () => {
      const { res, state } = await startLogin();

      expect(setCookieOf(res, LOGIN_STATE_COOKIE)).toBe(
        `${LOGIN_STATE_COOKIE}=${state}; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax`
      );
    });

    it("state は毎回違う", async () => {
      const [first, second] = await Promise.all([startLogin(), startLogin()]);

      expect(first.state).not.toBe(second.state);
    });

    it("親ドメインの CF_Authorization 削除に頼らず、state Cookie だけを発行する", async () => {
      const { res } = await startLogin();

      expect(setCookies(res)).toHaveLength(1);
      expect(
        setCookies(res)[0]?.startsWith(`${LOGIN_STATE_COOKIE}=`)
      ).toBeTruthy();
    });

    it("外部への next は / に正規化してから管理ホストへ渡す", async () => {
      const { location } = await startLogin("//evil.test/steal");

      expect(location.searchParams.get("next")).toBe("/");
    });

    it("Access が未設定なら 404 で、Cookie も置かない", async () => {
      const env = { ...platform.env, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" };
      const res = await get("/_yoyou/login", { env });

      expect(res.status).toBe(404);
      expect(setCookies(res)).toStrictEqual([]);
    });
  });

  describe("/_yoyou/auth（単回使用認可コードのコールバック）", () => {
    it("state と認可コードが一致すれば、ホスト限定の不透明セッション（__Host- Cookie）を発行して next へ戻す", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/?a=1");
      const code = await seedAuthCode({ email: VIEWER, state });

      const res = await get(authCallbackPath(code, state, "/docs/?a=1"), {
        headers: { Cookie: stateCookie },
      });

      const sessionSetCookie = setCookieOf(res, SESSION_COOKIE);

      const sessionToken = pairOf(sessionSetCookie).slice(
        `${SESSION_COOKIE}=`.length
      );

      expect({
        clearState: setCookieOf(res, LOGIN_STATE_COOKIE),
        location: res.headers.get("location"),
        referrerPolicy: res.headers.get("referrer-policy"),
        sessionSetCookie,
        status: res.status,
      }).toStrictEqual({
        clearState: `${LOGIN_STATE_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
        location: `https://lunch.${BASE_DOMAIN}/docs/?a=1`,
        referrerPolicy: "no-referrer",
        sessionSetCookie: `${SESSION_COOKIE}=${sessionToken}; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Lax`,
        status: 302,
      });
      expect(isSiteSessionToken(sessionToken)).toBeTruthy();
    });

    it("入口から認可コード交換を通すと、発行した不透明セッションで招待されたページを開ける（別ホストでは使えない）", async () => {
      await seedLunch("invited");
      await seed({
        current: 1,
        invitations: { [VIEWER]: "viewer" },
        name: "other",
        revisions: {
          1: { files: { "index.html": "other-v1" }, status: "ready" },
        },
        visibility: "invited",
      });

      const { state, stateCookie } = await startLogin("/docs/");
      const code = await seedAuthCode({ email: VIEWER, state });

      const res = await get(authCallbackPath(code, state, "/docs/"), {
        headers: { Cookie: stateCookie },
      });

      const sessionCookiePair = pairOf(setCookieOf(res, SESSION_COOKIE));

      const page = await handler.fetch(
        new Request(res.headers.get("location") ?? "", {
          headers: { Cookie: sessionCookiePair },
        }),
        platform.env
      );

      const onOtherHost = await handler.fetch(
        new Request(`https://other.${BASE_DOMAIN}/`, {
          headers: { Cookie: sessionCookiePair },
        }),
        platform.env
      );

      await expect(page.text()).resolves.toBe("docs");
      expect(onOtherHost.status).toBe(404);
    });

    it("招待リンク（next=/_yoyou/join/<token>）の新ログイン導線で、認可コードの身元だけに招待が付与される", async () => {
      await seedLunch("private");
      const inviteToken = "j".repeat(43);

      const inviteHash = await Effect.runPromise(hashTokenHex(inviteToken));

      await platform.env.DB.prepare(
        `INSERT INTO site_invite_links
           (id, token_hash, site, site_incarnation, path_prefix, rule_incarnation, role,
            max_uses, use_count, expires_at, created_at, created_by_email, revoked_at)
         VALUES ('lnk_0000000000000001', ?, 'lunch', ?, NULL, NULL, 'viewer', 1, 0, ?, ?, ?, NULL)`
      )
        .bind(
          inviteHash,
          AT,
          new Date(NOW_MS + 86_400_000).toISOString(),
          AT,
          OWNER
        )
        .run();

      // 1. 未ログインで招待リンクを開くと /_yoyou/login?next=/_yoyou/join/<token> へ送られる。
      const joinStart = await get(`/_yoyou/join/${inviteToken}`);
      const loginUrl = new URL(joinStart.headers.get("location") ?? "");

      // 2. /_yoyou/login が管理ホストへ送る。
      const loginRes = await get(`${loginUrl.pathname}${loginUrl.search}`);
      const adminUrl = new URL(loginRes.headers.get("location") ?? "");
      const state = adminUrl.searchParams.get("state") ?? "";
      const stateCookie = pairOf(setCookieOf(loginRes, LOGIN_STATE_COOKIE));

      // 3. 管理ホストが VIEWER の認可コードを発行し、/_yoyou/auth で消費してセッションを得る。
      const code = await seedAuthCode({ email: VIEWER, state });

      const authRes = await get(
        authCallbackPath(code, state, `/_yoyou/join/${inviteToken}`),
        { headers: { Cookie: stateCookie } }
      );

      // 4. セッション Cookie で /_yoyou/join/<token> に戻ると VIEWER に招待が付与される。
      const joined = await get(`/_yoyou/join/${inviteToken}`, {
        headers: { Cookie: pairOf(setCookieOf(authRes, SESSION_COOKIE)) },
      });

      const invitation = await platform.env.DB.prepare(
        "SELECT email, role FROM site_invitations WHERE site = 'lunch' AND email = ?"
      )
        .bind(VIEWER)
        .first<{ email: string; role: string }>();

      expect({
        adminNext: adminUrl.searchParams.get("next"),
        adminOrigin: adminUrl.origin,
        authLocation: authRes.headers.get("location"),
        invitation,
        joinedLocation: joined.headers.get("location"),
        statuses: [joinStart.status, authRes.status, joined.status],
      }).toStrictEqual({
        adminNext: `/_yoyou/join/${inviteToken}`,
        adminOrigin: `https://admin.${BASE_DOMAIN}`,
        authLocation: `https://lunch.${BASE_DOMAIN}/_yoyou/join/${inviteToken}`,
        invitation: { email: VIEWER, role: "viewer" },
        joinedLocation: `https://lunch.${BASE_DOMAIN}/`,
        statuses: [302, 302, 302],
      });
    });

    it.each([
      [
        "state の Cookie が無い（別サイトから直接送られた）",
        (state: string) => ({ cookie: "", queryState: state }),
      ],
      [
        "state が Cookie と違う",
        (state: string) => ({
          cookie: state,
          queryState: `${state.startsWith("x") ? "y" : "x"}${state.slice(1)}`,
        }),
      ],
      [
        "state がクエリに無い",
        (state: string) => ({ cookie: state, queryState: "" }),
      ],
    ])(
      "%s なら Cookie を発行せず、やり直しの導線を付けた 404",
      async (_label, make) => {
        await seedLunch("invited");

        const { state } = await startLogin();
        const code = await seedAuthCode({ state });
        const { cookie, queryState } = make(state);

        const res = await get(
          `/_yoyou/auth?code=${code}&next=${encodeURIComponent("/docs/")}${queryState === "" ? "" : `&state=${queryState}`}`,
          {
            headers:
              cookie === ""
                ? {}
                : { Cookie: `${LOGIN_STATE_COOKIE}=${cookie}` },
          }
        );

        expect(res.status).toBe(404);
        expect(setCookieOf(res, SESSION_COOKIE)).toBeUndefined();
        await expect(res.text()).resolves.toContain(
          `href="/_yoyou/login?next=${encodeURIComponent("/docs/")}"`
        );
      }
    );

    it("state の Cookie が 2 つ届いたら通さない", async () => {
      const { state } = await startLogin();
      const code = await seedAuthCode({ state });

      const res = await get(authCallbackPath(code, state), {
        headers: {
          Cookie: `${LOGIN_STATE_COOKIE}=${state}; ${LOGIN_STATE_COOKIE}=${state}`,
        },
      });

      expect(res.status).toBe(404);
      expect(setCookieOf(res, SESSION_COOKIE)).toBeUndefined();
    });

    it("state と結び付かない別人の認可コード（すり替え）は拒否する", async () => {
      await seedLunch("invited");

      // 被害者が自分の state でログインを開始する。
      const victim = await startLogin("/docs/");
      // 攻撃者が別の state で自分宛ての認可コードを発行して差し替える。
      const attackerState = "a".repeat(43);

      const attackerCode = await seedAuthCode({
        email: STRANGER,
        state: attackerState,
      });

      const res = await get(
        authCallbackPath(attackerCode, victim.state, "/docs/"),
        { headers: { Cookie: victim.stateCookie } }
      );

      expect(res.status).toBe(404);
      expect(setCookieOf(res, SESSION_COOKIE)).toBeUndefined();
    });

    it("一度使った認可コードの再利用は拒否する（同時送信でも 1 回だけ成功する）", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/");
      const code = await seedAuthCode({ email: VIEWER, state });

      const [first, second] = await Promise.all([
        get(authCallbackPath(code, state), {
          headers: { Cookie: stateCookie },
        }),
        get(authCallbackPath(code, state), {
          headers: { Cookie: stateCookie },
        }),
      ]);

      expect(
        [first.status, second.status].toSorted((a, b) => a - b)
      ).toStrictEqual([302, 404]);

      // さらに後から再利用しても 404。
      const third = await get(authCallbackPath(code, state), {
        headers: { Cookie: stateCookie },
      });

      expect(third.status).toBe(404);
      expect(setCookieOf(third, SESSION_COOKIE)).toBeUndefined();
    });

    it("別ホスト宛てに発行された認可コードは拒否する", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/");

      const otherHostCode = await seedAuthCode({
        email: VIEWER,
        host: `other.${BASE_DOMAIN}`,
        state,
      });

      const res = await get(authCallbackPath(otherHostCode, state), {
        headers: { Cookie: stateCookie },
      });

      expect(res.status).toBe(404);
      expect(setCookieOf(res, SESSION_COOKIE)).toBeUndefined();
    });

    it("期限切れの認可コード・期限切れのセッション有効期限は拒否する", async () => {
      await seedLunch("invited");

      const first = await startLogin("/docs/");

      const expiredCode = await seedAuthCode({
        expiresAt: new Date(NOW_MS - 1000).toISOString(),
        state: first.state,
      });

      const resExpiredCode = await get(
        authCallbackPath(expiredCode, first.state),
        { headers: { Cookie: first.stateCookie } }
      );

      const second = await startLogin("/docs/");

      const expiredSession = await seedAuthCode({
        sessionExpiresAt: new Date(NOW_MS - 1000).toISOString(),
        state: second.state,
      });

      const resExpiredSession = await get(
        authCallbackPath(expiredSession, second.state),
        { headers: { Cookie: second.stateCookie } }
      );

      expect([resExpiredCode.status, resExpiredSession.status]).toStrictEqual([
        404, 404,
      ]);
      expect(setCookieOf(resExpiredCode, SESSION_COOKIE)).toBeUndefined();
      expect(setCookieOf(resExpiredSession, SESSION_COOKIE)).toBeUndefined();
    });

    it("HEAD では認可コードを消費せず 405 を返す", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/");
      const code = await seedAuthCode({ email: VIEWER, state });

      const head = await get(authCallbackPath(code, state), {
        headers: { Cookie: stateCookie },
        method: "HEAD",
      });

      const after = await get(authCallbackPath(code, state), {
        headers: { Cookie: stateCookie },
      });

      expect([head.status, after.status]).toStrictEqual([405, 302]);
    });

    it("Cookie の JWT や Cf-Access-Jwt-Assertion だけではセッション Cookie を発行しない（押し込み・直接昇格の廃止）", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/");
      const attackerToken = await signer.sign(accessClaims(STRANGER, NOW));

      const byHeader = await get(
        `/_yoyou/auth?next=${encodeURIComponent("/docs/")}&state=${state}`,
        {
          headers: { Cookie: stateCookie },
          token: attackerToken,
        }
      );

      const byCookie = await get(
        `/_yoyou/auth?next=${encodeURIComponent("/docs/")}&state=${state}`,
        {
          headers: {
            Cookie: `${stateCookie}; CF_Authorization=${attackerToken}; ${SESSION_COOKIE}=${attackerToken}`,
          },
        }
      );

      expect([byHeader.status, byCookie.status]).toStrictEqual([404, 404]);
      expect(setCookieOf(byHeader, SESSION_COOKIE)).toBeUndefined();
      expect(setCookieOf(byCookie, SESSION_COOKIE)).toBeUndefined();
    });

    it.each(["//evil.test/", "/.//evil.test", "https://evil.test/"])(
      "外部への next（%s）はサイトのトップに倒す",
      async (next) => {
        const { state, stateCookie } = await startLogin(next);
        const code = await seedAuthCode({ email: VIEWER, state });

        const res = await get(authCallbackPath(code, state, next), {
          headers: { Cookie: stateCookie },
        });

        expect(res.status).toBe(302);
        expect(new URL(res.headers.get("location") ?? "").host).toBe(
          `lunch.${BASE_DOMAIN}`
        );
      }
    );

    it("Access が未設定なら 404", async () => {
      const env = { ...platform.env, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" };
      const res = await get("/_yoyou/auth?state=x", { as: VIEWER, env });

      expect(res.status).toBe(404);
      expect(setCookies(res)).toStrictEqual([]);
    });
  });

  describe("/_yoyou/logout", () => {
    it.each([
      ["直接開いた", "none"],
      ["サイト自身のリンク", "same-origin"],
    ])(
      "%s なら __Host- の Cookie を消して管理ホストの Access ログアウトへ送る",
      async (_label, site) => {
        const res = await get("/_yoyou/logout", {
          headers: { "Sec-Fetch-Site": site },
        });

        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(
          `https://admin.${BASE_DOMAIN}/cdn-cgi/access/logout`
        );
        expect(setCookies(res)).toStrictEqual([
          `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
        ]);
      }
    );

    it("ログアウトで D1 のホスト限定セッションも即時失効する", async () => {
      await seedLunch("invited");

      const { state, stateCookie } = await startLogin("/docs/");
      const code = await seedAuthCode({ email: VIEWER, state });

      const authRes = await get(authCallbackPath(code, state), {
        headers: { Cookie: stateCookie },
      });

      const sessionPair = pairOf(setCookieOf(authRes, SESSION_COOKIE));

      await expect(
        statusOf("/docs/", { headers: { Cookie: sessionPair } })
      ).resolves.toBe(200);

      const logoutRes = await get("/_yoyou/logout", {
        headers: { Cookie: sessionPair, "Sec-Fetch-Site": "same-origin" },
      });

      expect(logoutRes.status).toBe(302);
      await expect(
        statusOf("/docs/", { headers: { Cookie: sessionPair } })
      ).resolves.toBe(404);
    });

    it.each(["same-site", "cross-site"])(
      "別サイトから（Sec-Fetch-Site: %s）は 403 でログアウトさせない",
      async (site) => {
        const res = await get("/_yoyou/logout", {
          headers: { "Sec-Fetch-Site": site },
        });

        expect(res.status).toBe(403);
        expect(setCookies(res)).toStrictEqual([]);
      }
    );

    it("Access が未設定ならサイトのトップへ", async () => {
      const env = { ...platform.env, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" };
      const res = await get("/_yoyou/logout", { env });

      expect(res.headers.get("location")).toBe(`https://lunch.${BASE_DOMAIN}/`);
    });
  });

  describe("/_yoyou/client.js（同梱クライアント）", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("どのサイトのホストでも D1 を引かずに同じスクリプトを返す（無いサイトでも 200）", async () => {
      const prepare = vi.spyOn(platform.env.DB, "prepare");

      const res = await get("/_yoyou/client.js", {
        host: `nope.${BASE_DOMAIN}`,
      });

      expect(prepare).not.toHaveBeenCalled();
      expect({
        cacheControl: res.headers.get("cache-control"),
        contentType: res.headers.get("content-type"),
        etag: res.headers.get("etag"),
        nosniff: res.headers.get("x-content-type-options"),
        robots: res.headers.get("x-robots-tag"),
        status: res.status,
      }).toStrictEqual({
        cacheControl: "public, max-age=300",
        contentType: "text/javascript; charset=utf-8",
        etag: CLIENT_SCRIPT_ETAG,
        nosniff: "nosniff",
        robots: "noindex, nofollow",
        status: 200,
      });
      await expect(res.text()).resolves.toBe(CLIENT_SCRIPT);
    });

    it("If-None-Match が当たれば 304（本文なし）", async () => {
      const res = await get("/_yoyou/client.js", {
        headers: { "If-None-Match": `"other", W/${CLIENT_SCRIPT_ETAG}` },
      });

      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(CLIENT_SCRIPT_ETAG);
      await expect(res.text()).resolves.toBe("");
    });

    it("If-None-Match が古ければ 200", async () => {
      const res = await get("/_yoyou/client.js", {
        headers: { "If-None-Match": '"stale"' },
      });

      expect(res.status).toBe(200);
    });

    it("HEAD は本文なしでヘッダだけ", async () => {
      const res = await get("/_yoyou/client.js", { method: "HEAD" });

      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBe(CLIENT_SCRIPT_ETAG);
      await expect(res.text()).resolves.toBe("");
    });

    it("サイトとして解釈できないホストでは 404", async () => {
      await expect(
        statusOf("/_yoyou/client.js", { host: `api.${BASE_DOMAIN}` })
      ).resolves.toBe(404);
    });

    it("GET / HEAD 以外は 405", async () => {
      await expect(
        statusOf("/_yoyou/client.js", { method: "POST" })
      ).resolves.toBe(405);
    });
  });

  /** D1 の呼び出しを数える env。 */
  const counted = () => {
    const d1 = countingD1(platform.env.DB);

    return { d1, env: { ...platform.env, DB: d1.db } };
  };

  /** キャッシュを数えられる偽物に差し替えた handler。 */
  const cached = () => {
    const fake = fakeCache();
    const context = collectingExecutionContext();

    return {
      ...context,
      fake,
      handler: createHandler({
        cache: fake.cache,
        keyStore: fakeJwks([signer.jwk], () => NOW_MS).keyStore,
        now: () => NOW_MS,
      }),
    };
  };

  describe("外部呼び出しの回数（docs/COST.md）", () => {
    it("public の表示は D1 1 往復（サイトとパス規則の 2 文。プレビューの文は流さない）", async () => {
      await seedLunch("public");
      const { d1, env } = counted();

      await expect(textOf("/", { env })).resolves.toBe("v2");
      expect(d1.counts).toMatchObject({ roundTrips: 1, statements: 2 });
      expect(d1.counts.sql.join("\n")).not.toContain("FROM revisions");
    });

    it("invited の表示は招待の照会（サイト単位・パス単位）も同じ batch に入れて D1 1 往復", async () => {
      await seedLunch("invited");
      const { d1, env } = counted();

      await expect(textOf("/", { as: VIEWER, env })).resolves.toBe("v2");
      expect(d1.counts).toMatchObject({ roundTrips: 1, statements: 4 });
    });

    it("プレビューも D1 1 往復（リビジョンの状態と招待を同じ batch で）", async () => {
      await seedLunch("public");
      const { d1, env } = counted();

      await expect(textOf("/rev/1/", { as: VIEWER, env })).resolves.toBe("v1");
      expect(d1.counts).toMatchObject({ roundTrips: 1, statements: 5 });
    });

    it("先に引いた招待は、検証したメールアドレスと一致したときだけ使う", async () => {
      await seedLunch("invited");
      // 招待されていない人の本物の Cookie に、招待された人を名乗る署名の通らないヘッダを重ねる。
      const signed = await signer.sign(accessClaims(VIEWER, NOW));
      const forged = `${signed.split(".").slice(0, 2).join(".")}.AAAA`;
      const stranger = await signer.sign(accessClaims(STRANGER, NOW));

      await expect(
        statusOf("/", {
          headers: {
            "Cf-Access-Jwt-Assertion": forged,
            Cookie: `${SESSION_COOKIE}=${stranger}`,
          },
        })
      ).resolves.toBe(404);
      await expect(
        statusOf("/", { as: STRANGER, via: "cookie" })
      ).resolves.toBe(404);
    });
  });

  describe("public の中身のエッジキャッシュ", () => {
    it("1 回目は R2 から返してキャッシュに置く", async () => {
      await seedLunch("public");
      const edge = cached();

      const first = await get("/", edge);

      expect(first.headers.get("x-yoyou-cache")).toBe("miss");
      await expect(first.text()).resolves.toBe("v2");
      await edge.settle();
      expect(edge.fake.counts.put).toBe(1);
    });

    it("2 回目は R2 を読まない（R2 から消しても返る）。D1 は毎回 1 往復", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/", edge)).resolves.toBe("v2");
      await edge.settle();
      await platform.env.SITES.delete(objectKey("lunch", AT, 2, "/index.html"));
      const { d1, env } = counted();

      const second = await get("/", { ...edge, env });

      expect(second.headers.get("x-yoyou-cache")).toBe("hit");
      await expect(second.text()).resolves.toBe("v2");
      expect(d1.counts.roundTrips).toBe(1);
    });

    it("当たった応答も閲覧者向けのヘッダで返す", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/", edge)).resolves.toBe("v2");
      await edge.settle();

      const second = await get("/", edge);

      expect(second.headers.get("cache-control")).toBe("no-cache");
      expect(second.headers.get("x-yoyou-revision")).toBe("2");
      expect(second.headers.get("content-type")).toBe(
        "text/html; charset=utf-8"
      );
    });

    it("公開範囲を private に変えると、キャッシュに中身があっても返さない（判定は毎回 D1）", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/", edge)).resolves.toBe("v2");
      await edge.settle();
      await platform.env.DB.prepare(
        "UPDATE sites SET visibility = 'private' WHERE name = 'lunch'"
      ).run();

      await expect(statusOf("/", edge)).resolves.toBe(404);
      await expect(textOf("/", { ...edge, as: OWNER })).resolves.toBe("v2");
      expect(edge.fake.counts.hits).toBe(0);
    });

    it("パス規則で public でなくなったファイルもキャッシュから返さない", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/docs/", edge)).resolves.toBe("docs");
      await edge.settle();
      await platform.env.DB.prepare(
        "INSERT INTO site_path_rules (site, path_prefix, visibility, created_at) VALUES ('lunch', '/docs/', 'invited', ?)"
      )
        .bind(AT)
        .run();

      await expect(statusOf("/docs/", edge)).resolves.toBe(404);
    });

    it("ロールバック（現行ポインタの付け替え）は別のキーを引くので、すぐ反映される", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/", edge)).resolves.toBe("v2");
      await edge.settle();
      await platform.env.DB.prepare(
        "UPDATE sites SET current_revision = 1 WHERE name = 'lunch'"
      ).run();

      await expect(textOf("/", edge)).resolves.toBe("v1");
    });

    it("消して同じ名前で作り直したサイトは、同じリビジョン番号でも前の中身を返さない", async () => {
      await seedLunch("public");
      const edge = cached();

      await expect(textOf("/", edge)).resolves.toBe("v2");
      await edge.settle();
      await platform.wipe();
      const nextIncarnation = "2030-01-01T00:00:00.000Z";

      await platform.env.DB.batch([
        platform.env.DB.prepare(
          `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
           VALUES ('lunch', 'public', ?, 2, ?, ?)`
        ).bind(OWNER, nextIncarnation, AT),
        platform.env.DB.prepare(
          "INSERT INTO revisions (site, number, status, created_at, incarnation) VALUES ('lunch', 2, 'ready', ?, ?)"
        ).bind(AT, nextIncarnation),
      ]);
      await platform.env.SITES.put(
        objectKey("lunch", nextIncarnation, 2, "/index.html"),
        "new"
      );

      await expect(textOf("/", edge)).resolves.toBe("new");
    });

    it("旧代の認可後にサイトが削除・private で再作成されても、新代の R2 オブジェクトを読めない", async () => {
      await seedLunch("public");

      const nextIncarnation = "2030-01-01T00:00:00.000Z";
      const realSites = platform.env.SITES;

      const racingSites: R2Bucket = {
        ...realSites,
        createMultipartUpload: async (key, options) =>
          await realSites.createMultipartUpload(key, options),
        delete: async (keys) => {
          await realSites.delete(keys);
        },
        get: async (key: string, options?: R2GetOptions) => {
          // 認可（D1 loadSite）通過後・R2 読み取り直前に旧代が削除され、
          // 同じリビジョン番号 2 の private な新代が作られた競合を再現する。
          await platform.wipe();
          await platform.env.DB.batch([
            platform.env.DB.prepare(
              `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
               VALUES ('lunch', 'private', ?, 2, ?, ?)`
            ).bind(OWNER, nextIncarnation, nextIncarnation),
            platform.env.DB.prepare(
              "INSERT INTO revisions (site, number, status, created_at, incarnation) VALUES ('lunch', 2, 'ready', ?, ?)"
            ).bind(nextIncarnation, nextIncarnation),
          ]);
          await realSites.put(
            objectKey("lunch", nextIncarnation, 2, "/index.html"),
            "TOP-SECRET-NEW-TENANT"
          );

          return await realSites.get(key, options);
        },
        head: async (key) => await realSites.head(key),
        list: async (options) => await realSites.list(options),
        put: async (key, value, options) =>
          await realSites.put(key, value, options),
        resumeMultipartUpload: (key, uploadId) =>
          realSites.resumeMultipartUpload(key, uploadId),
      };

      const res = await get("/", {
        env: { ...platform.env, SITES: racingSites },
      });

      expect(res.status).toBe(404);
      await expect(res.text()).resolves.not.toContain("TOP-SECRET-NEW-TENANT");
    });

    it("移行前（revisions.incarnation が NULL）のリビジョンは旧キーで配信でき、新代とは交差しない", async () => {
      await platform.env.DB.batch([
        platform.env.DB.prepare(
          `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
           VALUES ('lunch', 'public', ?, 1, ?, ?)`
        ).bind(OWNER, AT, AT),
        platform.env.DB.prepare(
          "INSERT INTO revisions (site, number, status, created_at) VALUES ('lunch', 1, 'ready', ?)"
        ).bind(AT),
      ]);
      await platform.env.SITES.put(
        "sites/lunch/revisions/1/index.html",
        "legacy-v1"
      );

      await expect(bodyOf("/")).resolves.toMatchObject({
        body: "legacy-v1",
        status: 200,
      });

      // 新代は incarnation 付きキーにしか書かないため、別代の R2 オブジェクトは読めない。
      await platform.env.SITES.delete("sites/lunch/revisions/1/index.html");
      await platform.env.SITES.put(
        objectKey("lunch", "2030-01-01T00:00:00.000Z", 1, "/index.html"),
        "new-private"
      );

      await expect(statusOf("/")).resolves.toBe(404);
    });

    it("public 以外とプレビューはキャッシュに置かない", async () => {
      await seedLunch("invited");
      const edge = cached();

      await expect(textOf("/", { ...edge, as: VIEWER })).resolves.toBe("v2");
      await expect(textOf("/rev/1/", { ...edge, as: VIEWER })).resolves.toBe(
        "v1"
      );
      await edge.settle();
      expect(edge.fake.counts).toMatchObject({ match: 0, put: 0 });
    });
  });

  /** 1 回目の応答の ETag（キャッシュにも置く）。 */
  const firstEtag = async (edge: ReturnType<typeof cached>) => {
    const first = await get("/", edge);

    await first.text();
    await edge.settle();

    return first.headers.get("etag") ?? "";
  };

  describe("条件付きリクエスト（If-None-Match）", () => {
    it("R2 から読むときも、当たれば本文なしの 304", async () => {
      await seedLunch("public");
      const etag = await firstEtag(cached());

      const res = await get("/", { headers: { "If-None-Match": etag } });

      expect(res.status).toBe(304);
      await expect(res.text()).resolves.toBe("");
    });

    it("キャッシュに当たったときも、どれかの ETag が当たれば 304", async () => {
      await seedLunch("public");
      const edge = cached();
      const etag = await firstEtag(edge);

      const res = await get("/", {
        ...edge,
        headers: { "If-None-Match": `"other", ${etag}` },
      });

      expect(res.status).toBe(304);
      expect(res.headers.get("x-yoyou-cache")).toBe("hit");
      await expect(res.text()).resolves.toBe("");
    });

    it.each(["foo", "", '"unterminated', '"a", b'])(
      "形の崩れた If-None-Match（%s）は無視して 200（500 にしない）",
      async (value) => {
        await seedLunch("invited");

        const res = await get("/", {
          as: VIEWER,
          headers: { "If-None-Match": value },
        });

        expect(res.status).toBe(200);
        await expect(res.text()).resolves.toBe("v2");
      }
    );

    it("ETag が古ければ 200 で本文を返す", async () => {
      await seedLunch("public");
      const edge = cached();

      await firstEtag(edge);

      const res = await get("/", {
        ...edge,
        headers: { "If-None-Match": '"stale"' },
      });

      expect(res.status).toBe(200);
      await expect(res.text()).resolves.toBe("v2");
    });
  });

  describe("X-Robots-Tag（全応答への検索避けヘッダ付与）", () => {
    const ROBOTS_VALUE = "noindex, nofollow";

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ["public", null],
      ["invited", VIEWER],
      ["private", OWNER],
    ] as const)(
      "公開範囲 %s のコンテンツ配信（200）に X-Robots-Tag: noindex, nofollow が付く",
      async (visibility, as) => {
        await seedLunch(visibility);

        const res = await get("/", { as });

        expect(res.status).toBe(200);
        expect(res.headers.get("x-robots-tag")).toBe(ROBOTS_VALUE);
      }
    );

    it("公開ページの 404・無いサイト・不正ホスト・権限なしの 404 すべてに X-Robots-Tag: noindex, nofollow が付く", async () => {
      await seedLunch("public", { rules: { "/drafts/": "private" } });

      const responses = await Promise.all([
        get("/missing.html"),
        get("/", { host: `nope.${BASE_DOMAIN}` }),
        get("/", { host: `api.${BASE_DOMAIN}` }),
        get("/drafts/plan.html"),
      ]);

      expect(
        responses.map((res) => [res.status, res.headers.get("x-robots-tag")])
      ).toStrictEqual([
        [404, ROBOTS_VALUE],
        [404, ROBOTS_VALUE],
        [404, ROBOTS_VALUE],
        [404, ROBOTS_VALUE],
      ]);
    });

    it("リダイレクト（301 / 302）とエラー（403 / 405 / 500）にも既存ヘッダを保ったまま付く", async () => {
      await seedLunch("public");

      const { res: loginRes, state, stateCookie } = await startLogin("/docs/");
      const code = await seedAuthCode({ email: VIEWER, state });

      const authRes = await get(authCallbackPath(code, state, "/docs/"), {
        headers: { Cookie: stateCookie },
      });

      const [revRedirect, logoutRes, forbiddenRes, methodNotAllowedRes] =
        await Promise.all([
          get("/rev/1"),
          get("/_yoyou/logout", {
            headers: { "Sec-Fetch-Site": "same-origin" },
          }),
          get("/_yoyou/logout", {
            headers: { "Sec-Fetch-Site": "cross-site" },
          }),
          get("/", { method: "POST" }),
        ]);

      const { env: failingEnv } = counted();

      vi.spyOn(console, "error").mockReturnValue();
      vi.spyOn(failingEnv.DB, "batch").mockRejectedValueOnce(
        new Error("db down")
      );
      const serverErrorRes = await get("/", { env: failingEnv });

      expect([
        [revRedirect.status, revRedirect.headers.get("x-robots-tag")],
        [loginRes.status, loginRes.headers.get("x-robots-tag")],
        [authRes.status, authRes.headers.get("x-robots-tag")],
        [logoutRes.status, logoutRes.headers.get("x-robots-tag")],
        [forbiddenRes.status, forbiddenRes.headers.get("x-robots-tag")],
        [
          methodNotAllowedRes.status,
          methodNotAllowedRes.headers.get("x-robots-tag"),
        ],
        [serverErrorRes.status, serverErrorRes.headers.get("x-robots-tag")],
      ]).toStrictEqual([
        [301, ROBOTS_VALUE],
        [302, ROBOTS_VALUE],
        [302, ROBOTS_VALUE],
        [302, ROBOTS_VALUE],
        [403, ROBOTS_VALUE],
        [405, ROBOTS_VALUE],
        [500, ROBOTS_VALUE],
      ]);
      expect(loginRes.headers.get("referrer-policy")).toBe("no-referrer");
      expect(authRes.headers.get("referrer-policy")).toBe("no-referrer");
    });

    it("エッジキャッシュヒット（古いヘッダが残ったエントリも含む）と 304 応答にも付く", async () => {
      await seedLunch("public");
      const edge = cached();
      const etag = await firstEtag(edge);

      // デプロイ前のキャッシュ（x-robots-tag: noindex）を模擬しても最新値で上書きされる。
      for (const [key, entry] of edge.fake.entries) {
        edge.fake.entries.set(key, {
          ...entry,
          headers: [
            ...entry.headers.filter(([name]) => name !== "x-robots-tag"),
            ["x-robots-tag", "noindex"],
          ],
        });
      }

      const [hitRes, notModifiedRes, clientNotModifiedRes] = await Promise.all([
        get("/", edge),
        get("/", { ...edge, headers: { "If-None-Match": etag } }),
        get("/_yoyou/client.js", {
          headers: { "If-None-Match": CLIENT_SCRIPT_ETAG },
        }),
      ]);

      expect([
        [
          hitRes.status,
          hitRes.headers.get("x-yoyou-cache"),
          hitRes.headers.get("x-robots-tag"),
        ],
        [
          notModifiedRes.status,
          notModifiedRes.headers.get("x-yoyou-cache"),
          notModifiedRes.headers.get("x-robots-tag"),
        ],
        [
          clientNotModifiedRes.status,
          clientNotModifiedRes.headers.get("x-robots-tag"),
        ],
      ]).toStrictEqual([
        [200, "hit", ROBOTS_VALUE],
        [304, "hit", ROBOTS_VALUE],
        [304, ROBOTS_VALUE],
      ]);
    });
  });
});
