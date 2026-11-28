import { Effect, Exit, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { extractDelta, extractText, normalizeStream } from "./ai.ts";
import { connectRoom } from "./realtime.ts";
import {
  admit,
  Attachment,
  BURST,
  CLOSE_EXPIRED,
  fullBucket,
  isExpired,
  isStaleConnection,
  isStaleNotice,
  MAX_CONNECTIONS_PER_VIEWER,
  MAX_PEERS,
  MAX_MESSAGE_BYTES,
  newestIncarnation,
  onJoin,
  onLeave,
  onMessage,
  peerFor,
  PONG,
  pruneConnections,
  RATE_PER_SECOND,
  takeToken,
} from "./room-protocol.ts";
import type { AttachmentValue, Bucket, Delivery } from "./room-protocol.ts";
import {
  acquireRoomSlot,
  clearRoomSlots,
  MAX_ROOM_CONNECTIONS_PER_SITE,
  MAX_ROOM_CONNECTIONS_PER_VIEWER,
  MAX_ROOMS_PER_SITE,
  MAX_ROOMS_PER_VIEWER,
  releaseRoomSlots,
} from "./room-registry.ts";
import type { RoomSlot } from "./room-registry.ts";
import type { PlatformContext } from "./viewer.ts";

const member = (
  id: string,
  overrides: Partial<AttachmentValue> = {}
): AttachmentValue => ({
  canSend: true,
  expiresAt: 10_000,
  kind: "room",
  peer: { displayName: id.toUpperCase(), email: `${id}@example.test`, id },
  showEmails: true,
  viewer: `email:${id}@example.test`,
  ...overrides,
});

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Json)
);

const parsed = (deliveries: readonly Delivery[]) =>
  deliveries.map((delivery) => ({
    payload: decodePayload(delivery.payload),
    to: delivery.to,
  }));

const ErrorPayload = Schema.fromJsonString(
  Schema.Struct({ error: Schema.String })
);

/** 本人 1 人に返ったエラーの種類。 */
const errorOf = (deliveries: readonly Delivery[]) =>
  deliveries.map((delivery) => ({
    error: Schema.decodeSync(ErrorPayload)(delivery.payload).error,
    to: delivery.to,
  }));

const directMessage = (to: string) =>
  JSON.stringify({ data: "psst", to, type: "message" });

const streamOf = (chunks: readonly string[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }

      controller.close();
    },
  });

const readAll = async (stream: ReadableStream<Uint8Array>) =>
  await new Response(stream).text();

const alice = member("alice");
const bob = member("bob");
const carol = member("carol");

/** alice が to 宛てに送ったときに届く相手。 */
const targetsOf = (to: string) =>
  onMessage(alice, directMessage(to), [alice, bob, carol]).map(
    (delivery) => delivery.to
  );

