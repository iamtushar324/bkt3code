// T3-CUSTOM(expbkt3): keeps the hub's list and copies current. It asks each runner instead
// of holding a stream, so one that was down is picked up again from its stored position.
import type { EnvironmentId, HubRunnerStatus, ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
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

type Source = Pick<RemoteRunner, "changes" | "exportThread" | "bundle">;

const copyThread = Effect.fn("HubSync.copyThread")(function* (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runner: Source,
) {
  const store = yield* HubStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const thread = yield* runner.exportThread(threadId);
  if (thread === null) return yield* store.removeThread(environmentId, threadId);
  const before = yield* store.thread(environmentId, threadId);
  yield* store.saveThread(environmentId, thread);
  const version = thread.codeVersion;
  // Files are copied between turns only: a turn leaves them half written.
  if (thread.working || version === null || before?.codeVersion === version) return;
  const incoming = store.bundlePath({ packId: yield* random.uuidV4() });
  yield* runner.bundle(threadId, incoming).pipe(
    Effect.flatMap((code) =>
      fileSystem
        .rename(incoming, store.bundlePath(code))
        .pipe(
          Effect.mapError(hubFailure("The files could not be saved.")),
          Effect.andThen(store.saveCode(environmentId, threadId, version, code)),
        ),
    ),
    // Git cannot pack this folder, and asking again before the next turn gives the same answer.
    Effect.catchIf(
      (error) => error.reason === "code",
      (error) => store.codeNotSaved(environmentId, threadId, version, error.message),
    ),
    Effect.ensuring(fileSystem.remove(incoming, { force: true }).pipe(Effect.ignore)),
  );
});

/** Queues what changed on one runner since the last copy, then copies what is queued. */
export const copyRunner = Effect.fn("HubSync.copyRunner")(function* (
  environmentId: EnvironmentId,
  cursor: number,
  runner: Source,
) {
  const store = yield* HubStore;
  let after = cursor;
  let more = true;
  while (more) {
    const changes = yield* runner.changes(after);
    after = changes.nextAfter;
    more = changes.more;
    yield* store.enqueue(environmentId, changes.threadIds, after);
  }
  for (const { threadId, attempts } of yield* store.queued(environmentId)) {
    yield* copyThread(environmentId, threadId, runner).pipe(
      Effect.andThen(store.dequeue(environmentId, threadId)),
      // Put back first: one slow session looks like a runner that is down, and must not stay
      // at the front of the queue.
      Effect.tapError(() => store.requeue(environmentId, threadId, attempts)),
      Effect.catchIf(
        (error) => error.reason !== "unreachable",
        (error) =>
          Effect.logWarning("The hub could not copy a session; it tries again later", {
            environmentId,
            threadId,
            error,
          }),
      ),
    );
  }
});

/** Starts the polls. Each runner has its own, so a slow one does not hold the others. */
export const startHubSync = Effect.fn("HubSync.start")(function* (input: {
  readonly hubUrl: string;
  readonly remote: (environmentId: EnvironmentId) => RemoteRunner;
  /** Ends the moves whose target did not answer. */
  readonly settleMoves: Effect.Effect<void, HubError>;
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
      const fenced = yield* remote.fence(moved).pipe(Effect.result);
      if (Result.isFailure(fenced)) {
        yield* store.runnerFailed(environmentId, fenced.failure.message);
        return;
      }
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
    input.settleMoves.pipe(
      Effect.catchCause((cause) => Effect.logWarning("The hub could not end a move", cause)),
      Effect.repeat(Schedule.spaced(POLL_INTERVAL)),
    ),
  );
  yield* forkParked(
    store.removeOldThreads.pipe(
      Effect.catchCause((cause) => Effect.logWarning("The hub could not remove old copies", cause)),
      Effect.repeat(Schedule.spaced(CLEANUP_INTERVAL)),
    ),
  );
});
