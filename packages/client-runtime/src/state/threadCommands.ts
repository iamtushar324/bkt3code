import { CommandId, type ModelSelection, type RunId, type ThreadId } from "@t3tools/contracts";
// T3-CUSTOM(expbkt3): BEGIN — durable outbox delivery and fork thread commands.
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { createRuntimeCommand } from "./runtime.ts";
import {
  addThreadMember,
  removeThreadMember,
  transferThreadOwnership,
  restartThreadSession,
} from "../operations/commandsFork.ts";
// The fork's durable outbox still reads these after upstream dropped them.
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
// T3-CUSTOM(expbkt3): END
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import {
  WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";

import { createOptimisticThreadLifecycle } from "./threadLifecycle.ts";
import { type EnvironmentShellState, shellCommandHistoryInvalidated } from "./environmentShells.ts";

import {
  // T3-CUSTOM(expbkt3): dispatch follows local durable persistence.
  runInEnvironment,
  type AtomCommand,
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  environmentConnectionAtom,
  provideAtomRuntime,
} from "./runtime.ts";
import { waitForTitleRegenerationOutcome } from "./threadTitleRegeneration.ts";
import {
  type InterruptThreadTurnInput,
  // T3-CUSTOM(expbkt3): the durable outbox input extends the upstream turn input.
  type StartThreadTurnInput,
  type UpdateThreadMetadataInput,
  archiveThread,
  closeGuestShare,
  resolveGuestMessage,
  cancelQueuedRun,
  createThread,
  deleteThread,
  editQueuedRun,
  interruptThreadTurn,
  forkSideChat,
  forkThreadFromRun,
  markThreadUnread,
  mergeThreadBack,
  promoteQueuedRun,
  reorderQueuedRun,
  resumeThreadQueue,
  retryWorkspacePreparation,
  linkThreadPullRequest,
  linkThreadIssue,
  respondToThreadApproval,
  respondToThreadUserInput,
  dismissThreadUserInput,
  revertThreadCheckpoint,
  setThreadInteractionMode,
  setThreadRuntimeMode,
  setThreadGroup,
  setThreadToolOverrides,
  pinThread,
  reorderPinnedThread,
  reorderActiveThread,
  setThreadAutoSettle,
  settleThread,
  snoozeThread,
  startThreadTurn,
  stopThreadSession,
  unarchiveThread,
  unlinkThreadPullRequest,
  unlinkThreadIssue,
  unpinThread,
  unsettleThread,
  unsnoozeThread,
  updateThreadMetadata,
  visitThread,
  withCommandDispatch,
  watchThreadPullRequest,
} from "../operations/commands.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import type { EnvironmentNotRegisteredError, EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";

// T3-CUSTOM(expbkt3): every client persists the exact turn before dispatch.
import {
  ANONYMOUS_OUTBOX_IDENTITY,
  beginThreadOutboxDelivery,
  recordThreadOutboxFailure,
  settleThreadOutboxDelivery,
  shouldRetryThreadOutboxDelivery,
  threadOutboxDeliveryKey,
  ThreadOutboxPersistenceError,
  type QueuedThreadMessage,
} from "../outbox/index.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { bumpOutboxRevision } from "./outbox.ts";

export type DurableStartThreadTurnInput = StartThreadTurnInput & {
  /** T3-CUSTOM(expbkt3): local-only account namespace; never crosses the wire. */
  readonly outboxIdentityKey?: string;
};

export type DiscardDurableOutboxInput = Pick<
  QueuedThreadMessage,
  "environmentId" | "identityKey" | "messageId"
>;

// T3-CUSTOM(expbkt3): preserve one command id across timeout, reconnect, and reload.
const startThreadTurnDurably = Effect.fn("ThreadCommands.startThreadTurnDurably")(function* (
  environmentId: QueuedThreadMessage["environmentId"],
  input: DurableStartThreadTurnInput,
  registry: AtomRegistry.AtomRegistry,
) {
  const { outboxIdentityKey = ANONYMOUS_OUTBOX_IDENTITY, ...serverInput } = input;
  const cacheOption = yield* Effect.serviceOption(EnvironmentCacheStore);
  const cache = Option.getOrUndefined(cacheOption);
  const commandId =
    serverInput.commandId ?? CommandId.make(yield* (yield* SecureRandom.SecureRandom).uuidV4());
  const createdAt =
    serverInput.createdAt ?? (yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)));
  const queuedMessage: QueuedThreadMessage = {
    environmentId,
    identityKey: outboxIdentityKey,
    threadId: serverInput.threadId,
    messageId: serverInput.message.messageId,
    commandId,
    text: serverInput.message.text,
    // T3-CUSTOM(expbkt3): retain citation, comment, and context payloads on replay.
    ...(serverInput.message.context === undefined ? {} : { context: serverInput.message.context }),
    ...(serverInput.manualContinuationOfRunId === undefined
      ? {}
      : { manualContinuationOfRunId: serverInput.manualContinuationOfRunId }),
    ...(serverInput.creationSource === undefined
      ? {}
      : { creationSource: serverInput.creationSource }),
    // T3-CUSTOM(expbkt3): an uploaded attachment already has its asset id and no
    // inline data url; a locally-held one supplies the data url and its preview.
    attachments: serverInput.message.attachments.map(
      (attachment, index): QueuedThreadMessage["attachments"][number] => {
        const dataUrl = "dataUrl" in attachment ? attachment.dataUrl : undefined;
        // T3-CUSTOM(expbkt3): upstream's attachment `id` is optional, so `"id" in
        // attachment` no longer proves it is a string. A queued attachment always
        // needs a definite id, hence the explicit undefined check and the fallback.
        const uploadedId =
          "id" in attachment && attachment.id !== undefined ? attachment.id : undefined;
        const persisted = {
          type: attachment.type,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          id: uploadedId ?? `${serverInput.message.messageId}-${index}`,
          ...(dataUrl === undefined ? {} : { dataUrl, previewUri: dataUrl }),
          ...(uploadedId === undefined
            ? {}
            : { uploadedAttachmentId: uploadedId, uploadEnvironmentId: environmentId }),
        };
        const source = "source" in attachment ? attachment.source : undefined;
        if (attachment.type === "image")
          return { ...persisted, type: "image", ...(source && "kind" in source ? { source } : {}) };
        if (attachment.type === "file")
          return { ...persisted, type: "file", ...(source && "_tag" in source ? { source } : {}) };
        return persisted;
      },
    ),
    ...(serverInput.modelSelection === undefined
      ? {}
      : { modelSelection: serverInput.modelSelection }),
    ...(serverInput.runtimeMode === undefined ? {} : { runtimeMode: serverInput.runtimeMode }),
    ...(serverInput.interactionMode === undefined
      ? {}
      : { interactionMode: serverInput.interactionMode }),
    ...(serverInput.bootstrap === undefined ? {} : { bootstrap: serverInput.bootstrap }),
    ...(serverInput.sourceProposedPlan === undefined
      ? {}
      : { sourceProposedPlan: serverInput.sourceProposedPlan }),
    ...(serverInput.titleSeed === undefined ? {} : { titleSeed: serverInput.titleSeed }),
    deliveryState: "pending",
    // T3-CUSTOM(expbkt3): preserve upstream queue/steer/restart intent across reloads.
    ...(serverInput.dispatchMode === undefined ? {} : { dispatchMode: serverInput.dispatchMode }),
    ...(serverInput.manualContinuationOfRunId === undefined
      ? {}
      : { manualContinuationOfRunId: serverInput.manualContinuationOfRunId }),
    ...(serverInput.creationSource === undefined
      ? {}
      : { creationSource: serverInput.creationSource }),
    createdAt,
  };
  const dispatch = runInEnvironment(
    environmentId,
    startThreadTurn({ ...serverInput, commandId, createdAt }),
  );

  if (cache?.saveOutbox === undefined || cache.removeOutbox === undefined) {
    return yield* dispatch;
  }
  yield* cache.saveOutbox(queuedMessage).pipe(
    Effect.mapError(
      (cause) => new ThreadOutboxPersistenceError({ operation: "save-before-send", cause }),
    ),
    Effect.tap(() =>
      Effect.sync(() => bumpOutboxRevision(registry, environmentId, outboxIdentityKey)),
    ),
    Effect.tapError(() =>
      recordThreadOutboxFailure({
        kind: "persistence",
        operation: "save-before-send",
        outcome: "failed",
      }),
    ),
  );
  // T3-CUSTOM(expbkt3): a replay loop must not send this turn again while it is
  // on the wire, or after it lands — an uploaded attachment is released on the
  // first acknowledgement and the duplicate would fail as "attachment not
  // found". Settling inside `ensuring` also covers interruption.
  const deliveryKey = threadOutboxDeliveryKey({
    environmentId,
    identityKey: outboxIdentityKey,
    messageId: queuedMessage.messageId,
  });
  beginThreadOutboxDelivery(deliveryKey);
  let deliveredExit = false;
  const dispatched = yield* Effect.exit(dispatch).pipe(
    Effect.tap((exit) =>
      Effect.sync(() => {
        deliveredExit = Exit.isSuccess(exit);
      }),
    ),
    Effect.ensuring(Effect.sync(() => settleThreadOutboxDelivery(deliveryKey, deliveredExit))),
  );
  if (Exit.isFailure(dispatched)) {
    const error = Cause.squash(dispatched.cause);
    const retrying = shouldRetryThreadOutboxDelivery(error);
    yield* recordThreadOutboxFailure({
      kind: "delivery",
      operation: "start-turn",
      outcome: retrying ? "retrying" : "failed",
    });
    if (!retrying) {
      yield* cache
        .saveOutbox({
          ...queuedMessage,
          deliveryState: "failed",
          failureDetail: error instanceof Error ? error.message : Cause.pretty(dispatched.cause),
        })
        .pipe(
          Effect.tapError(() =>
            recordThreadOutboxFailure({
              kind: "persistence",
              operation: "save-failure-state",
              outcome: "failed",
            }),
          ),
        );
    }
    // T3-CUSTOM(expbkt3): direct-send failures must wake route-independent replay,
    // including transport failures that keep the saved payload unchanged.
    bumpOutboxRevision(registry, environmentId, outboxIdentityKey);
    return yield* Effect.failCause(dispatched.cause);
  }
  yield* cache.removeOutbox(queuedMessage).pipe(
    Effect.tap(() =>
      Effect.sync(() => bumpOutboxRevision(registry, environmentId, outboxIdentityKey)),
    ),
    Effect.catch(() =>
      recordThreadOutboxFailure({
        kind: "persistence",
        operation: "remove-after-ack",
        outcome: "failed",
      }),
    ),
  );
  return dispatched.value;
});