describe("ルームの配送", () => {
  it("参加: 本人に welcome、他の参加者に join", () => {
    expect(parsed(onJoin(carol, [alice, bob, carol]))).toStrictEqual([
      {
        payload: {
          canSend: true,
          peers: [alice.peer, bob.peer],
          self: carol.peer,
          type: "welcome",
        },
        to: "carol",
      },
      { payload: { peer: carol.peer, type: "join" }, to: "alice" },
      { payload: { peer: carol.peer, type: "join" }, to: "bob" },
    ]);
  });

  it("showEmails でないなら他人のメールアドレスを隠す（自分のは見せる）", () => {
    const anonymous = member("anon", {
      canSend: false,
      peer: { displayName: null, email: null, id: "anon" },
      showEmails: false,
    });

    const hidden = { ...alice, showEmails: false };

    expect(peerFor(anonymous, hidden)).toStrictEqual({
      displayName: "ALICE",
      email: null,
      id: "alice",
    });
    expect(peerFor(hidden, hidden).email).toBe("alice@example.test");
  });

  it("メッセージは送り主以外に、from をサーバーが付けて届ける", () => {
    const message = JSON.stringify({ data: [1, 2], type: "message" });

    expect(
      parsed(onMessage(alice, message, [alice, bob, carol]))
    ).toStrictEqual([
      {
        payload: { data: [1, 2], from: alice.peer, type: "message" },
        to: "bob",
      },
      {
        payload: { data: [1, 2], from: alice.peer, type: "message" },
        to: "carol",
      },
    ]);
  });

  it("to を付けるとその参加者にだけ届く。いない相手・自分宛ては誰にも届かない", () => {
    expect({
      alice: targetsOf("alice"),
      carol: targetsOf("carol"),
      nobody: targetsOf("nobody"),
    }).toStrictEqual({ alice: [], carol: ["carol"], nobody: [] });
  });

  it("不正な形・バイナリ・大きすぎるもの・送れない人はエラーを本人に返す", () => {
    const send = JSON.stringify({ data: 1, type: "message" });

    const huge = JSON.stringify({
      data: "あ".repeat(MAX_MESSAGE_BYTES / 3 + 1),
      type: "message",
    });

    expect([
      ...errorOf(onMessage(alice, "nope", [alice, bob])),
      ...errorOf(onMessage(alice, JSON.stringify({ type: "other" }), [alice])),
      ...errorOf(onMessage(alice, new ArrayBuffer(4), [alice])),
      ...errorOf(onMessage(alice, huge, [alice, bob])),
      ...errorOf(onMessage({ ...alice, canSend: false }, send, [alice, bob])),
      ...errorOf(onMessage({ ...alice, kind: "db" }, send, [alice, bob])),
    ]).toStrictEqual(
      [
        "BadMessage",
        "BadMessage",
        "BadMessage",
        "TooLarge",
        "ReadOnly",
        "ReadOnly",
      ].map((error) => ({ error, to: "alice" }))
    );
  });

  it("ping には pong を返す（送れない人でも）", () => {
    expect(
      onMessage({ ...alice, canSend: false }, '{ "type": "ping" }', [alice])
    ).toStrictEqual([{ payload: PONG, to: "alice" }]);
  });

  it("退出は残っている参加者に知らせる", () => {
    expect(parsed(onLeave(alice, [bob]))).toStrictEqual([
      { payload: { peer: alice.peer, type: "leave" }, to: "bob" },
    ]);
  });

  it("db のルームは参加も退出も知らせず、本人に ready だけを返す", () => {
    const subscriber = member("sub", { canSend: false, kind: "db" });

    expect({
      join: parsed(onJoin(subscriber, [subscriber, alice])),
      leave: onLeave(subscriber, [alice]),
    }).toStrictEqual({
      join: [{ payload: { type: "ready" }, to: "sub" }],
      leave: [],
    });
  });
});

/** 時刻 0 のまま count 通送る。 */
const drain = (count: number) => {
  let bucket: Bucket = fullBucket(0);
  const results: { ok: boolean; notify: boolean }[] = [];

  for (let index = 0; index < count; index += 1) {
    const taken = takeToken(bucket, 0);

    ({ bucket } = taken);
    results.push({ notify: taken.notify, ok: taken.ok });
  }

  return { bucket, results };
};

/** 同じ閲覧者が count 本の接続を張っている。 */
const tabs = (viewer: string, count: number) =>
  Array.from({ length: count }, (_, index) =>
    member(`${viewer}-${index}`, { viewer })
  );

