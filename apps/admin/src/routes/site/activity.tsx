import { useQuery } from "@tanstack/react-query";

import { AuditTable } from "../../components/audit-table.tsx";
import { ErrorNote } from "../../components/page.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { errorMessage } from "../../lib/api/client.ts";
import { auditQuery } from "../../lib/queries.ts";

export const ActivityTab = ({ site }: { readonly site: string }) => {
  const audit = useQuery(auditQuery(site, 100));

  if (audit.isPending) {
    return <Skeleton className="m-(--page-px) h-40" />;
  }

  if (audit.isError) {
    return <ErrorNote>{errorMessage(audit.error)}</ErrorNote>;
  }

  return <AuditTable entries={audit.data} showSite={false} />;
};
