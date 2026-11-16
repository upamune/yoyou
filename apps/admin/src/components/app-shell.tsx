/** 左のサイドバー（Linear 風）と本文。下部に誰としてログインしているかを常に出す。 */
import { useQuery } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { logout } from "../lib/logout.ts";
import { sitesQuery } from "../lib/queries.ts";
import { ui, useUi } from "../lib/ui-store.ts";
import { usePermissions, useSession } from "../lib/use-session.ts";
import { useShortcuts } from "../lib/use-shortcuts.ts";
import { CommandPalette } from "./command-palette.tsx";
import { copyText } from "./copy-button.tsx";
import {
  KeyIcon,
  KeyboardIcon,
  LayersIcon,
  LogoutIcon,
  RowsIcon,
  ScrollIcon,
  SearchIcon,
} from "./icons.tsx";
import { SharePanel } from "./share-panel.tsx";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";
import { Button } from "./ui/button.tsx";
import { Shortcut } from "./ui/kbd.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

const navClass =
  "press flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm text-fg-muted hover:bg-hover hover:text-fg data-[status=active]:bg-raised data-[status=active]:text-fg [&_svg]:size-4 [&_svg]:text-fg-subtle data-[status=active]:[&_svg]:text-fg-muted";

const NavItem = ({
  to,
  icon,
  label,
  count,
}: {
  readonly to: "/sites" | "/tokens" | "/audit";
  readonly icon: ReactNode;
  readonly label: string;
  readonly count?: number;
}) => (
  <Link
    activeOptions={{ includeSearch: false }}
    className={navClass}
    search={{}}
    to={to}
  >
    {icon}
    <span className="flex-1">{label}</span>
    {count === undefined ? null : (
      <span className="text-fg-subtle text-xs" data-numeric>
        {count}
      </span>
    )}
  </Link>
);

const Account = () => {
  const current = useSession();
  const density = useUi((state) => state.density);

  return (
    <div className="border-line space-y-1 border-t p-2">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <span className="bg-accent-soft text-fg flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium uppercase">
          {current?.email.slice(0, 1) ?? "?"}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className="text-fg block truncate text-xs"
            title={current?.email}
          >
            {current?.email}
          </span>
          <span className="text-fg-subtle block text-[11px]">
            {current?.admin === true ? "admin" : "招待されたサイトのみ"}
          </span>
        </span>
      </div>
      <div className="flex items-center gap-1 px-1">
        <Tooltip
          content={
            <>
              表示密度: {density === "compact" ? "compact" : "comfortable"}{" "}
              <Shortcut keys="shift+d" />
            </>
          }
        >
          <Button
            aria-label="表示密度を切り替える"
            onClick={() => ui.toggleDensity()}
            size="icon"
            variant="ghost"
          >
            <RowsIcon />
          </Button>
        </Tooltip>
        <Tooltip
          content={
            <>
              ショートカット <Shortcut keys="?" />
            </>
          }
        >
          <Button
            aria-label="キーボードショートカット"
            onClick={() => ui.setHelp(true)}
            size="icon"
            variant="ghost"
          >
            <KeyboardIcon />
          </Button>
        </Tooltip>
        <Tooltip content="ログアウト">
          <Button
            aria-label="ログアウト"
            className="ml-auto"
            onClick={() => {
              void logout();
            }}
            size="icon"
            variant="ghost"
          >
            <LogoutIcon />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
};

const Sidebar = () => {
  const sites = useQuery(sitesQuery());
  const can = usePermissions();

  return (
    <aside className="border-line bg-surface hidden w-56 shrink-0 flex-col border-r md:flex">
      <div className="flex h-12 items-center gap-2 px-3">
        <img
          alt=""
          className="size-5"
          height={20}
          src="/favicon.svg"
          width={20}
        />
        <span className="text-sm font-semibold tracking-tight" translate="no">
          yoyou
        </span>
        <span className="text-fg-subtle text-xs">admin</span>
      </div>
      <div className="px-2 pb-2">
        <button
          className="press border-line bg-canvas text-fg-subtle hover:border-line-strong hover:text-fg-muted flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-sm"
          onClick={() => ui.setPalette(true)}
          type="button"
        >
          <SearchIcon className="size-3.5" />
          <span className="flex-1 text-left">検索・操作</span>
          <Shortcut keys="mod+k" />
        </button>
      </div>
      <nav aria-label="メイン" className="flex-1 space-y-0.5 px-2">
        <NavItem
          count={sites.data?.length}
          icon={<LayersIcon />}
          label="サイト"
          to="/sites"
        />
        {can.admin ? (
          <>
            <NavItem icon={<KeyIcon />} label="トークン" to="/tokens" />
            <NavItem icon={<ScrollIcon />} label="監査ログ" to="/audit" />
          </>
        ) : null}
      </nav>
      <Account />
    </aside>
  );
};

/** 狭い画面ではサイドバーの代わりに上の帯を出す。サイドバーと同じ行き先を全部出す。 */
const MobileBar = () => {
  const can = usePermissions();

  return (
    <div className="border-line bg-surface flex h-11 items-center gap-1 border-b px-2 md:hidden">
      <NavItem icon={<LayersIcon />} label="サイト" to="/sites" />
      {can.admin ? (
        <>
          <NavItem icon={<KeyIcon />} label="トークン" to="/tokens" />
          <NavItem icon={<ScrollIcon />} label="監査ログ" to="/audit" />
        </>
      ) : null}
      <Button
        aria-label="検索・操作"
        className="ml-auto"
        onClick={() => ui.setPalette(true)}
        size="icon"
        variant="ghost"
      >
        <SearchIcon />
      </Button>
    </div>
  );
};

const useGlobalShortcuts = () => {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const sites = useQuery(sitesQuery());
  const can = usePermissions();
  const { site } = params;
  const url = sites.data?.find((item) => item.name === site)?.url;

  useShortcuts({
    "copy-url":
      url === undefined
        ? undefined
        : () => {
            void copyText(url, "URL をコピーしました");
          },
    density: ui.toggleDensity,
    "go-audit": can.admin
      ? () => {
          void navigate({ search: {}, to: "/audit" });
        }
      : undefined,
    "go-sites": () => {
      void navigate({ search: {}, to: "/sites" });
    },
    "go-tokens": can.admin
      ? () => {
          void navigate({ search: {}, to: "/tokens" });
        }
      : undefined,
    help: () => ui.setHelp(true),
    palette: ui.togglePalette,
    search: () =>
      document.querySelector<HTMLInputElement>("[data-search]")?.focus(),
    share:
      site === undefined ? undefined : () => ui.openShare({ path: null, site }),
  });
};

export const AppShell = () => {
  useGlobalShortcuts();

  return (
    <div className="flex h-full">
      <a
        className="bg-accent text-accent-fg sr-only z-50 rounded-md px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        href="#main"
      >
        本文へ移動
      </a>
      <Sidebar />
      <main
        className="flex min-w-0 flex-1 flex-col overflow-hidden"
        id="main"
        tabIndex={-1}
      >
        <MobileBar />
        <Outlet />
      </main>
      <CommandPalette />
      <SharePanel />
      <ShortcutsDialog />
    </div>
  );
};
