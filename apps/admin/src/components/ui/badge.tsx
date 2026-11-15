import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";

const TONE = {
  accent: "border-accent/30 bg-accent-soft text-fg",
  danger: "border-danger/30 bg-danger-soft text-danger",
  muted: "border-line bg-raised text-fg-muted",
  ok: "border-ok/25 bg-ok/10 text-ok",
  warn: "border-warn/25 bg-warn/10 text-warn",
} as const;

export type BadgeTone = keyof typeof TONE;

export const Badge = ({
  tone = "muted",
  children,
  className,
}: {
  readonly tone?: BadgeTone;
  readonly children: ReactNode;
  readonly className?: string;
}) => (
  <span
    className={cn(
      "inline-flex h-5 items-center gap-1 rounded border px-1.5 text-xs font-medium whitespace-nowrap",
      TONE[tone],
      className
    )}
  >
    {children}
  </span>
);
