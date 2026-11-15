/** 招待リンクの一覧と失効。発行は共有パネルから（QR と見え方のプレビューもそこにある）。 */
import { useQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";

import { DataTable } from "../../components/data-table.tsx";
import { EmptyState } from "../../components/empty-state.tsx";
import { LinkIcon, PlusIcon, TrashIcon } from "../../components/icons.tsx";
import { ErrorNote, Toolbar } from "../../components/page.tsx";
import { LinkStatusBadge } from "../../components/sharing.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Tooltip } from "../../components/ui/tooltip.tsx";
import { errorMessage } from "../../lib/api/client.ts";
import type { InviteLink, SiteDetail } from "../../lib/api/schema.ts";
import { formatDateTime, formatRelative } from "../../lib/format.ts";
import { useRevokeInviteLink } from "../../lib/mutations.ts";
import { linksQuery } from "../../lib/queries.ts";
import { ui } from "../../lib/ui-store.ts";
import { useNow } from "../../lib/use-now.ts";

const RevokeButton = ({ link }: { readonly link: InviteLink }) => {
  const revoke = useRevokeInviteLink();

  return link.status === "active" ? (
    <Tooltip content="失効させる（参加済みの人の招待は残る）">
      <Button
        aria-label={`招待リンク ${link.id} を失効させる`}
        onClick={() => revoke(link)}
        size="icon"
        variant="ghost"
      >
        <TrashIcon />
      </Button>
    </Tooltip>
  ) : null;
};

const useColumns = (now: number) =>
  useMemo<ColumnDef<InviteLink>[]>(
    () => [
      {
        accessorKey: "status",
        cell: ({ row }) => <LinkStatusBadge status={row.original.status} />,
        header: "状態",
        size: 96,
      },
      {
        accessorKey: "path",
        cell: ({ row }) =>
          row.original.path === null ? (
            <span className="text-fg-muted">サイト全体</span>
          ) : (
            <code className="text-fg font-mono text-xs">
              {row.original.path}
            </code>
          ),
        header: "対象",
      },
      { accessorKey: "role", header: "ロール", size: 80 },
      {
        accessorKey: "useCount",
        cell: ({ row }) => (
          <span className="text-fg-muted" data-numeric>
            {row.original.useCount} / {row.original.maxUses}
          </span>
        ),
        header: "参加",
        size: 80,
      },
      {
        accessorKey: "expiresAt",
        cell: ({ row }) => (
          <time
            className="text-fg-muted text-xs"
            dateTime={row.original.expiresAt}
            title={formatDateTime(row.original.expiresAt)}
          >
            {formatRelative(row.original.expiresAt, now)}
          </time>
        ),
        header: "期限",
        size: 110,
      },
      {
        accessorKey: "createdBy",
        cell: ({ row }) => (
          <span className="text-fg-subtle">
            {row.original.createdBy ?? row.original.createdByToken ?? "—"}
          </span>
        ),
        header: "発行",
        meta: { className: "hidden lg:table-cell" },
      },
      {
        cell: ({ row }) => <RevokeButton link={row.original} />,
        enableSorting: false,
        header: () => <span className="sr-only">操作</span>,
        id: "actions",
        meta: { className: "text-right" },
        size: 56,
      },
    ],
    [now]
  );

export const LinksTab = ({ site }: { readonly site: SiteDetail }) => {
  const links = useQuery(linksQuery(site.name));
  const columns = useColumns(useNow());

  const issue = (
    <Button
      onClick={() => ui.openShare({ path: null, site: site.name })}
      variant="primary"
    >
      <PlusIcon />
      招待リンクを発行
    </Button>
  );

  if (links.isPending) {
    return <Skeleton className="m-(--page-px) h-40" />;
  }

  if (links.isError) {
    return <ErrorNote>{errorMessage(links.error)}</ErrorNote>;
  }

  return (
    <>
      {links.data.length === 0 ? null : (
        <Toolbar>
          <p className="text-fg-subtle flex-1 text-xs">
            トークンは発行したときにだけ表示されます。ここではリンクの状態と失効だけを扱います。
          </p>
          {issue}
        </Toolbar>
      )}
      <DataTable
        columns={columns}
        data={links.data}
        empty={
          <EmptyState
            action={issue}
            icon={<LinkIcon />}
            title="招待リンクはまだありません"
          >
            リンクを開いて Access
            でログインした人が、そのまま招待に加わります。人数と期限を絞って配れます。
          </EmptyState>
        }
        label="招待リンク"
        rowId={(link) => link.id}
      />
    </>
  );
};
