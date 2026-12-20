// T3-CUSTOM(expbkt3): shared host appearance across all connection modes.
import {
  environmentAppearanceFromSettings,
  resolveEnvironmentAppearance,
  type ResolvedEnvironmentAppearance,
} from "./environmentAppearance";
import { localEnvironmentAppearanceDefaults } from "../fork/localEnvironmentAppearance";
import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  useEnvironmentPresentation,
} from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
// T3-CUSTOM(expbkt3): retained for useEnvironmentConnectionState below.
import { useEnvironmentQuery } from "./query";
import { relayEnvironmentDiscovery } from "./relay";
import {
  providerUpdateCandidatesByEnvironmentAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
} from "./server";
import { usePreparedConnection } from "./session";

// T3-CUSTOM(expbkt3): BEGIN — resolved appearance travels with every environment view.
export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  /** The host's shared nickname when it has one, else the connection label. */
  readonly label: string;
  /** The connection's own label, as saved on this device. */
  readonly connectionLabel: string;
  readonly appearance: ResolvedEnvironmentAppearance;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}
// T3-CUSTOM(expbkt3): END

// T3-CUSTOM(expbkt3): BEGIN — resolve environment identity into presentations.
function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
): EnvironmentPresentation {
  const appearance = resolveEnvironmentAppearance({
    environmentId,
    label: presentation.entry.target.label,
    appearance: environmentAppearanceFromSettings(presentation.serverConfig?.settings),
    defaults: localEnvironmentAppearanceDefaults(presentation.entry.target),
  });
  return {
    ...presentation,
    environmentId,
    label: appearance.name,
    connectionLabel: presentation.entry.target.label,
    appearance,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}
// T3-CUSTOM(expbkt3): END

export function useEnvironments() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );

  return {
    isReady: catalog.isReady,
    networkStatus,
    environments,
    presentationById,
  };
}

/** Provider statuses change on every push, so they live apart from the presentations. */
export function useEnvironmentProviders() {
  return useAtomValue(environmentPresentations.providersByEnvironmentAtom);
}

/** Provider statuses across environments, ignoring checkedAt-only refreshes. */
export function useEnvironmentProvidersIgnoringCheckedAt() {
  return useAtomValue(providersByEnvironmentIgnoringCheckedAtAtom);
}

/** One-click provider update targets per environment, ignoring checkedAt-only refreshes. */
export function useProviderUpdateCandidates() {
  return useAtomValue(providerUpdateCandidatesByEnvironmentAtom);
}

export function readEnvironmentProviders(environmentId: EnvironmentId) {
  return appAtomRegistry
    .get(environmentPresentations.providersByEnvironmentAtom)
    .get(environmentId);
}

export function usePrimaryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(primaryEnvironmentIdAtom);
}

export function readPrimaryEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(primaryEnvironmentIdAtom);
}

/** The environment's state now, for handlers that should not re-render on every change. */
export function readEnvironment(environmentId: EnvironmentId): EnvironmentPresentation | null {
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  return presentation ? projectEnvironmentPresentation(environmentId, presentation) : null;
}

export function useEnvironment(
  environmentId: EnvironmentId | null,
): EnvironmentPresentation | null {
  const { presentation } = useEnvironmentPresentation(environmentId);
  return environmentId === null || presentation === null
    ? null
    : projectEnvironmentPresentation(environmentId, presentation);
}

const NO_ENVIRONMENT_CATALOG_ATOM = Atom.make<null>(null);

/** The environment's label, or null when this client has no such environment. Connection changes do not re-render. */
export function useEnvironmentLabel(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_CATALOG_ATOM : environmentCatalog.catalogValueAtom,
    (catalog) =>
      environmentId === null || catalog === null
        ? null
        : (catalog.entries.get(environmentId)?.target.label ?? null),
  );
}

export function usePrimaryEnvironment(): EnvironmentPresentation | null {
  return useEnvironment(usePrimaryEnvironmentId());
}

export function useEnvironmentHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  const prepared = usePreparedConnection(environmentId);
  return Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
}

export function useRelayEnvironmentDiscovery(): Discovery.RelayEnvironmentDiscoveryState {
  return useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
}

/**
 * The account's T3 Connect machines for a view that keeps one in front of the user. A refresh
 * empties the list until it answers; the machines last seen stay meanwhile.
 */
export function useRetainedRelayEnvironments() {
  const discovery = useRelayEnvironmentDiscovery();
  const [seen, setSeen] = useState(discovery.environments);
  const emptied = discovery.refreshing && discovery.environments.size === 0;
  if (!emptied && seen !== discovery.environments) setSeen(discovery.environments);
  return emptied ? seen : discovery.environments;
}

export function useEnvironmentCatalogReady() {
  return useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
}

export function useEnvironmentIdentities() {
  return useAtomValue(environmentSummaries.identitiesAtom);
}

export function usePullRequestsSupported() {
  return useAtomValue(environmentSummaries.pullRequestsSupportedAtom);
}

export function useIssuesSupported() {
  return useAtomValue(environmentSummaries.issuesSupportedAtom);
}

export function useEnvironmentMachines() {
  return useAtomValue(environmentSummaries.machineByIdAtom);
}

export function useEnvironmentMachine(environmentId: EnvironmentId | null) {
  return useAtomValue(environmentSummaries.machineByIdAtom, (machines) =>
    environmentId === null ? "server" : (machines.get(environmentId) ?? "server"),
  );
}

export function useConnectedEnvironmentIds() {
  return useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
}

// T3-CUSTOM(expbkt3): upstream removed this as unused; the fork's
// thread context actions control still reads per-environment connection state.
export function useEnvironmentConnectionState(environmentId: EnvironmentId) {
  return useEnvironmentQuery(environmentCatalog.stateAtom(environmentId));
}
// T3-CUSTOM(expbkt3): BEGIN — per-environment identity for multi-environment clients.

/**
 * The nickname, icon and colour for one environment: the host's shared
 * override, else derived from the environment id so every environment is
 * distinguishable without any configuration.
 */
export function useEnvironmentAppearance(
  environmentId: EnvironmentId | null,
): ResolvedEnvironmentAppearance | null {
  const environment = useEnvironment(environmentId);
  return environment?.appearance ?? null;
}

/**
 * Appearance for every known environment, keyed by id. For lists that render rows
 * from several environments and would otherwise call the single hook in a loop.
 */
export function useEnvironmentAppearances(): ReadonlyMap<string, ResolvedEnvironmentAppearance> {
  const { environments } = useEnvironments();
  return new Map(
    environments.map((environment) => [environment.environmentId, environment.appearance]),
  );
}

/**
 * Whether this client knows about more than one environment at all, for surfaces
 * that show everything (settings lists). Filtered surfaces such as the sidebar ask
 * whether the rows they render span environments: see `hasMultipleEnvironments`.
 */
export function useHasMultipleEnvironments(): boolean {
  const { environments } = useEnvironments();
  return environments.length > 1;
}

/** True when the supplied rows come from more than one environment. */
export function hasMultipleEnvironments(
  rows: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): boolean {
  if (rows.length < 2) return false;
  const first = rows[0]?.environmentId;
  return rows.some((row) => row.environmentId !== first);
}
// T3-CUSTOM(expbkt3): END
