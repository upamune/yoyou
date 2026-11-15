import { makeKeyStore } from "./index.ts";
import type { AccessConfig, KeyStore } from "./index.ts";

/** テスト用の Access 設定（実在しないチームドメイン）。 */
export const TEST_TEAM_DOMAIN = "test-team.cloudflareaccess.test";
export const TEST_AUD = "test-aud";

export const testAccessConfig: AccessConfig = {
  audiences: [TEST_AUD],
  certsUrl: `https://${TEST_TEAM_DOMAIN}/cdn-cgi/access/certs`,
  issuer: `https://${TEST_TEAM_DOMAIN}`,
};

/** Access が発行する JWT の claims（テストで使う範囲）。 */
export interface AccessClaims {
  readonly aud?: string | readonly string[];
  readonly email?: string;
  readonly exp?: number;
  readonly iat?: number;
  readonly iss?: string;
  readonly nbf?: number;
  readonly sub?: string;
  readonly type?: string;
}

export interface JwtHeaderFields {
  readonly alg?: string;
  readonly kid?: string;
  readonly typ?: string;
}

/** JWKS の 1 要素（公開鍵）。 */
export type TestJwk = JsonWebKey & { readonly kid: string };

const RSA = {
  hash: "SHA-256",
  modulusLength: 2048,
  name: "RSASSA-PKCS1-v1_5",
  publicExponent: new Uint8Array([1, 0, 1]),
};

/** base64url（パディングなし）。JWT の各区間の表現。 */
const toBase64Url = (bytes: Uint8Array): string =>
  btoa(bytes.reduce((binary, byte) => binary + String.fromCodePoint(byte), ""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/** JWT の 1 区間（JSON を base64url にしたもの）。 */
export const encodeSegment = (value: AccessClaims | JwtHeaderFields): string =>
  toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

export interface TestSigner {
  readonly kid: string;
  readonly jwk: TestJwk;
  readonly sign: (
    claims: AccessClaims,
    header?: JwtHeaderFields
  ) => Promise<string>;
}

export const createSigner = async (kid: string): Promise<TestSigner> => {
  const pair = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);

  if (!("privateKey" in pair)) {
    throw new Error("RSA の鍵ペアが作れない");
  }

  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);

  if (publicJwk instanceof ArrayBuffer) {
    throw new TypeError("JWK で書き出せない");
  }

  return {
    jwk: { ...publicJwk, kid },
    kid,
    sign: async (claims, header = {}) => {
      const input = `${encodeSegment({ alg: "RS256", kid, typ: "JWT", ...header })}.${encodeSegment(claims)}`;

      const signature = await crypto.subtle.sign(
        RSA,
        pair.privateKey,
        new TextEncoder().encode(input)
      );

      return `${input}.${toBase64Url(new Uint8Array(signature))}`;
    },
  };
};

/** Access が発行する JWT と同じ形の claims。 */
export const accessClaims = (
  email: string,
  nowSeconds: number,
  overrides: AccessClaims = {}
): AccessClaims => ({
  aud: [TEST_AUD],
  email,
  exp: nowSeconds + 3600,
  iat: nowSeconds,
  iss: `https://${TEST_TEAM_DOMAIN}`,
  nbf: nowSeconds,
  sub: "test-subject",
  type: "app",
  ...overrides,
});

export interface FakeJwks {
  readonly keyStore: KeyStore;
  /** これまでに JWKS を取りに行った回数。 */
  readonly fetchCount: () => number;
  readonly setKeys: (keys: readonly TestJwk[]) => void;
}

/** ネットワークに出ずに JWKS を返す鍵ストア。 */
export const fakeJwks = (
  keys: readonly TestJwk[],
  now: () => number = Date.now
): FakeJwks => {
  let current = keys;
  let count = 0;

  return {
    fetchCount: () => count,
    keyStore: makeKeyStore(async (url) => {
      count += 1;

      if (url !== testAccessConfig.certsUrl) {
        throw new Error(`unexpected JWKS url ${url}`);
      }

      return await Promise.resolve(Response.json({ keys: current }));
    }, now),
    setKeys: (next) => {
      current = next;
    },
  };
};
