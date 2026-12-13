/**
 * Cloudflare Access の JWT から閲覧者のメールアドレスを得る。
 *
 * 取り出す経路は 2 つで、Access が付けた Cf-Access-Jwt-Assertion ヘッダを優先する。
 * - ヘッダ: Access のアプリを通ったリクエストに Access が付ける。ブラウザの別オリジンのページは
 *   このヘッダを付けたリクエストを送れない（独自のヘッダはプリフライトが要り、yoyou は許可しない）
 * - `__Host-` Cookie: Access のアプリはログイン導線（/_yoyou/auth）だけに掛けるので、ふつうの
 *   ページと API のリクエストにはヘッダが無い。そこで導線を通ったときのヘッダの JWT を、配信 Worker が
 *   このホスト専用の Cookie に載せ替え（./session.ts）、以後はその Cookie で同定する
 *
 * Access 自身の CF_Authorization Cookie は使わない: 全サイトが同じ親ドメインの下にあるので、
 * 別サイトの JS が `Domain=<親ドメイン>` 付きで自分の JWT を押し込め、閲覧者を押し込んだ側の
 * 身元でログインさせられる（ログイン CSRF）。`__Host-` の Cookie は Domain 属性を持てず、
 * 別のホストからは置けない。
 *
 * 署名（RS256、チームの公開鍵）・発行者・AUD・有効期限をすべて確かめ、1 つでも外れたら
 * 「閲覧者不明」として扱う。
 */
import { Data, Effect, Option, Schema } from "effect";

import { isSiteSessionToken, SESSION_COOKIE } from "./session.ts";

export {
  clearSessionCookie,
  hashTokenHex,
  isSiteSessionToken,
  newSiteSessionToken,
  SESSION_COOKIE,
  sessionCookie,
} from "./session.ts";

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

/** AUD の並び（カンマ区切り。前後の空白と空の要素を落とす）。 */
export const parseAudiences = (raw: string | undefined): readonly string[] =>
  (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

/**
 * 管理用の AUD（ADMIN_ACCESS_AUD）とサイトのログイン用の AUD（ACCESS_AUD）に共通のものがあるか。
 * 重なっていると、サイトを見るためにログインした JWT で管理セッションを交換できてしまう。
 */
export const sharesAudience = (
  admin: string | undefined,
  site: string | undefined
): boolean => {
  const siteAudiences = new Set(parseAudiences(site));

  return parseAudiences(admin).some((aud) => siteAudiences.has(aud));
};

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

  const audiences = parseAudiences(audience);

  if (!HOSTNAME_PATTERN.test(host) || audiences.length === 0) {
    return null;
  }

  const issuer = `https://${host}`;

  return { audiences, certsUrl: `${issuer}/cdn-cgi/access/certs`, issuer };
};

/** Cookie ヘッダの区切りの空白（ASCII の SP と HTAB だけ）。 */
const COOKIE_PADDING = /^[ \t]+|[ \t]+$/gu;

/**
 * Cookie ヘッダから name の値をすべて取り出す（空の値は除く）。
 *
 * 名前は厳密に比べ、前後から落とすのは ASCII の SP / HTAB だけにする。String#trim は
 * U+2000 などの Unicode の空白も落とすので、別サイトが `\u2000__Host-…` という名前で
 * （ブラウザの `__Host-` の検査をすり抜けて）押し込んだ Cookie を `__Host-…` と読んでしまう。
 */
export const readCookieValues = (
  header: string | null,
  name: string
): string[] =>
  (header ?? "")
    .split(";")
    .map((part) => part.replaceAll(COOKIE_PADDING, ""))
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1))
    .filter((value) => value !== "");

/** Access が付けた Cf-Access-Jwt-Assertion ヘッダ（無い・空なら null）。 */
export const readAccessAssertion = (request: Request): string | null => {
  const header = request.headers.get(ASSERTION_HEADER)?.trim() ?? "";

  return header === "" ? null : header;
};

/**
 * リクエストの `__Host-` の Cookie の JWT の候補。`__Host-` の Cookie は Path=/ のホスト限定で
 * 本来 1 つしか届かないが、2 つ以上届いたら（ブラウザの検査の穴などで押し込まれたもの）
 * 先頭の 1 つだけを信じず、全部を検証して食い違えば同定しない。
 */
