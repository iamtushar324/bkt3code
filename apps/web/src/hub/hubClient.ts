// T3-CUSTOM(expbkt3): calls to the hub routes of the server this app is served by.
import {
  HUB_ROUTE,
  HubMoveResult,
  HubOverview,
  HubPairResult,
  HubTranscript,
  type EnvironmentId,
  type HubMoveInput,
  type HubRunnerUpdateInput,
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

export class HubRequestError extends Schema.TaggedError<HubRequestError>()("HubRequestError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

const decodeRefusal = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

const call = <S extends Schema.Top & { readonly DecodingServices: never }>(
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
): Promise<S["Type"]> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(request);
      if (response.status === 200) {
        return yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(schema))),
        );
      }
      const message = yield* response.json.pipe(
        Effect.flatMap(decodeRefusal),
        Effect.map((refusal) => refusal.error),
        Effect.orElseSucceed(() => `The hub answered HTTP ${response.status}.`),
      );
      return yield* new HubRequestError({ message, status: response.status });
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layer)),
  );

const url = (path: string) => resolvePrimaryEnvironmentHttpUrl(`${HUB_ROUTE}/${path}`);
const post = (path: string, body: unknown) =>
  HttpClientRequest.post(url(path)).pipe(HttpClientRequest.bodyJsonUnsafe(body));

export const readHubOverview = () => call(HttpClientRequest.get(url("overview")), HubOverview);

export const readHubTranscript = (environmentId: EnvironmentId, threadId: ThreadId) =>
  call(
    HttpClientRequest.get(
      `${url("transcript")}?environment=${encodeURIComponent(environmentId)}&thread=${encodeURIComponent(threadId)}`,
    ),
    HubTranscript,
  );

export const moveHubThread = (input: HubMoveInput) => call(post("move", input), HubMoveResult);

export const pairHubRunner = (environmentId: EnvironmentId) =>
  call(post("pair", { environmentId }), HubPairResult);

export const updateHubRunner = (input: HubRunnerUpdateInput) =>
  call(post("runner-settings", input), Schema.Struct({ ok: Schema.Boolean }));
