import { SESSION_COOKIE } from "@yoyou/access";
import {
  TEST_AUD,
  accessClaims,
  createSigner,
  fakeJwks,
} from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./app.ts";
import { pruneSessionAuditStatement } from "./repo.ts";
import {
  MAX_ACTIVE_SESSIONS_PER_EMAIL,
  SESSION_AUDIT_RETENTION_MS,
  SESSION_RATE_LIMIT_EMAIL,
  SESSION_RATE_LIMIT_SOURCE,
} from "./session.ts";
import type { Bindings } from "./sites.ts";
import { seedToken, startTestEnv } from "./testing/env.ts";
import type { SeedToken, TestEnv } from "./testing/env.ts";

interface CallOptions {
  readonly method?: string;
  readonly token?: string;
  readonly json?: unknown;
  readonly form?: FormData;
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Partial<Bindings>;
}

interface CallResult {
  readonly status: number;
  readonly body: unknown;
}

const sequential = async <T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>
): Promise<R[]> => {
  const [head, ...tail] = items;

  if (head === undefined) {
    return [];
  }

  return [await run(head), ...(await sequential(tail, run))];
};

interface InviteBody {
  readonly email: string;
  readonly role: string;
  readonly path?: string;
}

interface AuditRow {
  readonly token_id: string | null;
  readonly actor_email: string | null;
  readonly site: string | null;
  readonly detail: string;
}

const ADMIN = "admin@example.test";
const DAY = 24 * 60 * 60 * 1000;

/** 管理用の AUD はテストの JWT の AUD。サイトのログイン用の AUD はそれと別にする（重なると 503）。 */
const SESSION_ENV = {
  ACCESS_AUD: "site-login-aud",
  ADMIN_ACCESS_AUD: TEST_AUD,
  ADMIN_EMAILS: ADMIN,
};

const Created = Schema.Struct({
  expiresAt: Schema.String,
  id: Schema.String,
  token: Schema.String,
  url: Schema.String,
});

const IdOnly = Schema.Struct({ id: Schema.String });
const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));

const LinkRows = Schema.Array(
  Schema.Struct({ id: Schema.String, status: Schema.String })
);

const Session = Schema.Struct({
  expiresAt: Schema.String,
  id: Schema.String,
  token: Schema.String,
});

const EmailRows = Schema.Array(
  Schema.Struct({ email: Schema.String, path: Schema.NullOr(Schema.String) })
);

const KindRows = Schema.Array(Schema.Struct({ kind: Schema.String }));
const ExpiresAt = Schema.Struct({ expiresAt: Schema.String });

const decodeCreated = Schema.decodeUnknownSync(Created);
const decodeIdOnly = Schema.decodeUnknownSync(IdOnly);
const decodeIdRows = Schema.decodeUnknownSync(IdRows);
const decodeLinkRows = Schema.decodeUnknownSync(LinkRows);
const decodeSession = Schema.decodeUnknownSync(Session);
const decodeEmailRows = Schema.decodeUnknownSync(EmailRows);
const decodeKindRows = Schema.decodeUnknownSync(KindRows);

const decodeCreatedAtRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ createdAt: Schema.String }))
);

const decodeExpiresAt = Schema.decodeUnknownSync(ExpiresAt);

const siteForm = (files: Readonly<Record<string, string>>): FormData => {
  const form = new FormData();

  for (const [path, content] of Object.entries(files)) {
    form.append(path, new Blob([content]));
  }

  return form;
};

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
};

const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();

const statusOfLink = (rows: CallResult, id: string) =>
  decodeLinkRows(rows.body).find((row) => row.id === id)?.status;

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const DEFAULT_FILES = { "index.html": "x" };

const ONLY_VIEWER = { role: "viewer" };

