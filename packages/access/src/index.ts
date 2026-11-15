/**
 * Cloudflare Access の JWT から閲覧者のメールアドレスを得る。
 *
 * Access のアプリケーションを通ったリクエストには Cf-Access-Jwt-Assertion ヘッダが付く。
 * ヘッダが無いパス（public のページなど Access を通していないパス）でも、ログイン済みなら
 * ブラウザは同じ JWT を CF_Authorization Cookie で送ってくるので、そちらも同じ検証で受け付ける。
 * 署名（RS256、チームの公開鍵）・発行者・AUD・有効期限をすべて確かめ、1 つでも外れたら
 * 「閲覧者不明」として扱う。
 */
import { Data, Effect, Schema } from "effect";

/** チームドメイン（例: myteam.cloudflareaccess.com）と AUD は環境変数で与える。 */
export interface AccessConfig {
  readonly issuer: string;
  readonly certsUrl: string;
  readonly audiences: readonly string[];
}

class InvalidAccessToken extends Data.TaggedError("InvalidAccessToken")<{
  readonly reason: string;
}> {}

const ASSERTION_HEADER = "Cf-Access-Jwt-Assertion";
const AUTHORIZATION_COOKIE = "CF_Authorization";

/** 時計のずれの許容（秒）。 */
const CLOCK_SKEW_SECONDS = 60;

/** 公開鍵の再取得間隔。Access の鍵は重なりを持ってローテーションされる。 */
const JWKS_TTL_MS = 10 * 60 * 1000;

/** 未知の kid で取り直すときの最短間隔（偽の kid で鍵取得を連打させない）。 */
const JWKS_MIN_REFRESH_MS = 30 * 1000;

/** 取得に失敗したあと、次に取りに行くまでの間隔。 */
const JWKS_RETRY_MS = 5 * 1000;

/**
 * 1 リクエストで検証する Cookie の上限。これを超えて積まれていたら 1 つも検証せず匿名にする
 * （先頭から切り詰めると、パスの長い Cookie を先に送るブラウザの性質を使って本物を
 * 上限の外へ押し出し、押し込んだ側の JWT だけで同定させられるため）。
 */
const MAX_COOKIE_TOKENS = 4;

const HOSTNAME_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;

/**
 * 環境変数から Access の設定を組み立てる。どちらかが空なら null
 * （閲覧者を同定できないので public 以外は見えない側に倒れる）。
 * ACCESS_AUD はカンマ区切りで複数指定できる（ドメインごとにアプリを分けた場合）。
 */
