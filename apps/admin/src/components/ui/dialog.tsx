/** ダイアログ（中央のモーダル）と、右から出るシート（共有パネル）。Base UI の Dialog。 */
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import type { ReactNode } from "react";

import { cn } from "../../lib/cn.ts";
import { XIcon } from "../icons.tsx";

export const Dialog = BaseDialog.Root;

const Backdrop = () => (
  <BaseDialog.Backdrop className="backdrop fixed inset-0 bg-black/55 supports-[-webkit-touch-callout:none]:absolute" />
);

interface ContentProps {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}

const Header = ({
  title,
  description,
}: Pick<ContentProps, "title" | "description">) => (
  <div className="flex items-start justify-between gap-4">
    <div className="min-w-0 space-y-1">
      <BaseDialog.Title className="text-fg text-base font-semibold">
        {title}
      </BaseDialog.Title>
      {description === undefined ? null : (
        <BaseDialog.Description className="text-fg-muted text-sm">
          {description}
        </BaseDialog.Description>
      )}
    </div>
    <BaseDialog.Close
      aria-label="閉じる"
      className="press text-fg-subtle hover:bg-hover hover:text-fg -mt-1 -mr-1 inline-flex size-7 items-center justify-center rounded-md"
    >
      <XIcon />
    </BaseDialog.Close>
  </div>
);

export const DialogContent = ({
  title,
  description,
  children,
  className,
}: ContentProps) => (
  <BaseDialog.Portal>
    <Backdrop />
    <BaseDialog.Popup
      className={cn(
        "modal fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-4rem)] w-[28rem] max-w-[calc(100vw-2rem)] -translate-1/2 flex-col gap-4 overflow-y-auto overscroll-contain",
        "border-line bg-surface shadow-popover rounded-xl border p-5 outline-none",
        className
      )}
    >
      <Header description={description} title={title} />
      {children}
    </BaseDialog.Popup>
  </BaseDialog.Portal>
);

export const SheetContent = ({
  title,
  description,
  children,
  className,
}: ContentProps) => (
  <BaseDialog.Portal>
    <Backdrop />
    <BaseDialog.Popup
      className={cn(
        "sheet fixed top-2 right-2 bottom-2 z-50 flex w-[30rem] max-w-[calc(100vw-1rem)] flex-col",
        "border-line bg-surface shadow-popover rounded-xl border outline-none",
        className
      )}
    >
      <div className="border-line border-b px-5 pt-4 pb-3">
        <Header description={description} title={title} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {children}
      </div>
    </BaseDialog.Popup>
  </BaseDialog.Portal>
);
