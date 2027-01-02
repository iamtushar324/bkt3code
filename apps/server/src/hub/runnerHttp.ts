// T3-CUSTOM(expbkt3): what a runner serves to the hub. Only a full-access link session that
// an operator or an organization admin approved is admitted: it can already run agents here.
import {
  AuthMemberClientScopes,
  clerkSubjectForUser,
  HUB_RUNNER_ROUTE,
  HubAdoptResult,
  HubChanges,
  HubEnrollment,
  HubGrantInput,
  HubMovedThreads,
  HubRunnerStatus,
  HubSignInInput,
  HubSignInResult,
  HubThreadExport,
  ThreadId,
  UserId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { ClerkDirectory } from "../auth/ClerkDirectory.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import { HubError, hubErrorStatus, hubFailure, isHubError } from "./HubError.ts";
import { HubRunner } from "./HubRunner.ts";
import { saveEnrollment } from "./movedThreads.ts";
import { BUNDLE_HEADER, bundleToHeader, MAX_ADOPT_BYTES, unpackAdopt } from "./runnerWire.ts";

const NO_STORE = { "cache-control": "no-store" };

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Whether this link may act as the hub, which reads the sessions of every person. An admin's
 * own sign-in and the codes it creates never carry `access:write`, so the role counts too.
 * It is read on each request from the cached member list, so a role change takes some minutes.
 */
export const mayActAsHub = Effect.fn("hub.mayActAsHub")(function* (
  client: Pick<EnvironmentAuth.McpClientSession, "access" | "operator" | "peerLink" | "userId">,
) {
  if (!client.peerLink || client.access !== "full-access") return false;
  if (client.userId === null || client.operator) return true;
  const directory = yield* ClerkDirectory;
  return yield* directory.isOrgAdmin(UserId.make(client.userId));
});

/** Long enough for the client to reach this runner and use it, and no longer. */
const SIGN_IN_TTL = Duration.minutes(3);

/**
 * Signs in a person the hub names, for the desktop app, which has no Clerk token to show here.
 * The hub's link can already run agents on this machine, so this gives it no new power. This
 * server's own member list still decides who may come in.
 */
export const signInForHub = Effect.fn("hub.signInForHub")(function* (input: HubSignInInput) {
  const refused = (message: string) => new HubError({ reason: "forbidden", message });
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  if (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access") {
    return yield* refused("This runner's policy does not let a hub sign people in.");
  }
  const directory = yield* ClerkDirectory;
  const members = yield* directory
    .listOrgMembers()
    .pipe(Effect.mapError(hubFailure("The runner could not read its member list.")));
  if (!members.some((member) => member.id === input.userId)) {
    return yield* refused("This person is not a member of the runner's organization.");
  }
  const scopes = AuthMemberClientScopes.filter((scope) => input.scopes.includes(scope));
  if (scopes.length === 0) return yield* refused("The client holds no access to pass on.");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const issued = yield* auth
    .createPairingLink({
      scopes,
      ttl: SIGN_IN_TTL,
      subject: clerkSubjectForUser(input.userId),
      label: "Desktop app · via the hub",
    })
    .pipe(Effect.mapError(hubFailure("The runner could not sign this person in.")));
  return { credential: issued.credential };
});

const admitHub = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const forbidden = new HubError({
    reason: "forbidden",
    message: "Only a full-access link that an administrator approved may use this.",
  });
  if (request.headers.origin !== undefined) return yield* forbidden;
  const settings = yield* ServerSettings.ServerSettingsService;
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) return yield* forbidden;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const client = yield* auth
    .authenticateMcpClient(request)
    .pipe(Effect.mapError(hubFailure("The link was not accepted.", "forbidden")));
  if (!(yield* mayActAsHub(client))) return yield* forbidden;
  return { request, linkExpiresAt: client.linkExpiresAt };
});

/** Admits the hub, runs the handler, and answers a failure with its sentence. */
const route = <E, R>(
  method: "GET" | "POST",
  name: string,
  handler: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    `${HUB_RUNNER_ROUTE}/${name}`,
    admitHub.pipe(
      Effect.flatMap(({ request, linkExpiresAt }) =>
        handler(request).pipe(
          Effect.map((response) =>
            linkExpiresAt === undefined
              ? response
              : HttpServerResponse.setHeader(
                  response,
                  LINK_EXPIRES_AT_HEADER,
                  DateTime.formatIso(linkExpiresAt),
                ),
          ),
        ),
      ),
      Effect.catch((error) =>
        isHubError(error)
          ? (error.reason === "failed"
              ? Effect.logWarning("A request of the hub failed", error)
              : Effect.void
            ).pipe(Effect.as(refusal(hubErrorStatus(error), error.message)))
          : Effect.logWarning("A request of the hub failed", error).pipe(
              Effect.as(refusal(500, "The request failed.")),
            ),
      ),
    ),
  );

