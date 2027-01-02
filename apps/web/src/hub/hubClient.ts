// T3-CUSTOM(expbkt3): calls to the hub routes of the server this app is served by.
import {
  HUB_ROUTE,
  HubMoveResult,
  HubOverview,
  HubPairResult,
  HubSavedThreads,
  HubTranscript,
  type EnvironmentId,
  type HubMoveInput,
  type HubRunnerUpdateInput,
  type HubSavedThread,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";

/** The last answer of the hub; null until it answered, or when this server is not a hub. */
export const hubOverviewAtom = Atom.make<HubOverview | null>(null).pipe(Atom.keepAlive);

/** Whether this server is a hub; null until it said so. */
export const isHubAtom = Atom.make<boolean | null>(null).pipe(Atom.keepAlive);

export class HubRequestError extends Schema.TaggedError<HubRequestError>()("HubRequestError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

export const isHubRequestError = Schema.is(HubRequestError);

const decodeRefusal = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

const decodeOverview = Schema.decodeUnknownEffect(Schema.toCodecJson(HubOverview));
const decodeThreads = Schema.decodeUnknownEffect(Schema.toCodecJson(HubSavedThreads));
const decodeTranscript = Schema.decodeUnknownEffect(Schema.toCodecJson(HubTranscript));
const decodeMove = Schema.decodeUnknownEffect(Schema.toCodecJson(HubMoveResult));
const decodePair = Schema.decodeUnknownEffect(Schema.toCodecJson(HubPairResult));
const decodeDone = Schema.decodeUnknownEffect(Schema.Struct({ ok: Schema.Boolean }));

const ask = Effect.fn("hub.ask")(function* <A, E>(
  request: HttpClientRequest.HttpClientRequest,
  decode: (body: unknown) => Effect.Effect<A, E>,
) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(request);
  if (response.status === 200) {
    return yield* response.json.pipe(Effect.flatMap(decode));
  }
  const message = yield* response.json.pipe(
    Effect.flatMap(decodeRefusal),
    Effect.map((refusal) => refusal.error),
    Effect.orElseSucceed(() => `The hub answered HTTP ${response.status}.`),
  );
  return yield* new HubRequestError({ message, status: response.status });
});

const call = <A, E>(
  request: HttpClientRequest.HttpClientRequest,
  decode: (body: unknown) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(ask(request, decode).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layer)));

const url = (path: string) => resolvePrimaryEnvironmentHttpUrl(`${HUB_ROUTE}/${path}`);
const post = (path: string, body: unknown) =>
  HttpClientRequest.post(url(path)).pipe(HttpClientRequest.bodyJsonUnsafe(body));

export const readHubOverview = () => call(HttpClientRequest.get(url("overview")), decodeOverview);

const threadsAfter = (last: HubSavedThread | null) =>
  ask(
    HttpClientRequest.get(
      last === null
        ? url("threads")
        : `${url("threads")}?updated=${encodeURIComponent(last.updatedAt)}&environment=${encodeURIComponent(last.environmentId)}&thread=${encodeURIComponent(last.threadId)}`,
    ),
    decodeThreads,
  ).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layer));

/**
 * The newest saved sessions and whom they belong to. Read only while something shows them,
 * again with each answer of the hub; older pages are read once, when a person asks.
 */
export const hubThreadsAtom = Atom.make((get) => {
  const overview = get(hubOverviewAtom);
  return overview === null
    ? Effect.succeed(null)
    : threadsAfter(null).pipe(Effect.map((page) => ({ ...page, userId: overview.userId })));
});

export const readOlderHubThreads = (last: HubSavedThread) => Effect.runPromise(threadsAfter(last));

export const readHubTranscript = (environmentId: EnvironmentId, threadId: ThreadId) =>
  call(
    HttpClientRequest.get(
      `${url("transcript")}?environment=${encodeURIComponent(environmentId)}&thread=${encodeURIComponent(threadId)}`,
    ),
    decodeTranscript,
  );

export const moveHubThread = (input: HubMoveInput) => call(post("move", input), decodeMove);

export const pairHubRunner = (environmentId: EnvironmentId) =>
  call(post("pair", { environmentId }), decodePair);

export const updateHubRunner = (input: HubRunnerUpdateInput) =>
  call(post("runner-settings", input), decodeDone);
