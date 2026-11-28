import { describe, expect, it } from "vitest";

import {
  isSameOriginRequest,
  parseAdminEmails,
  sessionGrants,
} from "./session.ts";

const sessionRequest = (headers: Record<string, string>) =>
  new Request("https://api.example.test/v1/session", {
    headers,
    method: "POST",
  });

describe("管理セッションの権限", () => {
  describe(isSameOriginRequest, () => {
    it("ヘッダ無し（サービスバインディング・CLI）と同オリジンのブラウザ要求を許す", () => {
      expect([
        isSameOriginRequest(sessionRequest({})),
        isSameOriginRequest(
          sessionRequest({
            Origin: "https://api.example.test",
            "Sec-Fetch-Site": "same-origin",
          })
        ),
      ]).toStrictEqual([true, true]);
    });

    it("別オリジン・兄弟サイト・same-origin 以外の Sec-Fetch-Site を拒む", () => {
      expect([
        isSameOriginRequest(
          sessionRequest({ Origin: "https://lunch.example.test" })
        ),
        isSameOriginRequest(sessionRequest({ "Sec-Fetch-Site": "same-site" })),
        isSameOriginRequest(sessionRequest({ "Sec-Fetch-Site": "cross-site" })),
        isSameOriginRequest(sessionRequest({ "Sec-Fetch-Site": "none" })),
      ]).toStrictEqual([false, false, false, false]);
    });
  });

  describe("ADMIN_EMAILS の解釈", () => {
    it("カンマ区切りを小文字にし、空白と空要素を落とす", () => {
      expect([
        ...parseAdminEmails(" Admin@Example.test , ,b@example.test,"),
      ]).toStrictEqual(["admin@example.test", "b@example.test"]);
    });

    it("未設定・空文字は空の集合", () => {
      expect(parseAdminEmails(undefined).size).toBe(0);
      expect(parseAdminEmails("").size).toBe(0);
    });
  });

  describe("メールアドレスからの権限", () => {
    const admins = parseAdminEmails("admin@example.test");

    it("管理者のメールアドレスは admin と名前空間 * を得る", () => {
      expect(sessionGrants("admin@example.test", admins)).toStrictEqual({
        admin: true,
        namespaces: ["*"],
        scopes: ["admin"],
      });
    });

    it("それ以外は deploy と @invited だけ", () => {
      expect(sessionGrants("friend@example.test", admins)).toStrictEqual({
        admin: false,
        namespaces: ["@invited"],
        scopes: ["deploy"],
      });
    });
  });
});
