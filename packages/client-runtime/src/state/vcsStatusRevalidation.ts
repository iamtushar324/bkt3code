// oxlint-disable effecttsgo/global-timers -- The wake debounce runs in an atom subscription, outside an Effect runtime.
// T3-CUSTOM(expbkt3): ThreadId scopes the refresh to its source-control profile.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  // T3-CUSTOM(expbkt3): the thread whose source-control profile the refresh uses.
  readonly threadId?: ThreadId | null;
}

/**
 * One atom per checkout, so controls showing it share one cadence. Refreshes on
 * `subscribeWake` (debounced) and whenever `connected`, if given, is true on
 * mount or turns true. Listening ends with the last subscriber.
 */
export function createVcsStatusRevalidationAtomFamily<
  R,
  // T3-CUSTOM(expbkt3): default input widened with an optional thread id.
  TInput extends { readonly cwd: string } = {
    readonly cwd: string;
    // T3-CUSTOM(expbkt3): refresh input takes an optional thread id.
    readonly threadId?: ThreadId;
  },
>(input: {
  readonly refreshStatus: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TInput },
    R,
    unknown
  >;
  readonly makeInput?: (cwd: string) => TInput;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  const family = Atom.family((target: VcsStatusRevalidationTarget) => {
    // T3-CUSTOM(expbkt3): BEGIN — carry the thread id into the key and the refresh input.
    const { environmentId, cwd, threadId } = target;
    const key = `${environmentId}:${cwd}${threadId ? `:${threadId}` : ""}`;
    // T3-CUSTOM(expbkt3): END

    const refresh = async (registry: AtomRegistry.AtomRegistry) => {
      const refreshInput = (input.makeInput?.(cwd) ?? { cwd }) as TInput;
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        // T3-CUSTOM(expbkt3): optional thread id so the refresh honors its source-control profile.
        {
          environmentId,
          input: (threadId ? { ...refreshInput, threadId } : refreshInput) as TInput,
        },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    };

    const wakeAtom = Atom.make((get) => {
      const subscribeWake = input.subscribeWake;
      if (subscribeWake === undefined) return;
      const registry = get.registry;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = subscribeWake(() => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void refresh(registry);
        }, input.wakeDebounceMs ?? 0);
      });
      get.addFinalizer(() => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:wake:${key}`));

    return Atom.make((get) => {
      get(wakeAtom);
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes once.
      if (connected !== undefined && get(connected(environmentId))) {
        void refresh(get.registry);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });
  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (target: VcsStatusRevalidationTarget | null): Atom.Atom<void> =>
    // T3-CUSTOM(expbkt3): family key includes the thread id.
    target === null
      ? idle
      : family({
          environmentId: target.environmentId,
          cwd: target.cwd,
          // T3-CUSTOM(expbkt3): one revalidation per thread profile, not only per checkout.
          ...(target.threadId ? { threadId: target.threadId } : {}),
        });
}
