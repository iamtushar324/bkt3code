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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import { makeHub } from "./Hub.ts";
import { HubError } from "./HubError.ts";
import type { HubRunner } from "./HubRunner.ts";
import * as HubStore from "./HubStore.ts";
import { copyRunner, hashToken } from "./HubSync.ts";
import { markMovedThreads } from "./movedThreads.ts";
import { packAdopt, unpackAdopt } from "./runnerWire.ts";

const hubId = EnvironmentId.make("env-hub");
const runnerId = EnvironmentId.make("env-runner");
const threadId = ThreadId.make("thread-1");
const owner = UserId.make("user-owner");
const code = { branch: "work", tip: "a".repeat(40), snapshot: "b".repeat(40) };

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
  updatedAt: new Date().toISOString(),
  working: false,
  codeVersion: "turn-1",
  messages: [{ role: "user", text: "Please fix it", createdAt: "2027-01-01T00:00:00.000Z" }],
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
).pipe(
  Layer.merge(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({ environmentId: hubId, label: "Hub" } as never),
    }),
  ),
  Layer.merge(Layer.mock(PeerClientPairing.PeerClientPairing)({})),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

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

    assert.deepStrictEqual((yield* hub.overview(other)).threads, []);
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
    const hub = yield* makeHub({ local: runner({}), remote: () => runner({}) });
    const error = yield* Effect.flip(
      hub.move(
        { userId: owner, canManage: false },
        { environmentId: runnerId, threadId, targetEnvironmentId: hubId },
      ),
    );
    assert.strictEqual(error.reason, "invalid");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a retry after a lost answer uses the same move", () =>
  Effect.gen(function* () {
    yield* copyOnce();
    const ids: Array<string> = [];
    const hub = yield* makeHub({
      local: runner({
        adopt: (input) => {
          ids.push(input.handoffId);
          return ids.length === 1
            ? Effect.fail(unreachable)
            : Effect.succeed({ threadId: ThreadId.make("thread-moved") });
        },
      }),
      remote: () => runner({ status: Effect.fail(unreachable) }),
    });
    const person = { userId: owner, canManage: false };
    const move = { environmentId: runnerId, threadId, targetEnvironmentId: hubId };
    yield* Effect.flip(hub.move(person, move));
    yield* hub.move(person, move);
    assert.strictEqual(new Set(ids).size, 1);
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
    };
    const sent: Array<string> = [];
    const shell = (handoff: unknown) =>
      ({ id: threadId, deletedAt: null, activeRunId: "run-1", handoff }) as never;
    const orchestrator = (handoff: unknown) => ({
      getThreadShell: () => Effect.succeed(shell(handoff)),
      dispatch: (command: { readonly type: string }) => {
        sent.push(command.type);
        return Effect.succeed({} as never);
      },
    });
    yield* markMovedThreads(orchestrator(undefined), [moved], { interrupt: true });
    assert.deepStrictEqual(sent, ["thread.handoff.update", "run.interrupt"]);
    sent.length = 0;
    yield* markMovedThreads(
      orchestrator({ state: "departed", handoffId: moved.handoffId }),
      [moved],
      { interrupt: false },
    );
    assert.deepStrictEqual(sent, []);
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
