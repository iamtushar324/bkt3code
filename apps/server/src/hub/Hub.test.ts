// T3-CUSTOM(expbkt3): proves the saved copy, the move of a stopped runner's session, and the
// mark that keeps a returned runner from continuing it.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type HubAdoptInput,
  type HubMovedThread,
  type HubRunnerStatus,
  type HubThreadExport,
  ProviderInstanceId,
  ThreadId,
  UserId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeHub } from "./Hub.ts";
import { HubError } from "./HubError.ts";
import type { HubRunner } from "./HubRunner.ts";
import * as HubStore from "./HubStore.ts";
import { copyRunner, hashToken } from "./HubSync.ts";
import { markMovedThreads, stopMovedThread } from "./movedThreads.ts";
import { packAdopt, unpackAdopt } from "./runnerWire.ts";

const hubId = EnvironmentId.make("env-hub");
const runnerId = EnvironmentId.make("env-runner");
const threadId = ThreadId.make("thread-1");
const owner = UserId.make("user-owner");
const code = { packId: "pack-0001", branch: "work", tip: "a".repeat(40), snapshot: "b".repeat(40) };

const thread: HubThreadExport = {
  threadId,
  title: "Fix the report",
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

const server = {
  here: { environmentId: hubId, label: "Hub" },
  requestPairing: () => Effect.die("not used"),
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

    assert.deepStrictEqual(yield* hub.threads(other), []);
    assert.strictEqual((yield* hub.threads(person)).length, 1);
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
    assert.strictEqual((yield* hub.threads(person))[0]?.moveUnfinished, false);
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

it.effect("one session that cannot be read does not hold the others", () =>
  Effect.gen(function* () {
    const store = yield* HubStore.HubStore;
    yield* store.addRunner(runnerId, "Runner");
    const broken = ThreadId.make("thread-broken");
    yield* copyRunner(
      runnerId,
      0,
      runner({
        changes: () =>
          Effect.succeed({
            threadIds: [broken, threadId],
            nextAfter: 7,
            reset: false,
            more: false,
          }),
        exportThread: (id) =>
          id === broken
            ? Effect.fail(new HubError({ reason: "failed", message: "Broken." }))
            : Effect.succeed({ ...thread, codeVersion: null }),
      }),
    );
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

it.effect("marks a moved session and stops its turn", () =>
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
    let handoff: unknown;
    let runs: ReadonlyArray<unknown> = [{ id: "run-1", status: "waiting" }];
    const orchestrator = {
      getThreadShell: () => Effect.succeed({ id: threadId, deletedAt: null, handoff } as never),
      getThreadRecords: () => Effect.sync(() => ({ runs }) as never),
      dispatch: (command: { readonly type: string; readonly handoff?: unknown }) => {
        sent.push(command.type);
        if (command.type === "thread.handoff.update") handoff = command.handoff;
        else runs = [];
        return Effect.succeed({} as never);
      },
    };
    yield* markMovedThreads(orchestrator, [moved]);
    yield* markMovedThreads(orchestrator, [moved]);
    const stopping = yield* Effect.forkChild(stopMovedThread(orchestrator, moved));
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(stopping);
    assert.deepStrictEqual(sent, ["thread.handoff.update", "run.interrupt"]);
    yield* markMovedThreads(orchestrator, [{ ...moved, returned: true }]);
    assert.isNull(handoff);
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
