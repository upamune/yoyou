/**
 * ログインの流れで配信 Worker が扱う Cookie（ログイン CSRF 対策）。
 * 閲覧者の JWT を載せる Cookie そのものは packages/access（API Worker と共有）。
 *
 * 1. /_yoyou/login（Access は掛けない）: 使い捨ての state を `__Host-` の Cookie に置き、
 *    別サイトが親ドメインに押し込んだ CF_Authorization を消してから /_yoyou/auth?state= へ送る
 * 2. /_yoyou/auth（Access を掛ける）: state が Cookie と一致するときだけ、Access が付けたヘッダの
 *    JWT を閲覧者の Cookie に載せ替える
 *
 * 別サイトが閲覧者を /_yoyou/auth へ直接送っても、state の Cookie はそのホストでしか置けないので通らない。
 */
import { readCookieValues } from "@yoyou/access";

import { AUTH_PATH } from "./path.ts";

export const LOGIN_STATE_COOKIE = "__Host-yoyou-login";

/** ログインを始めてから Access のメール認証を終えるまでの猶予。 */
const LOGIN_STATE_TTL_SECONDS = 10 * 60;

const STATE_BYTES = 32;

/** 32 バイトを base64url（パディングなし）にした長さ。 */
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const STATE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

export const newLoginState = (): string =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(STATE_BYTES)));

export const loginStateCookie = (state: string): string =>
  `${LOGIN_STATE_COOKIE}=${state}; Max-Age=${LOGIN_STATE_TTL_SECONDS}; ${STATE_ATTRIBUTES}`;

export const clearLoginStateCookie = (): string =>
  `${LOGIN_STATE_COOKIE}=; Max-Age=0; ${STATE_ATTRIBUTES}`;

/** クエリの state が、このブラウザに入口で置いたもの（1 つだけ）と一致するか。 */
export const matchesLoginState = (
  request: Request,
  state: string | null
): boolean => {
  const issued = readCookieValues(
    request.headers.get("Cookie"),
    LOGIN_STATE_COOKIE
  );

  return (
    state !== null &&
    STATE_PATTERN.test(state) &&
    issued.length === 1 &&
    issued[0] === state
  );
};

/**
 * 別サイトの JS が親ドメイン（Domain=<BASE_DOMAIN>）に押し込める CF_Authorization のうち、
 * /_yoyou/auth に届くパスのもの。Access はそのパスでこの Cookie を自分で受け付けるので、
 * 送る前に消す。Partitioned の Cookie は別物として扱われるので、そちらも消す。
 * Access 自身の Cookie はホスト限定なので、これでは消えない。
 */
const TOSSABLE_COOKIE_PATHS = ["/", "/_yoyou", "/_yoyou/", AUTH_PATH];

export const clearTossedAccessCookies = (baseDomain: string): string[] =>
  TOSSABLE_COOKIE_PATHS.flatMap((path) => {
    const cookie = `CF_Authorization=; Domain=${baseDomain}; Path=${path}; Max-Age=0; Secure`;

    return [cookie, `${cookie}; SameSite=None; Partitioned`];
  });
