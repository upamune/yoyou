import { Effect } from "effect";

import type { Scope, TokenKind } from "./domain.ts";

/** 認証済みのトークン主体。 */
export interface Principal {
  readonly tokenId: string;
  readonly name: string;
  /** このトークンが代理する人のメールアドレス（招待の照合とサイト所有者に使う）。 */
  readonly ownerEmail: string | null;
  readonly namespaces: readonly string[];
  readonly scopes: readonly Scope[];
  /** api: 管理者が発行したトークン。session: POST /v1/session で得た短命の管理トークン。 */
  readonly kind: TokenKind;
}

const TOKEN_PREFIX = "yoyou_";
const TOKEN_BYTES = 32;

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");

const randomBytes = (length: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(length));

/** 推測できない乱数の文字列（32 バイトを base64url で 43 文字）。招待リンクのトークンにも使う。 */
export const generateSecret = (): string =>
  toBase64Url(randomBytes(TOKEN_BYTES));

/** 平文トークン。発行時に一度だけ返し、保存しない。 */
export const generateToken = (): string => `${TOKEN_PREFIX}${generateSecret()}`;

/** 公開 ID（<prefix>_ と 16 桁の hex）。トークンは tok、管理セッションは ses、招待リンクは lnk。 */
export const generatePublicId = (prefix: "lnk" | "ses" | "tok"): string =>
  `${prefix}_${toHex(randomBytes(8))}`;

/** トークンの公開 ID（一覧・監査ログ・失効に使う）。 */
export const generateTokenId = (): string => generatePublicId("tok");

/** D1 に保存するトークンのハッシュ（SHA-256 hex）。 */
export const hashToken = (token: string): Effect.Effect<string> =>
  Effect.promise(
    async () =>
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  ).pipe(Effect.map((digest) => toHex(new Uint8Array(digest))));

/** Authorization ヘッダから Bearer トークンを取り出す。 */
export const parseBearer = (header: string | undefined): string | null => {
  const match = /^Bearer\s+(?<token>\S+)\s*$/iu.exec(header ?? "");

  return match?.groups?.token ?? null;
};

const matchesPattern = (pattern: string, site: string): boolean => {
  if (pattern === "*") {
    return true;
  }

  return pattern.endsWith("*")
    ? site.startsWith(pattern.slice(0, -1))
    : site === pattern;
};

/** サイト名がトークンの名前空間に入っているか。 */
export const matchesNamespace = (
  namespaces: readonly string[],
  site: string
): boolean => namespaces.some((pattern) => matchesPattern(pattern, site));

/**
 * 名前空間に入れる予約語。これを持つトークンだけが、ownerEmail 宛ての
 * editor 招待で名前空間の外のサイトにもデプロイできる（エージェント用トークンが
 * 持ち主の招待を勝手に引き継がないよう、招待経由の権限は明示的に有効化する）。
 */
export const INVITED_NAMESPACE = "@invited";

/** 招待経由の権限に使うメールアドレス。有効化していなければ null。 */
export const invitationEmail = (principal: Principal): string | null =>
  principal.namespaces.includes(INVITED_NAMESPACE)
    ? principal.ownerEmail
    : null;

/** admin は全スコープを含む。 */
export const hasScope = (principal: Principal, scope: Scope): boolean =>
  principal.scopes.includes("admin") || principal.scopes.includes(scope);
