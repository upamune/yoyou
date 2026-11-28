/**
 * Database / File uploads / Data warehouse のリクエストの回数の上限（SPEC 1.6 の悪用対策）。
 *
 * AI と同じく「閲覧者ごとに数え、超えたら 429 と Retry-After」だが、上限を環境変数で変えられるよう、
 * Workers の Rate Limiting バインディング（上限が wrangler.jsonc に固定）ではなく、サイトごとの
 * Durable Object（objects/limiter.ts。メモリ上の固定窓のカウンタ）で数える。数える単位は 2 つ:
 *
 * - サイト単位: そのサイトへのリクエストの合計（1 サイトが共有の D1 / R2 を使い切らないように）
 * - 閲覧者単位: そのサイトでの 1 人の回数（メールアドレス、匿名は接続元の IP。1 人でサイトを埋めないように）
 *
 * 窓は 60 秒。上限は RATE_LIMIT_<API>_SITE / RATE_LIMIT_<API>_VIEWER（0 で数えない）。
 * Durable Object の呼び出しに失敗したときは数えずに通す（回数の上限のために API 全体を止めない）。
 *
 * Durable Object の呼び出しを減らすため（docs/COST.md）、アイソレートの中に 2 つを持つ（RateLeases）:
 *
 * - 前借り（リース）: 続けて呼ぶ閲覧者には、Durable Object で数回分をまとめて数えてもらい、
 *   その分はアイソレートの中で使う。先に数えてから使うので上限は超えない。使わずに窓が終わった分は
 *   数え過ぎになるので、前借りは控えめにする: 窓の中で 3 回聞くまでは 1 回分ずつ、そのあと 2, 3, 4 … と
 *   1 つずつ増やし、小さい上限の 1/20（最大 16）で止める。Durable Object に聞いている最中に重なった
 *   リクエストは 1 回分だけ聞く（並列に呼ぶページでも前借りを重ねて無駄にしない）
 * - 断りの記憶: 断られたら、その窓が終わるまで同じ（サイト, 閲覧者）は Durable Object に聞かずに断る
 *   （窓の中では回数は減らないので、聞いても同じ答えになる）
 */
import { Effect } from "effect";

import { TooManyRequests } from "../errors.ts";
import type { PlatformContext } from "./viewer.ts";

export type LimitedApi = "db" | "files" | "rooms" | "warehouse";

/** 数える窓の長さ。 */
export const RATE_WINDOW_MS = 60 * 1000;

/** 1 つのカウンタと、その上限。 */
export interface RateRule {
  readonly key: string;
  readonly limit: number;
}

/** 固定窓のカウンタ（窓の始まりと、その窓での回数）。 */
export interface RateCounter {
  readonly start: number;
  readonly count: number;
}

export type RateDecision =
  | {
      readonly ok: true;
      /** 数えた回数（前借りの分を含む。1 以上 want 以下）。 */
      readonly granted: number;
      /** 数えた窓のうち、最も早く終わる時刻（前借りはそれまで使える）。 */
      readonly resetAt: number;
    }
  | {
      readonly ok: false;
      readonly retryAfter: number;
      /** 上限に達した窓が終わる時刻（それまでは聞いても断られる）。 */
      readonly resetAt: number;
    };

const current = (
  counters: ReadonlyMap<string, RateCounter>,
  key: string,
  now: number
): RateCounter => {
  const counter = counters.get(key);

  return counter === undefined || now - counter.start >= RATE_WINDOW_MS
    ? { count: 0, start: now }
    : counter;
};

/**
 * すべての規則が上限の内なら、want 回（どの規則の残りも超えない範囲で、少なくとも 1 回）ずつ数えて通す。
 * 1 つでも上限に達していれば、どれも数えずに断り、その窓が終わるまでの秒数を返す
 * （断られた分で窓を延ばさない）。counters は書き換える。
 */