const answer = <S extends Schema.Top>(schema: S) => {
  const encode = Schema.encodeEffect(Schema.toCodecJson(schema));
  return (value: S["Type"]) =>
    encode(value).pipe(
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
      Effect.mapError(hubFailure("The answer could not be written.")),
    );
};

const body = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema));
  return (request: HttpServerRequest.HttpServerRequest) =>
    request.json.pipe(
      Effect.flatMap(decode),
      Effect.mapError(hubFailure("The request is not valid.", "invalid")),
    );
};

const query = (request: HttpServerRequest.HttpServerRequest, name: string) =>
  new URLSearchParams(request.url.split("?", 2)[1] ?? "").get(name);

const threadOf = (request: HttpServerRequest.HttpServerRequest) => {
  const threadId = query(request, "thread");
  return threadId
    ? Effect.succeed(ThreadId.make(threadId))
    : Effect.fail(new HubError({ reason: "invalid", message: "The request names no session." }));
};

const done = HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE });

const answerStatus = answer(HubRunnerStatus);
const answerChanges = answer(HubChanges);
const answerThread = answer(Schema.NullOr(HubThreadExport));
const answerAdopt = answer(HubAdoptResult);
const readMoved = body(HubMovedThreads);
const readEnrollment = body(HubEnrollment);
const readGrant = body(HubGrantInput);
const readSignIn = body(HubSignInInput);
const answerSignIn = answer(HubSignInResult);

export const hubRunnerRouteLayer = Layer.mergeAll(
  route("GET", "status", () =>
    HubRunner.pipe(
      Effect.flatMap((runner) => runner.status),
      Effect.flatMap(answerStatus),
    ),
  ),
  route("GET", "changes", (request) =>
    Effect.gen(function* () {
      const after = Number(query(request, "after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) {
        return yield* new HubError({ reason: "invalid", message: "The position is not valid." });
      }
      const runner = yield* HubRunner;
      return yield* answerChanges(yield* runner.changes(after));
    }),
  ),
  route("GET", "thread", (request) =>
    Effect.gen(function* () {
      const runner = yield* HubRunner;
      return yield* answerThread(yield* runner.exportThread(yield* threadOf(request)));
    }),
  ),
  route("GET", "bundle", (request) =>
    Effect.gen(function* () {
      const runner = yield* HubRunner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hub-out-" });
      const file = path.join(directory, "code.bundle");
      const code = yield* runner.bundle(yield* threadOf(request), file);
      return HttpServerResponse.uint8Array(yield* fileSystem.readFile(file), {
        contentType: "application/x-git-bundle",
        headers: { ...NO_STORE, [BUNDLE_HEADER]: yield* bundleToHeader(code) },
      });
    }).pipe(Effect.scoped),
  ),
  route("POST", "adopt", (request) =>
    Effect.gen(function* () {
      const runner = yield* HubRunner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { input, bundle } = yield* request.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ADOPT_BYTES)),
        Effect.mapError(hubFailure("The session did not arrive whole.", "invalid")),
        Effect.flatMap((buffer) => unpackAdopt(new Uint8Array(buffer))),
      );
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hub-in-" });
      const file = path.join(directory, "code.bundle");
      if (bundle !== null) yield* fileSystem.writeFile(file, bundle);
      return yield* answerAdopt(yield* runner.adopt(input, bundle === null ? null : file));
    }).pipe(Effect.scoped),
  ),
  route("POST", "fence", (request) =>
    Effect.gen(function* () {
      const runner = yield* HubRunner;
      yield* runner.fence((yield* readMoved(request)).moved);
      return done;
    }),
  ),
  route("POST", "grant", (request) =>
    Effect.gen(function* () {
      const runner = yield* HubRunner;
      yield* runner.grant(yield* readGrant(request));
      return done;
    }),
  ),
  route("POST", "sign-in", (request) =>
    readSignIn(request).pipe(Effect.flatMap(signInForHub), Effect.flatMap(answerSignIn)),
  ),
  route("POST", "enroll", (request) =>
    readEnrollment(request).pipe(Effect.flatMap(saveEnrollment), Effect.as(done)),
  ),
);
