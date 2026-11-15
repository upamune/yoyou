import { Effect, Exit } from "effect";
import { beforeAll, describe, expect, it } from "vitest";

import {
  identifyViewer,
  makeKeyStore,
  readAccessConfig,
  readAccessTokens,
  verifyAccessToken,
} from "./index";
import type { KeyStore } from "./index";
import {
  accessClaims,
  createSigner,
  encodeSegment,
  fakeJwks,
  TEST_AUD,
  TEST_TEAM_DOMAIN,
  testAccessConfig,
} from "./testing";
import type { TestJwk, TestSigner } from "./testing";

const NOW = 1_800_000_000;

const reasonOf = (exit: Exit.Exit<string, { reason: string }>) =>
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

/** 同名の CF_Authorization Cookie を count 個並べた Cookie ヘッダ。 */
const cookies = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `CF_Authorization=t${index}`
  ).join("; ");

describe(readAccessTokens, () => {
  it("ヘッダがあればそれだけを使う", () => {
    expect(
      readAccessTokens(
        requestWith({
          "Cf-Access-Jwt-Assertion": "from-header",
          Cookie: "CF_Authorization=from-cookie",
        })
      )
    ).toStrictEqual(["from-header"]);
  });

  it("ヘッダが無い・空なら CF_Authorization Cookie をすべて候補にする", () => {
    expect(
      readAccessTokens(
        requestWith({
          "Cf-Access-Jwt-Assertion": " ",
          Cookie:
            "CF_Authorization=planted; a=1; CF_Authorization=real; CF_Authorization=real",
        })
      )
    ).toStrictEqual(["planted", "real"]);
  });

  it("候補は 4 つまで。超えたら切り詰めずに 1 つも使わない、何も無ければ空", () => {
    expect(readAccessTokens(requestWith({ Cookie: cookies(4) }))).toHaveLength(
      4
    );
    expect(readAccessTokens(requestWith({ Cookie: cookies(5) }))).toStrictEqual(
      []
    );
    expect(readAccessTokens(requestWith({}))).toStrictEqual([]);
  });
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

  const identify = async (cookie: string) =>
    await Effect.runPromise(
      identifyViewer(
        requestWith({ Cookie: cookie }),
        testAccessConfig,
        keyStore,
        NOW
      )
    );

  it("通った JWT のメールアドレスを小文字で返す", async () => {
    await expect(identify(`CF_Authorization=${alice}`)).resolves.toBe(
      "alice@example.test"
    );
  });

  it("押し込まれた壊れた Cookie が先にあっても本物で同定する", async () => {
    await expect(
      identify(`CF_Authorization=garbage; CF_Authorization=${alice}`)
    ).resolves.toBe("alice@example.test");
  });

  it("別人の JWT が混ざっていたら同定しない", async () => {
    await expect(
      identify(`CF_Authorization=${bob}; CF_Authorization=${alice}`)
    ).resolves.toBeNull();
  });

  it("候補が無ければ null", async () => {
    await expect(identify("a=1")).resolves.toBeNull();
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

    expect(exit).toStrictEqual(Exit.succeed("Friend@Example.test"));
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
});
