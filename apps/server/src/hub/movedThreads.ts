// T3-CUSTOM(expbkt3): a runner that was down must not continue a session the hub moved
// meanwhile. It asks the hub before it recovers its interrupted turns, and the hub tells
// it again once it is back, in case the hub did not answer.
import {
  CommandId,
  HUB_ROUTE,
  HubEnrollment,
  HubMovedThreads,
  type HubMovedThread,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
import { ACTIVE_RUN_STATUSES, isActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import { HubError } from "./HubError.ts";

const ENROLLMENT_FILE = "hub-runner.json";
const ASK_TIMEOUT = Duration.seconds(5);
/** A start waits this long for the hub, then goes on and relies on its later call. */
const ASK_RETRY = Schedule.spaced("3 seconds").pipe(Schedule.upTo({ times: 3 }));

const decodeEnrollment = Schema.decodeUnknownEffect(Schema.fromJsonString(HubEnrollment));
const encodeEnrollment = Schema.encodeEffect(Schema.fromJsonString(HubEnrollment));

/** Marks the sessions as continued elsewhere, which refuses new turns here, or frees them. */
export const markMovedThreads = Effect.fn("hub.markMovedThreads")(function* (
  orchestrator: Pick<Orchestrator.OrchestratorV2["Service"], "dispatch" | "getThreadShell">,
  moved: ReadonlyArray<HubMovedThread>,
) {
  for (const move of moved) {
    const shell = yield* orchestrator.getThreadShell(move.threadId);
    if (shell === null || shell.deletedAt !== null) continue;
    const current = shell.handoff ?? null;
    const isMarked =
      current?.state === "departed" &&
      current.handoffId === move.handoffId &&
      current.threadId === move.targetThreadId;
    if (move.returned ? current?.handoffId !== move.handoffId : isMarked) continue;
    yield* orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make(
        `command:hub-moved:${move.threadId}:${move.handoffId}:${move.returned ? "returned" : move.targetThreadId}`,
      ),
      threadId: move.threadId,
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
});

const STOP_CHECKS = 20;

/** Stops every turn of a marked session and returns only once none is left. */
export const stopMovedThread = Effect.fn("hub.stopMovedThread")(function* (
  orchestrator: Pick<
    Orchestrator.OrchestratorV2["Service"],
    "dispatch" | "getThreadRecords" | "getThreadShell"
  >,
  move: HubMovedThread,
) {
  if ((yield* orchestrator.getThreadShell(move.threadId)) === null) return;
  const activeRuns = orchestrator
    .getThreadRecords(move.threadId, ["runs"], { runStatuses: ACTIVE_RUN_STATUSES })
    .pipe(Effect.map(({ runs }) => runs.filter(isActiveRun)));
  for (let check = 0; check < STOP_CHECKS; check += 1) {
    // Read after the mark, so a turn that started just before it is seen too.
    const runs = yield* activeRuns;
    if (runs.length === 0) return;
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
            reason: `This session continues on ${move.targetLabel}.`,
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
