// T3-CUSTOM(expbkt3)
import { EnvironmentId, type HubOverview, type HubRunner } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { allowAttachedAutoChoice, autoSettingsFor, hubWeights, isAutoEnabled } from "./hubAuto";
import { hubOverviewAtom } from "./hubClient";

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
  const ids = ["off", "busy", "free", "other"].map((id) => EnvironmentId.make(id));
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
});

it("does not send a draft with files to a runner that was switched off", async () => {
  appAtomRegistry.set(hubOverviewAtom, {
    enabled: true,
    userId: null,
    canManage: true,
    runners: [runner("off", { takesSessions: false }), runner("on", {})],
  });
  try {
    expect(await allowAttachedAutoChoice(EnvironmentId.make("off"))).toBe(false);
    expect(await allowAttachedAutoChoice(EnvironmentId.make("on"))).toBe(true);
    expect(allowAttachedAutoChoice(EnvironmentId.make("not-in-the-hub"))).toBeNull();
  } finally {
    appAtomRegistry.set(hubOverviewAtom, null);
  }
});

it("keeps Auto off for a person who turned it off, also before the server says it is a hub", () => {
  const offOnHub = { hubAutoEnabled: false, loadBalancingEnabled: true };
  const neverChosen = { hubAutoEnabled: true, loadBalancingEnabled: false };
  expect([null, true, false].map((onHub) => isAutoEnabled(offOnHub, onHub))).toEqual([
    false,
    false,
    true,
  ]);
  expect([null, true, false].map((onHub) => isAutoEnabled(neverChosen, onHub))).toEqual([
    false,
    true,
    false,
  ]);
  const switchedEarly = { ...neverChosen, ...autoSettingsFor(false, null) };
  expect(isAutoEnabled(switchedEarly, true)).toBe(false);
  expect(autoSettingsFor(true, false)).toEqual({ loadBalancingEnabled: true });
});