export const consume = (
  counters: Map<string, RateCounter>,
  rules: readonly RateRule[],
  now: number,
  want = 1
): RateDecision => {
  const windows = rules.map((rule) => ({
    counter: current(counters, rule.key, now),
    rule,
  }));

  const full = windows.filter(
    ({ counter, rule }) => counter.count >= rule.limit
  );

  if (full.length > 0) {
    const resetAt = Math.max(
      ...full.map(({ counter }) => counter.start + RATE_WINDOW_MS)
    );

    return {
      ok: false,
      resetAt,
      retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
    };
  }

  const granted = Math.max(
    1,
    Math.min(
      want,
      ...windows.map(({ counter, rule }) => rule.limit - counter.count)
    )
  );

  for (const { counter, rule } of windows) {
    counters.set(rule.key, {
      count: counter.count + granted,
      start: counter.start,
    });
  }

  return {
    granted,
    ok: true,
    resetAt: Math.min(
      ...windows.map(({ counter }) => counter.start + RATE_WINDOW_MS)
    ),
  };
};

/** 窓の過ぎたカウンタを捨てる（メモリを使い続けない）。 */
export const prune = (
  counters: Map<string, RateCounter>,
  now: number
): void => {
  for (const [key, counter] of counters) {
    if (now - counter.start >= RATE_WINDOW_MS) {
      counters.delete(key);
    }
  }
};

// --- 設定 ----------------------------------------------------------------------

interface ApiLimits {
  readonly site: number;
  readonly viewer: number;
}

/** 既定の上限（60 秒あたり）。docs/PLATFORM.md の表と揃える。 */
export const DEFAULT_LIMITS: Readonly<Record<LimitedApi, ApiLimits>> = {
  db: { site: 3000, viewer: 300 },
  files: { site: 3000, viewer: 600 },
  rooms: { site: 600, viewer: 60 },
  warehouse: { site: 3000, viewer: 300 },
};

type LimitVariable =
  `RATE_LIMIT_${"DB" | "FILES" | "ROOMS" | "WAREHOUSE"}_${"SITE" | "VIEWER"}`;

const VARIABLES: Readonly<
  Record<
    LimitedApi,
    { readonly site: LimitVariable; readonly viewer: LimitVariable }
  >
> = {
  db: { site: "RATE_LIMIT_DB_SITE", viewer: "RATE_LIMIT_DB_VIEWER" },
  files: { site: "RATE_LIMIT_FILES_SITE", viewer: "RATE_LIMIT_FILES_VIEWER" },
  rooms: { site: "RATE_LIMIT_ROOMS_SITE", viewer: "RATE_LIMIT_ROOMS_VIEWER" },
  warehouse: {
    site: "RATE_LIMIT_WAREHOUSE_SITE",
    viewer: "RATE_LIMIT_WAREHOUSE_VIEWER",
  },
};

/** 0 以上の整数ならその値、空・不正なら既定値。 */
const nonNegativeInt = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

export const limitsFor = (
  env: Readonly<Partial<Record<LimitVariable, string>>>,
  api: LimitedApi
): ApiLimits => ({
  site: nonNegativeInt(env[VARIABLES[api].site], DEFAULT_LIMITS[api].site),
  viewer: nonNegativeInt(
    env[VARIABLES[api].viewer],
    DEFAULT_LIMITS[api].viewer
  ),
});

/** 数える規則（上限 0 のものは数えない）。 */
export const rulesFor = (
  limits: ApiLimits,
  api: LimitedApi,
  viewer: string
): readonly RateRule[] =>
  [
    { key: `${api}:site`, limit: limits.site },
    { key: `${api}:viewer:${viewer}`, limit: limits.viewer },
  ].filter((rule) => rule.limit > 0);

/** /_yoyou/api/<segment>/... のうち、回数を数える API。 */
export const limitedApiOf = (
  segment: string | undefined
): LimitedApi | null => {
  if (
    segment === "db" ||
    segment === "files" ||
    segment === "rooms" ||
    segment === "warehouse"
  ) {
    return segment;
  }

  return null;
};

/** 閲覧者を数える単位（メールアドレス、匿名なら接続元の IP。無い環境ではまとめて 1 人）。 */
export const viewerKey = (email: string | null, request: Request): string =>
  email === null
    ? `ip:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`
    : `email:${email}`;

// --- アイソレートの中の前借りと断りの記憶 ---------------------------------------

