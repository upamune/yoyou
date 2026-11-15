import { describe, expect, it } from "vitest";

import type { Invitation } from "./api/schema.ts";
import { roleOf } from "./invitations.ts";

const invite = (email: string, path: string | null): Invitation => ({
  createdAt: "2026-11-01T00:00:00.000Z",
  email,
  path,
  role: "editor",
});

describe(roleOf, () => {
  it("同じ宛先・同じパスの招待のロールを返す（大文字小文字と前後の空白は無視）", () => {
    const invitations = [invite("alice@example.test", null)];

    expect(roleOf(invitations, " Alice@Example.test ", null)).toBe("editor");
  });

  it("パスが違えば別の招待として扱う", () => {
    expect(
      roleOf(
        [invite("alice@example.test", null)],
        "alice@example.test",
        "/docs/"
      )
    ).toBeNull();
    expect(roleOf(null, "alice@example.test", null)).toBeNull();
  });
});
