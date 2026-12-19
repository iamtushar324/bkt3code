/**
 * T3-CUSTOM(expbkt3): tell the server which thread this phone has open.
 *
 * The mobile activity heartbeat reports retained background scopes; while the
 * thread route is mounted this retains the `{ type: "thread" }` scope for it,
 * so the server's presence tracker can answer "is the human looking at this
 * session" for the mobile app too. Released on unmount and on thread switch.
 * The app stops reporting altogether when backgrounded, which the server
 * surfaces as a caveat rather than as "away".
 */
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { retainScope } from "../../connection/background-activity";
import { retainThreadPresence } from "./threadPresence";

export function useThreadPresenceScope(
  environmentId: EnvironmentId | null,
  threadId: string | null,
): void {
  useEffect(
    () => retainThreadPresence(retainScope, environmentId, threadId),
    [environmentId, threadId],
  );
}
