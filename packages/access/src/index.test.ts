import { Deferred, Effect, Exit } from "effect";
import { beforeAll, describe, expect, it } from "vitest";

import {
  clearSessionCookie,
  hashTokenHex,
  identifyLogin,
  identifyViewer,
  isSiteSessionToken,
  makeKeyStore,
  newSiteSessionToken,
  peekViewerEmail,
  readAccessConfig,
  readCookieValues,
  readSessionTokens,
  sharesAudience,
  resolveViewer,
  SESSION_COOKIE,
  sessionCookie,
  verifyAccessToken,
} from "./index.ts";
import type { KeyStore } from "./index.ts";
import {
  accessClaims,
  createSigner,
  encodeSegment,
  fakeJwks,
  TEST_AUD,
  TEST_TEAM_DOMAIN,
  testAccessConfig,
} from "./testing.ts";
import type { TestJwk, TestSigner } from "./testing.ts";

const NOW = 1_800_000_000;

const reasonOf = (exit: Exit.Exit<unknown, { reason: string }>) =>
  Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "success";

/** 鍵ストアを共有して、同じ claims の JWT を検証する。 */
const verifierFor = (keyStore: KeyStore) => async (signer: TestSigner) => {
  const token = await signer.sign(accessClaims("a@example.test", NOW));

  const exit = await Effect.runPromiseExit(
    verifyAccessToken(token, testAccessConfig, keyStore, NOW)
  );

  return Exit.isSuccess(exit);
};

describe(readAccessConfig, () => {
  it("チームドメインと AUD から発行者と鍵の URL を作る", () => {
    expect(readAccessConfig(TEST_TEAM_DOMAIN, TEST_AUD)).toStrictEqual(
      testAccessConfig
    );
  });

  it("https:// や末尾の / を付けて書いても同じ", () => {
    expect(
      readAccessConfig(`https://${TEST_TEAM_DOMAIN}/`, ` ${TEST_AUD} `)
    ).toStrictEqual(testAccessConfig);
  });

  it("AUD はカンマ区切りで複数", () => {
    expect(readAccessConfig(TEST_TEAM_DOMAIN, "a, b")?.audiences).toStrictEqual(
      ["a", "b"]
    );
  });

  it.each([
    [undefined, TEST_AUD],
    [TEST_TEAM_DOMAIN, undefined],
    ["", TEST_AUD],
    [TEST_TEAM_DOMAIN, " , "],
    ["not a host/", TEST_AUD],
  ])("未設定・不正なら null (%j, %j)", (team, aud) => {
    expect(readAccessConfig(team, aud)).toBeNull();
  });
});

const requestWith = (headers: Record<string, string>) =>
  new Request("https://x.test/", { headers });

/** 同名のセッション Cookie を count 個並べた Cookie ヘッダ。 */
const cookies = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `${SESSION_COOKIE}=t${index}`
  ).join("; ");

describe(sharesAudience, () => {
  it("カンマ区切りの AUD に共通のものがあれば true", () => {
    expect(sharesAudience("admin-aud, shared", "site-aud,shared")).toBeTruthy();
  });

  it("重ならない・空なら false", () => {
    expect(sharesAudience("admin-aud", "site-aud")).toBeFalsy();
    expect(sharesAudience("", "site-aud")).toBeFalsy();
    expect(sharesAudience(undefined, undefined)).toBeFalsy();
  });
});

describe(readSessionTokens, () => {
  it("ヘッダの有無にかかわらず __Host- の Cookie をすべて候補にする", () => {
    expect(
      readSessionTokens(
        requestWith({
          "Cf-Access-Jwt-Assertion": "from-header",
          Cookie: `${SESSION_COOKIE}=first; a=1; ${SESSION_COOKIE}=second; ${SESSION_COOKIE}=second`,
        })
      )
    ).toStrictEqual(["first", "second"]);
  });

  it("CF_Authorization Cookie（別サイトから押し込める）は候補にしない", () => {
    expect(
      readSessionTokens(
        requestWith({
          Cookie: `CF_Authorization=tossed; ${SESSION_COOKIE}=real`,
        })
      )
    ).toStrictEqual(["real"]);
    expect(
      readSessionTokens(requestWith({ Cookie: "CF_Authorization=tossed" }))
    ).toStrictEqual([]);
  });

  it("候補は 4 つまで。超えたら切り詰めずに 1 つも使わない、何も無ければ空", () => {
    expect(readSessionTokens(requestWith({ Cookie: cookies(4) }))).toHaveLength(
      4
    );
    expect(
      readSessionTokens(requestWith({ Cookie: cookies(5) }))
    ).toStrictEqual([]);
    expect(readSessionTokens(requestWith({}))).toStrictEqual([]);
  });
});

