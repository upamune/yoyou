import type { Visibility } from "../lib/api/schema.ts";
import { cn } from "../lib/cn.ts";
import {
  VISIBILITIES,
  VISIBILITY_HINT,
  VISIBILITY_LABEL,
} from "../lib/visibility.ts";
import { GlobeIcon, LockIcon, UsersIcon } from "./icons.tsx";
import type { SelectOption } from "./ui/select.tsx";

const ICON = {
  invited: UsersIcon,
  private: LockIcon,
  public: GlobeIcon,
} as const;

const TONE: Readonly<Record<Visibility, string>> = {
  invited: "text-warn",
  private: "text-fg-subtle",
  public: "text-ok",
};

export const VisibilityIcon = ({
  visibility,
  className,
}: {
  readonly visibility: Visibility;
  readonly className?: string;
}) => {
  const Icon = ICON[visibility];

  return <Icon className={cn("size-3.5", TONE[visibility], className)} />;
};

/** 公開範囲のバッジ（一覧でも常に見せる）。 */
export const VisibilityBadge = ({
  visibility,
  inherited = false,
  className,
}: {
  readonly visibility: Visibility;
  /** サイトの公開範囲を引き継いでいる（パスに規則が無い）。 */
  readonly inherited?: boolean;
  readonly className?: string;
}) => (
  <span
    className={cn(
      "border-line bg-raised/60 text-fg-muted inline-flex h-5 items-center gap-1 rounded border px-1.5 text-xs font-medium whitespace-nowrap",
      inherited && "border-dashed bg-transparent",
      className
    )}
    title={`${VISIBILITY_LABEL[visibility]}: ${VISIBILITY_HINT[visibility]}${inherited ? "（サイトの設定を引き継ぐ）" : ""}`}
  >
    <VisibilityIcon visibility={visibility} />
    {VISIBILITY_LABEL[visibility]}
  </span>
);

export const VISIBILITY_OPTIONS: readonly SelectOption<Visibility>[] =
  VISIBILITIES.map((visibility) => ({
    hint: VISIBILITY_HINT[visibility],
    icon: <VisibilityIcon visibility={visibility} />,
    label: VISIBILITY_LABEL[visibility],
    value: visibility,
  }));
