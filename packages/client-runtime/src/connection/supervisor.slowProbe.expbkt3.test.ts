// T3-CUSTOM(expbkt3): supervisor behavior for late probes. Upstream removed the
// mock-session supervisor suite, so this file keeps a minimal harness of its own.
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import { presentConnectionState } from "./presentation.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

// Steps the test clock until the state matches. A probe or retry sleep is registered a few
// fiber hops after the signal that starts it, so one large adjustment can miss it.
const advanceClockUntilState = Effect.fn("SlowProbeHarness.advanceClockUntilState")(function* (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
  step: Duration.Input = "500 millis",
  maxSteps = 120,
) {
  for (let index = 0; index < maxSteps; index += 1) {
    const current = yield* SubscriptionRef.get(state);
    if (predicate(current)) {
      return current;
    }
    yield* TestClock.adjust(step);
  }
  const last = yield* SubscriptionRef.get(state);
  return yield* Effect.die(
    new Error(
      `Expected supervisor state was not observed while advancing the clock. Last state: phase=${last.phase}, generation=${last.generation}, degraded=${last.degraded === true}`,
    ),
  );
});

const makeHarness = Effect.fn("SlowProbeHarness.make")(function* (options: {
  readonly probe: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly lastFrameAt: (attempt: number) => Effect.Effect<number>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({ sequence: 0, reason: "application-active" });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connect = Effect.fn("SlowProbeHarness.connect")(function* (
    _entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = PREPARED_CONNECTION;
    yield* reportProgress({ stage: "opening", prepared });
    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);
    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.die(new Error("Initial config is not used by these tests.")),
        subscribeServerConfig: () => Stream.never,
        ready: Effect.void,
        probe: options.probe(attempt),
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Deferred.await(closed),
        lastFrameAt: options.lastFrameAt(attempt),
      } satisfies RpcSession.RpcSession),
      () => Ref.update(releaseCount, (count) => count + 1),
    );
    yield* reportProgress({ stage: "synchronizing", prepared });
    return {
      prepared,
      session,
      refusedRouteIds: [],
    } satisfies ConnectionDriver.EnvironmentConnectionLease;
  });

  const dependencies = Layer.mergeAll(
    // Just below 1, so the 0-2 s reconnect jitter is close to 2 s.
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({
        status: SubscriptionRef.get(networkStatus),
        changes: SubscriptionRef.changes(networkStatus),
      }),
    ),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        preflight: () => Effect.succeed<ConnectionDriver.RoutePreflight>("unchecked"),
        checkHost: () => Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies,
    sessionCount,
    releaseCount,
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({ sequence: event.sequence + 1, reason })),
    closeLatestSession: Effect.gen(function* () {
      const latest = (yield* Ref.get(closedSessions)).at(-1);
      if (latest) {
        yield* Deferred.fail(
          latest,
          new ConnectionTransientError({ reason: "transport", detail: "Session closed." }),
        );
      }
    }),
  };
});

// A foreground wakeup gives a busy host one tolerated miss, so the slow decision is made on
// the second late probe. Mobile resume wakeups race upstream's speculative replacement.
describe("EnvironmentSupervisor late probes", () => {
  it.effect("keeps a late-probed session that still receives frames and marks it slow", () =>
    Effect.gen(function* () {
      const probeCalls = yield* Ref.make(0);
      const laterProbesAnswer = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        // Frames keep arriving: the socket reaches a busy server.
        lastFrameAt: () => Clock.currentTimeMillis,
        probe: () =>
          Ref.updateAndGet(probeCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1 ? Effect.never : Deferred.await(laterProbesAnswer),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      const degraded = yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.degraded === true,
      );

      expect(degraded.phase).toBe("connected");
      expect(presentConnectionState(degraded)).toEqual({
        phase: "connected",
        error: null,
        traceId: null,
        slow: true,
      });
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);

      yield* Deferred.succeed(laterProbesAnswer, undefined);
      const recovered = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.degraded !== true,
      );
      expect(presentConnectionState(recovered)).toEqual({
        phase: "connected",
        error: null,
        traceId: null,
      });
      expect(yield* Ref.get(probeCalls)).toBeGreaterThanOrEqual(2);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a silent session only after two late probes in a row", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        // No frame since the session opened.
        lastFrameAt: () => Effect.succeed(0),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");

      // The first late probe only asks again.
      yield* TestClock.adjust("15 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);

      const replaced = yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(replaced.degraded).toBeUndefined();
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a slow session without the probe jitter when its socket closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        lastFrameAt: () => Clock.currentTimeMillis,
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* advanceClockUntilState(supervisor.state, (state) => state.degraded === true);

      // A real close retries after the short session-loss delay, not the 0-2 s jitter.
      yield* harness.closeLatestSession;
      const replaced = yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
        "100 millis",
        10,
      );
      expect(replaced.degraded).toBeUndefined();
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits a random 0-2 s before reconnecting after a probe timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        lastFrameAt: () => Effect.succeed(0),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // Two silent foreground probes look like a server stall, so the reconnect waits.
      yield* harness.wake("application-active");
      yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.generation === 1,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      const reconnected = yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
        "250 millis",
        8,
      );
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects without the jitter after a network change ends a silent session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        lastFrameAt: () => Effect.succeed(0),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const wokeAt = yield* Clock.currentTimeMillis;
      // The path changed, so the first silent 15 s probe timeout is decisive.
      yield* harness.wake("network-changed");
      const reconnected = yield* advanceClockUntilState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      // With the jitter (close to 2 s here) the reconnect would come at 17 s or later.
      expect((yield* Clock.currentTimeMillis) - wokeAt).toBeLessThan(17_000);
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