export const readSessionTokens = (request: Request): readonly string[] => {
  const tokens = [
    ...new Set(readCookieValues(request.headers.get("Cookie"), SESSION_COOKIE)),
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

const decodeJwksJson = Schema.decodeUnknownOption(JwksJson);
const decodeRsaJwk = Schema.decodeUnknownOption(RsaJwk);

const importRsaKey = async (
  jwk: typeof RsaJwk.Type
): Promise<readonly [string, CryptoKey] | null> => {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { alg: "RS256", e: jwk.e, ext: true, kty: "RSA", n: jwk.n },
      RSA_ALGORITHM,
      false,
      ["verify"]
    );

    return [jwk.kid, key];
  } catch {
    return null;
  }
};

const importJwksKeys = async (
  rawKeys: readonly unknown[]
): Promise<ReadonlyMap<string, CryptoKey>> => {
  const jwks = rawKeys.flatMap((item) => {
    const parsed = decodeRsaJwk(item);

    return parsed._tag === "Some" ? [parsed.value] : [];
  });

  const imported = await Promise.all(jwks.map(importRsaKey));

  return new Map(imported.filter((pair) => pair !== null));
};

const fetchJwksKeys = async (
  fetchJwks: FetchJwks,
  certsUrl: string
): Promise<ReadonlyMap<string, CryptoKey> | null> => {
  try {
    const response = await fetchJwks(certsUrl);

    if (!response.ok) {
      console.warn(
        "access JWKS refresh failed:",
        `JWKS responded ${response.status}`
      );

      return null;
    }

    const decoded = Option.getOrNull(decodeJwksJson(await response.text()));

    if (decoded === null) {
      console.warn("access JWKS refresh failed:", "JWKS is malformed");

      return null;
    }

    return await importJwksKeys(decoded.keys);
  } catch {
    console.warn("access JWKS refresh failed:", "JWKS fetch failed");

    return null;
  }
};

interface CachedKeys {
  readonly keys: ReadonlyMap<string, CryptoKey>;
  /** 最後に取得できた時刻（まだなら null）。 */
  readonly fetchedAt: number | null;
  /** 最後に取りに行った時刻（失敗を含む）。 */
  readonly attemptedAt: number;
  /** キャッシュ更新の世代番号（古い並行更新で新しい状態を上書きしない）。 */
  readonly version: number;
}

