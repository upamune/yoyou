/**
 * Database / File / Warehouse の回数の上限。数え方（純粋な関数）と、
 * workerd 上で Limiter の Durable Object を通した 429 の結合テスト。
 */
import { SESSION_COOKIE } from "@yoyou/access";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  startTestWorker,
  TEST_BASE_DOMAIN,
} from "../testing/worker-harness.ts";
import type { TestWorker } from "../testing/worker-harness.ts";
import {
  checkPlatformRate,
  consume,
  DEFAULT_LIMITS,
  limitedApiOf,
  limitsFor,
  makeRateLeases,
  prune,
  RATE_WINDOW_MS,
  rulesFor,
} from "./rate-limit.ts";
import type { RateCounter, RateLeases, RateRule } from "./rate-limit.ts";
import type { PlatformContext } from "./viewer.ts";

const STARTUP_TIMEOUT = 60_000;

const envWith = (vars: Readonly<Record<string, string>>) => vars;

describe("回数の数え方", () => {
  const rules = [
    { key: "site", limit: 3 },
    { key: "viewer:a", limit: 2 },
  ];

  it("上限までは通し、超えたら窓が終わるまでの秒数を返す", () => {
    const counters = new Map<string, RateCounter>();

    expect(consume(counters, rules, 0)).toStrictEqual({
      granted: 1,
      ok: true,
      resetAt: RATE_WINDOW_MS,
    });
    expect(consume(counters, rules, 1000)).toMatchObject({ ok: true });
    expect(consume(counters, rules, 20_000)).toStrictEqual({
      ok: false,
      resetAt: RATE_WINDOW_MS,
      retryAfter: 40,
    });
  });

  it("断った分は数えない（ほかの規則のカウンタも進めない）", () => {
    const counters = new Map<string, RateCounter>();

    consume(counters, rules, 0);
    consume(counters, rules, 0);
    consume(counters, rules, 0);

    expect(counters.get("site")?.count).toBe(2);
    // 別の閲覧者は、サイト全体の残り 1 回だけ通る。
    expect(
      consume(
        counters,
        [
          { key: "site", limit: 3 },
          { key: "viewer:b", limit: 2 },
        ],
        0
      )
    ).toMatchObject({ ok: true });
    expect(
      consume(
        counters,
        [
          { key: "site", limit: 3 },
          { key: "viewer:b", limit: 2 },
        ],
        0
      )
    ).toMatchObject({ ok: false });
  });

  it("窓が過ぎたら数え直し、過ぎたカウンタは prune で捨てられる", () => {
    const counters = new Map<string, RateCounter>();

    consume(counters, rules, 0);
    consume(counters, rules, 0);

    expect(consume(counters, rules, RATE_WINDOW_MS)).toMatchObject({
      ok: true,
    });

    prune(counters, RATE_WINDOW_MS * 2);
    expect(counters.size).toBe(0);
  });

  it("まとめて数える（前借り）のは、どの規則の残りも超えない範囲まで", () => {
    const counters = new Map<string, RateCounter>();

    expect(consume(counters, rules, 0, 10)).toMatchObject({
      granted: 2,
      ok: true,
    });
    expect(counters.get("site")?.count).toBe(2);
    expect(consume(counters, rules, 0, 10)).toMatchObject({ ok: false });
  });

  it("上限は環境変数で変えられ、0 なら数えない。空・不正なら既定値", () => {
    expect(limitsFor(envWith({}), "db")).toStrictEqual(DEFAULT_LIMITS.db);
    expect(
      limitsFor(
        envWith({ RATE_LIMIT_FILES_SITE: "10", RATE_LIMIT_FILES_VIEWER: "0" }),
        "files"
      )
    ).toStrictEqual({ site: 10, viewer: 0 });
    expect(
      limitsFor(
        envWith({
          RATE_LIMIT_WAREHOUSE_SITE: "-1",
          RATE_LIMIT_WAREHOUSE_VIEWER: " ",
        }),
        "warehouse"
      )
    ).toStrictEqual(DEFAULT_LIMITS.warehouse);
    expect(rulesFor({ site: 10, viewer: 0 }, "files", "email:a")).toStrictEqual(
      [{ key: "files:site", limit: 10 }]
    );
  });

  it("数えるのは db / files / rooms / warehouse の API だけ", () => {
    expect(
      ["db", "files", "warehouse", "ai", "identity", "rooms", undefined].map(
        limitedApiOf
      )
    ).toStrictEqual(["db", "files", "warehouse", null, null, "rooms", null]);
  });
});

/** Limiter の Durable Object の代わりに、同じ数え方をする偽物（呼び出しを数える）。 */
const fakeLimiter = () => {
  const counters = new Map<string, RateCounter>();
  const calls: number[] = [];

  const namespace = {
    get: () => ({
      hit: async (rules: readonly RateRule[], now: number, want: number) => {
        calls.push(want);

        return await Promise.resolve(consume(counters, rules, now, want));
      },
    }),
    idFromName: (name: string) => name,
  };

  return { calls, counters, namespace };
};

