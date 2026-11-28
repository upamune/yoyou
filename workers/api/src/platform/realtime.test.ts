/**
 * Data warehouse と WebSocket（Durable Objects）の結合テスト。
 * API Worker を workerd で立ち上げ（testing/worker-harness.ts）、本番と同じ HTTP と
 * WebSocket の経路で、サイトの同定・閲覧者の判定・Durable Object までを通して確かめる。
 */
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { SESSION_COOKIE } from "@yoyou/access";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Visibility } from "../domain.ts";
import {
  startTestWorker,
  TEST_BASE_DOMAIN,
} from "../testing/worker-harness.ts";
import type { TestWorker } from "../testing/worker-harness.ts";
import { generateToken, generateTokenId, hashToken } from "../token.ts";
import { MAX_ROOMS_PER_VIEWER } from "./room-registry.ts";

// 起動（バンドルと workerd の立ち上げ）に数秒かかる。
const STARTUP_TIMEOUT = 60_000;

/** サーバーから閉じた接続の close イベントが届くまで（ローカルでは約 10 秒）。 */
const CLOSE_HANDSHAKE_TIMEOUT = 30_000;

const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const EDITOR = "editor@example.test";
const STRANGER = "stranger@example.test";

interface Call {
  readonly method?: string;
  readonly as?: string;
  readonly body?: Schema.Json;
}

interface Result {
  readonly status: number;
  readonly body: Schema.Json;
}

const decodeJsonText = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Json)
);

const Entry = Schema.Struct({
  key: Schema.String,
  updatedAt: Schema.String,
  value: Schema.Json,
});

const EntryList = Schema.Struct({
  cursor: Schema.NullOr(Schema.String),
  entries: Schema.Array(Entry),
});

const valueOf = (result: Result) =>
  Schema.decodeUnknownSync(Entry)(result.body).value;

const keysOf = (result: Result) => {
  const list = Schema.decodeUnknownSync(EntryList)(result.body);

  return {
    cursor: list.cursor,
    keys: list.entries.map((entry) => entry.key),
  };
};

// --- サーバーから届くメッセージ ------------------------------------------------

const PeerView = Schema.Struct({
  displayName: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  id: Schema.String,
});

const Welcome = Schema.Struct({
  canSend: Schema.Boolean,
  peers: Schema.Array(PeerView),
  self: PeerView,
  type: Schema.Literal("welcome"),
});

const Join = Schema.Struct({ peer: PeerView, type: Schema.Literal("join") });
const Leave = Schema.Struct({ peer: PeerView, type: Schema.Literal("leave") });

const Message = Schema.Struct({
  data: Schema.Json,
  from: PeerView,
  type: Schema.Literal("message"),
});

const ErrorMessage = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
  type: Schema.Literal("error"),
});

const Ready = Schema.Struct({ type: Schema.Literal("ready") });
const Pong = Schema.Struct({ type: Schema.Literal("pong") });

const DocumentEvent = Schema.Struct({
  collection: Schema.String,
  document: Schema.Struct({ data: Schema.Json, id: Schema.String }),
  type: Schema.Literals(["create", "update"]),
});

const DeleteEvent = Schema.Struct({
  collection: Schema.String,
  deletedAt: Schema.String,
  id: Schema.String,
  type: Schema.Literal("delete"),
});

/** 届いたメッセージを順に取り出せる WebSocket。 */
interface Client {
  /** 開けたら true、繋がらなければ false。 */
  readonly opened: Promise<boolean>;
  /** 次のメッセージを schema で読む（形が違えば例外でテストが落ちる）。 */
  readonly next: <S extends Schema.Decoder<unknown>>(
    schema: S
  ) => Promise<S["Type"]>;
  readonly send: (message: Schema.Json) => void;
  readonly sendText: (text: string) => void;
  readonly close: () => Promise<void>;
  /** サーバーから閉じられたときの close コード。 */
  readonly closedCode: Promise<number>;
}

const openClient = (url: string): Client => {
  const ws = new WebSocket(url);
  const queue: string[] = [];
  // メッセージが積まれたことを take() に知らせる。
  const arrivals = new EventTarget();

  // イベントより先に待ち受けを作っておく（取りこぼさないように）。
  const open = once(ws, "open");
  const failed = once(ws, "error");
  const closed = once(ws, "close");

  ws.addEventListener("message", (event) => {
    queue.push(String(event.data));
    arrivals.dispatchEvent(new Event("message"));
  });

  const waitOpen = async () => {
    await open;

    return true;
  };

  const waitFailed = async () => {
    await failed;

    return false;
  };

  const take = async (): Promise<string> => {
    const queued = queue.shift();

    if (queued !== undefined) {
      return queued;
    }

    await once(arrivals, "message");

    return await take();
  };

  return {
    close: async () => {
      ws.close(1000, "bye");
      await closed;
    },
    closedCode: closed.then(([event]: CloseEvent[]) => event?.code ?? 0),
    next: async (schema) =>
      Schema.decodeSync(Schema.fromJsonString(schema))(await take()),
    opened: Promise.race([waitOpen(), waitFailed()]),
    send: (message) => {
      ws.send(JSON.stringify(message));
    },
    sendText: (text) => {
      ws.send(text);
    },
  };
};