describe(resolveViewer, () => {
  const A = "a@example.test";
  const B = "b@example.test";

  it.each<[string, string | null, readonly string[], string | null]>([
    ["ヘッダだけ", A, [], A],
    ["Cookie だけ", null, [A], A],
    ["ヘッダと Cookie が同じ人", A, [A], A],
    ["ヘッダと Cookie が別人（押し込みの疑い）", A, [B], null],
    ["Cookie どうしが別人", null, [A, B], null],
    ["ヘッダがあっても Cookie どうしが別人", A, [A, B], null],
    ["どちらも無い", null, [], null],
  ])("%s", (_label, header, cookieEmails, expected) => {
    expect(resolveViewer(header, new Set(cookieEmails))).toBe(expected);
  });
});

describe(readCookieValues, () => {
  it("区切りの ASCII の空白だけを落とし、名前は厳密に比べる", () => {
    expect(
      readCookieValues(
        `a=1;${SESSION_COOKIE}=x;\t${SESSION_COOKIE}=y `,
        SESSION_COOKIE
      )
    ).toStrictEqual(["x", "y"]);
  });

  it.each(["\u2000", "\u00A0", "\uFEFF", "\u3000"])(
    "Unicode の空白（%j）を前に付けた名前は別の Cookie として扱う（__Host- の検査のすり抜け）",
    (space) => {
      expect(
        readCookieValues(`${space}${SESSION_COOKIE}=tossed`, SESSION_COOKIE)
      ).toStrictEqual([]);
    }
  );
});

describe(identifyViewer, () => {
  let alice: string;
  let bob: string;
  let keyStore: KeyStore;

  beforeAll(async () => {
    const signer = await createSigner("kid-1");

    alice = await signer.sign(accessClaims("Alice@Example.test", NOW));
    bob = await signer.sign(accessClaims("bob@example.test", NOW));
    ({ keyStore } = fakeJwks([signer.jwk], () => NOW * 1000));
  });

  const identify = async (cookie: string, header?: string) =>
    await Effect.runPromise(
      identifyViewer(
        requestWith(
          header === undefined
            ? { Cookie: cookie }
            : { "Cf-Access-Jwt-Assertion": header, Cookie: cookie }
        ),
        testAccessConfig,
        keyStore,
        NOW
      )
    );

  it("通った JWT のメールアドレスを小文字で返す", async () => {
    await expect(identify(`${SESSION_COOKIE}=${alice}`)).resolves.toBe(
      "alice@example.test"
    );
  });

  it("壊れた Cookie が先にあっても本物で同定する", async () => {
    await expect(
      identify(`${SESSION_COOKIE}=garbage; ${SESSION_COOKIE}=${alice}`)
    ).resolves.toBe("alice@example.test");
  });

  it("別人の JWT が混ざっていたら同定しない", async () => {
    await expect(
      identify(`${SESSION_COOKIE}=${bob}; ${SESSION_COOKIE}=${alice}`)
    ).resolves.toBeNull();
  });

  it("正しい JWT でも CF_Authorization Cookie では同定しない", async () => {
    await expect(identify(`CF_Authorization=${alice}`)).resolves.toBeNull();
  });

  it("候補が無ければ null", async () => {
    await expect(identify("a=1")).resolves.toBeNull();
  });

  it("Access のヘッダを Cookie より優先して使う（Cookie が無い・壊れていてもヘッダで同定する）", async () => {
    await expect(identify("a=1", alice)).resolves.toBe("alice@example.test");
    await expect(identify(`${SESSION_COOKIE}=garbage`, alice)).resolves.toBe(
      "alice@example.test"
    );
  });

  it("押し込まれた CF_Authorization はヘッダの経路にも混ざらない", async () => {
    await expect(
      identify(`CF_Authorization=${bob}; ${SESSION_COOKIE}=${alice}`, alice)
    ).resolves.toBe("alice@example.test");
  });

  it("ヘッダと __Host- の Cookie が別人なら同定しない（ヘッダの身元が押し込みで変わった疑い）", async () => {
    await expect(
      identify(`${SESSION_COOKIE}=${alice}`, bob)
    ).resolves.toBeNull();
  });

  it("検証に通らないヘッダは無いものとして Cookie で同定する", async () => {
    await expect(
      identify(`${SESSION_COOKIE}=${alice}`, "not-a-jwt")
    ).resolves.toBe("alice@example.test");
  });

  it("ホスト限定の不透明サイトセッション（ys_…）を resolveSiteSession で同定し、ヘッダとの食い違いを拒む", async () => {
    const aliceSession = newSiteSessionToken();
    const bobSession = newSiteSessionToken();

    const sessions = new Map([
      [aliceSession, "Alice@Example.test"],
      [bobSession, "bob@example.test"],
    ]);

    const lookup = (token: string) =>
      Effect.succeed(sessions.get(token) ?? null);

    expect([
      isSiteSessionToken(aliceSession),
      isSiteSessionToken(alice),
    ]).toStrictEqual([true, false]);
    await expect(Effect.runPromise(hashTokenHex("abc"))).resolves.toMatch(
      /^[0-9a-f]{64}$/u
    );

    const resolved = await Promise.all([
      // 不透明セッションだけで同定（AccessConfig が null でも機能する）。
      Effect.runPromise(
        identifyViewer(
          requestWith({ Cookie: `${SESSION_COOKIE}=${aliceSession}` }),
          null,
          keyStore,
          NOW,
          lookup
        )
      ),
      // ヘッダの Access JWT と不透明セッションが別人なら同定しない。
      Effect.runPromise(
        identifyViewer(
          requestWith({
            "Cf-Access-Jwt-Assertion": bob,
            Cookie: `${SESSION_COOKIE}=${aliceSession}`,
          }),
          testAccessConfig,
          keyStore,
          NOW,
          lookup
        )
      ),
      // 2 つの不透明セッションが別人なら同定しない。
      Effect.runPromise(
        identifyViewer(
          requestWith({
            Cookie: `${SESSION_COOKIE}=${aliceSession}; ${SESSION_COOKIE}=${bobSession}`,
          }),
          testAccessConfig,
          keyStore,
          NOW,
          lookup
        )
      ),
    ]);

    expect(resolved).toStrictEqual(["alice@example.test", null, null]);
  });
});

