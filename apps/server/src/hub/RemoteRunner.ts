// T3-CUSTOM(expbkt3): a linked runner, called over its link with the same interface as this server.
import {
  type EnvironmentId,
  HUB_RUNNER_ROUTE,
  HubAdoptResult,
  HubChanges,
  type HubEnrollment,
  HubRunnerStatus,
  type HubSignInInput,
  HubSignInResult,
  HubThreadExport,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { HubError, hubFailure } from "./HubError.ts";
import type { HubRunnerApi } from "./HubRunner.ts";
import { BUNDLE_HEADER, bundleFromHeader, packAdopt } from "./runnerWire.ts";

const READ_TIMEOUT = Duration.seconds(30);
/** Git packs, sends and checks out a repository's work. */
const CODE_TIMEOUT = Duration.minutes(5);

const REASONS: Readonly<Record<number, HubError["reason"]>> = {
  400: "invalid",
  401: "forbidden",
  403: "forbidden",
  404: "not_found",
  409: "no_project",
  422: "code",
};
/** What a proxy or a tunnel in front of a runner that is down answers. */
const DOWN_STATUSES = new Set([502, 503, 504, 521, 522, 523, 530]);
const PROBE_TIMEOUT = Duration.seconds(5);

const decodeRefusal = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

export interface RemoteRunner extends HubRunnerApi {
  readonly enroll: (input: HubEnrollment) => Effect.Effect<void, HubError>;
  /** A one-time credential that signs this person in there, and where to use it. */
  readonly signIn: (
    input: HubSignInInput,
  ) => Effect.Effect<
    { readonly credential: string; readonly urls: ReadonlyArray<string> },
    HubError
  >;
}

/** Each call resolves the link again, so a runner that came back at another address answers. */
export const makeRemoteRunner = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;

  const linkedUrls = Effect.fn("RemoteRunner.linkedUrls")(function* (environmentId: EnvironmentId) {
    const link = Option.flatten(yield* links.get(environmentId).pipe(Effect.option));
    if (
      Option.isNone(link) ||
      link.value.urls.length === 0 ||
      DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)
    ) {
      return yield* new HubError({
        reason: "forbidden",
        message: "The runner is no longer linked.",
      });
    }
    return link.value.urls;
  });

  /** A link counts any wrong answer as silence. A server that answers is not a stopped one. */
  const answersOtherwise = Effect.fn("RemoteRunner.answersOtherwise")(function* (
    environmentId: EnvironmentId,
  ) {
    const urls = yield* linkedUrls(environmentId);
    const answers = yield* Effect.forEach(
      urls,
      (url) =>
        httpClient.execute(HttpClientRequest.get(`${url}/.well-known/t3/environment`)).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(PROBE_TIMEOUT),
          Effect.map((response) => !DOWN_STATUSES.has(response.status)),
          Effect.catch((error) =>
            Effect.succeed(PeerLinks.certificateErrorCode(error) !== undefined),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return answers.includes(true);
  });

  return (environmentId: EnvironmentId): RemoteRunner => {
    const call = Effect.fn("RemoteRunner.call")(function* (
      request: (url: string) => HttpClientRequest.HttpClientRequest,
      timeout: Duration.Duration,
    ) {
      const resolved = yield* links.resolve(environmentId).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // Only silence counts as a runner that is down; an ended link does not.
            if (error.reason !== "unreachable") {
              return yield* new HubError({ reason: "forbidden", message: error.message });
            }
            if (yield* answersOtherwise(environmentId)) {
              return yield* new HubError({
                reason: "failed",
                message: "The runner's address answers, but not as this runner. Check its link.",
              });
            }
            return yield* new HubError({ reason: "unreachable", message: error.message });
          }),
        ),
      );
      const response = yield* httpClient
        .execute(
          request(`${resolved.url}${HUB_RUNNER_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
          ),
        )
        .pipe(
          // The token goes only to the address the link checked.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(timeout),
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- the request error holds the link's token
              new HubError({
                reason: "unreachable",
                message: `${resolved.link.label} did not answer.`,
              }),
          ),
        );
      if (response.status === 200) {
        // The runner renews the link each time it is used, and says when it now ends.
        const renewed = Option.flatMap(
          Option.fromNullishOr(response.headers[LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        );
        if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);
        return response;
      }
      const message = yield* response.json.pipe(
        Effect.flatMap(decodeRefusal),
        Effect.map((refusal) => refusal.error),
        Effect.orElseSucceed(
          () => `${resolved.link.label} answered HTTP ${response.status}. Check its version.`,
        ),
      );
      const reason = DOWN_STATUSES.has(response.status)
        ? "unreachable"
        : (REASONS[response.status] ?? "failed");
      return yield* new HubError({ reason, message });
    });

    const read = <S extends Schema.Top>(schema: S) => {
      const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema));
      return (response: HttpClientResponse.HttpClientResponse) =>
        response.json.pipe(
          Effect.flatMap(decode),
          Effect.timeout(CODE_TIMEOUT),
          Effect.mapError(hubFailure("The runner's answer could not be read.")),
        );
    };
    const get = <S extends Schema.Top>(path: string, schema: S) =>
      call((url) => HttpClientRequest.get(`${url}/${path}`), READ_TIMEOUT).pipe(
        Effect.flatMap(read(schema)),
      );
    const send = (path: string, value: unknown) =>
      call(
        (url) =>
          HttpClientRequest.post(`${url}/${path}`).pipe(
            HttpClientRequest.setBody(HttpBody.text(JSON.stringify(value), "application/json")),
          ),
        READ_TIMEOUT,
      );
    const post = (path: string, value: unknown) => send(path, value).pipe(Effect.asVoid);

    return {
      status: get("status", HubRunnerStatus).pipe(
        // Without its link the hub can no longer stop the runner, so silence is not enough then.
        // Only here: an `adopt` without an answer must stay open, also when the link is gone.
        Effect.catchIf(
          (error) => error.reason === "unreachable",
          (error) => linkedUrls(environmentId).pipe(Effect.andThen(Effect.fail(error))),
        ),
      ),
      changes: (after) => get(`changes?after=${after}`, HubChanges),
      exportThread: (threadId) =>
        get(`thread?thread=${encodeURIComponent(threadId)}`, Schema.NullOr(HubThreadExport)),
      bundle: Effect.fn("RemoteRunner.bundle")(function* (threadId, outPath) {
        const response = yield* call(
          (url) => HttpClientRequest.get(`${url}/bundle?thread=${encodeURIComponent(threadId)}`),
          CODE_TIMEOUT,
        );
        const code = yield* bundleFromHeader(response.headers[BUNDLE_HEADER]);
        const bytes = yield* response.arrayBuffer.pipe(
          Effect.timeout(CODE_TIMEOUT),
          Effect.mapError(hubFailure("The files did not arrive whole.", "unreachable")),
        );
        yield* fileSystem
          .writeFile(outPath, new Uint8Array(bytes), { mode: 0o600 })
          .pipe(Effect.mapError(hubFailure("The files could not be saved.")));
        return code;
      }),
      adopt: Effect.fn("RemoteRunner.adopt")(function* (input, bundlePath) {
        const bundle =
          bundlePath === null
            ? null
            : yield* fileSystem
                .readFile(bundlePath)
                .pipe(Effect.mapError(hubFailure("The saved files could not be read.", "invalid")));
        const packed = yield* packAdopt(input, bundle);
        return yield* call(
          (url) =>
            HttpClientRequest.post(`${url}/adopt`).pipe(
              HttpClientRequest.setBody(HttpBody.uint8Array(packed, "application/octet-stream")),
            ),
          CODE_TIMEOUT,
        ).pipe(Effect.flatMap(read(HubAdoptResult)));
      }),
      fence: (moved) => post("fence", { moved }),
      grant: (input) => post("grant", input),
      enroll: (input) => post("enroll", input),
      signIn: Effect.fn("RemoteRunner.signIn")(function* (input) {
        const urls = yield* linkedUrls(environmentId);
        const { credential } = yield* send("sign-in", input).pipe(
          Effect.flatMap(read(HubSignInResult)),
        );
        return { credential, urls };
      }),
    };
  };
});
