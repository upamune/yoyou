import { describe, expect, it } from "vitest";

import { actionGroup, actionLabel, auditDetail } from "./audit.ts";
import { displayUrl, formatBytes, formatRelative } from "./format.ts";
import { expiresAtAfterDays } from "./invite-links.ts";
import { qrPath } from "./qr.ts";

describe(formatBytes, () => {
  it("単位を上げ、10 未満は小数 1 桁", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25 MB");
  });
});

describe(formatRelative, () => {
  const now = Date.parse("2026-11-16T12:00:00.000Z");

  it("1 分未満はたった今", () => {
    expect(formatRelative("2026-11-16T11:59:30.000Z", now)).toBe("たった今");
  });

  it("過去と未来を相対で書く", () => {
    expect(formatRelative("2026-11-16T11:55:00.000Z", now)).toBe("5 分前");
    expect(formatRelative("2026-11-19T12:00:00.000Z", now)).toBe("3 日後");
  });
});

describe(displayUrl, () => {
  it("スキームと末尾の / を落とす", () => {
    expect(displayUrl("https://lunch.example.com/")).toBe("lunch.example.com");
  });
});

describe(auditDetail, () => {
  it("JSON 文字列の detail を key=value にする", () => {
    expect(
      auditDetail('{"from":"private","to":"public","list":["a","b"]}')
    ).toStrictEqual([
      ["from", "private"],
      ["to", "public"],
      ["list", "a, b"],
    ]);
  });

  it("読めない detail は壊さずに出す", () => {
    expect(auditDetail("not json")).toStrictEqual([["detail", "not json"]]);
    expect(auditDetail(null)).toStrictEqual([]);
  });

  it("action を日本語の見出しと種類にする", () => {
    expect(actionLabel("site.visibility")).toBe("公開範囲の変更");
    expect(actionLabel("unknown.action")).toBe("unknown.action");
    expect(actionGroup("token.revoke")).toBe("danger");
    expect(actionGroup("revision.deploy")).toBe("deploy");
    expect(actionGroup("site.inviteLink.create")).toBe("sharing");
  });
});

describe(expiresAtAfterDays, () => {
  it("90 日は API の上限に当たらないよう少し手前にする", () => {
    const now = Date.parse("2026-11-16T00:00:00.000Z");

    expect(expiresAtAfterDays(7, now)).toBe("2026-11-23T00:00:00.000Z");
    expect(Date.parse(expiresAtAfterDays(90, now))).toBeLessThan(
      now + 90 * 24 * 60 * 60 * 1000
    );
  });
});

describe(qrPath, () => {
  it("URL を QR の path にする（余白込みの一辺と、黒いモジュールの矩形）", () => {
    const qr = qrPath(
      "https://lunch.example.com/_yoyou/join/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
    );

    expect(qr.size).toBeGreaterThanOrEqual(25);
    expect(qr.path).toMatch(/^M\d+ \d+h\d+v1h-\d+z/u);
  });
});
