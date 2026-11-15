import { cn } from "../../lib/cn.ts";
import { isMac } from "../../lib/platform.ts";
import { formatShortcut } from "../../lib/shortcuts.ts";

const Kbd = ({
  children,
  className,
}: {
  readonly children: string;
  readonly className?: string;
}) => (
  <kbd
    className={cn(
      "border-line bg-raised text-fg-muted inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 font-mono text-[10px] leading-none",
      className
    )}
  >
    {children}
  </kbd>
);

/** "mod+k" のような表記をキーの並びで出す。 */
export const Shortcut = ({
  keys,
  className,
}: {
  readonly keys: string;
  readonly className?: string;
}) => (
  <span className={cn("inline-flex items-center gap-0.5", className)}>
    {formatShortcut(keys, isMac()).map((key, index) => (
      // oxlint-disable-next-line react/no-array-index-key -- 同じキーが並ぶことがあり、順番そのものが識別子
      <Kbd key={`${index}-${key}`}>{key}</Kbd>
    ))}
  </span>
);
