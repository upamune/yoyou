import { runApi } from "./api/client.ts";
import type { SessionStore } from "./api/session.ts";
import { flushPending } from "./deferred.ts";
import { session } from "./runtime.ts";

const ACCESS_LOGOUT_URL = "/cdn-cgi/access/logout";

interface LogoutDeps {
  readonly flush: () => void;
  readonly navigate: (url: string) => void;
  readonly session: SessionStore;
}

/**
 * 管理セッションを失効させ、Access からもログアウトする関数を作る。
 * 進行中のログアウトを重ねないよう 1 回にまとめる。
 */
export const makeLogout = (deps: LogoutDeps): (() => Promise<void>) => {
  let pending: Promise<void> | null = null;

  const run = async (): Promise<void> => {
    // 元に戻せる間だけ待っている失効などは、セッションを手放す前に送る。
    deps.flush();
    await runApi(deps.session.logout);
    deps.navigate(ACCESS_LOGOUT_URL);
  };

  return async () => {
    pending ??= run();
    await pending;
  };
};

/** 管理セッションを失効させ、Access からもログアウトする（Access のログアウトの URL へ移る）。 */
export const logout = makeLogout({
  flush: flushPending,
  navigate: (url) => {
    window.location.assign(url);
  },
  session,
});
