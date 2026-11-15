/**
 * 16px の線のアイコン（依存を増やさないために手で持つ）。色は currentColor、太さは 1.5。
 * 装飾なので既定で aria-hidden。意味を持たせるときは隣に文字か aria-label を置く。
 */
import type { ReactNode, SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

const make = (name: string, body: ReactNode) => {
  const Icon = (props: IconProps) => (
    <svg
      aria-hidden="true"
      fill="none"
      height="16"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
      width="16"
      {...props}
    >
      {body}
    </svg>
  );

  Icon.displayName = `${name}Icon`;

  return Icon;
};

export const GlobeIcon = make(
  "Globe",
  <>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M1.75 8h12.5M8 1.75c1.7 1.8 2.5 3.9 2.5 6.25S9.7 12.45 8 14.25C6.3 12.45 5.5 10.35 5.5 8S6.3 3.55 8 1.75Z" />
  </>
);

export const UsersIcon = make(
  "Users",
  <>
    <circle cx="6" cy="5.5" r="2.25" />
    <path d="M1.75 13.25c.4-2.2 2.1-3.5 4.25-3.5s3.85 1.3 4.25 3.5" />
    <path d="M10.5 3.4a2.25 2.25 0 0 1 0 4.2M11.75 9.9c1.3.4 2.2 1.6 2.5 3.35" />
  </>
);

export const LockIcon = make(
  "Lock",
  <>
    <rect x="3" y="7" width="10" height="7" rx="1.5" />
    <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" />
  </>
);

export const ShareIcon = make(
  "Share",
  <>
    <path d="M8 10V2M5 4.75 8 1.75l3 3" />
    <path d="M5.5 6.75H4.25a1.5 1.5 0 0 0-1.5 1.5v4.5a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5v-4.5a1.5 1.5 0 0 0-1.5-1.5H10.5" />
  </>
);

export const CopyIcon = make(
  "Copy",
  <>
    <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5" />
    <path d="M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5h1.5" />
  </>
);

export const CheckIcon = make("Check", <path d="m3 8.5 3.25 3.25L13 4.75" />);

export const LinkIcon = make(
  "Link",
  <>
    <path d="M6.75 9.25a3 3 0 0 0 4.25 0l2-2a3 3 0 0 0-4.25-4.25l-.75.75" />
    <path d="M9.25 6.75a3 3 0 0 0-4.25 0l-2 2a3 3 0 0 0 4.25 4.25l.75-.75" />
  </>
);

export const QrIcon = make(
  "Qr",
  <>
    <rect x="2.25" y="2.25" width="4.5" height="4.5" rx=".75" />
    <rect x="9.25" y="2.25" width="4.5" height="4.5" rx=".75" />
    <rect x="2.25" y="9.25" width="4.5" height="4.5" rx=".75" />
    <path d="M9.25 9.25h2v2h-2zM11.25 11.25h2.5v2.5M9.25 13.75h.01" />
  </>
);

export const TrashIcon = make(
  "Trash",
  <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4 4.25l.6 8.6a1.5 1.5 0 0 0 1.5 1.4h3.8a1.5 1.5 0 0 0 1.5-1.4l.6-8.6" />
);

export const UndoIcon = make(
  "Undo",
  <>
    <path d="M3.25 2.75v3.5h3.5" />
    <path d="M3.5 6.25A5.25 5.25 0 1 1 3 9.75" />
  </>
);

export const SearchIcon = make(
  "Search",
  <>
    <circle cx="7" cy="7" r="4.75" />
    <path d="m10.5 10.5 3.25 3.25" />
  </>
);

export const KeyIcon = make(
  "Key",
  <>
    <circle cx="5.25" cy="10.75" r="3" />
    <path d="m7.4 8.6 6.35-6.35M11.25 4.75l1.75 1.75M9.5 6.5l1.25 1.25" />
  </>
);

export const ScrollIcon = make(
  "Scroll",
  <>
    <path d="M4.25 2.25h7.5a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-7.5a1.5 1.5 0 0 1-1.5-1.5v-8.5a1.5 1.5 0 0 1 1.5-1.5Z" />
    <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" />
  </>
);

export const LayersIcon = make(
  "Layers",
  <>
    <path d="m8 1.75 6.25 3.5L8 8.75l-6.25-3.5L8 1.75Z" />
    <path d="m1.75 8.25 6.25 3.5 6.25-3.5M1.75 11 8 14.5l6.25-3.5" />
  </>
);

export const PlusIcon = make("Plus", <path d="M8 3v10M3 8h10" />);

export const XIcon = make("X", <path d="m4 4 8 8M12 4l-8 8" />);

export const ChevronDownIcon = make("ChevronDown", <path d="m4 6 4 4 4-4" />);

export const ChevronRightIcon = make("ChevronRight", <path d="m6 4 4 4-4 4" />);

export const ExternalIcon = make(
  "External",
  <>
    <path d="M9.25 2.25h4.5v4.5M13.75 2.25 7.5 8.5" />
    <path d="M11.75 9.25v3a1.5 1.5 0 0 1-1.5 1.5h-6a1.5 1.5 0 0 1-1.5-1.5v-6a1.5 1.5 0 0 1 1.5-1.5h3" />
  </>
);

export const LogoutIcon = make(
  "Logout",
  <path d="M6.25 13.75h-2.5a1.5 1.5 0 0 1-1.5-1.5v-8.5a1.5 1.5 0 0 1 1.5-1.5h2.5M10.25 11.25 13.5 8l-3.25-3.25M13.5 8H6" />
);

export const RowsIcon = make(
  "Rows",
  <>
    <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="1.5" />
    <path d="M2.25 6.25h11.5M2.25 9.75h11.5" />
  </>
);

export const KeyboardIcon = make(
  "Keyboard",
  <>
    <rect x="1.75" y="3.75" width="12.5" height="8.5" rx="1.5" />
    <path d="M4.5 6.5h.01M7 6.5h.01M9.5 6.5h.01M12 6.5h-.5M4.5 9.5h7" />
  </>
);

export const EyeIcon = make(
  "Eye",
  <>
    <path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8Z" />
    <circle cx="8" cy="8" r="1.75" />
  </>
);

export const FolderIcon = make(
  "Folder",
  <path d="M2.25 4.25a1.5 1.5 0 0 1 1.5-1.5h2.5l1.5 1.75h4.5a1.5 1.5 0 0 1 1.5 1.5v5.75a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-7.5Z" />
);

export const MailIcon = make(
  "Mail",
  <>
    <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.5" />
    <path d="m2.25 4.25 5.75 4.5 5.75-4.5" />
  </>
);

export const ShieldIcon = make(
  "Shield",
  <path d="M8 1.75 13.25 3.5v4c0 3.25-2.25 5.5-5.25 6.75C5 13 2.75 10.75 2.75 7.5v-4L8 1.75Z" />
);
