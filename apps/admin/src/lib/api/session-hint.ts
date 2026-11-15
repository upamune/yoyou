/** 管理セッションを始められなかったときの、原因ごとの次の手（session-gate.tsx が出す）。 */
import { AccessExpired } from "./access-expired.ts";
import { ApiError } from "./api-error.ts";

export const sessionHint = (error: Error): string => {
  if (error instanceof AccessExpired) {
    return "Access のログインが切れています。読み込み直すと Access のログイン画面に進みます。";
  }

  if (error instanceof ApiError && error.status === 503) {
    return "API Worker の ADMIN_ACCESS_AUD が空か、サイトのログイン用の ACCESS_AUD と重なっています（docs/SETUP.md の手順 8・9）。";
  }

  if (error instanceof ApiError && error.status === 401) {
    return "Access の JWT を検証できませんでした。管理画面の Access アプリの AUD が ADMIN_ACCESS_AUD に入っているかを確かめてください（docs/SETUP.md の手順 9）。";
  }

  return "管理 API に届きませんでした。admin Worker のサービスバインディング（API → yoyou-api）を確かめてください。";
};
