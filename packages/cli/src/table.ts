/** 列をそろえた表の整形（端末の表示幅で揃える。日本語などの全角は 2 桁）。 */

/** 表示幅が 2 桁になる文字のコードポイントの範囲（東アジアの全角・幅広）。 */
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x11_00, 0x11_5f],
  [0x2e_80, 0xa4_cf],
  [0xac_00, 0xd7_a3],
  [0xf9_00, 0xfa_ff],
  [0xfe_30, 0xfe_6f],
  [0xff_00, 0xff_60],
  [0xff_e0, 0xff_e6],
];

const charWidth = (char: string): number => {
  const code = char.codePointAt(0) ?? 0;

  return WIDE_RANGES.some(([from, to]) => code >= from && code <= to) ? 2 : 1;
};

export const displayWidth = (text: string): number => {
  let width = 0;

  for (const char of text) {
    width += charWidth(char);
  }

  return width;
};

const COLUMN_GAP = "  ";

const pad = (text: string, width: number): string =>
  `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`;

/** ヘッダー付きの表を文字列にする（各行の末尾の空白は削り、最後に改行を付ける）。 */
export const renderTable = (
  headers: readonly string[],
  rows: readonly (readonly string[])[]
): string => {
  const widths = headers.map((header, index) =>
    Math.max(
      displayWidth(header),
      ...rows.map((row) => displayWidth(row[index] ?? ""))
    )
  );

  const line = (cells: readonly string[]) =>
    widths
      .map((width, index) => pad(cells[index] ?? "", width))
      .join(COLUMN_GAP)
      .trimEnd();

  return `${[line(headers), ...rows.map((row) => line(row))].join("\n")}\n`;
};
