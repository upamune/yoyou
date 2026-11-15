import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  INVITED_NAMESPACE,
  generateToken,
  hashToken,
  hasScope,
  invitationEmail,
  matchesNamespace,
  parseBearer,
} from "./token.ts";
import type { Principal } from "./token.ts";

const principal = (scopes: Principal["scopes"]): Principal => ({
  kind: "api",
  name: "t",
  namespaces: [],
  ownerEmail: null,
  scopes,
  tokenId: "tok_1",
});

describe(parseBearer, () => {
  it("Bearer トークンを取り出す（大文字小文字は問わない）", () => {
    expect(parseBearer("Bearer abc")).toBe("abc");
    expect(parseBearer("bearer abc")).toBe("abc");
  });

  it("形式が違えば null", () => {
    expect(parseBearer(undefined)).toBeNull();
    expect(parseBearer("Bearer ")).toBeNull();
    expect(parseBearer("Basic abc")).toBeNull();
    expect(parseBearer("Bearer a b")).toBeNull();
  });
});

describe(matchesNamespace, () => {
  it("* は全サイト", () => {
    expect(matchesNamespace(["*"], "anything")).toBeTruthy();
  });

  it("完全一致と前方一致", () => {
    expect(matchesNamespace(["blog"], "blog")).toBeTruthy();
    expect(matchesNamespace(["blog"], "blog2")).toBeFalsy();
    expect(matchesNamespace(["agent-*"], "agent-lunch")).toBeTruthy();
    expect(matchesNamespace(["agent-*"], "lunch")).toBeFalsy();
  });

  it("空なら何にも書けない", () => {
    expect(matchesNamespace([], "blog")).toBeFalsy();
  });
});

describe(invitationEmail, () => {
  it("@invited を持つときだけ ownerEmail を返す", () => {
    const base = { ...principal(["deploy"]), ownerEmail: "a@example.test" };

    expect(invitationEmail(base)).toBeNull();
    expect(invitationEmail({ ...base, namespaces: [INVITED_NAMESPACE] })).toBe(
      "a@example.test"
    );
    expect(matchesNamespace([INVITED_NAMESPACE], "invited")).toBeFalsy();
  });
});

describe(hasScope, () => {
  it("admin は全スコープを含む", () => {
    expect(hasScope(principal(["admin"]), "share")).toBeTruthy();
    expect(hasScope(principal(["deploy"]), "deploy")).toBeTruthy();
    expect(hasScope(principal(["deploy"]), "share")).toBeFalsy();
  });
});

describe("generateToken / hashToken", () => {
  it("十分な長さの URL セーフなトークンを作る", () => {
    const token = generateToken();
    expect(token).toMatch(/^yoyou_[A-Za-z0-9_-]{43}$/u);
    expect(generateToken()).not.toBe(token);
  });

  it("ハッシュは SHA-256 hex で決定的", async () => {
    const hash = await Effect.runPromise(hashToken("abc"));
    expect(hash).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});
