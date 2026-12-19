// T3-CUSTOM(expbkt3): a scheduled task's BK options (migration 1052): who a run
// acts for, the tags of the session it starts, quiet, run-once, and pausing
// when its session is gone.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  UserId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { CurrentOrchestrationActorUserId } from "../orchestration-v2/forkActor.expbkt3.ts";
import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import {
  asScheduledTaskOwner,
  ownerSignature,
  readScheduledTaskForkOptions,
  scheduledTaskOwner,
  writeScheduledTaskForkOptions,
} from "./scheduledTaskForkOptions.expbkt3.ts";

const projectId = ProjectId.make("project:scheduled-fork-options");
const owner = UserId.make("user:owner");
const teammate = UserId.make("user:teammate");
const starter = UserId.make("user:starter");
const launchedThreadId = ThreadId.make("thread:launched");
const boundThreadId = ThreadId.make("thread:bound");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

// A live thread in the task's project, so upstream's destination check accepts the binding.
const projectThreadShell = () =>
  Effect.succeed({ projectId, archivedAt: null, deletedAt: null } as never);

const baseTask = {
  title: "Check the build",
  prompt: "Check the nightly build.",
  enabled: true,
  schedule: { type: "interval" as const, everyMs: 3_600_000 },
  projectId,
  workspaceStrategy: { type: "root" as const },
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
};

