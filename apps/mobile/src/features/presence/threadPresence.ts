/**
 * T3-CUSTOM(expbkt3): the thread scope a phone retains while a thread is open.
 * Kept free of React Native imports so unit tests can load it.
 */
import { ThreadId, type BackgroundScope, type EnvironmentId } from "@t3tools/contracts";

export type RetainBackgroundScope = (
  environmentId: EnvironmentId,
  scope: BackgroundScope,
) => () => void;

/** Retains the thread scope for as long as both ids are known. */
export function retainThreadPresence(
  retain: RetainBackgroundScope,
  environmentId: EnvironmentId | null,
  threadId: string | null,
): () => void {
  if (environmentId === null || threadId === null || threadId.length === 0) return () => {};
  return retain(environmentId, { type: "thread", threadId: ThreadId.make(threadId) });
}