const NO_KEYS: CachedKeys = {
  attemptedAt: Number.NEGATIVE_INFINITY,
  fetchedAt: null,
  keys: new Map(),
  version: 0,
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

/** 期限内で既知の kid なら、進行中の未知 kid 再取得を待たずにそのまま返す。 */
const freshKnownKey = (
  entry: CachedKeys,
  kid: string,
  at: number
): CryptoKey | null => {
  if (entry.fetchedAt === null || at - entry.fetchedAt >= JWKS_TTL_MS) {
    return null;
  }

  return entry.keys.get(kid) ?? null;
};

/**
 * チームの公開鍵（JWKS）を取ってキャッシュする。isolate 内で使い回す前提。
 * 取得に失敗しても手持ちの鍵は捨てず（鍵は重なりを持ってローテーションされる）、
 * 再試行は JWKS_RETRY_MS 空ける（JWKS が落ちている間に外向きの取得を連打しない）。
 * 同じ certsUrl への並行する再取得は 1 本にまとめ（inFlight）、取得開始前に attemptedAt を
 * 記録して、偽造 JWT の同時送信でスロットルを迂回させない。
 */
export const makeKeyStore = (
  fetchJwks: FetchJwks = defaultFetchJwks,
  now: () => number = Date.now
): KeyStore => {
  const cache = new Map<string, CachedKeys>();

  const inFlight = new Map<
    string,
    { readonly promise: Promise<CachedKeys>; readonly version: number }
  >();

  const commit = (
    certsUrl: string,
    attemptVersion: number,
    startedAt: number,
    keys: ReadonlyMap<string, CryptoKey> | null
  ): CachedKeys => {
    const latest = cache.get(certsUrl) ?? NO_KEYS;

    if (latest.version > attemptVersion) {
      return latest;
    }

    const attemptedAt = Math.max(latest.attemptedAt, startedAt, now());

    const next: CachedKeys =
      keys === null
        ? { ...latest, attemptedAt, version: attemptVersion }
        : {
            attemptedAt,
            fetchedAt: startedAt,
            keys,
            version: attemptVersion,
          };

    cache.set(certsUrl, next);

    return next;
  };

  const startRefresh = (
    certsUrl: string,
    cached: CachedKeys,
    startedAt: number
  ): Effect.Effect<CachedKeys> => {
    const attemptVersion = cached.version + 1;

    cache.set(certsUrl, {
      ...cached,
      attemptedAt: startedAt,
      version: attemptVersion,
    });

    const promise = (async (): Promise<CachedKeys> => {
      try {
        const keys = await fetchJwksKeys(fetchJwks, certsUrl);

        return commit(certsUrl, attemptVersion, startedAt, keys);
      } finally {
        if (inFlight.get(certsUrl)?.version === attemptVersion) {
          inFlight.delete(certsUrl);
        }
      }
    })();

    inFlight.set(certsUrl, { promise, version: attemptVersion });

    return Effect.promise(async () => await promise);
  };

  const resolveEntry = (
    certsUrl: string,
    kid: string,
    at: number
  ): Effect.Effect<CachedKeys> => {
    const cached = cache.get(certsUrl) ?? NO_KEYS;
    const existing = inFlight.get(certsUrl);

    if (existing !== undefined) {
      return Effect.promise(async () => await existing.promise);
    }

    const due =
      wantsRefresh(cached, kid, at) && at - cached.attemptedAt >= JWKS_RETRY_MS;

    return due ? startRefresh(certsUrl, cached, at) : Effect.succeed(cached);
  };

  return {
    getKey: (certsUrl, kid) =>
      Effect.gen(function* getKey() {
        const at = now();
        const cached = cache.get(certsUrl) ?? NO_KEYS;
        const fresh = freshKnownKey(cached, kid, at);

        if (fresh !== null) {
          return fresh;
        }

        const entry = yield* resolveEntry(certsUrl, kid, at);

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

/** 検証を通った JWT から読み取ったもの。 */
export interface VerifiedAccessToken {
  /** メールアドレス（そのまま。正規化は呼び出し側）。 */
  readonly email: string;
  /** 有効期限（UNIX 秒）。 */
  readonly expiresAt: number;
}

/**
 * Access の JWT を検証して、閲覧者のメールアドレスと有効期限を返す。nowSeconds は UNIX 秒。
 */
export const verifyAccessToken = (
  token: string,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
): Effect.Effect<VerifiedAccessToken, InvalidAccessToken> =>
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

    return { email: claims.email, expiresAt: claims.exp };
  });

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** 検証に失敗した JWT はログに理由だけ残して null にする（未ログインと同じ扱い）。 */
const verifyOrNull = (
  token: string,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
): Effect.Effect<VerifiedAccessToken | null> =>
  verifyAccessToken(token, config, keyStore, nowSeconds).pipe(
    Effect.catchTag("InvalidAccessToken", (rejected) =>
      Effect.sync(() => {
        console.warn("access token rejected:", rejected.reason);

        return null;
      })
    )
  );

/** ログイン導線で Access が付けたヘッダから得た、Cookie に載せ替える JWT。 */
export interface AccessLogin {
  readonly token: string;
  /** メールアドレス（小文字）。 */
  readonly email: string;
  /** 有効期限（UNIX 秒）。 */
  readonly expiresAt: number;
}

/**
 * ログイン導線（Access のアプリを掛けたパス）で、Access が付けたヘッダの JWT を検証する。
 * Cookie は見ない（別サイトから押し込める Cookie を、このホスト専用の Cookie に昇格させないため）。
 */
export const identifyLogin = (
  request: Request,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
): Effect.Effect<AccessLogin | null> => {
  const token = readAccessAssertion(request);

  if (token === null) {
    return Effect.succeed(null);
  }

  return verifyOrNull(token, config, keyStore, nowSeconds).pipe(
    Effect.map((verified) =>
      verified === null
        ? null
        : {
            email: normalizeEmail(verified.email),
            expiresAt: verified.expiresAt,
            token,
          }
    )
  );
};

const verifiedEmail = (
  token: string,
  config: AccessConfig,
  keyStore: KeyStore,
  nowSeconds: number
) =>
  verifyOrNull(token, config, keyStore, nowSeconds).pipe(
    Effect.map((verified) =>
      verified === null ? null : normalizeEmail(verified.email)
    )
  );

const conflicting = (): null => {
  console.warn("conflicting access identities; treating as anonymous");

  return null;
};

/**
 * 検証を通った身元から閲覧者を決める。header はヘッダの JWT の身元（無い・通らなければ null）、
 * cookies は Cookie の JWT のうち通ったものの身元。
 *
 * - ヘッダを優先する。Cookie は「ヘッダと別人を指していないか」の照合にだけ使う
 * - ヘッダが無ければ Cookie。Cookie どうしが別人なら同定しない（押し込まれた Cookie）
 * - ヘッダと Cookie が別人なら同定しない。Access のヘッダは Access 自身の CF_Authorization Cookie
 *   から作られ、その Cookie は別サイトから押し込めるので、押し込みでヘッダの身元が変わっても、
 *   押し込めない `__Host-` Cookie を持つ閲覧者を押し込んだ側の身元にはしない
 */
export const resolveViewer = (
  header: string | null,
  cookies: ReadonlySet<string>
): string | null => {
  if (cookies.size > 1) {
    return conflicting();
  }

  const [cookie] = cookies;

  if (header === null) {
    return cookie ?? null;
  }

  return cookie === undefined || cookie === header ? header : conflicting();
};

/** ホスト限定の不透明サイトセッショントークン（ys_…）からメールアドレスを解決する関数。 */
export type ResolveSiteSession<E = never> = (
  token: string
) => Effect.Effect<string | null, E>;

const resolveCookieToken = <E>(
  token: string,
  config: AccessConfig | null,
  keyStore: KeyStore,
  nowSeconds: number,
  resolveSiteSession?: ResolveSiteSession<E>
): Effect.Effect<string | null, E> => {
  if (isSiteSessionToken(token)) {
    return resolveSiteSession === undefined
      ? Effect.succeed(null)
      : resolveSiteSession(token).pipe(
          Effect.map((email) => (email === null ? null : normalizeEmail(email)))
        );
  }

  return config === null
    ? Effect.succeed(null)
    : verifiedEmail(token, config, keyStore, nowSeconds);
};

/**
 * リクエストの閲覧者のメールアドレス（小文字）。Access のヘッダと `__Host-` の Cookie（ホスト限定の
 * 不透明セッション、または Access JWT）をすべて検証し、resolveViewer の規則で 1 人に定まるときだけ返す。
 */
export const identifyViewer = <E = never>(
  request: Request,
  config: AccessConfig | null,
  keyStore: KeyStore,
  nowSeconds: number,
  resolveSiteSession?: ResolveSiteSession<E>
): Effect.Effect<string | null, E> =>
  Effect.gen(function* identify() {
    const assertion = readAccessAssertion(request);

    const header =
      assertion === null || config === null
        ? null
        : yield* verifiedEmail(assertion, config, keyStore, nowSeconds);

    const cookies = yield* Effect.forEach(readSessionTokens(request), (token) =>
      resolveCookieToken(
        token,
        config,
        keyStore,
        nowSeconds,
        resolveSiteSession
      )
    );

    return resolveViewer(
      header,
      new Set(cookies.filter((email) => email !== null))
    );
  });

const decodeClaimsOption = Schema.decodeUnknownOption(JwtClaims);

/**
 * 検証する前の JWT から、閲覧者になりそうなメールアドレス（小文字）を読む。署名も期限も見ないので、
 * 権限の判定には使わない。D1 の照会を検証と並べて先に組み立てる（招待の行を同じ往復で引いておく）
 * ためだけに使い、その結果は identifyViewer で検証したメールアドレスと一致したときだけ使う。
 * identifyViewer と同じく、ヘッダがあればヘッダ、無ければ 1 つだけ届いた Cookie。
 */
export const peekViewerEmail = (request: Request): string | null => {
  const sessions = readSessionTokens(request);

  const token =
    readAccessAssertion(request) ??
    (sessions.length === 1 ? (sessions[0] ?? null) : null);

  const payload = token?.split(".")[1];

  const text = payload === undefined ? null : base64UrlToText(payload);

  if (text === null) {
    return null;
  }

  const claims = Option.getOrNull(decodeClaimsOption(text));

  return claims?.email === undefined ? null : normalizeEmail(claims.email);
};

/** 公開期間は開始を含み終了を含まない。期間外はパス規則にかかわらず private。 */
export const inPublicationWindow = (
  {
    publishFrom,
    publishUntil,
  }: {
    readonly publishFrom: string | null;
    readonly publishUntil: string | null;
  },
  nowSeconds: number
): boolean =>
  (publishFrom === null || Date.parse(publishFrom) <= nowSeconds * 1000) &&
  (publishUntil === null || nowSeconds * 1000 < Date.parse(publishUntil));