export const readAccessConfig = (
  teamDomain: string | undefined,
  audience: string | undefined
): AccessConfig | null => {
  const host = (teamDomain ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//u, "")
    .replace(/\/+$/u, "");

  const audiences = (audience ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (!HOSTNAME_PATTERN.test(host) || audiences.length === 0) {
    return null;
  }

  const issuer = `https://${host}`;

  return { audiences, certsUrl: `${issuer}/cdn-cgi/access/certs`, issuer };
};

const readCookies = (header: string | null, name: string): string[] =>
  (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1))
    .filter((value) => value !== "");

/**
 * リクエストから Access の JWT の候補を取り出す。ヘッダがあればそれだけを使う。
 * 無ければ CF_Authorization Cookie をすべて候補にする: 全サイトが同じ親ドメインの下にあるので、
 * 別サイトの JS が Domain 属性付きで同名の Cookie を押し込める（先頭の 1 つだけを見ると、
 * 押し込まれた値で本物が隠れる）。
 */
export const readAccessTokens = (request: Request): readonly string[] => {
  const header = request.headers.get(ASSERTION_HEADER)?.trim() ?? "";

  if (header !== "") {
    return [header];
  }

  const tokens = [
    ...new Set(
      readCookies(request.headers.get("Cookie"), AUTHORIZATION_COOKIE)
    ),
  ];

  return tokens.length > MAX_COOKIE_TOKENS ? [] : tokens;
};

// --- 外部入力のスキーマ ----------------------------------------------------

const JwtHeader = Schema.fromJsonString(
  Schema.Struct({ alg: Schema.Literal("RS256"), kid: Schema.String })
);

const JwtClaims = Schema.fromJsonString(
  Schema.Struct({
    aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    email: Schema.optionalKey(Schema.String),
    exp: Schema.Finite,
    iss: Schema.String,
    nbf: Schema.optionalKey(Schema.Finite),
  })
);

const RsaJwk = Schema.Struct({
  e: Schema.String,
  kid: Schema.String,
  kty: Schema.Literal("RSA"),
  n: Schema.String,
});

/** JWKS の keys は RSA 以外も来うるので、要素ごとに検証して RSA だけを使う。 */
const JwksJson = Schema.fromJsonString(
  Schema.Struct({ keys: Schema.Array(Schema.Unknown) })
);

const invalid = (reason: string) => new InvalidAccessToken({ reason });

// --- 鍵の取得とキャッシュ ----------------------------------------------------

/** JWKS の取得（既定は fetch。テストでネットワークに出ないよう差し替える）。 */
export type FetchJwks = (url: string) => Promise<Response>;

const defaultFetchJwks: FetchJwks = async (url) => await fetch(url);

const RSA_ALGORITHM = { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" };

const importKey = (jwk: typeof RsaJwk.Type) =>
  Effect.tryPromise({
    catch: () => invalid(`unusable key ${jwk.kid}`),
    try: async () =>
      await crypto.subtle.importKey(
        "jwk",
        { alg: "RS256", e: jwk.e, ext: true, kty: "RSA", n: jwk.n },
        RSA_ALGORITHM,
        false,
        ["verify"]
      ),
  }).pipe(Effect.map((key) => [jwk.kid, key] as const));

const decodeRsaJwk = Schema.decodeUnknownOption(RsaJwk);

const importKeys = (keys: readonly unknown[]) =>
  Effect.forEach(
    keys.flatMap((key) => {
      const jwk = decodeRsaJwk(key);

      return jwk._tag === "Some" ? [jwk.value] : [];
    }),
    (jwk) => importKey(jwk).pipe(Effect.option)
  ).pipe(
    Effect.map(
      (entries) =>
        new Map(
          entries.flatMap((entry) =>
            entry._tag === "Some" ? [entry.value] : []
          )
        )
    )
  );

interface CachedKeys {
  readonly keys: ReadonlyMap<string, CryptoKey>;
  /** 最後に取得できた時刻（まだなら null）。 */
  readonly fetchedAt: number | null;
  /** 最後に取りに行った時刻（失敗を含む）。 */
  readonly attemptedAt: number;
}

const NO_KEYS: CachedKeys = {
  attemptedAt: Number.NEGATIVE_INFINITY,
  fetchedAt: null,
  keys: new Map(),
};

export interface KeyStore {
  readonly getKey: (
    certsUrl: string,
    kid: string
  ) => Effect.Effect<CryptoKey, InvalidAccessToken>;
}

/** 取り直すべきか: 未取得・期限切れ、または未知の kid（ローテーション直後。30 秒に 1 回まで）。 */
const wantsRefresh = (entry: CachedKeys, kid: string, at: number): boolean => {
  if (entry.fetchedAt === null || at - entry.fetchedAt >= JWKS_TTL_MS) {
    return true;
  }

  return !entry.keys.has(kid) && at - entry.fetchedAt >= JWKS_MIN_REFRESH_MS;
};

/**
 * チームの公開鍵（JWKS）を取ってキャッシュする。isolate 内で使い回す前提。
 * 取得に失敗しても手持ちの鍵は捨てず（鍵は重なりを持ってローテーションされる）、
 * 再試行は JWKS_RETRY_MS 空ける（JWKS が落ちている間に外向きの取得を連打しない）。
 */
export const makeKeyStore = (
  fetchJwks: FetchJwks = defaultFetchJwks,
  now: () => number = Date.now
): KeyStore => {
  const cache = new Map<string, CachedKeys>();

  const fetchKeys = (certsUrl: string) =>
    Effect.tryPromise({
      catch: () => invalid("JWKS fetch failed"),
      try: async () => {
        const response = await fetchJwks(certsUrl);

        if (!response.ok) {
          throw new Error(`JWKS responded ${response.status}`);
        }

        return await response.text();
      },
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(JwksJson)),
      Effect.mapError(() => invalid("JWKS is unavailable or malformed")),
      Effect.flatMap((document) => importKeys(document.keys))
    );

  const refresh = (certsUrl: string, entry: CachedKeys, at: number) =>
    fetchKeys(certsUrl).pipe(
      Effect.map((keys): CachedKeys => ({
        attemptedAt: at,
        fetchedAt: at,
        keys,
      })),
      Effect.catchTag("InvalidAccessToken", (failure) =>
        Effect.sync((): CachedKeys => {
          console.warn("access JWKS refresh failed:", failure.reason);

          return { ...entry, attemptedAt: at };
        })
      ),
      Effect.tap((next) =>
        Effect.sync(() => {
          cache.set(certsUrl, next);
        })
      )
    );

  return {
    getKey: (certsUrl, kid) =>
      Effect.gen(function* getKey() {
        const at = now();
        const cached = cache.get(certsUrl) ?? NO_KEYS;

        const due =
          wantsRefresh(cached, kid, at) &&
          at - cached.attemptedAt >= JWKS_RETRY_MS;

        const entry = due ? yield* refresh(certsUrl, cached, at) : cached;

        return entry.keys.get(kid) ?? (yield* invalid(`unknown kid ${kid}`));
      }),
  };
};

// --- 検証 ------------------------------------------------------------------

const base64UrlToBytes = (value: string): Uint8Array<ArrayBuffer> | null => {
  if (!BASE64URL_PATTERN.test(value)) {
    return null;
  }

  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));

    return Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0);
  } catch {
    return null;
  }
};