describe("参加の可否と接続の寿命", () => {
  it("1 人の接続数とルームの参加者数に上限がある", () => {
    const crowd = tabs("ip:1.2.3.4", MAX_PEERS.room);

    expect({
      full: admit(member("x"), crowd),
      ok: admit(
        member("x"),
        tabs("ip:1.2.3.4", MAX_CONNECTIONS_PER_VIEWER - 1)
      ),
      sameViewer: admit(
        member("x", { viewer: "ip:1.2.3.4" }),
        tabs("ip:1.2.3.4", MAX_CONNECTIONS_PER_VIEWER)
      ),
    }).toStrictEqual({
      full: "RoomFull",
      ok: null,
      sameViewer: "TooManyConnections",
    });
  });

  it("db のルームは別々の閲覧者なら 100 人を超えても入れる", () => {
    const crowd = Array.from({ length: MAX_PEERS.room }, (_, index) =>
      member(`p${index}`, { kind: "db" })
    );

    expect(admit(member("late", { kind: "db" }), crowd)).toBeNull();
  });

  it("寿命の時刻を過ぎた接続は期限切れ", () => {
    expect([
      isExpired(member("a"), 9999),
      isExpired(member("a"), 10_000),
    ]).toStrictEqual([false, true]);
  });

  it("現在の incarnation が判明しているときは、incarnation を持たないレガシー接続も stale として扱う", () => {
    const legacy = member("legacy");
    const old = member("old", { incarnation: "2026-01-01T00:00:00.000Z" });
    const current = member("cur", { incarnation: "2026-01-02T00:00:00.000Z" });
    const newest = newestIncarnation([legacy, old, current]);

    expect(newest).toBe("2026-01-02T00:00:00.000Z");
    expect([
      isStaleConnection(legacy, newest),
      isStaleConnection(old, newest),
      isStaleConnection(current, newest),
      isStaleConnection(legacy, null),
    ]).toStrictEqual([true, true, false, false]);
    expect([
      isStaleNotice(undefined, newest),
      isStaleNotice("2026-01-01T00:00:00.000Z", newest),
      isStaleNotice("2026-01-02T00:00:00.000Z", newest),
      isStaleNotice(undefined, null),
    ]).toStrictEqual([true, true, false, false]);
  });

  it("pruneConnections は復号できない接続・寿命切れ・代無しレガシー接続・古い代をすべて 4001 で閉じる対象にする", () => {
    const legacy = member("legacy");
    const old = member("old", { incarnation: "2026-01-01T00:00:00.000Z" });
    const current = member("cur", { incarnation: "2026-01-02T00:00:00.000Z" });

    const expired = member("exp", {
      expiresAt: 1000,
      incarnation: "2026-01-02T00:00:00.000Z",
    });

    const decode = Schema.decodeUnknownOption(Attachment);

    const result = pruneConnections(
      [
        { attachment: Option.getOrNull(decode(null)), ws: "corrupt-null" },
        {
          attachment: Option.getOrNull(decode({ broken: true })),
          ws: "corrupt-shape",
        },
        { attachment: expired, ws: "ws-exp" },
        { attachment: legacy, ws: "ws-legacy" },
        { attachment: old, ws: "ws-old" },
        { attachment: current, ws: "ws-cur" },
      ],
      5000
    );

    expect(result.live.map((entry) => entry.ws)).toStrictEqual(["ws-cur"]);
    expect(result.closed).toStrictEqual([
      {
        code: CLOSE_EXPIRED,
        reason: "invalid attachment: reconnect",
        ws: "corrupt-null",
      },
      {
        code: CLOSE_EXPIRED,
        reason: "invalid attachment: reconnect",
        ws: "corrupt-shape",
      },
      { code: CLOSE_EXPIRED, reason: "expired: reconnect", ws: "ws-exp" },
      {
        code: CLOSE_EXPIRED,
        reason: "site changed: reconnect",
        ws: "ws-legacy",
      },
      { code: CLOSE_EXPIRED, reason: "site changed: reconnect", ws: "ws-old" },
    ]);
  });

  it("pruneConnections は現在の代が判明していなくても復号できない接続を黙って保持せず閉じる", () => {
    const legacy = member("legacy");

    const decode = Schema.decodeUnknownOption(Attachment);

    const result = pruneConnections(
      [
        {
          attachment: Option.getOrNull(decode("not-an-object")),
          ws: "ws-corrupt",
        },
        { attachment: legacy, ws: "ws-legacy" },
      ],
      5000
    );

    expect(result.live.map((entry) => entry.ws)).toStrictEqual(["ws-legacy"]);
    expect(result.closed).toStrictEqual([
      {
        code: CLOSE_EXPIRED,
        reason: "invalid attachment: reconnect",
        ws: "ws-corrupt",
      },
    ]);
  });
});

describe("送信のレート制限（トークンバケット）", () => {
  it("BURST 通までは続けて送れ、超えると捨てる。知らせるのは超えた最初の 1 回だけ", () => {
    const { results } = drain(BURST + 2);

    expect(results.slice(0, BURST).every((result) => result.ok)).toBeTruthy();
    expect(results.slice(BURST)).toStrictEqual([
      { notify: true, ok: false },
      { notify: false, ok: false },
    ]);
  });

  it("時間が経てば 1 秒に RATE_PER_SECOND 通ぶん戻る", () => {
    const { bucket } = drain(BURST + 1);
    const later = takeToken(bucket, 1000);

    expect(later.ok).toBeTruthy();
    expect(later.bucket.tokens).toBeCloseTo(RATE_PER_SECOND - 1);
  });
});

