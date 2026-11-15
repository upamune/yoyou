import { Link } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";

import type { AuditEntry } from "../lib/api/schema.ts";
import {
  actionGroup,
  actionLabel,
  auditActor,
  auditDetail,
} from "../lib/audit.ts";
import type { ActionGroup } from "../lib/audit.ts";
import { cn } from "../lib/cn.ts";
import { formatDateTime, formatRelative } from "../lib/format.ts";
import { useNow } from "../lib/use-now.ts";
import { DataTable } from "./data-table.tsx";
import { EmptyState } from "./empty-state.tsx";
import { ScrollIcon } from "./icons.tsx";

const GROUP_DOT: Readonly<Record<ActionGroup, string>> = {
  danger: "bg-danger",
  deploy: "bg-accent",
  sharing: "bg-warn",
  token: "bg-fg-subtle",
};

const Detail = ({ detail }: { readonly detail: AuditEntry["detail"] }) => {
  const pairs = auditDetail(detail);

  return (
    <span
      className="text-fg-subtle block truncate font-mono text-xs"
      title={pairs.map(([key, value]) => `${key}=${value}`).join("\n")}
    >
      {pairs.map(([key, value]) => (
        <span className="mr-2" key={key}>
          <span className="text-fg-subtle/70">{key}=</span>
          <span className="text-fg-muted">{value}</span>
        </span>
      ))}
    </span>
  );
};

const columnsFor = (
  now: number,
  showSite: boolean
): ColumnDef<AuditEntry>[] => [
  {
    accessorKey: "at",
    cell: ({ row }) => (
      <time
        className="text-fg-muted text-xs"
        dateTime={row.original.at}
        title={formatDateTime(row.original.at)}
      >
        {formatRelative(row.original.at, now)}
      </time>
    ),
    header: "時刻",
    size: 96,
  },
  {
    accessorKey: "action",
    cell: ({ row }) => (
      <span className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            GROUP_DOT[actionGroup(row.original.action)]
          )}
        />
        <span className="text-fg truncate">
          {actionLabel(row.original.action)}
        </span>
        <code className="text-fg-subtle hidden truncate font-mono text-xs xl:inline">
          {row.original.action}
        </code>
      </span>
    ),
    header: "操作",
    size: 260,
  },
  ...(showSite
    ? [
        {
          accessorKey: "site",
          cell: ({ row }) =>
            row.original.site === null ? (
              <span className="text-fg-subtle">—</span>
            ) : (
              <Link
                className="text-fg-muted hover:text-fg font-mono text-xs"
                params={{ site: row.original.site }}
                search={{}}
                to="/sites/$site"
              >
                {row.original.site}
              </Link>
            ),
          header: "サイト",
          size: 140,
        } satisfies ColumnDef<AuditEntry>,
      ]
    : []),
  {
    cell: ({ row }) => (
      <span className="text-fg-muted">{auditActor(row.original)}</span>
    ),
    enableSorting: false,
    header: "誰が",
    id: "actor",
    meta: { className: "hidden md:table-cell" },
    size: 200,
  },
  {
    accessorKey: "detail",
    cell: ({ row }) => <Detail detail={row.original.detail} />,
    enableSorting: false,
    header: "内容",
    meta: { className: "hidden lg:table-cell" },
  },
];

export const AuditTable = ({
  entries,
  showSite = true,
}: {
  readonly entries: readonly AuditEntry[];
  readonly showSite?: boolean;
}) => {
  const now = useNow();
  const columns = useMemo(() => columnsFor(now, showSite), [now, showSite]);

  return (
    <DataTable
      columns={columns}
      data={entries}
      empty={
        <EmptyState icon={<ScrollIcon />} title="記録がありません">
          デプロイ・公開範囲の変更・招待・トークンの発行などがここに残ります。
        </EmptyState>
      }
      label="監査ログ"
      rowId={(entry) => String(entry.id)}
    />
  );
};
