/**
 * ログインの流れで配信 Worker が扱う Cookie と認可パラメータ（ログイン CSRF・すり替え対策）。
 * 閲覧者のセッションを載せる Cookie そのものは packages/access（API Worker と共有）。
 *
 * 1. /_yoyou/login（サイトホスト、Access は掛けない）: 使い捨ての state を `__Host-` の Cookie に置き、
 *    管理ホスト（admin.<BASE_DOMAIN> または AUTH_ORIGIN）の /auth/site へ送る
 * 2. 管理ホストの /auth/site（ADMIN_ACCESS_AUD の Access で保護）: Access アサーションからメールを確定し、
 *    対象サイトホスト・state・メールに結び付けた短命・単回使用の認可コードを D1 に保存して /_yoyou/auth へ戻す
 * 3. /_yoyou/auth（サイトホスト、Access は掛けない）: state の Cookie を照合し、認可コードを D1 で
 *    原子的に消費して初めてホスト限定の不透明セッション（__Host-yoyou-access）を発行する
 */
import { readCookieValues } from "@yoyou/access";

import { parseSiteSubdomain } from "./lib.ts";

export const LOGIN_STATE_COOKIE = "__Host-yoyou-login";

/** 管理ホスト側の認証エンドポイント。 */
export const ADMIN_AUTH_PATH = "/auth/site";

/** ログインを始めてから管理ホストの認証を終えるまでの猶予。 */
const LOGIN_STATE_TTL_SECONDS = 10 * 60;

const STATE_BYTES = 32;

/** 32 バイトを base64url（パディングなし）にした長さ（state と認可コードで共通）。 */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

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

/** クエリの認可コードが発行形式（43 文字の base64url）か。 */
export const isAuthCode = (code: string | null): code is string =>
  code !== null && SECRET_PATTERN.test(code);

/** クエリの state が、このブラウザに入口で置いたもの（1 つだけ）と一致するか。 */
export const matchesLoginState = (
  request: Request,
  state: string | null
): state is string => {
  const issued = readCookieValues(
    request.headers.get("Cookie"),
    LOGIN_STATE_COOKIE
  );

  return (
    state !== null &&
    SECRET_PATTERN.test(state) &&
    issued.length === 1 &&
    issued[0] === state
  );
};

const isBareHttpsOrigin = (url: URL): boolean =>
  url.protocol === "https:" &&
  url.pathname === "/" &&
  url.search === "" &&
  url.hash === "" &&
  url.username === "" &&
  url.password === "";

/**
 * 環境変数 AUTH_ORIGIN を検証してオリジン（https://...）に正規化する。
 * ユーザーサイトのサブドメインや https 以外、パス・クエリ付きは拒否して null を返す。
 */
export const parseAuthOrigin = (
  raw: string | undefined,
  baseDomain: string
): string | null => {
  const trimmed = raw?.trim() ?? "";

  if (trimmed === "") {
    return null;
  }

  try {
    const url = new URL(trimmed);

    return isBareHttpsOrigin(url) &&
      parseSiteSubdomain(url.hostname, baseDomain) === null
      ? url.origin
      : null;
  } catch {
    return null;
  }
};
