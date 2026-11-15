import { useMemo } from "react";

import { qrPath } from "../lib/qr.ts";

/** 招待リンクの QR コード。白地に黒（読み取り機のため、ダークテーマでも反転しない）。 */
export const QrCode = ({
  value,
  size = 176,
}: {
  readonly value: string;
  readonly size?: number;
}) => {
  const qr = useMemo(() => qrPath(value), [value]);

  return (
    <svg
      aria-label="招待リンクの QR コード"
      className="rounded-lg bg-white [shape-rendering:crispEdges]"
      height={size}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- svg を画像として読ませるには role="img" が要る（img タグでは描けない）
      role="img"
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      width={size}
    >
      <path d={qr.path} fill="#000" />
    </svg>
  );
};
