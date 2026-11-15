import { useEffect, useState } from "react";
import { toast } from "sonner";

import { cn } from "../lib/cn.ts";
import { CheckIcon, CopyIcon } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import type { ButtonSize, ButtonVariant } from "./ui/button.tsx";

export const copyText = async (
  text: string,
  label = "コピーしました"
): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);

    return true;
  } catch {
    toast.error("クリップボードに書けませんでした");

    return false;
  }
};

/** 押すとコピーし、1.5 秒だけチェックに変わる。 */
export const CopyButton = ({
  text,
  label = "コピー",
  variant = "outline",
  size = "md",
  className,
  showLabel = true,
}: {
  readonly text: string;
  readonly label?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly className?: string;
  readonly showLabel?: boolean;
}) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const timer = copied ? setTimeout(() => setCopied(false), 1500) : undefined;

    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <Button
      aria-label={showLabel ? undefined : label}
      className={cn("relative", className)}
      onClick={() => {
        void copyText(text).then((ok) => setCopied(ok));
      }}
      size={size}
      variant={variant}
    >
      <span className="relative inline-flex size-4 items-center justify-center">
        <CopyIcon
          className={cn(
            "absolute transition-[opacity,scale,filter] duration-(--duration-fast) ease-out",
            copied
              ? "scale-50 opacity-0 blur-[2px]"
              : "blur-0 scale-100 opacity-100"
          )}
        />
        <CheckIcon
          className={cn(
            "text-ok absolute transition-[opacity,scale,filter] duration-(--duration-fast) ease-out",
            copied
              ? "blur-0 scale-100 opacity-100"
              : "scale-50 opacity-0 blur-[2px]"
          )}
        />
      </span>
      {showLabel ? <span>{copied ? "コピーしました" : label}</span> : null}
    </Button>
  );
};
