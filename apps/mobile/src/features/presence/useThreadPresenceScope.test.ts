/**
 * T3-CUSTOM(expbkt3): the open thread is retained as a mobile background scope
 * and released again, sharing the reporter's reference-counted map.
 */
import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { retainThreadPresence } from "./threadPresence";

const environmentId = EnvironmentId.make("environment-mobile-presence");

const makeActivity = () =>
  BackgroundActivity.makeBackgroundActivity({
    clientKind: "mobile",
    clientId: Effect.succeed("mobile-presence-test"),
    appState: { current: () => "active", onChange: () => () => {} },
  });

describe("retainThreadPresence", () => {
  it("retains the thread scope until released, reference-counted", () => {
    const activity = makeActivity();
    const first = retainThreadPresence(activity.retainScope, environmentId, "thread-a");
    const second = retainThreadPresence(activity.retainScope, environmentId, "thread-a");
    expect(activity.retainedScopes(environmentId)).toEqual([
      { type: "thread", threadId: "thread-a" },
    ]);
    first();
    expect(activity.retainedScopes(environmentId)).toHaveLength(1);
    second();
    expect(activity.retainedScopes(environmentId)).toEqual([]);
  });

  it("does nothing while either id is unknown", () => {
    const activity = makeActivity();
    retainThreadPresence(activity.retainScope, null, "thread-a")();
    retainThreadPresence(activity.retainScope, environmentId, null)();
    retainThreadPresence(activity.retainScope, environmentId, "")();
    expect(activity.retainedScopes(environmentId)).toEqual([]);
  });
});
