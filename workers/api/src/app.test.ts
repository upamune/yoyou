import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./app";
import type { Bindings } from "./sites";
import { seedToken, startTestEnv } from "./testing/env";
import type { SeedToken, TestEnv } from "./testing/env";

const app = createApp();

interface CallOptions {
  readonly method?: string;
  readonly token?: string;
  readonly json?: unknown;
  readonly form?: FormData;
  /** t.env に上書きするバインディング（失敗を注入するときなど）。 */
  readonly env?: Partial<Bindings>;
}

interface CallResult {
  readonly status: number;
  readonly body: unknown;
}

const IssuedToken = Schema.Struct({ id: Schema.String, token: Schema.String });
const SiteList = Schema.Array(Schema.Struct({ name: Schema.String }));

const siteForm = (files: Readonly<Record<string, string>>): FormData => {
  const form = new FormData();

  for (const [path, content] of Object.entries(files)) {
    form.append(path, new Blob([content]));
  }

  return form;
};

const requestBody = (options: CallOptions) => {
  if (options.form !== undefined) {
    return options.form;
  }

  return options.json === undefined ? undefined : JSON.stringify(options.json);
};

describe("yoyou-api", () => {
  let t: TestEnv;

  beforeAll(async () => {
    t = await startTestEnv();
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
    const headers = new Headers();

    if (options.token !== undefined) {
      headers.set("Authorization", `Bearer ${options.token}`);
    }

    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
    }

    const res = await app.request(
      path,
      {
        body: requestBody(options),
        headers,
        method: options.method ?? (options.form ? "POST" : "GET"),
      },
      { ...t.env, ...options.env }
    );

    const body: unknown = await res.json();

    return { body, status: res.status };
  };

  const tokenFor = async (seed?: SeedToken): Promise<string> => {
    const seeded = await seedToken(t.env, seed);

    return seeded.token;
  };

  const deployTo = async (
    site: string,
    token: string,
    files: Readonly<Record<string, string>>,
    query = ""
  ): Promise<CallResult> =>
    await call(`/v1/sites/${site}/revisions${query}`, {
      form: siteForm(files),
      token,
    });

  const readObject = async (key: string) => {
    const object = await t.env.SITES.get(key);

    if (object === null) {
      return null;
    }

    return {
      contentType: object.httpMetadata?.contentType,
      text: await object.text(),
    };
  };

  const pointerOf = async (site: string) => {
    const pointer = await readObject(`sites/${site}/current.json`);

    return pointer?.text ?? null;
  };

  const auditActions = async () => {
    const rows = await t.env.DB.prepare(
      "SELECT action FROM audit_log ORDER BY id"
    ).all<{ action: string }>();

    return rows.results.map((row) => row.action);
  };

  describe("health", () => {
    it("ok を返す", async () => {
      const res = await app.request("/health");

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toStrictEqual({
        ok: true,
        service: "yoyou-api",
      });
    });
  });

  describe("トークン検証", () => {
    it("トークンなし・未登録・期限切れは 401", async () => {
      const expired = await tokenFor({ expiresAt: "2000-01-01T00:00:00.000Z" });

      await expect(call("/v1/me")).resolves.toMatchObject({ status: 401 });
      await expect(
        call("/v1/me", { token: "yoyou_unknown" })
      ).resolves.toMatchObject({ status: 401 });
      await expect(call("/v1/me", { token: expired })).resolves.toMatchObject({
        status: 401,
      });
    });

    it("失効したトークンは 401", async () => {
      const { id, token } = await seedToken(t.env);
      await t.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), id)
        .run();

      await expect(call("/v1/me", { token })).resolves.toMatchObject({
        status: 401,
      });
    });

    it("有効なトークンなら主体を返し、最終利用時刻を記録する", async () => {
      const { id, token } = await seedToken(t.env, { namespaces: ["team-*"] });

      await expect(call("/v1/me", { token })).resolves.toMatchObject({
        body: { id, namespaces: ["team-*"], scopes: ["deploy"] },
        status: 200,
      });

      const row = await t.env.DB.prepare(
        "SELECT last_used_at FROM tokens WHERE id = ?"
      )
        .bind(id)
        .first<{ last_used_at: string | null }>();

      expect(row?.last_used_at).not.toBeNull();
    });
  });

  describe("デプロイ", () => {
    it("フォルダを投げるとサイトが自動作成され、URL が返る", async () => {
      const token = await tokenFor();

      const res = await deployTo("lunch", token, {
        "assets/app.js": "console.log(1)",
        "index.html": "<h1>v1</h1>",
      });

      expect(res).toMatchObject({
        body: {
          active: true,
          fileCount: 2,
          previewUrl: "https://lunch.example.test/rev/1/",
          revision: 1,
          url: "https://lunch.example.test/",
        },
        status: 201,
      });
      await expect(call("/v1/sites/lunch", { token })).resolves.toMatchObject({
        body: {
          currentRevision: 1,
          ownerEmail: "owner@example.test",
          visibility: "private",
        },
      });
      await expect(auditActions()).resolves.toStrictEqual([
        "site.create",
        "revision.deploy",
      ]);
    });

    it("ファイルは Content-Type 付きでリビジョン配下に置かれ、ポインタが立つ", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, {
        "assets/app.js": "console.log(1)",
        "index.html": "<h1>v1</h1>",
      });

      await expect(
        readObject("sites/lunch/revisions/1/index.html")
      ).resolves.toStrictEqual({
        contentType: "text/html; charset=utf-8",
        text: "<h1>v1</h1>",
      });
      await expect(
        readObject("sites/lunch/revisions/1/assets/app.js")
      ).resolves.toMatchObject({
        contentType: "text/javascript; charset=utf-8",
      });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":1}');
    });

    it("再デプロイは新しいリビジョンを作り、旧リビジョンは不変のまま残る", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });
      const second = await deployTo("lunch", token, { "index.html": "v2" });

      expect(second.body).toMatchObject({ revision: 2 });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":2}');
      await expect(
        readObject("sites/lunch/revisions/1/index.html")
      ).resolves.toMatchObject({ text: "v1" });
      await expect(
        readObject("sites/lunch/revisions/2/index.html")
      ).resolves.toMatchObject({ text: "v2" });
    });

    it("activate=false ならポインタを切り替えない", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });

      const preview = await deployTo(
        "lunch",
        token,
        { "index.html": "v2" },
        "?activate=false"
      );

      expect(preview.body).toMatchObject({ active: false, revision: 2 });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":1}');
    });

    it("不正なパスは 400 で、何も書かない", async () => {
      const token = await tokenFor();
      const res = await deployTo("lunch", token, { "../escape.html": "x" });
      const listed = await t.env.SITES.list();

      expect(res.status).toBe(400);
      expect(listed.objects).toHaveLength(0);
    });

    it("予約名・不正なサイト名は 400", async () => {
      const token = await tokenFor();

      await expect(
        deployTo("api", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 400 });
      await expect(
        deployTo("Bad_Name", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 400 });
    });
  });

  describe("ロールバック", () => {
    it("省略時は 1 つ前、指定時はそのリビジョンへポインタを戻す", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });
      await deployTo("lunch", token, { "index.html": "v2" });
      await deployTo("lunch", token, { "index.html": "v3" });

      await expect(
        call("/v1/sites/lunch/rollback", { method: "POST", token })
      ).resolves.toMatchObject({
        body: { previous: 3, revision: 2, site: "lunch" },
      });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":2}');

      await call("/v1/sites/lunch/rollback", {
        json: { revision: 3 },
        method: "POST",
        token,
      });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":3}');
      await expect(auditActions()).resolves.toContain("revision.rollback");
    });

    it("壊れた JSON の本文は 400 で、ポインタは動かさない", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });
      await deployTo("lunch", token, { "index.html": "v2" });

      const res = await app.request(
        "/v1/sites/lunch/rollback",
        {
          body: '{"revision": 1,}',
          headers: { Authorization: `Bearer ${token}` },
          method: "POST",
        },
        t.env
      );

      expect(res.status).toBe(400);
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":2}');
    });

    it("同じリビジョンへのロールバックでポインタを揃え直せる", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });
      await t.env.SITES.delete("sites/lunch/current.json");

      await expect(
        call("/v1/sites/lunch/rollback", {
          json: { revision: 1 },
          method: "POST",
          token,
        })
      ).resolves.toMatchObject({ status: 200 });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":1}');
    });

    it("戻し先が無い・存在しないリビジョンは 404", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });

      await expect(
        call("/v1/sites/lunch/rollback", { method: "POST", token })
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        call("/v1/sites/lunch/rollback", {
          json: { revision: 9 },
          method: "POST",
          token,
        })
      ).resolves.toMatchObject({ status: 404 });
    });
  });

  describe("名前空間とスコープ", () => {
    it("名前空間の外には作成もデプロイもできない", async () => {
      const token = await tokenFor({ namespaces: ["agent-*"] });

      await expect(
        deployTo("agent-lunch", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 201 });
      await expect(
        deployTo("lunch", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        call("/v1/sites", { json: { name: "lunch" }, method: "POST", token })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("既存サイトでも名前空間の外なら書けない", async () => {
      const owner = await tokenFor();
      await deployTo("lunch", owner, { "index.html": "v1" });

      const agent = await tokenFor({
        namespaces: ["agent-*"],
        ownerEmail: null,
      });

      await expect(
        deployTo("lunch", agent, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        call("/v1/sites/lunch/rollback", { method: "POST", token: agent })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("deploy スコープが無ければ書けない", async () => {
      const token = await tokenFor({ scopes: ["share"] });

      await expect(
        deployTo("lunch", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("一覧は名前空間内と editor 招待のサイトだけ", async () => {
      const owner = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("agent-a", owner, { "index.html": "x" });
      await deployTo("shared", owner, { "index.html": "x" });
      await deployTo("hidden", owner, { "index.html": "x" });
      await call("/v1/sites/shared/invitations", {
        json: { email: "Friend@Example.test", role: "editor" },
        method: "PUT",
        token: owner,
      });

      const friend = await tokenFor({
        namespaces: ["agent-*", "@invited"],
        ownerEmail: "friend@example.test",
      });

      const res = await call("/v1/sites", { token: friend });

      const names = Schema.decodeUnknownSync(SiteList)(res.body).map(
        (site) => site.name
      );

      expect(names).toStrictEqual(["agent-a", "shared"]);
    });
  });

  describe("サイト作成", () => {
    it("明示作成と重複は 409", async () => {
      const token = await tokenFor();

      await expect(
        call("/v1/sites", {
          json: { name: "blog", visibility: "public" },
          method: "POST",
          token,
        })
      ).resolves.toMatchObject({
        body: { currentRevision: null, name: "blog", visibility: "public" },
        status: 201,
      });
      await expect(
        call("/v1/sites", { json: { name: "blog" }, method: "POST", token })
      ).resolves.toMatchObject({ status: 409 });
      await expect(auditActions()).resolves.toStrictEqual(["site.create"]);
    });
  });

  describe("公開範囲と招待", () => {
    it("share スコープで公開範囲・パス規則・招待を設定できる", async () => {
      const token = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", token, { "index.html": "x" });

      await expect(
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "invited" },
          method: "PUT",
          token,
        })
      ).resolves.toMatchObject({
        body: { site: "lunch", visibility: "invited" },
      });
      await call("/v1/sites/lunch/path-rules", {
        json: { path: "/public/", visibility: "public" },
        method: "PUT",
        token,
      });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "Viewer@Example.test", role: "viewer" },
        method: "PUT",
        token,
      });

      await expect(call("/v1/sites/lunch", { token })).resolves.toMatchObject({
        body: {
          invitations: [{ email: "viewer@example.test", role: "viewer" }],
          pathRules: [{ pathPrefix: "/public/", visibility: "public" }],
          visibility: "invited",
        },
      });
    });

    it("招待とパス規則を外せ、すべて監査に残る", async () => {
      const token = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", token, { "index.html": "x" });
      await call("/v1/sites/lunch/path-rules", {
        json: { path: "/public/", visibility: "public" },
        method: "PUT",
        token,
      });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "viewer@example.test", role: "viewer" },
        method: "PUT",
        token,
      });

      await call("/v1/sites/lunch/invitations/viewer@example.test", {
        method: "DELETE",
        token,
      });
      await call("/v1/sites/lunch/path-rules?path=/public/", {
        method: "DELETE",
        token,
      });

      await expect(call("/v1/sites/lunch", { token })).resolves.toMatchObject({
        body: { invitations: [], pathRules: [] },
      });
      await expect(auditActions()).resolves.toStrictEqual([
        "site.create",
        "revision.deploy",
        "site.pathRule.put",
        "site.invitation.put",
        "site.invitation.delete",
        "site.pathRule.delete",
      ]);
    });

    it("deploy だけのトークンは公開範囲を変えられない", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "x" });

      await expect(
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "public" },
          method: "PUT",
          token,
        })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("editor 招待はデプロイできるが共有設定は変えられない。viewer はデプロイできない", async () => {
      const owner = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", owner, { "index.html": "x" });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "editor@example.test", role: "editor" },
        method: "PUT",
        token: owner,
      });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "viewer@example.test", role: "viewer" },
        method: "PUT",
        token: owner,
      });

      const editor = await tokenFor({
        namespaces: ["@invited"],
        ownerEmail: "editor@example.test",
        scopes: ["deploy", "share"],
      });

      const viewer = await tokenFor({
        namespaces: ["@invited"],
        ownerEmail: "viewer@example.test",
      });

      await expect(
        deployTo("lunch", editor, { "index.html": "y" })
      ).resolves.toMatchObject({ status: 201 });
      await expect(
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "public" },
          method: "PUT",
          token: editor,
        })
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        deployTo("lunch", viewer, { "index.html": "z" })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("@invited を持たないトークンは、同じメールの editor 招待でも名前空間の外に書けない", async () => {
      const owner = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", owner, { "index.html": "x" });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "editor@example.test", role: "editor" },
        method: "PUT",
        token: owner,
      });

      const agent = await tokenFor({
        namespaces: ["agent-*"],
        ownerEmail: "editor@example.test",
      });

      await expect(
        deployTo("lunch", agent, { "index.html": "y" })
      ).resolves.toMatchObject({ status: 403 });
    });

    it("招待先のメールアドレスは share 権限のあるトークンにだけ見せる", async () => {
      const owner = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", owner, { "index.html": "x" });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "editor@example.test", role: "editor" },
        method: "PUT",
        token: owner,
      });

      const editor = await tokenFor({
        namespaces: ["@invited"],
        ownerEmail: "editor@example.test",
      });

      await expect(
        call("/v1/sites/lunch", { token: editor })
      ).resolves.toMatchObject({ body: { invitations: null }, status: 200 });
      await expect(
        call("/v1/sites/lunch", { token: owner })
      ).resolves.toMatchObject({
        body: { invitations: [{ email: "editor@example.test" }] },
      });
    });

    it("不正な入力は 400", async () => {
      const token = await tokenFor({ scopes: ["admin"] });
      await deployTo("lunch", token, { "index.html": "x" });

      const responses = await Promise.all([
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "everyone" },
          method: "PUT",
          token,
        }),
        call("/v1/sites/lunch/invitations", {
          json: { email: "nope", role: "viewer" },
          method: "PUT",
          token,
        }),
        call("/v1/sites/lunch/path-rules", {
          json: { path: "/../x", visibility: "public" },
          method: "PUT",
          token,
        }),
        call("/v1/sites/lunch/path-rules", {
          json: { path: "no-slash", visibility: "public" },
          method: "PUT",
          token,
        }),
        ...["/a//b/", "/./x", "/a/.", "/a\u0000b"].map(
          async (path) =>
            await call("/v1/sites/lunch/path-rules", {
              json: { path, visibility: "public" },
              method: "PUT",
              token,
            })
        ),
      ]);

      expect(responses.map((res) => res.status)).toStrictEqual([
        400, 400, 400, 400, 400, 400, 400, 400,
      ]);
    });
  });

  describe("トークン管理と監査ログ", () => {
    it("admin が発行したトークンは使え、失効すると 401 になる", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      const issued = await call("/v1/tokens", {
        json: {
          name: "agent",
          namespaces: ["agent-*"],
          ownerEmail: "Me@Example.test",
        },
        method: "POST",
        token: admin,
      });

      const { id, token } = Schema.decodeUnknownSync(IssuedToken)(issued.body);

      expect(issued).toMatchObject({
        body: {
          namespaces: ["agent-*"],
          ownerEmail: "me@example.test",
          scopes: ["deploy"],
        },
        status: 201,
      });
      await expect(
        deployTo("agent-x", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 201 });

      await call(`/v1/tokens/${id}`, { method: "DELETE", token: admin });
      await expect(call("/v1/me", { token })).resolves.toMatchObject({
        status: 401,
      });
    });

    it("不正なトークン ID・監査ログのサイト名は 400", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await expect(
        call("/v1/tokens/not-a-token", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ status: 400 });
      await expect(
        call("/v1/audit?site=Bad_Name", { token: admin })
      ).resolves.toMatchObject({ status: 400 });
    });

    it("トークン一覧にハッシュは含めない", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });
      const list = await call("/v1/tokens", { token: admin });

      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toMatch(/hash/iu);
    });

    it("admin 以外はトークン発行・監査ログ閲覧ができない", async () => {
      const token = await tokenFor({ scopes: ["deploy", "share"] });

      await expect(
        call("/v1/tokens", {
          json: { name: "x", namespaces: ["*"] },
          method: "POST",
          token,
        })
      ).resolves.toMatchObject({ status: 403 });
      await expect(call("/v1/audit", { token })).resolves.toMatchObject({
        status: 403,
      });
    });

    it("監査ログに誰が何をしたかが残る", async () => {
      const admin = await seedToken(t.env, { scopes: ["admin"] });
      await deployTo("lunch", admin.token, { "index.html": "x" });

      await expect(
        call("/v1/audit?site=lunch", { token: admin.token })
      ).resolves.toMatchObject({
        body: [
          {
            action: "revision.deploy",
            actorEmail: "owner@example.test",
            site: "lunch",
            tokenId: admin.id,
          },
          { action: "site.create", site: "lunch", tokenId: admin.id },
        ],
      });
    });
  });
  describe("サイトの削除", () => {
    /** R2 のバケツの一部の操作だけを差し替える（失敗の注入）。 */
    const bucketWith = (overrides: Partial<R2Bucket>): R2Bucket =>
      new Proxy(t.env.SITES, {
        get: (target, property, receiver) => {
          if (typeof property === "string" && property in overrides) {
            return Reflect.get(overrides, property);
          }

          const value: unknown = Reflect.get(target, property, receiver);

          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    const keysUnder = async (prefix: string) => {
      const listed = await t.env.SITES.list({ prefix });

      return listed.objects.map((object) => object.key);
    };

    const countRows = async (table: string, site: string) => {
      const column = table === "sites" ? "name" : "site";

      const row = await t.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`
      )
        .bind(site)
        .first<{ count: number }>();

      return row?.count ?? 0;
    };

    const SITE_TABLES = [
      "sites",
      "revisions",
      "site_path_rules",
      "site_invitations",
      "db_documents",
      "site_files",
      "profiles",
    ];

    /** サイトにひととおりのデータ（リビジョン 2 つ・共有設定・文書・ファイル・表示名）を置く。 */
    const seedFullSite = async (site: string, token: string) => {
      await deployTo(site, token, { "a/b.html": "b", "index.html": "1" });
      await deployTo(site, token, { "index.html": "2" });
      await call(`/v1/sites/${site}/path-rules`, {
        json: { path: "/a/", visibility: "public" },
        method: "PUT",
        token,
      });
      await call(`/v1/sites/${site}/invitations`, {
        json: { email: "friend@example.test", role: "viewer" },
        method: "PUT",
        token,
      });

      const now = new Date().toISOString();

      await t.env.DB.batch([
        t.env.DB.prepare(
          `INSERT INTO db_documents (site, collection, id, data, created_at, updated_at)
           VALUES (?, 'posts', 'p1', '{"x":1}', ?, ?)`
        ).bind(site, now, now),
        t.env.DB.prepare(
          `INSERT INTO site_files (site, id, name, content_type, size, created_at)
           VALUES (?, 'f1', 'a.txt', 'text/plain', 1, ?)`
        ).bind(site, now),
        t.env.DB.prepare(
          `INSERT INTO profiles (site, email, display_name, updated_at)
           VALUES (?, 'friend@example.test', 'ともだち', ?)`
        ).bind(site, now),
      ]);
      await t.env.SITES.put(`uploads/${site}/f1`, "x");
    };

    it("admin はサイトを消せ、R2 と D1 の関連がすべて消え、監査ログに残る", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await deployTo("lunch-2", admin, { "index.html": "other" });

      const deleted = await call("/v1/sites/lunch", {
        method: "DELETE",
        token: admin,
      });

      expect(deleted).toStrictEqual({
        body: {
          deleted: true,
          removedObjects: 5,
          site: "lunch",
          warehouseCleared: false,
        },
        status: 200,
      });
      await expect(keysUnder("sites/lunch/")).resolves.toStrictEqual([]);
      await expect(keysUnder("uploads/lunch/")).resolves.toStrictEqual([]);
      // 名前が前方一致する別のサイトには触れない。
      await expect(keysUnder("sites/lunch-2/")).resolves.toHaveLength(2);

      const counts = await Promise.all(
        SITE_TABLES.map(async (table) => await countRows(table, "lunch"))
      );

      expect(counts).toStrictEqual(SITE_TABLES.map(() => 0));
      await expect(countRows("sites", "lunch-2")).resolves.toBe(1);
      await expect(auditActions()).resolves.toEqual(
        expect.arrayContaining(["site.delete.start", "site.delete"])
      );
      await expect(
        call("/v1/sites/lunch", { token: admin })
      ).resolves.toMatchObject({ status: 404 });

      // 名前が空き、同じ名前で作り直せる（リビジョンは 1 から）。
      await expect(
        deployTo("lunch", admin, { "index.html": "new" })
      ).resolves.toMatchObject({ body: { revision: 1 }, status: 201 });
    });

    it("admin でなければ 403、無いサイトは 404、不正な名前は 400", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });
      const token = await tokenFor({ scopes: ["deploy", "share"] });

      await deployTo("lunch", token, { "index.html": "x" });

      await expect(
        call("/v1/sites/lunch", { method: "DELETE", token })
      ).resolves.toMatchObject({ status: 403 });
      await expect(
        call("/v1/sites/nothing", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        call("/v1/sites/Bad_Name", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ status: 400 });
      await expect(countRows("sites", "lunch")).resolves.toBe(1);
    });

    it("途中で失敗したら削除中のまま残って名前を塞ぎ、やり直すと続きから消える", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await call("/v1/sites/lunch/visibility", {
        json: { visibility: "public" },
        method: "PUT",
        token: admin,
      });

      const failing = bucketWith({
        delete: async () => {
          await Promise.reject(new Error("r2 down"));
        },
      });

      await expect(
        call("/v1/sites/lunch", {
          env: { SITES: failing },
          method: "DELETE",
          token: admin,
        })
      ).resolves.toMatchObject({
        body: { error: "StorageError" },
        status: 500,
      });

      // 削除中: 行は残り、変更・同名の作成・配信・プラットフォーム API はどれも通らない。
      await expect(
        call("/v1/sites/lunch", { token: admin })
      ).resolves.toMatchObject({
        body: { deletingAt: expect.any(String) },
        status: 200,
      });
      await expect(
        deployTo("lunch", admin, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 409 });
      await expect(
        call("/v1/sites", {
          json: { name: "lunch" },
          method: "POST",
          token: admin,
        })
      ).resolves.toMatchObject({ status: 409 });
      await expect(
        call("/v1/sites/lunch/rollback", { method: "POST", token: admin })
      ).resolves.toMatchObject({ status: 409 });
      await expect(
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "private" },
          method: "PUT",
          token: admin,
        })
      ).resolves.toMatchObject({ status: 409 });

      const platform = await app.request(
        "https://lunch.example.test/_yoyou/api/db/posts",
        {},
        t.env
      );

      expect(platform.status).toBe(404);

      const failures = await t.env.DB.prepare(
        "SELECT detail FROM audit_log WHERE action = 'site.delete.failed'"
      ).all<{ detail: string }>();

      expect(
        failures.results.map((row) => JSON.parse(row.detail))
      ).toStrictEqual([{ error: "StorageError", step: "objects" }]);

      // やり直すと続きから消え、名前が空く。
      await expect(
        call("/v1/sites/lunch", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ body: { deleted: true }, status: 200 });
      await expect(countRows("sites", "lunch")).resolves.toBe(0);
      await expect(countRows("db_documents", "lunch")).resolves.toBe(0);
      await expect(keysUnder("sites/lunch/")).resolves.toStrictEqual([]);
      await expect(auditActions()).resolves.toEqual(
        expect.arrayContaining([
          "site.delete.start",
          "site.delete.failed",
          "site.delete",
        ])
      );
    });

    it("進行中のデプロイがあれば 409 で止め、落ちたまま古くなった uploading は無視する", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await deployTo("lunch", admin, { "index.html": "x" });
      await t.env.DB.prepare(
        `INSERT INTO revisions (site, number, status, created_at)
         VALUES ('lunch', 2, 'uploading', ?)`
      )
        .bind(new Date().toISOString())
        .run();

      await expect(
        call("/v1/sites/lunch", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ body: { error: "Conflict" }, status: 409 });
      await expect(keysUnder("sites/lunch/")).resolves.toHaveLength(2);

      await t.env.DB.prepare(
        "UPDATE revisions SET created_at = ? WHERE site = 'lunch' AND number = 2"
      )
        .bind(new Date(Date.now() - 60 * 60 * 1000).toISOString())
        .run();

      await expect(
        call("/v1/sites/lunch", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ body: { deleted: true }, status: 200 });
    });

    it("1 回で消しきれなければ 202 を返し、もう一度呼ぶと続きを消す", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await deployTo("lunch", admin, { "index.html": "x" });

      // 一覧が「まだ続きがある」と言い続ける R2（大きなサイトの代わり）。
      const endless = bucketWith({
        list: async (options) => {
          const listed = await t.env.SITES.list(options);

          return { ...listed, cursor: "next", truncated: true };
        },
      });

      await expect(
        call("/v1/sites/lunch", {
          env: { SITES: endless },
          method: "DELETE",
          token: admin,
        })
      ).resolves.toMatchObject({
        body: { deleted: false, removedObjects: 2 },
        status: 202,
      });
      await expect(countRows("sites", "lunch")).resolves.toBe(1);

      await expect(
        call("/v1/sites/lunch", { method: "DELETE", token: admin })
      ).resolves.toMatchObject({ body: { deleted: true }, status: 200 });
      await expect(countRows("sites", "lunch")).resolves.toBe(0);
    });
  });
});
