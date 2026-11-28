/**
 * 閲覧者のセッションを載せる、このホスト専用の Cookie。
 *
 * `__Host-` で始まる名前の Cookie は、ブラウザが Secure・Path=/・Domain 属性なしの
 * ときだけ受け付ける。Domain を持てないので、同じ親ドメインの別サイトからは置けない。
 * 配信 Worker がログイン導線（/_yoyou/auth）で管理ホスト発行の単回使用認可コードと引き換えに
 * 不透明なホスト限定セッション（ys_…）を発行し、配信 Worker と API Worker
 * （同じホストの /_yoyou/api/）が閲覧者の同定に使う。
 */
import { Effect } from "effect";

export const SESSION_COOKIE = "__Host-yoyou-access";

/** サイト単位のホスト限定セッション（D1 の site_sessions にハッシュを保存する不透明トークン）の接頭辞。 */
const SITE_SESSION_PREFIX = "ys_";

const SESSION_BYTES = 32;

const SITE_SESSION_PATTERN = /^ys_[A-Za-z0-9_-]{43}$/u;

/**
 * - HttpOnly: サイトの JS からセッション値を読ませない
 * - SameSite=Lax: 別ドメインのページからの POST などには付けない。全サイトは互いに
 *   same-site なので別サイトからの書き込みはこれでは防げず、API Worker が Origin で拒む。
 *   Strict にしないのは、メールなど外からのリンクで開いたときに招待されたページが 404 になるため
 */
const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** 配信 Worker が発行する不透明なサイトセッショントークン（ys_ + 32 バイト乱数の base64url）。 */
export const newSiteSessionToken = (): string =>
  `${SITE_SESSION_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(SESSION_BYTES)))}`;

/** 配信 Worker が発行したサイトセッショントークンの形式か。 */
export const isSiteSessionToken = (token: string): boolean =>
  SITE_SESSION_PATTERN.test(token);

/** D1 に保存・照合するトークン / 認可コード / state のハッシュ（SHA-256 hex）。 */
export const hashTokenHex = (token: string): Effect.Effect<string> =>
  Effect.promise(
    async () =>
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  ).pipe(Effect.map((digest) => toHex(new Uint8Array(digest))));

/** セッションを載せる Set-Cookie の値。寿命は Access セッションの残り時間（maxAgeSeconds）に合わせる。 */
export const sessionCookie = (token: string, maxAgeSeconds: number): string =>
  `${SESSION_COOKIE}=${token}; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; ${ATTRIBUTES}`;

/** Cookie を消す Set-Cookie の値（ログアウト）。 */
export const clearSessionCookie = (): string =>
  `${SESSION_COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;
