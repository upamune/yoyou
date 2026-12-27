/**
 * ⌘K のコマンドパレット（cmdk）。1 日に何度も開くので、開閉は動かさない。
 * 移動・サイトを開く・共有・表示の切り替え・ログアウトをまとめる。
 */
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Command } from "cmdk";
import type { ReactNode } from "react";

import { logout } from "../lib/logout.ts";
import { siteQuery, sitesQuery } from "../lib/queries.ts";
import { ui, useUi } from "../lib/ui-store.ts";
import { usePermissions } from "../lib/use-session.ts";
import { openUrl } from "../lib/visibility.ts";
import { copyText } from "./copy-button.tsx";
import {
  CopyIcon,
  ExternalIcon,
  KeyIcon,
  KeyboardIcon,
  LayersIcon,
  LogoutIcon,
  RowsIcon,
  ScrollIcon,
  SearchIcon,
  ShareIcon,
} from "./icons.tsx";
import { Shortcut } from "./ui/kbd.tsx";
import { VisibilityBadge } from "./visibility.tsx";

const Item = ({
  value,
  keywords,
  icon,
  children,
  shortcut,
  onSelect,
}: {
  readonly value: string;
  readonly keywords?: readonly string[];
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly shortcut?: string;
  readonly onSelect: () => void;
}) => (
  <Command.Item
    className="text-fg-muted [&_svg]:text-fg-subtle mx-1 flex h-9 cursor-default items-center gap-2.5 rounded-md px-2.5 text-sm select-none [&_svg]:size-4"
    keywords={keywords === undefined ? undefined : [...keywords]}
    onSelect={() => {
      ui.setPalette(false);
      onSelect();
    }}
    value={value}
  >
    {icon}
    <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
    {shortcut === undefined ? null : <Shortcut keys={shortcut} />}
  </Command.Item>
);

const SiteCommands = () => {
  const sites = useQuery(sitesQuery());
  const navigate = useNavigate();

  return (
    <>
      <Command.Group heading="サイト">
        {(sites.data ?? []).map((site) => (
          <Item
            icon={<LayersIcon />}
            key={site.name}
            keywords={[site.url, site.visibility]}
            onSelect={() => {
              void navigate({
                params: { site: site.name },
                to: "/sites/$site",
              });
            }}
            value={`open ${site.name}`}
          >
            <span className="text-fg truncate">{site.name}</span>
            <VisibilityBadge visibility={site.visibility} />
          </Item>
        ))}
      </Command.Group>
      <Command.Group heading="共有">
        {(sites.data ?? []).map((site) => (
          <Item
            icon={<ShareIcon />}
            key={site.name}
            keywords={["share", "invite", "招待", site.name]}
            onSelect={() => ui.openShare({ path: null, site: site.name })}
            value={`share ${site.name}`}
          >
            <span className="truncate">
              <span className="text-fg">{site.name}</span> を共有…
            </span>
          </Item>
        ))}
      </Command.Group>
    </>
  );
};

const CurrentSiteCommands = ({ site }: { readonly site: string }) => {
  const { data: current } = useQuery(siteQuery(site));

  return (
    <Command.Group heading={`このサイト（${site}）`}>
      <Item
        icon={<ShareIcon />}
        onSelect={() => ui.openShare({ path: null, site })}
        shortcut="s"
        value={`current share ${site}`}
      >
        共有パネルを開く
      </Item>
      {current === undefined ? null : (
        <>
          <Item
            icon={<CopyIcon />}
            onSelect={() => {
              void copyText(current.url, "URL をコピーしました");
            }}
            shortcut="c"
            value={`current copy ${site}`}
          >
            URL をコピー
          </Item>
          <Item
            icon={<ExternalIcon />}
            onSelect={() => {
              window.open(openUrl(current), "_blank", "noreferrer");
            }}
            value={`current open ${site}`}
          >
            サイトを新しいタブで開く
          </Item>
        </>
      )}
    </Command.Group>
  );
};

export const CommandPalette = () => {
  const open = useUi((state) => state.palette);
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const can = usePermissions();

  return (
    <BaseDialog.Root onOpenChange={(next) => ui.setPalette(next)} open={open}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45" />
        <BaseDialog.Popup className="border-line bg-overlay shadow-popover fixed top-[14vh] left-1/2 z-50 w-[36rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-xl border outline-none">
          <BaseDialog.Title className="sr-only">
            コマンドパレット
          </BaseDialog.Title>
          <Command label="コマンドパレット" loop>
            <div className="border-line flex items-center gap-2 border-b px-3.5">
              <SearchIcon className="text-fg-subtle size-4" />
              <Command.Input
                autoFocus
                className="text-fg placeholder:text-fg-subtle h-12 flex-1 bg-transparent text-base outline-none"
                placeholder="サイト名・操作を入力…"
              />
            </div>
            <Command.List className="max-h-[min(24rem,60vh)] overflow-y-auto overscroll-contain py-1.5">
              <Command.Empty className="text-fg-subtle px-4 py-8 text-center text-sm">
                一致するものがありません
              </Command.Empty>
              {params.site === undefined ? null : (
                <CurrentSiteCommands site={params.site} />
              )}
              <Command.Group heading="移動">
                <Item
                  icon={<LayersIcon />}
                  onSelect={() => {
                    void navigate({ search: {}, to: "/sites" });
                  }}
                  shortcut="g s"
                  value="go sites サイト一覧"
                >
                  サイト一覧
                </Item>
                {can.admin ? (
                  <>
                    <Item
                      icon={<KeyIcon />}
                      onSelect={() => {
                        void navigate({ search: {}, to: "/tokens" });
                      }}
                      shortcut="g t"
                      value="go tokens トークン"
                    >
                      トークン
                    </Item>
                    <Item
                      icon={<ScrollIcon />}
                      onSelect={() => {
                        void navigate({ search: {}, to: "/audit" });
                      }}
                      shortcut="g a"
                      value="go audit 監査ログ"
                    >
                      監査ログ
                    </Item>
                  </>
                ) : null}
              </Command.Group>
              <SiteCommands />
              <Command.Group heading="表示">
                <Item
                  icon={<RowsIcon />}
                  onSelect={() => ui.toggleDensity()}
                  shortcut="shift+d"
                  value="density 密度 compact comfortable"
                >
                  表示密度を切り替える
                </Item>
                <Item
                  icon={<KeyboardIcon />}
                  onSelect={() => ui.setHelp(true)}
                  shortcut="?"
                  value="shortcuts ショートカット help"
                >
                  キーボードショートカット
                </Item>
              </Command.Group>
              <Command.Group heading="アカウント">
                <Item
                  icon={<LogoutIcon />}
                  onSelect={() => {
                    void logout();
                  }}
                  value="logout ログアウト sign out"
                >
                  ログアウト
                </Item>
              </Command.Group>
            </Command.List>
          </Command>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
};
