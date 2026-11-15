/** Identity（閲覧者の身元）と、ログイン・ログアウトの導線。 */
import { jsonRequest } from "./transport.ts";
import type { Transport } from "./transport.ts";

/** 配信 Worker のログイン・ログアウトの入口（API の置き場所とは別で、常にサイト直下）。 */
const LOGIN_PATH = "/_yoyou/login";
const LOGOUT_PATH = "/_yoyou/logout";

export interface Identity {
  readonly site: string;
  /** 匿名なら null。 */
  readonly email: string | null;
  /** 本人が登録した表示名。未登録・匿名なら null。 */
  readonly displayName: string | null;
  /** このサイトでの立場。招待されていない人・匿名は null。 */
  readonly role: "editor" | "owner" | "viewer" | null;
  /** 書き込み（DB・ファイル・Warehouse・ルームへの送信・AI）ができるか。 */
  readonly canWrite: boolean;
  readonly loginUrl: string;
}

export interface IdentityApi {
  readonly get: () => Promise<Identity>;
  /** このサイトでの自分の表示名を登録する（1〜64 文字）。匿名は YoyouError（401）。 */
  readonly setDisplayName: (
    displayName: string
  ) => Promise<{ readonly displayName: string; readonly email: string }>;
}

export const createIdentity = (transport: Transport): IdentityApi => ({
  get: async () => await transport.json("/identity"),
  setDisplayName: async (displayName) =>
    await transport.json(
      "/identity/profile",
      jsonRequest("PUT", JSON.stringify({ displayName }))
    ),
});

const currentPath = (transport: Transport): string => {
  const url = new URL(transport.location().href);

  return `${url.pathname}${url.search}`;
};

/** ログインへ遷移する。next（戻り先のパス）を省くと今のページに戻る。 */
export const login = (transport: Transport, next?: string): void => {
  const target = next ?? currentPath(transport);

  transport
    .location()
    .assign(`${LOGIN_PATH}?next=${encodeURIComponent(target)}`);
};

export const logout = (transport: Transport): void => {
  transport.location().assign(LOGOUT_PATH);
};
