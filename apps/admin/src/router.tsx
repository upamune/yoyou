import {
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";

import { AppShell } from "./components/app-shell.tsx";
import {
  validateAuditSearch,
  validateSiteSearch,
  validateSitesSearch,
  validateTokensSearch,
} from "./lib/search.ts";
import { AuditPage } from "./routes/audit.tsx";
import { NotFound } from "./routes/not-found.tsx";
import { SitePage } from "./routes/site.tsx";
import { SitesPage } from "./routes/sites.tsx";
import { TokensPage } from "./routes/tokens.tsx";

const rootRoute = createRootRoute({
  component: AppShell,
  notFoundComponent: NotFound,
});

const indexRoute = createRoute({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router の redirect は throw して使う（公式の書き方）
    throw redirect({ search: {}, to: "/sites" });
  },
  getParentRoute: () => rootRoute,
  path: "/",
});

export const sitesRoute = createRoute({
  component: SitesPage,
  getParentRoute: () => rootRoute,
  path: "/sites",
  validateSearch: validateSitesSearch,
});

export const siteRoute = createRoute({
  component: SitePage,
  getParentRoute: () => rootRoute,
  path: "/sites/$site",
  validateSearch: validateSiteSearch,
});

export const tokensRoute = createRoute({
  component: TokensPage,
  getParentRoute: () => rootRoute,
  path: "/tokens",
  validateSearch: validateTokensSearch,
});

export const auditRoute = createRoute({
  component: AuditPage,
  getParentRoute: () => rootRoute,
  path: "/audit",
  validateSearch: validateAuditSearch,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  sitesRoute,
  siteRoute,
  tokensRoute,
  auditRoute,
]);

export const router = createRouter({
  defaultPreload: "intent",
  routeTree,
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