/** 前借りの上限（回）。 */
const MAX_LEASE = 16;

/** 前借りは、規則のうち小さい上限のこの割合まで（数え過ぎて早く断る分を小さく保つ）。 */
const LEASE_FRACTION = 20;

/** 窓の中でこの回数だけ聞くまでは前借りしない（数回しか呼ばない閲覧者で数え過ぎない）。 */
const LEASE_WARMUP_ASKS = 3;

/** 覚えておく（サイト, 閲覧者）の数がこれを超えたら、期限の過ぎたものを捨てる。 */
const MAX_LEASE_ENTRIES = 10_000;

interface LeaseEntry {
  /** 前借りの残り（expiresAt まで使える）。 */
  remaining: number;
  expiresAt: number;
  /** この時刻まで Durable Object に聞かずに断る。 */
  blockedUntil: number;
  /** 今の窓で Durable Object に聞いた回数と、最後に数えてもらった回数。 */
  asks: number;
  lastGrant: number;
  /** Durable Object に聞いている最中の数。 */
  pending: number;
}

/** 前借りする回数の上限（小さい上限の 1/20、少なくとも 1、最大 16）。 */
const leaseCap = (rules: readonly RateRule[]): number =>
  Math.max(
    1,
    Math.min(
      MAX_LEASE,
      ...rules.map((rule) => Math.floor(rule.limit / LEASE_FRACTION))
    )
  );

type LeaseCheck =
  | { readonly kind: "allowed" }
  | { readonly kind: "blocked"; readonly retryAfter: number }
  | { readonly kind: "ask"; readonly want: number };

/** アイソレートの中の前借りと断りの記憶（1 つのアイソレートで使い回す）。 */
export interface RateLeases {
  /**
   * Durable Object に聞かずに決められれば決める。聞くなら何回分を前借りするか
   * （ask を返したら、答えを record に渡す。失敗したら null を渡す）。
   */
  readonly check: (
    key: string,
    rules: readonly RateRule[],
    now: number
  ) => LeaseCheck;
  /** Durable Object の答えを覚える。null は聞けなかった（数えずに通した）。 */
  readonly record: (
    key: string,
    decision: RateDecision | null,
    now: number
  ) => void;
}

const emptyEntry = (): LeaseEntry => ({
  asks: 0,
  blockedUntil: 0,
  expiresAt: 0,
  lastGrant: 0,
  pending: 0,
  remaining: 0,
});

/** 次に前借りする回数。聞いている最中・数回目まで・窓が変わった直後は 1 回分。 */
const nextWant = (entry: LeaseEntry, cap: number): number =>
  entry.pending > 0 || entry.asks < LEASE_WARMUP_ASKS
    ? 1
    : Math.min(cap, entry.lastGrant + 1);

/** 窓が終わったら前借りの履歴を捨てる（余らせた閲覧者に次の窓で多く前借りさせない）。 */
const rollWindow = (entry: LeaseEntry, now: number): void => {
  if (entry.expiresAt !== 0 && now >= entry.expiresAt) {
    entry.asks = 0;
    entry.expiresAt = 0;
    entry.lastGrant = 0;
    entry.remaining = 0;
  }
};

const sweep = (entries: Map<string, LeaseEntry>, now: number): void => {
  for (const [key, entry] of entries) {
    if (
      entry.pending === 0 &&
      now >= entry.blockedUntil &&
      now >= entry.expiresAt
    ) {
      entries.delete(key);
    }
  }

  if (entries.size > MAX_LEASE_ENTRIES) {
    entries.clear();
  }
};

/** 数えてもらった分を足す（重なって聞いた答えも捨てずに残りへ足す）。 */
const grant = (
  entry: LeaseEntry,
  decision: Extract<RateDecision, { ok: true }>
): void => {
  // 1 回分はこのリクエストで使う。窓の違う残りを混ぜるときは早く終わるほうに揃える（数え過ぎの側）。
  entry.remaining += decision.granted - 1;
  entry.expiresAt =
    entry.expiresAt === 0
      ? decision.resetAt
      : Math.min(entry.expiresAt, decision.resetAt);
  entry.asks += 1;
  entry.lastGrant = decision.granted;
};