export type LoadEarlierThreadHistoryInput = {
  readonly threadId: ThreadId;
  readonly throughEntryId?: string;
  readonly workAnchorId?: string;
  readonly detach?: boolean;
  readonly gapSeamItemId?: string;
  readonly throughStart?: boolean;
  readonly runId?: RunId | null;
};

export function createThreadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry
    | EnvironmentThreads.EnvironmentThreads
    | ThreadCommandQueue.ThreadCommandQueue
    | SecureRandom.SecureRandom
    | R,
    E
  >,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
) {
  const scheduler = createAtomCommandScheduler();
  type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };
  const inThreadOrder = <Input, A, CE>(
    command: AtomCommand<Target<Input>, A, CE>,
    threadOf: (input: Input) => ThreadId,
  ): AtomCommand<Target<Input>, A, CE | E> => ({
    label: command.label,
    run: (registry, target) =>
      ThreadCommandQueue.ThreadCommandQueue.use((queue) =>
        queue.serial(
          { environmentId: target.environmentId, threadId: threadOf(target.input) },
          command.run(registry, target),
        ),
      ).pipe(provideAtomRuntime(registry, runtime)),
  });
  type CommandServices =
    | EnvironmentSupervisor.EnvironmentSupervisor
    | EnvironmentRegistry
    | EnvironmentThreads.EnvironmentThreads
    | ThreadCommandQueue.ThreadCommandQueue
    | SecureRandom.SecureRandom
    | R;
  function threadCommand<Input extends { readonly threadId: ThreadId }, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
  ): AtomCommand<Target<Input>, A, CE | E | EnvironmentNotRegisteredError>;
  function threadCommand<Input, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
    threadOf: (input: Input) => ThreadId,
  ): AtomCommand<Target<Input>, A, CE | E | EnvironmentNotRegisteredError>;
  function threadCommand<Input, A, CE>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, CE, CommandServices>,
    threadOf: (input: Input) => ThreadId = (input) => (input as { threadId: ThreadId }).threadId,
  ) {
    return inThreadOrder(
      createEnvironmentCommand(runtime, {
        label: `environment-data:commands:thread:${name}`,
        execute,
      }),
      threadOf,
    );
  }
  const loadEarlierHistory = Effect.fn("ThreadCommands.loadEarlierHistory")(function* (
    input: LoadEarlierThreadHistoryInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    return yield* threads.loadEarlier(
      { environmentId: supervisor.target.environmentId, threadId: input.threadId },
      {
        throughEntryId: input.throughEntryId,
        workAnchorId: input.workAnchorId,
        detach: input.detach,
        gapSeamItemId: input.gapSeamItemId,
        runId: input.runId,
        throughStart: input.throughStart,
      },
    );
  });

  const saveLatestPage = Effect.fn("ThreadCommands.saveLatestPage")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    yield* threads.saveLatestPage({
      environmentId: supervisor.target.environmentId,
      threadId: input.threadId,
    });
  });

  // Runs whether or not the server accepted the interrupt, so a stale cached item still
  // settles when Stop had nothing to interrupt; the interrupt's own failure still surfaces.
  // The repair is detached: its lookups must not hold the thread's serial command key, and
  // closing the thread cancels the repair, not the Stop that triggered it.
  const interruptTurn = Effect.fn("ThreadCommands.interruptTurn")(function* (
    input: InterruptThreadTurnInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    return yield* interruptThreadTurn(input).pipe(
      Effect.ensuring(
        threads
          .reconcilePendingWork({
            environmentId: supervisor.target.environmentId,
            threadId: input.threadId,
          })
          .pipe(Effect.forkDetach, Effect.asVoid),
      ),
    );
  });

  const armTitleRegeneration = Effect.fn("ThreadCommands.armTitleRegeneration")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const random = yield* SecureRandom.SecureRandom;
    const requestId = CommandId.make(yield* random.uuidV4());
    const result = yield* updateThreadMetadata({
      threadId: input.threadId,
      regenerateTitle: true,
      commandId: requestId,
    });
    return { requestId, sequence: result.sequence };
  });

  // Counts the commands that move or remove a thread's row. A list that holds its rows while
  // environments synchronize (`stepSteadyShells`) shows the user's own change at once.
  const rowActionsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.keepAlive),
  );
  const rowAction = <W extends { readonly environmentId: EnvironmentId }, A, E>(
    command: AtomCommand<W, A, E>,
  ): AtomCommand<W, A, E> => ({
    label: command.label,
    run: (registry, target) =>
      Effect.suspend(() => {
        registry.update(rowActionsAtom(target.environmentId), (count) => count + 1);
        return command.run(registry, target);
      }),
  });

  // The environment's time of the last sign-in to a server in a thread, until the app reloads.
  const mcpSignedInAtFamily = Atom.family((_key: string) =>
    Atom.make<number | null>(null).pipe(Atom.keepAlive),
  );
  const mcpSignInKey = (
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string },
  ) => JSON.stringify([environmentId, input.threadId, input.server]);
  const markMcpSignedIn = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string },
    signedInAt: string,
  ) =>
    registry.update(mcpSignedInAtFamily(mcpSignInKey(environmentId, input)), (current) =>
      Math.max(current ?? 0, Date.parse(signedInAt)),
    );
  const mcpNoticeSignedInFamily = Atom.family((key: string) => {
    const [signInKey, noticeAt] = JSON.parse(key) as [string, number];
    // A notice newer than the sign-in means the server needs one again.
    return Atom.make((get) => {
      const signedInAt = get(mcpSignedInAtFamily(signInKey));
      return signedInAt !== null && noticeAt <= signedInAt;
    });
  });
  /** Whether a sign-in notice, by its environment time, came before the server was signed in. */
  const mcpSignedInAtom = (
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly server: string; readonly noticeAt: number },
  ) =>
    mcpNoticeSignedInFamily(JSON.stringify([mcpSignInKey(environmentId, input), input.noticeAt]));
  const sent = {
    armTitleRegeneration: threadCommand("regenerate-title", armTitleRegeneration),
    // T3-CUSTOM(expbkt3): BEGIN — durable outbox: let a client drop a pending turn
    // that was persisted before send (see startThreadTurnDurably above).
    queueOutbox: createRuntimeCommand(runtime, {
      label: "environment-data:commands:thread:queue-outbox",
      execute: Effect.fn("ThreadCommands.queueOutbox")(function* (
        message: QueuedThreadMessage,
        registry: AtomRegistry.AtomRegistry,
      ) {
        const cacheOption = yield* Effect.serviceOption(EnvironmentCacheStore);
        if (Option.isNone(cacheOption) || cacheOption.value.saveOutbox === undefined) {
          return yield* new ThreadOutboxPersistenceError({
            operation: "save-before-send",
            cause: "Outbox storage unavailable",
          });
        }
        yield* cacheOption.value.saveOutbox(message);
        bumpOutboxRevision(
          registry,
          message.environmentId,
          message.identityKey ?? ANONYMOUS_OUTBOX_IDENTITY,
        );
      }),
    }),
    discardOutbox: createRuntimeCommand(runtime, {
      label: "environment-data:commands:thread:discard-outbox",
      execute: Effect.fn("ThreadCommands.discardOutbox")(function* (
        message: DiscardDurableOutboxInput,
        registry: AtomRegistry.AtomRegistry,
      ) {
        const cacheOption = yield* Effect.serviceOption(EnvironmentCacheStore);
        if (Option.isNone(cacheOption) || cacheOption.value.removeOutbox === undefined) return;
        yield* cacheOption.value.removeOutbox(message);
        bumpOutboxRevision(
          registry,
          message.environmentId,
          message.identityKey ?? ANONYMOUS_OUTBOX_IDENTITY,
        );
      }),
    }),
    // T3-CUSTOM(expbkt3): END

    create: threadCommand("create", createThread),
    delete: threadCommand("delete", deleteThread),
    closeGuestShare: threadCommand("close-guest-share", closeGuestShare),
    resolveGuestMessage: threadCommand("resolve-guest-message", resolveGuestMessage),
    archive: threadCommand("archive", archiveThread),
    unarchive: threadCommand("unarchive", unarchiveThread),
    settle: threadCommand("settle", settleThread),
    unsettle: threadCommand("unsettle", unsettleThread),
    snooze: threadCommand("snooze", snoozeThread),
    unsnooze: threadCommand("unsnooze", unsnoozeThread),
    pin: threadCommand("pin", pinThread),
    unpin: threadCommand("unpin", unpinThread),
    reorderPin: threadCommand("reorder-pin", reorderPinnedThread),
    setAutoSettle: threadCommand("set-auto-settle", setThreadAutoSettle),
    reorderActive: threadCommand("reorder-active", reorderActiveThread),
    visit: threadCommand("visit", visitThread),
    markUnread: threadCommand("mark-unread", markThreadUnread),
    updateMetadata: threadCommand("update-metadata", updateThreadMetadata),
    linkPullRequest: threadCommand("link-pull-request", linkThreadPullRequest),
    unlinkPullRequest: threadCommand("unlink-pull-request", unlinkThreadPullRequest),
    watchPullRequest: threadCommand("watch-pull-request", watchThreadPullRequest),
    setModelSelection: threadCommand(
      "set-model-selection",
      (input: UpdateThreadMetadataInput & { readonly modelSelection: ModelSelection }) =>
        updateThreadMetadata(input),
    ),
    linkIssue: threadCommand("link-issue", linkThreadIssue),
    unlinkIssue: threadCommand("unlink-issue", unlinkThreadIssue),
    setGroup: threadCommand("set-group", setThreadGroup),
    setRuntimeMode: threadCommand("set-runtime-mode", setThreadRuntimeMode),
    setInteractionMode: threadCommand("set-interaction-mode", setThreadInteractionMode),
    setToolOverrides: threadCommand("set-tool-overrides", setThreadToolOverrides),
    // T3-CUSTOM(expbkt3): BEGIN — persist before the environment connection gate. Durable
    // offline delivery wraps native V2 message dispatch, still in the thread's order.
    startTurn: inThreadOrder(
      createRuntimeCommand(runtime, {
        label: "environment-data:commands:thread:start-turn",
        execute: (
          target: {
            readonly environmentId: EnvironmentId;
            readonly input: DurableStartThreadTurnInput;
          },
          registry,
        ) => startThreadTurnDurably(target.environmentId, target.input, registry),
      }),
      (input) => input.threadId,
    ),
    // T3-CUSTOM(expbkt3): END
    interruptTurn: threadCommand("interrupt-turn", interruptTurn),
    respondToApproval: threadCommand("respond-to-approval", respondToThreadApproval),
    respondToUserInput: threadCommand("respond-to-user-input", respondToThreadUserInput),
    dismissUserInput: threadCommand("dismiss-user-input", dismissThreadUserInput),
    revertCheckpoint: threadCommand("revert-checkpoint", revertThreadCheckpoint),
    stopSession: threadCommand("stop-session", stopThreadSession),
    // T3-CUSTOM(expbkt3): BEGIN — session restart and thread membership commands.
    restartSession: threadCommand("restart-session", restartThreadSession),
    addMember: threadCommand("add-member", addThreadMember),
    removeMember: threadCommand("remove-member", removeThreadMember),
    transferOwnership: threadCommand("transfer-ownership", transferThreadOwnership),
    // T3-CUSTOM(expbkt3): END
    forkFromRun: threadCommand("fork-from-run", forkThreadFromRun, (input) => input.sourceThreadId),
    forkSideChat: threadCommand("fork-side-chat", forkSideChat, (input) => input.sourceThreadId),
    mergeBack: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:merge-back",
      execute: mergeThreadBack,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.sourceThreadId, input.targetThreadId]),
      },
    }),
    resumeThreadQueue: threadCommand("resume-queue", resumeThreadQueue),
    promoteQueuedRun: threadCommand("promote-queued-run", promoteQueuedRun),
    cancelQueuedRun: threadCommand("cancel-queued-run", cancelQueuedRun),
    reorderQueuedRun: threadCommand("reorder-queued-run", reorderQueuedRun),
    retryWorkspacePreparation: threadCommand(
      "retry-workspace-preparation",
      retryWorkspacePreparation,
    ),
    editQueuedRun: threadCommand("edit-queued-run", editQueuedRun),
    // One page at a time per environment, so a burst of finished threads cannot crowd the socket.
    saveLatestPage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:save-latest-page",
      execute: saveLatestPage,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }) => `latest-page:${environmentId}`,
      },
    }),
    loadEarlierHistory: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:load-earlier-history",
      execute: loadEarlierHistory,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          `history:${JSON.stringify([environmentId, input.threadId])}`,
      },
    }),
    uploadFeedback: inThreadOrder(
      createEnvironmentRpcCommand(runtime, {
        label: "environment-data:commands:thread:upload-feedback",
        tag: WS_METHODS.providerUploadFeedback,
      }),
      (input) => input.threadId,
    ),
    // Outside the thread's queue: finishing can wait on the agent, and messages must not.
    mcpSignInStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:mcp-sign-in-start",
      tag: WS_METHODS.providerMcpSignInStart,
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          if (result.signedInAt !== null) {
            markMcpSignedIn(registry, environmentId, input, result.signedInAt);
          }
        }),
    }),
    mcpSignInComplete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:mcp-sign-in-complete",
      tag: WS_METHODS.providerMcpSignInComplete,
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          markMcpSignedIn(registry, environmentId, input, result.signedInAt);
          // A gateway sign-in from a thread changes the server's state and icon too.
          bumpMcpGatewayRevision(registry, environmentId);
        }),
    }),
  };
  const commands = {
    ...sent,
    delete: rowAction(sent.delete),
    archive: rowAction(sent.archive),
    unarchive: rowAction(sent.unarchive),
    settle: rowAction(sent.settle),
    unsettle: rowAction(sent.unsettle),
    snooze: rowAction(sent.snooze),
    unsnooze: rowAction(sent.unsnooze),
    pin: rowAction(sent.pin),
    unpin: rowAction(sent.unpin),
  };
  const optimistic = createOptimisticThreadLifecycle(runtime, snapshotAtom);
  const disconnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      return connection !== null && connectionProjectionPhase(connection[0]) === "disconnected";
    }),
  );
  const regenerateTitle = {
    label: commands.armTitleRegeneration.label,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: { readonly environmentId: EnvironmentId; readonly input: { threadId: ThreadId } },
    ) =>
      withCommandDispatch(commands.armTitleRegeneration.run(registry, target), (session) => ({
        session,
        history: registry.get(commandHistoryAtom(target.environmentId)),
      })).pipe(
        Effect.flatMap(({ dispatched, value }) =>
          waitForTitleRegenerationOutcome(
            registry,
            {
              snapshot: snapshotAtom(target.environmentId),
              disconnected: disconnectedAtom(target.environmentId),
              historyInvalidated: Atom.make((get) =>
                shellCommandHistoryInvalidated(
                  dispatched,
                  get(commandHistoryAtom(target.environmentId)),
                ),
              ),
            },
            { threadId: target.input.threadId, ...value },
          ),
        ),
      ),
  };
  return {
    ...commands,
    regenerateTitle,
    rowActionsAtom,
    mcpSignedInAtom,
    snapshotAtom: optimistic.snapshotAtom,
    pendingThreadIdsAtom: optimistic.pendingThreadIdsAtom,
    pendingSyncAtom: optimistic.pendingSyncAtom,
    // Queued inside the optimistic update, so it stays shown until the queued entry replaces it.
    settle: optimistic.wrap(
      optimistic.queueWhenOffline(commands.settle, () => ({ type: "settle" as const })),
      () => ThreadShellUpdates.settle,
    ),
    unsettle: optimistic.cancelQueued(
      optimistic.wrap(commands.unsettle, ThreadShellUpdates.unsettle),
      "settle",
    ),
    snooze: optimistic.wrap(
      optimistic.queueWhenOffline(commands.snooze, (input) => ({
        type: "snooze" as const,
        snoozedUntil: input.snoozedUntil,
      })),
      ThreadShellUpdates.snooze,
    ),
    unsnooze: optimistic.cancelQueued(
      optimistic.wrap(commands.unsnooze, () => ThreadShellUpdates.unsnooze),
      "snooze",
    ),
    setAutoSettle: optimistic.wrap(commands.setAutoSettle, ThreadShellUpdates.setAutoSettle),
    pin: optimistic.wrap(commands.pin, ThreadShellUpdates.pin),
    unpin: optimistic.wrap(commands.unpin, () => ThreadShellUpdates.unpin),
    reorderPin: optimistic.wrap(commands.reorderPin, ThreadShellUpdates.reorderPin),
    reorderActive: optimistic.wrap(commands.reorderActive, ThreadShellUpdates.reorderActive),
    setModelSelection: optimistic.wrap(
      commands.setModelSelection,
      ThreadShellUpdates.setModelSelection,
    ),
  };
}
