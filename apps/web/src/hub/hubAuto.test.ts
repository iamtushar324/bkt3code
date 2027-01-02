// T3-CUSTOM(expbkt3)
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  type HubOverview,
  type HubRunner,
  ProjectId,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  allowAttachedAutoChoice,
  hubWeights,
  isAutoEnabled,
  machineGroupKey,
  waitForHubBeforeSend,
} from "./hubAuto";
import { hubOverviewAtom, isHubAtom } from "./hubClient";

const runner = (id: string, overrides: Partial<HubRunner>): HubRunner => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  isHub: false,
  online: true,
  lastSeenAt: null,
  error: null,
  takesSessions: true,
  platform: null,
  arch: null,
  version: null,
  resources: null,
  activeSessions: 0,
  ...overrides,
});

it("keeps Auto away from a switched-off runner and prefers the one with fewer sessions", () => {
  const ids = ["off", "busy", "free", "other", "laptop"].map((id) => EnvironmentId.make(id));
  const overview: HubOverview = {
    enabled: true,
    userId: null,
    canManage: true,
    runners: [
      runner("off", { takesSessions: false }),
      runner("busy", { activeSessions: 3 }),
      runner("free", {}),
    ],
  };
  const weights = hubWeights(overview, ids, { other: 20 });
  expect(weights["off"]).toBe(0);
  expect(weights["free"]).toBeGreaterThan(weights["busy"] ?? 0);
  expect(weights["other"]).toBe(20);
  expect(weights["laptop"]).toBe(0);
});

it("does not send a draft with files to a runner that was switched off", async () => {
  appAtomRegistry.set(hubOverviewAtom, {
    enabled: true,
    userId: null,
    canManage: true,
    runners: [runner("off", { takesSessions: false }), runner("on", {})],
  });
  try {
    expect(await allowAttachedAutoChoice(EnvironmentId.make("off"), true, {})).toBe(false);
    expect(await allowAttachedAutoChoice(EnvironmentId.make("on"), true, {})).toBe(true);
    const laptop = EnvironmentId.make("laptop");
    expect(allowAttachedAutoChoice(laptop, true, { laptop: 50 })).toBeNull();
    expect(await allowAttachedAutoChoice(laptop, true, {})).toBe(false);
    // No other machine is connected yet, so the draft stays without files too.
    expect(await allowAttachedAutoChoice(EnvironmentId.make("off"), false, {})).toBe(false);
    expect(allowAttachedAutoChoice(EnvironmentId.make("on"), false, {})).toBeNull();
  } finally {
    appAtomRegistry.set(hubOverviewAtom, null);
  }
});

it("waits for the server before it uses Auto, then reads the switch of that kind of server", () => {
  const readings = (hubAutoEnabled: boolean, loadBalancingEnabled: boolean) =>
    [null, true, false].map((onHub) =>
      isAutoEnabled({ hubAutoEnabled, loadBalancingEnabled }, onHub),
    );
  expect(readings(true, true)).toEqual([false, true, true]);
  expect(readings(true, false)).toEqual([false, true, false]);
  expect(readings(false, true)).toEqual([false, false, true]);
});

it("holds the send of a restored Auto draft until the server said whether it is a hub", async () => {
  const restored = {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: EnvironmentId.make("off"),
  } as const;
  expect(waitForHubBeforeSend({ ...restored, environmentSelection: "manual" })).toBeNull();
  const held = waitForHubBeforeSend(restored);
  expect(held).not.toBeNull();
  appAtomRegistry.set(isHubAtom, true);
  try {
    await expect(held).resolves.toBe(true);
    expect(waitForHubBeforeSend(restored)).toBeNull();
  } finally {
    appAtomRegistry.set(isHubAtom, null);
  }
});

it("knows a project on each runner of a hub when project grouping is off", () => {
  const checkout = (machine: string, workspaceRoot: string, title = "tlb") =>
    ({
      id: ProjectId.make(workspaceRoot),
      environmentId: EnvironmentId.make(machine),
      title,
      workspaceRoot,
      repositoryIdentity: {
        canonicalKey: "github.com/example/bridge",
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: "" },
        rootPath: workspaceRoot,
      },
    }) as unknown as EnvironmentProject;
  const onHubMachine = checkout("hub", "/repos/bridge");
  const onRunner = checkout("runner", "/runner/repos/bridge", "TLB");
  const otherName = checkout("hub", "/work/bridge", "experiment");
  const isSame = (
    left: EnvironmentProject,
    right: EnvironmentProject,
    onHub: boolean,
    overrides: Record<string, SidebarProjectGroupingMode> = {},
  ) => {
    const settings = {
      sidebarProjectGroupingMode: "separate",
      sidebarProjectGroupingOverrides: overrides,
    } as const;
    return machineGroupKey(left, settings, onHub) === machineGroupKey(right, settings, onHub);
  };
  expect(isSame(onHubMachine, onRunner, true)).toBe(true);
  expect(isSame(onHubMachine, otherName, true)).toBe(false);
  expect(isSame(onHubMachine, onRunner, true, { "runner:/runner/repos/bridge": "separate" })).toBe(
    false,
  );
  expect(isSame(onHubMachine, onRunner, false)).toBe(false);
});
