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
 */
import { Effect } from "effect";

import { TooManyRequests } from "../errors";
import type { PlatformContext } from "./viewer";

export type LimitedApi = "db" | "files" | "warehouse";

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
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfter: number };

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
 * すべての規則が上限の内なら 1 回ずつ数えて通す。1 つでも上限に達していれば、どれも数えずに断り、
 * その窓が終わるまでの秒数を返す（断られた分で窓を延ばさない）。counters は書き換える。
 */
export const consume = (
  counters: Map<string, RateCounter>,
  rules: readonly RateRule[],
  now: number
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
      retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
    };
  }

  for (const { counter, rule } of windows) {
    counters.set(rule.key, { count: counter.count + 1, start: counter.start });
  }

  return { ok: true };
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
  warehouse: { site: 3000, viewer: 300 },
};

type LimitVariable =
  `RATE_LIMIT_${"DB" | "FILES" | "WAREHOUSE"}_${"SITE" | "VIEWER"}`;

const VARIABLES: Readonly<
  Record<
    LimitedApi,
    { readonly site: LimitVariable; readonly viewer: LimitVariable }
  >
> = {
  db: { site: "RATE_LIMIT_DB_SITE", viewer: "RATE_LIMIT_DB_VIEWER" },
  files: { site: "RATE_LIMIT_FILES_SITE", viewer: "RATE_LIMIT_FILES_VIEWER" },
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
  if (segment === "db" || segment === "files" || segment === "warehouse") {
    return segment;
  }

  return null;
};

/** 閲覧者を数える単位（メールアドレス、匿名なら接続元の IP。無い環境ではまとめて 1 人）。 */
export const viewerKey = (email: string | null, request: Request): string =>
  email === null
    ? `ip:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`
    : `email:${email}`;

const tooMany = (api: LimitedApi, retryAfter: number) =>
  new TooManyRequests({
    message: `${api} の API の呼び出し回数の上限に達しました。少し待ってから試してください`,
    retryAfter,
  });

/** 回数の上限を確かめる。超えていれば 429。数えられなければ（設定なし・失敗）通す。 */
export const checkPlatformRate = (
  ctx: PlatformContext,
  api: LimitedApi,
  request: Request
) => {
  const namespace = ctx.env.RATE_LIMITER;

  const rules = rulesFor(
    limitsFor(ctx.env, api),
    api,
    viewerKey(ctx.access.email, request)
  );

  if (namespace === undefined || rules.length === 0) {
    return Effect.void;
  }

  return Effect.tryPromise(
    async () =>
      await namespace
        .get(namespace.idFromName(`limit:${ctx.access.site}`))
        .hit(rules, Date.now())
  ).pipe(
    Effect.tapError((failure) =>
      Effect.sync(() => {
        console.error("rate limiter failed; allowing request", failure);
      })
    ),
    Effect.orElseSucceed((): RateDecision => ({ ok: true })),
    Effect.flatMap((decision) =>
      decision.ok ? Effect.void : Effect.fail(tooMany(api, decision.retryAfter))
    )
  );
};
