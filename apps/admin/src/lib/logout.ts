import { runApi } from "./api/client.ts";
import { flushPending } from "./deferred.ts";
import { session } from "./runtime.ts";

/** 管理セッションを失効させ、Access からもログアウトする（Access のログアウトの URL へ移る）。 */
export const logout = async (): Promise<void> => {
  // 元に戻せる間だけ待っている失効などは、セッションを手放す前に送る。
  flushPending();
  await runApi(session.logout);
  window.location.assign("/cdn-cgi/access/logout");
};
