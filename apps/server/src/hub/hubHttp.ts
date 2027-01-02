// T3-CUSTOM(expbkt3): the hub's routes for signed-in people, and the one a runner asks at
// its start. A person sees the saved sessions they own or share.
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  EnvironmentId,
  HUB_ROUTE,
  HubMovedThreads,
  HubMoveInput,
  HubMoveResult,
  HubOverview,
  HubPairInput,
  HubPairResult,
  HubRunnerUpdateInput,
  HubSavedThreads,
  HubTranscript,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import { ClerkDirectory } from "../auth/ClerkDirectory.ts";
import { authenticateForkRoute } from "../orchestration-v2/forkRouteAuth.expbkt3.ts";
import { OrchestrationAccessControl } from "../orchestration-v2/Services/AccessControl.ts";
import { Hub, type HubActor } from "./Hub.ts";
import { HubError, hubErrorStatus, hubFailure, isHubError } from "./HubError.ts";

const NO_STORE = { "cache-control": "no-store" };

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const answer = <S extends Schema.Top>(schema: S) => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema));
  return (value: S["Type"]) =>
    encode(value).pipe(
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
      Effect.mapError(hubFailure("The answer could not be written.")),
    );
};

/** JSON only: a form another site posts with this site's cookie cannot send that type. */
const body = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema));
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
      return yield* new HubError({ reason: "invalid", message: "The request must be JSON." });
    }
    return yield* request.json.pipe(
      Effect.flatMap(decode),
      Effect.mapError(hubFailure("The request is not valid.", "invalid")),
    );
  });
};

const handled = <E, R>(handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  handler.pipe(
    Effect.catch((error) =>
      isHubError(error)
        ? (error.cause === undefined ? Effect.void : Effect.logWarning("Hub request", error)).pipe(
            Effect.as(refusal(hubErrorStatus(error), error.message)),
          )
        : // A refused sign-in carries its own response.
          HttpServerRespondable.toResponseOrElse(error, refusal(500, "The request failed.")),
    ),
  );

const hubApi = Effect.gen(function* () {
  const { api } = yield* Hub;
  if (api === null) {
    return yield* new HubError({ reason: "not_found", message: "This server is not a hub." });
  }
  return api;
});

const signedIn = Effect.fn("hub.signedIn")(function* (scope: AuthEnvironmentScope) {
  const session = yield* authenticateForkRoute(scope);
  const access = yield* OrchestrationAccessControl;
  const directory = yield* ClerkDirectory;
  const userId = Option.getOrNull(access.actorFor(session.subject, session.userId));
  const actor: HubActor = {
    userId,
    canManage:
      userId === null
        ? session.scopes.includes(AuthAccessWriteScope)
        : yield* directory.isOrgAdmin(userId),
  };
  return { session, actor };
});

const query = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => new URLSearchParams(request.url.split("?", 2)[1] ?? ""),
);

const answerOverview = answer(HubOverview);
const answerThreads = answer(HubSavedThreads);
const answerTranscript = answer(HubTranscript);
const answerMove = answer(HubMoveResult);
const answerPair = answer(HubPairResult);
const answerMoved = answer(HubMovedThreads);

const overviewRoute = HttpRouter.add(
  "GET",
  `${HUB_ROUTE}/overview`,
  handled(
    Effect.gen(function* () {
      const { actor } = yield* signedIn(AuthOrchestrationReadScope);
      const { api } = yield* Hub;
      return yield* answerOverview(
        api === null
          ? { enabled: false, userId: null, canManage: false, runners: [] }
          : yield* api.overview(actor),
      );
    }),
  ),
);

const threadsRoute = HttpRouter.add(
  "GET",
  `${HUB_ROUTE}/threads`,
  handled(
    Effect.gen(function* () {
      const { actor } = yield* signedIn(AuthOrchestrationReadScope);
      const api = yield* hubApi;
      const params = yield* query;
      const updatedAt = params.get("updated");
      const environmentId = params.get("environment");
      const threadId = params.get("thread");
      return yield* answerThreads(
        yield* api.threads(
          actor,
          updatedAt && environmentId && threadId
            ? {
                updatedAt,
                environmentId: EnvironmentId.make(environmentId),
                threadId: ThreadId.make(threadId),
              }
            : null,
        ),
      );
    }),
  ),
);

const transcriptRoute = HttpRouter.add(
  "GET",
  `${HUB_ROUTE}/transcript`,
  handled(
    Effect.gen(function* () {
      const { actor } = yield* signedIn(AuthOrchestrationReadScope);
      const api = yield* hubApi;
      const params = yield* query;
      const environmentId = params.get("environment");
      const threadId = params.get("thread");
      if (!environmentId || !threadId) {
        return yield* new HubError({ reason: "invalid", message: "The request names no session." });
      }
      return yield* answerTranscript(
        yield* api.transcript(actor, EnvironmentId.make(environmentId), ThreadId.make(threadId)),
      );
    }),
  ),
);

const moveRoute = HttpRouter.add(
  "POST",
  `${HUB_ROUTE}/move`,
  handled(
    Effect.gen(function* () {
      const { actor } = yield* signedIn(AuthOrchestrationOperateScope);
      const api = yield* hubApi;
      return yield* answerMove(yield* api.move(actor, yield* body(HubMoveInput)));
    }),
  ),
);

const runnerSettingsRoute = HttpRouter.add(
  "POST",
  `${HUB_ROUTE}/runner-settings`,
  handled(
    Effect.gen(function* () {
      const { actor } = yield* signedIn(AuthOrchestrationOperateScope);
      const api = yield* hubApi;
      const input = yield* body(HubRunnerUpdateInput);
      yield* api.setTakesSessions(actor, input.environmentId, input.takesSessions);
      return HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE });
    }),
  ),
);

const pairRoute = HttpRouter.add(
  "POST",
  `${HUB_ROUTE}/pair`,
  handled(
    Effect.gen(function* () {
      const { actor, session } = yield* signedIn(AuthOrchestrationOperateScope);
      const api = yield* hubApi;
      const { environmentId, hubNamesPerson = false } = yield* body(HubPairInput);
      return yield* answerPair(
        yield* api.pair(actor, environmentId, {
          sessionId: session.sessionId,
          scopes: session.scopes,
          hubNamesPerson,
        }),
      );
    }),
  ),
);

/** A runner asks with its own token, which opens nothing else. */
const movedRoute = HttpRouter.add(
  "GET",
  `${HUB_ROUTE}/moved`,
  handled(
    Effect.gen(function* () {
      const api = yield* hubApi;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authorization = request.headers.authorization ?? "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      return yield* answerMoved({ moved: [...(yield* api.movedFor(token))] });
    }),
  ),
);

export const hubRouteLayer = Layer.mergeAll(
  overviewRoute,
  threadsRoute,
  transcriptRoute,
  moveRoute,
  runnerSettingsRoute,
  pairRoute,
  movedRoute,
);