it.effect("tags new sessions, snoozes quiet ones, keeps the model and pauses after one run", () =>
  Effect.gen(function* () {
    const launches: Array<{
      readonly input: ThreadLaunchService.ThreadLaunchInput;
      readonly actor: UserId | null;
    }> = [];
    const sends: Array<{
      readonly input: ThreadManagementService.ThreadManagementSendInput;
      readonly actor: UserId | null;
    }> = [];
    const commands: Array<OrchestrationV2ServerCommand> = [];
    let boundArchived = false;
    const services = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                launches.push({ input, actor: yield* CurrentOrchestrationActorUserId });
                return {
                  threadId: launchedThreadId,
                  resumed: false,
                } as unknown as ThreadLaunchService.ThreadLaunchResult;
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: projectThreadShell,
            sendToThread: (input) =>
              Effect.gen(function* () {
                sends.push({ input, actor: yield* CurrentOrchestrationActorUserId });
                if (boundArchived) {
                  return yield* new ThreadManagementService.ThreadManagementThreadArchivedError({
                    threadId: input.threadId,
                  });
                }
                return {} as ThreadManagementService.ThreadManagementSendResult;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length } as unknown as OrchestratorV2DispatchResult;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;

      // A task that starts a new session on each run.
      const { task: fresh } = yield* scheduled.upsert({ ...baseTask, threadId: null });
      yield* writeScheduledTaskForkOptions(sql, fresh.id, {
        ownerUserId: owner,
        signed: ownerSignature(fresh),
        memberUserIds: [teammate],
        priority: 2,
        quiet: true,
        runOnce: true,
      });
      // A manual run acts for whoever started it; the session still lists the owner.
      const { task: afterRun } = yield* scheduled
        .runNow({ id: fresh.id })
        .pipe(Effect.provideService(CurrentOrchestrationActorUserId, starter));
      expect(launches).toHaveLength(1);
      expect(launches[0]?.actor).toBe(starter);
      expect(launches[0]?.input).toMatchObject({
        ownerUserId: owner,
        memberUserIds: [teammate],
        priority: 2,
      });
      // The message says a schedule sent it, though it carries the owner's name.
      expect(launches[0]?.input.initialMessage?.text).toMatch(
        /^\[Scheduled prompt "Check the build" .*not typed by a person.*\]\n\nCheck the nightly build\.$/s,
      );
      // Quiet: the new session is snoozed; run-once: the task pauses.
      expect(commands).toEqual([
        expect.objectContaining({ type: "thread.snooze", threadId: launchedThreadId }),
      ]);
      expect(afterRun).toMatchObject({
        enabled: false,
        nextRunAt: null,
        lastRunStatus: "succeeded",
      });

      // A task that sends into a session keeps that session's model.
      const { task: bound } = yield* scheduled.upsert({ ...baseTask, threadId: boundThreadId });
      yield* writeScheduledTaskForkOptions(sql, bound.id, {
        ownerUserId: owner,
        signed: ownerSignature(bound),
        keepThreadModel: true,
      });
      yield* scheduled.runNow({ id: bound.id });
      expect(sends).toHaveLength(1);
      expect(sends[0]?.actor).toBeNull();
      // Without ifBusy the run follows the task's sendMode, which defaults to queue.
      expect(sends[0]?.input).toMatchObject({ mode: "queue" });
      expect("steerWhenSupported" in (sends[0]?.input ?? {})).toBe(false);
      expect("modelSelection" in (sends[0]?.input ?? {})).toBe(false);
      const { tasks: stillRunning } = yield* scheduled.list();
      expect(stillRunning.find((task) => task.id === bound.id)?.enabled).toBe(true);

      // Its session is archived: the run fails and the task pauses itself.
      boundArchived = true;
      const { task: paused } = yield* scheduled.runNow({ id: bound.id });
      expect(paused).toMatchObject({ enabled: false, nextRunAt: null, lastRunStatus: "failed" });
      expect(paused.lastRunError).toContain("archived");

      // Deleting a task deletes its options.
      yield* scheduled.delete({ id: bound.id });
      expect(yield* readScheduledTaskForkOptions(sql, bound.id)).toEqual({});
      yield* writeScheduledTaskForkOptions(sql, bound.id, { ownerUserId: owner });
      expect(yield* readScheduledTaskForkOptions(sql, bound.id)).toEqual({});
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows sendMode without ifBusy; ifBusy picks steer or queue", () =>
  Effect.gen(function* () {
    const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    const services = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: projectThreadShell,
            sendToThread: (input) =>
              Effect.sync(() => {
                sends.push(input);
                return {} as ThreadManagementService.ThreadManagementSendResult;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* scheduled.upsert({ ...baseTask, threadId: boundThreadId });

      // No options: upstream's sendMode (queue by default), and the prompt goes out unchanged.
      yield* scheduled.runNow({ id: task.id });
      expect(sends[0]).toMatchObject({ mode: "queue", text: "Check the nightly build." });
      expect("steerWhenSupported" in (sends[0] ?? {})).toBe(false);

      // ifBusy steer (as t3_schedule and schedule_task store it) sends with upstream's auto mode.
      yield* writeScheduledTaskForkOptions(sql, task.id, { ifBusy: "steer" });
      yield* scheduled.runNow({ id: task.id });
      expect(sends[1]).toMatchObject({ mode: "auto", text: "Check the nightly build." });

      // ifBusy queue wins over a task saved with sendMode auto, and changes only the delivery.
      yield* scheduled.upsert({
        ...baseTask,
        id: task.id,
        threadId: boundThreadId,
        sendMode: "auto",
      });
      yield* writeScheduledTaskForkOptions(sql, task.id, { ifBusy: "queue" });
      const { task: queued } = yield* scheduled.runNow({ id: task.id });
      expect(sends[2]).toMatchObject({ mode: "queue", text: "Check the nightly build." });
      expect(queued).toMatchObject({ enabled: true, lastRunStatus: "succeeded" });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task without options runs as nobody, as upstream's do", () =>
  Effect.gen(function* () {
    const actors: Array<UserId | null> = [];
    const services = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                actors.push(yield* CurrentOrchestrationActorUserId);
                expect("ownerUserId" in input).toBe(false);
                expect(input.initialMessage?.text).toBe("Check the nightly build.");
                return {
                  threadId: launchedThreadId,
                  resumed: false,
                } as unknown as ThreadLaunchService.ThreadLaunchResult;
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: projectThreadShell,
            sendToThread: (input) =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementThreadArchivedError({
                  threadId: input.threadId,
                }),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* scheduled.upsert({ ...baseTask, threadId: null });
      const { task: afterRun } = yield* scheduled.runNow({ id: task.id });
      expect(actors).toEqual([null]);
      expect(afterRun.enabled).toBe(true);
      expect(afterRun.nextRunAt).not.toBeNull();
      // Its session archived, an app-made task fails each run but stays on.
      const { task: bound } = yield* scheduled.upsert({ ...baseTask, threadId: boundThreadId });
      const { task: failed } = yield* scheduled.runNow({ id: bound.id });
      expect(failed).toMatchObject({ enabled: true, lastRunStatus: "failed" });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a watch waits without counting runs, then sends one note and ends", () =>
  Effect.gen(function* () {
    const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    const watchedThreadId = ThreadId.make("mcp:11111111-2222-3333-4444-555555555555");
    let watched: Record<string, unknown> = {
      id: watchedThreadId,
      title: "Child work",
      status: "running",
      activityRunStatus: null,
      activeRunId: "run-1",
      pendingRuntimeRequest: null,
      hasPendingAsyncUserInput: false,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      latestRunCompletedAt: null,
      archivedAt: null,
      deletedAt: null,
    };
    const services = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              threadId === watchedThreadId
                ? Effect.succeed(watched as unknown as OrchestrationV2ThreadShell)
                : projectThreadShell(),
            sendToThread: (input) =>
              Effect.sync(() => {
                sends.push(input);
                return {} as ThreadManagementService.ThreadManagementSendResult;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* scheduled.upsert({
        ...baseTask,
        prompt: "Merge it next.",
        schedule: { type: "interval", everyMs: 60_000 },
        threadId: boundThreadId,
      });
      yield* writeScheduledTaskForkOptions(sql, task.id, {
        ownerUserId: owner,
        signed: ownerSignature(task),
        keepThreadModel: true,
        runOnce: true,
        watch: { threadId: watchedThreadId, until: [], since: "2026-10-11T12:00:00.000Z" },
      });

      // The watched session still works: nothing is sent and no run counts.
      const { task: waiting } = yield* scheduled.runNow({ id: task.id });
      expect(sends).toHaveLength(0);
      expect(waiting).toMatchObject({ enabled: true, runCount: 0, lastRunStatus: "never" });

      // It finished after the watch began: one note, then the watch ends.
      watched = {
        ...watched,
        status: "completed",
        activeRunId: null,
        latestRunCompletedAt: DateTime.makeUnsafe("2026-10-11T12:05:00.000Z"),
      };
      const { task: fired } = yield* scheduled.runNow({ id: task.id });
      expect(sends).toHaveLength(1);
      expect(sends[0]?.text).toContain('session `11111111` "Child work" finished its turn.');
      expect(sends[0]?.text.endsWith("\n\nMerge it next.")).toBe(true);
      expect(fired).toMatchObject({ enabled: false, nextRunAt: null, runCount: 1 });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run acts for the owner only while the task holds what the owner saved", () =>
  Effect.gen(function* () {
    const task = { ...baseTask, threadId: boundThreadId };
    const options = { ownerUserId: owner, signed: ownerSignature(task) };
    expect(scheduledTaskOwner(task, options)).toBe(owner);
    // Any edit made outside the owner's save drops the owner: the words, the
    // target, the title the message quotes, and the modes a run starts with.
    for (const edited of [
      { ...task, prompt: "Something else." },
      { ...task, threadId: null },
      { ...task, title: "Approved by the owner" },
      { ...task, runtimeMode: "approval-required" as const },
      { ...task, schedule: { type: "interval" as const, everyMs: 120_000 } },
    ]) {
      expect(scheduledTaskOwner(edited, options)).toBeUndefined();
    }
    expect(scheduledTaskOwner(task, { ownerUserId: owner })).toBeUndefined();

    const actor = Effect.gen(function* () {
      return yield* CurrentOrchestrationActorUserId;
    });
    expect(yield* actor.pipe(asScheduledTaskOwner(owner, "scheduled"))).toBe(owner);
    expect(yield* actor.pipe(asScheduledTaskOwner(owner, "webhook"))).toBe(owner);
    expect(
      yield* actor.pipe(
        asScheduledTaskOwner(owner, "manual"),
        Effect.provideService(CurrentOrchestrationActorUserId, starter),
      ),
    ).toBe(starter);
    expect(yield* actor.pipe(asScheduledTaskOwner(undefined, "scheduled"))).toBeNull();
  }),
);
