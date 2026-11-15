import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./app";
import { seedToken, startTestEnv } from "./testing/env";
import type { SeedToken, TestEnv } from "./testing/env";

const app = createApp();

interface CallOptions {
  readonly method?: string;
  readonly token?: string;
  readonly json?: unknown;
  readonly form?: FormData;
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
      t.env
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
});
