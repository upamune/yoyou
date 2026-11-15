import { describe, expect, it } from "vitest";

import {
  createSequenceMatcher,
  formatShortcut,
  parseStroke,
  SHORTCUTS,
  strokeEquals,
  strokeFromEvent,
} from "./shortcuts.ts";

const event = (
  key: string,
  modifiers: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}
) => ({
  altKey: false,
  ctrlKey: modifiers.ctrl ?? false,
  key,
  metaKey: modifiers.meta ?? false,
  shiftKey: modifiers.shift ?? false,
});

const stroke = (key: string, shift = false) =>
  strokeFromEvent(event(key, { shift }), true);

describe(strokeFromEvent, () => {
  it("mod は macOS で ⌘、それ以外で Ctrl", () => {
    expect(
      strokeEquals(
        parseStroke("mod+k"),
        strokeFromEvent(event("k", { meta: true }), true)
      )
    ).toBeTruthy();
    expect(
      strokeEquals(
        parseStroke("mod+k"),
        strokeFromEvent(event("k", { ctrl: true }), false)
      )
    ).toBeTruthy();
    expect(
      strokeEquals(
        parseStroke("mod+k"),
        strokeFromEvent(event("k", { ctrl: true }), true)
      )
    ).toBeFalsy();
  });

  it("記号は Shift を比べない（? は Shift+/ で入力する）", () => {
    expect(
      strokeEquals(
        parseStroke("?"),
        strokeFromEvent(event("?", { shift: true }), true)
      )
    ).toBeTruthy();
  });

  it("文字は Shift を比べる", () => {
    expect(
      strokeEquals(
        parseStroke("shift+d"),
        strokeFromEvent(event("D", { shift: true }), true)
      )
    ).toBeTruthy();
    expect(
      strokeEquals(parseStroke("shift+d"), strokeFromEvent(event("d"), true))
    ).toBeFalsy();
  });
});

describe(createSequenceMatcher, () => {
  it("g に続けて s でサイト一覧", () => {
    const match = createSequenceMatcher(SHORTCUTS);

    expect(match(stroke("g"), 0)).toBeNull();
    expect(match(stroke("s"), 100)).toBe("go-sites");
  });

  it("間が空きすぎたら続きとみなさない", () => {
    const match = createSequenceMatcher(SHORTCUTS, 1000);

    expect(match(stroke("g"), 0)).toBeNull();
    expect(match(stroke("s"), 5000)).toBe("share");
  });

  it("続きでないキーはそれ単独のショートカットとして扱う", () => {
    const match = createSequenceMatcher(SHORTCUTS);

    expect(match(stroke("g"), 0)).toBeNull();
    expect(match(stroke("?", true), 100)).toBe("help");
  });

  it("g を 2 回押したら、後の g から数え直す", () => {
    const match = createSequenceMatcher(SHORTCUTS);

    expect(match(stroke("g"), 0)).toBeNull();
    expect(match(stroke("g"), 100)).toBeNull();
    expect(match(stroke("t"), 200)).toBe("go-tokens");
  });
});

describe(formatShortcut, () => {
  it("OS に合わせた表記", () => {
    expect(formatShortcut("mod+k", true)).toStrictEqual(["⌘", "K"]);
    expect(formatShortcut("mod+k", false)).toStrictEqual(["Ctrl", "K"]);
    expect(formatShortcut("g s", true)).toStrictEqual(["G", "S"]);
    expect(formatShortcut("shift+d", true)).toStrictEqual(["⇧", "D"]);
  });

  it("一覧のショートカットはどれも重複しない", () => {
    const keys = SHORTCUTS.map((shortcut) => shortcut.keys);

    expect(new Set(keys).size).toBe(keys.length);
  });
});
