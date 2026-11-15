import type { ReactNode } from "react";

import { FolderIcon, ShareIcon } from "../../components/icons.tsx";
import { Button } from "../../components/ui/button.tsx";
import { VisibilityBadge } from "../../components/visibility.tsx";
import type { SiteDetail } from "../../lib/api/schema.ts";
import {
  formatBytes,
  formatDateTime,
  formatRelative,
} from "../../lib/format.ts";
import { ui } from "../../lib/ui-store.ts";
import { useNow } from "../../lib/use-now.ts";

const Stat = ({
  label,
  children,
  hint,
}: {
  readonly label: string;
  readonly children: ReactNode;
  readonly hint?: string;
}) => (
  <div className="border-line bg-surface rounded-lg border px-4 py-3">
    <div className="text-fg-subtle text-xs">{label}</div>
    <div
      className="text-fg mt-1 text-lg font-medium tracking-tight"
      data-numeric
    >
      {children}
    </div>
    {hint === undefined ? null : (
      <div className="text-fg-subtle mt-0.5 truncate text-xs">{hint}</div>
    )}
  </div>
);

export const OverviewTab = ({ site }: { readonly site: SiteDetail }) => {
  const now = useNow();

  const current = site.revisions.find(
    (revision) => revision.number === site.currentRevision
  );

  const invitations = site.invitations ?? [];

  return (
    <div className="space-y-6 p-(--page-px)">
      {site.deletingAt === null ? null : (
        <output className="border-danger/30 bg-danger-soft text-danger block rounded-md border px-3 py-2 text-sm">
          このサイトは削除中です（{formatDateTime(site.deletingAt)}{" "}
          に開始）。配信とデプロイは止まっています。
        </output>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          hint={
            current === undefined
              ? undefined
              : formatDateTime(current.createdAt)
          }
          label="現行のリビジョン"
        >
          {site.currentRevision === null ? "—" : `r${site.currentRevision}`}
        </Stat>
        <Stat label="ファイル">
          {current === undefined ? "—" : current.fileCount.toLocaleString("ja")}
        </Stat>
        <Stat label="大きさ">
          {current === undefined ? "—" : formatBytes(current.totalBytes)}
        </Stat>
        <Stat
          hint={
            site.invitations === null ? "share 権限で見られます" : undefined
          }
          label="招待"
        >
          {site.invitations === null ? "—" : invitations.length}
        </Stat>
      </div>
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium">パスごとの公開範囲</h2>
          <span className="text-fg-subtle text-xs">
            最長一致のパス規則が勝ちます
          </span>
        </div>
        <ul className="divide-line border-line divide-y rounded-lg border">
          <li className="flex h-(--row-h) items-center gap-2 px-3">
            <FolderIcon className="text-fg-subtle size-3.5" />
            <code className="text-fg flex-1 font-mono text-xs">
              /（サイト全体）
            </code>
            <VisibilityBadge visibility={site.visibility} />
            <Button
              aria-label="サイト全体を共有"
              onClick={() => ui.openShare({ path: null, site: site.name })}
              size="icon"
              variant="ghost"
            >
              <ShareIcon />
            </Button>
          </li>
          {site.pathRules.map((rule) => (
            <li
              className="flex h-(--row-h) items-center gap-2 px-3"
              key={rule.pathPrefix}
            >
              <FolderIcon className="text-fg-subtle size-3.5" />
              <code className="text-fg flex-1 truncate font-mono text-xs">
                {rule.pathPrefix}
              </code>
              <span className="text-fg-subtle hidden text-xs sm:inline">
                {formatRelative(rule.createdAt, now)}
              </span>
              <VisibilityBadge visibility={rule.visibility} />
              <Button
                aria-label={`${rule.pathPrefix} を共有`}
                onClick={() =>
                  ui.openShare({ path: rule.pathPrefix, site: site.name })
                }
                size="icon"
                variant="ghost"
              >
                <ShareIcon />
              </Button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
};
