/** タブ（Base UI の Tabs）。下線のインジケータだけを動かす。 */
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";

export const Tabs = BaseTabs.Root;
export const TabPanel = BaseTabs.Panel;

export const TabList = ({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) => (
  <BaseTabs.List
    className={cn(
      "border-line relative flex [scrollbar-width:none] items-center gap-1 overflow-x-auto border-b [&::-webkit-scrollbar]:hidden",
      className
    )}
  >
    {children}
    <BaseTabs.Indicator className="bg-fg absolute bottom-[-1px] left-0 h-px w-(--active-tab-width) translate-x-(--active-tab-left)" />
  </BaseTabs.List>
);

export const Tab = ({
  value,
  children,
}: {
  readonly value: string;
  readonly children: ReactNode;
}) => (
  <BaseTabs.Tab
    className="text-fg-muted hover:text-fg data-active:text-fg focus-visible:ring-accent inline-flex h-9 shrink-0 cursor-default items-center gap-1.5 px-2 text-sm whitespace-nowrap outline-none select-none focus-visible:rounded focus-visible:ring-2"
    value={value}
  >
    {children}
  </BaseTabs.Tab>
);
