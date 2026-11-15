/**
 * WebSocket: Database の購読とルーム。偽の WebSocket と偽のタイマーで、メッセージの振り分け・ping・
 * 繋ぎ直し（指数バックオフ・寿命切れ・満員・繋がらないときの確かめ）と解除を確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SubscriptionCondition } from "./db.ts";
import type { YoyouError } from "./errors.ts";
import { parseJson, trusted } from "./json.ts";
import type { Peer, Welcome } from "./rooms.ts";
import {
  bodyJson,
  createTestClient,
  errorResponse,
  FakeSocket,
  jsonResponse,
} from "./testing/fakes.ts";

const DOC = {
  createdAt: "2026-11-15T05:00:00.000Z",
  data: { title: "Hello" },
  id: "abc",
  updatedAt: "2026-11-15T05:00:00.000Z",
};

const ALICE = { displayName: "A", email: "a@example.test", id: "p1" };
const BOB = { displayName: "B", email: null, id: "p2" };

/** 偽のタイマーを進め、probe の fetch など待っている Promise も片付ける。 */
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

const socketCount = () => FakeSocket.instances.length;

const errorSummary = (error: YoyouError) => [error.status, error.code];

describe("WebSocket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 待ち時間の揺らぎを無くす（いつも最大の待ち時間で繋ぎ直す）。
    vi.spyOn(Math, "random").mockReturnValue(0);
    FakeSocket.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("db.subscribe", () => {
    it("同一オリジンの wss で開き、where は JSON を URL エンコードして付ける", () => {
      const { client } = createTestClient();
      const where = [{ field: "status", op: "eq", value: "open" }] as const;

      client.db.collection("posts").subscribe({}, { where });

      expect(FakeSocket.latest().url).toBe(
        `wss://lunch.example.test/_yoyou/api/db/posts?where=${encodeURIComponent(JSON.stringify(where))}`
      );
    });

    it("http のページなら ws で開く", () => {
      const { client } = createTestClient("http://lunch.localhost:8787/");

      client.db.collection("posts").subscribe({});

      expect(FakeSocket.latest().url).toBe(
        "ws://lunch.localhost:8787/_yoyou/api/db/posts"
      );
    });

    it("ready / create / update / delete / error をそれぞれの handler に渡し、pong や壊れたものは捨てる", () => {
      const { client } = createTestClient();
      const calls: unknown[] = [];

      client.db.collection("posts").subscribe({
        onCreate: (document) => {
          calls.push(["create", document]);
        },
        onDelete: (deleted) => {
          calls.push(["delete", deleted.id, deleted.deletedAt]);
        },
        onError: (error) => {
          calls.push(["error", error.code, error.message]);
        },
        onReady: () => {
          calls.push(["ready"]);
        },
        onUpdate: (document) => {
          calls.push(["update", document.id]);
        },
      });

      FakeSocket.latest()
        .open()
        .receive({ type: "ready" })
        .receive({ collection: "posts", document: DOC, type: "create" })
        .receive({ collection: "posts", document: DOC, type: "update" })
        .receive({
          collection: "posts",
          deletedAt: "2026-11-15T06:00:00.000Z",
          id: "abc",
          type: "delete",
        })
        .receive({ error: "BadMessage", message: "形が違う", type: "error" })
        .receive({ type: "pong" })
        .receiveText("not json")
        .receive({ type: "unknown" });

      expect(calls).toStrictEqual([
        ["ready"],
        ["create", DOC],
        ["update", "abc"],
        ["delete", "abc", "2026-11-15T06:00:00.000Z"],
        ["error", "BadMessage", "形が違う"],
      ]);
    });

    it("開いている間は 30 秒ごとに ping を送る", async () => {
      const { client } = createTestClient();

      client.db.collection("posts").subscribe({});

      const socket = FakeSocket.latest().open();

      await advance(30_000);
      expect(socket.sent).toStrictEqual(['{"type":"ping"}']);

      await advance(60_000);
      expect(socket.sent).toHaveLength(3);
    });

    it("切れたら onDisconnect のあと 1 秒・2 秒…と待ち時間を倍にして繋ぎ直す", async () => {
      const { client } = createTestClient();
      const onDisconnect = vi.fn<() => void>();
      const counts: number[] = [];

      client.db.collection("posts").subscribe({ onDisconnect });
      FakeSocket.latest().open().drop(1006);

      await advance(999);
      counts.push(socketCount());
      await advance(1);
      counts.push(socketCount());
      FakeSocket.latest().open().drop(1006);
      await advance(1999);
      counts.push(socketCount());
      await advance(1);
      counts.push(socketCount());

      expect(counts).toStrictEqual([1, 2, 2, 3]);
      expect(onDisconnect).toHaveBeenCalledTimes(2);
    });

    it("受け入れられたら（ready）待ち時間を 1 秒に戻す", async () => {
      const { client } = createTestClient();

      client.db.collection("posts").subscribe({});
      FakeSocket.latest().open().drop(1006);
      await advance(1000);
      FakeSocket.latest().open().drop(1006);
      await advance(2000);
      FakeSocket.latest().open().receive({ type: "ready" }).drop(1006);
      await advance(1000);

      expect(socketCount()).toBe(4);
    });

    it("寿命切れ（close 4001）でも繋ぎ直す", async () => {
      const { client } = createTestClient();

      client.db.collection("posts").subscribe({});
      FakeSocket.latest().open().receive({ type: "ready" }).drop(4001);
      await advance(1000);

      expect(socketCount()).toBe(2);
    });

    it("解除したら閉じて、もう繋ぎ直さない", async () => {
      const { client } = createTestClient();
      const unsubscribe = client.db.collection("posts").subscribe({});
      const socket = FakeSocket.latest().open();

      unsubscribe();
      socket.drop(1000);
      await advance(120_000);

      expect(socket.closedWith).toBe(1000);
      expect(socket.sent).toStrictEqual([]);
      expect(socketCount()).toBe(1);
    });

    it("繋がる前に切れたら同じ条件で検索して確かめ、404 なら onError で諦める", async () => {
      const { client, fetch } = createTestClient();
      const errors: YoyouError[] = [];
      const where = [{ field: "tag", op: "in", value: ["a"] }] as const;

      fetch.respond(errorResponse(404, "NotFound"));
      client.db.collection("posts").subscribe(
        {
          onError: (error) => {
            errors.push(error);
          },
        },
        { where }
      );
      FakeSocket.latest().drop(1006);
      await advance(120_000);

      expect(fetch.last()).toMatchObject({
        method: "POST",
        url: "/_yoyou/api/db/posts/query",
      });
      expect(bodyJson(fetch.last())).toStrictEqual({ limit: 1, where });
      expect(errors.map(errorSummary)).toStrictEqual([[404, "NotFound"]]);
      expect(socketCount()).toBe(1);
    });

    it("確かめている間に解除したら、確かめた結果が 404 でも onError を呼ばない", async () => {
      const { client, fetch } = createTestClient();
      const errors: YoyouError[] = [];
      const stops: (() => void)[] = [];

      // 確かめの検索が返る前に解除される（検索を受けたところで解除してから 404 を返す）。
      fetch.respond(() => {
        for (const stop of stops) {
          stop();
        }

        return errorResponse(404, "NotFound");
      });

      stops.push(
        client.db.collection("posts").subscribe({
          onError: (error) => {
            errors.push(error);
          },
        })
      );

      FakeSocket.latest().drop(1006);
      await advance(120_000);

      expect(fetch.requests).toHaveLength(1);
      expect(errors).toStrictEqual([]);
      expect(socketCount()).toBe(1);
    });

    it("API の受けない購読の条件は、繋ぐ前にその場で YoyouError（400）", () => {
      const { client } = createTestClient();
      const posts = client.db.collection("posts");
      const condition = { field: "n", op: "eq", value: 1 } as const;

      const subscribeWith = (where: readonly SubscriptionCondition[]) => () =>
        posts.subscribe({}, { where });

      // 型の付かない JS からは eq / in 以外の op も渡せる。
      const notEq = trusted<readonly SubscriptionCondition[]>(
        parseJson('[{ "field": "n", "op": "ne", "value": 1 }]')
      );

      expect(subscribeWith(notEq)).toThrow(
        expect.objectContaining({ code: "BadRequest", status: 400 })
      );
      expect(
        subscribeWith(Array.from({ length: 11 }, () => condition))
      ).toThrow(expect.objectContaining({ status: 400 }));
      expect(
        subscribeWith([{ field: "n", op: "in", value: ["x".repeat(4096)] }])
      ).toThrow(expect.objectContaining({ status: 400 }));
      expect(socketCount()).toBe(0);
    });

    it("空の条件は条件なしと同じ（?where を付けない）", () => {
      const { client } = createTestClient();

      client.db.collection("posts").subscribe({}, { where: [] });

      expect(FakeSocket.latest().url).toBe(
        "wss://lunch.example.test/_yoyou/api/db/posts"
      );
    });

    it("確かめて 429 なら Retry-After だけ待って繋ぎ直す", async () => {
      const { client, fetch } = createTestClient();

      fetch.respond(
        errorResponse(429, "TooManyRequests", "多い", { "retry-after": "10" })
      );
      client.db.collection("posts").subscribe({});
      FakeSocket.latest().drop(1006);

      await advance(9999);
      expect(socketCount()).toBe(1);
      await advance(1);
      expect(socketCount()).toBe(2);
    });

    it("確かめて読めるか、通信の失敗なら、待って繋ぎ直す", async () => {
      const { client, fetch } = createTestClient();

      fetch
        .respond(jsonResponse({ documents: [], hasMore: false }))
        .respond(() => {
          throw new TypeError("offline");
        });
      client.db.collection("posts").subscribe({});

      FakeSocket.latest().drop(1006);
      await advance(1000);
      expect(socketCount()).toBe(2);

      FakeSocket.latest().drop(1006);
      await advance(2000);
      expect(socketCount()).toBe(3);
    });
  });

  describe("rooms.join", () => {
    it("welcome / join / leave で参加者を保ち、message を onMessage に渡す", () => {
      const { client } = createTestClient();
      const events: unknown[] = [];

      const room = client.rooms.join<{ x: number }>("lobby", {
        onJoin: (peer: Peer) => {
          events.push(["join", peer.id]);
        },
        onLeave: (peer) => {
          events.push(["leave", peer.id]);
        },
        onMessage: (data, from) => {
          events.push(["message", data, from.id]);
        },
        onWelcome: (welcome: Welcome) => {
          events.push(["welcome", welcome]);
        },
      });

      FakeSocket.latest()
        .open()
        .receive({ canSend: true, peers: [BOB], self: ALICE, type: "welcome" })
        .receive({ peer: { ...BOB, id: "p3" }, type: "join" })
        .receive({ data: { x: 1 }, from: BOB, type: "message" })
        .receive({ peer: BOB, type: "leave" });

      expect(FakeSocket.latest().url).toBe(
        "wss://lunch.example.test/_yoyou/api/rooms/lobby"
      );
      expect(events).toStrictEqual([
        ["welcome", { canSend: true, peers: [BOB], self: ALICE }],
        ["join", "p3"],
        ["message", { x: 1 }, "p2"],
        ["leave", "p2"],
      ]);
      expect(room).toMatchObject({
        canSend: true,
        connected: true,
        name: "lobby",
        peers: [{ ...BOB, id: "p3" }],
        self: ALICE,
      });
    });

    it("send は全員へ、sendTo は 1 人へ。繋がる前は送らずに false", () => {
      const { client } = createTestClient();
      const room = client.rooms.join("lobby");
      const before = room.send({ x: 1 });
      const socket = FakeSocket.latest().open();

      expect([
        before,
        room.send({ x: 1 }),
        room.sendTo("p2", "hi"),
      ]).toStrictEqual([false, true, true]);
      expect(socket.sent.map((text) => parseJson(text))).toStrictEqual([
        { data: { x: 1 }, type: "message" },
        { data: "hi", to: "p2", type: "message" },
      ]);
    });

    it("満員（RoomFull のあと close 1013）なら onError で知らせ、繋ぎ直さない", async () => {
      const { client } = createTestClient();
      const errors: YoyouError[] = [];
      const onDisconnect = vi.fn<() => void>();

      const room = client.rooms.join("lobby", {
        onDisconnect,
        onError: (error) => {
          errors.push(error);
        },
      });

      FakeSocket.latest()
        .open()
        .receive({
          error: "RoomFull",
          message: "ルームの参加者が上限に達しています",
          type: "error",
        })
        .drop(1013);
      await advance(120_000);

      expect(errors.map(errorSummary)).toStrictEqual([[0, "RoomFull"]]);
      expect(onDisconnect).toHaveBeenCalledOnce();
      expect(socketCount()).toBe(1);
      expect(room.connected).toBeFalsy();
    });

    it("切れたら繋ぎ直し、close() のあとは繋ぎ直さない", async () => {
      const { client } = createTestClient();
      const room = client.rooms.join("lobby");

      FakeSocket.latest()
        .open()
        .receive({ canSend: false, peers: [], self: ALICE, type: "welcome" })
        .drop(4001);
      const connectedAfterDrop = room.connected;
      await advance(1000);
      const countAfterRetry = socketCount();

      room.close();
      await advance(120_000);

      expect([connectedAfterDrop, countAfterRetry]).toStrictEqual([false, 2]);
      expect(FakeSocket.latest().closedWith).toBe(1000);
      expect(socketCount()).toBe(2);
    });

    it("繋がらなければ WebSocket でない GET で確かめる（400 は読める、404 は諦める）", async () => {
      const { client, fetch } = createTestClient();
      const errors: YoyouError[] = [];

      fetch
        .respond(errorResponse(400, "BadRequest"))
        .respond(errorResponse(404, "NotFound"));
      client.rooms.join("lobby", {
        onError: (error) => {
          errors.push(error);
        },
      });

      FakeSocket.latest().drop(1006);
      await advance(1000);
      FakeSocket.latest().drop(1006);
      await advance(120_000);

      expect(fetch.requests.map((request) => request.url)).toStrictEqual([
        "/_yoyou/api/rooms/lobby",
        "/_yoyou/api/rooms/lobby",
      ]);
      expect(errors.map(errorSummary)).toStrictEqual([[404, "NotFound"]]);
      expect(socketCount()).toBe(2);
    });

    it("規則に合わないルーム名はその場で YoyouError（400）", () => {
      const { client } = createTestClient();

      expect(() => client.rooms.join("a/b")).toThrow(
        expect.objectContaining({ code: "BadRequest", status: 400 })
      );
      expect(socketCount()).toBe(0);
    });
  });
});