describe("AI の応答の取り出し", () => {
  it("Llama などの形と OpenAI 互換の形から本文を取り出す", () => {
    expect([
      extractText({ response: "こんにちは" }),
      extractText({
        choices: [{ message: { content: "hello", role: "assistant" } }],
      }),
      extractText({ unexpected: true }),
    ]).toStrictEqual(["こんにちは", "hello", null]);
  });

  it("ストリームの差分を取り出す", () => {
    expect([
      extractDelta('{"response":"a"}'),
      extractDelta('{"choices":[{"delta":{"content":"b"}}]}'),
      extractDelta('{"choices":[{"delta":{}}]}'),
      extractDelta("not json"),
    ]).toStrictEqual(["a", "b", null, null]);
  });

  it("SSE を { delta } / { usage } と [DONE] に揃える（行が途中で切れていてもよい）", async () => {
    const source = streamOf([
      'data: {"response":"こん","p":"x"}\n\ndata: {"resp',
      'onse":"にちは"}\n\n',
      'data: {"response":"","usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ]);

    await expect(readAll(normalizeStream(source))).resolves.toBe(
      [
        'data: {"delta":"こん"}',
        'data: {"delta":"にちは"}',
        'data: {"usage":{"completionTokens":2,"promptTokens":3}}',
        "data: [DONE]",
        "",
      ].join("\n\n")
    );
  });

  it("OpenAI 互換のストリームも同じ形にする（読めない行は捨てる）", async () => {
    const source = streamOf([
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      "data: not-json\n\n",
      "data: [DONE]\n\n",
    ]);

    await expect(readAll(normalizeStream(source))).resolves.toBe(
      'data: {"delta":"hi"}\n\ndata: [DONE]\n\n'
    );
  });
});

describe("サイト全体のルーム同時数・接続数の上限（room-registry）", () => {
  const INC_1 = "2026-01-01T00:00:00.000Z";
  const INC_2 = "2026-01-02T00:00:00.000Z";

  const slotOf = (
    peerId: string,
    room: string,
    viewer = "ip:198.51.100.1",
    overrides: Partial<RoomSlot> = {}
  ): RoomSlot => ({
    expiresAt: 100_000,
    incarnation: INC_1,
    peerId,
    room,
    viewer,
    ...overrides,
  });

  it("1 閲覧者の同時ルーム数上限を超えると ViewerRoomLimit、既存ルームへの追加は総接続数上限まで通す", () => {
    const slots = new Map<string, RoomSlot>();

    for (let index = 0; index < MAX_ROOMS_PER_VIEWER; index += 1) {
      expect(
        acquireRoomSlot(slots, slotOf(`p-${index}`, `room-${index}`), 0)
      ).toStrictEqual({ ok: true });
    }

    const extraRoom = acquireRoomSlot(slots, slotOf("p-extra", "room-new"), 0);

    // すでに開いている room-0 には 1 閲覧者の総接続数上限まで追加できる。
    const fillExisting = Array.from(
      { length: MAX_ROOM_CONNECTIONS_PER_VIEWER - MAX_ROOMS_PER_VIEWER },
      (_, index) => acquireRoomSlot(slots, slotOf(`same-${index}`, "room-0"), 0)
    );

    const overConns = acquireRoomSlot(slots, slotOf("p-over", "room-0"), 0);

    expect({
      allExistingAllowed: fillExisting.every((decision) => decision.ok),
      extraRoom,
      overConns,
    }).toStrictEqual({
      allExistingAllowed: true,
      extraRoom: { ok: false, reason: "ViewerRoomLimit", retryAfter: 60 },
      overConns: {
        ok: false,
        reason: "ViewerConnectionLimit",
        retryAfter: 60,
      },
    });
  });

  it("サイト全体の同時ルーム数・総接続数の上限を守る", () => {
    const slots = new Map<string, RoomSlot>();

    for (let index = 0; index < MAX_ROOMS_PER_SITE; index += 1) {
      acquireRoomSlot(
        slots,
        slotOf(`sr-${index}`, `site-room-${index}`, `ip:10.0.0.${index}`),
        0
      );
    }

    const overSiteRooms = acquireRoomSlot(
      slots,
      slotOf("sr-over", "site-room-overflow", "ip:10.0.1.1"),
      0
    );

    // 既存ルームへ複数閲覧者で接続してサイト総接続数上限まで埋める。
    for (
      let index = MAX_ROOMS_PER_SITE;
      index < MAX_ROOM_CONNECTIONS_PER_SITE;
      index += 1
    ) {
      acquireRoomSlot(
        slots,
        slotOf(
          `sc-${index}`,
          "site-room-0",
          `ip:10.1.${Math.floor(index / 10)}.${index % 10}`
        ),
        0
      );
    }

    const overSiteConns = acquireRoomSlot(
      slots,
      slotOf("sc-over", "site-room-0", "ip:10.2.0.1"),
      0
    );

    expect({ overSiteConns, overSiteRooms }).toStrictEqual({
      overSiteConns: {
        ok: false,
        reason: "SiteConnectionLimit",
        retryAfter: 60,
      },
      overSiteRooms: { ok: false, reason: "SiteRoomLimit", retryAfter: 60 },
    });
  });

  it("解放・期限切れ・サイトの代（incarnation）の更新でスロットが回収される", () => {
    const slots = new Map<string, RoomSlot>();

    for (let index = 0; index < MAX_ROOMS_PER_VIEWER; index += 1) {
      acquireRoomSlot(
        slots,
        slotOf(`p-${index}`, `r-${index}`, "ip:198.51.100.1", {
          expiresAt: 5000 + index * 1000,
        }),
        0
      );
    }

    const released = releaseRoomSlots(slots, ["p-0", "missing"]);
    const afterRelease = acquireRoomSlot(slots, slotOf("p-new", "r-new"), 0);

    // すべて期限切れの時刻になれば自動的に回収されて新しいルームを開ける。
    const afterExpiry = acquireRoomSlot(
      slots,
      slotOf("p-after-expiry", "r-after-expiry", "ip:198.51.100.1", {
        expiresAt: 200_000,
      }),
      150_000
    );

    // 新しい incarnation が来ると古い incarnation のスロットはすべて消える。
    const afterRecreate = acquireRoomSlot(
      slots,
      slotOf("p-inc2", "r-inc2", "ip:198.51.100.1", {
        expiresAt: 300_000,
        incarnation: INC_2,
      }),
      150_000
    );

    clearRoomSlots(slots, INC_2);

    expect({
      afterExpiry: afterExpiry.ok,
      afterRecreate: afterRecreate.ok,
      afterRelease: afterRelease.ok,
      remainingAfterClear: slots.size,
      released,
    }).toStrictEqual({
      afterExpiry: true,
      afterRecreate: true,
      afterRelease: true,
      remainingAfterClear: 0,
      released: 1,
    });
  });

  it("Limiter がルーム上限超過で拒否したとき Room Durable Object の stub を一切取得しない", async () => {
    let roomStubCalls = 0;

    const fakeRooms = {
      get: () => {
        roomStubCalls += 1;

        return {
          fetch: async () =>
            await Promise.resolve(new Response(null, { status: 200 })),
        };
      },
      idFromName: (name: string) => {
        roomStubCalls += 1;

        return name;
      },
    };

    const fakeLimiter = {
      get: () => ({
        acquireRoom: async () =>
          await Promise.resolve({
            ok: false as const,
            reason: "ViewerRoomLimit" as const,
            retryAfter: 42,
          }),
        releaseRooms: async () => await Promise.resolve(0),
      }),
      idFromName: (name: string) => name,
    };

    // SAFETY: connectRoom（kind = "room", email = null）は ROOMS / RATE_LIMITER と access / now しか参照しない。
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
    const ctx = {
      access: {
        canWrite: false,
        email: null,
        incarnation: INC_1,
        role: null,
        site: "lunch",
        visibility: "public",
      },
      env: {
        RATE_LIMITER: fakeLimiter,
        ROOMS: fakeRooms,
      },
      now: INC_1,
    } as unknown as PlatformContext;

    const exit = await Effect.runPromiseExit(
      connectRoom(
        ctx,
        new Request("https://lunch.example.test/_yoyou/api/rooms/new-room", {
          headers: {
            "CF-Connecting-IP": "198.51.100.9",
            Upgrade: "websocket",
          },
        }),
        "room",
        "new-room"
      )
    );

    expect({
      failed: Exit.isFailure(exit),
      hasTooMany:
        Exit.isFailure(exit) &&
        JSON.stringify(exit.cause).includes("TooManyRequests"),
      roomStubCalls,
    }).toStrictEqual({
      failed: true,
      hasTooMany: true,
      roomStubCalls: 0,
    });
  });
});