const base64UrlToText = (value: string): string | null => {
  const bytes = base64UrlToBytes(value);

  return bytes === null ? null : new TextDecoder().decode(bytes);
};

const decodePart = <S extends Schema.Decoder<unknown>>(
  schema: S,
  part: string,
  what: string
) =>
  Effect.fromNullishOr(base64UrlToText(part)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError(() => invalid(`malformed ${what}`))
  );

type Claims = typeof JwtClaims.Type;

const checkClaims = (
  claims: Claims,
  config: AccessConfig,
  nowSeconds: number
): string | null => {
  const audiences = [claims.aud].flat();

  if (claims.iss !== config.issuer) {
    return "issuer mismatch";
  }

  if (!audiences.some((aud) => config.audiences.includes(aud))) {
    return "audience mismatch";
  }

  if (claims.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
    return "expired";
  }

  if (
    claims.nbf !== undefined &&
    claims.nbf - CLOCK_SKEW_SECONDS > nowSeconds
  ) {
    return "not yet valid";
  }

  // サービストークン（機械アクセス）にはメールアドレスが無い。閲覧者としては扱わない。
  return claims.email === undefined || claims.email === "" ? "no email" : null;
};

const verifySignature = (
  key: CryptoKey,
  signingInput: string,
  signature: string
) => {
  const bytes = base64UrlToBytes(signature);

  if (bytes === null) {
    return Effect.fail(invalid("malformed signature"));
  }

  return Effect.tryPromise({
    catch: () => invalid("signature check failed"),
    try: async () =>
      await crypto.subtle.verify(
        RSA_ALGORITHM,
        key,
        bytes,
        new TextEncoder().encode(signingInput)
      ),
  }).pipe(
    Effect.filterOrFail(
      (valid) => valid,
      () => invalid("bad signature")
    ),
    Effect.asVoid
  );
};

/**
 * Access の JWT を検証して、閲覧者のメールアドレス（そのまま。正規化は呼び出し側）を返す。
 * nowSeconds は UNIX 秒。
 */
export const verifyAccessToken = (
  token: string,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
): Effect.Effect<string, InvalidAccessToken> =>
  Effect.gen(function* verify() {
    const [header, payload, signature, ...extra] = token.split(".");

    if (
      header === undefined ||
      payload === undefined ||
      signature === undefined ||
      extra.length > 0
    ) {
      return yield* invalid("not a JWT");
    }

    const { kid } = yield* decodePart(JwtHeader, header, "header");
    const claims = yield* decodePart(JwtClaims, payload, "claims");
    const key = yield* keyStore.getKey(config.certsUrl, kid);

    yield* verifySignature(key, `${header}.${payload}`, signature);

    const problem = checkClaims(claims, config, nowSeconds);

    if (problem !== null || claims.email === undefined) {
      return yield* invalid(problem ?? "no email");
    }

    return claims.email;
  });

/**
 * リクエストの閲覧者のメールアドレス（小文字）。候補の JWT を全部検証し、通ったものが
 * 1 人に定まるときだけ返す。別人の JWT が混ざっていたら（押し込まれた Cookie）同定しない。
 */
export const identifyViewer = (
  request: Request,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
): Effect.Effect<string | null> =>
  Effect.forEach(readAccessTokens(request), (token) =>
    verifyAccessToken(token, config, keyStore, nowSeconds).pipe(
      Effect.map((email) => email.trim().toLowerCase()),
      Effect.catchTag("InvalidAccessToken", (rejected) =>
        Effect.sync(() => {
          console.warn("access token rejected:", rejected.reason);

          return null;
        })
      )
    )
  ).pipe(
    Effect.map((emails) => {
      const verified = new Set(emails.filter((email) => email !== null));

      if (verified.size > 1) {
        console.warn("conflicting access identities; treating as anonymous");
      }

      return verified.size === 1 ? ([...verified][0] ?? null) : null;
    })
  );
