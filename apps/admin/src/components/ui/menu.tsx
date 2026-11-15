/** ドロップダウンメニュー（Base UI の Menu）。トリガーの位置から出る。 */
import { Menu as BaseMenu } from "@base-ui/react/menu";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";

export const Menu = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;

export const popupClass =
  "pop z-50 min-w-44 rounded-lg border border-line bg-overlay p-1 text-sm shadow-popover outline-none";

export const itemClass = cn(
  "text-fg-muted flex h-7 cursor-default items-center gap-2 rounded px-2 outline-none select-none",
  "data-highlighted:bg-hover data-highlighted:text-fg [&_svg]:text-fg-subtle data-disabled:opacity-50"
);

export const MenuContent = ({
  children,
  align = "end",
}: {
  readonly children: ReactNode;
  readonly align?: "start" | "center" | "end";
}) => (
  <BaseMenu.Portal>
    <BaseMenu.Positioner align={align} className="z-50" sideOffset={4}>
      <BaseMenu.Popup className={popupClass}>{children}</BaseMenu.Popup>
    </BaseMenu.Positioner>
  </BaseMenu.Portal>
);

export const MenuItem = ({
  children,
  onClick,
  danger = false,
  disabled = false,
}: {
  readonly children: ReactNode;
  readonly onClick: () => void;
  readonly danger?: boolean;
  readonly disabled?: boolean;
}) => (
  <BaseMenu.Item
    className={cn(
      itemClass,
      danger && "text-danger data-highlighted:text-danger [&_svg]:text-danger"
    )}
    disabled={disabled}
    onClick={onClick}
  >
    {children}
  </BaseMenu.Item>
);

export const MenuLabel = ({ children }: { readonly children: ReactNode }) => (
  <div className="text-fg-subtle px-2 pt-1.5 pb-1 text-xs">{children}</div>
);
