// T3-CUSTOM(expbkt3)
import { EnvironmentId, type HubOverview, type HubRunner } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { hubWeights } from "./hubAuto";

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
  savedSessions: 0,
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
    threads: [],
  };
  const weights = hubWeights(overview, ids, { other: 20 });
  expect(weights["off"]).toBe(0);
  expect(weights["free"]).toBeGreaterThan(weights["busy"] ?? 0);
  expect(weights["other"]).toBe(20);
});
