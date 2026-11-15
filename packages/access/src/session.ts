/**
 * Access の JWT を載せる、このホスト専用の Cookie。
 *
 * `__Host-` で始まる名前の Cookie は、ブラウザが Secure・Path=/・Domain 属性なしの
 * ときだけ受け付ける。Domain を持てないので、同じ親ドメインの別サイトからは置けない。
 * 配信 Worker がログイン導線（/_yoyou/login）で発行し、配信 Worker と API Worker
 * （同じホストの /_yoyou/api/）が閲覧者の同定に使う。
 */

export const SESSION_COOKIE = "__Host-yoyou-access";

/**
 * - HttpOnly: サイトの JS から JWT を読ませない
 * - SameSite=Lax: 別ドメインのページからの POST などには付けない。全サイトは互いに
 *   same-site なので別サイトからの書き込みはこれでは防げず、API Worker が Origin で拒む。
 *   Strict にしないのは、メールなど外からのリンクで開いたときに招待されたページが 404 になるため
 */
const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

/** JWT を載せる Set-Cookie の値。寿命は JWT の残り時間（maxAgeSeconds）に合わせる。 */
export const sessionCookie = (token: string, maxAgeSeconds: number): string =>
  `${SESSION_COOKIE}=${token}; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; ${ATTRIBUTES}`;

/** Cookie を消す Set-Cookie の値（ログアウト）。 */
export const clearSessionCookie = (): string =>
  `${SESSION_COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;
