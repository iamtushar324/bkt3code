// T3-CUSTOM(expbkt3): what the hub adds to Auto: which runners take sessions, how many
// sessions already run on each, and one line that says why Auto chose a machine.
import { useAtomValue } from "@effect/atom-react";
import type {
  ClientSettings,
  EnvironmentId,
  HostResourcesSnapshot,
  HubOverview,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hubOverviewAtom, isHubAtom } from "./hubClient";

type AutoSettings = Pick<ClientSettings, "hubAutoEnabled" | "loadBalancingEnabled">;

/** Whether this app is served by a hub; null until the server said so. */
export const useOnHub = () => useAtomValue(isHubAtom);

/**
 * On a hub, Auto is on until the person turns it off; elsewhere upstream's setting decides.
 * Until the server said which, Auto needs both, so it never ignores that it was turned off.
 */
export const isAutoEnabled = (settings: AutoSettings, onHub: boolean | null) =>
  (onHub === false || settings.hubAutoEnabled) && (onHub === true || settings.loadBalancingEnabled);

/** What the switch saves, so that it still holds when the server says what it is. */
export const autoSettingsFor = (
  enabled: boolean,
  onHub: boolean | null,
): Partial<AutoSettings> => ({
  ...(onHub === false ? {} : { hubAutoEnabled: enabled }),
  ...(onHub === true ? {} : { loadBalancingEnabled: enabled }),
});

/** Auto's weights with the hub's view: zero keeps Auto away, running sessions lower the rest. */
export const hubWeights = (
  overview: HubOverview | null,
  environmentIds: ReadonlyArray<EnvironmentId>,
  weights: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> => {
  if (overview === null) return weights;
  const adjusted: Record<string, number> = { ...weights };
  for (const environmentId of environmentIds) {
    const runner = overview.runners.find((item) => item.environmentId === environmentId);
    if (runner === undefined) continue;
    const cores = Math.max(1, runner.resources?.cpuCount ?? 1);
    adjusted[environmentId] = runner.takesSessions
      ? (weights[environmentId] ?? 50) / (1 + runner.activeSessions / cores)
      : 0;
  }
  return adjusted;
};

/** The same at the moment of sending, for the machines that are compared then. */
export const currentHubWeights = (
  environmentIds: ReadonlyArray<EnvironmentId>,
  weights: Readonly<Record<string, number>>,
) => hubWeights(appAtomRegistry.get(hubOverviewAtom), environmentIds, weights);

export const useHubWeights = (
  environmentIds: ReadonlyArray<EnvironmentId>,
  weights: Readonly<Record<string, number>>,
) => hubWeights(useAtomValue(hubOverviewAtom), environmentIds, weights);

/**
 * Files tie a draft to the machine Auto chose before, so nothing is compared when it is sent.
 * Says why that machine, or answers false when it takes no new sessions any more. Null when
 * the hub does not know the machine.
 */
export const allowAttachedAutoChoice = (environmentId: EnvironmentId): Promise<boolean> | null => {
  const runners = appAtomRegistry.get(hubOverviewAtom)?.runners ?? [];
  const chosen = runners.find((runner) => runner.environmentId === environmentId);
  return chosen === undefined ? null : checkAttachedChoice(chosen);
};

const checkAttachedChoice = async (chosen: HubOverview["runners"][number]): Promise<boolean> => {
  const m = await getMessages();
  const label = chosen.label;
  if (chosen.takesSessions) {
    toastManager.add({
      type: "info",
      title: m(msg`Auto chose ${{ label }}`),
      description: m(msg`The attached files keep the session on the machine Auto chose before.`),
    });
    return true;
  }
  toastManager.add({
    type: "warning",
    title: m(msg`${{ label }} takes no new sessions`),
    description: m(
      msg`Choose another machine for this session, or remove the attached files so Auto can choose again.`,
    ),
  });
  return false;
};

const GIBIBYTE = 1024 ** 3;

/** Says which machine Auto chose and the numbers it compared, then returns the choice. */
export const announceAutoChoice = async (
  candidates: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly resources: HostResourcesSnapshot | null;
  }>,
  chosen: EnvironmentId | null,
): Promise<EnvironmentId | null> => {
  const runner = appAtomRegistry
    .get(hubOverviewAtom)
    ?.runners.find((item) => item.environmentId === chosen);
  const resources = candidates.find((item) => item.environmentId === chosen)?.resources;
  if (!runner || !resources) return chosen;
  const m = await getMessages();
  const label = runner.label;
  const cpu = Math.round((1 - (resources.cpuUtilization ?? 0)) * 100);
  const memory = (resources.availableMemoryBytes / GIBIBYTE).toFixed(1);
  const sessions = runner.activeSessions;
  const machines = candidates.length;
  toastManager.add({
    type: "info",
    title: m(msg`Auto chose ${{ label }}`),
    description: m(
      msg`Free CPU: ${{ cpu }}%. Free memory: ${{ memory }} GB. Running sessions: ${{ sessions }}. Machines compared: ${{ machines }}.`,
    ),
  });
  return chosen;
};
