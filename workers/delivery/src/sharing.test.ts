/**
 * 配信 Worker の共有まわりの結合テスト: パス単位の招待と、招待リンクの参加（/_yoyou/join/<token>）。
 * miniflare のローカル D1 / R2 に管理 API と同じスキーマを流し、HTTP の入出力と D1 の行で確かめる。
 */
import { SESSION_COOKIE } from "@yoyou/access";
import {
  accessClaims,
  createSigner,
  fakeJwks,
  TEST_AUD,
  TEST_TEAM_DOMAIN,
} from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createHandler } from "./handler.ts";
import { objectKey } from "./path.ts";
import { countingD1 } from "./testing/counting.ts";
import { startLocalPlatform } from "./testing/platform.ts";
import type { LocalPlatform } from "./testing/platform.ts";

const BASE_DOMAIN = "example.test";
const ORIGIN = `https://lunch.${BASE_DOMAIN}`;

const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const AT = new Date(NOW_MS - 60_000).toISOString();
const LATER = new Date(NOW_MS + 24 * 60 * 60 * 1000).toISOString();
const EARLIER = new Date(NOW_MS - 1000).toISOString();

const OWNER = "owner@example.test";
const ALICE = "alice@example.test";
const BOB = "bob@example.test";

type Role = "editor" | "viewer";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** 43 文字の base64url（管理 API が発行するトークンと同じ形）。 */
const tokenOf = (seed: string): string => seed.padEnd(43, "x").slice(0, 43);

const sha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
};

interface SeedLink {
  readonly token: string;
  readonly site?: string;
  readonly path?: string | null;
  readonly role?: Role;
  readonly maxUses?: number;
  readonly useCount?: number;
  readonly expiresAt?: string;
  readonly revokedAt?: string | null;
  /** 発行したときのサイトの代（既定は seed したサイトの created_at）。 */
  readonly siteIncarnation?: string;
}

/** seedLink で省いた項目の既定値（lunch のサイト単位・viewer・1 回・明日まで・有効）。 */
const LINK_DEFAULTS = {
  expiresAt: LATER,
  maxUses: 1,
  path: null,
  revokedAt: null,
  role: "viewer",
  site: "lunch",
  siteIncarnation: AT,
  useCount: 0,
} satisfies Omit<Required<SeedLink>, "token">;

