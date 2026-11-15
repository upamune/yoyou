/** 招待リンクの QR コード（uqr で符号化し、SVG の path にする）。 */
import { encode } from "uqr";

export interface QrPath {
  /** モジュールの数（余白を含む一辺）。 */
  readonly size: number;
  /** 黒いモジュールを横に連ねた矩形の path。 */
  readonly path: string;
}

/** from から続く黒いモジュールの終わり（次の白か行末）の位置。 */
const runEnd = (row: readonly boolean[], from: number): number => {
  let end = from;

  while (row[end]) {
    end += 1;
  }

  return end;
};

/** 1 行ぶんの、黒いモジュールを横に連ねた矩形の path。 */
const rowPath = (row: readonly boolean[], y: number, size: number): string => {
  let path = "";
  let x = 0;

  while (x < size) {
    if (row[x]) {
      const end = runEnd(row, x);

      path += `M${x} ${y}h${end - x}v1h${x - end}z`;
      x = end;
    } else {
      x += 1;
    }
  }

  return path;
};

export const qrPath = (text: string): QrPath => {
  const { data, size } = encode(text, { border: 2, ecc: "M" });

  return {
    path: data.map((row, y) => rowPath(row, y, size)).join(""),
    size,
  };
};