describe("共有（パス招待・招待リンク・管理セッション）", () => {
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

  const call = async (
    path: string,
    options: CallOptions = {}
  ): Promise<CallResult> => {
    const headers = new Headers(options.headers);

    if (options.token !== undefined) {
      headers.set("Authorization", `Bearer ${options.token}`);
    }

    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
    }

    let body: BodyInit | undefined = options.form;

    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
    }

    const res = await app.request(
      path,
      {
        body,
        headers,
        method: options.method ?? (options.form ? "POST" : "GET"),
      },
      { ...t.env, ...options.env }
    );

    const parsed: unknown = await res.json();

    return { body: parsed, status: res.status };
  };

  const tokenFor = async (seed?: SeedToken): Promise<string> => {
    const seeded = await seedToken(t.env, seed);

    return seeded.token;
  };

  const ownerToken = async () =>
    await tokenFor({ scopes: ["deploy", "share"] });

  const deployTo = async (
    site: string,
    token: string,
    files?: Readonly<Record<string, string>>
  ) =>
    await call(`/v1/sites/${site}/revisions`, {
      form: siteForm(files ?? DEFAULT_FILES),
      token,
    });

  /** owner トークンでサイトを 1 つ作って、そのトークンを返す。 */
  const setupSite = async (site = "lunch") => {
    const token = await ownerToken();
    await deployTo(site, token);

    return token;
  };

  const putRule = async (site: string, token: string, path: string) =>
    await call(`/v1/sites/${site}/path-rules`, {
      json: { path, visibility: "invited" },
      method: "PUT",
      token,
    });

  const deleteRule = async (site: string, token: string, path: string) =>
    await call(`/v1/sites/${site}/path-rules?path=${path}`, {
      method: "DELETE",
      token,
    });

  const invite = async (site: string, token: string, body: InviteBody) =>
    await call(`/v1/sites/${site}/invitations`, {
      json: body,
      method: "PUT",
      token,
    });

  const listInvitations = async (site: string, token: string) =>
    await call(`/v1/sites/${site}/invitations`, { token });

  const auditRows = async (action: string): Promise<readonly AuditRow[]> => {
    const rows = await t.env.DB.prepare(
      "SELECT token_id, actor_email, site, detail FROM audit_log WHERE action = ? ORDER BY id"
    )
      .bind(action)
      .all<AuditRow>();

    return rows.results;
  };

  const createLink = async (
    site: string,
    token: string,
    body: Readonly<Record<string, string | number>> = ONLY_VIEWER
  ) =>
    await call(`/v1/sites/${site}/invite-links`, {
      json: body,
      method: "POST",
      token,
    });

  const listLinks = async (site: string, token: string) =>
    await call(`/v1/sites/${site}/invite-links`, { token });

  const revokeLink = async (site: string, token: string, id: string) =>
    await call(`/v1/sites/${site}/invite-links/${id}`, {
      method: "DELETE",
      token,
    });

  const jwt = async (
    email: string,
    overrides: Parameters<typeof accessClaims>[2] = {}
  ) =>
    await signer.sign(
      accessClaims(email, Math.floor(Date.now() / 1000), overrides)
    );

  const exchange = async (
    assertion: string | null,
    env: Partial<Bindings> = SESSION_ENV
  ) =>
    await call("/v1/session", {
      env,
      headers:
        assertion === null ? {} : { "Cf-Access-Jwt-Assertion": assertion },
      method: "POST",
    });

  const sessionFor = async (email: string) => {
    const result = await exchange(await jwt(email));

    return decodeSession(result.body);
  };

  describe("パス単位の招待", () => {
    it("パス規則が無ければ 404、作ってからなら 200 で path を返す", async () => {
      const token = await setupSite();
      const body = { email: "a@example.test", path: "/docs/", role: "viewer" };

      const before = await invite("lunch", token, body);
      await putRule("lunch", token, "/docs/");
      const after = await invite("lunch", token, body);

      expect(before.status).toBe(404);
      expect(after).toStrictEqual({
        body: {
          email: "a@example.test",
          path: "/docs/",
          role: "viewer",
          site: "lunch",
        },
        status: 200,
      });
    });

    it("サイト単位の招待の応答は path が null", async () => {
      const token = await setupSite();

      await expect(
        invite("lunch", token, { email: "a@example.test", role: "viewer" })
      ).resolves.toMatchObject({ body: { path: null }, status: 200 });
    });

    it("一覧はサイト単位（path が null）が先で、次にパス単位", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      await invite("lunch", token, {
        email: "z@example.test",
        path: "/docs/",
        role: "viewer",
      });
      await invite("lunch", token, {
        email: "b@example.test",
        path: "/docs/",
        role: "editor",
      });
      await invite("lunch", token, { email: "y@example.test", role: "viewer" });
      await invite("lunch", token, { email: "c@example.test", role: "editor" });

      const { body, status } = await listInvitations("lunch", token);

      expect(status).toBe(200);
      expect(body).toMatchObject([
        { email: "c@example.test", path: null, role: "editor" },
        { email: "y@example.test", path: null, role: "viewer" },
        { email: "b@example.test", path: "/docs/", role: "editor" },
        { email: "z@example.test", path: "/docs/", role: "viewer" },
      ]);
    });

    it("一覧の各行は createdAt を持つ", async () => {
      const token = await setupSite();
      await invite("lunch", token, { email: "a@example.test", role: "viewer" });

      const { body } = await listInvitations("lunch", token);

      expect(body).toMatchObject([
        { email: "a@example.test", path: null, role: "viewer" },
      ]);
      expect(decodeCreatedAtRows(body)).toHaveLength(1);
    });

    it("サイト詳細の invitations にもパス招待が path 付きで入る", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      await invite("lunch", token, {
        email: "a@example.test",
        path: "/docs/",
        role: "viewer",
      });

      const { body } = await call("/v1/sites/lunch", { token });

      expect(body).toMatchObject({
        invitations: [
          { email: "a@example.test", path: "/docs/", role: "viewer" },
        ],
      });
    });

    it("?path= 付きの削除はパス招待だけ、無しはサイト招待だけを外す", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      const email = "a@example.test";
      await invite("lunch", token, { email, role: "viewer" });
      await invite("lunch", token, { email, path: "/docs/", role: "viewer" });

      const removed = await call(
        `/v1/sites/lunch/invitations/${email}?path=/docs/`,
        { method: "DELETE", token }
      );

      const afterPath = await listInvitations("lunch", token);

      await invite("lunch", token, { email, path: "/docs/", role: "viewer" });
      await call(`/v1/sites/lunch/invitations/${email}`, {
        method: "DELETE",
        token,
      });
      const afterSite = await listInvitations("lunch", token);

      expect(removed).toStrictEqual({ body: { ok: true }, status: 200 });
      expect(decodeEmailRows(afterPath.body)).toStrictEqual([
        { email, path: null },
      ]);
      expect(decodeEmailRows(afterSite.body)).toStrictEqual([
        { email, path: "/docs/" },
      ]);
    });

    it("パス規則を外すと、そのパスの招待も消える", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      await invite("lunch", token, {
        email: "a@example.test",
        path: "/docs/",
        role: "viewer",
      });
      await invite("lunch", token, { email: "b@example.test", role: "viewer" });

      await deleteRule("lunch", token, "/docs/");

      const { body } = await listInvitations("lunch", token);

      expect(decodeEmailRows(body)).toStrictEqual([
        { email: "b@example.test", path: null },
      ]);
    });

    it("同じ相手へ再度 PUT するとロールが変わる", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      const target = { email: "a@example.test", path: "/docs/" };
      await invite("lunch", token, { ...target, role: "viewer" });
      await invite("lunch", token, { ...target, role: "editor" });

      const { body } = await listInvitations("lunch", token);

      expect(body).toMatchObject([{ ...target, role: "editor" }]);
      expect(decodeEmailRows(body)).toHaveLength(1);
    });

    it("監査ログ site.invitation.put の detail に path が入る", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");
      await invite("lunch", token, {
        email: "a@example.test",
        path: "/docs/",
        role: "viewer",
      });

      const rows = await auditRows("site.invitation.put");
      const details = rows.map((row) => decodeJson(row.detail));

      expect(details).toStrictEqual([
        { email: "a@example.test", path: "/docs/", role: "viewer" },
      ]);
    });

    it("サイトの editor 招待は @invited トークンでデプロイできるが、パスの editor 招待はできない（403）", async () => {
      const owner = await setupSite();
      await deployTo("tea", owner);
      await putRule("tea", owner, "/docs/");
      await invite("lunch", owner, {
        email: "editor@example.test",
        role: "editor",
      });
      await invite("tea", owner, {
        email: "editor@example.test",
        path: "/docs/",
        role: "editor",
      });

      const invited = await tokenFor({
        namespaces: ["@invited"],
        ownerEmail: "editor@example.test",
      });

      const lunch = await deployTo("lunch", invited);
      const tea = await deployTo("tea", invited);

      expect([lunch.status, tea.status]).toStrictEqual([201, 403]);
    });

    it.each(["docs/", "/a/../b/", "/a//b/"])(
      "不正なパス %s の招待は 400",
      async (path) => {
        const token = await setupSite();

        await expect(
          invite("lunch", token, {
            email: "a@example.test",
            path,
            role: "viewer",
          })
        ).resolves.toMatchObject({ status: 400 });
      }
    );

    it("不正なパスでの招待の削除は 400", async () => {
      const token = await setupSite();

      await expect(
        call("/v1/sites/lunch/invitations/a@example.test?path=nope", {
          method: "DELETE",
          token,
        })
      ).resolves.toMatchObject({ status: 400 });
    });

    it("share スコープが無いトークンは招待の一覧を読めない（403）", async () => {
      await setupSite();
      const deployOnly = await tokenFor({ scopes: ["deploy"] });

      await expect(listInvitations("lunch", deployOnly)).resolves.toMatchObject(
        { status: 403 }
      );
    });
  });

  describe("招待リンク", () => {
    it("201 で id・平文トークン・参加 URL を返す", async () => {
      const token = await setupSite();

      const { body, status } = await createLink("lunch", token);
      const created = decodeCreated(body);

      expect(status).toBe(201);
      expect(created.id).toMatch(/^lnk_[0-9a-f]{16}$/u);
      expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(created.url).toBe(
        `https://lunch.example.test/_yoyou/join/${created.token}`
      );
    });

    it("既定は 1 回・サイト単位・約 7 日", async () => {
      const token = await setupSite();
      const before = Date.now();

      const { body } = await createLink("lunch", token);
      const created = decodeCreated(body);

      const drift = Math.abs(
        Date.parse(created.expiresAt) - (before + 7 * DAY)
      );

      expect(body).toMatchObject({
        maxUses: 1,
        path: null,
        role: "viewer",
        site: "lunch",
        useCount: 0,
      });
      expect(drift).toBeLessThan(60_000);
    });

    it("D1 にはトークンの SHA-256 だけが入り、平文は入らない", async () => {
      const token = await setupSite();
      const { body } = await createLink("lunch", token);
      const created = decodeCreated(body);

      const rows = await t.env.DB.prepare(
        "SELECT token_hash FROM site_invite_links WHERE id = ?"
      )
        .bind(created.id)
        .all<{ token_hash: string }>();

      expect(rows.results).toStrictEqual([
        { token_hash: await sha256Hex(created.token) },
      ]);
    });

    it("パスのリンクはパス規則が無ければ 404", async () => {
      const token = await setupSite();

      await expect(
        createLink("lunch", token, { path: "/docs/", role: "viewer" })
      ).resolves.toMatchObject({ status: 404 });
    });

    it("パスのリンクはパス規則があれば 201 で path を持つ", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");

      await expect(
        createLink("lunch", token, { path: "/docs/", role: "editor" })
      ).resolves.toMatchObject({
        body: { path: "/docs/", role: "editor" },
        status: 201,
      });
    });

    it.each([
      ["過去の期限", { expiresAt: new Date(Date.now() - 1000).toISOString() }],
      [
        "90 日より先の期限",
        { expiresAt: new Date(Date.now() + 91 * DAY).toISOString() },
      ],
      ["不正な期限の文字列", { expiresAt: "garbage" }],
      ["回数 0", { maxUses: 0 }],
      ["回数 1001", { maxUses: 1001 }],
      ["回数 1.5", { maxUses: 1.5 }],
    ])("%s は 400", async (_label, extra) => {
      const token = await setupSite();

      await expect(
        createLink("lunch", token, { role: "viewer", ...extra })
      ).resolves.toMatchObject({ status: 400 });
    });

    it("上限ぎりぎり（30 日・1000 回）は 201", async () => {
      const token = await setupSite();

      await expect(
        createLink("lunch", token, {
          expiresAt: inFuture(30 * DAY),
          maxUses: 1000,
          role: "viewer",
        })
      ).resolves.toMatchObject({ status: 201 });
    });

    it("一覧にトークンと URL は無く、状態は active から始まる", async () => {
      const token = await setupSite();

      const created = await createLink("lunch", token, {
        maxUses: 3,
        role: "viewer",
      });

      const { id } = decodeIdOnly(created.body);

      const { body, status } = await listLinks("lunch", token);

      expect(status).toBe(200);
      expect(body).toMatchObject([
        {
          createdBy: "owner@example.test",
          id,
          maxUses: 3,
          path: null,
          revokedAt: null,
          role: "viewer",
          site: "lunch",
          status: "active",
          useCount: 0,
        },
      ]);
      expect(JSON.stringify(body)).not.toMatch(/"(?:token|url)"/u);
      expect(JSON.stringify(body)).toMatch(
        /"createdByToken":"tok_[0-9a-f]{16}"/u
      );
    });

    it("失効すると revoked になる", async () => {
      const token = await setupSite();
      const created = await createLink("lunch", token);
      const { id } = decodeIdOnly(created.body);

      const revoked = await revokeLink("lunch", token, id);
      const listed = await listLinks("lunch", token);

      expect(revoked).toStrictEqual({ body: { ok: true }, status: 200 });
      expect(statusOfLink(listed, id)).toBe("revoked");
    });

    it("何度失効しても 200 で、監査ログは 1 行", async () => {
      const token = await setupSite();
      const created = await createLink("lunch", token);
      const { id } = decodeIdOnly(created.body);

      const first = await revokeLink("lunch", token, id);
      const second = await revokeLink("lunch", token, id);
      const rows = await auditRows("site.inviteLink.revoke");

      expect([first.status, second.status]).toStrictEqual([200, 200]);
      expect(rows).toHaveLength(1);
    });

    it("存在しない ID は 404", async () => {
      const token = await setupSite();

      await expect(
        revokeLink("lunch", token, `lnk_${"0".repeat(16)}`)
      ).resolves.toMatchObject({ status: 404 });
    });

    it("形式不正の ID は 400", async () => {
      const token = await setupSite();

      await expect(revokeLink("lunch", token, "bogus")).resolves.toMatchObject({
        status: 400,
      });
    });

    it("パス規則を外すとリンクは target-gone になる", async () => {
      const token = await setupSite();
      await putRule("lunch", token, "/docs/");

      const created = await createLink("lunch", token, {
        path: "/docs/",
        role: "viewer",
      });

      const { id } = decodeIdOnly(created.body);

      await deleteRule("lunch", token, "/docs/");

      const listed = await listLinks("lunch", token);

      expect(statusOfLink(listed, id)).toBe("target-gone");
    });

    it("サイトを消して作り直すと、前のリンクは一覧に出ない", async () => {
      const token = await setupSite();
      const admin = await tokenFor({ scopes: ["admin"] });
      await createLink("lunch", token);

      const deleted = await call("/v1/sites/lunch", {
        method: "DELETE",
        token: admin,
      });

      await deployTo("lunch", token);
      const listed = await listLinks("lunch", token);

      expect(deleted.status).toBe(200);
      expect(listed).toStrictEqual({ body: [], status: 200 });
    });

    it("期限切れは expired、回数を使い切ると exhausted", async () => {
      const token = await setupSite();
      const expiredResult = await createLink("lunch", token);

      const usedResult = await createLink("lunch", token, {
        maxUses: 2,
        role: "viewer",
      });

      const expired = decodeIdOnly(expiredResult.body);
      const used = decodeIdOnly(usedResult.body);

      await t.env.DB.batch([
        t.env.DB.prepare(
          "UPDATE site_invite_links SET expires_at = ? WHERE id = ?"
        ).bind(new Date(Date.now() - 1000).toISOString(), expired.id),
        t.env.DB.prepare(
          "UPDATE site_invite_links SET use_count = max_uses WHERE id = ?"
        ).bind(used.id),
      ]);

      const listed = await listLinks("lunch", token);

      expect([
        statusOfLink(listed, expired.id),
        statusOfLink(listed, used.id),
      ]).toStrictEqual(["expired", "exhausted"]);
    });

    it("deploy だけのトークンは作成・一覧・失効がすべて 403", async () => {
      const owner = await setupSite();
      const created = await createLink("lunch", owner);
      const { id } = decodeIdOnly(created.body);
      const deployOnly = await tokenFor({ scopes: ["deploy"] });

      const results = await Promise.all([
        createLink("lunch", deployOnly),
        listLinks("lunch", deployOnly),
        revokeLink("lunch", deployOnly, id),
      ]);

      expect(results.map((result) => result.status)).toStrictEqual([
        403, 403, 403,
      ]);
    });

    it("監査ログ site.inviteLink.create に id・role・path・maxUses・expiresAt が残り、トークンは残らない", async () => {
      const token = await setupSite();

      const { body } = await createLink("lunch", token, {
        maxUses: 5,
        role: "editor",
      });

      const created = decodeCreated(body);

      const rows = await auditRows("site.inviteLink.create");
      const details = rows.map((row) => decodeJson(row.detail));
      const raw = rows.map((row) => row.detail).join("");

      expect(details).toStrictEqual([
        {
          expiresAt: created.expiresAt,
          id: created.id,
          maxUses: 5,
          path: null,
          role: "editor",
        },
      ]);
      expect(raw).not.toContain(created.token);
    });
  });

  describe("管理セッション", () => {
    it("ADMIN_ACCESS_AUD が未設定なら 503", async () => {
      await expect(exchange(await jwt(ADMIN), {})).resolves.toMatchObject({
        status: 503,
      });
    });

    it("ADMIN_ACCESS_AUD が空文字でも 503", async () => {
      await expect(
        exchange(await jwt(ADMIN), { ADMIN_ACCESS_AUD: "" })
      ).resolves.toMatchObject({ status: 503 });
    });

    it("ADMIN_ACCESS_AUD がサイトのログイン用の ACCESS_AUD と重なっていたら 503", async () => {
      await expect(
        exchange(await jwt(ADMIN), {
          ...SESSION_ENV,
          ACCESS_AUD: `other,${TEST_AUD}`,
        })
      ).resolves.toMatchObject({
        body: { error: "NotConfigured" },
        status: 503,
      });
    });

    it("Cf-Access-Jwt-Assertion ヘッダが無ければ 401", async () => {
      await expect(exchange(null)).resolves.toMatchObject({ status: 401 });
    });

    it("別の aud の JWT は 401", async () => {
      await expect(
        exchange(await jwt(ADMIN, { aud: ["other-aud"] }))
      ).resolves.toMatchObject({ status: 401 });
    });

    it("期限切れの JWT は 401", async () => {
      const now = Math.floor(Date.now() / 1000);

      await expect(
        exchange(await jwt(ADMIN, { exp: now - 600, iat: now - 4000 }))
      ).resolves.toMatchObject({ status: 401 });
    });

    it("__Host- の Cookie だけでは交換できない（401）", async () => {
      await expect(
        call("/v1/session", {
          env: SESSION_ENV,
          headers: { Cookie: `${SESSION_COOKIE}=${await jwt(ADMIN)}` },
          method: "POST",
        })
      ).resolves.toMatchObject({ status: 401 });
    });

    it("管理者のメール（大文字小文字を問わない）は admin のセッションを得る", async () => {
      const { body, status } = await exchange(await jwt("Admin@Example.TEST"));
      const session = decodeSession(body);

      expect(status).toBe(201);
      expect(session.id).toMatch(/^ses_[0-9a-f]{16}$/u);
      expect(body).toMatchObject({
        admin: true,
        namespaces: ["*"],
        scopes: ["admin"],
      });
    });

    it("セッションの期限は 15 分以内", async () => {
      const before = Date.now();

      const { body } = await exchange(await jwt(ADMIN));
      const { expiresAt } = decodeExpiresAt(body);

      expect(Date.parse(expiresAt)).toBeGreaterThan(before);
      expect(Date.parse(expiresAt)).toBeLessThanOrEqual(
        before + 15 * 60 * 1000 + 5000
      );
    });

    it("セッションのトークンは /v1/me で kind が session", async () => {
      const session = await sessionFor(ADMIN);

      await expect(
        call("/v1/me", { token: session.token })
      ).resolves.toMatchObject({
        body: { id: session.id, kind: "session" },
        status: 200,
      });
    });

    it("管理者のセッションは GET /v1/tokens が使える", async () => {
      const session = await sessionFor(ADMIN);

      await expect(
        call("/v1/tokens", { token: session.token })
      ).resolves.toMatchObject({ status: 200 });
    });

    it("管理者でないメールは deploy と @invited になる", async () => {
      const { body } = await exchange(await jwt("friend@example.test"));

      expect(body).toMatchObject({
        admin: false,
        namespaces: ["@invited"],
        scopes: ["deploy"],
      });
    });

    it("管理者でないメールのセッションでトークン一覧は 403", async () => {
      const session = await sessionFor("friend@example.test");

      await expect(
        call("/v1/tokens", { token: session.token })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("JWT の期限が 5 分後ならセッションの期限もそこで切れる", async () => {
      const now = Math.floor(Date.now() / 1000);

      const { body } = await exchange(await jwt(ADMIN, { exp: now + 300 }));
      const { expiresAt } = decodeExpiresAt(body);

      expect(Date.parse(expiresAt) / 1000).toBe(now + 300);
    });

    it("トークン一覧は既定でセッションを含まない", async () => {
      const session = await sessionFor(ADMIN);
      const api = await seedToken(t.env, { scopes: ["admin"] });

      const { body } = await call("/v1/tokens", { token: api.token });

      expect(decodeIdRows(body).map((row) => row.id)).not.toContain(session.id);
      expect(decodeKindRows(body).map((row) => row.kind)).toContain("api");
    });

    it("?kind=session でセッションを一覧でき、各要素に kind が付く", async () => {
      const session = await sessionFor(ADMIN);
      const api = await seedToken(t.env, { scopes: ["admin"] });

      const { body } = await call("/v1/tokens?kind=session", {
        token: api.token,
      });

      expect(body).toMatchObject([{ id: session.id, kind: "session" }]);
    });

    it("DELETE /v1/session でセッションを失効でき、以後は 401", async () => {
      const session = await sessionFor(ADMIN);

      const revoked = await call("/v1/session", {
        method: "DELETE",
        token: session.token,
      });

      const after = await call("/v1/me", { token: session.token });

      expect([revoked.status, after.status]).toStrictEqual([200, 401]);
    });

    it("失効の監査ログ session.revoke が残る", async () => {
      const session = await sessionFor(ADMIN);

      await call("/v1/session", { method: "DELETE", token: session.token });

      const rows = await auditRows("session.revoke");

      expect(rows).toMatchObject([
        { actor_email: ADMIN, token_id: session.id },
      ]);
    });

    it("API トークンでの DELETE /v1/session は 400", async () => {
      const api = await tokenFor({ scopes: ["admin"] });

      await expect(
        call("/v1/session", { method: "DELETE", token: api })
      ).resolves.toMatchObject({ status: 400 });
    });

    it("session.issue の監査ログは token_id がセッション ID で actor_email が付く", async () => {
      const session = await sessionFor(ADMIN);

      const rows = await auditRows("session.issue");

      expect(rows).toMatchObject([
        { actor_email: ADMIN, token_id: session.id },
      ]);
    });

    it("セッションでの変更は監査ログの token_id がセッション ID になる", async () => {
      const session = await sessionFor(ADMIN);

      const created = await call("/v1/sites", {
        json: { name: "lunch" },
        method: "POST",
        token: session.token,
      });

      const rows = await auditRows("site.create");

      expect(created.status).toBe(201);
      expect(rows).toMatchObject([
        { actor_email: ADMIN, token_id: session.id },
      ]);
    });

    it("API トークンの Bearer 認証はセッションと並行して従来どおり使える", async () => {
      const api = await seedToken(t.env, { scopes: ["admin"] });
      await sessionFor(ADMIN);

      const withToken = await call("/v1/me", { token: api.token });
      const anonymous = await call("/v1/me");

      expect(withToken).toMatchObject({
        body: { id: api.id, kind: "api" },
        status: 200,
      });
      expect(anonymous.status).toBe(401);
    });

    it("兄弟サイトや別オリジンのブラウザからの POST /v1/session は 403 で D1 に何も書かない", async () => {
      const token = await jwt(ADMIN);

      const results = await Promise.all([
        call("/v1/session", {
          env: SESSION_ENV,
          headers: {
            "Cf-Access-Jwt-Assertion": token,
            Origin: "https://lunch.example.test",
            "Sec-Fetch-Site": "same-site",
          },
          method: "POST",
        }),
        call("/v1/session", {
          env: SESSION_ENV,
          headers: {
            "Cf-Access-Jwt-Assertion": token,
            "Sec-Fetch-Site": "cross-site",
          },
          method: "POST",
        }),
      ]);

      const tokenCount = await t.env.DB.prepare(
        "SELECT COUNT(*) AS count FROM tokens WHERE kind = 'session'"
      ).first<{ count: number }>();

      const auditCount = await auditRows("session.issue");

      expect({
        auditCount: auditCount.length,
        statuses: results.map((result) => result.status),
        tokenCount: tokenCount?.count,
      }).toStrictEqual({
        auditCount: 0,
        statuses: [403, 403],
        tokenCount: 0,
      });
    });

    it("同一メールからの連続交換は上限で 429 になり、D1 の tokens と audit_log を増やさない", async () => {
      const assertion = await jwt("spammer@example.test");

      const statuses = await sequential(
        Array.from(
          { length: SESSION_RATE_LIMIT_EMAIL + 2 },
          (_, index) => index
        ),
        async () => {
          const res = await exchange(assertion);

          return res.status;
        }
      );

      const tokenCount = await t.env.DB.prepare(
        "SELECT COUNT(*) AS count FROM tokens WHERE kind = 'session'"
      ).first<{ count: number }>();

      const issues = await auditRows("session.issue");

      expect({
        issues: issues.length,
        statuses,
        tokenCount: tokenCount?.count,
      }).toStrictEqual({
        issues: SESSION_RATE_LIMIT_EMAIL,
        statuses: [
          ...Array.from({ length: SESSION_RATE_LIMIT_EMAIL }, () => 201),
          429,
          429,
        ],
        tokenCount: SESSION_RATE_LIMIT_EMAIL,
      });
    });

    it("同一接続元 IP からの大量交換も複数メールをまたいで 429 で抑止する", async () => {
      const ip = "203.0.113.77";

      const assertions = await Promise.all(
        Array.from(
          { length: SESSION_RATE_LIMIT_SOURCE + 1 },
          async (_, index) =>
            await jwt(
              `user${Math.floor(index / SESSION_RATE_LIMIT_EMAIL)}@example.test`
            )
        )
      );

      const statuses = await sequential(assertions, async (assertion) => {
        const res = await call("/v1/session", {
          env: SESSION_ENV,
          headers: {
            "CF-Connecting-IP": ip,
            "Cf-Access-Jwt-Assertion": assertion,
          },
          method: "POST",
        });

        return res.status;
      });

      const fromOtherIp = await call("/v1/session", {
        env: SESSION_ENV,
        headers: {
          "CF-Connecting-IP": "203.0.113.78",
          "Cf-Access-Jwt-Assertion": await jwt("fresh@example.test"),
        },
        method: "POST",
      });

      expect({
        lastFromSameIp: statuses.at(-1),
        okCount: statuses.filter((status) => status === 201).length,
        otherIpStatus: fromOtherIp.status,
      }).toStrictEqual({
        lastFromSameIp: 429,
        okCount: SESSION_RATE_LIMIT_SOURCE,
        otherIpStatus: 201,
      });
    });

    it("同一メールの同時有効セッションは上限を超えると古い方から失効する", async () => {
      const oldestCreatedAt = new Date(
        Date.now() - 5 * 60 * 1000
      ).toISOString();

      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      await t.env.DB.batch(
        Array.from({ length: MAX_ACTIVE_SESSIONS_PER_EMAIL }, (_, index) =>
          t.env.DB.prepare(
            `INSERT INTO tokens
               (id, name, token_hash, owner_email, namespaces, scopes, created_at, expires_at, kind)
             VALUES (?, ?, ?, ?, '["*"]', '["admin"]', ?, ?, 'session')`
          ).bind(
            `ses_old_${String(index).padStart(2, "0")}`,
            `session:${ADMIN}`,
            `hash_old_${index}`,
            ADMIN,
            new Date(Date.parse(oldestCreatedAt) + index * 1000).toISOString(),
            expiresAt
          )
        )
      );

      const issued = await sessionFor(ADMIN);

      const active = await t.env.DB.prepare(
        `SELECT id FROM tokens
          WHERE kind = 'session' AND owner_email = ? AND revoked_at IS NULL AND expires_at > ?
          ORDER BY created_at`
      )
        .bind(ADMIN, new Date().toISOString())
        .all<{ id: string }>();

      const activeIds = active.results.map((row) => row.id);

      expect({
        activeCount: activeIds.length,
        containsNew: activeIds.includes(issued.id),
        containsOldest: activeIds.includes("ses_old_00"),
      }).toStrictEqual({
        activeCount: MAX_ACTIVE_SESSIONS_PER_EMAIL,
        containsNew: true,
        containsOldest: false,
      });
    });

    it("保持期間・上限件数を超えた管理セッション監査ログだけを掃除し、他操作の監査ログは残す", async () => {
      const oldAt = new Date(
        Date.now() - SESSION_AUDIT_RETENTION_MS - 60_000
      ).toISOString();

      await t.env.DB.batch([
        t.env.DB.prepare(
          `INSERT INTO audit_log (at, token_id, actor_email, action, site, detail)
           VALUES
             (?1, 'ses_ancient_1', ?2, 'session.issue', NULL, '{}'),
             (?1, 'ses_ancient_2', ?2, 'session.revoke', NULL, '{}'),
             (?1, 'tok_keep', ?2, 'site.create', 'lunch', '{}')`
        ).bind(oldAt, ADMIN),
      ]);

      await sessionFor(ADMIN);

      const afterAgePrune = await t.env.DB.prepare(
        "SELECT action, token_id AS tokenId FROM audit_log ORDER BY id"
      ).all<{ action: string; tokenId: string }>();

      // 件数上限（cap = 1）も session.issue / session.revoke にだけ効く。
      await sessionFor(ADMIN);
      await pruneSessionAuditStatement(t.env.DB, oldAt, 1).run();

      const afterCapPrune = await t.env.DB.prepare(
        "SELECT action FROM audit_log ORDER BY id"
      ).all<{ action: string }>();

      expect({
        afterAgeActions: afterAgePrune.results.map((row) => row.action),
        afterCapActions: afterCapPrune.results.map((row) => row.action),
      }).toStrictEqual({
        afterAgeActions: ["site.create", "session.issue"],
        afterCapActions: ["site.create", "session.issue"],
      });
    });
  });
});
