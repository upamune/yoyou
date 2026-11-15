/** リビジョンの一覧とロールバック（ポインタを付け替えるだけ。元に戻すは前の番号へ付け替える）。 */
import type { ColumnDef } from "@tanstack/react-table";
import { useMemo } from "react";

import { DataTable } from "../../components/data-table.tsx";
import { EmptyState } from "../../components/empty-state.tsx";
import { ExternalIcon, LayersIcon, UndoIcon } from "../../components/icons.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import type { BadgeTone } from "../../components/ui/badge.tsx";
import { Button, buttonClass } from "../../components/ui/button.tsx";
import { Tooltip } from "../../components/ui/tooltip.tsx";
import type { Revision, SiteDetail } from "../../lib/api/schema.ts";
import {
  formatBytes,
  formatDateTime,
  formatRelative,
} from "../../lib/format.ts";
import { useRollback } from "../../lib/mutations.ts";
import { useNow } from "../../lib/use-now.ts";

const STATUS: Readonly<
  Record<
    Revision["status"],
    { readonly label: string; readonly tone: BadgeTone }
  >
> = {
  failed: { label: "失敗", tone: "danger" },
  ready: { label: "準備完了", tone: "muted" },
  uploading: { label: "アップロード中", tone: "warn" },
};

const previewUrl = (site: SiteDetail, revision: number) =>
  `${site.url.replace(/\/$/u, "")}/rev/${revision}/`;

const Actions = ({
  site,
  revision,
}: {
  readonly site: SiteDetail;
  readonly revision: Revision;
}) => {
  const rollback = useRollback();
  const current = revision.number === site.currentRevision;
  const usable = revision.status === "ready" && site.deletingAt === null;

  return (
    <div className="flex items-center justify-end gap-1">
      {usable ? (
        <Tooltip content="プレビュー（/rev/n/。public でも招待のみとして扱う）">
          <a
            aria-label={`r${revision.number} をプレビュー`}
            className={buttonClass("ghost", "icon")}
            href={previewUrl(site, revision.number)}
            rel="noreferrer"
            target="_blank"
          >
            <ExternalIcon />
          </a>
        </Tooltip>
      ) : null}
      {usable && !current ? (
        <Button
          disabled={rollback.isPending}
          onClick={() =>
            rollback.mutate({
              previous: site.currentRevision,
              revision: revision.number,
              site: site.name,
            })
          }
          size="sm"
        >
          <UndoIcon className="size-3.5" />
          {site.currentRevision !== null &&
          revision.number > site.currentRevision
            ? "このリビジョンへ進める"
            : "ロールバック"}
        </Button>
      ) : null}
    </div>
  );
};

const useColumns = (site: SiteDetail, now: number) =>
  useMemo<ColumnDef<Revision>[]>(
    () => [
      {
        accessorKey: "number",
        cell: ({ row }) => (
          <span className="flex items-center gap-2">
            <span className="text-fg font-mono">r{row.original.number}</span>
            {row.original.number === site.currentRevision ? (
              <Badge tone="accent">現行</Badge>
            ) : null}
          </span>
        ),
        header: "リビジョン",
        size: 150,
      },
      {
        accessorKey: "status",
        cell: ({ row }) => (
          <Badge tone={STATUS[row.original.status].tone}>
            {STATUS[row.original.status].label}
          </Badge>
        ),
        header: "状態",
        size: 120,
      },
      {
        accessorKey: "fileCount",
        cell: ({ row }) => (
          <span className="text-fg-muted">
            {row.original.fileCount.toLocaleString("ja")}
          </span>
        ),
        header: "ファイル",
        meta: { className: "hidden text-right sm:table-cell" },
        size: 90,
      },
      {
        accessorKey: "totalBytes",
        cell: ({ row }) => (
          <span className="text-fg-muted">
            {formatBytes(row.original.totalBytes)}
          </span>
        ),
        header: "大きさ",
        meta: { className: "hidden text-right sm:table-cell" },
        size: 100,
      },
      {
        accessorKey: "createdAt",
        cell: ({ row }) => (
          <time
            className="text-fg-muted text-xs"
            dateTime={row.original.createdAt}
            title={formatDateTime(row.original.createdAt)}
          >
            {formatRelative(row.original.createdAt, now)}
          </time>
        ),
        header: "デプロイ",
        size: 120,
      },
      {
        accessorKey: "tokenId",
        cell: ({ row }) => (
          <code className="text-fg-subtle font-mono text-xs">
            {row.original.tokenId ?? "—"}
          </code>
        ),
        enableSorting: false,
        header: "トークン",
        meta: { className: "hidden lg:table-cell" },
      },
      {
        cell: ({ row }) => <Actions revision={row.original} site={site} />,
        enableSorting: false,
        header: () => <span className="sr-only">操作</span>,
        id: "actions",
        size: 220,
      },
    ],
    [now, site]
  );

export const RevisionsTab = ({ site }: { readonly site: SiteDetail }) => {
  const columns = useColumns(site, useNow());

  return (
    <DataTable
      columns={columns}
      data={site.revisions}
      empty={
        <EmptyState icon={<LayersIcon />} title="まだデプロイしていません">
          最初のデプロイでリビジョン r1 ができ、すぐに現行になります。
        </EmptyState>
      }
      label="リビジョン"
      rowId={(revision) => String(revision.number)}
    />
  );
};