export const makeRateLeases = (): RateLeases => {
  const entries = new Map<string, LeaseEntry>();

  return {
    check: (key, rules, now) => {
      if (entries.size > MAX_LEASE_ENTRIES) {
        sweep(entries, now);
      }

      const entry = entries.get(key) ?? emptyEntry();

      entries.set(key, entry);

      if (now < entry.blockedUntil) {
        return {
          kind: "blocked",
          retryAfter: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)),
        };
      }

      rollWindow(entry, now);

      if (entry.remaining > 0) {
        entry.remaining -= 1;

        return { kind: "allowed" };
      }

      const want = nextWant(entry, leaseCap(rules));

      entry.pending += 1;

      return { kind: "ask", want };
    },
    record: (key, decision, now) => {
      const entry = entries.get(key) ?? emptyEntry();

      entries.set(key, entry);
      entry.pending = Math.max(0, entry.pending - 1);
      rollWindow(entry, now);

      if (decision === null) {
        return;
      }

      if (decision.ok) {
        grant(entry, decision);
      } else {
        entry.blockedUntil = decision.resetAt;
        entry.remaining = 0;
      }
    },
  };
};

/** 前借りの単位（サイトと規則の組。上限の値も入れて、設定を変えたら別の単位にする）。 */
const leaseKey = (site: string, rules: readonly RateRule[]): string =>
  `${site}|${rules.map((rule) => `${rule.key}=${rule.limit}`).join("|")}`;

const tooMany = (scope: string, retryAfter: number) =>
  new TooManyRequests({
    message: `${scope} の API の呼び出し回数の上限に達しました。少し待ってから試してください`,
    retryAfter,
  });

/** Durable Object に数えてもらう。失敗したら数えずに通す（前借りも覚えない）。 */
const askLimiter = (
  namespace: NonNullable<PlatformContext["env"]["RATE_LIMITER"]>,
  site: string,
  rules: readonly RateRule[],
  want: number
) =>
  Effect.tryPromise(
    async () =>
      await namespace
        .get(namespace.idFromName(`limit:${site}`))
        .hit(rules, Date.now(), want)
  ).pipe(
    Effect.map((decision): RateDecision | null => decision),
    Effect.tapError((failure) =>
      Effect.sync(() => {
        console.error("rate limiter failed; allowing request", failure);
      })
    ),
    Effect.orElseSucceed((): RateDecision | null => null)
  );

/** 指定した範囲名（scope）と上限でサイト単位・閲覧者単位の回数を数える。 */
export const checkRouteRate = (
  ctx: PlatformContext,
  scope: string,
  limits: ApiLimits,
  request: Request,
  leases: RateLeases
) => {
  const namespace = ctx.env.RATE_LIMITER;

  const rules = [
    { key: `${scope}:site`, limit: limits.site },
    {
      key: `${scope}:viewer:${viewerKey(ctx.access.email, request)}`,
      limit: limits.viewer,
    },
  ].filter((rule) => rule.limit > 0);

  if (namespace === undefined || rules.length === 0) {
    return Effect.void;
  }

  const key = leaseKey(ctx.access.site, rules);
  const local = leases.check(key, rules, Date.now());

  if (local.kind === "allowed") {
    return Effect.void;
  }

  if (local.kind === "blocked") {
    return Effect.fail(tooMany(scope, local.retryAfter));
  }

  return askLimiter(namespace, ctx.access.site, rules, local.want).pipe(
    Effect.flatMap((decision) => {
      leases.record(key, decision, Date.now());

      return decision === null || decision.ok
        ? Effect.void
        : Effect.fail(tooMany(scope, decision.retryAfter));
    })
  );
};

/**
 * 回数の上限を確かめる。超えていれば 429。数えられなければ（設定なし・失敗）通す。
 * 前借りの残りがある・断られた窓の中なら Durable Object を呼ばない（leases）。
 */
export const checkPlatformRate = (
  ctx: PlatformContext,
  api: LimitedApi,
  request: Request,
  leases: RateLeases
) => checkRouteRate(ctx, api, limitsFor(ctx.env, api), request, leases);
