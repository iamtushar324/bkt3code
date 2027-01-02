// T3-CUSTOM(expbkt3): proves the saved copy, the move of a stopped runner's session, and the
// mark that keeps a returned runner from continuing it.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthSessionId,
  EnvironmentId,
  EnvironmentUserId,
  type HubAdoptInput,
  type HubMovedThread,
  type HubRunnerStatus,
  type HubThreadExport,
  PeerLinkError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  UserId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { ClerkDirectory } from "../auth/ClerkDirectory.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeHub } from "./Hub.ts";
import { HubError } from "./HubError.ts";
import type { HubRunner } from "./HubRunner.ts";
import * as HubStore from "./HubStore.ts";
import { copyRunner, hashToken } from "./HubSync.ts";
import { markMovedThreads, stopMovedThread } from "./movedThreads.ts";
import { makeRemoteRunner } from "./RemoteRunner.ts";
import { mayActAsHub, signInForHub } from "./runnerHttp.ts";
import { packAdopt, unpackAdopt } from "./runnerWire.ts";
import { applyFiles, packFiles } from "./sessionFiles.ts";

const hubId = EnvironmentId.make("env-hub");
const runnerId = EnvironmentId.make("env-runner");
const threadId = ThreadId.make("thread-1");
const owner = UserId.make("user-owner");
const code = { packId: "pack-0001", branch: "work", tip: "a".repeat(40), snapshot: "b".repeat(40) };

const thread: HubThreadExport = {
  threadId,
  title: "Fix the report",
  projectId: ProjectId.make("project-reports"),
  projectTitle: "Reports",
  repositoryKey: "github.com/acme/reports",
  ownerUserId: owner,
  memberUserIds: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  updatedAt: "1970-01-01T00:00:00.000Z",
  working: false,
  codeVersion: "turn-1",
  messages: [{ role: "user", text: "Please fix it", createdAt: "2027-01-01T00:00:00.000Z" }],
  truncated: false,
  handoff: null,
};

const status: HubRunnerStatus = {
  platform: "linux",
  arch: "arm64",
  version: "test",
  identityRequired: true,
  resources: {
    sampledAt: 1,
    cpuUtilization: 0.1,
    cpuCount: 4,
    availableMemoryBytes: 4,
    totalMemoryBytes: 8,
  },
  activeSessions: 0,
  projects: [],
};

const unreachable = new HubError({ reason: "unreachable", message: "It did not answer." });

const runner = (overrides: Partial<HubRunner["Service"]>): HubRunner["Service"] => ({
  status: Effect.succeed(status),
  changes: () => Effect.succeed({ threadIds: [threadId], nextAfter: 7, reset: false, more: false }),
  exportThread: () => Effect.succeed(thread),
  bundle: () => Effect.die("not used"),
  adopt: () => Effect.die("not used"),
  fence: () => Effect.void,
  grant: () => Effect.void,
  repositoryKeysOf: () => Effect.succeed([]),
  ...overrides,
});

const layerTest = Layer.unwrap(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return HubStore.layer(yield* fileSystem.makeTempDirectoryScoped({ prefix: "hub-test-" }));
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const layerGit = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "Hub.test",
        command: "git",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      }),
    ),
    Effect.provide(layerGit),
  );

const server = {
  here: { environmentId: hubId, label: "Hub" },
  requestPairing: () => Effect.die("not used"),
  signInAt: () => () => Effect.die("not used"),
};

const copyOnce = Effect.fn("test.copyOnce")(function* () {
  const store = yield* HubStore.HubStore;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* store.addRunner(runnerId, "Runner");
  yield* copyRunner(
    runnerId,
    0,
    runner({
      bundle: (_, outPath) =>
        fileSystem.writeFileString(outPath, "bundle").pipe(Effect.orDie, Effect.as(code)),
    }),
  );
});