type FakeLimiterNamespace = ReturnType<typeof fakeLimiter>["namespace"];

// SAFETY: checkPlatformRate が読むのは access.email / access.site と env の RATE_LIMIT_* / RATE_LIMITER だけ。
const ctxWith = (
  namespace: FakeLimiterNamespace,
  email: string,
  vars: Readonly<Record<string, string>> = {}
): PlatformContext =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うフィールドだけを持つ偽物
  ({
    access: { email, site: "lunch" },
    env: { ...vars, RATE_LIMITER: namespace },
  }) as unknown as PlatformContext;

const limitedRequest = new Request("https://lunch.example.test/_yoyou/api/db");

/** count 回、順番に確かめ、通った回数を返す。 */
const run = async (
  count: number,
  ctx: PlatformContext,
  leases: RateLeases
): Promise<number> => {
  if (count === 0) {
    return 0;
  }

  const exit = await Effect.runPromiseExit(
    checkPlatformRate(ctx, "db", limitedRequest, leases)
  );

  return (Exit.isSuccess(exit) ? 1 : 0) + (await run(count - 1, ctx, leases));
};

describe("前借りと断りの記憶（Durable Object の呼び出しを減らす）", () => {
  it("続けて呼ぶ閲覧者は前借りするので、Durable Object の呼び出しが減る（既定の上限で 30 回 → 9 回）", async () => {
    const limiter = fakeLimiter();
    const ctx = ctxWith(limiter.namespace, "a@example.test");

    await expect(run(30, ctx, makeRateLeases())).resolves.toBe(30);
    // 3 回までは 1 回分ずつ、そのあと 1 つずつ増やす（最大は閲覧者の上限 300 の 1/20 = 15）。
    expect(limiter.calls).toStrictEqual([1, 1, 1, 2, 3, 4, 5, 6, 7]);
    expect(limiter.counters.get("db:viewer:email:a@example.test")?.count).toBe(
      30
    );
  });

  it("並列に呼んでも前借りを重ねて無駄にしない（10 本ずつ 29 回で 290 回とも通る）", async () => {
    const limiter = fakeLimiter();
    const ctx = ctxWith(limiter.namespace, "a@example.test");
    const leases = makeRateLeases();

    const burst = async (left: number): Promise<number> => {
      if (left === 0) {
        return 0;
      }

      const allowed = await Promise.all(
        Array.from({ length: 10 }, async () => await run(1, ctx, leases))
      );

      return (
        allowed.reduce((sum, value) => sum + value, 0) + (await burst(left - 1))
      );
    };

    await expect(burst(29)).resolves.toBe(290);
    expect(
      limiter.counters.get("db:viewer:email:a@example.test")?.count
    ).toBeLessThanOrEqual(290 + 15);
  });

  it("前借りしても、どのアイソレートから呼んでも上限は超えない", async () => {
    const limiter = fakeLimiter();

    const ctx = ctxWith(limiter.namespace, "a@example.test", {
      RATE_LIMIT_DB_VIEWER: "100",
    });

    const isolates = [makeRateLeases(), makeRateLeases(), makeRateLeases()];

    const allowed = await Promise.all(
      isolates.map(async (leases) => await run(60, ctx, leases))
    );

    expect(allowed.reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(
      100
    );
    expect(limiter.counters.get("db:viewer:email:a@example.test")?.count).toBe(
      100
    );
  });

  it("小さい上限では前借りしない（1 回ずつ数える）", async () => {
    const limiter = fakeLimiter();

    const ctx = ctxWith(limiter.namespace, "a@example.test", {
      RATE_LIMIT_DB_VIEWER: "10",
    });

    await expect(run(12, ctx, makeRateLeases())).resolves.toBe(10);
    expect(limiter.calls.filter((want) => want !== 1)).toStrictEqual([]);
  });

  it("断られたら、その窓が終わるまで Durable Object に聞かずに断る", async () => {
    const limiter = fakeLimiter();

    const ctx = ctxWith(limiter.namespace, "a@example.test", {
      RATE_LIMIT_DB_VIEWER: "3",
    });

    await expect(run(10, ctx, makeRateLeases())).resolves.toBe(3);
    // 3 回通したあと、断られた 1 回だけ聞き、残りは聞かない。
    expect(limiter.calls).toHaveLength(4);
  });

  it("前借りは閲覧者ごと（別の閲覧者の残りは使わない）", () => {
    const leases = makeRateLeases();
    const rules = [{ key: "db:viewer:a", limit: 300 }];

    leases.record("a", { granted: 4, ok: true, resetAt: 1000 }, 0);

    expect(leases.check("a", rules, 0)).toStrictEqual({ kind: "allowed" });
    expect(leases.check("b", rules, 0)).toStrictEqual({ kind: "ask", want: 1 });
    // 窓が終わったら残りは使わず、1 回分から聞き直す。
    expect(leases.check("a", rules, 1000)).toStrictEqual({
      kind: "ask",
      want: 1,
    });
  });
});

describe("回数の上限（workerd 上の結合テスト）", () => {
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startTestWorker({
      RATE_LIMIT_DB_SITE: "5",
      RATE_LIMIT_DB_VIEWER: "3",
      RATE_LIMIT_FILES_SITE: "0",
      RATE_LIMIT_FILES_VIEWER: "0",
      RATE_LIMIT_ROOMS_SITE: "4",
      RATE_LIMIT_ROOMS_VIEWER: "2",
      RATE_LIMIT_WAREHOUSE_SITE: "100",
      RATE_LIMIT_WAREHOUSE_VIEWER: "2",
    });
  }, STARTUP_TIMEOUT);

  let counter = 0;
  let site = "";

  beforeEach(async () => {
    counter += 1;
    site = `limited-${Date.now().toString(36)}-${counter}`;
    const now = new Date().toISOString();

    await worker.sql([
      {
        params: [site, now, now],
        sql: `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
              VALUES (?, 'public', 'owner@example.test', ?, ?)`,
      },
    ]);
  });

  afterAll(async () => {
    await worker.dispose();
  });

  const get = async (path: string, as?: string, ip = "198.51.100.1") => {
    const headers = new Headers({
      "cf-connecting-ip": ip,
      "x-test-host": `${site}.${TEST_BASE_DOMAIN}`,
    });

    if (as !== undefined) {
      headers.set("cookie", `${SESSION_COOKIE}=${await worker.jwtFor(as)}`);
    }

    const res = await fetch(`${worker.origin}/_yoyou/api${path}`, { headers });

    await res.body?.cancel();

    return { retryAfter: res.headers.get("retry-after"), status: res.status };
  };

  /** count 回、順番に 1 つずつ送る（数える順を決めるため）。 */
  const statuses = async (
    count: number,
    path: string,
    as?: string
  ): Promise<number[]> => {
    if (count === 0) {
      return [];
    }

    const { status } = await get(path, as);

    return [status, ...(await statuses(count - 1, path, as))];
  };

  it("閲覧者ごとの上限を超えると 429 と Retry-After。別の閲覧者はサイトの上限まで通る", async () => {
    await expect(
      statuses(3, "/db/posts", "a@example.test")
    ).resolves.toStrictEqual([200, 200, 200]);

    const limited = await get("/db/posts", "a@example.test");

    expect(limited.status).toBe(429);
    expect(Number(limited.retryAfter)).toBeGreaterThan(0);

    // サイト全体は 5 回まで: b は 2 回だけ通る。
    await expect(
      statuses(3, "/db/posts", "b@example.test")
    ).resolves.toStrictEqual([200, 200, 429]);
  });

  it("匿名は接続元の IP ごとに数え、API ごとに別のカウンタで数える", async () => {
    await expect(statuses(2, "/warehouse")).resolves.toStrictEqual([200, 200]);
    await expect(get("/warehouse")).resolves.toMatchObject({ status: 429 });
    await expect(
      get("/warehouse", undefined, "198.51.100.2")
    ).resolves.toMatchObject({ status: 200 });
    // Warehouse の上限に達していても Database は別に数える。
    await expect(get("/db")).resolves.toMatchObject({ status: 200 });
  });

  it("上限 0 の API は数えない。数えない API（Identity）にも効かない", async () => {
    await expect(statuses(8, "/files")).resolves.toStrictEqual(
      Array.from({ length: 8 }, () => 200)
    );
    await expect(statuses(8, "/identity")).resolves.toStrictEqual(
      Array.from({ length: 8 }, () => 200)
    );
  });

  it("WebSocket ルームも匿名 IP ごと・サイト全体で 429 と Retry-After で制限する", async () => {
    const first = [
      await get("/rooms/r1", undefined, "198.51.100.10"),
      await get("/rooms/r2", undefined, "198.51.100.10"),
      await get("/rooms/r3", undefined, "198.51.100.10"),
    ];

    const second = [
      await get("/rooms/r4", undefined, "198.51.100.20"),
      await get("/rooms/r5", undefined, "198.51.100.20"),
      await get("/rooms/r6", undefined, "198.51.100.20"),
    ];

    // サイト上限（4）に達したあとは別 IP でも 429 になる。
    const third = await get("/rooms/r7", undefined, "198.51.100.30");

    expect({
      firstStatuses: first.map((item) => item.status),
      retryAfterPositive: Number(first[2]?.retryAfter) > 0,
      secondStatuses: second.map((item) => item.status),
      thirdStatus: third.status,
    }).toStrictEqual({
      firstStatuses: [400, 400, 429],
      retryAfterPositive: true,
      secondStatuses: [400, 400, 429],
      thirdStatus: 429,
    });
  });
});
