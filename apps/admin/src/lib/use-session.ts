import { useSyncExternalStore } from "react";

import type { Session } from "./api/schema.ts";
import { session } from "./runtime.ts";

export const useSession = (): Session | null =>
  useSyncExternalStore(session.subscribe, session.current, session.current);

/** できること（管理セッションの scopes から）。admin は全権。 */
const permissions = (current: Session | null) => {
  const scopes = new Set(current?.scopes);
  const admin = scopes.has("admin");

  return { admin, share: admin || scopes.has("share") };
};

export const usePermissions = () => permissions(useSession());
