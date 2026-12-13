import { setTimeout as delay } from "node:timers/promises";

import { Effect, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "./app.ts";
import {
  TOKEN_TOUCH_INTERVAL_MS,
  authenticate,
  shouldTouchToken,
} from "./auth.ts";
import {
  abandonRevisionStatement,
  allocateRevision,
  deleteRetiredRevisionStatement,
  finishRevisionStatement,
  isRetiredRevision,
  retireRevisions,
  setCurrentRevisionStatement,
} from "./repo.ts";
import type { Bindings } from "./sites.ts";
import { revisionPrefix } from "./snapshot.ts";
import { seedToken, startTestEnv } from "./testing/env.ts";
import type { SeedToken, TestEnv } from "./testing/env.ts";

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

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

type BucketFaults = Partial<Pick<R2Bucket, "delete" | "list">> & {
  /** put の直前に呼ぶ（書いている間に起きることを差し込む）。 */
  readonly beforePut?: (key: string) => Promise<void>;
};

/** list / delete だけを差し替えた R2 のバケツ（サイト削除の失敗を注入する）。ほかはそのまま渡す。 */
class FaultyBucket implements R2Bucket {
  private readonly inner: R2Bucket;
  private readonly faults: BucketFaults;

  constructor(inner: R2Bucket, faults: BucketFaults) {
    this.inner = inner;
    this.faults = faults;
  }

  async head(key: string): Promise<R2Object | null> {
    return await this.inner.head(key);
  }

  get(
    key: string,
    options: R2GetOptions & { onlyIf: R2Conditional | Headers }
  ): Promise<R2ObjectBody | R2Object | null>;
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
  async get(
    key: string,
    options?: R2GetOptions
  ): Promise<R2ObjectBody | R2Object | null> {
    return await this.inner.get(key, options);
  }

  async put(
    key: string,
    value:
      | ReadableStream
      | ArrayBuffer
      | ArrayBufferView
      | string
      | null
      | Blob,
    options?: R2PutOptions
  ): Promise<R2Object> {
    await this.faults.beforePut?.(key);

    return await this.inner.put(key, value, options);
  }

  async createMultipartUpload(
    key: string,
    options?: R2MultipartOptions
  ): Promise<R2MultipartUpload> {
    return await this.inner.createMultipartUpload(key, options);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    return this.inner.resumeMultipartUpload(key, uploadId);
  }

  async delete(keys: string | string[]): Promise<void> {
    await (this.faults.delete ?? this.inner.delete.bind(this.inner))(keys);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    return await (this.faults.list ?? this.inner.list.bind(this.inner))(
      options
    );
  }
}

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

const lastUsed = async (db: D1Database, id: string) => {
  const row = await db
    .prepare("SELECT last_used_at FROM tokens WHERE id = ?")
    .bind(id)
    .first<{ last_used_at: string | null }>();

  return row?.last_used_at;
};

const at = (base: string, offsetMs: number) =>
  new Date(Date.parse(base) + offsetMs).toISOString();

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

  const incarnationOf = async (site: string) => {
    const row = await t.env.DB.prepare(
      "SELECT created_at AS createdAt FROM sites WHERE name = ?"
    )
      .bind(site)
      .first<{ createdAt: string }>();

    return row?.createdAt ?? "";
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

  describe("最終利用時刻の書き込み", () => {
    it("shouldTouchToken は未記録・不正値・60 秒以上前のときだけ書く", () => {
      const now = "2026-01-01T00:10:00.000Z";

      expect([
        shouldTouchToken(null, now),
        shouldTouchToken("broken", now),
        shouldTouchToken(at(now, -TOKEN_TOUCH_INTERVAL_MS), now),
        shouldTouchToken(at(now, -TOKEN_TOUCH_INTERVAL_MS + 1), now),
        shouldTouchToken(now, now),
      ]).toStrictEqual([true, true, true, false, false]);
    });

    it("60 秒以内の続けての認証では last_used_at を書き直さず、過ぎれば書く", async () => {
      const { id, token } = await seedToken(t.env);
      const header = `Bearer ${token}`;
      const first = "2026-06-01T00:00:00.000Z";
      const later = at(first, TOKEN_TOUCH_INTERVAL_MS);

      await Effect.runPromise(authenticate(t.env.DB, header, first));
      const afterFirst = await lastUsed(t.env.DB, id);

      await Effect.runPromise(
        authenticate(t.env.DB, header, at(first, TOKEN_TOUCH_INTERVAL_MS - 1))
      );
      const afterWithin = await lastUsed(t.env.DB, id);

      await Effect.runPromise(authenticate(t.env.DB, header, later));
      const afterLater = await lastUsed(t.env.DB, id);

      expect([afterFirst, afterWithin, afterLater]).toStrictEqual([
        first,
        first,
        later,
      ]);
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
      const incarnation = await incarnationOf("lunch");

      await expect(
        readObject(`${revisionPrefix("lunch", incarnation, 1)}index.html`)
      ).resolves.toStrictEqual({
        contentType: "text/html; charset=utf-8",
        text: "<h1>v1</h1>",
      });
      await expect(
        readObject(`${revisionPrefix("lunch", incarnation, 1)}assets/app.js`)
      ).resolves.toMatchObject({
        contentType: "text/javascript; charset=utf-8",
      });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":1}');
    });

    it("再デプロイは新しいリビジョンを作り、旧リビジョンは不変のまま残る", async () => {
      const token = await tokenFor();
      await deployTo("lunch", token, { "index.html": "v1" });
      const second = await deployTo("lunch", token, { "index.html": "v2" });
      const incarnation = await incarnationOf("lunch");

      expect(second.body).toMatchObject({ revision: 2 });
      await expect(pointerOf("lunch")).resolves.toBe('{"revision":2}');
      await expect(
        readObject(`${revisionPrefix("lunch", incarnation, 1)}index.html`)
      ).resolves.toMatchObject({ text: "v1" });
      await expect(
        readObject(`${revisionPrefix("lunch", incarnation, 2)}index.html`)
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
        deployTo("admin", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 400 });
      await expect(
        deployTo("Bad_Name", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 400 });
    });

    it("予約名を足す前からあるサイト（admin）は、閲覧・削除はできるがデプロイと作成はできない", async () => {
      const token = await tokenFor();

      await t.env.DB.prepare(
        "INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at) VALUES ('admin', 'private', NULL, NULL, ?1, ?1)"
      )
        .bind("2026-11-01T00:00:00.000Z")
        .run();

      await expect(call("/v1/sites/admin", { token })).resolves.toMatchObject({
        status: 200,
      });
      await expect(
        deployTo("admin", token, { "index.html": "x" })
      ).resolves.toMatchObject({ status: 400 });
      await expect(
        call("/v1/sites", { json: { name: "admin" }, method: "POST", token })
      ).resolves.toMatchObject({ status: 400 });
      await expect(
        call("/v1/sites/admin", {
          method: "DELETE",
          token: await tokenFor({ scopes: ["admin"] }),
        })
      ).resolves.toMatchObject({ status: 200 });
    });
  });

  const deployKeeping = async (
    token: string,
    body: string,
    keep: string,
    query = ""
  ) =>
    await call(`/v1/sites/lunch/revisions${query}`, {
      form: siteForm({
        "about/index.html": `${body} about`,
        "index.html": body,
      }),
      env: { REVISION_RETENTION: keep },
      token,
    });

  const revisionNumbers = async () => {
    const rows = await t.env.DB.prepare(
      "SELECT number FROM revisions WHERE site = 'lunch' ORDER BY number"
    ).all<{ number: number }>();

    return rows.results.map((row) => row.number);
  };

  const snapshotKeys = async (revision: number) => {
    const incarnation = await incarnationOf("lunch");

    const listed = await t.env.SITES.list({
      prefix: revisionPrefix("lunch", incarnation, revision),
    });

    return listed.objects.length;
  };

  describe("リビジョンの保持（REVISION_RETENTION）", () => {
    it("新しい ready を N 件残し、古いスナップショットと行を消す", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "2");
      await deployKeeping(token, "v2", "2");
      await expect(deployKeeping(token, "v3", "2")).resolves.toMatchObject({
        body: { prunedRevisions: [1], revision: 3 },
        status: 201,
      });
      await expect(deployKeeping(token, "v4", "2")).resolves.toMatchObject({
        body: { prunedRevisions: [2], revision: 4 },
      });

      await expect(revisionNumbers()).resolves.toStrictEqual([3, 4]);
      await expect(auditActions()).resolves.toContain("revision.prune");
    });

    it("消したリビジョンのスナップショットは R2 に残らない", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "2");
      await deployKeeping(token, "v2", "2");
      await deployKeeping(token, "v3", "2");
      await deployKeeping(token, "v4", "2");

      await expect(
        Promise.all([1, 2, 3, 4].map(async (n) => await snapshotKeys(n)))
      ).resolves.toStrictEqual([0, 0, 2, 2]);
    });

    it("現行ポインタのリビジョンは古くても残す（ロールバック中のサイトを壊さない）", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "0");
      await deployKeeping(token, "v2", "0");
      await deployKeeping(token, "v3", "0");
      await call("/v1/sites/lunch/rollback", {
        json: { revision: 1 },
        method: "POST",
        token,
      });

      await expect(
        deployKeeping(token, "v4", "2", "?activate=false")
      ).resolves.toMatchObject({ body: { prunedRevisions: [2] } });
      await expect(revisionNumbers()).resolves.toStrictEqual([1, 3, 4]);
      await expect(snapshotKeys(1)).resolves.toBe(2);
    });

    it("消したリビジョンへはロールバックできない（404）", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "1");
      await deployKeeping(token, "v2", "1");

      await expect(
        call("/v1/sites/lunch/rollback", {
          json: { revision: 1 },
          method: "POST",
          token,
        })
      ).resolves.toMatchObject({ status: 404 });
      await expect(
        call("/v1/sites/lunch/rollback", { method: "POST", token })
      ).resolves.toMatchObject({ status: 404 });
    });

    it("サイトの代が変わっていたら（消して作り直したら）片付けない", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "0");
      await deployKeeping(token, "v2", "0");
      await t.env.DB.prepare(
        "UPDATE revisions SET status = 'failed' WHERE site = 'lunch' AND number = 1"
      ).run();

      const old = "2000-01-01T00:00:00.000Z";

      await expect(
        Effect.runPromise(retireRevisions(t.env.DB, "lunch", old, 1))
      ).resolves.toStrictEqual([]);
      await expect(
        Effect.runPromise(isRetiredRevision(t.env.DB, "lunch", old, 1))
      ).resolves.toBeFalsy();
      await expect(snapshotKeys(1)).resolves.toBe(2);
    });

    it("0 なら無制限（何も消さない）", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "0");
      await deployKeeping(token, "v2", "0");
      await deployKeeping(token, "v3", "0");
      await deployKeeping(token, "v4", "0");

      await expect(revisionNumbers()).resolves.toStrictEqual([1, 2, 3, 4]);
    });

    it("未設定・空・不正なら既定の30件を残す", async () => {
      const token = await tokenFor();
      let chain: Promise<unknown> = Promise.resolve();

      for (const n of Array.from({ length: 31 }, (_, index) => index + 1)) {
        chain = chain.then(async () => {
          const result = await deployTo("lunch", token, {
            "index.html": `v${n}`,
          });

          return result;
        });
      }

      await chain;

      await expect(revisionNumbers()).resolves.toStrictEqual(
        Array.from({ length: 30 }, (_, index) => index + 2)
      );
    }, 30_000);

    it("付け替え先が ready でなければ現行ポインタは動かない（片付けと前後しても食い違わない）", async () => {
      const token = await tokenFor();

      await deployKeeping(token, "v1", "0");
      await deployKeeping(token, "v2", "0");
      await t.env.DB.prepare(
        "UPDATE revisions SET status = 'failed' WHERE site = 'lunch' AND number = 1"
      ).run();

      const incarnation = await incarnationOf("lunch");

      const result = await setCurrentRevisionStatement(
        t.env.DB,
        "lunch",
        incarnation,
        1,
        new Date().toISOString()
      ).run();

      expect(result.meta.changes).toBe(0);
    });

    it("旧 incarnation のリビジョン操作（採番・仕上げ・中止・切替・片付け削除）は作り直したサイトに効かない", async () => {
      const token = await tokenFor({ scopes: ["admin"] });

      await deployKeeping(token, "v1", "0");
      const oldIncarnation = await incarnationOf("lunch");

      await deleteSite("lunch", token);
      await t.env.DB.prepare(
        `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
         VALUES ('lunch', 'private', 'owner@example.test', 1, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`
      ).run();
      await t.env.DB.prepare(
        `INSERT INTO revisions (site, number, status, file_count, total_bytes, created_at, incarnation)
         VALUES
           ('lunch', 1, 'ready', 1, 1, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z'),
           ('lunch', 2, 'uploading', 0, 0, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z'),
           ('lunch', 3, 'failed', 0, 0, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`
      ).run();

      const now = "2030-01-01T00:01:00.000Z";

      await expect(
        Effect.runPromise(
          allocateRevision(t.env.DB, "lunch", oldIncarnation, "tok_old", now)
        )
      ).resolves.toBeNull();

      const [finished, abandoned, switched, deleted] = await Promise.all([
        finishRevisionStatement(t.env.DB, "lunch", oldIncarnation, 2, {
          fileCount: 1,
          status: "ready",
          totalBytes: 1,
        }).run(),
        abandonRevisionStatement(t.env.DB, "lunch", oldIncarnation, 2).run(),
        setCurrentRevisionStatement(
          t.env.DB,
          "lunch",
          oldIncarnation,
          1,
          now
        ).run(),
        deleteRetiredRevisionStatement(
          t.env.DB,
          "lunch",
          oldIncarnation,
          3
        ).run(),
      ]);

      expect([
        finished.meta.changes,
        abandoned.meta.changes,
        switched.meta.changes,
        deleted.meta.changes,
      ]).toStrictEqual([0, 0, 0, 0]);
      await expect(revisionStatus("lunch", 2)).resolves.toBe("uploading");
      await expect(revisionStatus("lunch", 3)).resolves.toBe("failed");
    });

    it("アップロード中にサイトが削除され同名で作り直されても、旧代のデプロイは新代のリビジョンや R2 を壊さない", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await deployTo("lunch", admin, { "index.html": "old-v1" });
      await call("/v1/sites/lunch/invitations", {
        json: { email: "editor@example.test", role: "editor" },
        method: "PUT",
        token: admin,
      });

      const editorToken = await tokenFor({
        namespaces: ["@invited"],
        ownerEmail: "editor@example.test",
        scopes: ["deploy"],
      });

      const oldIncarnation = await incarnationOf("lunch");
      let recreated = false;
      const newIncarnation = "2030-01-01T00:00:00.000Z";

      const racing = await call("/v1/sites/lunch/revisions", {
        env: {
          SITES: new FaultyBucket(t.env.SITES, {
            beforePut: async () => {
              if (recreated) {
                return;
              }

              recreated = true;
              // 削除猶予を超えた想定で旧サイトを消し、同じ名前で別代を作り直す（同じ番号 2 が進行中）。
              await t.env.DB.batch([
                t.env.DB.prepare(
                  "DELETE FROM site_invitations WHERE site = 'lunch'"
                ),
                t.env.DB.prepare("DELETE FROM revisions WHERE site = 'lunch'"),
                t.env.DB.prepare("DELETE FROM sites WHERE name = 'lunch'"),
                t.env.DB.prepare(
                  `INSERT INTO sites (name, visibility, owner_email, current_revision, created_at, updated_at)
                   VALUES ('lunch', 'private', 'owner@example.test', 1, ?1, ?1)`
                ).bind(newIncarnation),
                t.env.DB.prepare(
                  `INSERT INTO revisions (site, number, status, file_count, total_bytes, created_at, incarnation)
                   VALUES ('lunch', 1, 'ready', 1, 5, ?1, ?1), ('lunch', 2, 'uploading', 0, 0, ?1, ?1)`
                ).bind(newIncarnation),
              ]);
              await t.env.SITES.put(
                `${revisionPrefix("lunch", newIncarnation, 2)}index.html`,
                "new-secret"
              );
            },
          }),
        },
        form: siteForm({ "index.html": "stale-editor-v2" }),
        token: editorToken,
      });

      expect(racing.status).toBe(409);
      // 旧代の一時ファイルは消え、新代の rev 2 の行と R2 オブジェクトは無傷。
      await expect(
        keysUnder(revisionPrefix("lunch", oldIncarnation, 2))
      ).resolves.toStrictEqual([]);
      await expect(revisionStatus("lunch", 2)).resolves.toBe("uploading");
      await expect(
        readObject(`${revisionPrefix("lunch", newIncarnation, 2)}index.html`)
      ).resolves.toMatchObject({ text: "new-secret" });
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
        body: {
          previous: 3,
          revision: 2,
          site: "lunch",
          url: "https://lunch.example.test/",
        },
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
    const start = "2027-01-01T00:00:00Z";
    const end = "2027-02-01T00:00:00Z";

    it.each([
      [start, null],
      [null, end],
      [start, end],
      [null, null],
    ] as const)(
      "公開期間 %s 〜 %s を保存できる",
      async (publishFrom, publishUntil) => {
        const token = await tokenFor({ scopes: ["deploy", "share"] });
        await deployTo("lunch", token, { "index.html": "x" });
        await expect(
          call("/v1/sites/lunch/publication", {
            method: "PUT",
            token,
            json: { publishFrom, publishUntil },
          })
        ).resolves.toMatchObject({ status: 200 });
        await expect(call("/v1/sites/lunch", { token })).resolves.toMatchObject(
          { body: { publishFrom, publishUntil } }
        );
        await expect(auditActions()).resolves.toContain("site.publication");
      }
    );

    it("不正な期間や権限不足の変更を拒否する", async () => {
      const token = await tokenFor({ scopes: ["deploy", "share"] });
      await deployTo("lunch", token, { "index.html": "x" });

      const set = async (
        publishFrom: string | null,
        publishUntil: string | null
      ) =>
        await call("/v1/sites/lunch/publication", {
          method: "PUT",
          token,
          json: { publishFrom, publishUntil },
        });

      await expect(set(end, start)).resolves.toMatchObject({ status: 400 });
      await expect(set(start, start)).resolves.toMatchObject({ status: 400 });
      await expect(set(null, "2027-02-30T00:00:00Z")).resolves.toMatchObject({
        status: 400,
      });
      await expect(
        call("/v1/sites/lunch/publication", {
          method: "PUT",
          token: await tokenFor({ scopes: ["deploy"] }),
          json: { publishFrom: start, publishUntil: null },
        })
      ).resolves.toMatchObject({ status: 403 });
      await expect(auditActions()).resolves.not.toContain("site.publication");
    });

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

  /** R2 の削除が失敗する状態でサイトを消しにいき、削除中のまま残す。 */
  const failDeletion = async (site: string, token: string) =>
    await call(`/v1/sites/${site}`, {
      env: {
        SITES: new FaultyBucket(t.env.SITES, {
          delete: async () => {
            await Promise.reject(new Error("r2 down"));
          },
        }),
      },
      method: "DELETE",
      token,
    });

  /** 別の DELETE が削除を始めたのと同じ状態にする。 */
  const startDeleting = async (site: string) => {
    await t.env.DB.prepare("UPDATE sites SET deleting_at = ? WHERE name = ?")
      .bind(new Date().toISOString(), site)
      .run();
  };

  const revisionStatus = async (site: string, revision: number) => {
    const row = await t.env.DB.prepare(
      "SELECT status FROM revisions WHERE site = ? AND number = ?"
    )
      .bind(site, revision)
      .first<{ status: string }>();

    return row?.status ?? null;
  };

  const deleteSite = async (site: string, token: string) =>
    await call(`/v1/sites/${site}`, { method: "DELETE", token });

  describe("サイトの削除", () => {
    const SITE_TABLES = [
      "sites",
      "revisions",
      "site_path_rules",
      "site_invitations",
      "db_documents",
      "site_files",
      "profiles",
    ];

    it("admin はサイトを消せ、R2 と D1 の関連がすべて消える", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await deployTo("lunch-2", admin, { "index.html": "other" });

      await expect(deleteSite("lunch", admin)).resolves.toStrictEqual({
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
    });

    it("消すと監査ログに残り、名前が空いて同じ名前で作り直せる", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await deleteSite("lunch", admin);

      await expect(auditActions()).resolves.toStrictEqual(
        expect.arrayContaining(["site.delete.start", "site.delete"])
      );
      await expect(
        call("/v1/sites/lunch", { token: admin })
      ).resolves.toMatchObject({ status: 404 });
      // リビジョンは 1 から。
      await expect(
        deployTo("lunch", admin, { "index.html": "new" })
      ).resolves.toMatchObject({ body: { revision: 1 }, status: 201 });
    });

    it("admin でなければ 403、無いサイトは 404、不正な名前は 400", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });
      const token = await tokenFor({ scopes: ["deploy", "share"] });

      await deployTo("lunch", token, { "index.html": "x" });

      const statuses = await Promise.all([
        deleteSite("lunch", token),
        deleteSite("nothing", admin),
        deleteSite("Bad_Name", admin),
      ]);

      expect(statuses.map((result) => result.status)).toStrictEqual([
        403, 404, 400,
      ]);
      await expect(countRows("sites", "lunch")).resolves.toBe(1);
    });

    it("途中で失敗したら削除中のまま残り、監査ログに失敗した段階を残す", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await call("/v1/sites/lunch/visibility", {
        json: { visibility: "public" },
        method: "PUT",
        token: admin,
      });

      await expect(failDeletion("lunch", admin)).resolves.toMatchObject({
        body: { error: "StorageError" },
        status: 500,
      });
      const detail = await call("/v1/sites/lunch", { token: admin });

      expect(
        Schema.decodeUnknownSync(Schema.Struct({ deletingAt: Schema.String }))(
          detail.body
        ).deletingAt
      ).not.toBe("");

      // 削除中のサイトはプラットフォーム API からは無いものとして扱う。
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
        failures.results.map((row) => decodeJson(row.detail))
      ).toStrictEqual([{ error: "StorageError", step: "objects" }]);
    });

    it("削除中のサイトにはデプロイ・同名の作成・ロールバック・共有設定の変更ができない（409）", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await failDeletion("lunch", admin);

      const statuses = await Promise.all([
        deployTo("lunch", admin, { "index.html": "x" }),
        call("/v1/sites", {
          json: { name: "lunch" },
          method: "POST",
          token: admin,
        }),
        call("/v1/sites/lunch/rollback", { method: "POST", token: admin }),
        call("/v1/sites/lunch/visibility", {
          json: { visibility: "private" },
          method: "PUT",
          token: admin,
        }),
      ]);

      expect(statuses.map((result) => result.status)).toStrictEqual([
        409, 409, 409, 409,
      ]);
    });

    it("失敗したあと DELETE をやり直すと続きから消え、名前が空く", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await seedFullSite("lunch", admin);
      await failDeletion("lunch", admin);

      await expect(deleteSite("lunch", admin)).resolves.toMatchObject({
        body: { deleted: true },
        status: 200,
      });
      await expect(countRows("sites", "lunch")).resolves.toBe(0);
      await expect(countRows("db_documents", "lunch")).resolves.toBe(0);
      await expect(keysUnder("sites/lunch/")).resolves.toStrictEqual([]);
      await expect(auditActions()).resolves.toStrictEqual(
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

      await expect(deleteSite("lunch", admin)).resolves.toMatchObject({
        body: { error: "Conflict" },
        status: 409,
      });
      await expect(keysUnder("sites/lunch/")).resolves.toHaveLength(2);

      await t.env.DB.prepare(
        "UPDATE revisions SET created_at = ? WHERE site = 'lunch' AND number = 2"
      )
        .bind(new Date(Date.now() - 60 * 60 * 1000).toISOString())
        .run();

      await expect(deleteSite("lunch", admin)).resolves.toMatchObject({
        body: { deleted: true },
        status: 200,
      });
    });

    it("アップロードの間に削除が始まったデプロイは 409 で、書いたファイルを残さず削除も止めない", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await deployTo("lunch", admin, { "index.html": "1" });

      const incarnation = await incarnationOf("lunch");

      const racing = await call("/v1/sites/lunch/revisions", {
        env: {
          SITES: new FaultyBucket(t.env.SITES, {
            beforePut: async () => {
              await startDeleting("lunch");
            },
          }),
        },
        form: siteForm({ "index.html": "2" }),
        token: admin,
      });

      expect(racing.status).toBe(409);
      await expect(
        keysUnder(revisionPrefix("lunch", incarnation, 2))
      ).resolves.toStrictEqual([]);
      await expect(revisionStatus("lunch", 2)).resolves.toBe("failed");
      // uploading のまま残らないので、削除は進行中のデプロイを待たずに終わる。
      await expect(deleteSite("lunch", admin)).resolves.toMatchObject({
        status: 200,
      });
    });

    it("現行ポインタを書いている間にサイトが削除に入ったら、書いたポインタを消す", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      const deployed = await call("/v1/sites/lunch/revisions", {
        env: {
          SITES: new FaultyBucket(t.env.SITES, {
            beforePut: async (key) => {
              if (key.endsWith("/current.json")) {
                await startDeleting("lunch");
              }
            },
          }),
        },
        form: siteForm({ "index.html": "1" }),
        token: admin,
      });

      expect(deployed.status).toBe(201);
      await expect(pointerOf("lunch")).resolves.toBeNull();
    });

    it("1 回で消しきれなければ 202 を返し、もう一度呼ぶと続きを消す", async () => {
      const admin = await tokenFor({ scopes: ["admin"] });

      await deployTo("lunch", admin, { "index.html": "x" });

      // 一覧が「まだ続きがある」と言い続ける R2（大きなサイトの代わり）。
      const endless = new FaultyBucket(t.env.SITES, {
        list: async (options) => ({
          ...(await t.env.SITES.list(options)),
          cursor: "next",
          truncated: true,
        }),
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

      await expect(deleteSite("lunch", admin)).resolves.toMatchObject({
        body: { deleted: true },
        status: 200,
      });
      await expect(countRows("sites", "lunch")).resolves.toBe(0);
    });
  });

  describe("デプロイ失敗時の R2 キー長検証と孤立オブジェクト防止", () => {
    it("マルチバイト文字で完全な R2 キーが 1,024 バイトを超えるデプロイは採番前に 400 で拒否し R2 に書かない", async () => {
      const token = await tokenFor();

      await deployTo("lunch", token, { "index.html": "v1" });

      const incarnation = await incarnationOf("lunch");
      const emojiPath = "😀".repeat(256);

      const res = await call("/v1/sites/lunch/revisions", {
        form: siteForm({
          [emojiPath]: "bad",
          "valid.txt": "payload",
        }),
        token,
      });

      expect({
        rev2Keys: await keysUnder(revisionPrefix("lunch", incarnation, 2)),
        revisions: await revisionNumbers(),
        status: res.status,
      }).toStrictEqual({
        rev2Keys: [],
        revisions: [1],
        status: 400,
      });
    });

    it("並列アップロードで 1 件失敗しても進行中の全 put が完了してから掃除され R2 に孤立オブジェクトも failed 行も残らない", async () => {
      const token = await tokenFor();

      await deployTo("lunch", token, { "index.html": "v1" });

      const incarnation = await incarnationOf("lunch");

      const faulty = new FaultyBucket(t.env.SITES, {
        beforePut: async (key) => {
          if (key.endsWith("/0-fail.txt")) {
            throw new Error("simulated r2 failure");
          }

          await delay(50);
        },
      });

      const res = await call("/v1/sites/lunch/revisions", {
        env: { SITES: faulty },
        form: siteForm({
          "0-fail.txt": "fail",
          "1-slow.txt": "slow-1",
          "2-slow.txt": "slow-2",
          "3-slow.txt": "slow-3",
        }),
        token,
      });

      expect({
        rev2Keys: await keysUnder(revisionPrefix("lunch", incarnation, 2)),
        revisions: await revisionNumbers(),
        status: res.status,
      }).toStrictEqual({
        rev2Keys: [],
        revisions: [1],
        status: 500,
      });
    });

    it("掃除が一時失敗して残った failed リビジョンと R2 オブジェクトも次のデプロイで確実に掃除される", async () => {
      const token = await tokenFor();

      await deployTo("lunch", token, { "index.html": "v1" });

      const incarnation = await incarnationOf("lunch");
      const orphanKey = `${revisionPrefix("lunch", incarnation, 2)}orphan.txt`;

      await t.env.SITES.put(orphanKey, "orphan");
      await t.env.DB.prepare(
        `INSERT INTO revisions (site, number, status, file_count, total_bytes, created_at, incarnation)
         VALUES ('lunch', 2, 'failed', 0, 0, ?, ?)`
      )
        .bind(new Date().toISOString(), incarnation)
        .run();

      // 既定の保持数（30 件）未満でも、残存 failed リビジョンは確実に掃除される。
      const next = await deployTo("lunch", token, { "index.html": "v3" });

      expect({
        nextStatus: next.status,
        rev2Keys: await keysUnder(revisionPrefix("lunch", incarnation, 2)),
        revisions: await revisionNumbers(),
      }).toStrictEqual({
        nextStatus: 201,
        rev2Keys: [],
        revisions: [1, 3],
      });
    });
  });
});
