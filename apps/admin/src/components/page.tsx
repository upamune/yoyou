import type { ReactNode } from "react";

import { cn } from "../lib/cn.ts";

/** ページの上端の帯（パンくずと操作）。 */
export const PageHeader = ({
  title,
  actions,
}: {
  readonly title: ReactNode;
  readonly actions?: ReactNode;
}) => (
  <header className="border-line flex h-12 shrink-0 items-center gap-3 border-b px-(--page-px)">
    <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
      {title}
    </div>
    {actions === undefined ? null : (
      <div className="flex items-center gap-1.5">{actions}</div>
    )}
  </header>
);

export const PageBody = ({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) => (
  <div className={cn("min-h-0 flex-1 overflow-y-auto", className)}>
    {children}
  </div>
);

/** 表の上の絞り込みなどの帯。 */
export const Toolbar = ({ children }: { readonly children: ReactNode }) => (
  <div className="border-line flex flex-wrap items-center gap-2 border-b px-(--page-px) py-2">
    {children}
  </div>
);

export const ErrorNote = ({ children }: { readonly children: ReactNode }) => (
  <p
    className="border-danger/30 bg-danger-soft text-danger m-(--page-px) rounded-md border px-3 py-2 text-sm"
    role="alert"
  >
    {children}
  </p>
);