/** Database の購読の絞り込み（?where=）を付けたパス。 */
const where = (conditions: Schema.Json) =>
  `/db/posts?where=${encodeURIComponent(JSON.stringify(conditions))}`;

describe("Data warehouse と WebSocket（workerd 上の結合テスト）", () => {
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startTestWorker();
  }, STARTUP_TIMEOUT);

  beforeEach(async () => {
    await worker.sql([
      { sql: "DELETE FROM db_documents" },
      { sql: "DELETE FROM revisions" },
      { sql: "DELETE FROM profiles" },
      { sql: "DELETE FROM site_invitations" },
      { sql: "DELETE FROM sites" },
    ]);
  });

  afterAll(async () => {
    await worker.dispose();
  });

  // サイト名はテストごとに変える（Durable Object の中身はテストをまたいで残るため）。
  let counter = 0;

  const seedSite = async (
    visibility: Visibility,
    invitations: Readonly<Record<string, "editor" | "viewer">> = {}
  ): Promise<string> => {
    counter += 1;
    const name = `site-${Date.now().toString(36)}-${counter}`;
    const now = new Date().toISOString();

    await worker.sql([
      {
        params: [name, visibility, OWNER, now, now],
        sql: `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?)`,
      },
      ...Object.entries(invitations).map(([email, role]) => ({
        params: [name, email, role, now],
        sql: `INSERT INTO site_invitations (site, email, role, created_at)
              VALUES (?, ?, ?, ?)`,
      })),
    ]);

    return name;
  };

  /** ブラウザが送るヘッダ（Host・Origin・ログイン済みなら Access の Cookie）。 */
  const browserHeaders = async (
    site: string,
    as: string | undefined,
    origin = `https://${site}.${TEST_BASE_DOMAIN}`
  ) => {
    const headers = new Headers({
      origin,
      "x-test-host": `${site}.${TEST_BASE_DOMAIN}`,
    });

    if (as !== undefined) {
      headers.set("cookie", `${SESSION_COOKIE}=${await worker.jwtFor(as)}`);
    }

    return headers;
  };

  const call = async (
    site: string,
    path: string,
    options: Call = {}
  ): Promise<Result> => {
    const headers = await browserHeaders(site, options.as);

    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
    }

    const res = await fetch(`${worker.origin}/_yoyou/api${path}`, {
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      headers,
      method: options.method ?? "GET",
    });

    const text = await res.text();

    return {
      body: text === "" ? null : decodeJsonText(text),
      status: res.status,
    };
  };

  const statusOf = async (site: string, path: string, options: Call = {}) => {
    const result = await call(site, path, options);

    return result.status;
  };

  const connect = async (
    site: string,
    path: string,
    as?: string,
    origin?: string
  ) => {
    const headers = await browserHeaders(site, as, origin);

    const query = new URLSearchParams({
      __headers: JSON.stringify(Object.fromEntries(headers)),
    });

    return openClient(
      `${worker.origin.replace(/^http/u, "ws")}/_yoyou/api${path}${path.includes("?") ? "&" : "?"}${query.toString()}`
    );
  };

  const createPost = async (site: string) => {
    const created = await call(site, "/db/posts", {
      as: OWNER,
      body: { title: "hello" },
      method: "POST",
    });

    return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
      created.body
    ).id;
  };

  /** 繋がるかだけを確かめる（繋がったら閉じる）。 */
  const canConnect = async (
    site: string,
    path: string,
    as?: string,
    origin?: string
  ) => {
    const client = await connect(site, path, as, origin);
    const ok = await client.opened;

    if (ok) {
      await client.close();
    }

    return ok;
  };

  /** ルームに入って welcome を受け取る。 */
  const enter = async (site: string, room: string, as?: string) => {
    const client = await connect(site, `/rooms/${room}`, as);
    const welcome = await client.next(Welcome);

    return { client, welcome };
  };

  /** 管理 API の admin トークンを D1 に入れて平文を返す。 */
  const adminToken = async () => {
    const token = generateToken();

    await worker.sql([
      {
        params: [
          generateTokenId(),
          await Effect.runPromise(hashToken(token)),
          OWNER,
          new Date().toISOString(),
        ],
        sql: `INSERT INTO tokens (id, name, token_hash, owner_email, namespaces, scopes, created_at)
              VALUES (?, 'admin', ?, ?, '["*"]', '["admin"]', ?)`,
      },
    ]);

    return token;
  };

  const manage = async (
    token: string,
    method: string,
    path: string,
    body?: Schema.Json
  ) => {
    const res = await fetch(`${worker.origin}${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method,
    });

    return { body: decodeJsonText(await res.text()), status: res.status };
  };

  const putVote = async (site: string, value: number) => {
    const put = await call(site, "/warehouse/votes:pizza", {
      as: OWNER,
      body: value,
      method: "PUT",
    });

    expect(put.status).toBe(200);
  };

  const createdAtOf = async (site: string, token: string) => {
    const detail = await manage(token, "GET", `/v1/sites/${site}`);

    return Schema.decodeUnknownSync(
      Schema.Struct({ createdAt: Schema.String })
    )(detail.body).createdAt;
  };

  const write = async (
    site: string,
    method: string,
    path: string,
    body?: Schema.Json
  ) => {
    const result = await call(site, path, { as: OWNER, body, method });

    expect(result.status).toBeLessThan(300);
  };

  describe("Data warehouse", () => {
    it("置いて・読んで・一覧して・消せる（招待された viewer も書ける）", async () => {
      const site = await seedSite("invited", {
        [EDITOR]: "editor",
        [VIEWER]: "viewer",
      });

      const put = await call(site, "/warehouse/config:theme", {
        as: EDITOR,
        body: { color: "teal", size: 3 },
        method: "PUT",
      });

      await call(site, "/warehouse/title", {
        as: VIEWER,
        body: "ランチ投票",
        method: "PUT",
      });

      const got = await call(site, "/warehouse/config:theme", { as: VIEWER });
      const listed = await call(site, "/warehouse", { as: OWNER });

      expect({ put: put.status, value: valueOf(got) }).toStrictEqual({
        put: 200,
        value: { color: "teal", size: 3 },
      });
      expect(keysOf(listed)).toStrictEqual({
        cursor: null,
        keys: ["config:theme", "title"],
      });

      const removed = await call(site, "/warehouse/title", {
        as: EDITOR,
        method: "DELETE",
      });

      expect(removed.body).toStrictEqual({ deleted: true, key: "title" });

      const afterDelete = await Promise.all([
        statusOf(site, "/warehouse/title", { as: EDITOR }),
        statusOf(site, "/warehouse/title", { as: EDITOR, method: "DELETE" }),
      ]);

      expect(afterDelete).toStrictEqual([404, 404]);
    });

    it("prefix で絞り、cursor でページ送りできる", async () => {
      const site = await seedSite("private");

      await Promise.all(
        ["votes:a", "votes:b", "votes:c", "other"].map(
          async (key) =>
            await call(site, `/warehouse/${key}`, {
              as: OWNER,
              body: 1,
              method: "PUT",
            })
        )
      );

      const first = await call(site, "/warehouse?prefix=votes:&limit=2", {
        as: OWNER,
      });

      const second = await call(
        site,
        "/warehouse?prefix=votes:&limit=2&cursor=votes:b",
        { as: OWNER }
      );

      expect(keysOf(first)).toStrictEqual({
        cursor: "votes:b",
        keys: ["votes:a", "votes:b"],
      });
      expect(keysOf(second)).toStrictEqual({ cursor: null, keys: ["votes:c"] });
    });

    it("同時の加算を取りこぼさない", async () => {
      const site = await seedSite("public");

      const statuses = await Promise.all(
        Array.from(
          { length: 20 },
          async () =>
            await statusOf(site, "/warehouse/votes:pizza/increment", {
              as: VIEWER,
              method: "POST",
            })
        )
      );

      const got = await call(site, "/warehouse/votes:pizza");

      expect(statuses).toStrictEqual(Array.from({ length: 20 }, () => 200));
      expect(valueOf(got)).toBe(20);

      const down = await call(site, "/warehouse/votes:pizza/increment", {
        as: VIEWER,
        body: { by: -5 },
        method: "POST",
      });

      expect(valueOf(down)).toBe(15);
    });

    it("数値でない値は加算できない（409）", async () => {
      const site = await seedSite("public");

      await call(site, "/warehouse/label", {
        as: VIEWER,
        body: "text",
        method: "PUT",
      });

      await expect(
        statusOf(site, "/warehouse/label/increment", {
          as: VIEWER,
          method: "POST",
        })
      ).resolves.toBe(409);
    });

    it("public のサイトは匿名でも読めるが、書けない（401）", async () => {
      const site = await seedSite("public");

      await call(site, "/warehouse/greeting", {
        as: VIEWER,
        body: "hi",
        method: "PUT",
      });

      const statuses = await Promise.all([
        statusOf(site, "/warehouse/greeting"),
        statusOf(site, "/warehouse/greeting", { body: "x", method: "PUT" }),
        statusOf(site, "/warehouse/greeting/increment", { method: "POST" }),
        statusOf(site, "/warehouse/greeting", { method: "DELETE" }),
      ]);

      expect(statuses).toStrictEqual([200, 401, 401, 401]);
    });

    it("招待されていない人は 404、サイトが違えば同じキーでも別の値", async () => {
      const invited = await seedSite("invited", { [VIEWER]: "viewer" });
      const other = await seedSite("public");

      await call(invited, "/warehouse/shared", {
        as: VIEWER,
        body: "invited",
        method: "PUT",
      });

      const hidden = await Promise.all([
        statusOf(invited, "/warehouse/shared", { as: STRANGER }),
        statusOf(invited, "/warehouse"),
        statusOf(other, "/warehouse/shared"),
      ]);

      expect(hidden).toStrictEqual([404, 404, 404]);

      await call(other, "/warehouse/shared", {
        as: STRANGER,
        body: "other",
        method: "PUT",
      });

      const fromInvited = await call(invited, "/warehouse/shared", {
        as: VIEWER,
      });

      expect(valueOf(fromInvited)).toBe("invited");
    });

    it("キーの形・値の大きさ・加算の本文を確かめる", async () => {
      const site = await seedSite("private");

      const statuses = await Promise.all([
        statusOf(site, "/warehouse/has%20space", {
          as: OWNER,
          body: 1,
          method: "PUT",
        }),
        statusOf(site, "/warehouse/big", {
          as: OWNER,
          body: "x".repeat(130 * 1024),
          method: "PUT",
        }),
        statusOf(site, "/warehouse/n/increment", {
          as: OWNER,
          body: { by: "1" },
          method: "POST",
        }),
      ]);

      expect(statuses).toStrictEqual([400, 413, 400]);
    });
  });

  describe("WebSocket のルーム", () => {
    it("参加すると自分と他の参加者が届き、他の参加者には join が届く", async () => {
      const site = await seedSite("invited", {
        [EDITOR]: "editor",
        [VIEWER]: "viewer",
      });

      await worker.sql([
        {
          params: [site, VIEWER, "ビューア", new Date().toISOString()],
          sql: "INSERT INTO profiles (site, email, display_name, updated_at) VALUES (?, ?, ?, ?)",
        },
      ]);

      const alice = await enter(site, "lobby", VIEWER);
      const bob = await enter(site, "lobby", EDITOR);
      const joined = await alice.client.next(Join);

      expect(alice.welcome).toMatchObject({
        canSend: true,
        peers: [],
        self: { displayName: "ビューア", email: VIEWER },
      });
      // invited のサイトでは参加者どうしのメールアドレスが見える。
      expect(bob.welcome.peers).toStrictEqual([alice.welcome.self]);
      expect(joined.peer).toStrictEqual(bob.welcome.self);

      await alice.client.close();
      await bob.client.close();
    });

    it("メッセージは送り主を付けて届き、to で宛先を絞れ、抜けると leave が届く", async () => {
      const site = await seedSite("invited", {
        [EDITOR]: "editor",
        [VIEWER]: "viewer",
      });

      const alice = await enter(site, "lobby", VIEWER);
      const bob = await enter(site, "lobby", EDITOR);

      await alice.client.next(Join);

      alice.client.send({ data: { x: 10, y: 20 }, type: "message" });

      const received = await bob.client.next(Message);

      expect(received).toStrictEqual({
        data: { x: 10, y: 20 },
        from: alice.welcome.self,
        type: "message",
      });

      bob.client.send({
        data: "hi alice",
        to: alice.welcome.self.id,
        type: "message",
      });

      const direct = await alice.client.next(Message);

      expect(direct.data).toBe("hi alice");

      // ping は Durable Object を起こさずに返る。
      alice.client.send({ type: "ping" });
      await alice.client.next(Pong);

      await bob.client.close();

      const left = await alice.client.next(Leave);

      expect(left.peer.id).toBe(bob.welcome.self.id);

      await alice.client.close();
    });

    it("public のサイトは匿名でも参加して受け取れるが、送れない。他人のメールアドレスは見えない", async () => {
      const site = await seedSite("public");

      const member = await enter(site, "cursor", VIEWER);
      const anonymous = await enter(site, "cursor");

      await member.client.next(Join);
      member.client.send({ data: "hello", type: "message" });

      const received = await anonymous.client.next(Message);

      expect({
        canSend: anonymous.welcome.canSend,
        fromEmail: received.from.email,
        peerEmails: anonymous.welcome.peers.map((peer) => peer.email),
        selfEmail: anonymous.welcome.self.email,
      }).toStrictEqual({
        canSend: false,
        fromEmail: null,
        peerEmails: [null],
        selfEmail: null,
      });
      // 自分のメールアドレスは見える。
      expect(member.welcome.self.email).toBe(VIEWER);

      anonymous.client.send({ data: "spam", type: "message" });

      const readOnly = await anonymous.client.next(ErrorMessage);

      anonymous.client.sendText("not json");

      const bad = await anonymous.client.next(ErrorMessage);

      expect([readOnly.error, bad.error]).toStrictEqual([
        "ReadOnly",
        "BadMessage",
      ]);

      await anonymous.client.close();
      await member.client.close();
    });

    it("招待されていない人・匿名・別オリジンからは繋がらない", async () => {
      const site = await seedSite("invited", { [VIEWER]: "viewer" });

      const results = await Promise.all([
        canConnect(site, "/rooms/lobby", STRANGER),
        canConnect(site, "/rooms/lobby"),
        canConnect(
          site,
          "/rooms/lobby",
          VIEWER,
          `https://evil.${TEST_BASE_DOMAIN}`
        ),
        canConnect(site, "/rooms/lobby", VIEWER),
      ]);

      expect(results).toStrictEqual([false, false, false, true]);
    });

    it("1 人が 1 ルームに張れる接続には上限があり、超えると理由を送って閉じる", async () => {
      const site = await seedSite("public");

      const tabs = await Promise.all(
        Array.from(
          { length: 10 },
          async () => await enter(site, "busy", VIEWER)
        )
      );

      const extra = await connect(site, "/rooms/busy", VIEWER);
      const rejected = await extra.next(ErrorMessage);
      // 別の人は入れる。
      const other = await enter(site, "busy", EDITOR);

      expect({
        error: rejected.error,
        otherPeers: other.welcome.peers.length,
      }).toStrictEqual({ error: "TooManyConnections", otherPeers: 10 });

      await Promise.all(
        [...tabs, other].map(async ({ client }) => {
          await client.close();
        })
      );
    });

    it("サイトが違えば同じ名前のルームでも混ざらない", async () => {
      const first = await seedSite("public");
      const second = await seedSite("public");

      const a = await enter(first, "lobby", VIEWER);
      const b = await enter(second, "lobby", EDITOR);

      expect(b.welcome.peers).toStrictEqual([]);

      a.client.send({ data: "only first", type: "message" });
      b.client.send({ type: "ping" });

      // b に届くのは自分の pong だけ（a のメッセージは来ない）。
      await expect(b.client.next(Pong)).resolves.toStrictEqual({
        type: "pong",
      });

      await a.client.close();
      await b.client.close();
    });

    it("任意のルーム名を次々に開いても 1 閲覧者のアクティブ上限で 429 になり、閉じれば新しいルームを開ける", async () => {
      const site = await seedSite("public");

      const openAsIp = (room: string, ip: string) => {
        const headers = new Headers({
          "cf-connecting-ip": ip,
          origin: `https://${site}.${TEST_BASE_DOMAIN}`,
          "x-test-host": `${site}.${TEST_BASE_DOMAIN}`,
        });

        const query = new URLSearchParams({
          __headers: JSON.stringify(Object.fromEntries(headers)),
        });

        return openClient(
          `${worker.origin.replace(/^http/u, "ws")}/_yoyou/api/rooms/${room}?${query.toString()}`
        );
      };

      const opened = await Promise.all(
        Array.from({ length: MAX_ROOMS_PER_VIEWER }, async (_, index) => {
          const client = openAsIp(`arbitrary-${index}`, "198.51.100.11");

          await client.next(Welcome);

          return client;
        })
      );

      // 上限を超えた別ルーム名は Room DO を起動する前に 429 と Retry-After で拒否される。
      const blockedQuery = new URLSearchParams({
        __headers: JSON.stringify({
          "cf-connecting-ip": "198.51.100.11",
          origin: `https://${site}.${TEST_BASE_DOMAIN}`,
          upgrade: "websocket",
          "x-test-host": `${site}.${TEST_BASE_DOMAIN}`,
        }),
      });

      const blocked = await fetch(
        `${worker.origin}/_yoyou/api/rooms/arbitrary-overflow?${blockedQuery.toString()}`
      );

      await blocked.body?.cancel();

      const blockedWs = openAsIp("arbitrary-overflow", "198.51.100.11");
      const blockedWsOpened = await blockedWs.opened;

      // 別の IP の閲覧者は同じ新しいルームを開ける。
      const otherIp = openAsIp("arbitrary-overflow", "198.51.100.22");
      const otherWelcome = await otherIp.next(Welcome);

      // 1 ルーム閉じればスロットが解放され、元の IP も新しいルームを開ける。
      await opened[0]?.close();

      const waitSlotRelease = async (attempts: number): Promise<Client> => {
        const next = openAsIp("arbitrary-after-close", "198.51.100.11");

        if (await next.opened) {
          return next;
        }

        if (attempts <= 1) {
          return next;
        }

        await delay(100);

        return await waitSlotRelease(attempts - 1);
      };

      const reopened = await waitSlotRelease(10);
      const reopenedOk = await reopened.opened;

      expect({
        blockedRetryAfter: Number(blocked.headers.get("retry-after")) > 0,
        blockedStatus: blocked.status,
        blockedWsOpened,
        otherJoined: otherWelcome.type === "welcome",
        reopenedOk,
      }).toStrictEqual({
        blockedRetryAfter: true,
        blockedStatus: 429,
        blockedWsOpened: false,
        otherJoined: true,
        reopenedOk: true,
      });

      await Promise.all(
        [...opened.slice(1), otherIp, ...(reopenedOk ? [reopened] : [])].map(
          async (client) => {
            await client.close();
          }
        )
      );
    });

    it(
      "アイドル状態のルーム接続も期限（expiresAt）が来ると Durable Object の alarm で 4001 で閉じられる",
      async () => {
        const site = await seedSite("public");

        const shortLivedQuery = new URLSearchParams({
          __attachment: JSON.stringify({
            canSend: false,
            expiresAt: Date.now() + 300,
            incarnation: new Date().toISOString(),
            kind: "room",
            peer: { displayName: null, email: null, id: "alarm-peer" },
            showEmails: false,
            site,
            viewer: "ip:198.51.100.55",
          }),
        });

        const idle = openClient(
          `${worker.origin.replace(/^http/u, "ws")}/__test/room/room/${site}/idle-alarm?${shortLivedQuery.toString()}`
        );

        await idle.next(Welcome);

        // メッセージも別ピアの参加も無いまま、alarm によって能動的に 4001 で閉じられる。
        await expect(idle.closedCode).resolves.toBe(4001);
      },
      CLOSE_HANDSHAKE_TIMEOUT
    );
  });

  describe("Database の変更通知", () => {
    it("コレクションを購読すると create / update / delete が届く", async () => {
      const site = await seedSite("invited", { [VIEWER]: "viewer" });
      const subscriber = await connect(site, "/db/posts", VIEWER);

      await subscriber.next(Ready);

      const id = await createPost(site);
      const created = await subscriber.next(DocumentEvent);

      await call(site, `/db/posts/${id}`, {
        as: OWNER,
        body: { votes: 1 },
        method: "PATCH",
      });

      const updated = await subscriber.next(DocumentEvent);

      await call(site, `/db/posts/${id}`, { as: OWNER, method: "DELETE" });

      const deleted = await subscriber.next(DeleteEvent);

      expect(created).toMatchObject({
        collection: "posts",
        document: { data: { title: "hello" }, id },
        type: "create",
      });
      expect(updated).toMatchObject({
        document: { data: { title: "hello", votes: 1 }, id },
        type: "update",
      });
      expect(deleted).toMatchObject({
        collection: "posts",
        id,
        type: "delete",
      });

      await subscriber.close();
    });

    it("PUT は新しい ID なら create、既存の置き換えなら update", async () => {
      const site = await seedSite("private");
      const subscriber = await connect(site, "/db/posts", OWNER);

      await subscriber.next(Ready);

      await call(site, "/db/posts/fixed", {
        as: OWNER,
        body: { n: 1 },
        method: "PUT",
      });

      const created = await subscriber.next(DocumentEvent);

      await call(site, "/db/posts/fixed", {
        as: OWNER,
        body: { n: 2 },
        method: "PUT",
      });

      const replaced = await subscriber.next(DocumentEvent);

      expect([created.type, replaced.type]).toStrictEqual(["create", "update"]);

      await subscriber.close();
    });

    it("別のコレクションの変更は届かず、購読側からは送れない", async () => {
      const site = await seedSite("private");
      const subscriber = await connect(site, "/db/posts", OWNER);

      await subscriber.next(Ready);

      await call(site, "/db/other", {
        as: OWNER,
        body: { x: 1 },
        method: "POST",
      });

      subscriber.send({ data: 1, type: "message" });

      // 届くのは自分の送信へのエラーだけ（other の変更は来ない）。
      const error = await subscriber.next(ErrorMessage);

      expect(error.error).toBe("ReadOnly");

      await subscriber.close();
    });

    it("購読もサイトの公開範囲で判定する", async () => {
      const site = await seedSite("private");

      const results = await Promise.all([
        canConnect(site, "/db/posts", VIEWER),
        canConnect(site, "/db/posts"),
        canConnect(site, "/db/posts", OWNER),
      ]);

      expect(results).toStrictEqual([false, false, true]);
    });
  });
  describe("サイトの削除と作り直し", () => {
    it("サイトを消して同じ名前で作り直すと、前の Warehouse の中身は残らない", async () => {
      const token = await adminToken();
      const site = await seedSite("private");

      await putVote(site, 12);

      await expect(
        manage(token, "DELETE", `/v1/sites/${site}`)
      ).resolves.toStrictEqual({
        body: {
          deleted: true,
          removedObjects: 0,
          site,
          warehouseCleared: true,
        },
        status: 200,
      });
      // 消したサイトの API は無いサイトと同じ 404。
      await expect(statusOf(site, "/warehouse", { as: OWNER })).resolves.toBe(
        404
      );

      await expect(
        manage(token, "POST", "/v1/sites", { name: site })
      ).resolves.toMatchObject({ status: 201 });
      await expect(
        call(site, "/warehouse", { as: OWNER })
      ).resolves.toStrictEqual({
        body: { cursor: null, entries: [] },
        status: 200,
      });
      await expect(
        statusOf(site, "/warehouse/votes:pizza", { as: OWNER })
      ).resolves.toBe(404);
    });

    it("削除は Durable Object の中身そのものを消す（同じ代の行を戻しても残っていない）", async () => {
      const token = await adminToken();
      const site = await seedSite("private");

      await putVote(site, 3);

      const createdAt = await createdAtOf(site, token);

      await manage(token, "DELETE", `/v1/sites/${site}`);
      // 作成日時まで同じサイトの行を戻す（代の比較では区別できない状態）。
      await worker.sql([
        {
          params: [site, OWNER, createdAt, createdAt],
          sql: `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
                VALUES (?, 'private', ?, ?, ?)`,
        },
      ]);

      await expect(
        call(site, "/warehouse", { as: OWNER })
      ).resolves.toMatchObject({ body: { entries: [] }, status: 200 });
    });

    it("消さずに代だけ変わっても（clear が届かなかった場合）、新しい代は前の中身を見ない", async () => {
      const site = await seedSite("private");

      await putVote(site, 5);
      await worker.sql([
        {
          params: [new Date(Date.now() + 1000).toISOString(), site],
          sql: "UPDATE sites SET created_at = ? WHERE name = ?",
        },
      ]);

      await expect(
        call(site, "/warehouse", { as: OWNER })
      ).resolves.toMatchObject({ body: { entries: [] }, status: 200 });
    });

    it(
      "作り直したサイトのルームから、前のサイトの接続は閉じて外す",
      async () => {
        const site = await seedSite("private");
        const before = await enter(site, "lobby", OWNER);

        await worker.sql([
          {
            params: [new Date(Date.now() + 1000).toISOString(), site],
            sql: "UPDATE sites SET created_at = ? WHERE name = ?",
          },
        ]);

        const after = await enter(site, "lobby", OWNER);

        expect(after.welcome.peers).toStrictEqual([]);
        // 前の接続は寿命切れと同じ 4001 で閉じる（ページは繋ぎ直し、閲覧者を確かめ直す）。
        // ローカルの dev サーバーは閉じる手続きの完了に 10 秒ほどかかるので、待ち時間を延ばす。
        await expect(before.client.closedCode).resolves.toBe(4001);

        await after.client.close();
      },
      CLOSE_HANDSHAKE_TIMEOUT
    );

    it(
      "incarnation を持たないレガシー接続は、再作成後のルームで peer リスト構築前に閉じられる",
      async () => {
        const site = await seedSite("private");

        const legacyAttachment = {
          canSend: true,
          expiresAt: Date.now() + 60 * 60 * 1000,
          kind: "room",
          peer: { displayName: "LEGACY", email: STRANGER, id: "legacy-peer" },
          showEmails: true,
          viewer: `email:${STRANGER}`,
        };

        const legacyQuery = new URLSearchParams({
          __attachment: JSON.stringify(legacyAttachment),
        });

        const legacy = openClient(
          `${worker.origin.replace(/^http/u, "ws")}/__test/room/room/${site}/lobby?${legacyQuery.toString()}`
        );

        await legacy.next(Welcome);

        await worker.sql([
          {
            params: [new Date(Date.now() + 1000).toISOString(), site],
            sql: "UPDATE sites SET created_at = ? WHERE name = ?",
          },
        ]);

        const after = await enter(site, "lobby", OWNER);

        expect(after.welcome.peers).toStrictEqual([]);
        await expect(legacy.closedCode).resolves.toBe(4001);

        await after.client.close();
      },
      CLOSE_HANDSHAKE_TIMEOUT
    );

    it(
      "incarnation を持たないレガシー db 購読接続は、再作成後の書き込み通知を受け取らず閉じられる",
      async () => {
        const site = await seedSite("private");

        const legacyAttachment = {
          canSend: false,
          expiresAt: Date.now() + 60 * 60 * 1000,
          kind: "db",
          peer: { displayName: null, email: STRANGER, id: "legacy-sub" },
          showEmails: true,
          viewer: `email:${STRANGER}`,
        };

        const legacyQuery = new URLSearchParams({
          __attachment: JSON.stringify(legacyAttachment),
        });

        const legacy = openClient(
          `${worker.origin.replace(/^http/u, "ws")}/__test/room/db/${site}/posts?${legacyQuery.toString()}`
        );

        await legacy.next(Ready);

        // サイトを再作成し、新サイトに購読登録がある状態を作る。
        const newIncarnation = new Date(Date.now() + 1000).toISOString();
        const subExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();

        await worker.sql([
          {
            params: [newIncarnation, site],
            sql: "UPDATE sites SET created_at = ? WHERE name = ?",
          },
          {
            params: [site, subExpiry],
            sql: `INSERT INTO db_subscriptions (site, collection, expires_at)
                  VALUES (?, 'posts', ?)
                  ON CONFLICT (site, collection) DO UPDATE SET expires_at = excluded.expires_at`,
          },
        ]);

        await write(site, "POST", "/db/posts", { secret: "new-tenant" });

        await expect(legacy.closedCode).resolves.toBe(4001);
      },
      CLOSE_HANDSHAKE_TIMEOUT
    );

    it(
      "現在の incarnation の接続があるルームへのレガシー接続（incarnation なし）の再接続は 4001 で拒まれる",
      async () => {
        const site = await seedSite("private");
        const current = await enter(site, "lobby", OWNER);

        const legacyQuery = new URLSearchParams({
          __attachment: JSON.stringify({
            canSend: true,
            expiresAt: Date.now() + 60 * 60 * 1000,
            kind: "room",
            peer: { displayName: "LEGACY", email: STRANGER, id: "legacy-late" },
            showEmails: true,
            viewer: `email:${STRANGER}`,
          }),
        });

        const late = openClient(
          `${worker.origin.replace(/^http/u, "ws")}/__test/room/room/${site}/lobby?${legacyQuery.toString()}`
        );

        await expect(late.closedCode).resolves.toBe(4001);

        // 新サイトのクライアントにはレガシーの join も leave も届かない（ping に pong が返るだけ）。
        current.client.send({ type: "ping" });
        await expect(current.client.next(Pong)).resolves.toStrictEqual({
          type: "pong",
        });

        await current.client.close();
      },
      CLOSE_HANDSHAKE_TIMEOUT
    );
  });

  describe("Database の購読の絞り込み", () => {
    it("?where= の条件に当たる文書の変更だけが届く（削除は消える前の文書で判定する）", async () => {
      const site = await seedSite("private");

      const filtered = await connect(
        site,
        where([{ field: "status", op: "eq", value: "published" }]),
        OWNER
      );

      await filtered.next(Ready);

      await write(site, "PUT", "/db/posts/draft", { status: "draft" });
      await write(site, "PUT", "/db/posts/pub", { status: "published" });
      await write(site, "PATCH", "/db/posts/draft", { title: "x" });
      await write(site, "PATCH", "/db/posts/pub", { votes: 1 });
      await write(site, "DELETE", "/db/posts/draft");
      await write(site, "DELETE", "/db/posts/pub");

      await expect(filtered.next(DocumentEvent)).resolves.toMatchObject({
        document: { id: "pub" },
        type: "create",
      });
      await expect(filtered.next(DocumentEvent)).resolves.toMatchObject({
        document: { data: { votes: 1 }, id: "pub" },
        type: "update",
      });
      await expect(filtered.next(DeleteEvent)).resolves.toMatchObject({
        id: "pub",
        type: "delete",
      });

      await filtered.close();
    });

    it("in と入れ子のフィールド、null（フィールドが無い文書にも当たる）で絞れる", async () => {
      const site = await seedSite("private");

      const filtered = await connect(
        site,
        where([
          { field: "author.team", op: "in", value: ["a", "b"] },
          { field: "archived", op: "eq", value: null },
        ]),
        OWNER
      );

      await filtered.next(Ready);

      await write(site, "PUT", "/db/posts/c", { author: { team: "c" } });
      await write(site, "PUT", "/db/posts/old", {
        archived: true,
        author: { team: "a" },
      });
      await write(site, "PUT", "/db/posts/hit", { author: { team: "b" } });

      await expect(filtered.next(DocumentEvent)).resolves.toMatchObject({
        document: { id: "hit" },
      });

      await filtered.close();
    });

    it("条件の形が不正なら繋がらない（400）", async () => {
      const site = await seedSite("private");

      const results = await Promise.all([
        canConnect(
          site,
          where([{ field: "status", op: "gt", value: 1 }]),
          OWNER
        ),
        canConnect(site, where([]), OWNER),
        canConnect(site, "/db/posts?where=not-json", OWNER),
        canConnect(site, where([{ field: "1bad", op: "eq", value: 1 }]), OWNER),
        // 接続に付けて保存できる大きさを超える条件。
        canConnect(
          site,
          where([
            {
              field: "a",
              op: "in",
              value: Array.from({ length: 30 }, () => "x".repeat(200)),
            },
          ]),
          OWNER
        ),
      ]);

      expect(results).toStrictEqual([false, false, false, false, false]);
    });
  });
});
