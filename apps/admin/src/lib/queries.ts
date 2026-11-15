/** TanStack Query のキーと取得（queryFn が Effect を Promise にする境界）。 */
import { queryOptions } from "@tanstack/react-query";

import { runApi } from "./api/client.ts";
import type { TokenKind } from "./api/schema.ts";
import { api } from "./runtime.ts";

export const keys = {
  audit: (site: string | null, limit: number) =>
    ["audit", site ?? "*", limit] as const,
  auditAll: ["audit"] as const,
  links: (site: string) => ["sites", site, "links"] as const,
  site: (site: string) => ["sites", site] as const,
  sites: ["sites"] as const,
  tokens: (kind: TokenKind) => ["tokens", kind] as const,
};

export const sitesQuery = () =>
  queryOptions({
    queryFn: async () => await runApi(api.sites()),
    queryKey: keys.sites,
  });

export const siteQuery = (name: string) =>
  queryOptions({
    queryFn: async () => await runApi(api.site(name)),
    queryKey: keys.site(name),
  });

export const linksQuery = (name: string) =>
  queryOptions({
    queryFn: async () => await runApi(api.inviteLinks(name)),
    queryKey: keys.links(name),
  });

export const tokensQuery = (kind: TokenKind) =>
  queryOptions({
    queryFn: async () => await runApi(api.tokens(kind)),
    queryKey: keys.tokens(kind),
  });

export const auditQuery = (site: string | null, limit: number) =>
  queryOptions({
    queryFn: async () =>
      await runApi(api.audit({ limit, site: site ?? undefined })),
    queryKey: keys.audit(site, limit),
  });
