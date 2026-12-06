/** 監査ログ（admin のみ。新しい順）。 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { AuditTable } from "../components/audit-table.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import { SearchIcon, ShieldIcon } from "../components/icons.tsx";
import {
  ErrorNote,
  PageBody,
  PageHeader,
  Toolbar,
} from "../components/page.tsx";
import { Input } from "../components/ui/input.tsx";
import { Segmented } from "../components/ui/segmented.tsx";
import { Select } from "../components/ui/select.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { errorMessage } from "../lib/api/client.ts";
import type { AuditEntry } from "../lib/api/schema.ts";
import { actionGroup } from "../lib/audit.ts";
import type { ActionGroup } from "../lib/audit.ts";
import { auditQuery } from "../lib/queries.ts";
import { without } from "../lib/search.ts";
import type { AuditSearch } from "../lib/search.ts";
import { usePermissions } from "../lib/use-session.ts";

const route = getRouteApi("/audit");

const GROUPS = [
  { label: "すべて", value: "all" },
  { label: "デプロイ", value: "deploy" },
  { label: "共有", value: "sharing" },
  { label: "トークン", value: "token" },
  { label: "失効・削除", value: "danger" },
] as const;

type GroupFilter = (typeof GROUPS)[number]["value"];

const LIMITS = [
  { label: "100 件", value: "100" },
  { label: "200 件", value: "200" },
  { label: "500 件", value: "500" },
] as const;

type Limit = NonNullable<AuditSearch["limit"]>;

const withSite = (value: string) => (prev: AuditSearch) =>
  value === "" ? without(prev, "site") : { ...prev, site: value };

const withGroup = (value: GroupFilter) => (prev: AuditSearch) =>
  value === "all" ? without(prev, "group") : { ...prev, group: value };

const withLimit = (value: Limit) => (prev: AuditSearch) =>
  value === "100" ? without(prev, "limit") : { ...prev, limit: value };

const inGroup = (entry: AuditEntry, group: GroupFilter) =>
  group === "all" ||
  actionGroup(entry.action) === (group satisfies ActionGroup);

const AuditResult = ({
  site,
  limit,
  group,
}: {
  readonly site: string | undefined;
  readonly limit: number;
  readonly group: GroupFilter;
}) => {
  const audit = useQuery(
    auditQuery(site === undefined || site === "" ? null : site, limit)
  );

  if (audit.isPending) {
    return <Skeleton className="m-(--page-px) h-40" />;
  }

  if (audit.isError) {
    return <ErrorNote>{errorMessage(audit.error)}</ErrorNote>;
  }

  return (
    <AuditTable entries={audit.data.filter((entry) => inGroup(entry, group))} />
  );
};

export const AuditPage = () => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const can = usePermissions();
  const group = search.group ?? "all";

  if (!can.admin) {
    return (
      <EmptyState
        className="flex-1"
        icon={<ShieldIcon />}
        title="admin の権限が要ります"
      >
        監査ログは ADMIN_EMAILS に入っている人だけが見られます。
      </EmptyState>
    );
  }

  return (
    <>
      <PageHeader title={<h1 className="font-medium">監査ログ</h1>} />
      <Toolbar>
        <div className="relative w-56">
          <SearchIcon className="text-fg-subtle pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
          <Input
            aria-label="サイトで絞り込む"
            className="pl-8 font-mono"
            data-search
            onChange={(event) => {
              void navigate({
                replace: true,
                search: withSite(event.target.value),
              });
            }}
            placeholder="サイト名で絞り込む…"
            spellCheck={false}
            value={search.site ?? ""}
          />
        </div>
        <Segmented
          label="操作の種類"
          onChange={(value) => {
            void navigate({ replace: true, search: withGroup(value) });
          }}
          options={GROUPS}
          value={group}
        />
        <Select
          className="ml-auto w-28"
          label="件数"
          onChange={(value) => {
            void navigate({ replace: true, search: withLimit(value) });
          }}
          options={LIMITS}
          value={search.limit ?? "100"}
        />
      </Toolbar>
      <PageBody>
        <AuditResult
          group={group}
          limit={Number(search.limit ?? "100")}
          site={search.site}
        />
      </PageBody>
    </>
  );
};
