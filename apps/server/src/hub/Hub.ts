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
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import { HubError } from "./HubError.ts";
import { HubRunner, type HubRunnerApi } from "./HubRunner.ts";
import * as HubStore from "./HubStore.ts";
import { hashToken, startHubSync } from "./HubSync.ts";
import { makeRemoteRunner } from "./RemoteRunner.ts";

/** Who asks. A null user is a local operator, who sees everything. */
export interface HubActor {
  readonly userId: UserId | null;
  readonly canManage: boolean;
}

export interface HubApi {
  readonly overview: (actor: HubActor) => Effect.Effect<HubOverview, HubError>;
  readonly transcript: (
    actor: HubActor,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<HubTranscript, HubError>;
  readonly move: (actor: HubActor, input: HubMoveInput) => Effect.Effect<HubMoveResult, HubError>;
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
    },
  ) => Effect.Effect<HubPairResult, HubError>;
  readonly movedFor: (token: string) => Effect.Effect<ReadonlyArray<HubMovedThread>, HubError>;
}

/** `api` is null on a server that is not a hub. */
export class Hub extends Context.Service<Hub, { readonly api: HubApi | null }>()("t3/hub/Hub") {}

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
}) {
  const store = yield* HubStore.HubStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const { here } = input;
  /** One move at a time: two people must not continue the same session twice. */
  const moving = yield* Semaphore.make(1);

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

  const overview: HubApi["overview"] = Effect.fn("Hub.overview")(function* (actor) {
    const local = yield* input.local.status;
    const counts = yield* store.threadCounts;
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
      savedSessions: counts.get(runner.environmentId) ?? 0,
    });
    const runners = (yield* store.runners).map((runner) =>
      view({ ...runner, isHub: false }, runner.status),
    );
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
      threads: (yield* store.threads)
        .filter((thread) => mayRead(actor, thread))
        .map((thread) => thread.saved),
    };
  });

  const transcript: HubApi["transcript"] = Effect.fn("Hub.transcript")(
    function* (actor, environmentId, threadId) {
      const thread = yield* readable(actor, environmentId, threadId);
      const content = yield* store.content(environmentId, threadId);
      if (content === null) return yield* notFound;
      return { thread, messages: content.thread.messages };
    },
  );

  const move: HubApi["move"] = Effect.fn("Hub.move")(function* (
    actor,
    { environmentId, threadId, targetEnvironmentId },
  ) {
    const { movedTo } = yield* readable(actor, environmentId, threadId);
    if (movedTo !== null && movedTo.threadId !== null) {
      return { environmentId: movedTo.environmentId, threadId: movedTo.threadId };
    }
    if (targetEnvironmentId === environmentId) {
      return yield* new HubError({
        reason: "invalid",
        message: "Choose another runner than the one the session is on.",
      });
    }
    const source = yield* input.remote(environmentId).status.pipe(Effect.option);
    if (source._tag === "Some") {
      return yield* new HubError({
        reason: "invalid",
        message:
          "The session's runner answers, so open the session there. Its own Move action takes the whole session along.",
      });
    }
    const content = yield* store.content(environmentId, threadId);
    if (content === null) return yield* notFound;
    const isHere = targetEnvironmentId === here.environmentId;
    const targetLabel = isHere
      ? here.label
      : (yield* store.runners).find((runner) => runner.environmentId === targetEnvironmentId)
          ?.label;
    if (targetLabel === undefined) {
      return yield* new HubError({ reason: "not_found", message: "There is no such runner." });
    }

    const earlier = yield* store.move(environmentId, threadId);
    if (earlier !== null && earlier.targetEnvironmentId !== targetEnvironmentId) {
      return yield* new HubError({
        reason: "invalid",
        message: "An earlier move of this session has no answer yet. Try that runner again.",
      });
    }
    const handoffId = earlier?.handoffId ?? (yield* random.uuidV4());
    yield* store.beginMove(environmentId, threadId, {
      handoffId,
      targetEnvironmentId,
      targetLabel,
    });
    const target = isHere ? input.local : input.remote(targetEnvironmentId);
    const adopted = yield* target
      .adopt(
        {
          sourceEnvironmentId: environmentId,
          handoffId,
          thread: content.thread,
          bundle: content.bundle,
        },
        content.bundle === null ? null : store.bundlePath(environmentId, threadId),
      )
      .pipe(
        // Without an answer the session may exist there; the kept id makes a retry find it.
        Effect.tapError((error) =>
          error.reason === "unreachable" || error.reason === "failed"
            ? Effect.void
            : store.cancelMove(environmentId, threadId),
        ),
      );
    yield* store.finishMove(environmentId, threadId, adopted.threadId);
    yield* Effect.logInfo("The hub moved a session of a stopped runner", {
      environmentId,
      threadId,
      targetEnvironmentId,
      targetThreadId: adopted.threadId,
    });
    return { environmentId: targetEnvironmentId, threadId: adopted.threadId };
  }, moving.withPermits(1));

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

  return {
    overview,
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
        });
        yield* startHubSync({ hubUrl, remote });
        return { api };
      }),
    ).pipe(Layer.provide(HubStore.layer(directory)));
  }),
);
