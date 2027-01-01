// T3-CUSTOM(expbkt3): a runner that was down must not continue a session the hub moved
// meanwhile. It asks the hub before it recovers its interrupted turns, and the hub tells
// it again once it is back, in case the hub did not answer.
import {
  CommandId,
  type EnvironmentId,
  HUB_ROUTE,
  HubEnrollment,
  HubMovedThreads,
  type HubMovedThread,
  ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { isActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import { HubError } from "./HubError.ts";

const ENROLLMENT_FILE = "hub-runner.json";
const ASK_TIMEOUT = Duration.seconds(5);
/** A start waits this long for the hub, then goes on and relies on its later call. */
const ASK_RETRY = Schedule.spaced("3 seconds").pipe(Schedule.upTo({ times: 3 }));

const decodeEnrollment = Schema.decodeUnknownEffect(Schema.fromJsonString(HubEnrollment));
const encodeEnrollment = Schema.encodeEffect(Schema.fromJsonString(HubEnrollment));

/** The id a server gives an imported session, the same on every try (ThreadImportService). */
export const importedThreadId = Effect.fn("hub.importedThreadId")(function* (source: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly handoffId: string;
}) {
  const digest = yield* Digest.Digest;
  const hash = yield* digest.digest(
    Digest.sha256,
    new TextEncoder().encode(`${source.environmentId}\n${source.threadId}\n${source.handoffId}`),
  );
  return ThreadId.make(`thread:import:${Hex.encode(hash).slice(0, 32)}`);
});

type Stopper = Pick<
  Orchestrator.OrchestratorV2["Service"],
  "dispatch" | "getThreadRecords" | "getThreadShell" | "listAppOwnedChildThreadIds"
>;

/** The sessions this one delegated to, at any depth. */
const childrenOf = Effect.fn("hub.childrenOf")(function* (
  orchestrator: Pick<Stopper, "listAppOwnedChildThreadIds">,
  threadId: ThreadId,
) {
  const seen = new Set<ThreadId>([threadId]);
  // A set takes new members while it is walked.
  for (const parent of seen) {
    for (const child of yield* orchestrator.listAppOwnedChildThreadIds(parent)) seen.add(child);
  }
  seen.delete(threadId);
  return [...seen];
});

/**
 * Marks the sessions as continued elsewhere, which refuses new turns here, or frees them. The
 * agents below them get the same mark: one could resume by itself before it is stopped.
 */
export const markMovedThreads = Effect.fn("hub.markMovedThreads")(function* (
  orchestrator: Pick<Stopper, "dispatch" | "getThreadShell" | "listAppOwnedChildThreadIds">,
  moved: ReadonlyArray<HubMovedThread>,
) {
  for (const move of moved) {
    for (const threadId of [move.threadId, ...(yield* childrenOf(orchestrator, move.threadId))]) {
      const shell = yield* orchestrator.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null) continue;
      const current = shell.handoff ?? null;
      const isOwnMove = current?.handoffId === move.handoffId;
      const isMarked =
        current?.state === "departed" && isOwnMove && current.threadId === move.targetThreadId;
      if (move.returned ? !isOwnMove : isMarked) continue;
      // An agent that moved by itself keeps its own mark.
      if (threadId !== move.threadId && current?.state === "departed" && !isOwnMove) continue;
      yield* orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:hub-moved:${threadId}:${move.handoffId}:${move.returned ? "returned" : move.targetThreadId}`,
        ),
        threadId,
        expected: current?.state ?? null,
        handoff: move.returned
          ? null
          : {
              state: "departed",
              handoffId: move.handoffId,
              environmentId: move.targetEnvironmentId,
              label: move.targetLabel,
              threadId: move.targetThreadId,
            },
      });
    }
  }
});

const STOP_CHECKS = 20;

/**
 * The turns of a session that did not end, and whether a tool or an agent of it still works,
 * or a retry waits for a usage limit to end.
 */
const workLeft = Effect.fn("hub.workLeft")(function* (orchestrator: Stopper, threadId: ThreadId) {
  const { thread, runs, providerThreads, turnItems } = yield* orchestrator.getThreadRecords(
    threadId,
    ["runs", "providerThreads", "turnItems"],
    {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    },
  );
  const background = derivePendingBackgroundWork({
    latestRun: runs.findLast((run) => run.status !== "queued"),
    providerThreads,
    turnItems,
    activeProviderThreadId: thread.activeProviderThreadId,
    runs,
  });
  return {
    runs: runs.filter(isActiveRun),
    isBusy: background.length > 0 || thread.limitRecovery?.autoResume === true,
  };
});

/** Stops all work of a marked session and returns only once none is left. */
export const stopMovedThread = Effect.fn("hub.stopMovedThread")(function* (
  orchestrator: Stopper,
  move: HubMovedThread,
) {
  if ((yield* orchestrator.getThreadShell(move.threadId)) === null) return;
  const reason = `This session continues on ${move.targetLabel}.`;
  for (let check = 0; check < STOP_CHECKS; check += 1) {
    // Read after the mark, so a turn that started just before it is seen too.
    const { runs, isBusy } = yield* workLeft(orchestrator, move.threadId);
    const children = yield* childrenOf(orchestrator, move.threadId);
    let isIdle = runs.length === 0 && !isBusy;
    for (const child of children) {
      if (!isIdle) break;
      const below = yield* workLeft(orchestrator, child);
      isIdle = below.runs.length === 0 && !below.isBusy;
    }
    // An agent below it can be idle and still have work queued, so those are always stopped.
    if (isIdle && (check > 0 || children.length === 0)) return;
    if (check === 0) {
      yield* (
        orchestrator
          .dispatch({
            type: "thread.stop",
            // A later call must stop again, so each one has its own id.
            commandId: CommandId.make(
              `command:hub-moved:${move.threadId}:${move.handoffId}:stop:${yield* Clock.currentTimeMillis}`,
            ),
            threadId: move.threadId,
            reason,
          })
          // The next checks decide.
          .pipe(Effect.ignore)
      );
    }
    // A stop leaves the turns that wait.
    for (const run of runs) {
      yield* (
        orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(
              `command:hub-moved:${move.threadId}:${move.handoffId}:${run.id}`,
            ),
            threadId: move.threadId,
            runId: run.id,
            reason,
            holdQueue: true,
          })
          // A turn that ended meanwhile refuses this; the next check decides.
          .pipe(Effect.ignore)
      );
    }
    yield* Effect.sleep("1 second");
  }
  return yield* new HubError({ reason: "failed", message: "A moved session did not stop here." });
});

const enrollmentPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, ENROLLMENT_FILE);
});

/** Remembers the hub and the token that only lists this runner's moved sessions. */
export const saveEnrollment = Effect.fn("hub.saveEnrollment")(function* (input: HubEnrollment) {
  const fileSystem = yield* FileSystem.FileSystem;
  const target = yield* enrollmentPath;
  const contents = yield* encodeEnrollment(input);
  const temp = `${target}.new`;
  yield* fileSystem.remove(temp, { force: true });
  yield* fileSystem.writeFileString(temp, contents, { mode: 0o600 });
  yield* fileSystem.rename(temp, target);
});

const askHub = Effect.fn("hub.askMovedThreads")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const target = yield* enrollmentPath;
  if (!(yield* fileSystem.exists(target))) return [];
  const { hubUrl, token } = yield* fileSystem
    .readFileString(target)
    .pipe(Effect.flatMap(decodeEnrollment));
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const { moved } = yield* client
    .execute(
      HttpClientRequest.get(`${hubUrl}${HUB_ROUTE}/moved`).pipe(
        HttpClientRequest.bearerToken(token),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(HubMovedThreads)),
      Effect.timeout(ASK_TIMEOUT),
      Effect.retry(ASK_RETRY),
    );
  return moved;
});

/** Runs `recover` after the sessions that moved while this server was down are marked. */
export const withHubFence = <A, E, R>(
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  recover: Effect.Effect<A, E, R>,
) =>
  askHub().pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.flatMap((moved) => markMovedThreads(orchestrator, moved)),
    Effect.catchCause((cause) =>
      Effect.logWarning("The hub did not say which sessions moved; it will call later", cause),
    ),
    Effect.andThen(recover),
  );
