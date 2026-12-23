import { useAtomValue } from "@effect/atom-react";
// T3-CUSTOM(expbkt3): BEGIN — render only the authenticated identity's queue.
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  ANONYMOUS_OUTBOX_IDENTITY,
  groupQueuedThreadMessages,
} from "@t3tools/client-runtime/outbox";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, MessageId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { environmentShell } from "./shell";
import { threadOutboxManager } from "./thread-outbox";

// T3-CUSTOM(expbkt3): exported so the delivery service drains only this identity's queue.
export const activeIdentityQueuedMessagesAtom = Atom.make((get) => {
  const identityKey = get(managedRelaySessionAtom)?.accountId ?? ANONYMOUS_OUTBOX_IDENTITY;
  const messages = Object.values(get(threadOutboxManager.queuedMessagesByThreadKeyAtom))
    .flat()
    .filter((message) => (message.identityKey ?? ANONYMOUS_OUTBOX_IDENTITY) === identityKey);
  return groupQueuedThreadMessages(messages);
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-outbox:active-identity"));

export const threadOutboxShellStatusesAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, EnvironmentShellStatus> => {
    const statuses = new Map<EnvironmentId, EnvironmentShellStatus>();
    for (const queue of Object.values(get(activeIdentityQueuedMessagesAtom))) {
      const environmentId = queue[0]?.environmentId;
      if (environmentId !== undefined && !statuses.has(environmentId)) {
        statuses.set(environmentId, get(environmentShell.stateValueAtom(environmentId)).status);
      }
    }
    return statuses;
  },
).pipe(Atom.withLabel("mobile:thread-outbox:shell-statuses"));
// T3-CUSTOM(expbkt3): END

/** Do not deliver tasks still open in an editor or whose latest edits failed to save; their queued payloads are stale. */
export const editingQueuedMessageIdsAtom = Atom.make<Readonly<Record<MessageId, true>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-outbox:editing-message-ids"),
);

/** Messages being sent now: at most one per thread, the head of its queue. */
export const dispatchingQueuedMessageIdsAtom = Atom.make<
  Readonly<Partial<Record<MessageId, true>>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-outbox:dispatching-message-ids"));

/** Messages waiting out a retry backoff, which can repeat for as long as the failure lasts. */
export const retryingQueuedMessageIdsAtom = Atom.make<Readonly<Partial<Record<MessageId, true>>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-outbox:retrying-message-ids"));

export function holdEditingQueuedMessage(messageId: MessageId): void {
  const current = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  if (current[messageId]) {
    return;
  }
  appAtomRegistry.set(editingQueuedMessageIdsAtom, { ...current, [messageId]: true });
}

export function releaseEditingQueuedMessage(messageId: MessageId): void {
  const current = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  if (!current[messageId]) {
    return;
  }
  const next = { ...current };
  delete next[messageId];
  appAtomRegistry.set(editingQueuedMessageIdsAtom, next);
}

// T3-CUSTOM(expbkt3): BEGIN — never expose another account's pending work.
export function useThreadOutboxMessages() {
  return useAtomValue(activeIdentityQueuedMessagesAtom);
}
// T3-CUSTOM(expbkt3): END

export const queuedThreadKeysAtom = Atom.make((get): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const [threadKey, queue] of Object.entries(
    get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  )) {
    if (queue.some((message) => message.creation === undefined)) {
      keys.add(threadKey);
    }
  }
  return keys;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-outbox:queued-thread-keys"));

/** Read at the moment of an action, for a check a render's value would have gone stale for. */
export function threadHasQueuedMessages(threadKey: string): boolean {
  return appAtomRegistry.get(queuedThreadKeysAtom).has(threadKey);
}

export function useQueuedThreadKeys(): ReadonlySet<string> {
  return useAtomValue(queuedThreadKeysAtom);
}
