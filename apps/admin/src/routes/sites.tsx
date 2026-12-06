/** サイト一覧。公開範囲のバッジを常に出し、その場で変えられる（楽観的更新）。 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";

import { CopyButton } from "../components/copy-button.tsx";
import { DataTable } from "../components/data-table.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import {
  ExternalIcon,
  LayersIcon,
  SearchIcon,
  ShareIcon,
  XIcon,
} from "../components/icons.tsx";
import {
  ErrorNote,
  PageBody,
  PageHeader,
  Toolbar,
} from "../components/page.tsx";
import { Button, buttonClass } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Shortcut } from "../components/ui/kbd.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
} from "../components/ui/menu.tsx";
import { Segmented } from "../components/ui/segmented.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Tooltip } from "../components/ui/tooltip.tsx";
import { VisibilityBadge, VisibilityIcon } from "../components/visibility.tsx";
import { useVisibilityPending } from "../lib/acl-coordinator.ts";
import { errorMessage } from "../lib/api/client.ts";
import type { Site, Visibility } from "../lib/api/schema.ts";
import { displayUrl, formatDateTime, formatRelative } from "../lib/format.ts";
import { useSetVisibility } from "../lib/mutations.ts";
import { sitesQuery } from "../lib/queries.ts";
import { without } from "../lib/search.ts";
import { ui } from "../lib/ui-store.ts";
import { useNow } from "../lib/use-now.ts";
import { usePermissions } from "../lib/use-session.ts";
import {
  openUrl,
  VISIBILITIES,
  VISIBILITY_HINT,
  VISIBILITY_LABEL,
} from "../lib/visibility.ts";

const route = getRouteApi("/sites");

const DEPLOY_EXAMPLE = "npx @upamune/yoyou deploy ./site my-site";

/** 公開範囲のバッジ。share 権限があれば押して変えられる（変更中は二重送信を防ぐため無効化）。 */
export const VisibilityCell = ({ site }: { readonly site: Site }) => {
  const can = usePermissions();
  const change = useSetVisibility();
  const pending = useVisibilityPending(site.name);

  if (!can.share || site.deletingAt !== null) {
    return <VisibilityBadge visibility={site.visibility} />;
  }

  return (
    <Menu>
      <MenuTrigger
        aria-label={`${site.name} の公開範囲を変える`}
        className="press focus-visible:ring-accent rounded outline-none focus-visible:ring-2 data-disabled:opacity-50"
        disabled={pending}
      >
        <VisibilityBadge
          className="hover:border-line-strong hover:text-fg"
          visibility={site.visibility}
        />
      </MenuTrigger>
      <MenuContent align="start">
        <MenuLabel>公開範囲</MenuLabel>
        {VISIBILITIES.map((visibility) => (
          <MenuItem
            disabled={pending || visibility === site.visibility}
            key={visibility}
            onClick={() =>
              change.mutate({
                previous: site.visibility,
                site: site.name,
                visibility,
              })
            }
          >
            <VisibilityIcon visibility={visibility} />
            <span className="flex-1">{VISIBILITY_LABEL[visibility]}</span>
            <span className="text-fg-subtle text-xs">
              {VISIBILITY_HINT[visibility]}
            </span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
};

const RowActions = ({ site }: { readonly site: Site }) => (
  <div className="flex items-center justify-end gap-0.5 opacity-70 transition-opacity duration-(--duration-fast) group-hover:opacity-100 focus-within:opacity-100">
    <CopyButton
      label={`${site.name} の URL をコピー`}
      showLabel={false}
      size="icon"
      text={site.url}
      variant="ghost"
    />
    <Tooltip content="新しいタブで開く">
      <a
        aria-label={`${site.name} を開く`}
        className={buttonClass("ghost", "icon")}
        href={openUrl(site)}
        rel="noreferrer"
        target="_blank"
      >
        <ExternalIcon />
      </a>
    </Tooltip>
    <Tooltip content="共有">
      <Button
        aria-label={`${site.name} を共有`}
        onClick={() => ui.openShare({ path: null, site: site.name })}
        size="icon"
        variant="ghost"
      >
        <ShareIcon />
      </Button>
    </Tooltip>
  </div>
);

const useColumns = (now: number) =>
  useMemo<ColumnDef<Site>[]>(
    () => [
      {
        accessorKey: "name",
        cell: ({ row }) => (
          <Link
            className="hover:text-fg flex min-w-0 flex-col outline-none focus-visible:underline"
            params={{ site: row.original.name }}
            search={{}}
            to="/sites/$site"
          >
            <span className="text-fg truncate font-medium">
              {row.original.name}
            </span>
            <span className="text-fg-subtle truncate font-mono text-xs">
              {displayUrl(row.original.url)}
            </span>
          </Link>
        ),
        header: "サイト",
      },
      {
        accessorKey: "visibility",
        cell: ({ row }) => <VisibilityCell site={row.original} />,
        header: "公開範囲",
        size: 130,
      },
      {
        accessorKey: "currentRevision",
        cell: ({ row }) =>
          row.original.deletingAt === null ? (
            <span className="text-fg-muted font-mono text-xs">
              {row.original.currentRevision === null
                ? "—"
                : `r${row.original.currentRevision}`}
            </span>
          ) : (
            <span className="text-danger text-xs">削除中</span>
          ),
        header: "現行",
        meta: { className: "hidden sm:table-cell" },
        size: 80,
      },
      {
        accessorKey: "ownerEmail",
        cell: ({ row }) => (
          <span className="text-fg-muted">
            {row.original.ownerEmail ?? "—"}
          </span>
        ),
        header: "所有者",
        meta: { className: "hidden lg:table-cell" },
      },
      {
        accessorKey: "updatedAt",
        cell: ({ row }) => (
          <time
            className="text-fg-subtle text-xs"
            dateTime={row.original.updatedAt}
            title={formatDateTime(row.original.updatedAt)}
          >
            {formatRelative(row.original.updatedAt, now)}
          </time>
        ),
        header: "更新",
        meta: { className: "hidden md:table-cell" },
        size: 110,
      },
      {
        cell: ({ row }) => <RowActions site={row.original} />,
        enableSorting: false,
        header: () => <span className="sr-only">操作</span>,
        id: "actions",
        size: 116,
      },
    ],
    [now]
  );

const matches = (
  site: Site,
  query: string,
  visibility: Visibility | undefined
) =>
  (visibility === undefined || site.visibility === visibility) &&
  (query === "" ||
    site.name.includes(query) ||
    (site.ownerEmail ?? "").includes(query));

const Filters = ({ sites }: { readonly sites: readonly Site[] }) => {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  const counts = (visibility: Visibility) =>
    sites.filter((site) => site.visibility === visibility).length;

  return (
    <Toolbar>
      <div className="relative w-64 max-w-full">
        <SearchIcon className="text-fg-subtle pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
        <Input
          aria-label="サイトを絞り込む"
          className="pr-8 pl-8"
          data-search
          onChange={(event) => {
            const { value } = event.target;

            void navigate({
              replace: true,
              search: (prev) =>
                value === "" ? without(prev, "q") : { ...prev, q: value },
            });
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.currentTarget.blur();
            }
          }}
          placeholder="名前・所有者で絞り込む…"
          value={search.q ?? ""}
        />
        <Shortcut
          className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2"
          keys="/"
        />
      </div>
      <Segmented
        label="公開範囲で絞り込む"
        onChange={(value) => {
          void navigate({
            replace: true,
            search: (prev) =>
              value === "all"
                ? without(prev, "visibility")
                : { ...prev, visibility: value },
          });
        }}
        options={[
          {
            label: (
              <>
                すべて{" "}
                <span className="text-fg-subtle" data-numeric>
                  {sites.length}
                </span>
              </>
            ),
            value: "all",
          },
          ...VISIBILITIES.map((visibility) => ({
            label: (
              <>
                <VisibilityIcon visibility={visibility} />
                {VISIBILITY_LABEL[visibility]}
                <span className="text-fg-subtle" data-numeric>
                  {counts(visibility)}
                </span>
              </>
            ),
            value: visibility,
          })),
        ]}
        value={search.visibility ?? "all"}
      />
    </Toolbar>
  );
};

const NoSites = () => (
  <EmptyState
    action={
      <div className="border-line bg-surface flex items-center gap-2 rounded-lg border py-1 pr-1 pl-3">
        <code className="text-fg-muted font-mono text-xs">
          {DEPLOY_EXAMPLE}
        </code>
        <CopyButton
          label="コマンドをコピー"
          showLabel={false}
          size="icon"
          text={DEPLOY_EXAMPLE}
          variant="ghost"
        />
      </div>
    }
    icon={<LayersIcon />}
    title="まだサイトがありません"
  >
    フォルダを 1
    つデプロイすると、ここに並びます。新しいサイトは非公開で始まります。
  </EmptyState>
);

const NoMatch = () => {
  const navigate = route.useNavigate();

  return (
    <EmptyState
      action={
        <Button
          onClick={() => {
            void navigate({ search: {} });
          }}
          size="sm"
        >
          <XIcon />
          絞り込みを外す
        </Button>
      }
      icon={<SearchIcon />}
      title="一致するサイトがありません"
    />
  );
};

const LoadingRows = () => (
  <div className="space-y-2 px-(--page-px) py-3">
    {["a", "b", "c", "d", "e"].map((key) => (
      <Skeleton className="h-8 w-full" key={key} />
    ))}
  </div>
);

export const SitesPage = () => {
  const sites = useQuery(sitesQuery());
  const search = route.useSearch();
  const columns = useColumns(useNow());
  const all = sites.data ?? [];

  const shown = all.filter((site) =>
    matches(site, (search.q ?? "").toLowerCase(), search.visibility)
  );

  return (
    <>
      <PageHeader
        title={
          <>
            <h1 className="font-medium">サイト</h1>
            <span className="text-fg-subtle" data-numeric>
              {all.length}
            </span>
          </>
        }
      />
      {all.length === 0 ? null : <Filters sites={all} />}
      <PageBody>
        {sites.isPending ? <LoadingRows /> : null}
        {sites.isError ? (
          <ErrorNote>{errorMessage(sites.error)}</ErrorNote>
        ) : null}
        {sites.isSuccess ? (
          <DataTable
            columns={columns}
            data={shown}
            empty={all.length === 0 ? <NoSites /> : <NoMatch />}
            label="サイト"
            rowId={(site) => site.name}
          />
        ) : null}
      </PageBody>
    </>
  );
};
