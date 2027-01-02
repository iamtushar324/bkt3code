// T3-CUSTOM(expbkt3): the hub lists the other servers, keeps copies of their sessions and
// continues a stopped runner's session on another one. Off unless `T3CODE_HUB_ENABLED=1`.
// See docs/operations/hub.md.
import {
  type AuthEnvironmentScope,
  type AuthSessionId,
  type EnvironmentId,
  type HubMovedThread,
  type HubMoveInput,
  type HubMoveResult,
  type HubOverview,
  type HubPairResult,
  type HubRunner as HubRunnerView,
  type HubRunnerStatus,
  type HubSavedThreads,
  type HubTranscript,
  type ThreadId,
  UserId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import { HubError, hubFailure } from "./HubError.ts";
import { HubRunner, type HubRunnerApi } from "./HubRunner.ts";
import * as HubStore from "./HubStore.ts";
import { hashToken, startHubSync } from "./HubSync.ts";
import { importedThreadId } from "./movedThreads.ts";
import { makeRemoteRunner, type RemoteRunner } from "./RemoteRunner.ts";

/** Who asks. A null user is a local operator, who sees everything. */
export interface HubActor {
  readonly userId: UserId | null;
  readonly canManage: boolean;
}

export interface HubApi {
  readonly overview: (actor: HubActor) => Effect.Effect<HubOverview, HubError>;
  /** One page of this person's saved sessions, newest first, from after a position. */
  readonly threads: (
    actor: HubActor,
    after: HubStore.HubThreadPosition | null,
  ) => Effect.Effect<HubSavedThreads, HubError>;
  readonly transcript: (
    actor: HubActor,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<HubTranscript, HubError>;
  readonly move: (actor: HubActor, input: HubMoveInput) => Effect.Effect<HubMoveResult, HubError>;
  /** Tries the moves again whose target did not answer. */
  readonly settleMoves: Effect.Effect<void, HubError>;
  readonly setTakesSessions: (
    actor: HubActor,
    environmentId: EnvironmentId,
    takes: boolean,
  ) => Effect.Effect<void, HubError>;
  readonly pair: (
    actor: HubActor,
    environmentId: EnvironmentId,
    client: {
      readonly sessionId: AuthSessionId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      /** The client has no Clerk token of its own, so the hub names the person. */
      readonly hubNamesPerson: boolean;
    },
  ) => Effect.Effect<HubPairResult, HubError>;
  readonly movedFor: (token: string) => Effect.Effect<ReadonlyArray<HubMovedThread>, HubError>;
}

/** `api` is null on a server that is not a hub. */
export class Hub extends Context.Service<Hub, { readonly api: HubApi | null }>()("t3/hub/Hub") {}

/** The saved sessions one answer lists. */
const THREAD_PAGE = 100;

const notFound = new HubError({
  reason: "not_found",
  message: "There is no saved copy of that session.",
});

export const makeHub = Effect.fn("Hub.make")(function* (input: {
  readonly local: HubRunner["Service"];
  readonly remote: (environmentId: EnvironmentId) => HubRunnerApi;
  /** The hub's own server. */
  readonly here: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly requestPairing: PeerClientPairing.PeerClientPairing["Service"]["request"];
  readonly signInAt: (environmentId: EnvironmentId) => RemoteRunner["signIn"];
}) {
  const store = yield* HubStore.HubStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const { here } = input;
  /** One move at a time: two people must not continue the same session twice. */
  const moving = yield* Semaphore.make(1);
  /** The projects each person was last given on each runner. */
  const granted = new Map<string, string>();
  const granting = yield* FiberMap.make<string>();

  const mayRead = (actor: HubActor, thread: HubStore.StoredThread) =>
    actor.userId === null || thread.userIds.includes(actor.userId);

  const readable = Effect.fn("Hub.readable")(function* (
    actor: HubActor,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const thread = yield* store.thread(environmentId, threadId);
    // A session of somebody else reads as missing.
    if (thread === null || !mayRead(actor, thread)) return yield* notFound;
    return thread.saved;
  });

  /**
   * Shows a person the projects on each runner that they have here. It repeats when those
   * projects change, because a project can arrive long after the person connected.
   */
  const grantProjects = Effect.fn("Hub.grantProjects")(function* (
    userId: UserId,
    runners: ReadonlyArray<HubStore.StoredRunner>,
  ) {
    const repositoryKeys = yield* input.local.repositoryKeysOf(userId);
    for (const { environmentId, online, status } of runners) {
      if (!online || status === null) continue;
      const shared = status.projects
        .filter(({ repositoryKey }) => repositoryKeys.some((key) => key === repositoryKey))
        .map(({ projectId }) => projectId)
        .toSorted()
        .join("\n");
      const key = `${environmentId}:${userId}`;
      if (shared === "" || granted.get(key) === shared) continue;
      yield* FiberMap.run(
        granting,
        key,
        input
          .remote(environmentId)
          .grant({ userId, repositoryKeys })
          .pipe(
            Effect.andThen(Effect.sync(() => granted.set(key, shared))),
            Effect.catch((error) =>
              Effect.logWarning("The hub could not share a runner's projects", {
                environmentId,
                error,
              }),
            ),
          ),
        { onlyIfMissing: true },
      );
    }
  });

  const overview: HubApi["overview"] = Effect.fn("Hub.overview")(function* (actor) {
    const local = yield* input.local.status;
    const linked = yield* store.runners;
    if (actor.userId !== null) yield* grantProjects(actor.userId, linked);
    const view = (
      runner: Pick<
        HubRunnerView,
        "environmentId" | "label" | "isHub" | "online" | "lastSeenAt" | "error" | "takesSessions"
      >,
      status: HubRunnerStatus | null,
    ): HubRunnerView => ({
      ...runner,
      platform: status?.platform ?? null,
      arch: status?.arch ?? null,
      version: status?.version ?? null,
      resources: status?.resources ?? null,
      activeSessions: status?.activeSessions ?? 0,
    });
    const runners = linked.map((runner) => view({ ...runner, isHub: false }, runner.status));
    return {
      enabled: true,
      userId: actor.userId,
      canManage: actor.canManage,
      runners: [
        view(
          {
            environmentId: here.environmentId,
            label: here.label,
            isHub: true,
            online: true,
            lastSeenAt: DateTime.formatIso(yield* DateTime.now),
            error: null,
            takesSessions: yield* store.hubTakesSessions,
          },
          local,
        ),
        ...runners,
      ],
    };
  });

  const transcript: HubApi["transcript"] = Effect.fn("Hub.transcript")(
    function* (actor, environmentId, threadId) {
      const thread = yield* readable(actor, environmentId, threadId);
      const content = yield* store.content(environmentId, threadId);
      if (content === null) return yield* notFound;
      return {
        thread,
        messages: content.thread.messages,
        truncated: content.thread.truncated,
      };
    },
  );

  const runnerAt = (environmentId: EnvironmentId): HubRunnerApi =>
    environmentId === here.environmentId ? input.local : input.remote(environmentId);

  /**
   * Asks the target, which answers the same each time for one handoff id. A refusal frees the
   * source only when the target has nothing: on a first try, or when the target looked.
   */
  const askTarget = Effect.fn("Hub.askTarget")(function* (
    environmentId: EnvironmentId,
    moved: HubMovedThread,
    tried: "first" | "again",
  ) {
    const content = yield* store.content(environmentId, moved.threadId);
    if (content === null) return yield* notFound;
    const isRefusal = ({ reason }: HubError) =>
      reason === "no_project" ||
      reason === "code" ||
      (tried === "first" && reason !== "unreachable" && reason !== "failed");
    // A session saved while its project was still cloned does not name the repository itself.
    const repositoryKey =
      content.thread.repositoryKey ??
      (yield* store.runners)
        .find((runner) => runner.environmentId === environmentId)
        ?.status?.projects.find((project) => project.projectId === content.thread.projectId)
        ?.repositoryKey ??
      null;
    const adopted = yield* runnerAt(moved.targetEnvironmentId)
      .adopt(
        {
          sourceEnvironmentId: environmentId,
          handoffId: moved.handoffId,
          thread: { ...content.thread, repositoryKey },
          bundle: content.bundle,
        },
        content.bundle === null ? null : store.bundlePath(content.bundle),
      )
      .pipe(
        Effect.tapError((error) =>
          isRefusal(error) ? store.returnMove(environmentId, moved.handoffId) : Effect.void,
        ),
      );
    yield* store.finishMove(environmentId, moved.handoffId, adopted.threadId);
    yield* Effect.logInfo("The hub moved a session of a stopped runner", {
      environmentId,
      threadId: moved.threadId,
      targetEnvironmentId: moved.targetEnvironmentId,
      targetThreadId: adopted.threadId,
    });
    return { environmentId: moved.targetEnvironmentId, threadId: adopted.threadId };
  });

  /** Refuses a move while the session's runner works. Silence is the only sign that it does not. */
  const requireStopped = Effect.fn("Hub.requireStopped")(function* (environmentId: EnvironmentId) {
    const source = yield* input.remote(environmentId).status.pipe(Effect.result);
    if (Result.isSuccess(source)) {
      return yield* new HubError({
        reason: "invalid",
        message:
          "The session's runner answers, so open the session there. Its own Move action takes the whole session along.",
      });
    }
    // An answer this hub cannot use still comes from a server that runs.
    if (source.failure.reason !== "unreachable") return yield* source.failure;
  });

  const move: HubApi["move"] = Effect.fn("Hub.move")(function* (
    actor,
    { environmentId, threadId, targetEnvironmentId },
  ) {
    const { movedTo, moveUnfinished } = yield* readable(actor, environmentId, threadId);
    if (movedTo !== null && !moveUnfinished) {
      if (movedTo.threadId !== null) {
        return { environmentId: movedTo.environmentId, threadId: movedTo.threadId };
      }
      return yield* new HubError({
        reason: "invalid",
        message: `The session was on its way to ${movedTo.label} when its runner stopped. That runner ends the move when it is back.`,
      });
    }
    if (targetEnvironmentId === environmentId) {
      return yield* new HubError({
        reason: "invalid",
        message: "Choose another runner than the one the session is on.",
      });
    }
    const runners = yield* store.runners;
    const labelOf = (id: EnvironmentId) =>
      id === here.environmentId
        ? here.label
        : runners.find((runner) => runner.environmentId === id)?.label;
    const targetLabel = labelOf(targetEnvironmentId);
    if (targetLabel === undefined) {
      return yield* new HubError({ reason: "not_found", message: "There is no such runner." });
    }

    const earlier = moveUnfinished ? yield* store.move(environmentId, threadId) : null;
    if (earlier !== null) {
      const { targetEnvironmentId: earlierId, targetLabel: earlierLabel } = earlier.moved;
      if (labelOf(earlierId) === undefined || earlierId !== targetEnvironmentId) {
        return yield* new HubError({
          reason: "invalid",
          message:
            labelOf(earlierId) === undefined
              ? `An earlier move to ${earlierLabel} has no answer, so the session can be there. Link ${earlierLabel} again to end that move.`
              : `An earlier move to ${earlierLabel} has no answer yet. Try that runner again.`,
        });
      }
      return yield* askTarget(environmentId, earlier.moved, "again");
    }
    if (labelOf(environmentId) === undefined) {
      return yield* new HubError({
        reason: "invalid",
        message:
          "The session's runner is no longer linked, so the hub cannot stop the session there. Link the runner again to move it.",
      });
    }
    yield* requireStopped(environmentId);
    // Asked before the hold, so a target that is down does not hold the session.
    yield* runnerAt(targetEnvironmentId).status;
    const handoffId = yield* random.uuidV4();
    const moved: HubMovedThread = {
      threadId,
      handoffId,
      targetEnvironmentId,
      targetLabel,
      targetThreadId: yield* importedThreadId({ environmentId, threadId, handoffId }).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError(hubFailure("The move could not start.")),
      ),
      returned: false,
    };
    // Held first and then looked at again: a source that starts in between is told or is seen.
    yield* store.beginMove(environmentId, moved).pipe(
      Effect.filterOrFail(
        (isHeld) => isHeld,
        () => notFound,
      ),
      Effect.andThen(requireStopped(environmentId)),
      Effect.andThen(store.startMove(environmentId, handoffId)),
      Effect.onError(() => store.returnMove(environmentId, handoffId).pipe(Effect.ignore)),
    );
    return yield* askTarget(environmentId, moved, "first");
  }, moving.withPermits(1));

  /** Ends the moves that got no answer, also when their source is back and held. */
  const settleMoves: HubApi["settleMoves"] = Effect.gen(function* () {
    const pending = yield* store.pendingMoves;
    if (pending.length === 0) return;
    const online = new Set(
      (yield* store.runners).flatMap((runner) => (runner.online ? [runner.environmentId] : [])),
    );
    for (const { environmentId, moved } of pending) {
      const target = moved.targetEnvironmentId;
      if (target !== here.environmentId && !online.has(target)) continue;
      yield* moving.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* store.move(environmentId, moved.threadId);
          if (current?.state !== "pending" || current.moved.handoffId !== moved.handoffId) return;
          yield* askTarget(environmentId, moved, "again").pipe(
            Effect.catch((error) =>
              Effect.logWarning("A move has no answer yet", { threadId: moved.threadId, error }),
            ),
          );
        }),
      );
    }
  }).pipe(Effect.withSpan("Hub.settleMoves"));

  const pair: HubApi["pair"] = Effect.fn("Hub.pair")(function* (actor, environmentId, client) {
    const runner = (yield* store.runners).find((item) => item.environmentId === environmentId);
    if (runner === undefined) {
      return yield* new HubError({ reason: "not_found", message: "There is no such runner." });
    }
    if (!runner.online || runner.status === null) {
      return yield* new HubError({
        reason: "unreachable",
        message: `${runner.label} is not reachable now.`,
      });
    }
    // Without sign-in there, the credential would show a member every session of the runner.
    if (!runner.status.identityRequired && !actor.canManage) {
      return yield* new HubError({
        reason: "forbidden",
        message: `${runner.label} does not ask people to sign in, so only an administrator may open it.`,
      });
    }
    if (actor.userId !== null) {
      const repositoryKeys = yield* input.local.repositoryKeysOf(actor.userId);
      if (repositoryKeys.length > 0) {
        yield* input.remote(environmentId).grant({ userId: actor.userId, repositoryKeys });
      }
    }
    // The person comes from this request's own sign-in, never from what the client sent.
    if (client.hubNamesPerson && actor.userId !== null && runner.status.identityRequired) {
      const { credential, urls } = yield* input.signInAt(environmentId)({
        userId: actor.userId,
        scopes: client.scopes,
      });
      const httpBaseUrl = urls.find((url) => url.startsWith("https:")) ?? urls[0];
      if (httpBaseUrl === undefined) {
        return yield* new HubError({
          reason: "unreachable",
          message: `${runner.label} has no address.`,
        });
      }
      return { environmentId, label: runner.label, httpBaseUrl, credential };
    }
    const result = yield* input
      .requestPairing({ environmentId }, { sessionId: client.sessionId, scopes: client.scopes })
      .pipe(
        Effect.mapError((error) => new HubError({ reason: "unreachable", message: error.message })),
      );
    const httpBaseUrl = result.urls.find((url) => url.startsWith("https:")) ?? result.urls[0];
    if (result.type === "unsupported" || httpBaseUrl === undefined) {
      return yield* new HubError({
        reason: "unreachable",
        message: `${runner.label} did not give this client access.`,
      });
    }
    return { environmentId, label: result.label, httpBaseUrl, credential: result.credential };
  });

  const threads: HubApi["threads"] = Effect.fn("Hub.threads")(function* (actor, after) {
    const found = yield* store.threadsOf(actor.userId, THREAD_PAGE + 1, after);
    return {
      threads: found.slice(0, THREAD_PAGE).map((thread) => thread.saved),
      more: found.length > THREAD_PAGE,
    };
  });

  return {
    overview,
    threads,
    settleMoves,
    transcript,
    move,
    pair,
    setTakesSessions: Effect.fn("Hub.setTakesSessions")(function* (actor, environmentId, takes) {
      if (!actor.canManage) {
        return yield* new HubError({
          reason: "forbidden",
          message: "Only an administrator may change which runners take new sessions.",
        });
      }
      yield* environmentId === here.environmentId
        ? store.setHubTakesSessions(takes)
        : store.setTakesSessions(environmentId, takes);
    }),
    movedFor: Effect.fn("Hub.movedFor")(function* (token) {
      const hash = yield* hashToken(token).pipe(Effect.provideService(Digest.Digest, digest));
      const environmentId = yield* store.runnerOfToken(hash);
      if (environmentId === null) {
        return yield* new HubError({ reason: "forbidden", message: "The token is not known." });
      }
      return yield* store.movedFrom(environmentId, "all");
    }),
  } satisfies HubApi;
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    if (environment.T3CODE_HUB_ENABLED !== "1") return Layer.succeed(Hub, { api: null });
    const hubUrl = (environment.T3CODE_HUB_URL ?? "").replace(/\/+$/, "");
    if (!hubUrl.startsWith("https://")) {
      yield* Effect.logWarning(
        "The hub is off: T3CODE_HUB_URL must be this server's https address",
      );
      return Layer.succeed(Hub, { api: null });
    }
    const directory = environment.T3CODE_HUB_DIR ?? path.join(config.stateDir, "hub");
    return Layer.effect(
      Hub,
      Effect.gen(function* () {
        const remote = yield* makeRemoteRunner;
        const environment = yield* ServerEnvironment.ServerEnvironment;
        const pairing = yield* PeerClientPairing.PeerClientPairing;
        const api = yield* makeHub({
          local: yield* HubRunner,
          remote,
          here: yield* environment.getDescriptor,
          requestPairing: pairing.request,
          signInAt: (environmentId) => remote(environmentId).signIn,
        });
        yield* startHubSync({ hubUrl, remote, settleMoves: api.settleMoves });
        return { api };
      }),
    ).pipe(Layer.provide(HubStore.layer(directory)));
  }),
);
