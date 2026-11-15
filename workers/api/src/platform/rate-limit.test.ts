/**
 * Database / File / Warehouse の回数の上限。数え方（純粋な関数）と、
 * workerd 上で Limiter の Durable Object を通した 429 の結合テスト。
 */
import { SESSION_COOKIE } from "@yoyou/access";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startTestWorker, TEST_BASE_DOMAIN } from "../testing/worker-harness";
import type { TestWorker } from "../testing/worker-harness";
import {
  consume,
  DEFAULT_LIMITS,
  limitedApiOf,
  limitsFor,
  prune,
  RATE_WINDOW_MS,
  rulesFor,
} from "./rate-limit";
import type { RateCounter } from "./rate-limit";

const STARTUP_TIMEOUT = 60_000;

const envWith = (vars: Readonly<Record<string, string>>) => vars;

describe("回数の数え方", () => {
  const rules = [
    { key: "site", limit: 3 },
    { key: "viewer:a", limit: 2 },
  ];

  it("上限までは通し、超えたら窓が終わるまでの秒数を返す", () => {
    const counters = new Map<string, RateCounter>();

    expect(consume(counters, rules, 0)).toStrictEqual({ ok: true });
    expect(consume(counters, rules, 1000)).toStrictEqual({ ok: true });
    expect(consume(counters, rules, 20_000)).toStrictEqual({
      ok: false,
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
    ).toStrictEqual({ ok: true });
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

    expect(consume(counters, rules, RATE_WINDOW_MS)).toStrictEqual({
      ok: true,
    });

    prune(counters, RATE_WINDOW_MS * 2);
    expect(counters.size).toBe(0);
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

  it("数えるのは db / files / warehouse の API だけ", () => {
    expect(
      ["db", "files", "warehouse", "ai", "identity", "rooms", undefined].map(
        limitedApiOf
      )
    ).toStrictEqual(["db", "files", "warehouse", null, null, null, null]);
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
      RATE_LIMIT_WAREHOUSE_SITE: "100",
      RATE_LIMIT_WAREHOUSE_VIEWER: "2",
    });
  }, STARTUP_TIMEOUT);

  afterAll(async () => {
    await worker.dispose();
  });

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
});
