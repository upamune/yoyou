import type { ReactNode } from "react";

import { cn } from "../lib/cn.ts";

/** 空の状態。何が無いか、次に何をすればよいかを 1 つの行動で示す。 */
export const EmptyState = ({
  icon,
  title,
  children,
  action,
  className,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly children?: ReactNode;
  readonly action?: ReactNode;
  readonly className?: string;
}) => (
  <div
    className={cn(
      "flex flex-col items-center justify-center gap-3 px-6 py-14 text-center",
      className
    )}
  >
    <div className="border-line bg-raised text-fg-muted relative flex size-11 items-center justify-center rounded-xl border shadow-[inset_0_1px_0_oklch(1_0_0/0.04)] [&_svg]:size-5">
      {icon}
    </div>
    <div className="space-y-1">
      <p className="text-fg text-sm font-medium">{title}</p>
      {children === undefined ? null : (
        <div className="text-fg-muted mx-auto max-w-sm text-sm">{children}</div>
      )}
    </div>
    {action}
  </div>
);
