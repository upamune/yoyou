/** ツールチップ（Base UI の Tooltip）。2 つ目以降は待たずに動かさず出す（data-instant）。 */
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";

export const TooltipProvider = ({
  children,
}: {
  readonly children: ReactNode;
}) => <BaseTooltip.Provider delay={500}>{children}</BaseTooltip.Provider>;

export const Tooltip = ({
  content,
  children,
}: {
  readonly content: ReactNode;
  readonly children: ReactElement;
}) => (
  <BaseTooltip.Root>
    <BaseTooltip.Trigger render={children} />
    <BaseTooltip.Portal>
      <BaseTooltip.Positioner className="z-50" sideOffset={6}>
        <BaseTooltip.Popup className="pop border-line bg-overlay text-fg shadow-popover flex items-center gap-2 rounded-md border px-2 py-1 text-xs">
          {content}
        </BaseTooltip.Popup>
      </BaseTooltip.Positioner>
    </BaseTooltip.Portal>
  </BaseTooltip.Root>
);
