/**
 * Database の購読の絞り込みと、作り直したサイトの接続の見分け（room-protocol.ts の純粋な関数）。
 */
import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  isStaleConnection,
  isStaleIncarnation,
  matchesFilter,
  newestIncarnation,
  SubscriptionFilter,
  wantsNotice,
} from "./room-protocol.ts";
import type {
  AttachmentValue,
  SubscriptionFilterValue,
} from "./room-protocol.ts";

const subscriber = (
  overrides: Partial<AttachmentValue> = {}
): AttachmentValue => ({
  canSend: false,
  expiresAt: 10_000,
  kind: "db",
  peer: { displayName: null, email: null, id: "a" },
  showEmails: false,
  viewer: "ip:unknown",
  ...overrides,
});

const decodeFilter = Schema.decodeUnknownSync(SubscriptionFilter);

const eq = (field: string, value: string | number | boolean | null) =>
  decodeFilter([{ field, op: "eq", value }]);

describe("購読の絞り込み", () => {
  it.each<[string, SubscriptionFilterValue, Schema.Json, boolean]>([
    [
      "一致する文字列",
      eq("status", "published"),
      { status: "published" },
      true,
    ],
    ["違う文字列", eq("status", "published"), { status: "draft" }, false],
    ['型が違えば当たらない（"1" と 1）', eq("n", 1), { n: "1" }, false],
    ["型が違えば当たらない（true と 1）", eq("n", 1), { n: true }, false],
    ["真偽値", eq("done", false), { done: false }, true],
    ["null はフィールドが無い文書にも当たる", eq("x", null), {}, true],
    ["null は null の値に当たる", eq("x", null), { x: null }, true],
    ["null は値のある文書には当たらない", eq("x", null), { x: 0 }, false],
    ["入れ子のフィールド", eq("a.b", "v"), { a: { b: "v" } }, true],
    ["途中が配列なら無いのと同じ", eq("a.b", "v"), { a: [{ b: "v" }] }, false],
    [
      "オブジェクトの値はスカラーと等しくない",
      eq("a", "v"),
      { a: { v: 1 } },
      false,
    ],
    [
      "in はどれかと等しければ当たる",
      decodeFilter([{ field: "tag", op: "in", value: ["a", 2] }]),
      { tag: 2 },
      true,
    ],
    [
      "in に当たらない",
      decodeFilter([{ field: "tag", op: "in", value: ["a", 2] }]),
      { tag: "2" },
      false,
    ],
    [
      "条件はすべて AND",
      decodeFilter([
        { field: "a", op: "eq", value: 1 },
        { field: "b", op: "eq", value: 2 },
      ]),
      { a: 1, b: 3 },
      false,
    ],
    ["継承したプロパティは見ない", eq("toString", null), {}, true],
  ])("%s", (_label, filter, data, expected) => {
    expect(matchesFilter(filter, data)).toBe(expected);
  });

  it("絞り込みの無い購読には常に届け、ある購読には条件に当たるときだけ届ける", () => {
    const filtered = subscriber({ filter: eq("status", "published") });

    expect([
      wantsNotice(subscriber(), undefined),
      wantsNotice(filtered, { status: "published" }),
      wantsNotice(filtered, { status: "draft" }),
      // 判定に使う文書が無ければ、絞り込みのある購読には届けない。
      wantsNotice(filtered, undefined),
    ]).toStrictEqual([true, true, false, false]);
  });

  it.each([
    ["空の配列", []],
    [
      "11 個の条件",
      Array.from({ length: 11 }, () => ({ field: "a", op: "eq", value: 1 })),
    ],
    ["eq / in 以外の演算子", [{ field: "a", op: "gt", value: 1 }]],
    ["不正なフィールド名", [{ field: "1a", op: "eq", value: 1 }]],
    ["in の空の配列", [{ field: "a", op: "in", value: [] }]],
    ["eq にオブジェクト", [{ field: "a", op: "eq", value: { b: 1 } }]],
    // 検索（query.ts）の in と同じく、文字列と数値だけ。
    ["in に真偽値", [{ field: "a", op: "in", value: [true] }]],
  ])("不正な条件（%s）は検証で弾く", (_label, raw) => {
    expect(
      Exit.isFailure(Schema.decodeUnknownExit(SubscriptionFilter)(raw))
    ).toBeTruthy();
  });
});

describe("サイトの代（消して作り直したサイトの接続の見分け）", () => {
  const OLD = "2026-11-15T00:00:00.000Z";
  const NEW = "2026-11-15T01:00:00.000Z";

  it("いちばん新しい代を選ぶ（代を持たない接続は数えない）", () => {
    expect(
      newestIncarnation([
        subscriber({ incarnation: OLD }),
        subscriber(),
        subscriber({ incarnation: NEW }),
      ])
    ).toBe(NEW);
    expect(newestIncarnation([subscriber()])).toBeNull();
    expect(newestIncarnation([subscriber({ incarnation: OLD })], NEW)).toBe(
      NEW
    );
  });

  it("新しい代がいれば古い代と代を持たない接続を外す", () => {
    expect([
      isStaleConnection(subscriber({ incarnation: OLD }), NEW),
      isStaleConnection(subscriber({ incarnation: NEW }), NEW),
      isStaleConnection(subscriber(), NEW),
      isStaleConnection(subscriber({ incarnation: OLD }), null),
      isStaleConnection(subscriber(), null),
    ]).toStrictEqual([true, false, true, false, false]);
  });

  it("古い代からの通知は、新しい代がいれば届けない", () => {
    expect([
      isStaleIncarnation(OLD, NEW),
      isStaleIncarnation(NEW, NEW),
      isStaleIncarnation(OLD, null),
    ]).toStrictEqual([true, false, false]);
  });
});
