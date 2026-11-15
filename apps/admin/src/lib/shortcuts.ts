/**
 * キーボードショートカット（? で一覧を出す）。
 * 表記は "mod+k"（mod は macOS で ⌘、それ以外で Ctrl）、"g s" のような空白区切りは順に押す。
 */

export interface KeyStroke {
  readonly key: string;
  readonly mod: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

export type ShortcutId =
  | "palette"
  | "help"
  | "go-sites"
  | "go-tokens"
  | "go-audit"
  | "search"
  | "share"
  | "copy-url"
  | "density";

export interface Shortcut {
  readonly id: ShortcutId;
  readonly keys: string;
  readonly label: string;
  readonly group: "全体" | "移動" | "サイト";
}

export const SHORTCUTS: readonly Shortcut[] = [
  { group: "全体", id: "palette", keys: "mod+k", label: "コマンドパレット" },
  { group: "全体", id: "help", keys: "?", label: "ショートカット一覧" },
  { group: "全体", id: "search", keys: "/", label: "一覧を絞り込む" },
  {
    group: "全体",
    id: "density",
    keys: "shift+d",
    label: "表示密度を切り替える",
  },
  { group: "移動", id: "go-sites", keys: "g s", label: "サイト一覧" },
  { group: "移動", id: "go-tokens", keys: "g t", label: "トークン" },
  { group: "移動", id: "go-audit", keys: "g a", label: "監査ログ" },
  { group: "サイト", id: "share", keys: "s", label: "共有パネルを開く" },
  {
    group: "サイト",
    id: "copy-url",
    keys: "c",
    label: "サイトの URL をコピー",
  },
];

/** 記号（? / など）は Shift を押して入力するキーボードがあるので、Shift を比べない。 */
const isSymbol = (key: string): boolean =>
  key.length === 1 && !/[a-z0-9]/iu.test(key);

export const parseStroke = (text: string): KeyStroke => {
  const parts = text.split("+");
  const key = (parts.at(-1) ?? "").toLowerCase();
  const modifiers = new Set(parts.slice(0, -1));

  return {
    alt: modifiers.has("alt"),
    key,
    mod: modifiers.has("mod"),
    shift: modifiers.has("shift"),
  };
};

const parseShortcut = (keys: string): readonly KeyStroke[] =>
  keys.split(" ").map(parseStroke);

export interface KeyEventLike {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export const strokeFromEvent = (
  event: KeyEventLike,
  isMac: boolean
): KeyStroke => ({
  alt: event.altKey,
  key: event.key.toLowerCase(),
  mod: isMac ? event.metaKey : event.ctrlKey,
  shift: event.shiftKey,
});

export const strokeEquals = (expected: KeyStroke, actual: KeyStroke): boolean =>
  expected.key === actual.key &&
  expected.mod === actual.mod &&
  expected.alt === actual.alt &&
  (isSymbol(expected.key) || expected.shift === actual.shift);

const KEY_LABEL = new Map([
  ["arrowdown", "↓"],
  ["arrowup", "↑"],
  ["enter", "↵"],
  ["escape", "Esc"],
]);

const modifierLabels = (stroke: KeyStroke, isMac: boolean): string[] =>
  [
    { mac: "⌘", on: stroke.mod, other: "Ctrl" },
    { mac: "⌥", on: stroke.alt, other: "Alt" },
    { mac: "⇧", on: stroke.shift, other: "Shift" },
  ].flatMap(({ mac, on, other }) => (on ? [isMac ? mac : other] : []));

/** 表示用のキー列（例: ["⌘", "K"]、["G", "S"]）。 */
export const formatShortcut = (
  keys: string,
  isMac: boolean
): readonly string[] =>
  parseShortcut(keys).flatMap((stroke) => [
    ...modifierLabels(stroke, isMac),
    KEY_LABEL.get(stroke.key) ?? stroke.key.toUpperCase(),
  ]);

/** 順に押すショートカットの途中経過を覚えて、押し終えたものを返す。 */
export const createSequenceMatcher = (
  shortcuts: readonly Shortcut[],
  timeoutMs = 1200
) => {
  let pending: readonly KeyStroke[] = [];
  let lastAt = 0;

  const parsed = shortcuts.map((shortcut) => ({
    id: shortcut.id,
    strokes: parseShortcut(shortcut.keys),
  }));

  const startsWith = (
    strokes: readonly KeyStroke[],
    prefix: readonly KeyStroke[]
  ) =>
    prefix.length <= strokes.length &&
    prefix.every((stroke, index) => {
      const expected = strokes[index];

      return expected !== undefined && strokeEquals(expected, stroke);
    });

  const exactly = (sequence: readonly KeyStroke[]) =>
    parsed.find(
      (item) =>
        item.strokes.length === sequence.length &&
        startsWith(item.strokes, sequence)
    );

  const isPrefix = (sequence: readonly KeyStroke[]) =>
    parsed.some((item) => startsWith(item.strokes, sequence));

  /** 押したキーを、途中経過の続きに足す。続きにならないなら、いま押したキーから数え直す。 */
  const extend = (stroke: KeyStroke, now: number): readonly KeyStroke[] => {
    const continued = [...(now - lastAt > timeoutMs ? [] : pending), stroke];

    return continued.length > 1 && !isPrefix(continued) ? [stroke] : continued;
  };

  return (stroke: KeyStroke, now: number): ShortcutId | null => {
    const sequence = extend(stroke, now);

    lastAt = now;

    const exact = exactly(sequence);

    pending = exact === undefined && isPrefix(sequence) ? sequence : [];

    return exact?.id ?? null;
  };
};