describe(identifyLogin, () => {
  let alice: string;
  let keyStore: KeyStore;

  beforeAll(async () => {
    const signer = await createSigner("kid-1");

    alice = await signer.sign(accessClaims("Alice@Example.test", NOW));
    ({ keyStore } = fakeJwks([signer.jwk], () => NOW * 1000));
  });

  const login = async (headers: Record<string, string>) =>
    await Effect.runPromise(
      identifyLogin(requestWith(headers), testAccessConfig, keyStore, NOW)
    );

  it("Access が付けたヘッダの JWT と、そのメールアドレス（小文字）・期限を返す", async () => {
    await expect(
      login({ "Cf-Access-Jwt-Assertion": alice })
    ).resolves.toStrictEqual({
      email: "alice@example.test",
      expiresAt: NOW + 3600,
      token: alice,
    });
  });

  it("Cookie だけでは通さない（押し込まれた Cookie を昇格させない）", async () => {
    await expect(
      login({
        Cookie: `CF_Authorization=${alice}; ${SESSION_COOKIE}=${alice}`,
      })
    ).resolves.toBeNull();
  });

  it("検証に通らないヘッダは null", async () => {
    await expect(
      login({ "Cf-Access-Jwt-Assertion": "a.b.c" })
    ).resolves.toBeNull();
  });
});

describe(sessionCookie, () => {
  it("__Host- の条件（Secure・Path=/・Domain なし）を満たし、JS から読めない", () => {
    expect(sessionCookie("jwt", 120.9)).toBe(
      `${SESSION_COOKIE}=jwt; Max-Age=120; Path=/; Secure; HttpOnly; SameSite=Lax`
    );
    expect(SESSION_COOKIE.startsWith("__Host-")).toBeTruthy();
  });

  it("寿命は負にしない", () => {
    expect(sessionCookie("jwt", -5)).toContain("Max-Age=0;");
  });

  it("消すときは同じ属性で Max-Age=0", () => {
    expect(clearSessionCookie()).toBe(
      `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`
    );
  });
});

