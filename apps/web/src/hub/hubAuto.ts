// T3-CUSTOM(expbkt3): what the hub adds to Auto: which runners take sessions, how many
// sessions already run on each, and one line that says why Auto chose a machine.
import { useAtomValue } from "@effect/atom-react";
import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  ClientSettings,
  EnvironmentId,
  HostResourcesSnapshot,
  HubOverview,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import type { DraftSessionState } from "../composerDraftStore";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { hubOverviewAtom, isHubAtom } from "./hubClient";

type AutoSettings = Pick<ClientSettings, "hubAutoEnabled" | "loadBalancingEnabled">;

/** An app without a server of its own is never on a hub, and nothing asks for it. */
const onHubFrom = (answer: boolean | null) =>
  isHostedStaticApp() || isLocalEnvironmentDisabled() ? false : answer;

/** Whether this app is served by a hub; null until the server said so. */
export const useOnHub = () => onHubFrom(useAtomValue(isHubAtom));

const HUB_ANSWER_MS = 5_000;

/**
 * A restored draft keeps the machine Auto chose before, which the hub can have switched off
 * since. Its send waits for the hub's first answer. Null when there is nothing to wait for.
 * Without an answer in time it goes on: the hub is down then, and the machine may still work.
 */
export const waitForHubBeforeSend = (
  draft: Pick<DraftSessionState, "environmentSelection" | "loadBalancedEnvironmentId"> | null,
): Promise<true> | null => {
  if (draft?.loadBalancedEnvironmentId == null || draft.environmentSelection === "manual")
    return null;
  if (onHubFrom(appAtomRegistry.get(isHubAtom)) !== null) return null;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stop();
      // After the render that this answer causes, so the send reads the new routing.
      setTimeout(() => resolve(true), 0);
    };
    const timer = setTimeout(finish, HUB_ANSWER_MS);
    const stop = appAtomRegistry.subscribe(isHubAtom, (answer) => {
      if (answer !== null) finish();
    });
  });
};

/**
 * On a hub, Auto is on until the person turns it off; elsewhere upstream's setting decides.
 * It stays off until the server said which: the hub also knows which runners Auto may use.
 */
export const isAutoEnabled = (settings: AutoSettings, onHub: boolean | null) =>
  onHub !== null && (onHub ? settings.hubAutoEnabled : settings.loadBalancingEnabled);

/**
 * Which projects are the same one on different machines. "Project grouping" off keeps checkouts
 * apart in the sidebar, but a hub must still know a project on each runner, so there the same
 * repository with the same name counts. A rule set for one checkout stays in force.
 */
export const machineGroupKey = (
  project: EnvironmentProject,
  settings: ProjectGroupingSettings,
  onHub: boolean | null,
): string =>
  onHub && settings.sidebarProjectGroupingMode === "separate"
    ? JSON.stringify([
        deriveLogicalProjectKeyFromSettings(project, {
          ...settings,
          sidebarProjectGroupingMode: "repository_path",
        }),
        project.title.trim().toLowerCase(),
      ])
    : deriveLogicalProjectKeyFromSettings(project, settings);

/**
 * Auto's weights with the hub's view: zero keeps Auto away, running sessions lower the rest.
 * A machine the hub does not know, such as the person's own computer, counts only when they
 * gave it a weight: an idle laptop would win each time, and then sleep.
 */
export const hubWeights = (
  overview: HubOverview | null,
  environmentIds: ReadonlyArray<EnvironmentId>,
  weights: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> => {
  if (overview === null) return weights;
  const adjusted: Record<string, number> = { ...weights };
  for (const environmentId of environmentIds) {
    const runner = overview.runners.find((item) => item.environmentId === environmentId);
    if (runner === undefined) {
      adjusted[environmentId] ??= 0;
      continue;
    }
    const cores = Math.max(1, runner.resources?.cpuCount ?? 1);
    adjusted[environmentId] = runner.takesSessions
      ? (weights[environmentId] ?? 50) / (1 + runner.activeSessions / cores)
      : 0;
  }
  return adjusted;
};

/** The person's own weights as Settings shows them: a machine the hub does not know starts at zero. */
export const useShownWeights = (
  environmentIds: ReadonlyArray<EnvironmentId>,
  weights: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> => {
  const overview = useAtomValue(hubOverviewAtom);
  if (overview === null) return weights;
  const known = new Set(overview.runners.map((runner) => runner.environmentId));
  const unknown = environmentIds.filter((environmentId) => !known.has(environmentId));
  return { ...Object.fromEntries(unknown.map((environmentId) => [environmentId, 0])), ...weights };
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
 * A draft can keep the machine Auto chose before, so nothing is compared when it is sent.
 * Answers false when that machine takes no new sessions any more. Says why it stays there when
 * files tie it. Null when there is nothing to say. A machine the hub does not know counts only
 * with a weight of its own, as in `hubWeights`.
 */
export const allowAttachedAutoChoice = (
  environmentId: EnvironmentId,
  hasFiles: boolean,
  weights: Readonly<Record<string, number>>,
): Promise<boolean> | null => {
  const overview = appAtomRegistry.get(hubOverviewAtom);
  if (overview === null) return null;
  const chosen = overview.runners.find((runner) => runner.environmentId === environmentId);
  if (chosen === undefined) {
    if ((weights[environmentId] ?? 0) > 0) return null;
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    return checkAttachedChoice({
      label: config?.environment.label ?? environmentId,
      takesSessions: false,
    });
  }
  if (chosen.takesSessions && !hasFiles) return null;
  return checkAttachedChoice(chosen);
};

const checkAttachedChoice = async (
  chosen: Pick<HubOverview["runners"][number], "label" | "takesSessions">,
): Promise<boolean> => {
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
