/**
 * 管理セッション（docs/API.md の「管理セッション」）。
 *
 * ページを開いたら POST /api/v1/session で Access の JWT を 15 分の Bearer トークンに換える。
 * トークンはメモリにだけ置く（localStorage などには書かない。読み込み直したら交換し直す）。
 * 期限の 1 分前を過ぎたら次の呼び出しの前に交換し直し、同時の交換は 1 本にまとめる。
 */
import { Effect } from "effect";

import { AccessExpired } from "./access-expired.ts";
import { ApiError } from "./api-error.ts";
import { request, runApi } from "./client.ts";
import type { ApiFailure, Fetch } from "./client.ts";
import { NetworkError } from "./network-error.ts";
import { Ignored, SessionSchema } from "./schema.ts";
import type { Session } from "./schema.ts";

/** 期限のこれだけ前から交換し直す。 */
const REFRESH_MARGIN_MS = 60 * 1000;

export interface SessionStore {
  /** いま持っている管理セッション（まだ無ければ null）。 */
  readonly current: () => Session | null;
  /** 変化を知らせる（useSyncExternalStore 用）。 */
  readonly subscribe: (listener: () => void) => () => void;
  /** 使えるセッションを返す。無い・切れかけなら交換する。 */
  readonly ensure: Effect.Effect<Session, ApiFailure>;
  /**
   * 期限内ならいまのセッションをそのまま返す（切れかけでも交換しない）。ページを離れる間際に
   * keepalive で送る操作に使う（交換の往復を待つと、その前にページが閉じる）。
   */
  readonly usable: Effect.Effect<Session, ApiFailure>;
  /** 交換し直す（401 を受けたとき）。 */
  readonly refresh: Effect.Effect<Session, ApiFailure>;
  /** セッションを失効させて手放す（失敗しても手元からは消す）。 */
  readonly logout: Effect.Effect<void>;
}

const isFresh = (session: Session, now: number): boolean =>
  Date.parse(session.expiresAt) - REFRESH_MARGIN_MS > now;

const loggedOutError = () =>
  new AccessExpired({
    message: "ログアウトしました。ページを読み込み直してログインしてください",
  });

export const makeSessionStore = (
  fetcher: Fetch,
  clock: () => number = Date.now
): SessionStore => {
  let session: Session | null = null;
  let inflight: Promise<Session> | null = null;
  /** ログアウトのたびに進める。ログアウトの前に始まった交換の結果は使わない。 */
  let generation = 0;
  /** ログアウトが始まったら立て、以後の交換や 401 再試行で新しいセッションを取らせない。 */
  let loggedOut = false;
  const listeners = new Set<() => void>();

  const set = (next: Session | null) => {
    session = next;

    for (const listener of listeners) {
      listener();
    }
  };

  const revokeBestEffort = (token: string): Effect.Effect<void> =>
    request(fetcher, "DELETE", "/v1/session", Ignored, {
      keepalive: true,
      token,
    }).pipe(Effect.ignore);

  const exchangeOnce = async (started: number): Promise<Session> => {
    const next = await runApi(
      request(fetcher, "POST", "/v1/session", SessionSchema)
    );

    if (started !== generation || loggedOut) {
      await runApi(revokeBestEffort(next.token));

      throw loggedOutError();
    }

    set(next);

    return next;
  };

  const refresh: Effect.Effect<Session, ApiFailure> = Effect.suspend(() =>
    loggedOut
      ? Effect.fail(loggedOutError())
      : Effect.tryPromise({
          catch: (error) =>
            error instanceof AccessExpired ||
            error instanceof ApiError ||
            error instanceof NetworkError
              ? error
              : new NetworkError({
                  message: "管理セッションを始められませんでした",
                }),
          try: async () => {
            if (inflight === null) {
              const pending = exchangeOnce(generation).finally(() => {
                if (inflight === pending) {
                  inflight = null;
                }
              });

              inflight = pending;
            }

            return await inflight;
          },
        })
  );

  const ensure = Effect.suspend(() => {
    if (loggedOut) {
      return Effect.fail(loggedOutError());
    }

    return session !== null && isFresh(session, clock())
      ? Effect.succeed(session)
      : refresh;
  });

  const usable = Effect.suspend(() => {
    if (loggedOut) {
      return Effect.fail(loggedOutError());
    }

    return session !== null && Date.parse(session.expiresAt) > clock()
      ? Effect.succeed(session)
      : ensure;
  });

  const logout = Effect.suspend(() => {
    const token = session?.token;

    loggedOut = true;
    generation += 1;
    inflight = null;
    set(null);

    return token === undefined ? Effect.void : revokeBestEffort(token);
  });

  return {
    current: () => session,
    ensure,
    logout,
    refresh,
    usable,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
};