it.effect("continues a stopped runner's session once, for the people it belongs to", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const store = yield* HubStore.HubStore;
    const adopted: Array<HubAdoptInput> = [];
    const hub = yield* makeHub({
      ...server,
      local: runner({
        adopt: (input, bundlePath) => {
          assert.isNotNull(bundlePath);
          adopted.push(input);
          return Effect.succeed({ threadId: ThreadId.make("thread-moved") });
        },
      }),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    const person = { userId: owner, canManage: false };
    const other = { userId: UserId.make("user-other"), canManage: true };
    const move = { environmentId: runnerId, threadId, targetEnvironmentId: hubId };

    assert.deepStrictEqual((yield* hub.threads(other, null)).threads, []);
    assert.strictEqual((yield* hub.threads(person, null)).threads.length, 1);
    assert.strictEqual((yield* Effect.flip(hub.move(other, move))).reason, "not_found");

    const moved = yield* hub.move(person, move);
    assert.deepStrictEqual(yield* hub.move(person, move), moved);
    assert.strictEqual(adopted.length, 1);
    assert.deepStrictEqual(adopted[0]?.bundle, code);
    assert.strictEqual(
      (yield* hub.transcript(person, runnerId, threadId)).thread.movedTo?.threadId,
      moved.threadId,
    );

    yield* store.setToken(runnerId, yield* hashToken("runner-token"));
    const told = yield* hub.movedFor("runner-token");
    assert.deepStrictEqual(
      told.map((item) => [item.threadId, item.targetThreadId]),
      [[threadId, moved.threadId]],
    );
    assert.strictEqual((yield* Effect.flip(hub.movedFor("guess"))).reason, "forbidden");
    // Without its link the runner can still ask at a start.
    yield* store.removeRunner(runnerId);
    assert.deepStrictEqual(yield* hub.movedFor("runner-token"), told);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("refuses to move a session whose runner answers", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const hub = yield* makeHub({
      ...server,
      local: runner({}),
      remote: () => runner({}),
    });
    const error = yield* Effect.flip(
      hub.move(
        { userId: owner, canManage: false },
        { environmentId: runnerId, threadId, targetEnvironmentId: hubId },
      ),
    );
    assert.strictEqual(error.reason, "invalid");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("holds the source while a target's answer is lost, and frees it after a refusal", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const store = yield* HubStore.HubStore;
    const ids: Array<string> = [];
    let isSourceBack = false;
    let answer: ReturnType<HubRunner["Service"]["adopt"]> = Effect.fail(unreachable);
    const hub = yield* makeHub({
      ...server,
      local: runner({
        adopt: (input) => {
          ids.push(input.handoffId);
          return answer;
        },
      }),
      remote: () =>
        runner({
          status: Effect.suspend(() =>
            isSourceBack ? Effect.succeed(status) : Effect.fail(unreachable),
          ),
        }),
    });
    const person = { userId: owner, canManage: false };
    const move = { environmentId: runnerId, threadId, targetEnvironmentId: hubId };
    yield* Effect.flip(hub.move(person, move));
    const held = yield* store.movedFrom(runnerId, "all");
    assert.deepStrictEqual(
      held.map((item) => item.returned),
      [false],
    );
    yield* store.confirmMoves(runnerId, held);

    // The source is back and held, and the same move still ends.
    isSourceBack = true;
    answer = Effect.succeed({ threadId: held[0]!.targetThreadId });
    yield* hub.settleMoves;
    assert.strictEqual(new Set(ids).size, 1);
    assert.strictEqual(ids.length, 2);
    assert.strictEqual((yield* hub.threads(person, null)).threads[0]?.moveUnfinished, false);
    assert.deepStrictEqual(yield* store.movedFrom(runnerId, "unconfirmed"), []);

    yield* store.returnMove(runnerId, ids[0]!);
    const returned = yield* store.movedFrom(runnerId, "unconfirmed");
    assert.strictEqual(returned[0]?.returned, true);
    yield* store.confirmMoves(runnerId, returned);
    assert.deepStrictEqual(yield* store.movedFrom(runnerId, "all"), []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("does not move a session that already left, or one of an unlinked runner", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    const elsewhere = EnvironmentId.make("env-elsewhere");
    const hub = yield* makeHub({
      ...server,
      local: runner({}),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    const person = { userId: owner, canManage: false };
    const move = { environmentId: runnerId, threadId, targetEnvironmentId: hubId };
    const leaving = { environmentId: elsewhere, label: "Elsewhere", threadId: null };
    yield* store.saveThread(runnerId, { ...thread, handoff: leaving });
    assert.strictEqual((yield* Effect.flip(hub.move(person, move))).reason, "invalid");
    yield* store.saveThread(runnerId, {
      ...thread,
      handoff: { ...leaving, threadId: ThreadId.make("thread-there") },
    });
    assert.strictEqual((yield* hub.move(person, move)).environmentId, elsewhere);

    yield* store.saveThread(runnerId, thread);
    yield* store.removeRunner(runnerId);
    assert.strictEqual((yield* Effect.flip(hub.move(person, move))).reason, "invalid");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("one session that is too slow to read does not hold the others", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    const broken = ThreadId.make("thread-broken");
    const source = runner({
      changes: () =>
        Effect.succeed({
          threadIds: [broken, threadId],
          nextAfter: 7,
          reset: false,
          more: false,
        }),
      exportThread: (id) =>
        id === broken ? Effect.fail(unreachable) : Effect.succeed({ ...thread, codeVersion: null }),
    });
    // It times out each time, which looks like a runner that is down and ends this copy.
    yield* Effect.flip(copyRunner(runnerId, 0, source));
    yield* copyRunner(runnerId, 7, {
      ...source,
      changes: () => Effect.succeed({ threadIds: [], nextAfter: 7, reset: false, more: false }),
    });
    assert.isNotNull(yield* store.thread(runnerId, threadId));
    assert.deepStrictEqual(yield* store.queued(runnerId), []);
    yield* TestClock.adjust("1 minute");
    assert.deepStrictEqual(yield* store.queued(runnerId), [{ threadId: broken, attempts: 1 }]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("keeps the chat when the files cannot be saved, and forgets a deleted session", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    yield* copyRunner(
      runnerId,
      0,
      runner({
        bundle: () => Effect.fail(new HubError({ reason: "code", message: "Too large." })),
      }),
    );
    const saved = yield* store.thread(runnerId, threadId);
    assert.strictEqual(saved?.saved.codeNote, "Too large.");
    assert.strictEqual((yield* store.runners)[0]?.cursor, 7);
    yield* copyRunner(runnerId, 7, runner({ exportThread: () => Effect.succeed(null) }));
    assert.isNull(yield* store.thread(runnerId, threadId));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("cancels a move whose source starts while the target is asked", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const store = yield* HubStore.HubStore;
    let isSourceBack = false;
    const hub = yield* makeHub({
      ...server,
      // The target is never asked to adopt: the stub would fail the test.
      local: runner({
        status: Effect.sync(() => {
          isSourceBack = true;
          return status;
        }),
      }),
      remote: () =>
        runner({
          status: Effect.suspend(() =>
            isSourceBack ? Effect.succeed(status) : Effect.fail(unreachable),
          ),
        }),
    });
    const error = yield* Effect.flip(
      hub.move(
        { userId: owner, canManage: false },
        { environmentId: runnerId, threadId, targetEnvironmentId: hubId },
      ),
    );
    assert.strictEqual(error.reason, "invalid");
    assert.deepStrictEqual(
      (yield* store.movedFrom(runnerId, "all")).map((item) => item.returned),
      [true],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("keeps the source held and its copy saved until the target says what it has", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    yield* store.runnerAnswered(runnerId, {
      ...status,
      projects: [{ projectId: thread.projectId, title: "Reports", repositoryKey: "the-key" }],
    });
    // Saved while its project was still cloned.
    yield* store.saveThread(runnerId, { ...thread, repositoryKey: null });
    const keys: Array<string | null> = [];
    let reason: HubError["reason"] = "unreachable";
    const hub = yield* makeHub({
      ...server,
      local: runner({
        adopt: (input) => {
          keys.push(input.thread.repositoryKey);
          return Effect.fail(new HubError({ reason, message: "No." }));
        },
      }),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    const person = { userId: owner, canManage: false };
    const move = { environmentId: runnerId, threadId, targetEnvironmentId: hubId };
    yield* Effect.flip(hub.move(person, move));

    // The link is refused now, which does not say whether the first try arrived.
    reason = "forbidden";
    yield* Effect.flip(hub.move(person, move));
    yield* TestClock.adjust("40 days");
    yield* store.removeOldThreads;
    assert.strictEqual((yield* store.move(runnerId, threadId))?.state, "pending");
    assert.isNotNull(yield* store.content(runnerId, threadId));

    reason = "no_project";
    yield* hub.settleMoves;
    assert.strictEqual((yield* store.move(runnerId, threadId))?.state, "returned");
    yield* store.removeOldThreads;
    assert.isNull(yield* store.content(runnerId, threadId));
    assert.deepStrictEqual(keys, ["the-key", "the-key", "the-key"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("shares a project that a runner got after the person connected", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    yield* store.runnerAnswered(runnerId, status);
    const grants = yield* Queue.unbounded<ReadonlyArray<string>>();
    const hub = yield* makeHub({
      ...server,
      local: runner({ repositoryKeysOf: () => Effect.succeed(["the-key"]) }),
      remote: () =>
        runner({
          grant: ({ repositoryKeys }) => Queue.offer(grants, repositoryKeys).pipe(Effect.asVoid),
        }),
    });
    const person = { userId: owner, canManage: false };
    yield* hub.overview(person);
    yield* store.runnerAnswered(runnerId, {
      ...status,
      projects: [{ projectId: thread.projectId, title: "Reports", repositoryKey: "the-key" }],
    });
    yield* hub.overview(person);
    assert.deepStrictEqual(yield* Queue.take(grants), ["the-key"]);
    assert.strictEqual(yield* Queue.size(grants), 0);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists the saved sessions page by page, also when their times are equal", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    const ids = ["thread-1", "thread-2", "thread-3"].map((id) => ThreadId.make(id));
    for (const id of ids) yield* store.saveThread(runnerId, { ...thread, threadId: id });
    const listed: Array<ThreadId> = [];
    let last: HubStore.HubThreadPosition | null = null;
    for (const _ of ids) {
      const page: ReadonlyArray<HubStore.StoredThread> = yield* store.threadsOf(owner, 1, last);
      last = page[0]!.saved;
      listed.push(last.threadId);
    }
    assert.deepStrictEqual(listed.toSorted(), ids);
    assert.deepStrictEqual(yield* store.threadsOf(owner, 1, last), []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("holds no source for a copy that was removed while the target was asked", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const store = yield* HubStore.HubStore;
    const hub = yield* makeHub({
      ...server,
      local: runner({
        status: store.removeThread(runnerId, threadId).pipe(Effect.as(status)),
      }),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    const error = yield* Effect.flip(
      hub.move(
        { userId: owner, canManage: false },
        { environmentId: runnerId, threadId, targetEnvironmentId: hubId },
      ),
    );
    assert.strictEqual(error.reason, "not_found");
    assert.deepStrictEqual(yield* store.movedFrom(runnerId, "all"), []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("brings committed, staged and new files through the saved copy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* HubStore.HubStore;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hub-files-" });
    const origin = path.join(root, "origin.git");
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    const write = (name: string, text: string) =>
      fileSystem.writeFileString(path.join(source, name), text);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    yield* git(root, ["clone", "--quiet", origin, source]);
    yield* write("app.txt", "one");
    yield* git(source, ["add", "."]);
    yield* git(source, ["commit", "--quiet", "-m", "start"]);
    yield* git(source, ["push", "--quiet", "origin", "HEAD:main"]);
    yield* git(root, ["clone", "--quiet", origin, target]);
    yield* git(source, ["checkout", "--quiet", "-b", "work"]);
    yield* write("app.txt", "two");
    yield* git(source, ["commit", "--quiet", "-am", "not pushed"]);
    yield* write("staged.txt", "staged");
    yield* git(source, ["add", "staged.txt"]);
    yield* write("new.txt", "new");

    yield* store.addRunner(runnerId, "Runner");
    yield* copyRunner(
      runnerId,
      0,
      runner({
        bundle: (_, outPath) => packFiles(source, outPath).pipe(Effect.provide(layerGit)),
      }),
    );
    const worktreePath = path.join(root, "moved");
    const hub = yield* makeHub({
      ...server,
      local: runner({
        adopt: (input, bundlePath) =>
          applyFiles(input.bundle!, {
            repoRoot: target,
            worktreePath,
            bundlePath: bundlePath!,
          }).pipe(Effect.as({ threadId: ThreadId.make("thread-moved") }), Effect.provide(layerGit)),
      }),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    yield* hub.move(
      { userId: owner, canManage: false },
      { environmentId: runnerId, threadId, targetEnvironmentId: hubId },
    );
    const read = (name: string) => fileSystem.readFileString(path.join(worktreePath, name));
    assert.deepStrictEqual(
      [yield* read("app.txt"), yield* read("staged.txt"), yield* read("new.txt")],
      ["two", "staged", "new"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("marks a moved session and stops its turn and the agents below it", () =>
  Effect.gen(function* () {
    const moved: HubMovedThread = {
      threadId,
      handoffId: "handoff-1",
      targetEnvironmentId: hubId,
      targetLabel: "Hub",
      targetThreadId: ThreadId.make("thread-moved"),
      returned: false,
    };
    const sent: Array<string> = [];
    const handoffs = new Map<string, unknown>();
    const child = ThreadId.make("thread-child");
    const runsOf = new Map<string, ReadonlyArray<unknown>>([
      [threadId, [{ id: "run-1", status: "waiting" }]],
      [child, [{ id: "run-2", status: "failed" }]],
    ]);
    // The agent below waits for its usage limit to end, and would then go on.
    let isRetryArmed = true;
    const orchestrator = {
      getThreadShell: (id: string) =>
        Effect.succeed({ id, deletedAt: null, handoff: handoffs.get(id) } as never),
      getThreadRecords: (id: string) =>
        Effect.sync(
          () =>
            ({
              thread: { limitRecovery: { autoResume: id === child && isRetryArmed } },
              runs: runsOf.get(id),
              providerThreads: [],
              turnItems: [],
            }) as never,
        ),
      listAppOwnedChildThreadIds: (id: string) => Effect.succeed(id === threadId ? [child] : []),
      dispatch: (command: {
        readonly type: string;
        readonly threadId?: string;
        readonly handoff?: unknown;
      }) => {
        sent.push(command.type);
        if (command.type === "thread.handoff.update")
          handoffs.set(command.threadId ?? "", command.handoff);
        // A stop ends the agents below the session, but not a turn that waits.
        else if (command.type === "thread.stop") isRetryArmed = false;
        else runsOf.set(threadId, []);
        return Effect.succeed({} as never);
      },
    };
    yield* markMovedThreads(orchestrator, [moved]);
    yield* markMovedThreads(orchestrator, [moved]);
    // Marked before anything resumes at a start, the agent with the retry too.
    assert.deepStrictEqual([...handoffs.keys()], [threadId, child]);
    const stopping = yield* Effect.forkChild(stopMovedThread(orchestrator, moved));
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(stopping);
    assert.deepStrictEqual(sent, [
      "thread.handoff.update",
      "thread.handoff.update",
      "thread.stop",
      "run.interrupt",
    ]);
    yield* markMovedThreads(orchestrator, [{ ...moved, returned: true }]);
    assert.deepStrictEqual([...handoffs.values()], [null, null]);
  }),
);

it.effect("takes only silence, not a wrong answer, for a runner that is down", () =>
  Effect.gen(function* () {
    const reasonAt = (
      answer: number | null,
      {
        linkAfter = "kept",
        resolves = false,
        of = "status",
      }: {
        readonly linkAfter?: "kept" | "removed" | "expired";
        readonly resolves?: boolean;
        readonly of?: "status" | "adopt";
      } = {},
    ) => {
      let isAsked = false;
      const adopted = { sourceEnvironmentId: hubId, handoffId: "handoff-1", thread, bundle: null };
      return makeRemoteRunner.pipe(
        Effect.flatMap((remote) => {
          const runner = remote(runnerId);
          const asked =
            of === "adopt"
              ? Effect.asVoid(runner.adopt(adopted, null))
              : Effect.asVoid(runner.status);
          return Effect.flip(asked);
        }),
        Effect.map((error) => error.reason),
        // A link reports each of these the same way.
        Effect.provideService(PeerLinks.PeerLinks, {
          get: () =>
            Effect.sync(() =>
              isAsked && linkAfter === "removed"
                ? Option.none()
                : Option.some({
                    urls: ["https://runner.test"],
                    expiresAt: DateTime.makeUnsafe(
                      isAsked && linkAfter === "expired" ? 0 : 1_000_000,
                    ),
                  }),
            ),
          resolve: () =>
            resolves
              ? Effect.succeed({
                  url: "https://runner.test",
                  token: "token",
                  link: { label: "Runner" },
                })
              : Effect.fail(new PeerLinkError({ reason: "unreachable", message: "No answer." })),
        } as never),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            isAsked = true;
            return answer === null
              ? Effect.never
              : Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: answer })),
                );
          }),
        ),
        Effect.provide(NodeServices.layer),
      );
    };
    assert.strictEqual(yield* reasonAt(401), "failed");
    assert.strictEqual(yield* reasonAt(200), "failed");
    assert.strictEqual(yield* reasonAt(502), "unreachable");
    assert.strictEqual(yield* reasonAt(503, { resolves: true }), "unreachable");
    // The link ended while the runner was asked.
    assert.strictEqual(yield* reasonAt(502, { linkAfter: "removed" }), "forbidden");
    for (const linkAfter of ["removed", "expired"] as const) {
      assert.strictEqual(yield* reasonAt(503, { linkAfter, resolves: true }), "forbidden");
      // The target can have the session already, so a move must not take this as a refusal.
      assert.strictEqual(
        yield* reasonAt(503, { linkAfter, resolves: true, of: "adopt" }),
        "unreachable",
      );
    }
    const silent = yield* Effect.forkChild(reasonAt(null));
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(silent), "unreachable");
  }),
);

it.effect("carries a session and its files in one body", () =>
  Effect.gen(function* () {
    const input: HubAdoptInput = {
      sourceEnvironmentId: runnerId,
      handoffId: "handoff-1",
      thread,
      bundle: code,
    };
    const body = yield* packAdopt(input, new Uint8Array([1, 2, 3]));
    const read = yield* unpackAdopt(body);
    assert.deepStrictEqual(read.input, input);
    assert.deepStrictEqual([...(read.bundle ?? [])], [1, 2, 3]);
    assert.strictEqual((yield* Effect.flip(unpackAdopt(body.subarray(0, 9)))).reason, "invalid");
  }),
);

it.effect("admits a link only when its approver is an operator or an organization admin", () =>
  Effect.gen(function* () {
    const link = { peerLink: true, access: "full-access", operator: false } as const;
    assert.isTrue(yield* mayActAsHub({ ...link, userId: EnvironmentUserId.make("user-admin") }));
    assert.isTrue(
      yield* mayActAsHub({ ...link, userId: EnvironmentUserId.make(owner), operator: true }),
    );
    assert.isFalse(yield* mayActAsHub({ ...link, userId: EnvironmentUserId.make(owner) }));
    const admin = { ...link, userId: EnvironmentUserId.make("user-admin") };
    assert.isFalse(yield* mayActAsHub({ ...admin, access: "read-only" }));
    assert.isFalse(yield* mayActAsHub({ ...admin, peerLink: false }));
  }).pipe(
    Effect.provideService(ClerkDirectory, {
      isOrgAdmin: (userId: UserId) => Effect.succeed(userId === "user-admin"),
    } as never),
  ),
);

it.effect("names a person without a Clerk token to a runner that asks people to sign in", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    yield* store.runnerAnswered(runnerId, status);
    const named: Array<unknown> = [];
    const hub = yield* makeHub({
      ...server,
      local: runner({}),
      remote: () => runner({}),
      signInAt: () => (input) => {
        named.push(input);
        return Effect.succeed({
          credential: "code",
          urls: ["http://10.0.0.1:1", "https://runner.example.com"],
        });
      },
    });
    const paired = yield* hub.pair({ userId: owner, canManage: false }, runnerId, {
      sessionId: AuthSessionId.make("session-1"),
      scopes: ["orchestration:read"],
      hubNamesPerson: true,
    });
    assert.deepStrictEqual(named, [{ userId: owner, scopes: ["orchestration:read"] }]);
    assert.strictEqual(paired.httpBaseUrl, "https://runner.example.com");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("signs in only a member of the runner's own organization, with no extra access", () =>
  Effect.gen(function* () {
    const issued: Array<unknown> = [];
    const signIn = (userId: string) =>
      signInForHub({
        userId: UserId.make(userId),
        scopes: ["orchestration:read", "access:write"],
      }).pipe(
        Effect.provideService(ClerkDirectory, {
          listOrgMembers: () => Effect.succeed([{ id: owner }]),
        } as never),
        Effect.provideService(ServerSettingsService, {} as never),
        Effect.provideService(EnvironmentAuth, {
          createPairingLink: (input: { readonly scopes: unknown; readonly subject: unknown }) => {
            issued.push([input.subject, input.scopes]);
            return Effect.succeed({ credential: "code" });
          },
        } as never),
      );
    assert.strictEqual((yield* Effect.flip(signIn("user-stranger"))).reason, "forbidden");
    assert.deepStrictEqual(yield* signIn(owner), { credential: "code" });
    assert.deepStrictEqual(issued, [[`clerk:${owner}`, ["orchestration:read"]]]);
  }),
);
