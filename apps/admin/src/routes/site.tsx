/** サイトの詳細。概要・リビジョン・公開範囲と招待・招待リンク・アクティビティのタブ。 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";

import { CopyButton } from "../components/copy-button.tsx";
import { EmptyState } from "../components/empty-state.tsx";
import {
  ChevronRightIcon,
  ExternalIcon,
  LayersIcon,
  ShareIcon,
} from "../components/icons.tsx";
import { PageBody, PageHeader } from "../components/page.tsx";
import { Button, buttonClass } from "../components/ui/button.tsx";
import { Shortcut } from "../components/ui/kbd.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Tab, TabList, TabPanel, Tabs } from "../components/ui/tabs.tsx";
import { VisibilityBadge } from "../components/visibility.tsx";
import { errorMessage, isStatus } from "../lib/api/client.ts";
import type { SiteDetail } from "../lib/api/schema.ts";
import { displayUrl } from "../lib/format.ts";
import { siteQuery } from "../lib/queries.ts";
import { SITE_TABS } from "../lib/search.ts";
import { ui } from "../lib/ui-store.ts";
import { usePermissions } from "../lib/use-session.ts";
import { openUrl } from "../lib/visibility.ts";
import { AccessTab } from "./site/access.tsx";
import { ActivityTab } from "./site/activity.tsx";
import { LinksTab } from "./site/links.tsx";
import { OverviewTab } from "./site/overview.tsx";
import { RevisionsTab } from "./site/revisions.tsx";

const route = getRouteApi("/sites/$site");

type SiteTab = (typeof SITE_TABS)[number];

const isTab = (value: unknown): value is SiteTab =>
  SITE_TABS.some((tab) => tab === value);

const Header = ({
  name,
  site,
}: {
  readonly name: string;
  readonly site: SiteDetail | undefined;
}) => (
  <PageHeader
    actions={
      site === undefined ? null : (
        <>
          <CopyButton
            className="hidden sm:inline-flex"
            label="URL をコピー"
            showLabel={false}
            text={site.url}
            variant="ghost"
          />
          <a
            aria-label="サイトを新しいタブで開く"
            className={buttonClass("ghost", "icon")}
            href={openUrl(site)}
            rel="noreferrer"
            target="_blank"
          >
            <ExternalIcon />
          </a>
          <Button
            onClick={() => ui.openShare({ path: null, site: name })}
            variant="primary"
          >
            <ShareIcon />
            共有
            <Shortcut
              className="[&_kbd]:text-accent-fg ml-1 hidden sm:inline-flex [&_kbd]:border-white/20 [&_kbd]:bg-white/10"
              keys="s"
            />
          </Button>
        </>
      )
    }
    title={
      <>
        <Link className="text-fg-muted hover:text-fg" search={{}} to="/sites">
          サイト
        </Link>
        <ChevronRightIcon className="text-fg-subtle size-3.5" />
        <h1 className="truncate font-medium">{name}</h1>
        {site === undefined ? null : (
          <>
            <VisibilityBadge visibility={site.visibility} />
            <a
              className="text-fg-subtle hover:text-fg-muted hidden truncate font-mono text-xs lg:inline"
              href={openUrl(site)}
              rel="noreferrer"
              target="_blank"
            >
              {displayUrl(site.url)}
            </a>
          </>
        )}
      </>
    }
  />
);

const Loading = () => (
  <div className="space-y-3 p-(--page-px)">
    <Skeleton className="h-9 w-80" />
    <Skeleton className="h-24 w-full" />
    <Skeleton className="h-48 w-full" />
  </div>
);

const Body = ({ site }: { readonly site: SiteDetail }) => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const can = usePermissions();
  const tab = search.tab ?? "overview";

  return (
    <Tabs
      className="flex min-h-0 flex-1 flex-col"
      onValueChange={(value) => {
        if (isTab(value)) {
          void navigate({
            replace: true,
            search: { tab: value === "overview" ? undefined : value },
          });
        }
      }}
      value={tab}
    >
      <TabList className="px-(--page-px)">
        <Tab value="overview">概要</Tab>
        <Tab value="revisions">
          リビジョン{" "}
          <span className="text-fg-subtle text-xs" data-numeric>
            {site.revisions.length}
          </span>
        </Tab>
        {can.share ? <Tab value="access">公開範囲と招待</Tab> : null}
        {can.share ? <Tab value="links">招待リンク</Tab> : null}
        {can.admin ? <Tab value="activity">アクティビティ</Tab> : null}
      </TabList>
      <PageBody>
        <TabPanel value="overview">
          <OverviewTab site={site} />
        </TabPanel>
        <TabPanel value="revisions">
          <RevisionsTab site={site} />
        </TabPanel>
        <TabPanel value="access">
          <AccessTab site={site} />
        </TabPanel>
        <TabPanel value="links">
          <LinksTab site={site} />
        </TabPanel>
        <TabPanel value="activity">
          <ActivityTab site={site.name} />
        </TabPanel>
      </PageBody>
    </Tabs>
  );
};

export const SitePage = () => {
  const { site: name } = route.useParams();
  const site = useQuery(siteQuery(name));

  return (
    <>
      <Header name={name} site={site.data} />
      {site.isPending ? <Loading /> : null}
      {site.isError ? (
        <EmptyState
          action={
            <Link className={buttonClass("outline")} search={{}} to="/sites">
              サイト一覧へ
            </Link>
          }
          icon={<LayersIcon />}
          title={
            isStatus(site.error, 404)
              ? "サイトが見つかりません"
              : "サイトを読めませんでした"
          }
        >
          {errorMessage(site.error)}
        </EmptyState>
      ) : null}
      {site.isSuccess ? <Body site={site.data} /> : null}
    </>
  );
};
