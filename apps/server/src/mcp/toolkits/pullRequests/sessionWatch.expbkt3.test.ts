// T3-CUSTOM(expbkt3): upstream PR watches must retain named-session access rules.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId, UserId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import { OrchestrationAccessControl } from "../../../orchestration-v2/Services/AccessControl.ts";
import { v2PullRequestThread } from "../../../../testkit/PullRequestFixtures.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { PullRequestsToolkit } from "./tools.ts";

const SELF = ThreadId.make("self");
const TARGET = ThreadId.make("target");
const ACTOR = UserId.make("user-one");
const PROJECT = ProjectId.make("project-one");

const makeHarness = Effect.fn("makeForkWatchHarness")(function* (
  principal: McpInvocationContext.McpInvocationScope["principal"],
  allowed = true,
) {
  const watches = yield* Ref.make<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly watching: boolean }>
  >([]);
  const reads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const dependencies = Layer.mergeAll(
    // McpToolAccess reads the caller and the target thread's modes before a write.
    liveThreadsLayer,
    Layer.mock(OrchestrationAccessControl)({
      actorFor: () => Option.none(),
      canAccessThread: (actor, target) =>
        Effect.succeed(actor === ACTOR && target === TARGET && allowed),
    }),
    Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeed(Option.none()) }),
    // Upstream's handlers now also take the review-guide service; watches never call it.
    Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.gen(function* () {
          yield* Ref.update(reads, (current) => [...current, id]);
          return v2PullRequestThread({
            id,
            projectId: PROJECT,
            title: "Watch target",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            pullRequests: [],
            latestUserMessageAt: null,
            createdAt: "2026-10-03T00:00:00.000Z",
            updatedAt: "2026-10-03T00:00:00.000Z",
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
          });
        }),
    }),
    Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
    Layer.mock(GitManager.GitManager)({}),
    // Upstream's handlers now also take these at construction; watches never call them.
    Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
    NodeServices.layer,
    ServerSettings.layerTest(),
    // Upstream moved the watch write into this service; the handler authorizes the target first.
    Layer.mock(PullRequestWatchService.PullRequestWatchService)({
      setWatching: ({ threadId, watching }) =>
        Ref.update(watches, (current) => [...current, { threadId, watching }]).pipe(
          Effect.as({
            host: "github.com",
            repository: "example/repository",
            number: 12,
            url: "https://github.com/example/repository/pull/12",
            watching,
            wasWatching: false,
          }),
        ),
    }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(7)),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(dependencies),
      ),
    ),
  );
  const scope: McpInvocationContext.McpInvocationScope = {
    principal,
    actorUserId: principal === "external-user" ? ACTOR : null,
    environmentId: EnvironmentId.make("environment-one"),
    requestNamespace:
      principal === "provider-session"
        ? "provider-one"
        : principal === "external-user"
          ? `external-user:${ACTOR}`
          : "external-operator",
    // Only a provider session has a thread; external principals are client callers.
    thread:
      principal === "provider-session"
        ? {
            threadId: SELF,
            providerSessionId: "provider-one",
            providerInstanceId: ProviderInstanceId.make("codex"),
          }
        : undefined,
    client:
      principal === "provider-session"
        ? undefined
        : { sessionId: principal, label: principal, access: "full-access" },
    capabilities: new Set(["pull-requests"]),
    issuedAt: 1,
  };
  const call = (
    name: "watch_pull_request" | "unwatch_pull_request",
    input: Parameters<typeof toolkit.handle<"watch_pull_request">>[1],
  ) =>
    toolkit
      .handle(name, input)
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(dependencies),
      );
  return { call, watches, reads };
});

describe.each(["watch_pull_request", "unwatch_pull_request"] as const)("%s fork access", (name) => {
  const input = { url: "https://github.com/example/repository/pull/12", threadId: TARGET };

  it.effect("applies an external user's watch to the authorized session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("external-user");
      yield* harness.call(name, input);
      expect(yield* Ref.get(harness.watches)).toEqual([
        { threadId: TARGET, watching: name === "watch_pull_request" },
      ]);
    }),
  );

  it.effect("rejects another session before an in-session agent reads or changes it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("provider-session");
      const failure = yield* harness.call(name, input).pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "PullRequestSessionTargetError" });
      expect(yield* Ref.get(harness.watches)).toEqual([]);
      expect(yield* Ref.get(harness.reads)).toEqual([]);
    }),
  );

  it.effect("rejects an external user without access before reading the session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("external-user", false);
      const failure = yield* harness.call(name, input).pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "PullRequestSessionTargetError" });
      expect(yield* Ref.get(harness.watches)).toEqual([]);
      expect(yield* Ref.get(harness.reads)).toEqual([]);
    }),
  );

  it.effect("requires an explicit target for an external operator", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("external-operator");
      const failure = yield* harness.call(name, { url: input.url }).pipe(Effect.flip);
      // A client caller has no thread of its own to fall back to.
      expect(failure).toMatchObject({ _tag: "PullRequestThreadRequiredError" });
      expect(yield* Ref.get(harness.watches)).toEqual([]);
    }),
  );
});