describe(verifyAccessToken, () => {
  let signer: TestSigner;
  let other: TestSigner;

  beforeAll(async () => {
    signer = await createSigner("kid-1");
    other = await createSigner("kid-2");
  });

  const verify = async (
    token: string,
    keys: readonly TestJwk[] = [signer.jwk]
  ) =>
    await Effect.runPromiseExit(
      verifyAccessToken(
        token,
        testAccessConfig,
        fakeJwks(keys, () => NOW * 1000).keyStore,
        NOW
      )
    );

  it("正しい JWT からメールアドレスを返す", async () => {
    const exit = await verify(
      await signer.sign(accessClaims("Friend@Example.test", NOW))
    );

    expect(exit).toStrictEqual(
      Exit.succeed({ email: "Friend@Example.test", expiresAt: NOW + 3600 })
    );
  });

  it("aud が文字列でも受け付ける", async () => {
    const exit = await verify(
      await signer.sign(accessClaims("a@example.test", NOW, { aud: TEST_AUD }))
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
  });

  it.each([
    ["別の AUD", { aud: ["other-aud"] }, "audience mismatch"],
    [
      "別の発行者",
      { iss: "https://evil.cloudflareaccess.com" },
      "issuer mismatch",
    ],
    ["期限切れ", { exp: NOW - 120 }, "expired"],
    ["有効期間の前", { nbf: NOW + 120 }, "not yet valid"],
    [
      "メールアドレスなし（サービストークン）",
      { email: undefined },
      "no email",
    ],
  ])("%s は拒否", async (_label, overrides, reason) => {
    const exit = await verify(
      await signer.sign(accessClaims("a@example.test", NOW, overrides))
    );

    expect(reasonOf(exit)).toContain(reason);
  });

  it("時計のずれは 60 秒まで許す", async () => {
    const exit = await verify(
      await signer.sign(accessClaims("a@example.test", NOW, { exp: NOW - 30 }))
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
  });

  it("別の鍵で署名されたものは拒否（kid を詐称しても）", async () => {
    const forged = await other.sign(accessClaims("a@example.test", NOW), {
      kid: signer.kid,
    });

    expect(reasonOf(await verify(forged))).toContain("bad signature");
  });

  it("JWKS に無い kid は拒否", async () => {
    const token = await other.sign(accessClaims("a@example.test", NOW));

    expect(reasonOf(await verify(token))).toContain("unknown kid");
  });

  it.each(["none", "HS256"])("alg が %s なら拒否", async (alg) => {
    const valid = await signer.sign(accessClaims("a@example.test", NOW));
    const [, payload] = valid.split(".");
    const header = encodeSegment({ alg, kid: signer.kid });
    const exit = await verify(`${header}.${payload ?? ""}.`);

    expect(reasonOf(exit)).toContain("malformed header");
  });

  it("中身を書き換えたら署名で落ちる", async () => {
    const valid = await signer.sign(accessClaims("a@example.test", NOW));
    const [header, , signature] = valid.split(".");
    const tampered = encodeSegment(accessClaims("admin@example.test", NOW));
    const exit = await verify(`${header ?? ""}.${tampered}.${signature ?? ""}`);

    expect(reasonOf(exit)).toContain("bad signature");
  });

  it.each(["", "a.b", "a.b.c.d", "!!.!!.!!"])(
    "JWT でない %j は拒否",
    async (token) => {
      expect(Exit.isFailure(await verify(token))).toBeTruthy();
    }
  );
});

const forgedJwt = (kid: string): string =>
  `${encodeSegment({ alg: "RS256", kid })}.${encodeSegment(
    accessClaims("attacker@example.test", NOW)
  )}.sig`;

interface DeferredResponse {
  readonly resolve: (response: Response) => void;
  readonly wait: () => Promise<Response>;
}

const deferredResponse = (): DeferredResponse => {
  const gate = Deferred.makeUnsafe<Response>();

  return {
    resolve: (response: Response) => {
      Deferred.doneUnsafe(gate, Exit.succeed(response));
    },
    wait: async () => await Effect.runPromise(Deferred.await(gate)),
  };
};

describe("鍵のキャッシュ", () => {
  let first: TestSigner;
  let second: TestSigner;

  beforeAll(async () => {
    first = await createSigner("old");
    second = await createSigner("new");
  });

  it("期限内はキャッシュした鍵を使う", async () => {
    const jwks = fakeJwks([first.jwk], () => NOW * 1000);
    const verifies = verifierFor(jwks.keyStore);

    expect([await verifies(first), await verifies(first)]).toStrictEqual([
      true,
      true,
    ]);
    expect(jwks.fetchCount()).toBe(1);
  });

  it("未知の kid はローテーションとみなして取り直す（ただし 30 秒に 1 回まで）", async () => {
    let nowMs = NOW * 1000;
    const jwks = fakeJwks([first.jwk], () => nowMs);
    const verifies = verifierFor(jwks.keyStore);

    await verifies(first);
    jwks.setKeys([first.jwk, second.jwk]);

    // 直後は取り直さない（偽の kid で鍵取得を連打させない）。
    const tooSoon = await verifies(second);

    nowMs += 31_000;

    const afterInterval = await verifies(second);

    expect([tooSoon, afterInterval]).toStrictEqual([false, true]);
    expect(jwks.fetchCount()).toBe(2);
  });

  it("JWKS が取れなければ拒否し、再試行は 5 秒空ける", async () => {
    let calls = 0;
    let nowMs = NOW * 1000;

    const verifies = verifierFor(
      makeKeyStore(
        async () => {
          calls += 1;

          return await Promise.resolve(new Response("down", { status: 503 }));
        },
        () => nowMs
      )
    );

    const results = [await verifies(first), await verifies(first)];

    nowMs += 5000;
    results.push(await verifies(first));

    expect(results).toStrictEqual([false, false, false]);
    expect(calls).toBe(2);
  });

  it("期限切れ後の取得に失敗しても、手持ちの鍵で検証を続ける", async () => {
    let nowMs = NOW * 1000;
    let up = true;

    const verifies = verifierFor(
      makeKeyStore(
        async () => {
          const response = up
            ? Response.json({ keys: [first.jwk] })
            : new Response("down", { status: 503 });

          return await Promise.resolve(response);
        },
        () => nowMs
      )
    );

    const before = await verifies(first);

    up = false;
    nowMs += 11 * 60 * 1000;

    expect([before, await verifies(first)]).toStrictEqual([true, true]);
  });

  it("RSA 以外の鍵は無視する", async () => {
    const jwks = fakeJwks(
      [{ crv: "P-256", kid: first.kid, kty: "EC", x: "x", y: "y" }],
      () => NOW * 1000
    );

    await expect(verifierFor(jwks.keyStore)(first)).resolves.toBeFalsy();
  });

  it("コールドキャッシュへ並行して偽造 JWT が届いても JWKS 取得は 1 回にまとめる", async () => {
    let calls = 0;
    const gate = deferredResponse();

    const keyStore = makeKeyStore(
      async () => {
        calls += 1;

        return await gate.wait();
      },
      () => NOW * 1000
    );

    const pending = Promise.all(
      Array.from(
        { length: 10 },
        async (_, index) =>
          await Effect.runPromiseExit(
            verifyAccessToken(
              forgedJwt(`forged-${index}`),
              testAccessConfig,
              keyStore,
              NOW
            )
          )
      )
    );

    const callsInFlight = calls;

    gate.resolve(Response.json({ keys: [first.jwk] }));

    const results = await pending;

    expect({
      allFailed: results.every(Exit.isFailure),
      callsAfter: calls,
      callsInFlight,
    }).toStrictEqual({
      allFailed: true,
      callsAfter: 1,
      callsInFlight: 1,
    });
  });

  it("30 秒経過後に未知の kid の偽造 JWT が並行しても JWKS 再取得は 1 回にまとめ、既知の鍵は待たずに検証できる", async () => {
    let calls = 0;
    let nowMs = NOW * 1000;
    const secondGate = deferredResponse();

    const keyStore = makeKeyStore(
      async () => {
        calls += 1;

        if (calls === 1) {
          return await Promise.resolve(Response.json({ keys: [first.jwk] }));
        }

        return await secondGate.wait();
      },
      () => nowMs
    );

    const verifies = verifierFor(keyStore);
    const warmed = await verifies(first);

    nowMs += 31_000;

    const forgedBurst = Promise.all(
      Array.from(
        { length: 8 },
        async (_, index) =>
          await Effect.runPromiseExit(
            verifyAccessToken(
              forgedJwt(`unknown-${index}`),
              testAccessConfig,
              keyStore,
              NOW
            )
          )
      )
    );

    // 再取得が進行中でも、期限内の既知 kid（first）は待たずに検証を通過する。
    const knownWhileRefreshing = await verifies(first);
    const callsInFlight = calls;

    secondGate.resolve(Response.json({ keys: [first.jwk, second.jwk] }));

    const burstResults = await forgedBurst;
    // 同じ再取得で取り込まれた新しい鍵（second）も追加取得なしで使える。
    const rotated = await verifies(second);

    expect({
      allForgedFailed: burstResults.every(Exit.isFailure),
      callsAfter: calls,
      callsInFlight,
      knownWhileRefreshing,
      rotated,
      warmed,
    }).toStrictEqual({
      allForgedFailed: true,
      callsAfter: 2,
      callsInFlight: 2,
      knownWhileRefreshing: true,
      rotated: true,
      warmed: true,
    });
  });

  it("コールドキャッシュでの JWKS 取得失敗が並行しても 1 回にまとめ、直後の再試行を 5 秒抑える", async () => {
    let calls = 0;
    let nowMs = NOW * 1000;
    const gate = deferredResponse();

    const keyStore = makeKeyStore(
      async () => {
        calls += 1;

        return calls === 1
          ? await gate.wait()
          : await Promise.resolve(new Response("down", { status: 503 }));
      },
      () => nowMs
    );

    const [firstToken, secondToken] = await Promise.all([
      first.sign(accessClaims("a@example.test", NOW)),
      second.sign(accessClaims("a@example.test", NOW)),
    ]);

    const verifyToken = async (token: string) =>
      Exit.isSuccess(
        await Effect.runPromiseExit(
          verifyAccessToken(token, testAccessConfig, keyStore, NOW)
        )
      );

    const burst = Promise.all([
      verifyToken(firstToken),
      verifyToken(firstToken),
      verifyToken(secondToken),
    ]);

    const callsInFlight = calls;

    gate.resolve(new Response("down", { status: 503 }));

    const burstResults = await burst;

    // 5 秒未満は再試行しない。
    nowMs += 4000;
    const beforeRetry = await verifyToken(firstToken);
    const callsBeforeRetry = calls;

    nowMs += 1000;
    const afterRetry = await verifyToken(firstToken);

    expect({
      afterRetry,
      beforeRetry,
      burstResults,
      callsAfterRetry: calls,
      callsBeforeRetry,
      callsInFlight,
    }).toStrictEqual({
      afterRetry: false,
      beforeRetry: false,
      burstResults: [false, false, false],
      callsAfterRetry: 2,
      callsBeforeRetry: 1,
      callsInFlight: 1,
    });
  });
});

describe(peekViewerEmail, () => {
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    const signer = await createSigner("kid-1");

    alice = await signer.sign(accessClaims("Alice@Example.test", NOW));
    bob = await signer.sign(accessClaims("bob@example.test", NOW));
  });

  it("ヘッダを優先し、無ければ 1 つだけの Cookie から小文字で読む", () => {
    expect(
      peekViewerEmail(
        requestWith({
          "Cf-Access-Jwt-Assertion": bob,
          Cookie: `${SESSION_COOKIE}=${alice}`,
        })
      )
    ).toBe("bob@example.test");
    expect(
      peekViewerEmail(requestWith({ Cookie: `${SESSION_COOKIE}=${alice}` }))
    ).toBe("alice@example.test");
  });

  it("Cookie が 2 つ・壊れた JWT・何も無いときは null", () => {
    expect(
      peekViewerEmail(
        requestWith({
          Cookie: `${SESSION_COOKIE}=${alice}; ${SESSION_COOKIE}=${bob}`,
        })
      )
    ).toBeNull();
    expect(
      peekViewerEmail(requestWith({ "Cf-Access-Jwt-Assertion": "a.b.c" }))
    ).toBeNull();
    expect(peekViewerEmail(requestWith({}))).toBeNull();
  });

  it("署名を確かめない（検証には使えない）", () => {
    const forged = `${encodeSegment({ alg: "RS256", kid: "x" })}.${encodeSegment(
      accessClaims("mallory@example.test", NOW)
    )}.sig`;

    expect(
      peekViewerEmail(requestWith({ "Cf-Access-Jwt-Assertion": forged }))
    ).toBe("mallory@example.test");
  });
});
