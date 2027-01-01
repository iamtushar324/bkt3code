// T3-CUSTOM(expbkt3): keeps the hub's list and copies current. It asks each runner instead
// of holding a stream, so one that was down is picked up again from its stored position.
import type { EnvironmentId, HubRunnerStatus } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import type { HubError } from "./HubError.ts";
import { hubFailure } from "./HubError.ts";
import { HubStore, type StoredRunner } from "./HubStore.ts";
import type { RemoteRunner } from "./RemoteRunner.ts";

const POLL_INTERVAL = Duration.seconds(20);
const CLEANUP_INTERVAL = Duration.hours(6);

export const hashToken = Effect.fn("hub.hashToken")(function* (token: string) {
  const digest = yield* Digest.Digest;
  return Hex.encode(
    yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.mapError(hubFailure("The token could not be checked."))),
  );
});

/** Copies what changed on one runner since the last copy, then moves its position on. */
export const copyRunner = Effect.fn("HubSync.copyRunner")(function* (
  environmentId: EnvironmentId,
  cursor: number,
  runner: Pick<RemoteRunner, "changes" | "exportThread" | "bundle">,
) {
  const store = yield* HubStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let after = cursor;
  let more = true;
  while (more) {
    const changes = yield* runner.changes(after);
    for (const threadId of changes.threadIds) {
      const thread = yield* runner.exportThread(threadId);
      if (thread === null) {
        yield* store.removeThread(environmentId, threadId);
        continue;
      }
      const before = yield* store.thread(environmentId, threadId);
      yield* store.saveThread(environmentId, thread);
      const version = thread.codeVersion;
      // Files are copied between turns only: a turn leaves them half written.
      if (thread.working || version === null || before?.codeVersion === version) continue;
      const target = store.bundlePath(environmentId, threadId);
      const incoming = `${target}.new`;
      yield* fileSystem
        .makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(hubFailure("The files could not be saved.")));
      yield* runner.bundle(threadId, incoming).pipe(
        Effect.tap(() => fileSystem.rename(incoming, target)),
        Effect.flatMap((code) => store.saveCode(environmentId, threadId, version, code)),
        Effect.catchIf(
          (error) => error._tag === "HubError" && error.reason !== "unreachable",
          (error) => store.codeNotSaved(environmentId, threadId, version, error.message),
        ),
        Effect.mapError((error) =>
          error._tag === "HubError" ? error : hubFailure("The files could not be saved.")(error),
        ),
        Effect.ensuring(fileSystem.remove(incoming, { force: true }).pipe(Effect.ignore)),
      );
    }
    after = changes.nextAfter;
    more = changes.more;
    yield* store.setCursor(environmentId, after);
  }
});

/** Starts the polls. Each runner has its own, so a slow one does not hold the others. */
export const startHubSync = Effect.fn("HubSync.start")(function* (input: {
  readonly hubUrl: string;
  readonly remote: (environmentId: EnvironmentId) => RemoteRunner;
}) {
  const store = yield* HubStore;
  const links = yield* PeerLinks.PeerLinks;
  const random = yield* SecureRandom.SecureRandom;
  const running = yield* FiberMap.make<string>();

  /** Gives the runner the address and token it asks with when it starts. */
  const enroll = Effect.fn("HubSync.enroll")(function* (runner: StoredRunner) {
    if (runner.enrolledUrl === input.hubUrl) return;
    const token = Base64Url.encode(yield* random.randomBytes(32));
    yield* store.setToken(runner.environmentId, yield* hashToken(token));
    yield* input.remote(runner.environmentId).enroll({ hubUrl: input.hubUrl, token });
    yield* store.setEnrolled(runner.environmentId, input.hubUrl);
  });

  const check = Effect.fn("HubSync.check")(function* (runner: StoredRunner) {
    const { environmentId } = runner;
    const remote = input.remote(environmentId);
    const status: HubRunnerStatus | HubError = yield* remote.status.pipe(
      Effect.catch((error) => Effect.succeed(error)),
    );
    if ("_tag" in status) {
      yield* store.runnerFailed(environmentId, status.message);
      return;
    }
    // Before anything else: a runner that came back must stop what moved away from it.
    const moved = yield* store.movedFrom(environmentId, "unconfirmed");
    if (moved.length > 0) {
      yield* remote.fence(moved);
      yield* store.confirmMoves(environmentId, moved);
    }
    yield* store.runnerAnswered(environmentId, status);
    yield* enroll(runner);
    yield* FiberMap.run(
      running,
      `copy:${environmentId}`,
      copyRunner(environmentId, runner.cursor, remote).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The hub could not copy a runner's sessions", { environmentId, cause }),
        ),
      ),
      { onlyIfMissing: true },
    );
  });

  const poll = Effect.gen(function* () {
    const linked = yield* links.names;
    const ids = new Set<string>(linked.map((link) => link.environmentId));
    for (const link of linked) yield* store.addRunner(link.environmentId, link.label);
    for (const runner of yield* store.runners) {
      if (!ids.has(runner.environmentId)) {
        yield* store.removeRunner(runner.environmentId);
        continue;
      }
      yield* FiberMap.run(
        running,
        `check:${runner.environmentId}`,
        check(runner).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("The hub could not check a runner", {
              environmentId: runner.environmentId,
              cause,
            }),
          ),
        ),
        { onlyIfMissing: true },
      );
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("The hub could not list its runners", cause)),
  );

  yield* forkParked(poll.pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL))));
  yield* forkParked(
    store.removeOldThreads.pipe(
      Effect.catchCause((cause) => Effect.logWarning("The hub could not remove old copies", cause)),
      Effect.repeat(Schedule.spaced(CLEANUP_INTERVAL)),
    ),
  );
});