describe("yoyou-delivery の共有（パス単位の招待・招待リンク）", () => {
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

  const run = async (sql: string, ...params: (number | string | null)[]) =>
    await platform.env.DB.prepare(sql)
      .bind(...params)
      .run();

  /**
   * lunch: private のサイト（現行 1）。/docs/ は invited、/docs/secret/ は private、/admin は private の規則。
   */
  const seedLunch = async (): Promise<void> => {
    const { DB, SITES } = platform.env;

    await DB.batch([
      DB.prepare(
        `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
         VALUES ('lunch', 'private', ?, 1, ?, ?)`
      ).bind(OWNER, AT, AT),
      DB.prepare(
        "INSERT INTO revisions (site, number, status, created_at, incarnation) VALUES ('lunch', 1, 'ready', ?, ?)"
      ).bind(AT, AT),
      ...Object.entries({
        "/admin": "private",
        "/docs/": "invited",
        "/docs/secret/": "private",
      }).map(([path, visibility]) =>
        DB.prepare(
          "INSERT INTO site_path_rules (site, path_prefix, visibility, created_at) VALUES ('lunch', ?, ?, ?)"
        ).bind(path, visibility, AT)
      ),
    ]);

    await Promise.all(
      [
        "index.html",
        "docs/index.html",
        "docs/a.html",
        "docs/secret/s.html",
        "admin/index.html",
      ].map(
        async (path) =>
          await SITES.put(objectKey("lunch", AT, 1, `/${path}`), path, {
            httpMetadata: { contentType: "text/html; charset=utf-8" },
          })
      )
    );
  };

  const invitePath = async (path: string, email: string, role: Role) =>
    await run(
      "INSERT INTO site_path_invitations (site, path_prefix, email, role, created_at) VALUES ('lunch', ?, ?, ?, ?)",
      path,
      email,
      role,
      AT
    );

  const inviteSite = async (email: string, role: Role) =>
    await run(
      "INSERT INTO site_invitations (site, email, role, created_at) VALUES ('lunch', ?, ?, ?)",
      email,
      role,
      AT
    );

  let linkNumber = 0;

  const seedLink = async (seed: SeedLink): Promise<string> => {
    linkNumber += 1;
    const id = `lnk_${linkNumber.toString(16).padStart(16, "0")}`;
    const link = { ...LINK_DEFAULTS, ...seed };

    await run(
      `INSERT INTO site_invite_links
         (id, token_hash, site, site_incarnation, path_prefix, rule_incarnation, role,
          max_uses, use_count, expires_at, created_at, created_by_email, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      await sha256(link.token),
      link.site,
      link.siteIncarnation,
      link.path,
      link.path === null ? null : AT,
      link.role,
      link.maxUses,
      link.useCount,
      link.expiresAt,
      AT,
      OWNER,
      link.revokedAt
    );

    return id;
  };

  interface FetchOptions {
    readonly as?: string | null;
    readonly method?: string;
    readonly host?: string;
    readonly env?: typeof platform.env;
    /** 追加のリクエストヘッダ（Sec-Fetch-* など）。 */
    readonly headers?: Readonly<Record<string, string>>;
  }

  const get = async (path: string, options: FetchOptions = {}) => {
    const headers = new Headers(options.headers);

    if (options.as !== undefined && options.as !== null) {
      headers.set(
        "Cookie",
        `${SESSION_COOKIE}=${await signer.sign(accessClaims(options.as, NOW))}`
      );
    }

    return await handler.fetch(
      new Request(`https://${options.host ?? `lunch.${BASE_DOMAIN}`}${path}`, {
        headers,
        method: options.method ?? "GET",
        redirect: "manual",
      }),
      options.env ?? platform.env
    );
  };

  const statusOf = async (path: string, options: FetchOptions = {}) => {
    const res = await get(path, options);

    return res.status;
  };

  /** 閲覧者 as で各パスを開いたときのステータス（パスの順）。 */
  const statusesOf = async (as: string, paths: readonly string[]) =>
    await Promise.all(paths.map(async (path) => await statusOf(path, { as })));

  const linkRow = async (token: string) =>
    await platform.env.DB.prepare(
      "SELECT use_count AS useCount FROM site_invite_links WHERE token_hash = ?"
    )
      .bind(await sha256(token))
      .first<{ useCount: number }>();

  const siteRoleOf = async (email: string) => {
    const row = await platform.env.DB.prepare(
      "SELECT role FROM site_invitations WHERE site = 'lunch' AND email = ?"
    )
      .bind(email)
      .first<{ role: Role }>();

    return row?.role ?? null;
  };

  const pathRoleOf = async (path: string, email: string) => {
    const row = await platform.env.DB.prepare(
      "SELECT role FROM site_path_invitations WHERE site = 'lunch' AND path_prefix = ? AND email = ?"
    )
      .bind(path, email)
      .first<{ role: Role }>();

    return row?.role ?? null;
  };

  const joinAudits = async () => {
    const result = await platform.env.DB.prepare(
      "SELECT actor_email AS actorEmail, site, detail FROM audit_log WHERE action = 'site.inviteLink.join' ORDER BY id"
    ).all<{ actorEmail: string; site: string; detail: string }>();

    return result.results.map((row) => ({
      ...row,
      detail: decodeJson(row.detail),
    }));
  };

  describe("パス単位の招待", () => {
    it("viewer のパス招待は、そのパス配下の invited だけを見せる（サイトのほかの場所は 404）", async () => {
      await seedLunch();
      await invitePath("/docs/", ALICE, "viewer");

      const statuses = await statusesOf(ALICE, [
        "/docs/",
        "/docs/a.html",
        "/",
        "/admin/",
        // 配下の private の規則には viewer では入れない（サイト招待の viewer と同じ）。
        "/docs/secret/s.html",
      ]);

      expect(statuses).toStrictEqual([200, 200, 404, 404, 404]);
      // ほかの人は見えない。
      await expect(statusOf("/docs/", { as: BOB })).resolves.toBe(404);
    });

    it("editor のパス招待は、配下の private の規則（より長い規則）の下でも効く", async () => {
      await seedLunch();
      await invitePath("/docs/", ALICE, "editor");

      await expect(
        statusOf("/docs/secret/s.html", { as: ALICE })
      ).resolves.toBe(200);
      await expect(statusOf("/", { as: ALICE })).resolves.toBe(404);
    });

    it("サイト単位の招待とパス単位の招待は強いほうで判定する", async () => {
      await seedLunch();
      await inviteSite(ALICE, "viewer");
      await invitePath("/admin", ALICE, "editor");

      // サイトの既定は private なので viewer のサイト招待では見えないが、/admin の editor 招待で /admin は見える。
      await expect(statusOf("/", { as: ALICE })).resolves.toBe(404);
      await expect(statusOf("/docs/", { as: ALICE })).resolves.toBe(200);
      await expect(statusOf("/admin/", { as: ALICE })).resolves.toBe(200);
    });

    it("パス招待は検証したメールアドレスで引き直しても効く（先に引いた候補と違うとき）", async () => {
      await seedLunch();
      await invitePath("/docs/", ALICE, "viewer");

      const token = await signer.sign(accessClaims(ALICE, NOW));

      const res = await handler.fetch(
        new Request(`${ORIGIN}/docs/`, {
          // 検証できないヘッダの JWT が別人を名乗っても、Cookie の検証済みの身元で判定する。
          headers: {
            "Cf-Access-Jwt-Assertion": "x.y.z",
            Cookie: `${SESSION_COOKIE}=${token}`,
          },
        }),
        platform.env
      );

      expect(res.status).toBe(200);
    });
  });

  describe("招待リンクの参加（/_yoyou/join/<token>）", () => {
    it("未ログインならログインの入口へ送り、戻り先はこの URL。回数は使わない", async () => {
      await seedLunch();
      const token = tokenOf("anon");

      await seedLink({ token });

      const res = await get(`/_yoyou/join/${token}`);

      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `${ORIGIN}/_yoyou/login?next=${encodeURIComponent(`/_yoyou/join/${token}`)}`
      );
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
    });

    it("ログイン済みならサイトの招待に加え、回数を進め、監査に残してトップへ送る", async () => {
      await seedLunch();
      const token = tokenOf("site");

      const id = await seedLink({ maxUses: 2, role: "viewer", token });

      const res = await get(`/_yoyou/join/${token}`, { as: ALICE });

      expect({
        cacheControl: res.headers.get("cache-control"),
        location: res.headers.get("location"),
        status: res.status,
      }).toStrictEqual({
        cacheControl: "no-store",
        location: `${ORIGIN}/`,
        status: 302,
      });
      await expect(siteRoleOf(ALICE)).resolves.toBe("viewer");
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 1 });
      await expect(joinAudits()).resolves.toStrictEqual([
        {
          actorEmail: ALICE,
          detail: {
            email: ALICE,
            id,
            path: null,
            role: "viewer",
          },
          site: "lunch",
        },
      ]);
    });

    it("パスのリンクはそのパスの招待に加えて、そのパスへ送る（サイト単位の招待は増えない）", async () => {
      await seedLunch();
      const token = tokenOf("path");

      await seedLink({ path: "/docs/", role: "viewer", token });

      const res = await get(`/_yoyou/join/${token}`, { as: ALICE });

      expect(res.headers.get("location")).toBe(`${ORIGIN}/docs/`);
      await expect(pathRoleOf("/docs/", ALICE)).resolves.toBe("viewer");
      await expect(siteRoleOf(ALICE)).resolves.toBeNull();
      await expect(
        statusesOf(ALICE, ["/docs/a.html", "/"])
      ).resolves.toStrictEqual([200, 404]);
    });

    it("すでに同じ以上のロールで招待されていれば、回数を使わずに対象へ送る（ロールを下げない）", async () => {
      await seedLunch();
      await inviteSite(ALICE, "editor");
      const token = tokenOf("again");

      await seedLink({ role: "viewer", token });

      const res = await get(`/_yoyou/join/${token}`, { as: ALICE });

      expect(res.status).toBe(302);
      await expect(siteRoleOf(ALICE)).resolves.toBe("editor");
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
      await expect(joinAudits()).resolves.toHaveLength(0);
    });

    it("所有者・親のパスの招待を持つ人も、すでに招待済みとして扱う", async () => {
      await seedLunch();
      await invitePath("/docs/", BOB, "editor");
      const token = tokenOf("owner");

      await seedLink({ path: "/docs/secret/", role: "editor", token });

      await expect(
        get(`/_yoyou/join/${token}`, { as: OWNER })
      ).resolves.toHaveProperty("status", 302);
      await expect(
        get(`/_yoyou/join/${token}`, { as: BOB })
      ).resolves.toHaveProperty("status", 302);
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
    });

    it("viewer の招待を持つ人が editor のリンクを使うと editor に上がる", async () => {
      await seedLunch();
      await invitePath("/docs/", ALICE, "viewer");
      const token = tokenOf("upgrade");

      await seedLink({ path: "/docs/", role: "editor", token });

      await get(`/_yoyou/join/${token}`, { as: ALICE });

      await expect(pathRoleOf("/docs/", ALICE)).resolves.toBe("editor");
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 1 });
    });

    it("回数を使い切ったら exhausted（410）で、招待は増えない", async () => {
      await seedLunch();
      const token = tokenOf("once");

      await seedLink({ maxUses: 1, token });

      await expect(
        statusOf(`/_yoyou/join/${token}`, { as: ALICE })
      ).resolves.toBe(302);

      const res = await get(`/_yoyou/join/${token}`, { as: BOB });

      expect({
        error: res.headers.get("x-yoyou-join-error"),
        referrerPolicy: res.headers.get("referrer-policy"),
        robots: res.headers.get("x-robots-tag"),
        status: res.status,
      }).toStrictEqual({
        error: "exhausted",
        referrerPolicy: "no-referrer",
        robots: "noindex, nofollow",
        status: 410,
      });
      await expect(res.text()).resolves.toContain("使用回数の上限");
      await expect(siteRoleOf(BOB)).resolves.toBeNull();
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 1 });
    });

    it("同時に参加しても上限を超えない（負けた側は exhausted）", async () => {
      await seedLunch();
      const token = tokenOf("race");

      await seedLink({ maxUses: 1, token });

      const results = await Promise.all(
        [ALICE, BOB].map(
          async (email) => await get(`/_yoyou/join/${token}`, { as: email })
        )
      );

      expect(
        results.map((res) => res.status).toSorted((a, b) => a - b)
      ).toStrictEqual([302, 410]);
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 1 });
      await expect(joinAudits()).resolves.toHaveLength(1);
    });

    it.each([
      ["revoked", { revokedAt: EARLIER }, 410],
      ["expired", { expiresAt: EARLIER }, 410],
      ["target-gone", { siteIncarnation: EARLIER }, 410],
    ] as const)(
      "%s のリンクはそのエラー（ログイン前でも同じ）",
      async (reason, link, status) => {
        await seedLunch();
        const token = tokenOf(reason);

        await seedLink({ token, ...link });

        const responses = await Promise.all(
          [null, ALICE].map(
            async (as) => await get(`/_yoyou/join/${token}`, { as })
          )
        );

        expect(
          responses.map((res) => [
            res.status,
            res.headers.get("x-yoyou-join-error"),
          ])
        ).toStrictEqual([
          [status, reason],
          [status, reason],
        ]);
        await expect(siteRoleOf(ALICE)).resolves.toBeNull();
        await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
      }
    );

    it("パス規則を外した・作り直したパスのリンクは target-gone", async () => {
      await seedLunch();
      const removed = tokenOf("removed");
      const recreated = tokenOf("recreated");

      await seedLink({ path: "/docs/", token: removed });
      await seedLink({ path: "/admin", token: recreated });
      await run(
        "DELETE FROM site_path_rules WHERE site = 'lunch' AND path_prefix = '/docs/'"
      );
      await run(
        "UPDATE site_path_rules SET created_at = ? WHERE site = 'lunch' AND path_prefix = '/admin'",
        EARLIER
      );

      const responses = await Promise.all(
        [removed, recreated].map(
          async (token) => await get(`/_yoyou/join/${token}`, { as: ALICE })
        )
      );

      expect(
        responses.map((res) => res.headers.get("x-yoyou-join-error"))
      ).toStrictEqual(["target-gone", "target-gone"]);
    });

    it("削除中のサイトのリンクは target-gone", async () => {
      await seedLunch();
      const token = tokenOf("deleting");

      await seedLink({ token });
      await run("UPDATE sites SET deleting_at = ? WHERE name = 'lunch'", AT);

      const res = await get(`/_yoyou/join/${token}`, { as: ALICE });

      expect(res.status).toBe(410);
      expect(res.headers.get("x-yoyou-join-error")).toBe("target-gone");
    });

    it("読んでから書くまでの間に失効したら、書かずにその理由を返す", async () => {
      await seedLunch();
      const token = tokenOf("raced-revoke");

      await seedLink({ token });

      // 書き込みの batch（3 文）の直前に失効させる（読みの batch は先に通す）。
      const inner = platform.env.DB;
      const tokenHash = await sha256(token);

      const revokeBeforeWrite = async <T>(
        statements: D1PreparedStatement[]
      ): Promise<D1Result<T>[]> => {
        if (statements.length === 3) {
          await run(
            "UPDATE site_invite_links SET revoked_at = ? WHERE token_hash = ?",
            AT,
            tokenHash
          );
        }

        return await inner.batch<T>(statements);
      };

      const db: D1Database = {
        batch: revokeBeforeWrite,
        // oxlint-disable-next-line typescript/no-deprecated -- D1Database の型が求めるので委ねるだけ（使わない）
        dump: async () => await inner.dump(),
        exec: async (query) => await inner.exec(query),
        prepare: (query) => inner.prepare(query),
        withSession: (constraintOrBookmark) =>
          inner.withSession(constraintOrBookmark),
      };

      const res = await get(`/_yoyou/join/${token}`, {
        as: ALICE,
        env: { ...platform.env, DB: db },
      });

      expect(res.headers.get("x-yoyou-join-error")).toBe("revoked");
      await expect(siteRoleOf(ALICE)).resolves.toBeNull();
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
    });

    it.each([
      ["無いトークン", tokenOf("unknown")],
      ["形の違うトークン", "short"],
    ])("%s は not-found（404）", async (_label, token) => {
      await seedLunch();

      const res = await get(`/_yoyou/join/${token}`, { as: ALICE });

      const html = await res.text();

      expect(res.status).toBe(404);
      expect(res.headers.get("x-yoyou-join-error")).toBe("not-found");
      expect(html).toContain('<img src="data:image/webp;base64,');
      expect(html).not.toContain(token);
    });

    it("別のサイトのホストで開いたリンクは not-found", async () => {
      await seedLunch();
      await run(
        `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
         VALUES ('other', 'private', ?, ?, ?)`,
        OWNER,
        AT,
        AT
      );
      const token = tokenOf("other");

      await seedLink({ token });

      const res = await get(`/_yoyou/join/${token}`, {
        as: ALICE,
        host: `other.${BASE_DOMAIN}`,
      });

      expect(res.headers.get("x-yoyou-join-error")).toBe("not-found");
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
    });

    it.each([
      [
        "画像（<img>）",
        { "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors" },
      ],
      ["fetch", { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" }],
      ["iframe", { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate" }],
    ])(
      "画面の遷移でない読み込み（%s）では参加させない（403）",
      async (_label, headers) => {
        await seedLunch();
        const token = tokenOf(`subresource-${_label}`);

        await seedLink({ token });

        await expect(
          statusOf(`/_yoyou/join/${token}`, { as: ALICE, headers })
        ).resolves.toBe(403);
        await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
      }
    );

    it("別サイトのリンクから画面の遷移で開いたなら参加できる（メールやチャットのリンク）", async () => {
      await seedLunch();
      const token = tokenOf("navigate");

      await seedLink({ token });

      await expect(
        statusOf(`/_yoyou/join/${token}`, {
          as: ALICE,
          headers: {
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "cross-site",
          },
        })
      ).resolves.toBe(302);
      await expect(siteRoleOf(ALICE)).resolves.toBe("viewer");
    });

    it("同じ人の参加が同時に走っても（二重クリック）、どちらも対象へ送り、回数は 1 だけ使う", async () => {
      await seedLunch();
      const token = tokenOf("double");

      await seedLink({ maxUses: 5, token });

      const results = await Promise.all(
        [ALICE, ALICE].map(
          async (email) => await get(`/_yoyou/join/${token}`, { as: email })
        )
      );

      expect(results.map((res) => res.status)).toStrictEqual([302, 302]);
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 1 });
    });

    it("HEAD では書き込まない（405）", async () => {
      await seedLunch();
      const token = tokenOf("head");

      await seedLink({ token });

      await expect(
        statusOf(`/_yoyou/join/${token}`, { as: ALICE, method: "HEAD" })
      ).resolves.toBe(405);
      await expect(linkRow(token)).resolves.toStrictEqual({ useCount: 0 });
    });

    it("Access が未設定なら unavailable（503）", async () => {
      await seedLunch();
      const token = tokenOf("noaccess");

      await seedLink({ token });

      const res = await get(`/_yoyou/join/${token}`, {
        as: ALICE,
        env: { ...platform.env, ACCESS_AUD: "" },
      });

      expect(res.status).toBe(503);
      expect(res.headers.get("x-yoyou-join-error")).toBe("unavailable");
    });

    it("/_yoyou/join と余分なセグメントは 404（参加の経路ではない）", async () => {
      await seedLunch();

      await expect(statusOf("/_yoyou/join/", { as: ALICE })).resolves.toBe(404);
      await expect(
        statusOf(`/_yoyou/join/${tokenOf("x")}/extra`, { as: ALICE })
      ).resolves.toBe(404);
    });

    it("参加は D1 2 往復（リンクと招待を読む 1 回、書く 1 回）", async () => {
      await seedLunch();
      const token = tokenOf("count");

      await seedLink({ token });

      const counting = countingD1(platform.env.DB);

      await get(`/_yoyou/join/${token}`, {
        as: ALICE,
        env: { ...platform.env, DB: counting.db },
      });

      expect(counting.counts).toMatchObject({ roundTrips: 2, statements: 6 });
    });
  });
});
